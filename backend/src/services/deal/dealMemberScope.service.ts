import { eq } from "drizzle-orm";
import { createTtlCache } from "../../common/ttlCache.js";
import { db, pool } from "../../database/db.js";
import {
  isCompanyAdminRole,
  isPlatformAdminRole,
  LEGACY_USER,
  PLATFORM_USER,
} from "../../constants/roles.js";
import { addDealForm } from "../../schema/deal.schema/add-deal-form.schema.js";
import { companies, users } from "../../schema/schema.js";
import { viewerSeesOnlyOwnContactsInSelectedCompany } from "../privacy/coSponsorPiiRedaction.js";
import {
  listOrganizationIdsForUser,
  normalizeOrganizationUuid,
  userHasAccessToOrganization,
} from "../org/orgResolution.service.js";

const DEAL_INVESTMENT_AUTOSAVE_CONTACT =
  "__portal_investment_autosave__";

/**
 * Distinct deal ids where this portal user appears on `deal_member` with any
 * non-empty role (portal user id or contact email match).
 */
export async function listDealIdsFromDealMemberRosterForUser(
  userId: string,
): Promise<string[]> {
  const res = await pool.query<{ deal_id: string }>(
    `SELECT DISTINCT dm.deal_id::text AS deal_id
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND trim(dm.deal_member_role) <> ''
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )`,
    [userId],
  );
  return [
    ...new Set(
      res.rows
        .map((r) => String(r.deal_id ?? "").trim())
        .filter(Boolean),
    ),
  ];
}

/** True when the portal user has any `deal_member` roster row on this deal. */
export async function isPortalUserOnDealMemberRoster(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const d = String(dealId ?? "").trim();
  const s = String(userId ?? "").trim();
  if (!d || !s) return false;
  const res = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM deal_member dm
     INNER JOIN users u ON u.id = $2::uuid
     WHERE dm.deal_id = $1::uuid
       AND dm.is_draft = false
       AND trim(dm.deal_member_role) <> ''
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     LIMIT 1`,
    [d, s],
  );
  return res.rows.length > 0;
}

export type ViewerDealMemberRoleKind =
  | "lead_sponsor"
  | "admin_sponsor"
  | "co_sponsor"
  | "lp_investor"
  | null;

const PORTAL_USER_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same person is stable for a minute; the Investors tab asks for it on every row. */
const equivalentPortalUserCache = createTtlCache<string[]>(60_000);

/**
 * Portal user ids that should be treated as the same person for co-sponsor
 * scoping (`added_by`, contact `created_by`):
 * - the viewer themselves
 * - other rows with the same email
 * - same org + same first/last name when at least one email looks scrubbed
 *   (`redacted…` / missing `@`) — covers duplicate import accounts
 * - a scrubbed account in another company when a contact with this login
 *   email has that account's name, or the name on its investor row
 *
 * One query for the whole set. Running this once per investor opened a
 * connection per sponsor and the proxy answered 502 when the pool ran out.
 */
export async function listEquivalentPortalUserIdsBySeeds(
  userIds: readonly string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const misses: string[] = [];
  for (const raw of userIds) {
    const uid = String(raw ?? "").trim();
    if (!PORTAL_USER_UUID_RE.test(uid)) continue;
    const low = uid.toLowerCase();
    if (out.has(low) || misses.some((id) => id.toLowerCase() === low)) continue;
    const cached = equivalentPortalUserCache.get(low);
    if (cached) {
      out.set(low, cached);
      continue;
    }
    misses.push(uid);
  }
  if (misses.length === 0) return out;

  const seedIds = misses.map((id) => id.toLowerCase());
  let res: { rows: { seed_id: string; id: string }[] };
  try {
    res = await pool.query<{ seed_id: string; id: string }>(
    `WITH seeds AS (
       SELECT
         id,
         lower(trim(coalesce(email, ''))) AS email_norm,
         lower(trim(coalesce(first_name, ''))) AS fn,
         lower(trim(coalesce(last_name, ''))) AS ln,
         organization_id
       FROM users
       WHERE lower(id::text) = ANY($1::text[])
     )
     SELECT DISTINCT seeds.id::text AS seed_id, u.id::text AS id
     FROM users u
     CROSS JOIN seeds
     WHERE u.id = seeds.id
        OR (
          seeds.email_norm <> ''
          AND position('@' in seeds.email_norm) > 1
          AND lower(trim(coalesce(u.email, ''))) = seeds.email_norm
        )
        OR (
          seeds.organization_id IS NOT NULL
          AND u.organization_id = seeds.organization_id
          AND seeds.fn <> ''
          AND seeds.ln <> ''
          AND lower(trim(coalesce(u.first_name, ''))) = seeds.fn
          AND lower(trim(coalesce(u.last_name, ''))) = seeds.ln
          AND (
            lower(trim(coalesce(u.email, ''))) LIKE 'redacted%'
            OR position('@' in lower(trim(coalesce(u.email, '')))) < 1
            OR seeds.email_norm LIKE 'redacted%'
            OR position('@' in seeds.email_norm) < 1
          )
        )
        OR (
          position('@' in seeds.email_norm) > 1
          AND seeds.email_norm NOT LIKE 'redacted%'
          AND (
            lower(trim(coalesce(u.email, ''))) LIKE 'redacted%'
            OR position('@' in lower(trim(coalesce(u.email, '')))) < 1
          )
          AND (
            EXISTS (
              SELECT 1 FROM contact c
              WHERE lower(trim(c.email)) = seeds.email_norm
                AND nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') IS NOT NULL
                AND (
                  lower(trim(c.full_name)) = lower(trim(concat_ws(' ', u.first_name, u.last_name)))
                  OR lower(trim(concat_ws(' ', c.first_name, c.last_name))) = lower(trim(concat_ws(' ', u.first_name, u.last_name)))
                )
            )
            OR EXISTS (
              SELECT 1
              FROM deal_lp_investor dli
              INNER JOIN contact c ON lower(trim(c.email)) = seeds.email_norm
              WHERE trim(both from dli.contact_member_id) = u.id::text
                AND nullif(trim(dli.investor_name), '') IS NOT NULL
                AND (
                  lower(trim(c.full_name)) = lower(trim(dli.investor_name))
                  OR lower(trim(concat_ws(' ', c.first_name, c.last_name))) = lower(trim(dli.investor_name))
                )
                AND (
                  nullif(trim(dli.email), '') IS NULL
                  OR lower(trim(dli.email)) LIKE 'redacted%'
                  OR position('@' in lower(trim(coalesce(dli.email, '')))) < 1
                )
            )
            OR EXISTS (
              SELECT 1
              FROM deal_investment di
              INNER JOIN contact c ON lower(trim(c.email)) = seeds.email_norm
              WHERE trim(both from di.contact_id) = u.id::text
                AND nullif(trim(di.contact_display_name), '') IS NOT NULL
                AND (
                  lower(trim(c.full_name)) = lower(trim(di.contact_display_name))
                  OR lower(trim(concat_ws(' ', c.first_name, c.last_name))) = lower(trim(di.contact_display_name))
                )
            )
          )
        )`,
      [seedIds],
    );
  } catch (err) {
    console.error("listEquivalentPortalUserIdsBySeeds:", err);
    for (const id of seedIds) {
      out.set(id, [id]);
    }
    return out;
  }

  const grouped = new Map<string, Set<string>>();
  for (const id of misses) grouped.set(id.toLowerCase(), new Set());
  for (const row of res.rows) {
    const seed = String(row.seed_id ?? "").trim().toLowerCase();
    const id = String(row.id ?? "").trim();
    if (!seed || !id) continue;
    const bucket = grouped.get(seed) ?? new Set<string>();
    bucket.add(id);
    grouped.set(seed, bucket);
  }
  for (const [seed, ids] of grouped) {
    const list = [...ids];
    equivalentPortalUserCache.set(seed, list);
    out.set(seed, list);
  }
  return out;
}

export async function listEquivalentPortalUserIdsForUser(
  userId: string,
): Promise<string[]> {
  const uid = String(userId ?? "").trim();
  if (!uid) return [];
  const grouped = await listEquivalentPortalUserIdsBySeeds([uid]);
  return grouped.get(uid.toLowerCase()) ?? [];
}

/**
 * Expand many portal user ids with {@link listEquivalentPortalUserIdsForUser}.
 */
export async function listEquivalentPortalUserIdsForUsers(
  userIds: string[],
): Promise<string[]> {
  const grouped = await listEquivalentPortalUserIdsBySeeds(userIds);
  return [...new Set([...grouped.values()].flat().filter(Boolean))];
}

/**
 * Portal user ids for every Co-sponsor on this deal (`deal_member` + investment
 * role), resolved from contact/user keys, then expanded with equivalent accounts.
 * Used so every authorized co-sponsor sees investors owned by any co-sponsor.
 */
export async function listCoSponsorPortalUserIdsOnDeal(
  dealId: string,
): Promise<string[]> {
  const d = String(dealId ?? "").trim();
  if (!d) return [];

  const res = await pool.query<{ user_id: string }>(
    `WITH cos AS (
       SELECT DISTINCT trim(both from dm.contact_member_id) AS member_key
       FROM deal_member dm
       WHERE dm.deal_id = $1::uuid
         AND dm.is_draft = false
         AND replace(replace(lower(trim(dm.deal_member_role)), '_', ' '), '-', ' ') = 'co sponsor'
         AND trim(coalesce(dm.contact_member_id, '')) <> ''
       UNION
       SELECT DISTINCT trim(both from di.contact_id) AS member_key
       FROM deal_investment di
       WHERE di.deal_id = $1::uuid
         AND di.is_draft = false
         AND replace(replace(lower(trim(di.investor_role)), '_', ' '), '-', ' ') = 'co sponsor'
         AND trim(di.contact_id) <> $2
         AND trim(coalesce(di.contact_id, '')) <> ''
     ),
     by_user_id AS (
       SELECT u.id::text AS user_id
       FROM cos
       INNER JOIN users u ON u.id::text = cos.member_key
     ),
     by_contact_email AS (
       SELECT u.id::text AS user_id
       FROM cos
       INNER JOIN contact c ON c.id::text = cos.member_key
       INNER JOIN users u
         ON lower(trim(u.email)) = lower(trim(c.email))
       WHERE trim(coalesce(c.email, '')) <> ''
         AND position('@' in trim(c.email)) > 1
     )
     SELECT DISTINCT user_id FROM by_user_id
     UNION
     SELECT DISTINCT user_id FROM by_contact_email`,
    [d, DEAL_INVESTMENT_AUTOSAVE_CONTACT],
  );

  const seedIds = res.rows
    .map((r) => String(r.user_id ?? "").trim())
    .filter(Boolean);
  return listEquivalentPortalUserIdsForUsers(seedIds);
}

function classifyDealMemberRoleRaw(raw: string): {
  lead: boolean;
  admin: boolean;
  co: boolean;
  lp: boolean;
} {
  const t = String(raw ?? "").trim().toLowerCase();
  const lead =
    t === "lead sponsor" ||
    t === "lead_sponsor" ||
    (t.includes("lead") && t.includes("sponsor"));
  const admin = t === "admin sponsor" || t === "admin_sponsor";
  const co = t === "co-sponsor" || t === "co sponsor" || t === "co_sponsor";
  const lp =
    t === "lp investor" ||
    t === "lp investors" ||
    t === "lp_investor" ||
    t === "lp_investors";
  return { lead, admin, co, lp };
}

/**
 * Viewer’s roster role on one deal (unfiltered). Used for tab visibility when the
 * members list API is scoped to rows the co-sponsor added.
 */
export async function resolveViewerDealMemberRoleOnDeal(
  dealId: string,
  userId: string,
): Promise<ViewerDealMemberRoleKind> {
  const d = String(dealId ?? "").trim();
  const uid = String(userId ?? "").trim();
  if (!d || !uid) return null;

  const res = await pool.query<{ role: string }>(
    `SELECT lower(trim(dm.deal_member_role)) AS role
     FROM deal_member dm
     INNER JOIN users u ON u.id = $2::uuid
     WHERE dm.deal_id = $1::uuid
       AND dm.is_draft = false
       AND trim(dm.deal_member_role) <> ''
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION ALL
     SELECT lower(trim(di.investor_role)) AS role
     FROM deal_investment di
     INNER JOIN users u ON u.id = $2::uuid
     WHERE di.deal_id = $1::uuid
       AND di.is_draft = false
       AND trim(di.investor_role) <> ''
       AND trim(di.contact_id) <> '__portal_investment_autosave__'
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )`,
    [d, uid],
  );

  let hasLead = false;
  let hasAdmin = false;
  let hasCo = false;
  let hasLp = false;
  for (const row of res.rows) {
    const c = classifyDealMemberRoleRaw(row.role ?? "");
    if (c.lead) hasLead = true;
    if (c.admin) hasAdmin = true;
    if (c.co) hasCo = true;
    if (c.lp) hasLp = true;
  }
  if (hasLead) return "lead_sponsor";
  if (hasAdmin) return "admin_sponsor";
  if (hasCo) return "co_sponsor";
  if (hasLp) return "lp_investor";
  return null;
}

/**
 * Highest roster role for every portal user on this deal, in one read.
 * Investors-tab enrichment used to run the per-user role query once per sponsor.
 */
export async function mapPortalUserRolesOnDeal(
  dealId: string,
): Promise<Map<string, ViewerDealMemberRoleKind>> {
  const d = String(dealId ?? "").trim();
  const out = new Map<string, ViewerDealMemberRoleKind>();
  if (!d) return out;
  const res = await pool.query<{ user_id: string; role: string }>(
    `SELECT u.id::text AS user_id, lower(trim(dm.deal_member_role)) AS role
     FROM deal_member dm
     INNER JOIN users u ON (
       trim(dm.contact_member_id) = u.id::text
       OR EXISTS (
         SELECT 1 FROM contact c
         WHERE c.id::text = trim(both from dm.contact_member_id)
           AND lower(trim(c.email)) = lower(trim(u.email))
       )
     )
     WHERE dm.deal_id = $1::uuid
       AND dm.is_draft = false
       AND trim(dm.deal_member_role) <> ''
     UNION ALL
     SELECT u.id::text AS user_id, lower(trim(di.investor_role)) AS role
     FROM deal_investment di
     INNER JOIN users u ON (
       trim(di.contact_id) = u.id::text
       OR EXISTS (
         SELECT 1 FROM contact c
         WHERE c.id::text = trim(both from di.contact_id)
           AND lower(trim(c.email)) = lower(trim(u.email))
       )
     )
     WHERE di.deal_id = $1::uuid
       AND di.is_draft = false
       AND trim(di.investor_role) <> ''
       AND trim(di.contact_id) <> $2`,
    [d, DEAL_INVESTMENT_AUTOSAVE_CONTACT],
  );
  const flags = new Map<
    string,
    { lead: boolean; admin: boolean; co: boolean; lp: boolean }
  >();
  for (const row of res.rows) {
    const id = String(row.user_id ?? "").trim().toLowerCase();
    if (!id) continue;
    const classified = classifyDealMemberRoleRaw(row.role ?? "");
    const prev = flags.get(id) ?? {
      lead: false,
      admin: false,
      co: false,
      lp: false,
    };
    flags.set(id, {
      lead: prev.lead || classified.lead,
      admin: prev.admin || classified.admin,
      co: prev.co || classified.co,
      lp: prev.lp || classified.lp,
    });
  }
  for (const [id, flag] of flags) {
    const role: ViewerDealMemberRoleKind = flag.lead
      ? "lead_sponsor"
      : flag.admin
        ? "admin_sponsor"
        : flag.co
          ? "co_sponsor"
          : flag.lp
            ? "lp_investor"
            : null;
    if (role) out.set(id, role);
  }
  return out;
}

/** Returned when an admin sponsor or co-sponsor without a company tries to open a deal. */
export const CO_SPONSOR_COMPANY_REQUIRED_MESSAGE =
  "Add a company to open this deal.";

/**
 * True when this user or contact belongs to a company of their own.
 * A CRM contact counts only when their email matches a portal account that has
 * an organization or a company membership. The contact row's organization is the
 * sponsor who created it, so it does not count.
 */
export async function personIsAssociatedWithCompany(
  personId: string,
): Promise<boolean> {
  const id = String(personId ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return false;
  }

  const sql = (includeMembership: boolean) =>
    `SELECT EXISTS (
       SELECT 1
       FROM users u
       WHERE (
         u.id = $1::uuid
         OR lower(trim(u.email)) = (
           SELECT lower(trim(c.email))
           FROM contact c
           WHERE c.id = $1::uuid
             AND trim(coalesce(c.email, '')) <> ''
         )
       )
       AND (
         u.organization_id IS NOT NULL
         ${
           includeMembership
             ? `OR EXISTS (
           SELECT 1 FROM user_company_membership m WHERE m.user_id = u.id
         )`
             : ""
         }
       )
     ) AS has_company`;

  const read = async (includeMembership: boolean) => {
    const res = await pool.query<{ has_company: boolean }>(sql(includeMembership), [
      id,
    ]);
    return res.rows[0]?.has_company === true;
  };

  let hasCompany = false;
  try {
    hasCompany = await read(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('relation "user_company_membership" does not exist')) {
      throw err;
    }
    hasCompany = await read(false);
  }
  if (!hasCompany) return false;
  return !(await companyIsOnlyTheContactFilingOrganization(id));
}

/**
 * A hand-added contact is filed under the company that created it. That
 * company is not one the person owns, unless their portal account administers it.
 */
async function companyIsOnlyTheContactFilingOrganization(
  personId: string,
): Promise<boolean> {
  const filed = await pool.query<{
    filing_org: string | null;
    user_id: string | null;
    role: string | null;
    user_org: string | null;
  }>(
    `SELECT c.organization_id::text AS filing_org,
            u.id::text AS user_id,
            lower(trim(coalesce(u.role, ''))) AS role,
            u.organization_id::text AS user_org
     FROM contact c
     LEFT JOIN users u
       ON position('@' in trim(coalesce(c.email, ''))) > 1
      AND lower(trim(u.email)) = lower(trim(c.email))
     WHERE c.id = $1::uuid
     LIMIT 1`,
    [personId],
  );
  const row = filed.rows[0];
  const filingOrg = String(row?.filing_org ?? "").trim().toLowerCase();
  if (!filingOrg) return false;

  const userId = String(row?.user_id ?? "").trim();
  if (!userId) return true;

  const userOrg = String(row?.user_org ?? "").trim().toLowerCase();
  const role = String(row?.role ?? "").trim().toLowerCase();
  if (userOrg && userOrg !== filingOrg) return false;
  if (userOrg === filingOrg && role === "company_admin") return false;

  try {
    const memberships = await pool.query<{
      company_id: string | null;
      role: string | null;
    }>(
      `SELECT company_id::text AS company_id, lower(trim(role)) AS role
       FROM user_company_membership
       WHERE user_id = $1::uuid`,
      [userId],
    );
    for (const membership of memberships.rows) {
      const companyId = String(membership.company_id ?? "").trim().toLowerCase();
      const memberRole = String(membership.role ?? "").trim().toLowerCase();
      if (companyId && companyId !== filingOrg) return false;
      if (companyId === filingOrg && memberRole === "company_admin") return false;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('relation "user_company_membership" does not exist')) {
      throw err;
    }
  }
  return true;
}

/**
 * Signed-in lead, admin, or co-sponsor on any deal who has no company of
 * their own. The company that only filed their contact does not count.
 * Used to keep them out of a syndication deal until they add a company.
 */
export async function viewerIsCoSponsorWithoutCompany(
  userId: string,
): Promise<boolean> {
  const uid = String(userId ?? "").trim();
  if (!uid) return false;

  const [userRow] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, uid))
    .limit(1);
  if (isPlatformAdminRole(userRow?.role)) return false;

  const sponsorRoles =
    "'lead sponsor', 'admin sponsor', 'co-sponsor', 'co sponsor'";
  const sql = (includeMembership: boolean) =>
    `SELECT (
       NOT (
         lower(trim(coalesce(u.role, ''))) IN ('company_admin', 'company_user')
         AND u.organization_id IS NOT NULL
         ${
           includeMembership
             ? `OR EXISTS (
           SELECT 1 FROM user_company_membership m
           WHERE m.user_id = u.id
             AND lower(trim(m.role)) IN ('company_admin', 'company_user')
         )`
             : ""
         }
       )
       AND lower(trim(coalesce(u.role, ''))) <> 'platform_admin'
       AND (
         EXISTS (
           SELECT 1 FROM deal_member dm
           WHERE dm.is_draft = false
             AND lower(replace(trim(dm.deal_member_role), '_', ' ')) IN (${sponsorRoles})
             AND (
               trim(dm.contact_member_id) = u.id::text
               OR EXISTS (
                 SELECT 1 FROM contact c
                 WHERE c.id::text = trim(both from dm.contact_member_id)
                   AND lower(trim(c.email)) = lower(trim(u.email))
               )
             )
         )
         OR EXISTS (
           SELECT 1 FROM deal_investment di
           WHERE di.is_draft = false
             AND lower(replace(trim(di.investor_role), '_', ' ')) IN (${sponsorRoles})
             AND trim(di.contact_id) <> $2
             AND (
               trim(di.contact_id) = u.id::text
               OR EXISTS (
                 SELECT 1 FROM contact c
                 WHERE c.id::text = trim(di.contact_id)
                   AND lower(trim(c.email)) = lower(trim(u.email))
               )
             )
         )
       )
     ) AS needs
     FROM users u
     WHERE u.id = $1::uuid`;

  const read = async (includeMembership: boolean) => {
    const res = await pool.query<{ needs: boolean }>(sql(includeMembership), [
      uid,
      DEAL_INVESTMENT_AUTOSAVE_CONTACT,
    ]);
    return res.rows[0]?.needs === true;
  };

  try {
    return await read(true);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('relation "user_company_membership" does not exist')) {
      throw err;
    }
    return read(false);
  }
}

/**
 * Distinct deal ids where this user appears on `deal_member` as Co-sponsor
 * (portal user id or contact email match).
 */
export async function listDealIdsWhereViewerIsCoSponsor(
  userId: string,
  organizationId?: string | null,
): Promise<string[]> {
  const orgId = normalizeOrganizationUuid(organizationId);
  const inOrgMember = sqlDealInOrganization("dm.deal_id").replaceAll(
    "$ORG$",
    "$3",
  );
  const inOrgInvestment = sqlDealInOrganization("di.deal_id").replaceAll(
    "$ORG$",
    "$3",
  );
  const res = await pool.query<{ deal_id: string }>(
    `SELECT DISTINCT dm.deal_id::text AS deal_id
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND lower(trim(dm.deal_member_role)) IN ('co-sponsor', 'co sponsor')
       AND ${inOrgMember}
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION
     SELECT DISTINCT di.deal_id::text AS deal_id
     FROM deal_investment di
     INNER JOIN users u ON u.id = $1::uuid
     WHERE di.is_draft = false
       AND lower(trim(di.investor_role)) IN ('co-sponsor', 'co sponsor')
       AND trim(di.contact_id) <> $2
       AND ${inOrgInvestment}
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )`,
    [userId, DEAL_INVESTMENT_AUTOSAVE_CONTACT, orgId],
  );
  return [
    ...new Set(
      res.rows
        .map((r) => String(r.deal_id ?? "").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Co-sponsors in the selected company (not company admin, not Lead/Admin
 * sponsor on a deal of that company) get a narrowed Contacts list: investors
 * whose Sponsor name is them, plus contacts they created. A lead role in
 * another company does not widen this list.
 */
export async function viewerShouldSeeOnlySelfCreatedContacts(
  userId: string,
  roleForScope?: string | null,
  organizationId?: string | null,
): Promise<boolean> {
  const uid = String(userId ?? "").trim();
  if (!uid) return false;
  const orgId = normalizeOrganizationUuid(organizationId);
  const [leadOrAdmin, coDealIds] = await Promise.all([
    viewerIsLeadOrAdminSponsorOnAnyDeal(uid, orgId),
    listDealIdsWhereViewerIsCoSponsor(uid, orgId),
  ]);
  return viewerSeesOnlyOwnContactsInSelectedCompany({
    roleInSelectedCompany: roleForScope,
    isLeadOrAdminSponsorInSelectedCompany: leadOrAdmin,
    isCoSponsorInSelectedCompany: coDealIds.length > 0,
  });
}

/**
 * True if this user has any `deal_member` row with a non-empty role that is
 * **not** Co-sponsor (e.g. Lead Sponsor, admin sponsor, LP investors).
 * Used to avoid narrowing the syndication dashboard to co-sponsor-only deals
 * when they also hold another roster role somewhere.
 */
export async function viewerHasNonCoSponsorDealMemberRole(
  userId: string,
): Promise<boolean> {
  const res = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND trim(dm.deal_member_role) <> ''
       AND lower(trim(dm.deal_member_role)) NOT IN ('co-sponsor', 'co sponsor')
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     LIMIT 1`,
    [userId],
  );
  return res.rows.length > 0;
}

/** True when this user is a co-sponsor on at least one deal. Stops at the first row. */
export async function viewerIsCoSponsorOnAnyDeal(
  userId: string,
): Promise<boolean> {
  const uid = String(userId ?? "").trim();
  if (!uid) return false;
  const res = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND lower(trim(dm.deal_member_role)) IN ('co-sponsor', 'co sponsor')
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION ALL
     SELECT 1 AS ok
     FROM deal_investment di
     INNER JOIN users u ON u.id = $1::uuid
     WHERE di.is_draft = false
       AND lower(trim(di.investor_role)) IN ('co-sponsor', 'co sponsor')
       AND trim(di.contact_id) <> $2
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     LIMIT 1`,
    [uid, DEAL_INVESTMENT_AUTOSAVE_CONTACT],
  );
  return res.rows.length > 0;
}

/**
 * Lead Sponsor / Admin sponsor stored on `deal_member.deal_member_role` or
 * `deal_investment.investor_role`. Matches the same variants as
 * {@link classifyDealMemberRoleRaw} (spaces, underscores, “lead … sponsor”).
 */
const SQL_ROLE_IS_LEAD_OR_ADMIN = `(
  lower(trim(%COL%)) IN ('lead sponsor', 'lead_sponsor', 'admin sponsor', 'admin_sponsor')
  OR (
    position('lead' in lower(trim(%COL%))) > 0
    AND position('sponsor' in lower(trim(%COL%))) > 0
  )
)`;

function sqlRoleIsLeadOrAdmin(columnSql: string): string {
  return SQL_ROLE_IS_LEAD_OR_ADMIN.replaceAll("%COL%", columnSql);
}

const SQL_ROLE_IS_LEAD = `(
  lower(trim(%COL%)) IN ('lead sponsor', 'lead_sponsor')
  OR (
    position('lead' in lower(trim(%COL%))) > 0
    AND position('sponsor' in lower(trim(%COL%))) > 0
    AND position('admin' in lower(trim(%COL%))) = 0
  )
)`;

function sqlRoleIsLead(columnSql: string): string {
  return SQL_ROLE_IS_LEAD.replaceAll("%COL%", columnSql);
}

/**
 * Distinct deal ids where this user is Lead Sponsor or Admin sponsor
 * (`deal_member` or `deal_investment`, portal user id or contact email match).
 */
function sqlDealInOrganization(dealIdSql: string): string {
  return `(
    $ORG$::uuid IS NULL
    OR EXISTS (
      SELECT 1 FROM add_deal_form scoped_deal
      WHERE scoped_deal.id = ${dealIdSql}
        AND scoped_deal.organization_id = $ORG$::uuid
    )
  )`;
}

export async function listDealIdsWhereViewerIsLeadOrAdminSponsor(
  userId: string,
  organizationId?: string | null,
): Promise<string[]> {
  const uid = String(userId ?? "").trim();
  if (!uid) return [];
  const orgId = normalizeOrganizationUuid(organizationId);
  const orgParam = orgId ?? null;
  const inOrgMember = sqlDealInOrganization("dm.deal_id").replaceAll(
    "$ORG$",
    "$3",
  );
  const inOrgInvestment = sqlDealInOrganization("di.deal_id").replaceAll(
    "$ORG$",
    "$3",
  );
  const res = await pool.query<{ deal_id: string }>(
    `SELECT DISTINCT dm.deal_id::text AS deal_id
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND ${sqlRoleIsLeadOrAdmin("dm.deal_member_role")}
       AND ${inOrgMember}
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION
     SELECT DISTINCT di.deal_id::text AS deal_id
     FROM deal_investment di
     INNER JOIN users u ON u.id = $1::uuid
     WHERE di.is_draft = false
       AND ${sqlRoleIsLeadOrAdmin("di.investor_role")}
       AND trim(di.contact_id) <> $2
       AND ${inOrgInvestment}
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )`,
    [uid, DEAL_INVESTMENT_AUTOSAVE_CONTACT, orgParam],
  );
  return [
    ...new Set(
      res.rows
        .map((r) => String(r.deal_id ?? "").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Distinct deal ids where this user is Lead Sponsor
 * (`deal_member` or `deal_investment`, portal user id or contact email match).
 */
/**
 * Among `dealIds`, those where the viewer is a co-sponsor and not lead/admin.
 * Scoped to the given deals so opening one deal does not scan every roster row.
 */
export async function listCoSponsorOnlyDealIdsForViewerAmong(
  userId: string,
  dealIds: string[],
): Promise<string[]> {
  const uid = String(userId ?? "").trim();
  const ids = [
    ...new Set(dealIds.map((id) => String(id ?? "").trim()).filter(Boolean)),
  ];
  if (!uid || ids.length === 0) return [];
  const res = await pool.query<{ deal_id: string }>(
    `WITH roles AS (
       SELECT dm.deal_id::text AS deal_id,
         CASE
           WHEN ${sqlRoleIsLeadOrAdmin("dm.deal_member_role")} THEN 'lead'
           WHEN lower(trim(dm.deal_member_role)) IN ('co-sponsor', 'co sponsor') THEN 'co'
           ELSE 'other'
         END AS kind
       FROM deal_member dm
       INNER JOIN users u ON u.id = $1::uuid
       WHERE dm.deal_id = ANY($3::uuid[])
         AND dm.is_draft = false
         AND (
           trim(dm.contact_member_id) = u.id::text
           OR EXISTS (
             SELECT 1 FROM contact c
             WHERE c.id::text = trim(both from dm.contact_member_id)
               AND lower(trim(c.email)) = lower(trim(u.email))
           )
         )
       UNION ALL
       SELECT di.deal_id::text AS deal_id,
         CASE
           WHEN ${sqlRoleIsLeadOrAdmin("di.investor_role")} THEN 'lead'
           WHEN lower(trim(di.investor_role)) IN ('co-sponsor', 'co sponsor') THEN 'co'
           ELSE 'other'
         END AS kind
       FROM deal_investment di
       INNER JOIN users u ON u.id = $1::uuid
       WHERE di.deal_id = ANY($3::uuid[])
         AND di.is_draft = false
         AND trim(di.contact_id) <> $2
         AND (
           trim(di.contact_id) = u.id::text
           OR EXISTS (
             SELECT 1 FROM contact c
             WHERE c.id::text = trim(di.contact_id)
               AND lower(trim(c.email)) = lower(trim(u.email))
           )
         )
     )
     SELECT deal_id
     FROM roles
     GROUP BY deal_id
     HAVING bool_or(kind = 'co') AND NOT bool_or(kind = 'lead')`,
    [uid, DEAL_INVESTMENT_AUTOSAVE_CONTACT, ids],
  );
  return res.rows
    .map((r) => String(r.deal_id ?? "").trim())
    .filter(Boolean);
}

export async function listDealIdsWhereViewerIsLeadSponsor(
  userId: string,
): Promise<string[]> {
  const uid = String(userId ?? "").trim();
  if (!uid) return [];
  const res = await pool.query<{ deal_id: string }>(
    `SELECT DISTINCT dm.deal_id::text AS deal_id
     FROM deal_member dm
     INNER JOIN users u ON u.id = $1::uuid
     WHERE dm.is_draft = false
       AND ${sqlRoleIsLead("dm.deal_member_role")}
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION
     SELECT DISTINCT di.deal_id::text AS deal_id
     FROM deal_investment di
     INNER JOIN users u ON u.id = $1::uuid
     WHERE di.is_draft = false
       AND ${sqlRoleIsLead("di.investor_role")}
       AND trim(di.contact_id) <> $2
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )`,
    [uid, DEAL_INVESTMENT_AUTOSAVE_CONTACT],
  );
  return [
    ...new Set(
      res.rows
        .map((r) => String(r.deal_id ?? "").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * True when the viewer appears on any deal as Lead Sponsor or Admin sponsor
 * (portal user id or contact email match). Used so sponsor team sees full-company
 * CRM contacts (including portal/member rows), same as company admin, plus
 * investors on those deals.
 */
export async function viewerIsLeadOrAdminSponsorOnAnyDeal(
  userId: string,
  organizationId?: string | null,
): Promise<boolean> {
  const ids = await listDealIdsWhereViewerIsLeadOrAdminSponsor(
    userId,
    organizationId,
  );
  return ids.length > 0;
}

/** Lead Sponsor, Admin sponsor, or Co-sponsor on any deal roster. */
export async function viewerIsDealSponsorOnAnyDeal(
  userId: string,
): Promise<boolean> {
  const uid = String(userId ?? "").trim();
  if (!uid) return false;
  if (await viewerIsLeadOrAdminSponsorOnAnyDeal(uid)) return true;
  const coIds = await listDealIdsWhereViewerIsCoSponsor(uid);
  return coIds.length > 0;
}

const SPONSOR_ROLES_IN =
  "('lead sponsor', 'admin sponsor', 'co-sponsor', 'co sponsor')";

/**
 * True when this portal user appears on `deal_member` for the deal in a Lead / Admin /
 * Co-sponsor role (id or contact email match).
 */
/** True when the portal user is Co-sponsor on this deal (not Lead / Admin). */
export async function isPortalUserCoSponsorOnDeal(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveViewerDealMemberRoleOnDeal(dealId, userId);
  return role === "co_sponsor";
}

/**
 * Offering overview SEC type and close date: lead sponsor, admin sponsor,
 * company admin, or platform admin.
 */
export async function viewerMayEditDealSecTypeAndCloseDate(
  dealId: string,
  userId: string,
  actorRole: string | null | undefined,
): Promise<boolean> {
  if (isPlatformAdminRole(actorRole) || isCompanyAdminRole(actorRole)) {
    return true;
  }
  return isPortalUserLeadOrAdminSponsorOnDeal(dealId, userId);
}

/** True when the portal user is Lead Sponsor or Admin sponsor on this deal. */
export async function isPortalUserLeadOrAdminSponsorOnDeal(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveViewerDealMemberRoleOnDeal(dealId, userId);
  return role === "lead_sponsor" || role === "admin_sponsor";
}

/** Lead Sponsor, Admin sponsor, or Co-sponsor on this deal. */
export async function isPortalUserDealSponsorOnDeal(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveViewerDealMemberRoleOnDeal(dealId, userId);
  return (
    role === "lead_sponsor" ||
    role === "admin_sponsor" ||
    role === "co_sponsor"
  );
}

/**
 * Deal profile PUT (name, stage, property, etc.): co-sponsors and LP roster
 * members cannot edit. Lead / admin sponsor and same-org workspace viewers can.
 * A syndicator who only sees the deal because a peer sponsors it in another
 * organization cannot edit it.
 */
export function viewerDealMemberRoleMayEditDealProfile(
  role: ViewerDealMemberRoleKind,
): boolean {
  return role !== "co_sponsor" && role !== "lp_investor";
}

export async function viewerMayEditDealProfile(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveViewerDealMemberRoleOnDeal(dealId, userId);
  if (role === "lead_sponsor" || role === "admin_sponsor") return true;
  if (!viewerDealMemberRoleMayEditDealProfile(role)) return false;

  const uid = String(userId ?? "").trim();
  const [actor] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, uid))
    .limit(1);
  const actorRole = String(actor?.role ?? "").trim();
  if (isPlatformAdminRole(actorRole)) return true;

  const orgIds = await listOrganizationIdsForUser(uid);
  if (
    orgIds.length === 0 &&
    (actorRole === PLATFORM_USER || actorRole === LEGACY_USER)
  ) {
    return true;
  }

  const [deal] = await db
    .select({
      organizationId: addDealForm.organizationId,
      owningEntityName: addDealForm.owningEntityName,
    })
    .from(addDealForm)
    .where(eq(addDealForm.id, dealId))
    .limit(1);
  if (!deal) return false;
  const dealOrg = String(deal.organizationId ?? "").trim().toLowerCase();
  for (const orgId of orgIds) {
    if (dealOrg && dealOrg === orgId) return true;
    if (dealOrg) continue;
    const [company] = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, orgId))
      .limit(1);
    const companyName = String(company?.name ?? "").trim().toLowerCase();
    const owning = String(deal.owningEntityName ?? "").trim().toLowerCase();
    if (companyName && owning && companyName === owning) return true;
  }
  return false;
}

/**
 * Approve fund: Lead / Admin sponsor, platform admin, or company admin of the
 * deal’s organization.
 */
export async function viewerCanApproveDealFundOnDeal(params: {
  dealId: string;
  userId: string;
  userRole?: string | null;
}): Promise<boolean> {
  const dealId = String(params.dealId ?? "").trim();
  const userId = String(params.userId ?? "").trim();
  if (!dealId || !userId) return false;
  if (await isPortalUserLeadOrAdminSponsorOnDeal(dealId, userId)) return true;
  const role = String(params.userRole ?? "").trim();
  if (isPlatformAdminRole(role)) return true;
  if (!isCompanyAdminRole(role)) return false;
  const [deal] = await db
    .select({ organizationId: addDealForm.organizationId })
    .from(addDealForm)
    .where(eq(addDealForm.id, dealId))
    .limit(1);
  const orgId = String(deal?.organizationId ?? "").trim();
  if (!orgId) return false;
  return userHasAccessToOrganization(userId, orgId);
}

/** True when the portal user is Lead Sponsor on this deal (id or contact email match). */
export async function isPortalUserLeadSponsorOnDeal(
  dealId: string,
  userId: string,
): Promise<boolean> {
  const role = await resolveViewerDealMemberRoleOnDeal(dealId, userId);
  return role === "lead_sponsor";
}

export async function isPortalUserSponsorOnDeal(
  dealId: string,
  sponsorUserId: string,
): Promise<boolean> {
  const d = String(dealId ?? "").trim();
  const s = String(sponsorUserId ?? "").trim();
  if (!d || !s) return false;
  const res = await pool.query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM deal_member dm
     INNER JOIN users u ON u.id = $2::uuid
     WHERE dm.deal_id = $1::uuid
       AND dm.is_draft = false
       AND lower(trim(dm.deal_member_role)) IN ${SPONSOR_ROLES_IN}
       AND (
         trim(dm.contact_member_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from dm.contact_member_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     UNION ALL
     SELECT 1 AS ok
     FROM deal_investment di
     INNER JOIN users u ON u.id = $2::uuid
     WHERE di.deal_id = $1::uuid
       AND di.is_draft = false
       AND lower(trim(di.investor_role)) IN ${SPONSOR_ROLES_IN}
       AND trim(di.contact_id) <> '__portal_investment_autosave__'
       AND (
         trim(di.contact_id) = u.id::text
         OR EXISTS (
           SELECT 1 FROM contact c
           WHERE c.id::text = trim(both from di.contact_id)
             AND lower(trim(c.email)) = lower(trim(u.email))
         )
       )
     LIMIT 1`,
    [d, s],
  );
  return res.rows.length > 0;
}

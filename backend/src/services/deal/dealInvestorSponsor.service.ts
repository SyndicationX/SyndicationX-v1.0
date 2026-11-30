import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../database/db.js";
import {
  DEAL_PARTICIPANT,
  INVESTOR,
  ORG_DIRECTORY_MEMBER_ROLES,
} from "../../constants/roles.js";
import { listUserCompanyMemberships } from "../auth/userCompanyMembership.service.js";
import { resolveOrganizationIdForUserId } from "../org/orgResolution.service.js";
import {
  companies,
  contact,
  dealInvestment,
  dealLpInvestor,
  dealMember,
  userCompanyMembership,
  users,
} from "../../schema/schema.js";
import { listEquivalentPortalUserIdsBySeeds } from "./dealMemberScope.service.js";
import {
  isDealTeamRosterRole,
  loadRosterAddedByMaps,
  mapContactIdsToCanonicalCommitmentKeys,
  resolveDealLeadSponsorFallback,
  resolveInvestorRowAddedByUserId,
} from "./dealInvestment.service.js";
import {
  DealLeadSponsorValidationError,
  leadSponsorContactKeysForDeal,
  saveDealMemberRoleForDeal,
} from "./dealMember.service.js";
import { isDealRosterEligibilityError } from "../user/portalUserRosterGuard.service.js";
import { sendInvestorSponsorUpdatedEmails } from "./investorSponsorUpdatedEmail.service.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STAFF_ROLES = new Set<string>(ORG_DIRECTORY_MEMBER_ROLES);

export type InvestorSponsorChoice = {
  userId: string;
  displayName: string;
  email: string;
};

export type InvestorSponsorOptions = {
  companyName: string;
  currentSponsorUserId: string;
  sponsors: InvestorSponsorChoice[];
};

type SponsorUpdateResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

type StaffRow = {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  role: string | null;
  userStatus: string | null;
};

function looksLikeUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

function contactKey(raw: string | null | undefined): string {
  return String(raw ?? "").trim().toLowerCase();
}

function personName(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  email: string | null | undefined,
): string {
  const name = `${String(firstName ?? "").trim()} ${String(lastName ?? "").trim()}`.trim();
  if (name) return name;
  const mail = String(email ?? "").trim();
  return mail || "Sponsor";
}

function isActiveStaff(row: StaffRow): boolean {
  const status = String(row.userStatus ?? "").trim().toLowerCase();
  if (status && status !== "active") return false;
  const role = String(row.role ?? "").trim();
  if (!role || role === INVESTOR || role === DEAL_PARTICIPANT) return false;
  return STAFF_ROLES.has(role);
}

/** Labels the General Partners tab already recognizes. */
const STORED_SPONSOR_ROLE: Record<string, string> = {
  "lead sponsor": "Lead Sponsor",
  "admin sponsor": "admin sponsor",
  "co sponsor": "Co-sponsor",
};

/** Lead Sponsor, Admin sponsor, or Co-sponsor, in the form stored on the roster. */
export function canonicalSponsorRosterRole(
  role: string | null | undefined,
): string | null {
  const normalized = String(role ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return STORED_SPONSOR_ROLE[normalized] ?? null;
}

function sponsorRoleStrength(role: string): number {
  if (role === "Lead Sponsor") return 3;
  if (role === "admin sponsor") return 2;
  if (role === "Co-sponsor") return 1;
  return 0;
}

/**
 * Role to give a sponsor who is not already on General Partners.
 * A second Lead Sponsor is not created; the deal already has one.
 * When the previous sponsor is the Lead Sponsor, the new person is added as
 * an Admin sponsor so their Investors committed total has a roster row.
 * An Admin sponsor is preferred over a Co-sponsor row for the same person.
 */
export function sponsorRoleForNewGeneralPartner(input: {
  previousRoles: (string | null | undefined)[];
  nextAlreadyOnRoster: boolean;
}): string | null {
  if (input.nextAlreadyOnRoster) return null;
  let best: string | null = null;
  let strength = 0;
  for (const raw of input.previousRoles) {
    const role = canonicalSponsorRosterRole(raw);
    if (!role) continue;
    const nextStrength = sponsorRoleStrength(role);
    if (nextStrength > strength) {
      strength = nextStrength;
      best = role;
    }
  }
  if (!best) return null;
  if (best === "Lead Sponsor") return "admin sponsor";
  return best;
}

/**
 * Company staff stay in the move-to list only while they are still a sponsor
 * on this deal. Someone already removed from General Partners is left out.
 */
export function keepSponsorsStillOnDeal<T extends { id: string }>(
  staff: T[],
  onDealSponsorUserIds: ReadonlySet<string>,
  removingUserIds: ReadonlySet<string>,
): T[] {
  return staff.filter((row) => {
    const id = String(row.id ?? "").trim().toLowerCase();
    if (!id || removingUserIds.has(id)) return false;
    return onDealSponsorUserIds.has(id);
  });
}

function toChoice(row: StaffRow): InvestorSponsorChoice {
  const email = String(row.email ?? "").trim();
  return {
    userId: String(row.id),
    displayName: personName(row.firstName, row.lastName, email),
    email,
  };
}

async function sponsorCompany(
  sponsorUserId: string,
): Promise<{ ids: string[]; names: string[] }> {
  const memberships = await listUserCompanyMemberships(sponsorUserId);
  if (memberships.length > 0) {
    const ids: string[] = [];
    const names: string[] = [];
    for (const membership of memberships) {
      const id = String(membership.companyId ?? "").trim();
      if (!looksLikeUuid(id) || ids.includes(id)) continue;
      ids.push(id);
      const name = String(membership.companyName ?? "").trim();
      if (name) names.push(name);
    }
    return { ids, names };
  }
  const orgId = String(
    (await resolveOrganizationIdForUserId(sponsorUserId)) ?? "",
  ).trim();
  if (!looksLikeUuid(orgId)) return { ids: [], names: [] };
  const [company] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, orgId))
    .limit(1);
  const name = String(company?.name ?? "").trim();
  return { ids: [orgId], names: name ? [name] : [] };
}

/** True when both users belong to at least one of the same companies. */
export async function sponsorUsersShareCompany(
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  const a = String(userIdA ?? "").trim();
  const b = String(userIdB ?? "").trim();
  if (!looksLikeUuid(a) || !looksLikeUuid(b)) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const [companyA, companyB] = await Promise.all([
    sponsorCompany(a),
    sponsorCompany(b),
  ]);
  const ids = new Set(companyA.ids.map((id) => id.toLowerCase()));
  return companyB.ids.some((id) => ids.has(id.toLowerCase()));
}

async function investorContactSeeds(
  dealId: string,
  rowId: string,
): Promise<string[]> {
  const seeds: string[] = [];
  const [investment] = await db
    .select({ contactId: dealInvestment.contactId })
    .from(dealInvestment)
    .where(and(eq(dealInvestment.dealId, dealId), eq(dealInvestment.id, rowId)))
    .limit(1);
  if (investment?.contactId) seeds.push(String(investment.contactId));

  const [lp] = await db
    .select({ contactMemberId: dealLpInvestor.contactMemberId })
    .from(dealLpInvestor)
    .where(and(eq(dealLpInvestor.dealId, dealId), eq(dealLpInvestor.id, rowId)))
    .limit(1);
  if (lp?.contactMemberId) seeds.push(String(lp.contactMemberId));

  const [member] = await db
    .select({ contactMemberId: dealMember.contactMemberId })
    .from(dealMember)
    .where(and(eq(dealMember.dealId, dealId), eq(dealMember.id, rowId)))
    .limit(1);
  if (member?.contactMemberId) seeds.push(String(member.contactMemberId));
  return [...new Set(seeds.map((id) => id.trim()).filter(Boolean))];
}

async function currentSponsorUserId(
  dealId: string,
  rowId: string,
  contactIds: string[],
): Promise<string> {
  const maps = await loadRosterAddedByMaps(dealId);
  const rawToCanonical = await mapContactIdsToCanonicalCommitmentKeys([
    ...maps.byContactKey.keys(),
    ...contactIds,
    rowId,
  ]);
  for (const contactId of contactIds) {
    const resolved = resolveInvestorRowAddedByUserId(
      { id: rowId, contactId },
      maps.byContactKey,
      maps.byLpRowId,
      rawToCanonical,
      maps.lpContactKeys,
    );
    const id = String(resolved ?? "").trim();
    if (looksLikeUuid(id)) return id;
  }
  const fallback = await resolveDealLeadSponsorFallback(dealId);
  const leadId = String(fallback.userId ?? "").trim();
  return looksLikeUuid(leadId) ? leadId : "";
}

async function listCompanyStaff(companyIds: string[]): Promise<StaffRow[]> {
  if (companyIds.length === 0) return [];
  const byOrg = await db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      role: users.role,
      userStatus: users.userStatus,
    })
    .from(users)
    .where(inArray(users.organizationId, companyIds));

  let byMembership: StaffRow[] = [];
  try {
    byMembership = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        userStatus: users.userStatus,
      })
      .from(users)
      .innerJoin(
        userCompanyMembership,
        eq(userCompanyMembership.userId, users.id),
      )
      .where(inArray(userCompanyMembership.companyId, companyIds));
  } catch (err) {
    let cur: unknown = err;
    let missing = false;
    for (let i = 0; i < 4; i += 1) {
      if (!cur || typeof cur !== "object") break;
      const e = cur as { code?: string; message?: string; cause?: unknown };
      const msg = String(e.message ?? "");
      if (
        e.code === "42P01" ||
        msg.includes('relation "user_company_membership" does not exist')
      ) {
        missing = true;
        break;
      }
      cur = e.cause;
    }
    if (!missing) throw err;
  }

  const seen = new Set<string>();
  const staff: StaffRow[] = [];
  for (const row of [...byMembership, ...byOrg]) {
    const id = String(row.id ?? "").trim().toLowerCase();
    if (!id || seen.has(id) || !isActiveStaff(row)) continue;
    seen.add(id);
    staff.push(row);
  }
  return staff;
}

async function loadInvestorSponsorContext(
  dealId: string,
  rowId: string,
): Promise<
  | {
      ok: true;
      companyName: string;
      currentSponsorUserId: string;
      sponsors: InvestorSponsorChoice[];
      contactIds: string[];
    }
  | { ok: false; status: number; message: string }
> {
  if (!looksLikeUuid(dealId) || !looksLikeUuid(rowId)) {
    return { ok: false, status: 400, message: "Invalid investor." };
  }
  const contactIds = await investorContactSeeds(dealId, rowId);
  if (contactIds.length === 0) {
    return { ok: false, status: 404, message: "Investor not found on this deal." };
  }
  const sponsorUserId = await currentSponsorUserId(dealId, rowId, contactIds);
  if (!sponsorUserId) {
    return {
      ok: false,
      status: 400,
      message: "This investor does not have a sponsor to update.",
    };
  }
  const company = await sponsorCompany(sponsorUserId);
  if (company.ids.length === 0) {
    return {
      ok: false,
      status: 400,
      message: "This investor's sponsor is not linked to a company.",
    };
  }
  const staff = await listCompanyStaff(company.ids);
  const sponsors = staff
    .map(toChoice)
    .sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, {
        sensitivity: "base",
      }),
    );
  if (!sponsors.some((s) => s.userId.toLowerCase() === sponsorUserId.toLowerCase())) {
    const [current] = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        userStatus: users.userStatus,
      })
      .from(users)
      .where(eq(users.id, sponsorUserId))
      .limit(1);
    if (current) sponsors.unshift(toChoice(current));
  }
  return {
    ok: true,
    companyName: company.names.join(", "),
    currentSponsorUserId: sponsorUserId,
    sponsors,
    contactIds,
  };
}

/** People in the investor's current sponsor company that a lead sponsor may assign. */
export async function listInvestorSponsorOptions(
  dealId: string,
  rowId: string,
): Promise<
  { ok: true; options: InvestorSponsorOptions } | { ok: false; status: number; message: string }
> {
  const ctx = await loadInvestorSponsorContext(dealId, rowId);
  if (!ctx.ok) return ctx;
  return {
    ok: true,
    options: {
      companyName: ctx.companyName,
      currentSponsorUserId: ctx.currentSponsorUserId,
      sponsors: ctx.sponsors,
    },
  };
}

/**
 * Point this investor's Sponsor name at another person in the same sponsor company.
 * Updates `deal_lp_investor.added_by` and the matching investor `deal_member.added_by`.
 * When that person is not already on General Partners, they are added with the
 * previous sponsor's role (Admin sponsor stays Admin sponsor, Co-sponsor stays
 * Co-sponsor).
 */
export async function updateInvestorSponsor(params: {
  dealId: string;
  rowId: string;
  sponsorUserId: string;
  actorUserId?: string;
}): Promise<SponsorUpdateResult> {
  const nextId = String(params.sponsorUserId ?? "").trim();
  if (!looksLikeUuid(nextId)) {
    return { ok: false, status: 400, message: "Choose a sponsor." };
  }
  const ctx = await loadInvestorSponsorContext(params.dealId, params.rowId);
  if (!ctx.ok) return ctx;
  const allowed = ctx.sponsors.some(
    (s) => s.userId.toLowerCase() === nextId.toLowerCase(),
  );
  if (!allowed) {
    return {
      ok: false,
      status: 400,
      message: "Choose a sponsor from this investor's sponsor company.",
    };
  }
  if (ctx.currentSponsorUserId.toLowerCase() === nextId.toLowerCase()) {
    return { ok: true };
  }

  const [lpRows, memberRows, investmentRows] = await Promise.all([
    db
      .select({
        id: dealLpInvestor.id,
        contactMemberId: dealLpInvestor.contactMemberId,
        investorName: dealLpInvestor.investorName,
      })
      .from(dealLpInvestor)
      .where(eq(dealLpInvestor.dealId, params.dealId)),
    db
      .select({
        id: dealMember.id,
        contactMemberId: dealMember.contactMemberId,
        dealMemberRole: dealMember.dealMemberRole,
        isDraft: dealMember.isDraft,
      })
      .from(dealMember)
      .where(eq(dealMember.dealId, params.dealId)),
    db
      .select({
        contactId: dealInvestment.contactId,
        investorRole: dealInvestment.investor_role,
        isDraft: dealInvestment.isDraft,
      })
      .from(dealInvestment)
      .where(eq(dealInvestment.dealId, params.dealId)),
  ]);

  const rawIds = [
    ...ctx.contactIds,
    ctx.currentSponsorUserId,
    nextId,
    ...lpRows.map((row) => row.contactMemberId),
    ...memberRows.map((row) => row.contactMemberId),
    ...investmentRows.map((row) => row.contactId),
  ];
  const canonical = await mapContactIdsToCanonicalCommitmentKeys(rawIds);
  const seedCanons = new Set(
    ctx.contactIds.map((id) => {
      const key = contactKey(id);
      return canonical.get(key) ?? `id:${key}`;
    }),
  );
  const seedKeys = new Set(ctx.contactIds.map((id) => contactKey(id)));
  const samePerson = (raw: string | null | undefined) => {
    const key = contactKey(raw);
    if (!key) return false;
    if (seedKeys.has(key)) return true;
    return seedCanons.has(canonical.get(key) ?? `id:${key}`);
  };

  const rowKey = contactKey(params.rowId);
  const lpIds = lpRows
    .filter(
      (row) =>
        samePerson(row.contactMemberId) || contactKey(row.id) === rowKey,
    )
    .map((row) => row.id);
  const memberIds = memberRows
    .filter(
      (row) =>
        samePerson(row.contactMemberId) || contactKey(row.id) === rowKey,
    )
    .map((row) => row.id);

  if (lpIds.length === 0 && memberIds.length === 0) {
    return {
      ok: false,
      status: 400,
      message: "This investor has no sponsor record to update.",
    };
  }

  const personCanon = (raw: string | null | undefined) => {
    const key = contactKey(raw);
    if (!key) return "";
    return canonical.get(key) ?? `id:${key}`;
  };
  const previousCanon = personCanon(ctx.currentSponsorUserId);
  const nextCanon = personCanon(nextId);
  const memberRolesFor = (canon: string) => {
    if (!canon) return [];
    return memberRows
      .filter(
        (row) => !row.isDraft && personCanon(row.contactMemberId) === canon,
      )
      .map((row) => row.dealMemberRole);
  };
  const investmentRolesFor = (canon: string) => {
    if (!canon) return [];
    return investmentRows
      .filter((row) => !row.isDraft && personCanon(row.contactId) === canon)
      .map((row) => row.investorRole);
  };
  const roleToAssign = sponsorRoleForNewGeneralPartner({
    previousRoles: [
      ...memberRolesFor(previousCanon),
      ...investmentRolesFor(previousCanon),
    ],
    nextAlreadyOnRoster: memberRolesFor(nextCanon).some(
      (role) => canonicalSponsorRosterRole(role) != null,
    ),
  });
  if (roleToAssign) {
    const actor = String(params.actorUserId ?? "").trim();
    try {
      await saveDealMemberRoleForDeal(params.dealId, {
        contactMemberId: nextId,
        dealMemberRole: roleToAssign,
        sendInvitationMail: "no",
        addedByUserId: looksLikeUuid(actor) ? actor : nextId,
      });
    } catch (err) {
      if (
        err instanceof DealLeadSponsorValidationError ||
        isDealRosterEligibilityError(err)
      ) {
        return { ok: false, status: 400, message: err.message };
      }
      throw err;
    }
  }

  const now = new Date();
  if (lpIds.length > 0) {
    await db
      .update(dealLpInvestor)
      .set({ addedBy: nextId, updatedAt: now })
      .where(
        and(
          eq(dealLpInvestor.dealId, params.dealId),
          inArray(dealLpInvestor.id, lpIds),
        ),
      );
  }
  if (memberIds.length > 0) {
    await db
      .update(dealMember)
      .set({ addedBy: nextId, updatedAt: now })
      .where(
        and(eq(dealMember.dealId, params.dealId), inArray(dealMember.id, memberIds)),
      );
  }

  const sponsorChoice = ctx.sponsors.find(
    (sponsor) => sponsor.userId.toLowerCase() === nextId.toLowerCase(),
  );
  const investorDisplayName =
    lpRows
      .find(
        (row) =>
          samePerson(row.contactMemberId) &&
          String(row.investorName ?? "").trim(),
      )
      ?.investorName?.trim() || "";
  try {
    await sendInvestorSponsorUpdatedEmails({
      dealId: params.dealId,
      investorContactIds: ctx.contactIds,
      investorDisplayName,
      sponsorDisplayName: sponsorChoice?.displayName || "",
      sponsorEmail: sponsorChoice?.email || "",
    });
  } catch (error: unknown) {
    console.warn("updateInvestorSponsor email:", error);
  }
  return { ok: true };
}

export type SponsorRemovalChoice = {
  userId: string;
  displayName: string;
  email: string;
  /** Lead Sponsor, Admin sponsor, or Co-sponsor when this person is already on the deal. */
  roleLabel: string;
};

export type SponsorRemovalMoveOptions = {
  investorCount: number;
  companyName: string;
  /** True when the company has no other sponsor, so the list is the lead and admin sponsors. */
  usingFallback: boolean;
  sponsors: SponsorRemovalChoice[];
};

type SponsorRemovalPlan = {
  applies: boolean;
  investorCount: number;
  companyName: string;
  usingFallback: boolean;
  sponsors: SponsorRemovalChoice[];
  lpIds: string[];
  memberIds: string[];
  investorContactIds: string[];
  investorNames: Map<string, string>;
  removedRoles: string[];
  sponsorUserIds: Set<string>;
};

const STAFF_COLUMNS = {
  id: users.id,
  email: users.email,
  firstName: users.firstName,
  lastName: users.lastName,
  role: users.role,
  userStatus: users.userStatus,
};

function roleLabelForRoster(role: string | null | undefined): string {
  const canonical = canonicalSponsorRosterRole(role);
  if (canonical === "Lead Sponsor") return "Lead Sponsor";
  if (canonical === "admin sponsor") return "Admin sponsor";
  if (canonical === "Co-sponsor") return "Co-sponsor";
  return "";
}

function rosterLabelStrength(label: string): number {
  if (label === "Lead Sponsor") return 3;
  if (label === "Admin sponsor") return 2;
  if (label === "Co-sponsor") return 1;
  return 0;
}

async function portalUserByContactId(
  contactId: string,
): Promise<StaffRow | null> {
  const id = contactId.trim();
  if (!looksLikeUuid(id)) return null;
  const [direct] = await db
    .select(STAFF_COLUMNS)
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  if (direct) return direct;
  const [crm] = await db
    .select({ email: contact.email })
    .from(contact)
    .where(eq(contact.id, id))
    .limit(1);
  const email = String(crm?.email ?? "").trim().toLowerCase();
  if (!email.includes("@")) return null;
  const [byEmail] = await db
    .select(STAFF_COLUMNS)
    .from(users)
    .where(sql`lower(trim(${users.email})) = ${email}`)
    .limit(1);
  return byEmail ?? null;
}

async function loadSponsorRemovalPlan(
  dealId: string,
  rowId: string,
): Promise<
  { ok: true; plan: SponsorRemovalPlan } | { ok: false; status: number; message: string }
> {
  const empty = (): SponsorRemovalPlan => ({
    applies: false,
    investorCount: 0,
    companyName: "",
    usingFallback: false,
    sponsors: [],
    lpIds: [],
    memberIds: [],
    investorContactIds: [],
    investorNames: new Map(),
    removedRoles: [],
    sponsorUserIds: new Set(),
  });
  if (!looksLikeUuid(dealId) || !looksLikeUuid(rowId)) {
    return { ok: false, status: 400, message: "Invalid member." };
  }

  let contactId = "";
  const [memberHit] = await db
    .select({ contactMemberId: dealMember.contactMemberId })
    .from(dealMember)
    .where(and(eq(dealMember.dealId, dealId), eq(dealMember.id, rowId)))
    .limit(1);
  contactId = String(memberHit?.contactMemberId ?? "").trim();
  if (!contactId) {
    const [investmentHit] = await db
      .select({ contactId: dealInvestment.contactId })
      .from(dealInvestment)
      .where(and(eq(dealInvestment.dealId, dealId), eq(dealInvestment.id, rowId)))
      .limit(1);
    contactId = String(investmentHit?.contactId ?? "").trim();
  }
  if (!contactId) return { ok: true, plan: empty() };

  const [lpRows, memberRows] = await Promise.all([
    db
      .select({
        id: dealLpInvestor.id,
        contactMemberId: dealLpInvestor.contactMemberId,
        addedBy: dealLpInvestor.addedBy,
        isDraft: dealLpInvestor.isDraft,
        investorName: dealLpInvestor.investorName,
      })
      .from(dealLpInvestor)
      .where(eq(dealLpInvestor.dealId, dealId)),
    db
      .select({
        id: dealMember.id,
        contactMemberId: dealMember.contactMemberId,
        addedBy: dealMember.addedBy,
        dealMemberRole: dealMember.dealMemberRole,
        isDraft: dealMember.isDraft,
      })
      .from(dealMember)
      .where(eq(dealMember.dealId, dealId)),
  ]);

  const canonical = await mapContactIdsToCanonicalCommitmentKeys([
    contactId,
    ...memberRows.map((row) => row.contactMemberId),
    ...lpRows.map((row) => row.contactMemberId),
  ]);
  const canonOf = (raw: string | null | undefined) => {
    const key = contactKey(raw);
    if (!key) return "";
    return canonical.get(key) ?? `id:${key}`;
  };
  const sponsorCanon = canonOf(contactId);
  const sameSponsor = (raw: string | null | undefined) =>
    Boolean(sponsorCanon) && canonOf(raw) === sponsorCanon;

  const sponsorRoleRows = memberRows.filter(
    (row) =>
      !row.isDraft &&
      sameSponsor(row.contactMemberId) &&
      canonicalSponsorRosterRole(row.dealMemberRole) != null,
  );
  if (sponsorRoleRows.length === 0) return { ok: true, plan: empty() };

  const leadKeys = await leadSponsorContactKeysForDeal(dealId);
  const removingLastLead =
    [...leadKeys].some((key) => canonOf(key) === sponsorCanon) &&
    [...leadKeys].filter((key) => canonOf(key) !== sponsorCanon).length < 1;
  if (removingLastLead) return { ok: true, plan: empty() };

  const portalUser = await portalUserByContactId(contactId);
  const sponsorUserId = String(portalUser?.id ?? "").trim();
  const sponsorUserIds = new Set<string>();
  if (looksLikeUuid(sponsorUserId)) {
    sponsorUserIds.add(sponsorUserId.toLowerCase());
    const grouped = await listEquivalentPortalUserIdsBySeeds([sponsorUserId]);
    for (const id of grouped.get(sponsorUserId.toLowerCase()) ?? []) {
      const key = String(id ?? "").trim().toLowerCase();
      if (key) sponsorUserIds.add(key);
    }
  }

  const investorNames = new Map<string, string>();
  const investorContactKeys = new Set<string>();
  const investorCanons = new Set<string>();
  const lpIds: string[] = [];
  for (const row of lpRows) {
    if (row.isDraft) continue;
    const adder = String(row.addedBy ?? "").trim().toLowerCase();
    if (!adder || !sponsorUserIds.has(adder)) continue;
    if (sameSponsor(row.contactMemberId)) continue;
    const key = contactKey(row.contactMemberId);
    if (!key) continue;
    lpIds.push(row.id);
    investorContactKeys.add(key);
    const canon = canonOf(row.contactMemberId);
    if (canon) investorCanons.add(canon);
    const name = String(row.investorName ?? "").trim();
    if (name && !investorNames.has(key)) investorNames.set(key, name);
  }

  const memberIds: string[] = [];
  for (const row of memberRows) {
    if (row.isDraft || isDealTeamRosterRole(row.dealMemberRole)) continue;
    if (sameSponsor(row.contactMemberId)) continue;
    const adder = String(row.addedBy ?? "").trim().toLowerCase();
    const key = contactKey(row.contactMemberId);
    if (!key) continue;
    const sponsored =
      (adder && sponsorUserIds.has(adder)) || investorContactKeys.has(key);
    if (!sponsored) continue;
    if (adder && sponsorUserIds.has(adder)) {
      investorContactKeys.add(key);
      const canon = canonOf(row.contactMemberId);
      if (canon) investorCanons.add(canon);
    }
    if (investorContactKeys.has(key)) memberIds.push(row.id);
  }

  const roleByUserId = new Map<string, string>();
  const onDealSponsorUserIds = new Set<string>();
  for (const row of memberRows) {
    if (row.isDraft) continue;
    const label = roleLabelForRoster(row.dealMemberRole);
    if (!label) continue;
    const key = contactKey(row.contactMemberId);
    if (key) onDealSponsorUserIds.add(key);
    const portalUser = await portalUserByContactId(String(row.contactMemberId ?? ""));
    const portalUserId = String(portalUser?.id ?? "").trim().toLowerCase();
    if (portalUserId) onDealSponsorUserIds.add(portalUserId);
    for (const id of [key, portalUserId]) {
      if (!id) continue;
      const current = roleByUserId.get(id) ?? "";
      if (rosterLabelStrength(label) >= rosterLabelStrength(current)) {
        roleByUserId.set(id, label);
      }
    }
  }

  const company = looksLikeUuid(sponsorUserId)
    ? await sponsorCompany(sponsorUserId)
    : { ids: [], names: [] };
  const staff = company.ids.length > 0 ? await listCompanyStaff(company.ids) : [];
  const companySponsors = keepSponsorsStillOnDeal(
    staff,
    onDealSponsorUserIds,
    sponsorUserIds,
  )
    .map((row) => {
      const choice = toChoice(row);
      return {
        ...choice,
        roleLabel: roleByUserId.get(choice.userId.toLowerCase()) ?? "",
      };
    })
    .sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }),
    );

  let sponsors = companySponsors;
  let usingFallback = false;
  if (sponsors.length === 0) {
    usingFallback = true;
    const fallback: SponsorRemovalChoice[] = [];
    const seen = new Set<string>();
    for (const row of memberRows) {
      if (row.isDraft) continue;
      const label = roleLabelForRoster(row.dealMemberRole);
      if (label !== "Lead Sponsor" && label !== "Admin sponsor") continue;
      if (sameSponsor(row.contactMemberId)) continue;
      const user = await portalUserByContactId(String(row.contactMemberId ?? ""));
      if (!user) continue;
      const id = String(user.id).trim();
      const key = id.toLowerCase();
      if (!key || seen.has(key) || sponsorUserIds.has(key)) continue;
      seen.add(key);
      const choice = toChoice(user);
      fallback.push({ ...choice, roleLabel: label });
    }
    fallback.sort((a, b) => {
      if (a.roleLabel === b.roleLabel) {
        return a.displayName.localeCompare(b.displayName, undefined, {
          sensitivity: "base",
        });
      }
      return a.roleLabel === "Lead Sponsor" ? -1 : 1;
    });
    sponsors = fallback;
  }

  return {
    ok: true,
    plan: {
      applies: true,
      investorCount: investorCanons.size,
      companyName: company.names.join(", "),
      usingFallback,
      sponsors,
      lpIds,
      memberIds,
      investorContactIds: [...investorContactKeys],
      investorNames,
      removedRoles: sponsorRoleRows.map((row) => row.dealMemberRole),
      sponsorUserIds,
    },
  };
}

/** Company sponsors who can take this sponsor's investors, or the lead and admin sponsors when the company has no one else. */
export async function listSponsorRemovalMoveOptions(
  dealId: string,
  rowId: string,
): Promise<
  | { ok: true; options: SponsorRemovalMoveOptions }
  | { ok: false; status: number; message: string }
> {
  const loaded = await loadSponsorRemovalPlan(dealId, rowId);
  if (!loaded.ok) return loaded;
  const plan = loaded.plan;
  return {
    ok: true,
    options: {
      investorCount: plan.applies ? plan.investorCount : 0,
      companyName: plan.companyName,
      usingFallback: plan.usingFallback,
      sponsors: plan.applies && plan.investorCount > 0 ? plan.sponsors : [],
    },
  };
}

/**
 * Move this sponsor's investors to the chosen company sponsor, or to the lead
 * or admin sponsor when that company has no other sponsor. No-op when this
 * person has no investors.
 */
export async function reassignInvestorsForSponsorRemoval(params: {
  dealId: string;
  rowId: string;
  moveToUserId?: string;
  actorUserId?: string;
}): Promise<SponsorUpdateResult> {
  const loaded = await loadSponsorRemovalPlan(params.dealId, params.rowId);
  if (!loaded.ok) return loaded;
  const plan = loaded.plan;
  if (!plan.applies || plan.investorCount === 0) return { ok: true };

  const nextId = String(params.moveToUserId ?? "").trim();
  const chosen = plan.sponsors.find(
    (sponsor) => sponsor.userId.toLowerCase() === nextId.toLowerCase(),
  );
  if (!looksLikeUuid(nextId) || !chosen) {
    return {
      ok: false,
      status: 400,
      message: plan.usingFallback
        ? "Choose the lead sponsor or an admin sponsor to move these investors to."
        : "Choose a company sponsor to move these investors to.",
    };
  }
  if (plan.sponsorUserIds.has(nextId.toLowerCase())) {
    return {
      ok: false,
      status: 400,
      message: "Choose a different sponsor.",
    };
  }

  const [destRows] = await Promise.all([
    db
      .select({
        contactMemberId: dealMember.contactMemberId,
        dealMemberRole: dealMember.dealMemberRole,
        isDraft: dealMember.isDraft,
      })
      .from(dealMember)
      .where(eq(dealMember.dealId, params.dealId)),
  ]);
  const destCanonIds = [nextId, ...destRows.map((row) => row.contactMemberId)];
  const destCanonical = await mapContactIdsToCanonicalCommitmentKeys(destCanonIds);
  const destCanonOf = (raw: string | null | undefined) => {
    const key = contactKey(raw);
    if (!key) return "";
    return destCanonical.get(key) ?? `id:${key}`;
  };
  const nextCanon = destCanonOf(nextId);
  const nextAlreadyOnRoster = destRows.some(
    (row) =>
      !row.isDraft &&
      destCanonOf(row.contactMemberId) === nextCanon &&
      canonicalSponsorRosterRole(row.dealMemberRole) != null,
  );
  const roleToAssign = sponsorRoleForNewGeneralPartner({
    previousRoles: plan.removedRoles,
    nextAlreadyOnRoster,
  });
  if (roleToAssign) {
    const actor = String(params.actorUserId ?? "").trim();
    try {
      await saveDealMemberRoleForDeal(params.dealId, {
        contactMemberId: nextId,
        dealMemberRole: roleToAssign,
        sendInvitationMail: "no",
        addedByUserId: looksLikeUuid(actor) ? actor : nextId,
      });
    } catch (err) {
      if (
        err instanceof DealLeadSponsorValidationError ||
        isDealRosterEligibilityError(err)
      ) {
        return { ok: false, status: 400, message: err.message };
      }
      throw err;
    }
  }

  const now = new Date();
  if (plan.lpIds.length > 0) {
    await db
      .update(dealLpInvestor)
      .set({ addedBy: nextId, updatedAt: now })
      .where(
        and(
          eq(dealLpInvestor.dealId, params.dealId),
          inArray(dealLpInvestor.id, plan.lpIds),
        ),
      );
  }
  if (plan.memberIds.length > 0) {
    await db
      .update(dealMember)
      .set({ addedBy: nextId, updatedAt: now })
      .where(
        and(
          eq(dealMember.dealId, params.dealId),
          inArray(dealMember.id, plan.memberIds),
        ),
      );
  }

  for (const contactId of plan.investorContactIds) {
    try {
      await sendInvestorSponsorUpdatedEmails({
        dealId: params.dealId,
        investorContactIds: [contactId],
        investorDisplayName: plan.investorNames.get(contactId) || "",
        sponsorDisplayName: chosen.displayName,
        sponsorEmail: chosen.email,
      });
    } catch (error: unknown) {
      console.warn("reassignInvestorsForSponsorRemoval email:", error);
    }
  }
  return { ok: true };
}

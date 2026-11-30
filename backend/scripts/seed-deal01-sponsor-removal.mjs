/**
 * Deal 01 data for the sponsor-removal flow.
 *
 * Adds a small company so the move list is only these people:
 *   Removal Seed Admin  — admin sponsor, owns LP One and LP Two
 *   Removal Seed Peer   — admin sponsor, the company sponsor to move them to
 *   Removal Seed Co     — co-sponsor, owns LP Three
 *
 * Re-runnable. From backend/:
 *   node scripts/seed-deal01-sponsor-removal.mjs
 *
 * Logins (password 12345678):
 *   removal.seed.admin@example.com
 *   removal.seed.peer@example.com
 *   removal.seed.cosponsor@example.com
 */
import { config } from "dotenv";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import pg from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, "../.env.local") });

const DEAL_ID = "62c05bdc-5e02-4999-ae17-fab16c7edefd";
const LEAD_ID = "b2c15cb6-1678-4819-9d24-6fdd8d192064";
const COMPANY_ID = "a1111111-1111-4111-8111-111111111101";
const CLASS_NAME = "Class A";
const PASSWORD = "12345678";
const EMAIL_PREFIX = "removal.seed.";

const pool = new pg.Pool({
  user: process.env.DATABASE_USER ?? "postgres",
  password: process.env.DATABASE_PASSWORD ?? "Postgresql123",
  host: String(process.env.DATABASE_HOST ?? "localhost").trim(),
  port: Number(process.env.DATABASE_PORT ?? "5432"),
  database: process.env.DATABASE_NAME ?? "26Nov_syndicationx",
});

function emailFor(slug) {
  return `${EMAIL_PREFIX}${slug}@example.com`;
}

async function upsertUser(client, row) {
  const existing = await client.query(
    `SELECT id FROM users WHERE lower(trim(email)) = lower($1) LIMIT 1`,
    [row.email],
  );
  if (existing.rowCount > 0) {
    const id = existing.rows[0].id;
    await client.query(
      `UPDATE users SET
         username = $2,
         password_hash = $3,
         role = 'company_user',
         user_status = 'active',
         user_signup_completed = 'true',
         organization_id = $4::uuid,
         first_name = $5,
         last_name = $6,
         updated_at = now()
       WHERE id = $1::uuid`,
      [id, row.username, row.passwordHash, COMPANY_ID, row.first, row.last],
    );
    return id;
  }
  const inserted = await client.query(
    `INSERT INTO users (
       email, username, password_hash, role, user_status,
       user_signup_completed, organization_id, first_name, last_name,
       phone, created_at, updated_at
     ) VALUES (
       $1, $2, $3, 'company_user', 'active',
       'true', $4::uuid, $5, $6,
       '', now(), now()
     )
     RETURNING id`,
    [row.email, row.username, row.passwordHash, COMPANY_ID, row.first, row.last],
  );
  return inserted.rows[0].id;
}

async function upsertMembership(client, userId) {
  await client.query(
    `INSERT INTO user_company_membership (user_id, company_id, role)
     VALUES ($1::uuid, $2::uuid, 'company_user')
     ON CONFLICT (user_id, company_id)
     DO UPDATE SET role = 'company_user', updated_at = now()`,
    [userId, COMPANY_ID],
  );
}

async function upsertContact(client, row) {
  const existing = await client.query(
    `SELECT id FROM contact WHERE lower(trim(email)) = lower($1) LIMIT 1`,
    [row.email],
  );
  const fullName = `${row.first} ${row.last}`;
  if (existing.rowCount > 0) {
    const id = existing.rows[0].id;
    await client.query(
      `UPDATE contact SET
         first_name = $2,
         last_name = $3,
         full_name = $4,
         is_portal_user = false,
         organization_id = $5::uuid,
         note = $6,
         status = 'active'
       WHERE id = $1::uuid`,
      [id, row.first, row.last, fullName, COMPANY_ID, row.note],
    );
    return id;
  }
  const inserted = await client.query(
    `INSERT INTO contact (
       first_name, last_name, full_name, email, phone, note,
       tags, lists, owners, status, created_by, organization_id,
       is_portal_user, platform_admin_only, accreditation_status
     ) VALUES (
       $1, $2, $3, $4, '', $5,
       '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'active', $6::uuid, $7::uuid,
       false, false, 'Accredited'
     )
     RETURNING id`,
    [row.first, row.last, fullName, row.email, row.note, LEAD_ID, COMPANY_ID],
  );
  return inserted.rows[0].id;
}

async function upsertSponsor(client, { userId, role, addedBy }) {
  const existing = await client.query(
    `SELECT id FROM deal_member
     WHERE deal_id = $1::uuid AND trim(contact_member_id) = $2
     LIMIT 1`,
    [DEAL_ID, userId],
  );
  if (existing.rowCount > 0) {
    await client.query(
      `UPDATE deal_member SET
         deal_member_role = $2,
         added_by = $3::uuid,
         is_draft = false,
         updated_at = now()
       WHERE id = $1::uuid`,
      [existing.rows[0].id, role, addedBy],
    );
    return;
  }
  await client.query(
    `INSERT INTO deal_member (
       deal_id, added_by, contact_member_id, deal_member_role,
       deal_member_name, send_invitation_mail, is_draft
     ) VALUES (
       $1::uuid, $2::uuid, $3, $4, '', 'no', false
     )`,
    [DEAL_ID, addedBy, userId, role],
  );
}

async function replaceLp(client, { contactId, fullName, email, addedBy, amount }) {
  await client.query(
    `DELETE FROM deal_lp_investor
     WHERE deal_id = $1::uuid AND (
       contact_member_id = $2 OR lower(trim(email)) = lower($3)
     )`,
    [DEAL_ID, contactId, email],
  );
  await client.query(
    `DELETE FROM deal_investment
     WHERE deal_id = $1::uuid
       AND contact_id = $2
       AND investor_role = 'lp_investors'`,
    [DEAL_ID, contactId],
  );
  await client.query(
    `INSERT INTO deal_lp_investor (
       deal_id, added_by, contact_member_id, investor_name, email, role,
       profile_id, investor_class, committed_amount,
       percent_of_class_ownership, percent_of_class_distributions,
       entity_ownership_percent, distribution_allocation_percent,
       send_invitation_mail, is_draft, doc_signed_date
     ) VALUES (
       $1::uuid, $2::uuid, $3, $4, $5, 'LP Investor',
       'individual', $6, $7,
       '10', '10', '7', '7',
       'no', false, '11/30/2026'
     )`,
    [DEAL_ID, addedBy, contactId, fullName, email, CLASS_NAME, String(amount)],
  );
  await client.query(
    `INSERT INTO deal_investment (
       deal_id, offering_id, contact_id, contact_display_name, profile_id,
       investor_role, fund_approved, status, investor_class,
       doc_signed_date, commitment_amount, extra_contribution_amounts,
       funding_method, is_draft
     ) VALUES (
       $1::uuid, '', $2, $3, 'individual',
       'lp_investors', false, '', $4,
       '11/30/2026', $5, '[]'::jsonb,
       'wire_transfer', false
     )`,
    [DEAL_ID, contactId, fullName, CLASS_NAME, String(amount)],
  );
}

const client = await pool.connect();
try {
  const deal = await client.query(
    `SELECT id, deal_name FROM add_deal_form WHERE id = $1::uuid`,
    [DEAL_ID],
  );
  if (deal.rowCount === 0) throw new Error("Deal 01 not found");

  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  await client.query("BEGIN");

  await client.query(
    `INSERT INTO companies (id, name, status)
     VALUES ($1::uuid, 'Removal Seed Co', 'active')
     ON CONFLICT (id) DO UPDATE SET name = 'Removal Seed Co', status = 'active', updated_at = now()`,
    [COMPANY_ID],
  );

  const priorContacts = await client.query(
    `SELECT id FROM contact WHERE lower(email) LIKE $1`,
    [`${EMAIL_PREFIX}%@example.com`],
  );
  const priorContactIds = priorContacts.rows.map((r) => r.id);
  if (priorContactIds.length > 0) {
    await client.query(
      `DELETE FROM deal_investment
       WHERE deal_id = $1::uuid AND contact_id = ANY($2::text[])`,
      [DEAL_ID, priorContactIds],
    );
    await client.query(
      `DELETE FROM deal_lp_investor
       WHERE deal_id = $1::uuid AND contact_member_id = ANY($2::text[])`,
      [DEAL_ID, priorContactIds],
    );
  }

  const priorUsers = await client.query(
    `SELECT id FROM users WHERE lower(email) LIKE $1`,
    [`${EMAIL_PREFIX}%@example.com`],
  );
  const priorUserIds = priorUsers.rows.map((r) => String(r.id));
  if (priorUserIds.length > 0) {
    await client.query(
      `DELETE FROM deal_member
       WHERE deal_id = $1::uuid AND contact_member_id = ANY($2::text[])`,
      [DEAL_ID, priorUserIds],
    );
  }

  const adminId = await upsertUser(client, {
    email: emailFor("admin"),
    username: "removal.seed.admin",
    passwordHash,
    first: "Removal",
    last: "Seed Admin",
  });
  const peerId = await upsertUser(client, {
    email: emailFor("peer"),
    username: "removal.seed.peer",
    passwordHash,
    first: "Removal",
    last: "Seed Peer",
  });
  const coId = await upsertUser(client, {
    email: emailFor("cosponsor"),
    username: "removal.seed.cosponsor",
    passwordHash,
    first: "Removal",
    last: "Seed Co",
  });
  await upsertMembership(client, adminId);
  await upsertMembership(client, peerId);
  await upsertMembership(client, coId);

  await upsertSponsor(client, {
    userId: adminId,
    role: "admin sponsor",
    addedBy: LEAD_ID,
  });
  await upsertSponsor(client, {
    userId: peerId,
    role: "admin sponsor",
    addedBy: LEAD_ID,
  });
  await upsertSponsor(client, {
    userId: coId,
    role: "Co-sponsor",
    addedBy: LEAD_ID,
  });

  const investors = [
    {
      slug: "lp1",
      first: "Removal",
      last: "Seed LP One",
      addedBy: adminId,
      amount: 25000,
      note: "Deal 01 sponsor-removal test. Owned by Removal Seed Admin.",
    },
    {
      slug: "lp2",
      first: "Removal",
      last: "Seed LP Two",
      addedBy: adminId,
      amount: 15000,
      note: "Deal 01 sponsor-removal test. Owned by Removal Seed Admin.",
    },
    {
      slug: "lp3",
      first: "Removal",
      last: "Seed LP Three",
      addedBy: coId,
      amount: 10000,
      note: "Deal 01 sponsor-removal test. Owned by Removal Seed Co.",
    },
  ];
  for (const inv of investors) {
    const contactId = await upsertContact(client, {
      email: emailFor(inv.slug),
      first: inv.first,
      last: inv.last,
      note: inv.note,
    });
    await replaceLp(client, {
      contactId,
      fullName: `${inv.first} ${inv.last}`,
      email: emailFor(inv.slug),
      addedBy: inv.addedBy,
      amount: inv.amount,
    });
  }

  await client.query("COMMIT");
  console.log("Deal 01 sponsor-removal data is in place.");
  console.log("Remove Removal Seed Admin. Move the two investors to Removal Seed Peer.");
  console.log("Remove Removal Seed Co. Move LP Three to Removal Seed Admin or Removal Seed Peer.");
} catch (err) {
  await client.query("ROLLBACK");
  console.error(err);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}

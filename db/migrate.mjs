import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import "dotenv/config";

const dir = path.dirname(fileURLToPath(import.meta.url));
const reshape = fs.readFileSync(path.join(dir, "reshape.sql"), "utf8");
const sql = fs.readFileSync(path.join(dir, "schema.sql"), "utf8");
const productPrices = fs.readFileSync(path.join(dir, "product-prices.sql"), "utf8");
const stockBatches = fs.readFileSync(path.join(dir, "stock-batches.sql"), "utf8");
const offers = fs.readFileSync(path.join(dir, "offers.sql"), "utf8");
const productDiscount = fs.readFileSync(path.join(dir, "product-discount.sql"), "utf8");
const stockAudits = fs.readFileSync(path.join(dir, "stock-audits.sql"), "utf8");
const blog = fs.readFileSync(path.join(dir, "blog.sql"), "utf8");
const videoTutorials = fs.readFileSync(path.join(dir, "video-tutorials.sql"), "utf8");
const notificationReads = fs.readFileSync(path.join(dir, "notification-reads.sql"), "utf8");
const capitalLoanRepayment = fs.readFileSync(path.join(dir, "capital-loan-repayment.sql"), "utf8");
const attendanceBusiness = fs.readFileSync(path.join(dir, "attendance-business.sql"), "utf8");
const geofence = fs.readFileSync(path.join(dir, "geofence.sql"), "utf8");
const tenantRoles = fs.readFileSync(path.join(dir, "tenant-roles.sql"), "utf8");
const seo = fs.readFileSync(path.join(dir, "seo.sql"), "utf8");
const whatsapp = fs.readFileSync(path.join(dir, "whatsapp.sql"), "utf8");
const adminPlatform = fs.readFileSync(path.join(dir, "admin-platform.sql"), "utf8");
const team = fs.readFileSync(path.join(dir, "team.sql"), "utf8");
const flags = fs.readFileSync(path.join(dir, "flags.sql"), "utf8");
const billing = fs.readFileSync(path.join(dir, "billing.sql"), "utf8");
const reports = fs.readFileSync(path.join(dir, "reports.sql"), "utf8");
const face = fs.readFileSync(path.join(dir, "face.sql"), "utf8");
const people = fs.readFileSync(path.join(dir, "people.sql"), "utf8");
const allowances = fs.readFileSync(path.join(dir, "allowances.sql"), "utf8");

function directUrl(url) {
  if (!url) throw new Error("DATABASE_URL is not set.");
  return url.includes("-pooler.") ? url.replace("-pooler.", ".") : url;
}

async function addSuperAdminRole(client) {
  const type = await client.query(`SELECT 1 FROM pg_type WHERE typname = 'user_role'`);
  if (!type.rows.length) return;
  const has = await client.query(
    `SELECT 1
     FROM pg_enum e
     JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'user_role' AND e.enumlabel = 'super_admin'`,
  );
  if (has.rows.length) return;
  await client.query(`ALTER TYPE user_role ADD VALUE 'super_admin'`);
}

/**
 * Tenant roles for the Amigozz workspace: admin (formerly "attendance"), hr and employee.
 * Renaming a label keeps every existing user row; the old "attendance" users become admins.
 */
async function ensureTenantRoles(client) {
  const type = await client.query(`SELECT 1 FROM pg_type WHERE typname = 'user_role'`);
  if (!type.rows.length) return;
  const labels = (await client.query(
    `SELECT e.enumlabel
     FROM pg_enum e
     JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'user_role'`,
  )).rows.map((row) => row.enumlabel);
  if (labels.includes("attendance") && !labels.includes("admin")) {
    await client.query(`ALTER TYPE user_role RENAME VALUE 'attendance' TO 'admin'`);
  } else if (!labels.includes("admin")) {
    await client.query(`ALTER TYPE user_role ADD VALUE 'admin'`);
  }
  for (const label of ["hr", "employee"]) {
    if (!labels.includes(label)) await client.query(`ALTER TYPE user_role ADD VALUE '${label}'`);
  }
}

/** Fintoz's own staff sign in as these roles. They belong to no tenant (settings_id is empty). */
async function ensureTeamRoles(client) {
  const type = await client.query(`SELECT 1 FROM pg_type WHERE typname = 'user_role'`);
  if (!type.rows.length) return;
  const labels = (await client.query(
    `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'user_role'`,
  )).rows.map((row) => row.enumlabel);
  for (const label of ["team_sales", "team_support", "team_admin", "team_finance"]) {
    if (!labels.includes(label)) await client.query(`ALTER TYPE user_role ADD VALUE '${label}'`);
  }
}

export async function migrate() {
  const pool = new pg.Pool({
    connectionString: directUrl(process.env.DATABASE_URL),
    ssl: { rejectUnauthorized: false },
    max: 1,
  });
  const client = await pool.connect();
  try {
    await addSuperAdminRole(client);
    await ensureTenantRoles(client);
    await ensureTeamRoles(client);
  } catch (error) {
    client.release();
    await pool.end();
    throw error;
  }
  try {
    await client.query("BEGIN");
    await client.query(reshape);
    await client.query(sql);
    await client.query(productPrices);
    await client.query(stockBatches);
    await client.query(offers);
    await client.query(productDiscount);
    await client.query(stockAudits);
    await client.query(blog);
    await client.query(videoTutorials);
    await client.query(notificationReads);
    await client.query(capitalLoanRepayment);
    await client.query(attendanceBusiness);
    await client.query(geofence);
    await client.query(tenantRoles);
    await client.query(seo);
    await client.query(whatsapp);
    await client.query(adminPlatform);
    await client.query(team);
    await client.query(billing);
    await client.query(flags);
    await client.query(reports);
    await client.query(face);
    await client.query(people);
    await client.query(allowances);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  try {
    await migrate();
    const pool = new pg.Pool({
      connectionString: directUrl(process.env.DATABASE_URL),
      ssl: { rejectUnauthorized: false },
      max: 1,
    });
    const { rows } = await pool.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    console.log(rows.map((row) => row.tablename).join("\n"));
    await pool.end();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

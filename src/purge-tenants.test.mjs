import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { purgeTenants } from "../scripts/purge-tenants.mjs";

async function seeded() {
  const db = new PGlite();
  await db.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").replace("CREATE EXTENSION IF NOT EXISTS pgcrypto;", ""));
  const tenant = async (name, kind = null) => {
    const { rows } = await db.query(`INSERT INTO settings (business_name, tenant_kind) VALUES ($1, $2) RETURNING id`, [name, kind]);
    return rows[0].id;
  };
  const ids = { keep: await tenant("Charan"), drop: await tenant("Gokul Main"), amigozz: await tenant("G Company", "attendance_business") };
  for (const [, id] of Object.entries(ids)) {
    const outlet = await db.query(`INSERT INTO outlets (settings_id, name, code) VALUES ($1, 'Main', 'M1') RETURNING id`, [id]);
    await db.query(`INSERT INTO users (settings_id, outlet_id, role, name, phone) VALUES ($1, $2, 'owner', 'Owner', $3)`, [id, outlet.rows[0].id, `9${Math.floor(Math.random() * 1e9)}`]);
  }
  for (const [, id] of Object.entries(ids)) {
    const outlet = (await db.query(`SELECT id FROM outlets WHERE settings_id = $1`, [id])).rows[0].id;
    const user = (await db.query(`SELECT id FROM users WHERE settings_id = $1`, [id])).rows[0].id;
    const shift = await db.query(`INSERT INTO shifts (outlet_id, label, starts_at, ends_at, closed_by) VALUES ($1, 'Morning', now(), now(), $2) RETURNING id`, [outlet, user]);
    await db.query(`INSERT INTO sales (outlet_id, user_id, shift_id) VALUES ($1, $2, $3)`, [outlet, user, shift.rows[0].id]);
  }
  await db.query(`INSERT INTO users (role, name, phone) VALUES ('super_admin', 'Root', '9000000000')`);
  return { db, ids };
}

const count = async (db, table) => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

test("a dry run deletes inside a transaction and rolls back, leaving everything in place", async () => {
  const { db } = await seeded();
  await purgeTenants(db, { keep: ["Charan", "G Company"], log: () => undefined });
  assert.equal(await count(db, "settings"), 3);
  assert.equal(await count(db, "outlets"), 3);
  assert.equal(await count(db, "users"), 4);
});

test("--apply removes the other tenants with their outlets and users, and keeps the rest and the super admin", async () => {
  const { db, ids } = await seeded();
  await purgeTenants(db, { keep: ["Charan", "G Company"], apply: true, log: () => undefined });
  const left = (await db.query(`SELECT business_name FROM settings ORDER BY business_name`)).rows.map((row) => row.business_name);
  assert.deepEqual(left, ["Charan", "G Company"]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM outlets WHERE settings_id = $1`, [ids.drop])).rows[0].n, 0);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM users WHERE settings_id = $1`, [ids.drop])).rows[0].n, 0);
  assert.equal(await count(db, "outlets"), 2);
  assert.equal(await count(db, "users"), 3);
  assert.equal(await count(db, "shifts"), 2);
  assert.equal(await count(db, "sales"), 2);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM users WHERE role = 'super_admin'`)).rows[0].n, 1);
});

test("it stops without changing anything when a name to keep is missing", async () => {
  const { db } = await seeded();
  await assert.rejects(purgeTenants(db, { keep: ["Charan", "Nobody"], apply: true, log: () => undefined }), /Nobody/);
  assert.equal(await count(db, "settings"), 3);
});

test("--apply also removes the tenants' files from object storage, and a dry run removes none", async () => {
  const { db, ids } = await seeded();
  const outlet = (await db.query(`SELECT id FROM outlets WHERE settings_id = $1`, [ids.drop])).rows[0].id;
  const keepOutlet = (await db.query(`SELECT id FROM outlets WHERE settings_id = $1`, [ids.keep])).rows[0].id;
  await db.query(`UPDATE products SET image_key = image_key`);
  const stored = new Set([`${outlet}/bill/a.pdf`, `${outlet}/logo/b.png`, `${keepOutlet}/bill/c.pdf`, "platform/blog/d.png"]);
  const removed = [];
  const storage = {
    list: async (prefix) => [...stored].filter((key) => key.startsWith(prefix)),
    remove: async (keys) => { for (const key of keys) { stored.delete(key); removed.push(key); } return keys.length; },
  };
  await purgeTenants(db, { keep: ["Charan", "G Company"], storage, log: () => undefined });
  assert.equal(removed.length, 0);
  await purgeTenants(db, { keep: ["Charan", "G Company"], storage, apply: true, log: () => undefined });
  assert.deepEqual(removed.sort(), [`${outlet}/bill/a.pdf`, `${outlet}/logo/b.png`].sort());
  assert.deepEqual([...stored].sort(), [`${keepOutlet}/bill/c.pdf`, "platform/blog/d.png"].sort());
});

test("it refuses to delete the database rows when their files exist but storage is not configured", async () => {
  const { db, ids } = await seeded();
  const outlet = (await db.query(`SELECT id FROM outlets WHERE settings_id = $1`, [ids.drop])).rows[0].id;
  await db.query(`UPDATE billing SET pdf_object_key = 'x' WHERE false`);
  await db.query(`INSERT INTO files (outlet_id, settings_id, kind, name, content_type, object_key) VALUES ($1, $2, 'bill', 'a.pdf', 'application/pdf', 'k/a.pdf')`, [outlet, ids.drop]);
  await assert.rejects(purgeTenants(db, { keep: ["Charan", "G Company"], apply: true, log: () => undefined }), /storage is not configured/);
  assert.equal(await count(db, "settings"), 3);
});

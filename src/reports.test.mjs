import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { registerReports } from "./reports.mjs";

test("reports are generated per type, filtered, stored in history and read back", async () => {
  const db = new PGlite();
  let server;
  try {
    await db.exec(`
      CREATE TABLE settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_name text, tenant_kind text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, role text, name text, active boolean DEFAULT true, created_at timestamptz DEFAULT now());
      CREATE TABLE outlets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, name text);
      INSERT INTO settings (business_name) VALUES ('Madesh');
      INSERT INTO settings (business_name, tenant_kind) VALUES ('G Company', 'attendance_business');
    `);
    await db.exec(readFileSync(new URL("../db/billing.sql", import.meta.url), "utf8"));
    const [pz, az] = (await db.query("SELECT id FROM settings ORDER BY tenant_kind NULLS FIRST")).rows.map((r) => r.id);
    await db.query("INSERT INTO outlets (settings_id, name) VALUES ($1, 'Anna Nagar'), ($2, 'HQ')", [pz, az]);
    await db.exec(readFileSync(new URL("../db/whatsapp.sql", import.meta.url), "utf8"));
    await db.exec(readFileSync(new URL("../db/reports.sql", import.meta.url), "utf8"));
    const [o1, o2] = (await db.query("SELECT id FROM outlets ORDER BY name")).rows.map((r) => r.id);
    await db.query(
      `INSERT INTO whatsapp_messages (direction, outlet_id, kind, phone, template, status) VALUES
        ('out', $1, 'template', '1', 'bill_ready', 'read'), ('out', $1, 'template', '1', 'bill_ready', 'delivered'),
        ('out', $1, 'text', '1', '', 'failed'), ('in', $1, 'text', '1', '', 'received'), ('out', $2, 'template', '2', 'payslip', 'sent')`,
      [o1, o2],
    );
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    let who = { role: "super_admin" };
    const app = express();
    app.use(express.json());
    app.use("/api", (req, _res, next) => { req.user = who; next(); });
    registerReports(app, { pool, wrap, bad, requireSuper });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const call = async (path, method = "GET", body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() };
    };

    const comm = await call("/admin/reports", "POST", { kind: "communication" });
    assert.equal(comm.status, 201);
    assert.deepEqual(comm.body.columns.slice(0, 7), ["Tenant", "Product", "Messages sent", "Delivered", "Read", "Failed", "Received"]);
    assert.deepEqual(comm.body.columns.slice(7), ["Template messages", "Text messages", "Templates used"]);
    assert.deepEqual(comm.body.rows[0], ["Madesh", "Petrozz", 3, 2, 1, 1, 1, 2, 1, "bill_ready (2)"]);
    assert.equal(comm.body.rows[1][0], "G Company");
    const amigozz = await call("/admin/reports", "POST", { kind: "communication", product: "Amigozz" });
    assert.equal(amigozz.body.rows.length, 1);

    const subs = await call("/admin/reports", "POST", { kind: "subscriptions", product: "Petrozz" });
    assert.equal(subs.body.rows.length, 1);
    assert.equal(subs.body.rows[0][0], "Madesh");
    assert.equal(subs.body.columns.length, subs.body.rows[0].length);
    const tenants = await call("/admin/reports", "POST", { kind: "tenants", from: "2000-01-01", to: "2000-12-31" });
    assert.equal(tenants.body.rows.length, 0);
    const allTenants = await call("/admin/reports", "POST", { kind: "tenants" });
    assert.equal(allTenants.body.rows.length, 2);
    assert.equal(allTenants.body.columns.length, allTenants.body.rows[0].length);

    assert.equal((await call("/admin/reports", "POST", { kind: "nope" })).status, 400);
    assert.equal((await call("/admin/reports", "POST", { kind: "tenants", from: "2026-02-01", to: "2026-01-01" })).status, 400);

    const history = (await call("/admin/reports")).body;
    assert.equal(history.length, 5);
    assert.equal(history[0].kind, "tenants");
    const one = (await call(`/admin/reports/${history[3].id}`)).body;
    assert.equal(one.rows.length, history[3].row_count);
    assert.equal((await call(`/admin/reports/${history[0].id}`, "DELETE")).status, 200);
    assert.equal((await call("/admin/reports")).body.length, 4);
    who = { role: "owner" };
    assert.equal((await call("/admin/reports")).status, 403);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
});

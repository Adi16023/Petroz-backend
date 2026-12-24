import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { hiddenPagesFor, pageAccess, registerFlags, teamPagesFor } from "./flags.mjs";

test("team pages and tenant pages are boolean flags with sensible defaults and inheritance", async () => {
  const db = new PGlite();
  let server;
  try {
    await db.exec(`
      CREATE TABLE settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_name text, tenant_kind text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
    `);
    const [a, b] = (await db.query(`INSERT INTO settings (business_name) VALUES ('A'), ('B') RETURNING id`)).rows.map((row) => row.id);
    await db.exec(readFileSync(new URL("../db/billing.sql", import.meta.url), "utf8"));
    await db.exec(readFileSync(new URL("../db/flags.sql", import.meta.url), "utf8"));
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    const app = express();
    app.use(express.json());
    app.use("/api", (req, _res, next) => { req.user = { role: "super_admin" }; next(); });
    registerFlags(app, { pool, wrap, bad, requireSuper });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const call = async (path, method = "GET", body) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, body: await response.json() };
    };

    // Team: defaults follow the role, a flag adds or removes a page.
    assert.deepEqual(await teamPagesFor(pool, "team_sales"), ["/work/tenants", "/work/subscriptions", "/work/coupons"]);
    assert.deepEqual(await teamPagesFor(pool, "team_finance"), []);
    assert.equal((await call("/admin/flags/team", "PUT", { role: "team_sales", page: "/work/coupons", enabled: false })).status, 200);
    assert.equal((await call("/admin/flags/team", "PUT", { role: "team_sales", page: "/work/support", enabled: true })).status, 200);
    assert.deepEqual(await teamPagesFor(pool, "team_sales"), ["/work/tenants", "/work/subscriptions", "/work/support"]);
    const matrix = (await call("/admin/flags/team")).body;
    assert.equal(matrix.flags.team_sales["/work/coupons"], false);
    assert.equal(matrix.flags.team_support["/work/support"], true);
    assert.equal((await call("/admin/flags/team", "PUT", { role: "team_sales", page: "/nope", enabled: true })).status, 400);
    assert.equal((await call("/admin/flags/team", "PUT", { role: "owner", page: "/work/tenants", enabled: true })).status, 400);

    // Tenants: visible by default, a plan flag hides for everyone on the plan, a tenant flag wins over the plan.
    const pro = (await db.query(`SELECT id FROM plans WHERE product = 'Petrozz' AND code = 'pro'`)).rows[0].id;
    // the billing migration already put both tenants on Pro
    assert.deepEqual(await hiddenPagesFor(pool, a), []);
    assert.equal((await call("/admin/flags/tenant", "PUT", { scope: "plan", subject: pro, page: "/banking", enabled: false })).status, 200);
    assert.deepEqual(await hiddenPagesFor(pool, a), ["/banking"]);
    assert.deepEqual(await hiddenPagesFor(pool, b), ["/banking"]);
    await call("/admin/flags/tenant", "PUT", { scope: "tenant", subject: b, page: "/banking", enabled: true });
    await call("/admin/flags/tenant", "PUT", { scope: "tenant", subject: b, page: "/cash", enabled: false });
    assert.deepEqual(await hiddenPagesFor(pool, a), ["/banking"]);
    assert.deepEqual(await hiddenPagesFor(pool, b), ["/cash"]);
    await call("/admin/flags/tenant", "PUT", { scope: "tenant", subject: b, page: "/banking", enabled: null });
    assert.deepEqual((await hiddenPagesFor(pool, b)).sort(), ["/banking", "/cash"]);
    const overview = (await call("/admin/flags/tenant")).body;
    assert.equal(overview.plans.length, 5);
    assert.equal(overview.tenants.length, 2);
    assert.equal((await call("/admin/flags/tenant", "PUT", { scope: "plan", subject: pro, page: "/dashboard", enabled: false })).status, 400);

    assert.deepEqual(await pageAccess(pool, { role: "team_support" }), { workPages: ["/work/tenants", "/work/support"] });
    assert.deepEqual(await pageAccess(pool, { role: "owner", settings_id: a }), { hiddenPages: ["/banking"] });
    assert.deepEqual(await pageAccess(pool, { role: "super_admin" }), {});
  } finally {
    server?.close();
    await db.close();
  }
});

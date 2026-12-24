import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { registerTeam } from "./team.mjs";

test("super admin adds team members, sets pay and issues payslips; members see only their own pay", async () => {
  const db = new PGlite();
  let server;
  try {
    await db.exec(`
      CREATE TYPE user_role AS ENUM ('super_admin', 'owner', 'staff', 'team_sales', 'team_support', 'team_admin', 'team_finance');
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, outlet_id uuid, role user_role NOT NULL, name text NOT NULL, phone text, email text, password_hash text, designation text, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
    `);
    await db.exec(readFileSync(new URL("../db/team.sql", import.meta.url), "utf8"));
    const root = (await db.query(`INSERT INTO users (role, name, phone) VALUES ('super_admin', 'Root', '9000000000') RETURNING id`)).rows[0].id;
    const pool = { query: (sql, params) => db.query(sql, params), connect: async () => ({ query: (sql, params) => db.query(sql, params), release() {} }) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    const app = express();
    app.use(express.json());
    let actor = { id: root, role: "super_admin" };
    app.use("/api", (req, _res, next) => { req.user = actor; next(); });
    registerTeam(app, { pool, wrap, bad, requireSuper });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (path, init = {}) => {
      const response = await fetch(base + path, { ...init, headers: { "content-type": "application/json" }, body: init.body ? JSON.stringify(init.body) : undefined });
      return { status: response.status, body: await response.json() };
    };

    assert.equal((await call("/admin/team", { method: "POST", body: { name: "Meera", phone: "9876500001", password: "abcd", role: "owner" } })).status, 400);
    const made = await call("/admin/team", { method: "POST", body: { name: "Meera", phone: "9876500001", password: "abcd", role: "team_sales", monthlySalary: 30000 } });
    assert.equal(made.status, 201);
    assert.equal(made.body.roleLabel, "Sales");
    assert.equal(made.body.monthlySalary, 30000);
    assert.equal((await call("/admin/team", { method: "POST", body: { name: "Dup", phone: "98765 00001", password: "abcd", role: "team_support" } })).body.error, "That mobile is already in use.");
    const id = made.body.id;

    assert.equal((await call(`/admin/team/${id}/incentives`, { method: "POST", body: { month: "2026-12", title: "Closed Petrozz deal", amount: 5000 } })).status, 201);
    assert.equal((await call(`/admin/team/${id}/incentives`, { method: "POST", body: { month: "2026-12", title: "Referral", amount: 1500.5 } })).body.incentives.length, 2);
    const slip = await call(`/admin/team/${id}/payslips`, { method: "POST", body: { month: "2026-12", deductions: 500 } });
    assert.equal(slip.status, 201);
    assert.deepEqual({ basic: slip.body.payslips[0].basic, incentives: slip.body.payslips[0].incentives, net: slip.body.payslips[0].net }, { basic: 30000, incentives: 6500.5, net: 36000.5 });
    assert.equal((await call(`/admin/team/${id}/payslips`, { method: "POST", body: { month: "2026-12" } })).status, 409);

    assert.equal((await call(`/admin/team/${id}`, { method: "PATCH", body: { role: "team_support", monthlySalary: 32000 } })).body.roleLabel, "Customer support");

    actor = { id, role: "team_support" };
    const own = await call("/work/pay");
    assert.equal(own.status, 200);
    assert.equal(own.body.monthlySalary, 32000);
    assert.equal(own.body.payslips.length, 1);
    assert.equal((await call("/admin/team")).status, 403);
    actor = { id: root, role: "owner" };
    assert.equal((await call("/work/pay")).status, 403);

    actor = { id: root, role: "super_admin" };
    await call(`/admin/team/${id}`, { method: "PATCH", body: { active: false } });
    assert.equal((await call("/admin/team")).body[0].active, false);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
});

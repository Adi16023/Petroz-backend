import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { registerBilling } from "./billing.mjs";

test("plans, Free100, and existing tenants subscribed on Pro with a paid cash invoice", async () => {
  const db = new PGlite();
  let server;
  try {
    await db.exec(`CREATE TABLE settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_name text, tenant_kind text, created_at timestamptz NOT NULL DEFAULT now());`);
    await db.exec(`INSERT INTO settings (business_name) VALUES ('Madesh'); INSERT INTO settings (business_name, tenant_kind) VALUES ('G Company', 'attendance_business');`);
    const billing = readFileSync(new URL("../db/billing.sql", import.meta.url), "utf8");
    await db.exec(billing);
    await db.exec(billing); // running the migration again changes nothing
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    const app = express();
    app.use(express.json());
    app.use("/api", (req, _res, next) => { req.user = { role: "super_admin" }; next(); });
    registerBilling(app, { pool, wrap, bad, requireSuper });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}/api${path}`)).json();

    const plans = await get("/admin/plans");
    assert.deepEqual(plans.filter((p) => p.product === "Petrozz").map((p) => p.name), ["Basic", "Pro"]);
    assert.deepEqual(plans.filter((p) => p.product === "Amigozz").map((p) => p.name), ["Basic", "Pro", "Max"]);
    assert.deepEqual(plans.find((p) => p.product === "Petrozz" && p.code === "pro").prices.map((p) => p.term), ["6 months", "1 year", "2 years"]);
    assert.deepEqual(plans.find((p) => p.product === "Amigozz" && p.code === "max").prices.map((p) => p.term), ["Monthly", "Yearly"]);
    assert.equal(plans.find((p) => p.product === "Petrozz" && p.code === "basic").attendance, false);
    assert.ok(plans.filter((p) => p.product === "Amigozz").every((p) => p.attendance === true)); // Amigozz is attendance
    assert.equal(plans.find((p) => p.product === "Petrozz" && p.code === "pro").attendance, true);

    const subs = await get("/admin/subscriptions");
    assert.equal(subs.length, 2);
    assert.ok(subs.every((s) => s.plan === "Pro" && s.status === "active" && s.coupon_code === "Free100" && s.amount === 0));
    assert.equal(subs.find((s) => s.product === "Petrozz").term, "1 year");
    assert.equal(subs.find((s) => s.product === "Amigozz").term, "Yearly");

    const invoices = await get("/admin/invoices");
    assert.equal(invoices.length, 2);
    assert.ok(invoices.every((i) => i.status === "paid" && i.amount === 0 && i.discount === i.list_amount && i.list_amount > 0));
    assert.equal(new Set(invoices.map((i) => i.number)).size, 2);

    const payments = await get("/admin/payments");
    assert.ok(payments.length === 2 && payments.every((p) => p.method === "cash" && p.status === "paid"));
    const coupons = await get("/admin/coupons");
    assert.deepEqual([coupons[0].code, coupons[0].percent_off, coupons[0].used], ["Free100", 100, 2]);
  } finally {
    server?.close();
    await db.close();
  }
});

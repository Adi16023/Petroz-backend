import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { expireSubscriptions, planExpired, registerBilling, startTrial } from "./billing.mjs";

test("plans, FREE100, and existing tenants subscribed on Pro with a paid cash invoice", async () => {
  const db = new PGlite();
  let server;
  try {
    await db.exec(`CREATE TABLE settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_name text, tenant_kind text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, role text, name text, created_at timestamptz NOT NULL DEFAULT now());`);
    await db.exec(`INSERT INTO settings (business_name) VALUES ('Madesh'); INSERT INTO settings (business_name, tenant_kind) VALUES ('G Company', 'attendance_business');`);
    // a Petrozz tenant with no business name is shown by its owner's name
    await db.exec(`INSERT INTO settings (business_name) VALUES (NULL); INSERT INTO users (settings_id, role, name) SELECT id, 'owner', 'Charan' FROM settings WHERE business_name IS NULL;`);
    const billing = readFileSync(new URL("../db/billing.sql", import.meta.url), "utf8");
    const flagsSql = readFileSync(new URL("../db/flags.sql", import.meta.url), "utf8");
    await db.exec(billing);
    await db.exec(flagsSql);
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
    assert.deepEqual(plans.filter((p) => p.product === "Petrozz").map((p) => p.name), ["Trial", "Basic", "Pro"]);
    assert.deepEqual(plans.filter((p) => p.product === "Amigozz").map((p) => p.name), ["Trial", "Basic", "Pro", "Max"]);
    assert.deepEqual(plans.find((p) => p.product === "Petrozz" && p.code === "pro").prices.map((p) => p.term), ["6 months", "1 year", "2 years"]);
    assert.deepEqual(plans.find((p) => p.product === "Amigozz" && p.code === "max").prices.map((p) => p.term), ["Monthly", "Yearly"]);
    assert.equal(plans.find((p) => p.product === "Petrozz" && p.code === "basic").attendance, false);
    assert.ok(plans.filter((p) => p.product === "Amigozz").every((p) => p.attendance === true)); // Amigozz is attendance
    assert.equal(plans.find((p) => p.product === "Petrozz" && p.code === "pro").attendance, true);

    const subs = await get("/admin/subscriptions");
    assert.equal(subs.length, 3);
    assert.deepEqual(subs.map((x) => x.tenant).sort(), ["Charan", "G Company", "Madesh"]);
    assert.ok(subs.every((s) => s.plan === "Pro" && s.status === "active" && s.coupon_code === "FREE100" && s.amount === 0));
    assert.equal(subs.find((s) => s.product === "Petrozz").term, "1 year");
    assert.equal(subs.find((s) => s.product === "Amigozz").term, "Yearly");

    const invoices = await get("/admin/invoices");
    assert.equal(invoices.length, 3);
    assert.ok(invoices.every((i) => i.tenant));
    assert.ok(invoices.every((i) => i.status === "paid" && i.amount === 0 && i.discount === i.list_amount && i.list_amount > 0));
    assert.equal(new Set(invoices.map((i) => i.number)).size, 3);

    const payments = await get("/admin/payments");
    assert.ok(payments.length === 3 && payments.every((p) => p.tenant) && payments.every((p) => p.method === "cash" && p.status === "paid"));
    const coupons = await get("/admin/coupons");
    assert.deepEqual([coupons[0].code, coupons[0].percent_off, coupons[0].used], ["FREE100", 100, 3]);

    // Upgrades list every tenant, change a plan, and keep a FREE100 tenant free.
    const before = await get("/admin/upgrades");
    assert.equal(before.tenants.length, 3);
    const petrozz = before.tenants.find((t) => t.name === "Madesh");
    const basic = plans.find((p) => p.product === "Petrozz" && p.code === "basic");
    const wrongProduct = plans.find((p) => p.product === "Amigozz" && p.code === "max");
    const post = async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/upgrades`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    assert.equal((await post({ settingsId: petrozz.id, planId: wrongProduct.id, term: "Yearly" })).status, 400);
    const down = await post({ settingsId: petrozz.id, planId: basic.id, term: "6 months" });
    assert.equal(down.body.direction, "downgrade");
    assert.equal((await post({ settingsId: petrozz.id, planId: basic.id, term: "6 months" })).status, 400);
    const after = await get("/admin/upgrades");
    assert.equal(after.tenants.find((t) => t.id === petrozz.id).plan, "Basic");
    assert.equal(after.changes.length, 1);
    assert.equal(after.changes[0].from_plan, "Pro");
    assert.equal((await get("/admin/subscriptions")).find((x) => x.tenant === "Madesh").amount, 0);

    // Create a custom plan, edit it, and keep terms that tenants are on.
    const send = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    assert.equal((await send("POST", "/admin/plans", { product: "Petrozz", name: "Pro", prices: [{ term: "1 year", price: 1 }] })).status, 400); // name taken
    assert.equal((await send("POST", "/admin/plans", { product: "Petrozz", name: "Lite", prices: [{ term: "weekly", price: 1 }] })).status, 400);
    assert.equal((await send("POST", "/admin/plans", { product: "Petrozz", name: "Lite", prices: [] })).status, 400);
    const made = await send("POST", "/admin/plans", { product: "Petrozz", name: "Fuel only", prices: [{ term: "6 months", price: 3000 }, { term: "1 year", price: 5400 }], hiddenPages: ["/attendance", "/banking", "/nope"] });
    assert.equal(made.status, 201);
    let listed = (await get("/admin/plans")).find((p) => p.id === made.body.id);
    assert.deepEqual(listed.prices.map((x) => x.term), ["6 months", "1 year"]);
    assert.deepEqual(listed.hidden, ["/attendance", "/banking"]);
    assert.equal(listed.attendance, false);
    assert.equal(listed.rank, 3);
    const edited = await send("PATCH", `/admin/plans/${made.body.id}`, { name: "Fuel desk", active: false, prices: [{ term: "1 year", price: 6000 }, { term: "2 years", price: 10000 }], hiddenPages: ["/banking"] });
    assert.equal(edited.status, 200);
    listed = (await get("/admin/plans")).find((p) => p.id === made.body.id);
    assert.deepEqual([listed.name, listed.active, listed.attendance], ["Fuel desk", false, true]);
    assert.deepEqual(listed.prices.map((x) => [x.term, x.price]), [["1 year", 6000], ["2 years", 10000]]);
    assert.deepEqual(listed.hidden, ["/banking"]);
    // Madesh is on Basic 6 months: dropping that term from Basic is refused
    const basicPlan = (await get("/admin/plans")).find((p) => p.product === "Petrozz" && p.code === "basic");
    assert.equal((await send("PATCH", `/admin/plans/${basicPlan.id}`, { name: "Basic", prices: [{ term: "1 year", price: 10800 }] })).status, 400);
    assert.equal((await send("PATCH", `/admin/plans/${basicPlan.id}`, { name: "Basic", prices: [{ term: "6 months", price: 6500 }, { term: "1 year", price: 10800 }] })).status, 200);

    // Expiry: yearly gets 30 free days, 2 years 60, monthly ends at month end, and the days are configurable per plan.
    const sql = async (query, params) => (await db.query(query, params)).rows;
    const exp = async (start, months, grace, monthEnd, trial) => (await sql("SELECT to_char(plan_expiry($1::date, $2, $3, $4, $5), 'YYYY-MM-DD') AS d", [start, months, grace, monthEnd, trial]))[0].d;
    assert.equal(await exp("2026-01-15", 12, 30, false, null), "2027-02-14");
    assert.equal(await exp("2026-01-15", 24, 60, false, null), "2028-03-15");
    assert.equal(await exp("2026-01-10", 1, 0, true, null), "2026-03-01"); // term ends 10 Feb, tenant stays active to the end of February
    assert.equal(await exp("2026-01-01", 0, 0, false, 7), "2026-01-08"); // trial: inactive from the 8th day
    const defaults = await sql(`SELECT pp.term, pp.grace_days, pp.month_end FROM plan_prices pp JOIN plans p ON p.id = pp.plan_id WHERE p.code = 'pro' ORDER BY p.product, pp.months`);
    assert.deepEqual(defaults.map((x) => [x.term, x.grace_days, x.month_end]), [["Monthly", 0, true], ["Yearly", 30, false], ["6 months", 15, false], ["1 year", 30, false], ["2 years", 60, false]]);
    const subsNow = await get("/admin/subscriptions");
    assert.ok(subsNow.every((x) => x.expires_on));
    const custom = await send("POST", "/admin/plans", { product: "Amigozz", name: "Team", prices: [{ term: "Yearly", price: 9000, graceDays: 90 }, { term: "Monthly", price: 900, monthEnd: true }] });
    assert.equal(custom.status, 201);
    const teamPlan = (await get("/admin/plans")).find((p) => p.id === custom.body.id);
    assert.deepEqual(teamPlan.prices.map((x) => [x.term, x.grace_days, x.month_end]), [["Monthly", 0, true], ["Yearly", 90, false]]);
    assert.equal((await send("POST", "/admin/plans", { product: "Amigozz", name: "Bad", prices: [{ term: "Yearly", price: 1, graceDays: -1 }] })).status, 400);
    const trialPlan = (await get("/admin/plans")).find((p) => p.product === "Petrozz" && p.trial_days);
    assert.equal(trialPlan.trial_days, 7);
    assert.equal((await send("PATCH", `/admin/plans/${trialPlan.id}`, { name: "Trial", trialDays: 14 })).status, 200);
    assert.equal((await get("/admin/plans")).find((p) => p.id === trialPlan.id).trial_days, 14);
    assert.equal((await send("PATCH", `/admin/plans/${trialPlan.id}`, { name: "Trial", trialDays: 7 })).status, 200);

    // A new tenant starts on a 7 day trial; on the 8th day it is expired and inactive, and a plan change brings it back.
    const fresh = (await sql("INSERT INTO settings (business_name) VALUES ('Newbie') RETURNING id"))[0].id;
    await startTrial(db, fresh, "Petrozz");
    await startTrial(db, fresh, "Petrozz"); // twice changes nothing
    let row = (await sql("SELECT status, to_char(expires_on, 'YYYY-MM-DD') AS e, (expires_on - started_on) AS days FROM subscriptions WHERE settings_id = $1", [fresh]))[0];
    assert.deepEqual([row.status, row.days], ["active", 7]);
    assert.equal(await planExpired(pool, fresh), false);
    await sql("UPDATE subscriptions SET started_on = current_date - 7, expires_on = current_date WHERE settings_id = $1", [fresh]);
    assert.equal(await planExpired(pool, fresh), true); // day 8
    assert.equal((await get("/admin/subscriptions")).find((x) => x.tenant === "Newbie").status, "expired");
    assert.equal(await expireSubscriptions(pool), 1);
    assert.equal((await sql("SELECT status FROM subscriptions WHERE settings_id = $1", [fresh]))[0].status, "expired");
    const basicId = (await get("/admin/plans")).find((p) => p.product === "Petrozz" && p.code === "basic").id;
    assert.equal((await send("POST", "/admin/upgrades", { settingsId: fresh, planId: basicId, term: "1 year" })).status, 200);
    assert.equal(await planExpired(pool, fresh), false);
    row = (await sql("SELECT status, (expires_on - renews_on) AS grace FROM subscriptions WHERE settings_id = $1", [fresh]))[0];
    assert.deepEqual([row.status, row.grace], ["active", 30]);
    await sql("DELETE FROM settings WHERE id = $1", [fresh]);

    // The super admin can move a tenant's expiry date.
    const ex = (await get("/admin/upgrades")).tenants.find((t) => t.name === "Madesh");
    assert.equal((await send("PATCH", `/admin/subscriptions/${ex.id}/expiry`, { expiresOn: "not a date" })).status, 400);
    assert.equal((await send("PATCH", `/admin/subscriptions/${ex.id}/expiry`, { expiresOn: "2000-01-01" })).status, 200);
    assert.equal(await planExpired(pool, ex.id), true);
    assert.equal((await get("/admin/subscriptions")).find((x) => x.tenant === "Madesh").status, "expired");
    assert.equal((await send("PATCH", `/admin/subscriptions/${ex.id}/expiry`, { expiresOn: "2099-01-01" })).status, 200);
    assert.equal(await planExpired(pool, ex.id), false);

    // The old spelling of the coupon is moved to FREE100 when the migration runs again.
    await db.exec(`INSERT INTO coupons (code, percent_off) VALUES ('Free100', 100); UPDATE subscriptions SET coupon_code = 'Free100'; UPDATE invoices SET coupon_code = 'Free100'; DELETE FROM coupons WHERE code = 'FREE100';`);
    await db.exec(billing);
    const moved = await get("/admin/coupons");
    assert.deepEqual(moved.map((c) => [c.code, c.used]), [["FREE100", 3]]);
  } finally {
    server?.close();
    await db.close();
  }
});

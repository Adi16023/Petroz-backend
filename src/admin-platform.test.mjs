import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { classify, dayStrip, probeWhatsapp, registerAdminPlatform, sitesFrom, tenantProduct } from "./admin-platform.mjs";

test("a site is down on 5xx or 404, slow when it takes too long, otherwise operational", () => {
  assert.equal(classify(200, 120).status, "operational");
  assert.equal(classify(302, 120).status, "operational");
  assert.equal(classify(403, 90).status, "operational");
  assert.equal(classify(404, 90).status, "down");
  assert.equal(classify(521, 90).status, "down");
  assert.equal(classify(200, 4000).status, "degraded");
});

test("sites come from HEALTH_SITES when set, and default to every fintoz.co host", () => {
  assert.ok(sitesFrom({}).some((site) => site.url.includes("admin.fintoz.co")));
  assert.ok(sitesFrom({}).some((site) => site.url.includes("amigozz.fintoz.co")));
  assert.deepEqual(sitesFrom({ HEALTH_SITES: "A=https://a.test, B=https://b.test" }).map((site) => site.name), ["A", "B"]);
});

test("the 90 day strip marks bad, warn, ok and days with no checks", () => {
  const today = new Date("2026-12-24T10:00:00Z");
  const strip = dayStrip([
    { day: "2026-12-24", down: false, degraded: false },
    { day: "2026-12-23", down: false, degraded: true },
    { day: "2026-12-22", down: true, degraded: false },
  ], today);
  assert.equal(strip.length, 90);
  assert.deepEqual(strip.slice(-4), ["none", "bad", "warn", "ok"]);
});

test("WhatsApp is unconfigured without a token and reads the number status from Meta otherwise", async () => {
  assert.equal((await probeWhatsapp({})).status, "unconfigured");
  const env = { WHATSAPP_ACCESS_TOKEN: "at", WHATSAPP_PHONE_NUMBER_ID: "555" };
  const ok = await probeWhatsapp(env, async () => ({ ok: true, status: 200, json: async () => ({ display_phone_number: "+91 98765", quality_rating: "GREEN", status: "CONNECTED" }) }));
  assert.equal(ok.status, "operational");
  const red = await probeWhatsapp(env, async () => ({ ok: true, status: 200, json: async () => ({ quality_rating: "RED", status: "CONNECTED" }) }));
  assert.equal(red.status, "degraded");
  const bad = await probeWhatsapp(env, async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "Token expired" } }) }));
  assert.equal(bad.status, "down");
  assert.equal(bad.detail, "Token expired");
  const offline = await probeWhatsapp(env, async () => { throw new Error("offline"); });
  assert.equal(offline.status, "down");
});

test("tenants are read from companies, add-ons toggle per company, and health is recorded", async () => {
  const db = new PGlite();
  const settingsId = "00000000-0000-4000-8000-000000000001";
  const amigozzId = "00000000-0000-4000-8000-000000000009";
  const userId = "00000000-0000-4000-8000-000000000004";
  let server;
  try {
    await db.exec(`
      CREATE TABLE settings (id uuid PRIMARY KEY, business_name text, tenant_kind text, created_at timestamptz DEFAULT now());
      CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, outlet_id uuid, role text, name text, email text, phone text, active boolean DEFAULT true, created_at timestamptz DEFAULT now());
      CREATE TABLE outlets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id uuid, name text, city text, brand text);
      CREATE TABLE support_tickets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
      CREATE TABLE activity (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), at timestamptz DEFAULT now(), outlet_id uuid, actor_id uuid, action text, detail text, status text);
      INSERT INTO support_tickets (status) VALUES ('open'), ('closed');
      INSERT INTO settings (id, business_name, tenant_kind) VALUES ('${settingsId}', 'Bright Fuel', NULL), ('${amigozzId}', 'Sunrise Retail', 'attendance_business');
      INSERT INTO users (id, settings_id, role, name) VALUES ('${userId}', '${settingsId}', 'owner', 'Ravi'), (gen_random_uuid(), '${amigozzId}', 'admin', 'Asha');
      INSERT INTO outlets (settings_id, name, city, brand) VALUES ('${settingsId}', 'Anna Nagar', 'Chennai', 'IOCL'), ('${settingsId}', 'Velachery', 'Chennai', 'IOCL');
    `);
    await db.exec(readFileSync(new URL("../db/admin-platform.sql", import.meta.url), "utf8"));
    await db.exec(readFileSync(new URL("../db/billing.sql", import.meta.url), "utf8"));
    await db.exec(readFileSync(new URL("../db/flags.sql", import.meta.url), "utf8"));
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    const fetchImpl = async (url) => (String(url).includes("admin.fintoz.co") ? { status: 521 } : { status: 200 });
    const app = express();
    app.use(express.json());
    let role = "super_admin";
    app.use("/api", (req, _res, next) => { req.user = { id: userId, role, settings_id: settingsId }; next(); });
    registerAdminPlatform(app, { pool, wrap, bad, requireSuper, env: { WHATSAPP_ACCESS_TOKEN: "at", WHATSAPP_PHONE_NUMBER_ID: "1" }, fetchImpl: async (url, init) => (String(url).includes("graph.facebook.com") ? { ok: true, status: 200, json: async () => ({ quality_rating: "GREEN", status: "CONNECTED" }) } : fetchImpl(url, init)) });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const call = async (path, init = {}) => {
      const response = await fetch(base + path, { ...init, headers: { "content-type": "application/json" }, body: init.body ? JSON.stringify(init.body) : undefined });
      return { status: response.status, body: await response.json() };
    };

    const tenants = await call("/admin/tenants");
    assert.equal(tenants.status, 200);
    assert.equal(tenants.body.length, 2);
    const bright = tenants.body.find((tenant) => tenant.name === "Bright Fuel");
    assert.equal(bright.product, "Petrozz");
    assert.equal(bright.outlets, 2);
    assert.equal(bright.owner, "Ravi");
    assert.equal(tenants.body.find((tenant) => tenant.name === "Sunrise Retail").product, "Amigozz");
    assert.equal(tenantProduct("attendance_business"), "Amigozz");

    await db.exec(`INSERT INTO activity (outlet_id, actor_id, action, detail) SELECT id, '${userId}', 'Shift closed', 'Anna Nagar' FROM outlets WHERE name = 'Anna Nagar'`);
    await db.exec(`INSERT INTO users (settings_id, role, name) VALUES ('${settingsId}', 'staff', 'Anil'), ('${settingsId}', 'staff', 'Bela'), (NULL, 'super_admin', 'Root')`);
    const firstPage = (await call("/admin/directory?limit=2&offset=0")).body;
    assert.equal(firstPage.total, 4);
    assert.equal(firstPage.rows.length, 2);
    assert.deepEqual(firstPage.rows.map((row) => row.name), ["Anil", "Asha"]);
    assert.deepEqual((await call("/admin/directory?limit=2&offset=2")).body.rows.map((row) => row.name), ["Bela", "Ravi"]);
    const found = (await call("/admin/directory?q=velach")).body;
    assert.equal(found.total, 3);
    assert.deepEqual(found.rows[0].outlets.sort(), ["Anna Nagar", "Velachery"]);
    assert.equal((await call("/admin/directory?role=admin")).body.total, 1);
    assert.equal((await call("/admin/directory?q=%25")).body.total, 0);
    await db.exec(`UPDATE users SET active = false WHERE name = 'Bela'`);
    assert.equal((await call("/admin/directory?status=inactive")).body.rows[0].name, "Bela");
    const overview = (await call("/admin/overview")).body;
    assert.deepEqual(overview.companies, { Petrozz: 1, Amigozz: 1 });
    assert.equal(overview.outlets, 2);
    assert.deepEqual(overview.subscriptions, { active: 2, expired: 0, failed: 0 });
    assert.equal(overview.revenue.total, 0);
    assert.equal(overview.trials.length, 0);
    assert.equal(overview.tenantList.length, 2);
    assert.ok(Array.isArray(overview.usersByRole));
    assert.equal(overview.openTickets, 1);
    assert.equal(overview.growth.length, 6);
    assert.equal(overview.growth.at(-1).petrozz, 1);
    assert.equal(overview.growth.at(-1).amigozz, 1);
    const log = (await call("/admin/activity")).body;
    assert.equal(log.length, 1);
    assert.equal(log[0].actor, "Ravi");
    assert.equal(log[0].company, "Bright Fuel");
    assert.equal((await call(`/admin/activity?settingsId=${amigozzId}`)).body.length, 0);
    assert.equal((await call(`/admin/tenants/${settingsId}/addons/nope`, { method: "PUT", body: { enabled: true } })).status, 404);
    assert.equal((await call(`/admin/tenants/${settingsId}/addons/qr`, { method: "PUT", body: { enabled: "yes" } })).status, 400);
    assert.equal((await call(`/admin/tenants/${settingsId}/addons/qr`, { method: "PUT", body: { enabled: true } })).status, 200);
    assert.equal((await call(`/admin/tenants/${settingsId}/addons/whatsapp`, { method: "PUT", body: { enabled: true } })).status, 200);
    assert.deepEqual((await call("/addons")).body.enabled.sort(), ["qr", "whatsapp"]);
    await call("/admin/addons/qr", { method: "PATCH", body: { available: false } });
    assert.deepEqual((await call("/addons")).body.enabled, ["whatsapp"]);
    assert.equal((await call(`/admin/tenants/${amigozzId}/addons/qr`, { method: "PUT", body: { enabled: true } })).status, 409);
    const addons = await call("/admin/addons");
    assert.equal(addons.body.available.qr, false);
    assert.equal(addons.body.available.pos, true);

    const health = await call("/admin/health");
    assert.equal(health.status, 200);
    const byKey = Object.fromEntries(health.body.services.map((service) => [service.key, service]));
    assert.equal(byKey.api.status, "operational");
    assert.equal(byKey.database.status, "operational");
    assert.equal(byKey["site-admin"].status, "down");
    assert.equal(byKey["site-petrozz"].status, "operational");
    assert.equal(byKey.whatsapp.status, "operational");
    assert.equal(byKey["site-admin"].days.length, 90);
    assert.equal(byKey["site-admin"].days.at(-1), "bad");
    assert.equal(byKey["site-admin"].uptime, 0);
    assert.ok(health.body.incidents.some((incident) => incident.service === "admin.fintoz.co"));
    const count = await db.query(`SELECT count(*)::int AS n FROM health_checks`);
    assert.equal(count.rows[0].n, health.body.services.length);

    role = "owner";
    assert.equal((await call("/admin/health")).status, 403);
    assert.equal((await call("/admin/tenants")).status, 403);
    assert.equal((await call("/admin/overview")).status, 403);
    assert.equal((await call("/admin/directory")).status, 403);
    assert.equal((await call("/admin/activity")).status, 403);
    assert.equal((await call("/addons")).status, 200);
  } finally {
    server?.close();
    await db.close();
  }
});

test("failed checks of one outage are merged into a single incident", async () => {
  const { mergeIncidents } = await import("./admin-platform.mjs");
  const at = (min) => new Date(Date.UTC(2026, 0, 1, 10, 30 - min));
  const merged = mergeIncidents([
    { service: "w", status: "down", detail: "HTTP 530", checked_at: at(0) },
    { service: "w", status: "down", detail: "HTTP 530", checked_at: at(5) },
    { service: "w", status: "down", detail: "HTTP 530", checked_at: at(60) },
    { service: "a", status: "down", detail: "HTTP 530", checked_at: at(60) },
  ]);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].checked_at.getTime(), at(5).getTime());
});

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import express from "express";
import { PGlite } from "@electric-sql/pglite";
import { cleanParam, normalizePhone, registerPublicWhatsapp, registerWhatsapp, templatePayload, validSignature } from "./whatsapp.mjs";

test("phone numbers and template values are cleaned for the Cloud API", () => {
  assert.equal(normalizePhone("98765 43210"), "919876543210");
  assert.equal(normalizePhone("+91 98765-43210"), "919876543210");
  assert.equal(normalizePhone("09876543210"), "919876543210");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(cleanParam("a\n\nb   c\t"), "a b c");
  assert.equal(cleanParam("  "), "-");
  const payload = templatePayload("919876543210", "petrozz_bill", "en", ["Ravi", "Bright Fuel"]);
  assert.equal(payload.template.components[0].parameters[1].text, "Bright Fuel");
});

test("webhook signature check", () => {
  const body = Buffer.from('{"a":1}');
  const good = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
  assert.equal(validSignature(body, good, "s3cret"), true);
  assert.equal(validSignature(body, good, "other"), false);
  assert.equal(validSignature(body, "sha256=00", "s3cret"), false);
  assert.equal(validSignature(body, good, ""), false);
});

test("webhook verifies, tracks delivery receipts in order, logs replies; sending logs and reports failures", async () => {
  const db = new PGlite();
  const outletId = "00000000-0000-4000-8000-000000000002";
  const userId = "00000000-0000-4000-8000-000000000004";
  const sent = [];
  let server;
  try {
    await db.exec(`
      CREATE TABLE users (id uuid PRIMARY KEY);
      CREATE TABLE outlets (id uuid PRIMARY KEY, name text);
      CREATE TABLE billing (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, bill_no text, customer_name text, mobile text, total numeric, public_token text, cancelled_at timestamptz);
      INSERT INTO users VALUES ('${userId}');
      INSERT INTO outlets VALUES ('${outletId}', 'Test Station');
      INSERT INTO billing (outlet_id, bill_no, customer_name, mobile, total, public_token) VALUES ('${outletId}', 'OUT-1', 'Ravi', '9876543210', 1250.5, '${"a".repeat(64)}');
    `);
    await db.exec(readFileSync(new URL("../db/whatsapp.sql", import.meta.url), "utf8"));
    await db.exec(`INSERT INTO whatsapp_template_settings (purpose, template, language) VALUES ('credit_reminder', 'petrozz_credit_reminder', 'en'), ('bill', 'petrozz_bill', 'en')`);
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const env = { WHATSAPP_VERIFY_TOKEN: "tok", WHATSAPP_APP_SECRET: "s3cret", WHATSAPP_ACCESS_TOKEN: "at", WHATSAPP_PHONE_NUMBER_ID: "555" };
    let graph = { ok: true, status: 200, body: { messages: [{ id: "wamid.AAA" }] } };
    const fetchImpl = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      return { ok: graph.ok, status: graph.status, json: async () => graph.body };
    };

    const app = express();
    app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
    registerPublicWhatsapp(app, { pool, wrap, env, log: { error() {} } });
    app.use("/api", (req, _res, next) => { req.user = { id: userId, role: "owner" }; next(); });
    // The real outlet check needs the full schema; the send routes are what is under test here.
    const outletAccess = async (db2, _user, id) => {
      const { rows } = await db2.query(`SELECT id, name FROM outlets WHERE id = $1`, [id]);
      if (!rows.length) throw bad("Outlet not found.", 404);
      return rows[0];
    };
    registerWhatsapp(app, { pool, wrap, bad, env, fetchImpl, outletAccess });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;

    // GET verification
    let r = await fetch(`${base}/api/public/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=tok&hub.challenge=12345`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "12345");
    r = await fetch(`${base}/api/public/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`);
    assert.equal(r.status, 403);

    // Pretend a message was sent, then replay receipts out of order
    await db.query(`INSERT INTO whatsapp_messages (direction, outlet_id, kind, phone, wamid, status) VALUES ('out', $1, 'bill', '919876543210', 'wamid.AAA', 'sent')`, [outletId]);
    const post = (payload, secret = "s3cret") => {
      const raw = JSON.stringify(payload);
      return fetch(`${base}/api/public/whatsapp/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` },
        body: raw,
      });
    };
    const status = (s) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: "555" }, statuses: [{ id: "wamid.AAA", status: s }] } }] }] });
    assert.equal((await post(status("read"))).status, 200);
    assert.equal((await post(status("delivered"))).status, 200);
    assert.equal((await db.query(`SELECT status FROM whatsapp_messages WHERE wamid='wamid.AAA'`)).rows[0].status, "read");
    assert.equal((await post(status("read"), "wrong-secret")).status, 403);

    const reply = { entry: [{ changes: [{ value: { metadata: { phone_number_id: "555" }, messages: [{ id: "wamid.IN1", from: "919876543210", type: "text", text: { body: "Thanks" } }] } }] }] };
    assert.equal((await post(reply)).status, 200);
    assert.equal((await post(reply)).status, 200);
    const inbound = (await db.query(`SELECT body, status FROM whatsapp_messages WHERE direction='in'`)).rows;
    assert.deepEqual(inbound, [{ body: "Thanks", status: "received" }]);

    // A call for another phone number is ignored
    const other = { entry: [{ changes: [{ value: { metadata: { phone_number_id: "999" }, messages: [{ id: "wamid.IN2", from: "1", type: "text", text: { body: "x" } }] } }] }] };
    await post(other);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM whatsapp_messages WHERE direction='in'`)).rows[0].n, 1);

    // Sending a credit reminder
    const call = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    graph = { ok: true, status: 200, body: { messages: [{ id: "wamid.REM" }] } };
    r = await call("/api/whatsapp/credit-reminder", { outletId, name: "Ravi", phone: "98765 43210", outstanding: 15000, overdue: 4000 });
    assert.equal(r.status, 200);
    assert.equal(sent[0].url, "https://graph.facebook.com/v23.0/555/messages");
    assert.equal(sent[0].auth, "Bearer at");
    assert.equal(sent[0].body.to, "919876543210");
    assert.deepEqual(sent[0].body.template.components[0].parameters.map((p) => p.text), ["Ravi", "Test Station", "15,000", "4,000"]);
    assert.equal((await db.query(`SELECT status FROM whatsapp_messages WHERE wamid='wamid.REM'`)).rows[0].status, "sent");

    // A bill goes out with its public link
    const billId = (await db.query(`SELECT id FROM billing`)).rows[0].id;
    graph = { ok: true, status: 200, body: { messages: [{ id: "wamid.BILL" }] } };
    r = await call("/api/whatsapp/bill", { outletId, billId });
    assert.equal(r.status, 200);
    const params = sent[1].body.template.components[0].parameters.map((p) => p.text);
    assert.deepEqual(params.slice(0, 4), ["Ravi", "Test Station", "OUT-1", "1,250.5"]);
    assert.equal(params[4], `https://petrozz.fintoz.co/bill/${"a".repeat(64)}`);
    assert.equal(sent[1].body.to, "919876543210");

    // Meta refuses: the message is logged as failed and the caller sees why
    graph = { ok: false, status: 400, body: { error: { message: "Template does not exist" } } };
    r = await call("/api/whatsapp/credit-reminder", { outletId, name: "Ravi", phone: "9876543210", outstanding: 100 });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /Template does not exist/);
    assert.equal((await db.query(`SELECT status, error FROM whatsapp_messages WHERE direction='out' AND wamid IS NULL`)).rows[0].status, "failed");

    // Bad input never reaches Meta
    const before = sent.length;
    assert.equal((await call("/api/whatsapp/credit-reminder", { outletId, name: "Ravi", phone: "123", outstanding: 100 })).status, 400);
    assert.equal((await call("/api/whatsapp/credit-reminder", { outletId, name: "Ravi", phone: "9876543210", outstanding: 0 })).status, 400);
    assert.equal(sent.length, before);

    // Not configured: sending is refused, status says so
    const bare = express();
    bare.use(express.json());
    bare.use((req, _res, next) => { req.user = { id: userId }; next(); });
    registerWhatsapp(bare, { pool, wrap, bad, env: {}, fetchImpl, outletAccess });
    bare.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const bareServer = bare.listen(0);
    try {
      const b2 = `http://127.0.0.1:${bareServer.address().port}`;
      assert.deepEqual(await (await fetch(`${b2}/api/whatsapp/status`)).json(), { enabled: false });
      const refused = await fetch(`${b2}/api/whatsapp/credit-reminder`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outletId, name: "R", phone: "9876543210", outstanding: 5 }) });
      assert.equal(refused.status, 503);
    } finally {
      bareServer.close();
    }
  } finally {
    server?.close();
    await db.close();
  }
});

test("templates: sending is checked against Meta's list, and a super admin can list and create the Petrozz templates", async () => {
  const db = new PGlite();
  const outletId = "00000000-0000-4000-8000-000000000002";
  const userId = "00000000-0000-4000-8000-000000000004";
  let role = "owner";
  let templates = [];
  const calls = [];
  let server;
  try {
    await db.exec(`
      CREATE TABLE users (id uuid PRIMARY KEY);
      CREATE TABLE outlets (id uuid PRIMARY KEY, name text);
      INSERT INTO users VALUES ('${userId}');
      INSERT INTO outlets VALUES ('${outletId}', 'Test Station');
    `);
    await db.exec(readFileSync(new URL("../db/whatsapp.sql", import.meta.url), "utf8"));
    const pool = { query: (sql, params) => db.query(sql, params) };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
    const requireSuper = (user) => { if (user.role !== "super_admin") throw bad("Only a super admin can do that.", 403); };
    const env = { WHATSAPP_ACCESS_TOKEN: "at", WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_BUSINESS_ACCOUNT_ID: "waba1" };
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
      if (url.includes("/message_templates") && (init.method || "GET") === "GET") {
        return { ok: true, status: 200, json: async () => ({ data: templates }) };
      }
      if (url.includes("/message_templates")) return { ok: true, status: 200, json: async () => ({ id: "t1", status: "PENDING" }) };
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.T${calls.length}${Math.random()}` }] }) };
    };
    const outletAccess = async (db2, _u, id) => (await db2.query(`SELECT id, name FROM outlets WHERE id = $1`, [id])).rows[0];
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: userId, role }; next(); });
    const wa = registerWhatsapp(app, { pool, wrap, bad, requireSuper, env, fetchImpl, outletAccess });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const remind = () => fetch(`${base}/api/whatsapp/credit-reminder`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outletId, name: "Ravi", phone: "9876543210", outstanding: 100 }) });
    const t = (name, language, status, extra = {}) => ({ id: name, name, language, status, category: "UTILITY", components: [{ type: "BODY", text: "x" }], ...extra });

    // Nothing on the account yet: the default place template (hello_world) is missing
    let r = await remind();
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /"hello_world" does not exist/);
    assert.equal(calls.some((c) => c.url.endsWith("/555/messages")), false);

    // hello_world approved: every place sends it, with no variables
    templates = [t("hello_world", "en_US", "APPROVED", { components: [{ type: "BODY", text: "Hello World" }] }), t("petrozz_credit_reminder", "en_US", "PENDING", { components: [{ type: "BODY", text: "Hi {{1}} from {{2}}: {{3}} due, {{4}} overdue. Thanks." }] })];
    role = "super_admin";
    let listing = await (await fetch(`${base}/api/admin/whatsapp/templates`)).json();
    assert.deepEqual(listing.places.map((x) => [x.purpose, x.template, x.language]), [["credit_reminder", "hello_world", "en_US"], ["bill", "hello_world", "en_US"]]);
    role = "owner";
    assert.equal((await fetch(`${base}/api/admin/whatsapp/templates`)).status, 403);
    calls.length = 0;
    assert.equal((await remind()).status, 200);
    let tpl = calls.find((c) => c.url.endsWith("/555/messages")).body.template;
    assert.equal(tpl.name, "hello_world");
    assert.equal(tpl.language.code, "en_US");
    assert.equal(tpl.components[0].parameters.length, 0);

    // Choosing a place's template: only approved ones, and they must fit
    const choose = (purpose, template, language) => fetch(`${base}/api/admin/whatsapp/places`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ purpose, template, language }) });
    assert.equal((await choose("credit_reminder", "petrozz_credit_reminder", "en_US")).status, 403);
    role = "super_admin";
    r = await choose("credit_reminder", "petrozz_credit_reminder", "en_US");
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /Only approved/);
    templates = [templates[0], t("petrozz_credit_reminder", "en_US", "APPROVED", { components: [{ type: "BODY", text: "Hi {{1}} from {{2}}: {{3}} due, {{4}} overdue. Thanks." }] }), t("too_many", "en_US", "APPROVED", { components: [{ type: "BODY", text: "a {{1}} {{2}} {{3}} {{4}} {{5}} {{6}} b" }] })];
    assert.equal((await choose("credit_reminder", "too_many", "en_US")).status, 400);
    assert.equal((await choose("credit_reminder", "petrozz_credit_reminder", "en_US")).status, 200);
    role = "owner";
    calls.length = 0;
    r = await remind();
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    tpl = calls.find((c) => c.url.endsWith("/555/messages")).body.template;
    assert.equal(tpl.name, "petrozz_credit_reminder");
    assert.deepEqual(tpl.components[0].parameters.map((p) => p.text), ["Ravi", "Test Station", "100", "0"]);

    // The bell: a pending or missing template for a place is reported to the super admin
    templates = [templates[0], t("petrozz_credit_reminder", "en_US", "PENDING")];
    role = "super_admin";
    await fetch(`${base}/api/admin/whatsapp/templates`);
    let alerts = await wa.notes();
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].tone, "warn");
    assert.match(alerts[0].text, /petrozz_credit_reminder.*waiting for Meta/);
    templates = [templates[0], t("petrozz_credit_reminder", "en_US", "REJECTED", { rejected_reason: "INVALID_FORMAT" })];
    await fetch(`${base}/api/admin/whatsapp/templates`);
    alerts = await wa.notes();
    assert.equal(alerts[0].tone, "bad");
    role = "owner";
    r = await remind();
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /rejected/);

    // Wrong language for the chosen template
    templates = [t("petrozz_credit_reminder", "en", "APPROVED")];
    role = "super_admin";
    await fetch(`${base}/api/admin/whatsapp/templates`);
    role = "owner";
    assert.match((await (await remind()).json()).error, /not available in en_US/);

    // Setup creates only what is missing
    role = "super_admin";
    calls.length = 0;
    const setup = await (await fetch(`${base}/api/admin/whatsapp/templates/setup`, { method: "POST" })).json();
    assert.deepEqual(setup.results.map((x) => [x.name, x.outcome]), [["petrozz_credit_reminder", "already there"], ["petrozz_bill", "submitted"]]);
    const posted = calls.filter((c) => c.method === "POST");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].url, "https://graph.facebook.com/v23.0/waba1/message_templates");
    assert.equal(posted[0].body.category, "UTILITY");
    assert.equal(posted[0].body.components[0].example.body_text[0].length, 5);

    // Add template form: validated, then sent to Meta as given
    const add = (body) => fetch(`${base}/api/admin/whatsapp/templates`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const good = { name: "petrozz_receipt", language: "en", category: "utility", body: "Hello {{1}}, we got ₹{{2}}. Thank you.", examples: ["Ravi", "500"], footer: "Petrozz" };
    for (const [patch, rx] of [
      [{ name: "Bad Name" }, /Name must be/],
      [{ body: "{{1}} paid ₹{{2}}" }, /starts or ends with a variable/],
      [{ body: "Hi {{1}}, paid {{3}} ok" }, /in order/],
      [{ examples: ["Ravi"] }, /sample value/],
      [{ category: "AUTH" }, /Utility or Marketing/],
    ]) {
      const bad400 = await add({ ...good, ...patch });
      assert.equal(bad400.status, 400);
      assert.match((await bad400.json()).error, rx);
    }
    calls.length = 0;
    const ok = await add(good);
    assert.equal(ok.status, 201);
    const sent = calls.find((c) => c.method === "POST");
    assert.equal(sent.body.name, "petrozz_receipt");
    assert.deepEqual(sent.body.components.map((c) => c.type), ["BODY", "FOOTER"]);
    assert.deepEqual(sent.body.components[0].example.body_text, [["Ravi", "500"]]);
    role = "owner";
    assert.equal((await add(good)).status, 403);
  } finally {
    server?.close();
    await db.close();
  }
});

// WhatsApp Business Cloud API: one Petrozz number sends credit reminders and bills for every dealer.
// Meta calls the webhook below with delivery receipts and replies; the app calls the /api/whatsapp routes to send.
import { createHmac, timingSafeEqual } from "node:crypto";
import { assertOutlet } from "./auth.mjs";

const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };

export function config(env = process.env) {
  return {
    verifyToken: env.WHATSAPP_VERIFY_TOKEN || "",
    appSecret: env.WHATSAPP_APP_SECRET || "",
    accessToken: env.WHATSAPP_ACCESS_TOKEN || "",
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || "",
    businessAccountId: env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
    apiVersion: env.WHATSAPP_API_VERSION || "v23.0",
    language: env.WHATSAPP_TEMPLATE_LANGUAGE || "en",
    reminderTemplate: env.WHATSAPP_TEMPLATE_CREDIT_REMINDER || "petrozz_credit_reminder",
    billTemplate: env.WHATSAPP_TEMPLATE_BILL || "petrozz_bill",
    dailyLimit: Number(env.WHATSAPP_DAILY_LIMIT_PER_OUTLET) || 300,
    appUrl: (env.PUBLIC_APP_URL || env.FRONTEND_URL || "https://petrozz.fintoz.co").replace(/\/+$/, ""),
  };
}

/** The places in the app that send WhatsApp messages, and the values the app can fill in, in order. */
export const PLACES = {
  credit_reminder: { label: "Credit reminder", values: ["Customer name", "Outlet name", "Outstanding amount", "Overdue amount"] },
  bill: { label: "Bill", values: ["Customer name", "Outlet name", "Bill number", "Bill total", "Bill link"] },
};
/** Used by every place until an admin chooses a template for it. Meta's sample template, which has no variables. */
export const FALLBACK = { template: "hello_world", language: "en_US" };

export const variableCount = (body) => new Set(String(body ?? "").match(/\{\{\d+\}\}/g) ?? []).size;
export const fillBody = (body, params) => String(body ?? "").replace(/\{\{(\d+)\}\}/g, (m, n) => params[Number(n) - 1] ?? m);

export const canSend = (cfg) => Boolean(cfg.accessToken && cfg.phoneNumberId);
export const canManageTemplates = (cfg) => Boolean(cfg.accessToken && cfg.businessAccountId);

/** The two Utility templates Petrozz sends. Variables are filled in this order by the send routes. */
export function templateDefinitions(cfg) {
  return [
    {
      key: "credit_reminder",
      name: cfg.reminderTemplate,
      text: "Hello {{1}}, this is a reminder from {{2}}. Your outstanding balance is ₹{{3}}, of which ₹{{4}} is overdue. Please settle at the earliest. Thank you.",
      example: ["Ravi", "Bright Fuel Station", "15,000", "4,000"],
    },
    {
      key: "bill",
      name: cfg.billTemplate,
      text: "Hello {{1}}, thank you for visiting {{2}}. Your bill {{3}} for ₹{{4}} is ready to view: {{5}} Thank you.",
      example: ["Ravi", "Bright Fuel Station", "OUT-00001", "1,250", "https://petrozz.fintoz.co/bill/abc123"],
    },
  ];
}

export function templateCreateBody(def, language) {
  return {
    name: def.name,
    language,
    category: "UTILITY",
    components: [{ type: "BODY", text: def.text, example: { body_text: [def.example] } }],
  };
}

const CATEGORIES = ["UTILITY", "MARKETING"];

/** Check a template someone typed into the Add template form, with messages written for that person. */
export function validateTemplateInput(input, bad) {
  const b = input && typeof input === "object" ? input : {};
  const name = String(b.name ?? "").trim();
  if (!/^[a-z][a-z0-9_]{2,100}$/.test(name)) throw bad("Name must be 3 or more characters: lowercase letters, numbers and underscores, starting with a letter.");
  const language = String(b.language ?? "").trim();
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) throw bad("Pick a language.");
  const category = String(b.category ?? "").toUpperCase();
  if (!CATEGORIES.includes(category)) throw bad("Category must be Utility or Marketing.");
  const body = String(b.body ?? "").trim();
  if (!body) throw bad("Write the message text.");
  if (body.length > 1024) throw bad("The message can be at most 1024 characters.");
  const found = [...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  const count = new Set(found).size;
  for (let i = 1; i <= count; i += 1) if (!found.includes(i)) throw bad("Variables must be numbered {{1}}, {{2}}, {{3}} in order, with none skipped.");
  if (/\{\{|\}\}/.test(body.replace(/\{\{\s*\d+\s*\}\}/g, ""))) throw bad("Use variables only as {{1}}, {{2}} and so on.");
  if (count > 10) throw bad("Use at most 10 variables.");
  if (/^\s*\{\{/.test(body) || /\}\}\s*$/.test(body)) throw bad("Meta does not accept a message that starts or ends with a variable. Add some words before the first and after the last variable.");
  const normalized = body.replace(/\{\{\s*(\d+)\s*\}\}/g, "{{$1}}");
  const examples = Array.isArray(b.examples) ? b.examples.map((x) => String(x ?? "").trim()) : [];
  if (count && (examples.length < count || examples.slice(0, count).some((x) => !x))) throw bad("Add a sample value for every variable. Meta uses them to review the template.");
  const header = String(b.header ?? "").trim();
  const footer = String(b.footer ?? "").trim();
  if (header.length > 60) throw bad("The header can be at most 60 characters.");
  if (footer.length > 60) throw bad("The footer can be at most 60 characters.");
  if (/\{\{/.test(header) || /\{\{/.test(footer)) throw bad("Variables are only allowed in the message text.");
  return { name, language, category, body: normalized, examples: examples.slice(0, count).map((x) => x.slice(0, 200)), header, footer, count };
}

export function templateFromInput(t) {
  const components = [];
  if (t.header) components.push({ type: "HEADER", format: "TEXT", text: t.header });
  components.push(t.count ? { type: "BODY", text: t.body, example: { body_text: [t.examples] } } : { type: "BODY", text: t.body });
  if (t.footer) components.push({ type: "FOOTER", text: t.footer });
  return { name: t.name, language: t.language, category: t.category, components };
}

async function graph(cfg, fetchImpl, path, init = {}) {
  const response = await fetchImpl(`https://graph.facebook.com/${cfg.apiVersion}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${cfg.accessToken}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

/** Meta's own list of the templates on our WhatsApp Business Account. */
export async function listTemplates(cfg, fetchImpl) {
  const result = await graph(cfg, fetchImpl, `${cfg.businessAccountId}/message_templates?fields=name,language,status,category,rejected_reason,quality_score,components&limit=100`);
  if (!result.ok) throw new Error(String(result.data?.error?.message || `Meta returned ${result.status}.`));
  return (result.data?.data ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    language: t.language,
    status: t.status,
    category: t.category,
    quality: t.quality_score?.score ?? "",
    rejectedReason: t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : "",
    body: (t.components ?? []).find((c) => c.type === "BODY")?.text ?? "",
  }));
}

/** Digits only, with India's 91 added to a 10-digit number. Null when it cannot be a mobile number. */
export function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  const full = digits.length === 10 ? `91${digits}` : digits.length === 11 && digits.startsWith("0") ? `91${digits.slice(1)}` : digits;
  return /^\d{11,15}$/.test(full) ? full : null;
}

/** Meta rejects template values with line breaks, tabs or long runs of spaces. */
export function cleanParam(value) {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return (text || "-").slice(0, 400);
}

export function inr(value) {
  return Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 0 });
}

export function templatePayload(to, name, language, params) {
  return {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: language },
      components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text: cleanParam(text) })) }],
    },
  };
}

/** True when `signature` ("sha256=…") is the HMAC of the raw body under the app secret. */
export function validSignature(rawBody, signature, secret) {
  if (!secret || !signature || !rawBody) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const given = Buffer.from(String(signature));
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Apply one webhook delivery: update statuses of messages we sent and log replies. Returns counts. */
export async function applyWebhook(pool, payload, cfg) {
  let statuses = 0;
  let inbound = 0;
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      if (!value) continue;
      if (cfg.phoneNumberId && value.metadata?.phone_number_id && value.metadata.phone_number_id !== cfg.phoneNumberId) continue;
      for (const item of value.statuses ?? []) {
        const status = String(item.status || "");
        if (!item.id || !["sent", "delivered", "read", "failed"].includes(status)) continue;
        const reason = (item.errors ?? []).map((e) => e.message || e.title || e.code).filter(Boolean).join("; ").slice(0, 500);
        const { rows } = await pool.query(`SELECT id, status FROM whatsapp_messages WHERE wamid = $1`, [item.id]);
        if (!rows.length) continue;
        const current = rows[0].status;
        // Receipts can arrive out of order: never move a message backwards.
        if (status !== "failed" && (RANK[status] ?? 0) <= (RANK[current] ?? 0)) continue;
        if (status === "failed" && current === "read") continue;
        await pool.query(`UPDATE whatsapp_messages SET status = $2, error = $3, updated_at = now() WHERE id = $1`, [rows[0].id, status, status === "failed" ? reason : ""]);
        statuses += 1;
      }
      for (const message of value.messages ?? []) {
        if (!message.id || !message.from) continue;
        const text = message.type === "text" ? message.text?.body ?? "" : `[${message.type || "message"}]`;
        const result = await pool.query(
          `INSERT INTO whatsapp_messages (direction, kind, phone, wamid, status, body)
           VALUES ('in', $1, $2, $3, 'received', $4)
           ON CONFLICT (wamid) WHERE wamid IS NOT NULL DO NOTHING`,
          [message.type || "text", message.from, message.id, String(text).slice(0, 2000)],
        );
        inbound += result.rowCount ?? 0;
      }
    }
  }
  return { statuses, inbound };
}

export function registerPublicWhatsapp(app, { pool, wrap, env = process.env, log = console }) {
  // Meta checks the callback URL once with a GET: echo the challenge when our verify token matches.
  app.get("/api/public/whatsapp/webhook", (req, res) => {
    const cfg = config(env);
    if (cfg.verifyToken && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === cfg.verifyToken) {
      res.status(200).type("text/plain").send(String(req.query["hub.challenge"] ?? ""));
      return;
    }
    res.sendStatus(403);
  });

  app.post("/api/public/whatsapp/webhook", wrap(async (req, res) => {
    const cfg = config(env);
    if (!validSignature(req.rawBody, req.get("x-hub-signature-256"), cfg.appSecret)) {
      res.sendStatus(403);
      return;
    }
    try {
      await applyWebhook(pool, req.body, cfg);
    } catch (error) {
      // Always acknowledge a correctly signed call: Meta retries failures for days and would repeat the same error.
      log.error("whatsapp webhook failed", error);
    }
    res.sendStatus(200);
  }));
}

export function registerWhatsapp(app, { pool, wrap, bad, requireSuper, env = process.env, fetchImpl = fetch, outletAccess = assertOutlet }) {
  // Sending checks the template first, so a missing or unapproved one gives a clear message instead of Meta's error.
  // Looked up at most once a minute; if Meta cannot be reached, sending is still attempted.
  let templateCache = { at: 0, list: null };
  async function templatesNow(cfg, force = false) {
    if (!canManageTemplates(cfg)) return null;
    if (!force && templateCache.list && Date.now() - templateCache.at < 60_000) return templateCache.list;
    try {
      templateCache = { at: Date.now(), list: await listTemplates(cfg, fetchImpl) };
    } catch {
      return templateCache.list;
    }
    return templateCache.list;
  }
  async function assertTemplateReady(cfg, name, language) {
    const list = await templatesNow(cfg);
    if (!list) return null;
    const found = list.filter((t) => t.name === name);
    if (!found.length) throw bad(`The WhatsApp template "${name}" does not exist on the account. A super admin can choose another one under Admin > WhatsApp.`, 409);
    const match = found.find((t) => t.language === language);
    if (!match) throw bad(`The template "${name}" is not available in ${language} (only ${found.map((t) => t.language).join(", ")}). Choose it again under Admin > WhatsApp.`, 409);
    if (match.status === "APPROVED") return match;
    const state = match.status === "PENDING" ? "is still waiting for Meta's approval" : `is ${String(match.status).toLowerCase()}${match.rejectedReason ? ` (${match.rejectedReason.toLowerCase().replace(/_/g, " ")})` : ""}`;
    throw bad(`The template "${name}" ${state}.`, 409);
  }

  /** The template a place sends: the admin's choice, or the built-in default. */
  async function placeTemplate(purpose) {
    try {
      const { rows } = await pool.query(`SELECT template, language FROM whatsapp_template_settings WHERE purpose = $1`, [purpose]);
      if (rows[0]) return { template: rows[0].template, language: rows[0].language };
    } catch {
      // Table not migrated yet: use the default.
    }
    return { ...FALLBACK };
  }

  /** Which template to send for a place, how many values it takes, and the text the customer will see. */
  async function resolve(cfg, purpose, values, preview) {
    const choice = await placeTemplate(purpose);
    const match = await assertTemplateReady(cfg, choice.template, choice.language);
    const wanted = match ? variableCount(match.body) : choice.template === FALLBACK.template ? 0 : values.length;
    if (wanted > values.length) {
      throw bad(`The template "${choice.template}" has ${wanted} variables but ${PLACES[purpose].label.toLowerCase()} messages can fill ${values.length}. Choose another template under Admin > WhatsApp.`, 409);
    }
    const params = values.slice(0, wanted);
    return { ...choice, params, preview: match?.body ? fillBody(match.body, params) : preview };
  }

  async function deliver({ user, outletId, kind, to, values, preview }) {
    const cfg = config(env);
    if (!canSend(cfg)) throw bad("WhatsApp sending is not set up yet.", 503);
    const phone = normalizePhone(to);
    if (!phone) throw bad("Enter a valid mobile number.");
    const { template, language, params, preview: text } = await resolve(cfg, kind, values, preview);
    const today = await pool.query(
      `SELECT count(*)::int AS n FROM whatsapp_messages WHERE outlet_id = $1 AND direction = 'out' AND created_at > now() - interval '1 day'`,
      [outletId],
    );
    if (today.rows[0].n >= cfg.dailyLimit) throw bad("Today's WhatsApp limit for this outlet is reached.", 429);
    const { rows } = await pool.query(
      `INSERT INTO whatsapp_messages (direction, outlet_id, kind, phone, template, body, created_by)
       VALUES ('out', $1, $2, $3, $4, $5, $6) RETURNING id`,
      [outletId, kind, phone, template, text.slice(0, 2000), user.id],
    );
    const id = rows[0].id;
    let failure = "";
    try {
      const response = await fetchImpl(`https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(templatePayload(phone, template, language, params)),
        signal: AbortSignal.timeout(15000),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data?.messages?.[0]?.id) {
        await pool.query(`UPDATE whatsapp_messages SET wamid = $2, status = 'sent', updated_at = now() WHERE id = $1 AND status = 'queued'`, [id, data.messages[0].id]);
        return { id, status: "sent", to: phone };
      }
      failure = String(data?.error?.message || `WhatsApp returned ${response.status}.`).slice(0, 500);
    } catch (error) {
      failure = error instanceof Error ? error.message.slice(0, 500) : "Could not reach WhatsApp.";
    }
    await pool.query(`UPDATE whatsapp_messages SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`, [id, failure]);
    throw bad(`WhatsApp could not send this message. ${failure}`, 502);
  }

  app.get("/api/whatsapp/status", wrap(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ enabled: canSend(config(env)) });
  }));

  app.get("/api/whatsapp/messages", wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const outlet = await outletAccess(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT id, direction, kind, phone, template, status, error, body, created_at AS "createdAt"
       FROM whatsapp_messages WHERE outlet_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [outlet.id],
    );
    res.json(rows);
  }));

  app.post("/api/whatsapp/credit-reminder", wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const outlet = await outletAccess(pool, req.user, req.body?.outletId);
    const b = req.body ?? {};
    const name = String(b.name ?? "").trim();
    if (!name) throw bad("Customer name is required.");
    const outstanding = Number(b.outstanding);
    const overdue = Number(b.overdue) || 0;
    if (!Number.isFinite(outstanding) || outstanding <= 0) throw bad("There is no outstanding balance to remind about.");
    const cfg = config(env);
    const values = [name, outlet.name, inr(outstanding), inr(overdue)];
    const preview = `Hello ${name}, reminder from ${outlet.name}: outstanding ₹${inr(outstanding)}, overdue ₹${inr(overdue)}.`;
    res.json(await deliver({ user: req.user, outletId: outlet.id, kind: "credit_reminder", to: b.phone, values, preview }));
  }));

  app.post("/api/whatsapp/bill", wrap(async (req, res) => {
    res.set("Cache-Control", "no-store");
    const outlet = await outletAccess(pool, req.user, req.body?.outletId);
    const { rows } = await pool.query(
      `SELECT bill_no, customer_name, mobile, total, public_token FROM billing WHERE id = $1 AND outlet_id = $2 AND cancelled_at IS NULL`,
      [req.body?.billId, outlet.id],
    );
    if (!rows.length) throw bad("Bill not found.", 404);
    const bill = rows[0];
    const cfg = config(env);
    const link = `${cfg.appUrl}/bill/${bill.public_token}`;
    const name = bill.customer_name || "Customer";
    const values = [name, outlet.name, bill.bill_no, inr(bill.total), link];
    const preview = `Hello ${name}, your bill ${bill.bill_no} from ${outlet.name} for ₹${inr(bill.total)}: ${link}`;
    res.json(await deliver({ user: req.user, outletId: outlet.id, kind: "bill", to: req.body?.phone || bill.mobile, values, preview }));
  }));

  app.get("/api/admin/whatsapp/templates", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    const cfg = config(env);
    if (!canManageTemplates(cfg)) throw bad("Set WHATSAPP_BUSINESS_ACCOUNT_ID and WHATSAPP_ACCESS_TOKEN to manage templates.", 503);
    let templates;
    try {
      templates = await listTemplates(cfg, fetchImpl);
    } catch (error) {
      throw bad(`Meta could not list the templates. ${error instanceof Error ? error.message : ""}`.trim(), 502);
    }
    templateCache = { at: Date.now(), list: templates };
    const wanted = templateDefinitions(cfg).map((def) => {
      const mine = templates.filter((t) => t.name === def.name);
      const current = mine.find((t) => t.language === cfg.language);
      return { key: def.key, name: def.name, language: cfg.language, text: def.text, example: def.example, status: current ? current.status : mine.length ? "WRONG_LANGUAGE" : "MISSING", foundLanguages: mine.map((t) => t.language) };
    });
    const places = [];
    for (const [purpose, info] of Object.entries(PLACES)) {
      places.push({ purpose, label: info.label, values: info.values, ...(await placeTemplate(purpose)) });
    }
    res.json({ language: cfg.language, wanted, templates, places });
  }));

  app.post("/api/admin/whatsapp/templates", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    const cfg = config(env);
    if (!canManageTemplates(cfg)) throw bad("Set WHATSAPP_BUSINESS_ACCOUNT_ID and WHATSAPP_ACCESS_TOKEN to manage templates.", 503);
    const input = validateTemplateInput(req.body, bad);
    const created = await graph(cfg, fetchImpl, `${cfg.businessAccountId}/message_templates`, { method: "POST", body: JSON.stringify(templateFromInput(input)) });
    if (!created.ok) {
      throw bad(String(created.data?.error?.error_user_msg || created.data?.error?.message || `Meta returned ${created.status}.`).slice(0, 400), 422);
    }
    templateCache = { at: 0, list: null };
    res.status(201).json({ id: created.data?.id ?? "", status: created.data?.status ?? "PENDING", category: created.data?.category ?? input.category });
  }));

  app.put("/api/admin/whatsapp/places", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    const cfg = config(env);
    const purpose = String(req.body?.purpose ?? "");
    if (!PLACES[purpose]) throw bad("Unknown place.");
    const template = String(req.body?.template ?? "");
    const language = String(req.body?.language ?? "");
    const list = (await templatesNow(cfg, true)) ?? [];
    const match = list.find((t) => t.name === template && t.language === language);
    if (!match) throw bad("That template was not found on the WhatsApp account.");
    if (match.status !== "APPROVED") throw bad("Only approved templates can be used. Wait for Meta to approve it first.");
    const needed = variableCount(match.body);
    if (needed > PLACES[purpose].values.length) {
      throw bad(`That template has ${needed} variables, but ${PLACES[purpose].label.toLowerCase()} messages can fill only ${PLACES[purpose].values.length}.`);
    }
    await pool.query(
      `INSERT INTO whatsapp_template_settings (purpose, template, language, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (purpose) DO UPDATE SET template = EXCLUDED.template, language = EXCLUDED.language, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [purpose, template, language, req.user.id],
    );
    res.json({ purpose, template, language });
  }));

  app.post("/api/admin/whatsapp/templates/setup", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    const cfg = config(env);
    if (!canManageTemplates(cfg)) throw bad("Set WHATSAPP_BUSINESS_ACCOUNT_ID and WHATSAPP_ACCESS_TOKEN to manage templates.", 503);
    let existing;
    try {
      existing = await listTemplates(cfg, fetchImpl);
    } catch (error) {
      throw bad(`Meta could not list the templates. ${error instanceof Error ? error.message : ""}`.trim(), 502);
    }
    const results = [];
    for (const def of templateDefinitions(cfg)) {
      if (existing.some((t) => t.name === def.name && t.language === cfg.language)) {
        results.push({ name: def.name, outcome: "already there" });
        continue;
      }
      const created = await graph(cfg, fetchImpl, `${cfg.businessAccountId}/message_templates`, { method: "POST", body: JSON.stringify(templateCreateBody(def, cfg.language)) });
      results.push(created.ok
        ? { name: def.name, outcome: "submitted", status: created.data?.status ?? "PENDING" }
        : { name: def.name, outcome: "failed", error: String(created.data?.error?.error_user_msg || created.data?.error?.message || `Meta returned ${created.status}.`).slice(0, 400) });
    }
    templateCache = { at: 0, list: null };
    res.json({ results });
  }));

  /** Bell alerts for the super admin: a place whose template is missing or not approved, or a template Meta turned off. */
  async function notes() {
    const cfg = config(env);
    if (!canManageTemplates(cfg)) return [];
    const list = await templatesNow(cfg);
    if (!list) return [];
    const out = [];
    const used = new Set();
    for (const [purpose, info] of Object.entries(PLACES)) {
      const choice = await placeTemplate(purpose);
      used.add(`${choice.template}:${choice.language}`);
      const found = list.find((t) => t.name === choice.template && t.language === choice.language);
      const id = `wa-place-${purpose}`;
      const href = "/admin/whatsapp";
      if (!found) out.push({ id, tone: "bad", text: `${info.label} messages use the WhatsApp template "${choice.template}", which is not on the account. Choose another.`, href });
      else if (found.status === "PENDING") out.push({ id, tone: "warn", text: `WhatsApp template "${found.name}" for ${info.label.toLowerCase()} messages is waiting for Meta's approval.`, href });
      else if (found.status !== "APPROVED") out.push({ id, tone: "bad", text: `WhatsApp template "${found.name}" for ${info.label.toLowerCase()} messages is ${found.status.toLowerCase()}. Choose another.`, href });
      else if (variableCount(found.body) > info.values.length) out.push({ id, tone: "bad", text: `WhatsApp template "${found.name}" has more variables than ${info.label.toLowerCase()} messages can fill. Choose another.`, href });
    }
    for (const t of list) {
      if (["REJECTED", "PAUSED", "DISABLED"].includes(t.status) && !used.has(`${t.name}:${t.language}`)) {
        out.push({ id: `wa-template-${t.name}-${t.language}`, tone: "warn", text: `Meta ${t.status.toLowerCase()} the WhatsApp template "${t.name}" (${t.language}).`, href: "/admin/whatsapp" });
      }
    }
    return out;
  }

  return { notes };
}

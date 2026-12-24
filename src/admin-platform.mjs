// Fintoz admin console: platform health (API, database, every fintoz.co site, WhatsApp), add-ons as
// per-company feature flags, and the list of companies (tenants) built from the dealer settings rows.
import { config as whatsappConfig, canSend } from "./whatsapp.mjs";

export const ADDON_KEYS = ["whatsapp", "pos", "face", "qr", "tally", "gst"];

export const DEFAULT_SITES = [
  { key: "site-fintoz", name: "fintoz.co (landing)", url: "https://fintoz.co" },
  { key: "site-www", name: "www.fintoz.co", url: "https://www.fintoz.co" },
  { key: "site-petrozz", name: "petrozz.fintoz.co", url: "https://petrozz.fintoz.co/login" },
  { key: "site-amigozz", name: "amigozz.fintoz.co", url: "https://amigozz.fintoz.co/login" },
  { key: "site-admin", name: "admin.fintoz.co", url: "https://admin.fintoz.co/login" },
  { key: "site-sandbox", name: "sandbox.fintoz.co", url: "https://sandbox.fintoz.co/login" },
  { key: "site-work", name: "work.fintoz.co", url: "https://work.fintoz.co/login" },
];

const SLOW_MS = 2500;

/** HEALTH_SITES="Name=https://url,Name2=https://url2" replaces the default list of Cloudflare sites. */
export function sitesFrom(env = process.env) {
  const raw = String(env.HEALTH_SITES ?? "").trim();
  if (!raw) return DEFAULT_SITES;
  const sites = raw.split(",").map((part, index) => {
    const at = part.indexOf("=");
    const name = at > 0 ? part.slice(0, at).trim() : part.trim();
    const url = at > 0 ? part.slice(at + 1).trim() : part.trim();
    return { key: `site-${index}`, name, url };
  }).filter((site) => /^https?:\/\//i.test(site.url));
  return sites.length ? sites : DEFAULT_SITES;
}

async function timed(run) {
  const started = Date.now();
  try {
    const value = await run();
    return { ...value, latencyMs: Date.now() - started };
  } catch (error) {
    return { status: "down", detail: error?.name === "TimeoutError" ? "Timed out" : String(error?.message ?? error).slice(0, 200), latencyMs: Date.now() - started };
  }
}

export function classify(httpStatus, latencyMs) {
  if (httpStatus >= 500 || httpStatus === 0) return { status: "down", detail: `HTTP ${httpStatus}` };
  if (httpStatus >= 400 && httpStatus !== 401 && httpStatus !== 403) return { status: "down", detail: `HTTP ${httpStatus}` };
  if (latencyMs > SLOW_MS) return { status: "degraded", detail: `Slow response (${latencyMs} ms)` };
  return { status: "operational", detail: `HTTP ${httpStatus}` };
}

export function probeSite(site, fetchImpl = fetch) {
  return timed(async () => {
    const started = Date.now();
    const response = await fetchImpl(site.url, { redirect: "follow", signal: AbortSignal.timeout(8000), headers: { "user-agent": "fintoz-health/1.0" } });
    return classify(response.status, Date.now() - started);
  });
}

export function probeDatabase(pool) {
  return timed(async () => {
    await pool.query("SELECT 1");
    return { status: "operational", detail: "Query ok" };
  });
}

export function probeWhatsapp(env = process.env, fetchImpl = fetch) {
  const cfg = whatsappConfig(env);
  if (!canSend(cfg)) return Promise.resolve({ status: "unconfigured", detail: "No access token or phone number id set", latencyMs: null });
  return timed(async () => {
    const url = `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,status`;
    const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${cfg.accessToken}` }, signal: AbortSignal.timeout(8000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return { status: "down", detail: String(body?.error?.message ?? `Meta returned ${response.status}`).slice(0, 200) };
    const quality = String(body.quality_rating ?? "").toUpperCase();
    const state = String(body.status ?? "").toUpperCase();
    if (quality === "RED") return { status: "degraded", detail: `Number quality is red (${body.display_phone_number ?? ""})`.trim() };
    if (state && state !== "CONNECTED") return { status: "degraded", detail: `Number is ${state.toLowerCase()}` };
    return { status: "operational", detail: `${body.display_phone_number ?? "Connected"}${quality ? ` · quality ${quality.toLowerCase()}` : ""}` };
  });
}

/** Runs every check at once and returns [{ key, name, group, status, latencyMs, detail }]. */
export async function runChecks({ pool, env = process.env, fetchImpl = fetch, started = Date.now() - process.uptime() * 1000 }) {
  const sites = sitesFrom(env);
  const [db, whatsapp, ...siteResults] = await Promise.all([
    probeDatabase(pool),
    probeWhatsapp(env, fetchImpl),
    ...sites.map((site) => probeSite(site, fetchImpl)),
  ]);
  const hours = Math.max(0, Math.floor((Date.now() - started) / 3600000));
  return [
    { key: "api", name: "API", group: "Backend", status: "operational", latencyMs: 0, detail: `Up ${hours} h since last restart` },
    { key: "database", name: "Database", group: "Backend", ...db },
    ...sites.map((site, index) => ({ key: site.key, name: site.name, group: "Cloudflare sites", ...siteResults[index] })),
    { key: "whatsapp", name: "WhatsApp", group: "Messaging", ...whatsapp },
  ];
}

export async function recordChecks(pool, results) {
  for (const result of results) {
    await pool.query(
      `INSERT INTO health_checks (service, status, latency_ms, detail) VALUES ($1, $2, $3, $4)`,
      [result.key, result.status, result.latencyMs, String(result.detail ?? "").slice(0, 300)],
    );
  }
}

/** The last 90 days for one service: a state per day, oldest first, and the share of checks that were not down. */
export function dayStrip(rows, today = new Date()) {
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const days = [];
  for (let offset = 89; offset >= 0; offset -= 1) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - offset)).toISOString().slice(0, 10);
    const row = byDay.get(day);
    days.push(!row ? "none" : row.down ? "bad" : row.degraded ? "warn" : "ok");
  }
  return days;
}

/** One incident per outage: failed checks of the same service, status and detail less than 15 minutes apart are merged, newest first, keeping the time the outage began. */
export function mergeIncidents(events) {
  const merged = [];
  for (const event of events) {
    const prev = merged[merged.length - 1];
    const gap = prev ? new Date(prev.checked_at).getTime() - new Date(event.checked_at).getTime() : 0;
    if (prev && prev.service === event.service && prev.status === event.status && prev.detail === event.detail && gap <= 15 * 60 * 1000) prev.checked_at = event.checked_at;
    else merged.push({ ...event });
  }
  return merged;
}

export async function loadHistory(pool) {
  const days = await pool.query(
    `SELECT service,
            to_char((checked_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
            bool_or(status = 'down') AS down,
            bool_or(status = 'degraded') AS degraded
     FROM health_checks
     WHERE checked_at > now() - interval '90 days' AND status <> 'unconfigured'
     GROUP BY service, 2`,
  );
  const totals = await pool.query(
    `SELECT service, count(*)::int AS total, count(*) FILTER (WHERE status <> 'down')::int AS up
     FROM health_checks
     WHERE checked_at > now() - interval '90 days' AND status <> 'unconfigured'
     GROUP BY service`,
  );
  const events = await pool.query(
    `SELECT service, status, detail, checked_at FROM health_checks
     WHERE status IN ('down', 'degraded') AND checked_at > now() - interval '90 days'
     ORDER BY service, checked_at DESC LIMIT 200`,
  );
  return {
    days: (service) => dayStrip(days.rows.filter((row) => row.service === service)),
    uptime: (service) => {
      const row = totals.rows.find((item) => item.service === service);
      return row && row.total ? Math.round((row.up / row.total) * 10000) / 100 : null;
    },
    checks: (service) => totals.rows.find((item) => item.service === service)?.total ?? 0,
    events: events.rows,
  };
}

export const tenantProduct = (kind) => (kind === "attendance_business" ? "Amigozz" : "Petrozz");

export function registerAdminPlatform(app, { pool, wrap, bad, requireSuper, env = process.env, fetchImpl = fetch }) {
  const names = () => new Map(sitesFrom(env).map((site) => [site.key, site.name]));

  app.get("/api/admin/health", wrap(async (req, res) => {
    requireSuper(req.user);
    const results = await runChecks({ pool, env, fetchImpl });
    // Opening the page checks live, but only adds to the history when the scheduled check is not already fresh,
    // so reloading the page does not pile up checks (and duplicate incidents).
    const last = (await pool.query("SELECT max(checked_at) AS at FROM health_checks")).rows[0]?.at;
    if (!last || Date.now() - new Date(last).getTime() > 2 * 60 * 1000) await recordChecks(pool, results);
    const history = await loadHistory(pool);
    const labels = new Map([["api", "API"], ["database", "Database"], ["whatsapp", "WhatsApp"], ...names()]);
    res.json({
      checkedAt: new Date().toISOString(),
      services: results.map((result) => ({
        ...result,
        uptime: history.uptime(result.key),
        checks: history.checks(result.key),
        days: history.days(result.key),
      })),
      incidents: mergeIncidents(history.events).sort((a, b) => new Date(b.checked_at) - new Date(a.checked_at)).slice(0, 30).map((event) => ({
        service: labels.get(event.service) ?? event.service,
        status: event.status,
        detail: event.detail,
        at: event.checked_at,
      })),
    });
  }));

  async function tenantRows() {
    const { rows } = await pool.query(
      `SELECT s.id, s.business_name, s.tenant_kind, s.created_at,
              (SELECT u.name FROM users u WHERE u.settings_id = s.id AND u.role IN ('owner', 'admin') ORDER BY u.created_at LIMIT 1) AS owner_name,
              (SELECT count(*)::int FROM users u WHERE u.settings_id = s.id AND u.active) AS users,
              (SELECT count(*)::int FROM outlets o WHERE o.settings_id = s.id) AS outlet_count,
              COALESCE((SELECT json_agg(json_build_object('name', o.name, 'city', o.city, 'brand', o.brand) ORDER BY o.name)
                        FROM (SELECT * FROM outlets WHERE settings_id = s.id ORDER BY name LIMIT 6) o), '[]') AS sites,
              COALESCE((SELECT array_agg(t.addon) FROM tenant_addons t WHERE t.settings_id = s.id AND t.enabled), '{}') AS addons
       FROM settings s
       ORDER BY s.created_at`,
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.business_name || row.owner_name || "Unnamed company",
      product: tenantProduct(row.tenant_kind),
      owner: row.owner_name ?? "",
      outlets: row.outlet_count,
      users: row.users,
      sites: row.sites,
      addons: row.addons.filter((key) => ADDON_KEYS.includes(key)),
      since: row.created_at,
    }));
  }

  app.get("/api/admin/tenants", wrap(async (req, res) => {
    // The sales, support and admin team read the tenant list; only the super admin changes anything.
    if (!["super_admin", "team_sales", "team_support", "team_admin"].includes(req.user.role)) requireSuper(req.user);
    res.json(await tenantRows());
  }));

  /** One page of everyone who can sign in (not the super admins), filtered and counted in the database. */
  app.get("/api/admin/directory", wrap(async (req, res) => {
    requireSuper(req.user);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 10));
    const offset = Math.max(0, Math.floor(Number(req.query.offset)) || 0);
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const like = q ? `%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
    const role = req.query.role ? String(req.query.role) : null;
    const active = req.query.status === "active" ? true : req.query.status === "inactive" ? false : null;
    const people = `
      WITH people AS (
        SELECT u.id, u.name, COALESCE(u.email, '') AS email, COALESCE(u.phone, '') AS phone, u.role::text AS role, u.active,
               CASE
                 WHEN u.outlet_id IS NULL THEN COALESCE((SELECT array_agg(o.name ORDER BY o.name) FROM outlets o WHERE o.settings_id = u.settings_id), '{}')
                 ELSE ARRAY[(SELECT o.name FROM outlets o WHERE o.id = u.outlet_id)]
               END AS outlets
        FROM users u
        WHERE u.role::text NOT IN ('super_admin', 'team_sales', 'team_support', 'team_admin', 'team_finance')
      )
      SELECT * FROM people
      WHERE ($1::text IS NULL OR name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 OR array_to_string(outlets, ' ') ILIKE $1 OR role ILIKE $1)
        AND ($2::text IS NULL OR role = $2)
        AND ($3::boolean IS NULL OR active = $3)`;
    const [page, total] = await Promise.all([
      pool.query(`${people} ORDER BY lower(name), id LIMIT $4 OFFSET $5`, [like, role, active, limit, offset]),
      pool.query(`SELECT count(*)::int AS n FROM (${people}) matched`, [like, role, active]),
    ]);
    res.json({
      total: total.rows[0]?.n ?? 0,
      rows: page.rows.map((row) => ({ id: row.id, name: row.name, email: row.email, phone: row.phone, role: row.role, active: row.active, outlets: row.outlets.filter(Boolean) })),
    });
  }));

  app.get("/api/admin/overview", wrap(async (req, res) => {
    requireSuper(req.user);
    const tenants = await tenantRows();
    const count = (product) => tenants.filter((tenant) => tenant.product === product).length;
    const months = await pool.query(
      `SELECT to_char(date_trunc('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
              count(*) FILTER (WHERE tenant_kind IS DISTINCT FROM 'attendance_business')::int AS petrozz,
              count(*) FILTER (WHERE tenant_kind = 'attendance_business')::int AS amigozz
       FROM settings
       WHERE created_at >= date_trunc('month', now()) - interval '5 months'
       GROUP BY 1`,
    );
    const tickets = await pool.query(`SELECT count(*)::int AS n FROM support_tickets WHERE status = 'open'`);
    const today = new Date();
    const growth = [];
    for (let back = 5; back >= 0; back -= 1) {
      const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
      const row = months.rows.find((item) => item.month === month);
      growth.push({ month, petrozz: row?.petrozz ?? 0, amigozz: row?.amigozz ?? 0 });
    }
    // Billing numbers. The pie counts each tenant once: failed when its latest payment failed, else by subscription state.
    // Trial tenants are active until their trial ends, so they sit in Active here and are also counted on their own.
    const productOf = (kind) => tenantProduct(kind);
    const subs = (await pool.query(
      `SELECT sub.settings_id, s.tenant_kind, p.name AS plan, p.trial_days, sub.expires_on,
              CASE WHEN sub.status = 'active' AND sub.expires_on <= current_date THEN 'expired' ELSE sub.status END AS status,
              (SELECT pay.status FROM payments pay WHERE pay.settings_id = sub.settings_id ORDER BY pay.paid_at DESC LIMIT 1) AS last_payment
       FROM subscriptions sub JOIN plans p ON p.id = sub.plan_id JOIN settings s ON s.id = sub.settings_id`,
    )).rows;
    const nameOf = new Map(tenants.map((tenant) => [tenant.id, tenant.name]));
    const standing = { active: 0, expired: 0, failed: 0 };
    for (const sub of subs) {
      if (sub.last_payment === "failed") standing.failed += 1;
      else if (sub.status === "active") standing.active += 1;
      else standing.expired += 1;
    }
    const trials = subs.filter((sub) => sub.trial_days != null && sub.status === "active").map((sub) => ({
      id: sub.settings_id, name: nameOf.get(sub.settings_id) ?? "Unnamed company", product: productOf(sub.tenant_kind), expiresOn: sub.expires_on,
    }));
    const paid = (await pool.query(
      `SELECT s.tenant_kind, COALESCE(sum(pay.amount - pay.refunded), 0)::float AS total, count(*)::int AS payments
       FROM payments pay JOIN settings s ON s.id = pay.settings_id WHERE pay.status IN ('paid', 'partly_refunded') GROUP BY s.tenant_kind`,
    )).rows;
    const revenue = { total: 0, payments: 0, Petrozz: 0, Amigozz: 0 };
    for (const row of paid) {
      const product = productOf(row.tenant_kind);
      revenue.total += row.total; revenue.payments += row.payments; revenue[product] += row.total;
    }
    const roles = (await pool.query(
      `SELECT s.tenant_kind, u.role::text AS role, count(*)::int AS n
       FROM users u JOIN settings s ON s.id = u.settings_id WHERE u.active AND u.role <> 'super_admin' GROUP BY 1, 2 ORDER BY 3 DESC`,
    )).rows.map((row) => ({ product: productOf(row.tenant_kind), role: row.role, count: row.n }));
    res.json({
      subscriptions: standing,
      trials,
      revenue,
      usersByRole: roles,
      tenantList: tenants.map((tenant) => ({ id: tenant.id, name: tenant.name, product: tenant.product, users: tenant.users, outlets: tenant.outlets })),
      companies: { Petrozz: count("Petrozz"), Amigozz: count("Amigozz") },
      outlets: tenants.reduce((sum, tenant) => sum + tenant.outlets, 0),
      users: tenants.reduce((sum, tenant) => sum + tenant.users, 0),
      openTickets: tickets.rows[0]?.n ?? 0,
      growth,
      addons: Object.fromEntries(ADDON_KEYS.map((key) => [key, tenants.filter((tenant) => tenant.addons.includes(key)).length])),
    });
  }));

  /** Tenant-wide activity, only when asked for: the newest actions across companies, or one company's. */
  app.get("/api/admin/activity", wrap(async (req, res) => {
    requireSuper(req.user);
    const company = req.query.settingsId ? String(req.query.settingsId) : null;
    const { rows } = await pool.query(
      `SELECT a.at, a.action, a.detail, a.status, u.name AS actor, o.name AS outlet, COALESCE(s.business_name, '') AS company
       FROM activity a
       JOIN outlets o ON o.id = a.outlet_id
       LEFT JOIN settings s ON s.id = o.settings_id
       LEFT JOIN users u ON u.id = a.actor_id
       WHERE ($1::uuid IS NULL OR o.settings_id = $1)
       ORDER BY a.at DESC
       LIMIT 100`,
      [company],
    );
    res.json(rows.map((row) => ({ at: row.at, actor: row.actor ?? "System", action: row.action, detail: row.detail ?? "", outlet: row.outlet, company: row.company })));
  }));

  app.get("/api/admin/addons", wrap(async (req, res) => {
    requireSuper(req.user);
    const { rows } = await pool.query(`SELECT addon, available FROM addon_settings`);
    const available = Object.fromEntries(ADDON_KEYS.map((key) => [key, rows.find((row) => row.addon === key)?.available ?? true]));
    res.json({ available, tenants: await tenantRows() });
  }));

  app.patch("/api/admin/addons/:key", wrap(async (req, res) => {
    requireSuper(req.user);
    if (!ADDON_KEYS.includes(req.params.key)) throw bad("Unknown add-on.", 404);
    if (typeof req.body?.available !== "boolean") throw bad("Send available as true or false.");
    await pool.query(
      `INSERT INTO addon_settings (addon, available) VALUES ($1, $2)
       ON CONFLICT (addon) DO UPDATE SET available = EXCLUDED.available, updated_at = now()`,
      [req.params.key, req.body.available],
    );
    res.json({ addon: req.params.key, available: req.body.available });
  }));

  app.put("/api/admin/tenants/:id/addons/:key", wrap(async (req, res) => {
    requireSuper(req.user);
    if (!ADDON_KEYS.includes(req.params.key)) throw bad("Unknown add-on.", 404);
    if (typeof req.body?.enabled !== "boolean") throw bad("Send enabled as true or false.");
    const found = await pool.query(`SELECT id FROM settings WHERE id = $1`, [req.params.id]);
    if (!found.rows[0]) throw bad("Tenant not found.", 404);
    if (req.body.enabled) {
      const offered = await pool.query(`SELECT available FROM addon_settings WHERE addon = $1`, [req.params.key]);
      if (offered.rows[0] && offered.rows[0].available === false) throw bad("This add-on is not available to sell.", 409);
    }
    await pool.query(
      `INSERT INTO tenant_addons (settings_id, addon, enabled, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (settings_id, addon) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [req.params.id, req.params.key, req.body.enabled, req.user.id],
    );
    res.json({ id: req.params.id, addon: req.params.key, enabled: req.body.enabled });
  }));

  /** What the signed-in user's company has switched on, so the apps can show or hide tabs and buttons. */
  app.get("/api/addons", wrap(async (req, res) => {
    if (!req.user.settings_id) return res.json({ enabled: [] });
    const { rows } = await pool.query(
      `SELECT t.addon FROM tenant_addons t
       LEFT JOIN addon_settings a ON a.addon = t.addon
       WHERE t.settings_id = $1 AND t.enabled AND COALESCE(a.available, true)`,
      [req.user.settings_id],
    );
    res.json({ enabled: rows.map((row) => row.addon).filter((key) => ADDON_KEYS.includes(key)) });
  }));
}

/** Records a check every few minutes so the 90-day strips fill in even when nobody has the page open. */
export function startHealthRecorder({ pool, env = process.env, fetchImpl = fetch, log = console }) {
  const every = Number(env.HEALTH_INTERVAL_MS) || 300_000;
  if (every < 0) return () => {};
  const tick = async () => {
    try {
      await recordChecks(pool, await runChecks({ pool, env, fetchImpl }));
      await pool.query(`DELETE FROM health_checks WHERE checked_at < now() - interval '100 days'`);
    } catch (error) {
      log.error("Health check failed", error?.message ?? error);
    }
  };
  const timer = setInterval(tick, every);
  timer.unref?.();
  return () => clearInterval(timer);
}

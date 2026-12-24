/** Generated reports: subscriptions, tenants and WhatsApp communication. Super admin only. Each run is stored in history. */
const KINDS = {
  subscriptions: "Subscription report",
  tenants: "Tenant report",
  communication: "Communication report (WhatsApp)",
};
const words = (text) => String(text ?? "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const PRODUCT = "CASE WHEN s.tenant_kind = 'attendance_business' THEN 'Amigozz' ELSE 'Petrozz' END";
const NAME = "COALESCE(NULLIF(s.business_name, ''), (SELECT u.name FROM users u WHERE u.settings_id = s.id AND u.role IN ('owner', 'admin') ORDER BY u.created_at LIMIT 1), 'Unnamed company')";
const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : "");

/** Builds the columns and rows of one report for a product (or all) and a date range (inclusive, optional). */
export async function buildReport(pool, kind, { product, from, to }) {
  const params = [product || null, from || null, to || null];
  if (kind === "subscriptions") {
    const { rows } = await pool.query(
      `SELECT ${NAME} AS tenant, ${PRODUCT} AS product, p.name AS plan, sub.term, sub.amount::float AS amount, sub.coupon_code,
              sub.started_on, sub.renews_on, sub.expires_on,
              CASE WHEN sub.status = 'active' AND sub.expires_on <= current_date THEN 'expired' ELSE sub.status END AS status,
              (SELECT pay.status FROM payments pay WHERE pay.settings_id = sub.settings_id ORDER BY pay.paid_at DESC LIMIT 1) AS last_payment
       FROM subscriptions sub JOIN plans p ON p.id = sub.plan_id JOIN settings s ON s.id = sub.settings_id
       WHERE ($1::text IS NULL OR ${PRODUCT} = $1)
         AND ($2::date IS NULL OR sub.started_on >= $2) AND ($3::date IS NULL OR sub.started_on <= $3)
       ORDER BY sub.started_on DESC, 1`,
      params,
    );
    return {
      columns: ["Tenant", "Product", "Plan", "Billing cycle", "Amount (₹)", "Coupon", "Started", "Renews", "Expires", "Status", "Last payment"],
      rows: rows.map((r) => [r.tenant, r.product, r.plan, r.term, r.amount, r.coupon_code ?? "", day(r.started_on), day(r.renews_on), day(r.expires_on), words(r.status), r.last_payment ? words(r.last_payment) : ""]),
    };
  }
  if (kind === "tenants") {
    const { rows } = await pool.query(
      `SELECT ${NAME} AS tenant, ${PRODUCT} AS product,
              (SELECT u.name FROM users u WHERE u.settings_id = s.id AND u.role IN ('owner', 'admin') ORDER BY u.created_at LIMIT 1) AS owner,
              (SELECT count(*)::int FROM outlets o WHERE o.settings_id = s.id) AS outlets,
              (SELECT count(*)::int FROM users u WHERE u.settings_id = s.id AND u.active) AS users,
              s.created_at, p.name AS plan,
              CASE WHEN sub.id IS NULL THEN NULL WHEN sub.status = 'active' AND sub.expires_on <= current_date THEN 'expired' ELSE sub.status END AS status,
              sub.expires_on
       FROM settings s LEFT JOIN subscriptions sub ON sub.settings_id = s.id LEFT JOIN plans p ON p.id = sub.plan_id
       WHERE ($1::text IS NULL OR ${PRODUCT} = $1)
         AND ($2::date IS NULL OR s.created_at::date >= $2) AND ($3::date IS NULL OR s.created_at::date <= $3)
       ORDER BY s.created_at DESC`,
      params,
    );
    return {
      columns: ["Tenant", "Product", "Owner", "Outlets", "Users", "Created", "Plan", "Plan status", "Expires"],
      rows: rows.map((r) => [r.tenant, r.product, r.owner ?? "", r.outlets, r.users, day(r.created_at), r.plan ?? "", r.status ? words(r.status) : "", day(r.expires_on)]),
    };
  }
  // Communication: what each tenant sent and received on WhatsApp, by message type and delivery outcome.
  const { rows } = await pool.query(
    `SELECT s.id, ${NAME} AS tenant, ${PRODUCT} AS product, m.direction, m.kind, m.template, m.status, count(*)::int AS n
     FROM whatsapp_messages m JOIN outlets o ON o.id = m.outlet_id JOIN settings s ON s.id = o.settings_id
     WHERE ($1::text IS NULL OR ${PRODUCT} = $1)
       AND ($2::date IS NULL OR m.created_at::date >= $2) AND ($3::date IS NULL OR m.created_at::date <= $3)
     GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    params,
  );
  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  const tenants = new Map();
  for (const r of rows) {
    const t = tenants.get(r.id) ?? { tenant: r.tenant, product: r.product, sent: 0, delivered: 0, read: 0, failed: 0, received: 0, kinds: {}, templates: {} };
    tenants.set(r.id, t);
    if (r.direction === "in") { t.received += r.n; continue; }
    t.sent += r.n;
    if (r.status === "delivered") t.delivered += r.n;
    if (r.status === "read") { t.delivered += r.n; t.read += r.n; }
    if (r.status === "failed") t.failed += r.n;
    t.kinds[r.kind] = (t.kinds[r.kind] ?? 0) + r.n;
    if (r.template) t.templates[r.template] = (t.templates[r.template] ?? 0) + r.n;
  }
  const list = [...tenants.values()].sort((a, b) => b.sent + b.received - (a.sent + a.received));
  return {
    columns: ["Tenant", "Product", "Messages sent", "Delivered", "Read", "Failed", "Received", ...kinds.map((k) => `${words(k)} messages`), "Templates used"],
    rows: list.map((t) => [
      t.tenant, t.product, t.sent, t.delivered, t.read, t.failed, t.received,
      ...kinds.map((k) => t.kinds[k] ?? 0),
      Object.entries(t.templates).sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} (${n})`).join(", "),
    ]),
  };
}

export function registerReports(app, { pool, wrap, bad, requireSuper }) {
  app.get("/api/admin/reports", wrap(async (req, res) => {
    requireSuper(req.user);
    const { rows } = await pool.query(
      `SELECT r.id, r.kind, r.title, r.product, r.date_from, r.date_to, r.row_count, r.created_at, COALESCE(u.name, 'Unknown') AS generated_by
       FROM admin_reports r LEFT JOIN users u ON u.id = r.generated_by ORDER BY r.created_at DESC LIMIT 500`,
    );
    res.json(rows);
  }));

  app.get("/api/admin/reports/:id", wrap(async (req, res) => {
    requireSuper(req.user);
    const { rows } = await pool.query("SELECT id, kind, title, product, date_from, date_to, row_count, created_at, columns, rows FROM admin_reports WHERE id = $1", [req.params.id]);
    if (!rows[0]) throw bad("Report not found.", 404);
    res.json(rows[0]);
  }));

  app.post("/api/admin/reports", wrap(async (req, res) => {
    requireSuper(req.user);
    const kind = String(req.body?.kind ?? "");
    if (!KINDS[kind]) throw bad("Pick a report type.");
    const product = ["Petrozz", "Amigozz"].includes(req.body?.product) ? req.body.product : null;
    const date = (value) => {
      if (!value) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value)) || Number.isNaN(Date.parse(value))) throw bad("Use valid dates.");
      return String(value);
    };
    const from = date(req.body?.from);
    const to = date(req.body?.to);
    if (from && to && from > to) throw bad("The start date is after the end date.");
    const built = await buildReport(pool, kind, { product, from, to });
    const title = `${KINDS[kind]}${product ? ` · ${product}` : ""}`;
    const { rows } = await pool.query(
      `INSERT INTO admin_reports (kind, title, product, date_from, date_to, row_count, columns, rows, generated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9) RETURNING id`,
      [kind, title, product, from, to, built.rows.length, JSON.stringify(built.columns), JSON.stringify(built.rows), req.user.id ?? null],
    );
    res.status(201).json({ id: rows[0].id, ...built });
  }));

  app.delete("/api/admin/reports/:id", wrap(async (req, res) => {
    requireSuper(req.user);
    await pool.query("DELETE FROM admin_reports WHERE id = $1", [req.params.id]);
    res.json({ ok: true });
  }));
}

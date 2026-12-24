// Fintoz billing, read by the admin console: plans with their prices per term, subscriptions, invoices, payments and coupons.

/** A tenant is named after its business, or after its owner when it has no business name (as in the tenant list). */
const TENANT_NAME = `COALESCE(NULLIF(s.business_name, ''), (SELECT u.name FROM users u WHERE u.settings_id = s.id AND u.role::text IN ('owner', 'admin') ORDER BY u.created_at LIMIT 1), 'Unnamed tenant')`;

const asNumber = (value) => Number(value ?? 0);

export function registerBilling(app, { pool, wrap, bad, requireSuper }) {
  /** The super admin and the finance and sales team read billing. */
  function canRead(user) {
    if (!["super_admin", "team_finance", "team_sales", "team_admin", "team_support"].includes(user.role)) requireSuper(user);
  }

  app.get("/api/admin/plans", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT p.id, p.product, p.code, p.name, p.rank, p.attendance, p.active,
              COALESCE((SELECT json_agg(json_build_object('term', pp.term, 'months', pp.months, 'price', pp.price) ORDER BY pp.months)
                        FROM plan_prices pp WHERE pp.plan_id = p.id), '[]') AS prices,
              (SELECT count(*)::int FROM subscriptions s WHERE s.plan_id = p.id AND s.status = 'active') AS tenants
       FROM plans p ORDER BY p.product, p.rank`,
    );
    res.json(rows.map((row) => ({ ...row, prices: row.prices.map((price) => ({ ...price, price: asNumber(price.price) })) })));
  }));

  app.patch("/api/admin/plans/:id/prices/:term", wrap(async (req, res) => {
    requireSuper(req.user);
    const price = Number(req.body?.price);
    if (!Number.isFinite(price) || price < 0) throw bad("Enter a price of zero or more.");
    const { rowCount } = await pool.query("UPDATE plan_prices SET price = $1 WHERE plan_id = $2 AND term = $3", [price, req.params.id, req.params.term]);
    if (!rowCount) throw bad("That price does not exist.", 404);
    res.json({ ok: true });
  }));

  app.get("/api/admin/subscriptions", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT sub.id, s.id AS tenant_id, ${TENANT_NAME} AS tenant, p.product, p.name AS plan, sub.term, sub.amount,
              sub.coupon_code, sub.started_on, sub.renews_on, sub.status
       FROM subscriptions sub JOIN settings s ON s.id = sub.settings_id JOIN plans p ON p.id = sub.plan_id
       ORDER BY sub.created_at DESC`,
    );
    res.json(rows.map((row) => ({ ...row, amount: asNumber(row.amount) })));
  }));

  app.get("/api/admin/invoices", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT i.id, i.number, ${TENANT_NAME} AS tenant, p.product, p.name AS plan, sub.term, i.issued_on, i.list_amount, i.discount, i.amount,
              i.coupon_code, i.status, i.settings_id,
              (SELECT pay.method FROM payments pay WHERE pay.invoice_id = i.id ORDER BY pay.paid_at DESC LIMIT 1) AS method
       FROM invoices i JOIN settings s ON s.id = i.settings_id
       LEFT JOIN subscriptions sub ON sub.id = i.subscription_id LEFT JOIN plans p ON p.id = sub.plan_id
       ORDER BY i.created_at DESC, i.number DESC`,
    );
    res.json(rows.map((row) => ({ ...row, list_amount: asNumber(row.list_amount), discount: asNumber(row.discount), amount: asNumber(row.amount) })));
  }));

  app.get("/api/admin/payments", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT pay.id, i.number AS invoice, ${TENANT_NAME} AS tenant, pl.product, pay.amount, pay.method, pay.status, pay.refunded, pay.paid_at
       FROM payments pay JOIN invoices i ON i.id = pay.invoice_id JOIN settings s ON s.id = pay.settings_id
       LEFT JOIN subscriptions sb ON sb.id = i.subscription_id LEFT JOIN plans pl ON pl.id = sb.plan_id
       ORDER BY pay.paid_at DESC, i.number DESC`,
    );
    res.json(rows.map((row) => ({ ...row, amount: asNumber(row.amount), refunded: asNumber(row.refunded) })));
  }));

  app.get("/api/admin/coupons", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT c.code, c.percent_off, c.active, c.expires_on,
              (SELECT count(*)::int FROM subscriptions s WHERE s.coupon_code = c.code) AS used
       FROM coupons c ORDER BY c.created_at`,
    );
    res.json(rows.map((row) => ({ ...row, percent_off: asNumber(row.percent_off) })));
  }));

  /** Every tenant with the plan it is on, and the history of plan changes. */
  app.get("/api/admin/upgrades", wrap(async (req, res) => {
    canRead(req.user);
    const [tenants, changes] = await Promise.all([
      pool.query(
        `SELECT s.id, ${TENANT_NAME} AS name, CASE WHEN s.tenant_kind = 'attendance_business' THEN 'Amigozz' ELSE 'Petrozz' END AS product,
                sub.plan_id, p.name AS plan, sub.term, sub.renews_on,
                (SELECT max(c.changed_at) FROM plan_changes c WHERE c.settings_id = s.id) AS last_change
         FROM settings s LEFT JOIN subscriptions sub ON sub.settings_id = s.id LEFT JOIN plans p ON p.id = sub.plan_id
         ORDER BY s.created_at`,
      ),
      pool.query(
        `SELECT c.id, ${TENANT_NAME} AS tenant, pt.product, fp.name AS from_plan, c.from_term, tp.name AS to_plan, c.to_term, c.direction, c.changed_at
         FROM plan_changes c JOIN settings s ON s.id = c.settings_id JOIN plans tp ON tp.id = c.to_plan_id JOIN plans pt ON pt.id = c.to_plan_id
         LEFT JOIN plans fp ON fp.id = c.from_plan_id
         ORDER BY c.changed_at DESC LIMIT 200`,
      ),
    ]);
    res.json({ tenants: tenants.rows, changes: changes.rows });
  }));

  /** Moves a tenant to another plan or term of its own product. The price follows its coupon, so FREE100 stays free. */
  app.post("/api/admin/upgrades", wrap(async (req, res) => {
    requireSuper(req.user);
    const { settingsId, planId, term } = req.body ?? {};
    const tenant = (await pool.query("SELECT id, tenant_kind FROM settings WHERE id = $1", [settingsId])).rows[0];
    if (!tenant) throw bad("Pick a tenant.", 404);
    const product = tenant.tenant_kind === "attendance_business" ? "Amigozz" : "Petrozz";
    const target = (await pool.query(
      `SELECT p.id, p.rank, p.product, pp.months, pp.price FROM plans p JOIN plan_prices pp ON pp.plan_id = p.id WHERE p.id = $1 AND pp.term = $2`,
      [planId, term],
    )).rows[0];
    if (!target || target.product !== product) throw bad(`Pick a ${product} plan and one of its billing terms.`);
    const current = (await pool.query(
      `SELECT sub.id, sub.plan_id, sub.term, sub.coupon_code, p.rank, pp.months
       FROM subscriptions sub JOIN plans p ON p.id = sub.plan_id JOIN plan_prices pp ON pp.plan_id = sub.plan_id AND pp.term = sub.term
       WHERE sub.settings_id = $1`,
      [settingsId],
    )).rows[0];
    if (current && current.plan_id === target.id && current.term === term) throw bad("That tenant is already on this plan and term.");
    const percent = current?.coupon_code
      ? asNumber((await pool.query("SELECT percent_off FROM coupons WHERE code = $1", [current.coupon_code])).rows[0]?.percent_off)
      : 0;
    const amount = Math.round(asNumber(target.price) * (1 - percent / 100) * 100) / 100;
    const direction = !current ? "change" : target.rank !== current.rank ? (target.rank > current.rank ? "upgrade" : "downgrade") : target.months !== current.months ? (target.months > current.months ? "upgrade" : "downgrade") : "change";
    if (current) {
      await pool.query(
        "UPDATE subscriptions SET plan_id = $1, term = $2, amount = $3, status = 'active', renews_on = (current_date + ($4 || ' months')::interval)::date WHERE id = $5",
        [target.id, term, amount, String(target.months), current.id],
      );
    } else {
      await pool.query(
        "INSERT INTO subscriptions (settings_id, plan_id, term, amount, renews_on) VALUES ($1, $2, $3, $4, (current_date + ($5 || ' months')::interval)::date)",
        [settingsId, target.id, term, amount, String(target.months)],
      );
    }
    await pool.query(
      "INSERT INTO plan_changes (settings_id, from_plan_id, from_term, to_plan_id, to_term, direction, changed_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [settingsId, current?.plan_id ?? null, current?.term ?? null, target.id, term, direction, req.user.id ?? null],
    );
    res.json({ ok: true, direction });
  }));
}

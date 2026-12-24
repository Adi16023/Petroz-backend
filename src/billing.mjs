// Fintoz billing, read by the admin console: plans with their prices per term, subscriptions, invoices, payments and coupons.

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
      `SELECT sub.id, s.id AS tenant_id, COALESCE(s.business_name, '') AS tenant, p.product, p.name AS plan, sub.term, sub.amount,
              sub.coupon_code, sub.started_on, sub.renews_on, sub.status
       FROM subscriptions sub JOIN settings s ON s.id = sub.settings_id JOIN plans p ON p.id = sub.plan_id
       ORDER BY sub.created_at DESC`,
    );
    res.json(rows.map((row) => ({ ...row, amount: asNumber(row.amount) })));
  }));

  app.get("/api/admin/invoices", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT i.id, i.number, COALESCE(s.business_name, '') AS tenant, p.product, p.name AS plan, sub.term, i.issued_on, i.list_amount, i.discount, i.amount,
              i.coupon_code, i.status
       FROM invoices i JOIN settings s ON s.id = i.settings_id
       LEFT JOIN subscriptions sub ON sub.id = i.subscription_id LEFT JOIN plans p ON p.id = sub.plan_id
       ORDER BY i.created_at DESC, i.number DESC`,
    );
    res.json(rows.map((row) => ({ ...row, list_amount: asNumber(row.list_amount), discount: asNumber(row.discount), amount: asNumber(row.amount) })));
  }));

  app.get("/api/admin/payments", wrap(async (req, res) => {
    canRead(req.user);
    const { rows } = await pool.query(
      `SELECT pay.id, i.number AS invoice, COALESCE(s.business_name, '') AS tenant, pay.amount, pay.method, pay.status, pay.refunded, pay.paid_at
       FROM payments pay JOIN invoices i ON i.id = pay.invoice_id JOIN settings s ON s.id = pay.settings_id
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
}

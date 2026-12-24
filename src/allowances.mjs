const bad = (message, status = 400) => Object.assign(new Error(message), { status });

export const ALLOWANCE_TYPES = ["food", "petrol", "rent", "travel", "other"];
const TYPE_NAMES = { food: "Food & drinks", petrol: "Petrol", rent: "Rent", travel: "Travel" };
const MANAGER_ROLES = ["owner", "super_admin", "admin", "hr"];
const EMPLOYEE_ROLES = ["employee", "staff"];
const MAX_AMOUNT = 10_000_000;

export const canManageAllowances = (user) => MANAGER_ROLES.includes(user.role);

/** Today in India, as YYYY-MM-DD: months and bill dates follow the business's calendar, not the server's. */
export const todayIst = (now = new Date()) => new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export function parseMonth(value, now = new Date()) {
  const month = String(value || todayIst(now).slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw bad("Choose a month.");
  return month;
}

export function parseDay(value, now = new Date()) {
  const day = String(value ?? "");
  const time = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) throw bad("Choose the date on the bill.");
  if (day > todayIst(now)) throw bad("The bill date cannot be in the future.");
  return day;
}

/** Rupees with at most two decimals. */
export function parseAmount(value, { allowZero = false } = {}) {
  const amount = typeof value === "number" ? value : Number(String(value ?? "").trim() || NaN);
  if (!Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) throw bad("Enter an amount.");
  if (amount > MAX_AMOUNT) throw bad("The amount is too large.");
  return Math.round(amount * 100) / 100;
}

export function parseKind(type, label) {
  if (!ALLOWANCE_TYPES.includes(type)) throw bad("Choose an allowance type.");
  if (type !== "other") return { type, label: "" };
  const name = String(label ?? "").trim();
  if (!name) throw bad("Name the other allowance.");
  if (name.length > 40) throw bad("The name is too long.");
  return { type, label: name };
}

export const kindName = ({ type, label }) => (type === "other" ? label : TYPE_NAMES[type]);
const inr = (amount) => `₹${Number(amount).toLocaleString("en-IN")}`;

// The limit in force for a month is the latest one that started on or before it.
const LIMITS_AT = `
  SELECT DISTINCT ON (user_id, type, label) user_id, type, label, amount
  FROM allowance_limits WHERE outlet_id = $1 AND from_month <= $2::date
  ORDER BY user_id, type, label, from_month DESC`;

async function transaction(pool, userId, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One claim or decision at a time per person, so two cannot both spend the same balance.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [String(userId)]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** The limit for one person's allowance in a month, and what claims already take from it. */
async function balance(db, { outletId, userId, type, label, month, except = null }) {
  const limit = await db.query(
    `SELECT amount FROM allowance_limits
     WHERE outlet_id = $1 AND user_id = $2 AND type = $3 AND label = $4 AND from_month <= $5::date
     ORDER BY from_month DESC LIMIT 1`, [outletId, userId, type, label, `${month}-01`]);
  const used = await db.query(
    `SELECT COALESCE(sum(amount) FILTER (WHERE status = 'approved'), 0) AS approved,
            COALESCE(sum(amount) FILTER (WHERE status = 'pending'), 0) AS pending
     FROM allowance_claims
     WHERE outlet_id = $1 AND user_id = $2 AND type = $3 AND label = $4
       AND to_char(spent_on, 'YYYY-MM') = $5 AND id IS DISTINCT FROM $6::uuid`,
    [outletId, userId, type, label, month, except]);
  return { limit: Number(limit.rows[0]?.amount ?? 0), approved: Number(used.rows[0].approved), pending: Number(used.rows[0].pending) };
}

export function registerAllowances(app, { pool, wrap, assertOutlet, log, signedUrl }) {
  const manager = (user) => { if (!canManageAllowances(user)) throw bad("Only an admin or HR can do this.", 403); };

  const claimDto = async (row) => ({
    id: row.id, userId: row.user_id, employee: row.employee ?? null, type: row.type, label: row.label,
    amount: Number(row.amount), spentOn: row.spent_on, note: row.note ?? "", status: row.status,
    decisionNote: row.decision_note ?? "", decidedBy: row.decider ?? null, decidedAt: row.decided_at,
    createdAt: row.created_at, billUrl: await signedUrl(row.bill_key),
  });

  // Each allowance in force for the month with what has been used. Employees get only their own.
  app.get("/api/allowances", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const month = parseMonth(req.query.month);
    const own = canManageAllowances(req.user) ? null : req.user.id;
    const { rows } = await pool.query(
      `WITH limits AS (${LIMITS_AT}),
       used AS (
         SELECT user_id, type, label,
                sum(amount) FILTER (WHERE status = 'approved') AS approved,
                sum(amount) FILTER (WHERE status = 'pending') AS pending
         FROM allowance_claims WHERE outlet_id = $1 AND to_char(spent_on, 'YYYY-MM') = $3
         GROUP BY user_id, type, label)
       SELECT l.user_id, l.type, l.label, l.amount, u.approved, u.pending
       FROM limits l LEFT JOIN used u USING (user_id, type, label)
       WHERE l.amount > 0 AND ($4::uuid IS NULL OR l.user_id = $4::uuid)
       ORDER BY l.type, l.label`, [outlet.id, `${month}-01`, month, own]);
    res.json({
      month,
      rows: rows.map((row) => ({
        userId: row.user_id, type: row.type, label: row.label, limit: Number(row.amount),
        approved: Number(row.approved ?? 0), pending: Number(row.pending ?? 0),
      })),
    });
  }));

  // Set (or with amount 0, remove) a monthly allowance from this month on, for some people or everyone.
  app.put("/api/allowances", wrap(async (req, res) => {
    manager(req.user);
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const kind = parseKind(req.body?.type, req.body?.label);
    const amount = parseAmount(req.body?.amount, { allowZero: true });
    const all = req.body?.userIds === "all";
    const wanted = all ? null : [...new Set(Array.isArray(req.body?.userIds) ? req.body.userIds.map(String) : [])];
    if (wanted && !wanted.length) throw bad("Choose an employee.");
    const people = await pool.query(
      `SELECT id FROM users
       WHERE settings_id = $1 AND (outlet_id IS NULL OR outlet_id = $2) AND active = true
         AND role::text = ANY($3::text[]) AND ($4::text[] IS NULL OR id::text = ANY($4::text[]))`,
      [outlet.settings_id, outlet.id, EMPLOYEE_ROLES, wanted]);
    if (!people.rows.length) throw bad("There are no employees to give this to.");
    if (wanted && people.rows.length !== wanted.length) throw bad("Choose an employee of this business.");
    const ids = people.rows.map((row) => row.id);
    await pool.query(
      `INSERT INTO allowance_limits (outlet_id, user_id, type, label, from_month, amount, updated_by)
       SELECT $1, person, $3, $4, $5::date, $6, $7 FROM unnest($2::uuid[]) AS person
       ON CONFLICT (outlet_id, user_id, type, label, from_month)
       DO UPDATE SET amount = EXCLUDED.amount, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [outlet.id, ids, kind.type, kind.label, `${parseMonth()}-01`, amount, req.user.id]);
    const whom = all ? "everyone" : `${ids.length} employee${ids.length === 1 ? "" : "s"}`;
    await log(req.user, outlet.id, "updated",
      amount ? `${kindName(kind)} allowance ${inr(amount)} a month for ${whom}` : `${kindName(kind)} allowance removed for ${whom}`,
      "allowance_limits", null);
    res.json({ people: ids.length });
  }));

  // Bills, newest first. Filter by month (history) or status (approvals). Employees get only their own.
  app.get("/api/allowance-claims", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const own = canManageAllowances(req.user) ? null : req.user.id;
    const month = req.query.month ? parseMonth(req.query.month) : null;
    const status = ["pending", "approved", "rejected"].includes(req.query.status) ? req.query.status : null;
    const { rows } = await pool.query(
      `SELECT c.*, to_char(c.spent_on, 'YYYY-MM-DD') AS spent_on, u.name AS employee, d.name AS decider
       FROM allowance_claims c JOIN users u ON u.id = c.user_id LEFT JOIN users d ON d.id = c.decided_by
       WHERE c.outlet_id = $1
         AND ($2::uuid IS NULL OR c.user_id = $2::uuid)
         AND ($3::text IS NULL OR to_char(c.spent_on, 'YYYY-MM') = $3)
         AND ($4::text IS NULL OR c.status = $4)
       ORDER BY c.created_at DESC LIMIT 300`, [outlet.id, own, month, status]);
    res.json(await Promise.all(rows.map(claimDto)));
  }));

  // An employee adds a bill. Its photo is uploaded first with POST /api/files (kind "bill").
  app.post("/api/allowance-claims", wrap(async (req, res) => {
    if (!EMPLOYEE_ROLES.includes(req.user.role)) throw bad("Only an employee can claim an allowance.", 403);
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const kind = parseKind(req.body?.type, req.body?.label);
    const amount = parseAmount(req.body?.amount);
    const spentOn = parseDay(req.body?.spentOn);
    const note = String(req.body?.note ?? "").trim().slice(0, 300) || null;
    const billKey = String(req.body?.billKey ?? "");
    const bill = await pool.query(
      `SELECT id FROM files WHERE object_key = $1 AND kind = 'bill' AND created_by = $2`, [billKey, req.user.id]);
    if (!bill.rows[0]) throw bad("Attach the bill.");
    const id = await transaction(pool, req.user.id, async (db) => {
      const current = await balance(db, { outletId: outlet.id, userId: req.user.id, ...kind, month: spentOn.slice(0, 7) });
      if (!current.limit) throw bad("You have no allowance of this type for that month.");
      const left = Math.round((current.limit - current.approved - current.pending) * 100) / 100;
      if (amount > left) throw bad(left > 0 ? `Only ${inr(left)} is left for that month.` : "Nothing is left for that month.");
      const { rows } = await db.query(
        `INSERT INTO allowance_claims (outlet_id, user_id, type, label, amount, spent_on, note, bill_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [outlet.id, req.user.id, kind.type, kind.label, amount, spentOn, note, billKey]);
      return rows[0].id;
    });
    await log(req.user, outlet.id, "created", `${kindName(kind)} bill ${inr(amount)}`, "allowance_claims", id);
    res.status(201).json({ id });
  }));

  async function findClaim(req) {
    const { rows } = await pool.query(
      `SELECT *, to_char(spent_on, 'YYYY-MM') AS month FROM allowance_claims WHERE id::text = $1`, [req.params.id]);
    if (!rows[0]) throw bad("Bill not found.", 404);
    const outlet = await assertOutlet(pool, req.user, rows[0].outlet_id);
    return { claim: rows[0], outlet };
  }

  app.patch("/api/allowance-claims/:id", wrap(async (req, res) => {
    manager(req.user);
    const status = req.body?.status;
    if (status !== "approved" && status !== "rejected") throw bad("Approve or reject the bill.");
    const note = String(req.body?.note ?? "").trim().slice(0, 300) || null;
    const { claim, outlet } = await findClaim(req);
    await transaction(pool, claim.user_id, async (db) => {
      if (status === "approved") {
        const current = await balance(db, { outletId: outlet.id, userId: claim.user_id, type: claim.type, label: claim.label, month: claim.month, except: claim.id });
        const left = Math.round((current.limit - current.approved) * 100) / 100;
        if (Number(claim.amount) > left) throw bad(`Only ${inr(Math.max(0, left))} is left for that month. Raise the allowance or reject the bill.`);
      }
      const { rows } = await db.query(
        `UPDATE allowance_claims SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4
         WHERE id = $1 AND status = 'pending' RETURNING id`, [claim.id, status, req.user.id, note]);
      if (!rows[0]) throw bad("This bill has already been decided.", 409);
    });
    await log(req.user, outlet.id, "updated", `${kindName(claim)} bill ${inr(claim.amount)} ${status}`, "allowance_claims", claim.id);
    res.json({ id: claim.id, status });
  }));

  // An employee can take back their own bill while it is still waiting.
  app.delete("/api/allowance-claims/:id", wrap(async (req, res) => {
    const { claim, outlet } = await findClaim(req);
    if (claim.user_id !== req.user.id) throw bad("You can only remove your own bill.", 403);
    const { rows } = await pool.query(`DELETE FROM allowance_claims WHERE id = $1 AND status = 'pending' RETURNING id`, [claim.id]);
    if (!rows[0]) throw bad("This bill has already been decided.", 409);
    await log(req.user, outlet.id, "deleted", `${kindName(claim)} bill ${inr(claim.amount)} withdrawn`, "allowance_claims", claim.id);
    res.json({ deleted: true });
  }));
}

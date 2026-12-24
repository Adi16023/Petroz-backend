import bcrypt from "bcryptjs";
import { TEAM_ROLES } from "./auth.mjs";

export const TEAM_LABELS = {
  team_sales: "Sales",
  team_support: "Customer support",
  team_admin: "Admin",
  team_finance: "Finance",
};

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const money = (value) => Math.round(Number(value) * 100) / 100;

function memberDto(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone ?? "",
    email: row.email ?? "",
    role: row.role,
    roleLabel: TEAM_LABELS[row.role] ?? row.role,
    active: row.active,
    monthlySalary: Number(row.monthly_salary ?? 0),
    createdAt: row.created_at,
  };
}

export function registerTeam(app, { pool, wrap, bad, requireSuper }) {
  function requireTeam(user) {
    if (user.role !== "super_admin" && !TEAM_ROLES.includes(user.role)) {
      const error = new Error("Only the Fintoz team can do that.");
      error.status = 403;
      throw error;
    }
  }

  async function payOf(userId) {
    const [pay, incentives, payslips] = await Promise.all([
      pool.query(`SELECT monthly_salary FROM team_pay WHERE user_id = $1`, [userId]),
      pool.query(`SELECT id, month, title, amount, created_at FROM team_incentives WHERE user_id = $1 ORDER BY month DESC, created_at DESC`, [userId]),
      pool.query(`SELECT id, month, basic, incentives, deductions, net, note, issued_at FROM team_payslips WHERE user_id = $1 ORDER BY month DESC`, [userId]),
    ]);
    const num = (row, keys) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, keys.includes(k) ? Number(v) : v]));
    return {
      monthlySalary: Number(pay.rows[0]?.monthly_salary ?? 0),
      incentives: incentives.rows.map((row) => num(row, ["amount"])),
      payslips: payslips.rows.map((row) => num(row, ["basic", "incentives", "deductions", "net"])),
    };
  }

  async function ownMember(id) {
    const { rows } = await pool.query(
      `SELECT u.*, p.monthly_salary FROM users u LEFT JOIN team_pay p ON p.user_id = u.id WHERE u.id = $1 AND u.role::text = ANY($2::text[])`,
      [id, TEAM_ROLES],
    );
    if (!rows[0]) throw bad("Team member not found.", 404);
    return rows[0];
  }

  app.get("/api/admin/team", wrap(async (req, res) => {
    requireSuper(req.user);
    const { rows } = await pool.query(
      `SELECT u.*, p.monthly_salary FROM users u LEFT JOIN team_pay p ON p.user_id = u.id
       WHERE u.role::text = ANY($1::text[]) ORDER BY u.active DESC, lower(u.name)`,
      [TEAM_ROLES],
    );
    res.json(rows.map(memberDto));
  }));

  app.post("/api/admin/team", wrap(async (req, res) => {
    requireSuper(req.user);
    const name = String(req.body?.name ?? "").trim();
    const phone = String(req.body?.phone ?? "").trim();
    const email = String(req.body?.email ?? "").trim();
    const password = String(req.body?.password ?? "");
    const role = String(req.body?.role ?? "");
    const salary = req.body?.monthlySalary === undefined || req.body.monthlySalary === "" ? 0 : money(req.body.monthlySalary);
    const digits = phone.replace(/\D/g, "");
    if (!name) throw bad("Name is required.");
    if (!digits) throw bad("Mobile is required.");
    if (password.length < 4) throw bad("Password must be at least 4 characters.");
    if (!TEAM_ROLES.includes(role)) throw bad("Pick a role.");
    if (!Number.isFinite(salary) || salary < 0) throw bad("Salary must be zero or more.");
    const taken = await pool.query(
      `SELECT id FROM users WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1 AND active = true AND role::text <> 'credit_customer'`,
      [digits],
    );
    if (taken.rows.length) throw bad("That mobile is already in use.");
    const hash = await bcrypt.hash(password, 10);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const made = await client.query(
        `INSERT INTO users (settings_id, outlet_id, role, name, phone, email, password_hash, designation, active)
         VALUES (NULL, NULL, $1, $2, $3, $4, $5, $6, true) RETURNING id`,
        [role, name, phone, email || null, hash, TEAM_LABELS[role]],
      );
      await client.query(`INSERT INTO team_pay (user_id, monthly_salary) VALUES ($1, $2)`, [made.rows[0].id, salary]);
      await client.query("COMMIT");
      res.status(201).json(memberDto(await ownMember(made.rows[0].id)));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  app.patch("/api/admin/team/:id", wrap(async (req, res) => {
    requireSuper(req.user);
    const current = await ownMember(req.params.id);
    const body = req.body ?? {};
    const role = body.role === undefined ? current.role : String(body.role);
    if (!TEAM_ROLES.includes(role)) throw bad("Pick a role.");
    const name = body.name === undefined ? current.name : String(body.name).trim();
    if (!name) throw bad("Name is required.");
    const active = body.active === undefined ? current.active : Boolean(body.active);
    let hash = current.password_hash;
    if (body.password !== undefined && body.password !== "") {
      if (String(body.password).length < 4) throw bad("Password must be at least 4 characters.");
      hash = await bcrypt.hash(String(body.password), 10);
    }
    await pool.query(
      `UPDATE users SET name = $2, role = $3, active = $4, password_hash = $5, designation = $6 WHERE id = $1`,
      [current.id, name, role, active, hash, TEAM_LABELS[role]],
    );
    if (body.monthlySalary !== undefined) {
      const salary = money(body.monthlySalary);
      if (!Number.isFinite(salary) || salary < 0) throw bad("Salary must be zero or more.");
      await pool.query(
        `INSERT INTO team_pay (user_id, monthly_salary) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET monthly_salary = EXCLUDED.monthly_salary, updated_at = now()`,
        [current.id, salary],
      );
    }
    res.json(memberDto(await ownMember(current.id)));
  }));

  app.get("/api/admin/team/:id/pay", wrap(async (req, res) => {
    requireSuper(req.user);
    await ownMember(req.params.id);
    res.json(await payOf(req.params.id));
  }));

  app.post("/api/admin/team/:id/incentives", wrap(async (req, res) => {
    requireSuper(req.user);
    await ownMember(req.params.id);
    const month = String(req.body?.month ?? "");
    const title = String(req.body?.title ?? "").trim();
    const amount = money(req.body?.amount);
    if (!MONTH.test(month)) throw bad("Pick a month.");
    if (!title) throw bad("Say what the incentive is for.");
    if (!Number.isFinite(amount) || amount <= 0) throw bad("Amount must be more than zero.");
    await pool.query(
      `INSERT INTO team_incentives (user_id, month, title, amount, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [req.params.id, month, title, amount, req.user.id],
    );
    res.status(201).json(await payOf(req.params.id));
  }));

  app.post("/api/admin/team/:id/payslips", wrap(async (req, res) => {
    requireSuper(req.user);
    const member = await ownMember(req.params.id);
    const month = String(req.body?.month ?? "");
    const deductions = req.body?.deductions === undefined || req.body.deductions === "" ? 0 : money(req.body.deductions);
    if (!MONTH.test(month)) throw bad("Pick a month.");
    if (!Number.isFinite(deductions) || deductions < 0) throw bad("Deductions must be zero or more.");
    const basic = Number(member.monthly_salary ?? 0);
    const earned = await pool.query(`SELECT COALESCE(sum(amount), 0) AS total FROM team_incentives WHERE user_id = $1 AND month = $2`, [member.id, month]);
    const incentives = Number(earned.rows[0].total);
    const net = money(basic + incentives - deductions);
    try {
      await pool.query(
        `INSERT INTO team_payslips (user_id, month, basic, incentives, deductions, net, note, issued_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [member.id, month, basic, incentives, deductions, net, String(req.body?.note ?? "").trim() || null, req.user.id],
      );
    } catch (error) {
      if (error.code === "23505") throw bad("A payslip for that month is already issued.", 409);
      throw error;
    }
    res.status(201).json(await payOf(member.id));
  }));

  /** The signed-in team member's own salary, incentives and payslips. */
  app.get("/api/work/pay", wrap(async (req, res) => {
    requireTeam(req.user);
    res.json(await payOf(req.user.id));
  }));
}

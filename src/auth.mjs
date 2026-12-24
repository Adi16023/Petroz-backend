import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const LOGIN_ROLES = [
  "super_admin",
  "owner",
  "manager",
  "staff",
  "credit_customer",
  "auditor",
  "accounts_auditor",
  "admin",
  "hr",
  "employee",
  "team_sales",
  "team_support",
  "team_admin",
  "team_finance",
];

/** Fintoz staff roles: they sign in on the sandbox and work hosts and belong to no tenant. */
export const TEAM_ROLES = ["team_sales", "team_support", "team_admin", "team_finance"];

/** True when the request comes from the Petrozz or Amigozz mobile app, which sends "X-Client: mobile". */
export function isMobileClient(req) {
  return String(req?.headers?.["x-client"] ?? "").trim().toLowerCase() === "mobile";
}

/** Web sessions end after 12 hours. Mobile app sessions have no expiry and last until the user signs out. */
export function signToken(user, { mobile = false } = {}) {
  const claims = { sub: user.id, dealerId: user.settings_id, role: user.role };
  if (mobile) return jwt.sign({ ...claims, client: "mobile" }, process.env.JWT_SECRET);
  return jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: "12h" });
}

export function requireAuth(pool) {
  return async (req, res, next) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Sign in required." });
    try {
      // The signature is always checked below; the claim only picks whether the 12 hour limit applies.
      const mobile = jwt.decode(token)?.client === "mobile";
      const payload = jwt.verify(token, process.env.JWT_SECRET, mobile ? {} : { maxAge: "12h" });
      const { rows } = await pool.query(
        `SELECT * FROM users WHERE id = $1 AND active = true`,
        [payload.sub],
      );
      const user = rows[0];
      if (!user || !LOGIN_ROLES.includes(user.role)) {
        return res.status(401).json({ error: "Sign in required." });
      }
      req.user = user;
      next();
    } catch {
      return res.status(401).json({ error: "Sign in required." });
    }
  };
}

export async function login(pool, phone, password) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (!digits || !password) {
    const error = new Error("Phone and password are required.");
    error.status = 400;
    throw error;
  }
  const { rows } = await pool.query(
    `SELECT * FROM users
     WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1
       AND role = ANY($2::user_role[])
       AND active = true
     ORDER BY CASE role
       WHEN 'super_admin' THEN 0
       WHEN 'owner' THEN 1
       WHEN 'manager' THEN 2
       WHEN 'admin' THEN 3
       WHEN 'hr' THEN 3
       WHEN 'staff' THEN 4
       ELSE 5
     END`,
    [digits, LOGIN_ROLES],
  );
  for (const user of rows) {
    if (!user.password_hash) continue;
    const ok = await bcrypt.compare(String(password), user.password_hash);
    if (ok) return user;
  }
  const error = new Error("Phone or password is wrong.");
  error.status = 401;
  throw error;
}

export async function outletIdsFor(pool, user) {
  if (user.role === "super_admin") {
    const { rows } = await pool.query(`SELECT id FROM outlets ORDER BY name`);
    return rows.map((row) => row.id);
  }
  if (TEAM_ROLES.includes(user.role)) return [];
  if (user.role === "admin" || user.role === "hr") {
    if (!user.settings_id) return [];
    const { rows } = await pool.query(
      `SELECT id FROM outlets WHERE settings_id = $1 ORDER BY name`,
      [user.settings_id],
    );
    return rows.map((row) => row.id);
  }
  if (!user.outlet_id || user.role === "owner" || user.role === "auditor" || user.role === "accounts_auditor") {
    const { rows } = await pool.query(
      `SELECT id FROM outlets WHERE settings_id = $1 ORDER BY name`,
      [user.settings_id],
    );
    return rows.map((row) => row.id);
  }
  return [user.outlet_id];
}

export async function assertOutlet(pool, user, outletId) {
  if (!outletId) {
    const error = new Error("outletId is required.");
    error.status = 400;
    throw error;
  }
  const { rows } = await pool.query(
    `SELECT id, settings_id, name, code, brand, address, city, state, pincode, phone, gstin, owner_whatsapp, next_bill_no, bill,
            geo_lat, geo_lng, geo_radius, geo_enforce, qr_secret, attendance_mode
     FROM outlets WHERE id = $1`,
    [outletId],
  );
  const outlet = rows[0];
  if (!outlet) {
    const error = new Error("Outlet not found.");
    error.status = 404;
    throw error;
  }
  if (user.role === "super_admin") return outlet;
  if (outlet.settings_id !== user.settings_id) {
    const error = new Error("Outlet not found.");
    error.status = 404;
    throw error;
  }
  const allowed = await outletIdsFor(pool, user);
  if (!allowed.includes(outlet.id)) {
    const error = new Error("This pump is not on your desk.");
    error.status = 403;
    throw error;
  }
  return outlet;
}

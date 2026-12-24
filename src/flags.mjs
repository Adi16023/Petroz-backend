// Page flags: the super admin shows or hides pages per Fintoz team role, and per plan or tenant for Petrozz and Amigozz.
// A missing flag means the default: team pages follow the role's usual tabs, tenant pages are visible.

export const TEAM_ROLES = [
  { role: "team_sales", label: "Sales" },
  { role: "team_support", label: "Customer support" },
  { role: "team_admin", label: "Admin" },
  { role: "team_finance", label: "Finance" },
];

export const TEAM_PAGES = [
  { page: "/work/tenants", label: "Tenants" },
  { page: "/work/subscriptions", label: "Subscriptions" },
  { page: "/work/coupons", label: "Coupons & referrals" },
  { page: "/work/support", label: "Support" },
];

export const TEAM_DEFAULTS = {
  team_sales: ["/work/tenants", "/work/subscriptions", "/work/coupons"],
  team_support: ["/work/support", "/work/tenants"],
  team_admin: ["/work/tenants", "/work/support"],
  team_finance: [],
};

/** Pages a plan or tenant can hide. Dashboard, Settings and Support stay on so nobody is locked out. */
export const TENANT_PAGES = {
  Petrozz: [
    ["/dsr", "DSR"], ["/my-shift", "My shift"], ["/shifts", "Shifts"], ["/sales", "Sales"], ["/billing", "Billing"], ["/dip", "Dip"],
    ["/stock-variation", "Stock variation"], ["/lube", "Lube / Products"], ["/credit", "Credit customers"], ["/ledger", "Customer ledgers"],
    ["/staff", "Staff"], ["/contacts", "Contacts"], ["/attendance", "Attendance"], ["/cash", "Cash"], ["/vendors", "Vendors"],
    ["/purchases", "Purchases"], ["/expenses", "Expenses"], ["/banking", "Banking"], ["/capital", "Capital"], ["/exports", "Exports"],
    ["/audit", "Activity log"], ["/offers", "Offers"],
  ].map(([page, label]) => ({ page, label })),
  Amigozz: [
    ["attendance", "Attendance"], ["employees", "Employees"], ["shifts", "Shifts & Rosters"], ["leave", "Leave Management"],
    ["payroll", "Payroll"], ["reports", "Reports"], ["approvals", "Approvals"],
  ].map(([page, label]) => ({ page, label })),
};

const productOf = (kind) => (kind === "attendance_business" ? "Amigozz" : "Petrozz");

/** The /work pages one team role may open. */
export async function teamPagesFor(pool, role) {
  const { rows } = await pool.query("SELECT page, enabled FROM page_flags WHERE scope = 'team_role' AND subject = $1", [role]);
  const flags = new Map(rows.map((row) => [row.page, row.enabled]));
  return TEAM_PAGES.map((item) => item.page).filter((page) => flags.get(page) ?? (TEAM_DEFAULTS[role] ?? []).includes(page));
}

/** Pages hidden for one tenant: its own flag wins over its plan's flag; no flag means visible. */
export async function hiddenPagesFor(pool, settingsId) {
  if (!settingsId) return [];
  const { rows } = await pool.query(
    `SELECT f.scope, f.page, f.enabled
     FROM page_flags f
     WHERE (f.scope = 'tenant' AND f.subject = $1::text)
        OR (f.scope = 'plan' AND f.subject = (SELECT plan_id::text FROM subscriptions WHERE settings_id = $1::uuid))`,
    [settingsId],
  );
  const state = new Map();
  for (const row of rows.filter((item) => item.scope === "plan")) state.set(row.page, row.enabled);
  for (const row of rows.filter((item) => item.scope === "tenant")) state.set(row.page, row.enabled);
  return [...state].filter(([, enabled]) => !enabled).map(([page]) => page);
}

/** What the app needs next to a signed-in user: the team's pages, or a tenant's hidden pages. */
export async function pageAccess(pool, user) {
  if (String(user.role).startsWith("team_")) return { workPages: await teamPagesFor(pool, user.role) };
  if (user.settings_id) return { hiddenPages: await hiddenPagesFor(pool, user.settings_id) };
  return {};
}


/* ---------------------------------------------------------------------------------------------
 * Hiding a page also closes the APIs that only that page uses, so flags and the API go hand in hand.
 * A shared resource (for example the vendors list, used by Vendors, Purchases and Compliance) closes only when every
 * page that needs it is hidden. Shell data (outlets, dealer, shifts, notifications) and products stay open.
 * ------------------------------------------------------------------------------------------- */

/** The desk lists each Petrozz page loads (mirrors the app's desk-page-keys). */
const PAGE_DESK_KEYS = {
  "/dsr": ["documents", "readings", "products", "nozzles", "parties", "payments"],
  "/my-shift": ["parties", "nozzles", "readings", "documents", "payments", "products", "attendance"],
  "/shifts": ["parties", "nozzles", "readings", "documents", "payments", "products", "attendance"],
  "/cash": ["documents", "capital"],
  "/banking": ["documents", "banks", "capital"],
  "/billing": ["products", "payments"],
  "/sales": ["documents", "parties", "payments"],
  "/credit": ["parties", "documents", "tempCredit"],
  "/ledger": ["parties", "documents"],
  "/purchases": ["documents", "vendors", "products", "banks", "tanks"],
  "/lube": ["products", "documents"],
  "/dip": ["tanks", "readings"],
  "/stock-variation": ["tanks", "nozzles", "readings", "documents", "products"],
  "/expenses": ["documents", "parties"],
  "/vendors": ["vendors"],
  "/staff": ["parties", "attendance", "documents", "activity"],
  "/attendance": ["parties", "attendance", "queries", "documents", "activity"],
  "/capital": ["capital", "documents", "parties", "tempCredit", "tanks", "nozzles", "products", "readings"],
  "/audit": ["activity", "parties"],
};
const ALL_DESK_KEYS = ["outlets", "dealer", "parties", "products", "tanks", "nozzles", "shifts", "readings", "documents", "attendance", "activity", "notifications", "payments", "banks", "vendors", "tempCredit", "queries", "capital"];
// Exports reads whatever lists the tenant can see; it does not keep a hidden page's list open.
const OPEN_KEYS = new Set(["outlets", "dealer", "shifts", "notifications", "products"]);

/** REST areas and the desk list they serve. */
const REST_KEY = [["/api/vendors", "vendors"], ["/api/bank-accounts", "banks"], ["/api/capital", "capital"], ["/api/temp-credit-customers", "tempCredit"], ["/api/queries", "queries"], ["/api/attendance", "attendance"], ["/api/payment-methods", "payments"], ["/api/readings", "readings"], ["/api/activity", "activity"]];
/** REST areas that belong to particular pages. */
const REST_PAGES = [
  ["/api/offers", ["/offers"]], ["/api/contacts", ["/contacts"]], ["/api/billing", ["/billing", "/sales"]],
  ["/api/expense-categories", ["/expenses", "/shifts", "/my-shift"]], ["/api/stock-audits", ["/stock-variation"]], ["/api/payroll", ["payroll"]],
];
/** Work pages and the admin APIs behind them. */
const TEAM_API = [
  ["/api/admin/tenants", "/work/tenants"], ["/api/admin/subscriptions", "/work/subscriptions"],
  ["/api/admin/coupons", "/work/coupons"], ["/api/support-tickets", "/work/support"],
];

/** Desk lists closed because every page that loads them is hidden. */
export function blockedDeskKeys(hidden) {
  const gone = new Set(hidden);
  return ALL_DESK_KEYS.filter((key) => {
    if (OPEN_KEYS.has(key)) return false;
    const users = Object.entries(PAGE_DESK_KEYS).filter(([, keys]) => keys.includes(key)).map(([page]) => page);
    return users.length > 0 && users.every((page) => gone.has(page));
  });
}

/** True when this API path belongs only to hidden pages. */
export function apiBlocked(path, hidden) {
  const gone = new Set(hidden);
  const at = (prefix) => path === prefix || path.startsWith(`${prefix}/`);
  const keys = new Set(blockedDeskKeys(hidden));
  if (REST_KEY.some(([prefix, key]) => at(prefix) && keys.has(key))) return true;
  return REST_PAGES.some(([prefix, pages]) => at(prefix) && pages.every((page) => gone.has(page)));
}

const cache = new Map();
const TTL_MS = 10_000;
/** Call after any change to a flag or a subscription so the guard sees it at once. */
export function clearPageCache() {
  cache.clear();
}

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Express middleware, after sign-in: refuses calls to hidden pages' APIs and trims hidden lists from the desk bundle. */
export function pageGuard(pool, { planExpired, expiredMessage } = {}) {
  return async (req, res, next) => {
    try {
      const user = req.user;
      if (!user || user.role === "super_admin") return next();
      const path = req.originalUrl.split("?")[0].replace(/\/$/, "");
      if (String(user.role).startsWith("team_")) {
        const rule = TEAM_API.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
        if (!rule) return next();
        const pages = await cached(`team:${user.role}`, () => teamPagesFor(pool, user.role));
        if (pages.includes(rule[1])) return next();
        return res.status(403).json({ error: "This page is not switched on for your role." });
      }
      if (!user.settings_id) return next();
      // A tenant whose plan has run out is inactive: signed out, and its APIs refuse.
      if (planExpired && await cached(`expired:${user.settings_id}`, () => planExpired(pool, user.settings_id))) {
        return res.status(401).json({ error: expiredMessage ?? "Your plan has expired." });
      }
      const hidden = await cached(`tenant:${user.settings_id}`, () => hiddenPagesFor(pool, user.settings_id));
      if (!hidden.length) return next();
      if (path === "/api/desk") {
        const blocked = blockedDeskKeys(hidden);
        if (blocked.length) {
          const json = res.json.bind(res);
          res.json = (body) => {
            if (body && typeof body === "object" && !Array.isArray(body)) {
              const trimmed = { ...body };
              for (const key of blocked) delete trimmed[key];
              if (Array.isArray(trimmed.keys)) trimmed.keys = trimmed.keys.filter((key) => !blocked.includes(key));
              return json(trimmed);
            }
            return json(body);
          };
        }
        return next();
      }
      if (apiBlocked(path, hidden)) return res.status(403).json({ error: "This page is not part of your plan." });
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export function registerFlags(app, { pool, wrap, bad, requireSuper }) {
  app.get("/api/admin/flags/team", wrap(async (req, res) => {
    requireSuper(req.user);
    const { rows } = await pool.query("SELECT subject, page, enabled FROM page_flags WHERE scope = 'team_role'");
    const set = new Map(rows.map((row) => [`${row.subject}|${row.page}`, row.enabled]));
    res.json({
      roles: TEAM_ROLES,
      pages: TEAM_PAGES,
      flags: Object.fromEntries(TEAM_ROLES.map(({ role }) => [role, Object.fromEntries(TEAM_PAGES.map(({ page }) => [page, set.get(`${role}|${page}`) ?? (TEAM_DEFAULTS[role] ?? []).includes(page)]))])),
    });
  }));

  app.put("/api/admin/flags/team", wrap(async (req, res) => {
    requireSuper(req.user);
    const { role, page, enabled } = req.body ?? {};
    if (!TEAM_ROLES.some((item) => item.role === role)) throw bad("Pick a team role.");
    if (!TEAM_PAGES.some((item) => item.page === page)) throw bad("That page cannot be switched.");
    if (typeof enabled !== "boolean") throw bad("Send enabled as true or false.");
    await pool.query(
      `INSERT INTO page_flags (scope, subject, page, enabled, updated_by) VALUES ('team_role', $1, $2, $3, $4)
       ON CONFLICT (scope, subject, page) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [role, page, enabled, req.user.id],
    );
    clearPageCache();
    res.json({ ok: true });
  }));

  /** Plans and tenants with their own flags; the page works out what is inherited. */
  app.get("/api/admin/flags/tenant", wrap(async (req, res) => {
    requireSuper(req.user);
    const [plans, tenants, flags] = await Promise.all([
      pool.query("SELECT id, product, name FROM plans ORDER BY product, rank"),
      pool.query(
        `SELECT s.id, COALESCE(s.business_name, '') AS name, s.tenant_kind, sub.plan_id
         FROM settings s LEFT JOIN subscriptions sub ON sub.settings_id = s.id ORDER BY s.created_at`,
      ),
      pool.query("SELECT scope, subject, page, enabled FROM page_flags WHERE scope IN ('plan', 'tenant')"),
    ]);
    res.json({
      pages: TENANT_PAGES,
      plans: plans.rows,
      tenants: tenants.rows.map((row) => ({ id: row.id, name: row.name || "Unnamed tenant", product: productOf(row.tenant_kind), planId: row.plan_id })),
      flags: flags.rows,
    });
  }));

  /** enabled: true or false sets a flag; null removes it so the plan (or the default) applies again. */
  app.put("/api/admin/flags/tenant", wrap(async (req, res) => {
    requireSuper(req.user);
    const { scope, subject, page, enabled } = req.body ?? {};
    if (scope !== "plan" && scope !== "tenant") throw bad("Pick a plan or a tenant.");
    if (typeof subject !== "string" || !subject) throw bad("Pick a plan or a tenant.");
    if (!Object.values(TENANT_PAGES).flat().some((item) => item.page === page)) throw bad("That page cannot be switched.");
    if (enabled === null) {
      await pool.query("DELETE FROM page_flags WHERE scope = $1 AND subject = $2 AND page = $3", [scope, subject, page]);
    } else {
      if (typeof enabled !== "boolean") throw bad("Send enabled as true, false or null.");
      await pool.query(
        `INSERT INTO page_flags (scope, subject, page, enabled, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (scope, subject, page) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [scope, subject, page, enabled, req.user.id],
      );
    }
    clearPageCache();
    res.json({ ok: true });
  }));
}

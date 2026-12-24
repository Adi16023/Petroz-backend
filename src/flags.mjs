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
    res.json({ ok: true });
  }));
}

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

const HR_ROLES = ["owner", "super_admin", "admin", "hr"];
export const GOAL_STATUSES = ["todo", "progress", "achieved"];
export const OUTCOMES = ["Exceeds expectations", "Meets expectations", "Needs improvement"];

export const canManage = (user) => HR_ROLES.includes(user.role);

const clean = (value, max, label, required = true) => {
  const text = String(value ?? "").trim();
  if (required && !text) throw bad(`${label} is required.`);
  if (text.length > max) throw bad(`${label} is too long.`);
  return text;
};

/** Up to 10 goals, each with a title and a known status. */
export function parseGoals(value) {
  if (!Array.isArray(value)) throw bad("Goals must be a list.");
  if (value.length > 10) throw bad("An appraisal has at most 10 goals.");
  return value
    .map((goal) => ({ title: clean(goal?.title, 160, "A goal title", false), status: String(goal?.status ?? "todo") }))
    .filter((goal) => goal.title)
    .map((goal) => {
      if (!GOAL_STATUSES.includes(goal.status)) throw bad("A goal status is not valid.");
      return goal;
    });
}

export const announcementDto = (row) => ({
  id: row.id, title: row.title, body: row.body, createdAt: row.created_at, author: row.author ?? null,
});

export const policyDto = (row) => ({
  id: row.id, title: row.title, category: row.category, body: row.body, version: row.version,
  updatedAt: row.updated_at,
  // How many people have read the current version (managers) and whether this person has (everyone).
  acknowledged: row.ack_version != null && row.ack_version >= row.version,
  readCount: row.read_count == null ? undefined : Number(row.read_count),
});

export const appraisalDto = (row) => ({
  id: row.id, userId: row.user_id, employee: row.employee ?? null, period: row.period, goals: row.goals ?? [],
  outcome: row.outcome ?? "", feedback: row.feedback ?? "", status: row.status,
  updatedAt: row.updated_at, publishedAt: row.published_at,
});

/**
 * People in the chart: each with the person they report to. A manager is picked by id (profile.reportingManagerId);
 * older records only have a typed name, so that is matched too. Nobody reports to themselves.
 */
export function orgRows(users) {
  const byId = new Map(users.map((u) => [u.id, u]));
  const byName = new Map(users.map((u) => [String(u.name).trim().toLowerCase(), u]));
  return users.map((u) => {
    const profile = u.profile && typeof u.profile === "object" ? u.profile : {};
    const picked = profile.reportingManagerId ? byId.get(profile.reportingManagerId) : null;
    const typed = !picked && profile.reportingManager ? byName.get(String(profile.reportingManager).trim().toLowerCase()) : null;
    const boss = picked ?? typed;
    return {
      id: u.id, name: u.name, role: u.role, designation: u.designation ?? "",
      department: String(profile.department ?? ""), managerId: boss && boss.id !== u.id ? boss.id : null,
    };
  });
}

export function registerPeople(app, { pool, wrap, assertOutlet, log, signedUrl }) {
  const manager = (user) => { if (!canManage(user)) throw bad("Only an admin or HR can do this.", 403); };

  // The whole team's names, roles and reporting lines. Everyone in the business can see who works where.
  app.get("/api/org-chart", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT id, name, role, designation, profile FROM users
       WHERE settings_id = $1 AND active = true AND role IN ('admin', 'hr', 'employee', 'manager', 'staff')
         AND (outlet_id IS NULL OR outlet_id = $2)
       ORDER BY name`, [outlet.settings_id, outlet.id]);
    const chart = orgRows(rows);
    const photos = await Promise.all(rows.map((row) => row.profile?.photoKey ? signedUrl(row.profile.photoKey) : null));
    res.json(chart.map((person, i) => ({ ...person, photoUrl: photos[i] })));
  }));

  // ---------- My profile photo ----------
  // The picture is uploaded with POST /api/files (kind "avatar"); this attaches it to the signed-in person.
  app.put("/api/me/photo", wrap(async (req, res) => {
    const key = String(req.body?.key ?? "");
    const { rows } = await pool.query(
      `SELECT id FROM files WHERE object_key = $1 AND kind = 'avatar' AND created_by = $2`, [key, req.user.id]);
    if (!rows[0]) throw bad("Upload the photo first.");
    await pool.query(`UPDATE users SET profile = COALESCE(profile, '{}'::jsonb) || jsonb_build_object('photoKey', $2::text) WHERE id = $1`, [req.user.id, key]);
    res.json({ photoUrl: await signedUrl(key) });
  }));

  app.delete("/api/me/photo", wrap(async (req, res) => {
    await pool.query(`UPDATE users SET profile = COALESCE(profile, '{}'::jsonb) - 'photoKey' WHERE id = $1`, [req.user.id]);
    res.json({ photoUrl: null });
  }));

  // ---------- Announcements ----------
  app.get("/api/announcements", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT a.*, u.name AS author FROM announcements a LEFT JOIN users u ON u.id = a.created_by
       WHERE a.outlet_id = $1 ORDER BY a.created_at DESC LIMIT 100`, [outlet.id]);
    res.json(rows.map(announcementDto));
  }));

  app.post("/api/announcements", wrap(async (req, res) => {
    manager(req.user);
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const title = clean(req.body?.title, 120, "A title");
    const body = clean(req.body?.body, 2000, "A message");
    const { rows } = await pool.query(
      `INSERT INTO announcements (outlet_id, title, body, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
      [outlet.id, title, body, req.user.id]);
    await log(req.user, outlet.id, "created", `Announcement: ${title}`, "announcements", rows[0].id);
    res.status(201).json({ id: rows[0].id });
  }));

  app.delete("/api/announcements/:id", wrap(async (req, res) => {
    manager(req.user);
    const { rows } = await pool.query(`SELECT id, outlet_id, title FROM announcements WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw bad("Announcement not found.", 404);
    const outlet = await assertOutlet(pool, req.user, rows[0].outlet_id);
    await pool.query(`DELETE FROM announcements WHERE id = $1`, [rows[0].id]);
    await log(req.user, outlet.id, "deleted", `Announcement removed: ${rows[0].title}`, "announcements", rows[0].id);
    res.json({ deleted: true });
  }));

  // ---------- Policies ----------
  app.get("/api/policies", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT p.*, k.version AS ack_version,
              (SELECT count(*) FROM policy_acks a WHERE a.policy_id = p.id AND a.version = p.version) AS read_count
       FROM policies p LEFT JOIN policy_acks k ON k.policy_id = p.id AND k.user_id = $2
       WHERE p.outlet_id = $1 ORDER BY p.category, p.title`, [outlet.id, req.user.id]);
    res.json(rows.map((row) => policyDto(row)));
  }));

  app.post("/api/policies", wrap(async (req, res) => {
    manager(req.user);
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const title = clean(req.body?.title, 120, "A title");
    const category = clean(req.body?.category || "General", 40, "A category");
    const body = clean(req.body?.body, 20000, "The policy text");
    const { rows } = await pool.query(
      `INSERT INTO policies (outlet_id, title, category, body, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [outlet.id, title, category, body, req.user.id]);
    await log(req.user, outlet.id, "created", `Policy: ${title}`, "policies", rows[0].id);
    res.status(201).json({ id: rows[0].id });
  }));

  // Changing the text starts a new version, so everyone is asked to read it again.
  app.patch("/api/policies/:id", wrap(async (req, res) => {
    manager(req.user);
    const { rows } = await pool.query(`SELECT * FROM policies WHERE id = $1`, [req.params.id]);
    const current = rows[0];
    if (!current) throw bad("Policy not found.", 404);
    const outlet = await assertOutlet(pool, req.user, current.outlet_id);
    const title = clean(req.body?.title ?? current.title, 120, "A title");
    const category = clean(req.body?.category ?? current.category, 40, "A category");
    const body = clean(req.body?.body ?? current.body, 20000, "The policy text");
    const textChanged = body !== current.body || title !== current.title;
    await pool.query(
      `UPDATE policies SET title = $2, category = $3, body = $4, version = version + $5, updated_at = now() WHERE id = $1`,
      [current.id, title, category, body, textChanged ? 1 : 0]);
    await log(req.user, outlet.id, "updated", `Policy: ${title}`, "policies", current.id);
    res.json({ id: current.id, version: current.version + (textChanged ? 1 : 0) });
  }));

  app.delete("/api/policies/:id", wrap(async (req, res) => {
    manager(req.user);
    const { rows } = await pool.query(`SELECT id, outlet_id, title FROM policies WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw bad("Policy not found.", 404);
    const outlet = await assertOutlet(pool, req.user, rows[0].outlet_id);
    await pool.query(`DELETE FROM policies WHERE id = $1`, [rows[0].id]);
    await log(req.user, outlet.id, "deleted", `Policy removed: ${rows[0].title}`, "policies", rows[0].id);
    res.json({ deleted: true });
  }));

  app.post("/api/policies/:id/ack", wrap(async (req, res) => {
    const { rows } = await pool.query(`SELECT id, outlet_id, version FROM policies WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw bad("Policy not found.", 404);
    await assertOutlet(pool, req.user, rows[0].outlet_id);
    await pool.query(
      `INSERT INTO policy_acks (policy_id, user_id, version) VALUES ($1, $2, $3)
       ON CONFLICT (policy_id, user_id) DO UPDATE SET version = EXCLUDED.version, acked_at = now()`,
      [rows[0].id, req.user.id, rows[0].version]);
    res.json({ acknowledged: true });
  }));

  // ---------- Appraisals ----------
  // Managers see every appraisal of the outlet. Everyone else sees only their own published ones.
  app.get("/api/appraisals", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const mine = canManage(req.user) ? "" : `AND a.user_id = $2 AND a.status = 'published'`;
    const { rows } = await pool.query(
      `SELECT a.*, u.name AS employee FROM appraisals a JOIN users u ON u.id = a.user_id
       WHERE a.outlet_id = $1 ${mine} ORDER BY a.updated_at DESC LIMIT 200`,
      canManage(req.user) ? [outlet.id] : [outlet.id, req.user.id]);
    res.json(rows.map(appraisalDto));
  }));

  async function writeAppraisal(req, existing) {
    const outlet = await assertOutlet(pool, req.user, existing?.outlet_id ?? req.body?.outletId);
    const userId = existing?.user_id ?? req.body?.userId;
    const person = await pool.query(`SELECT id FROM users WHERE id = $1 AND (outlet_id = $2 OR settings_id = $3) AND role IN ('employee','staff','manager','hr')`,
      [userId, outlet.id, outlet.settings_id]);
    if (!person.rows[0]) throw bad("Choose an employee of this business.");
    const period = clean(req.body?.period ?? existing?.period, 40, "A review period");
    const goals = parseGoals(req.body?.goals ?? existing?.goals ?? []);
    const outcome = clean(req.body?.outcome ?? existing?.outcome, 60, "An outcome", false);
    const feedback = clean(req.body?.feedback ?? existing?.feedback, 2000, "Feedback", false);
    if (outcome && !OUTCOMES.includes(outcome)) throw bad("The review outcome is not valid.");
    const publish = req.body?.publish === true;
    if (publish && (!goals.length || !outcome)) throw bad("Add at least one goal and a review outcome before publishing.");
    return { outlet, userId, period, goals: JSON.stringify(goals), outcome: outcome || null, feedback: feedback || null, publish };
  }

  app.post("/api/appraisals", wrap(async (req, res) => {
    manager(req.user);
    const v = await writeAppraisal(req, null);
    const { rows } = await pool.query(
      `INSERT INTO appraisals (outlet_id, user_id, period, goals, outcome, feedback, status, published_at, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, CASE WHEN $8 THEN now() END, $9) RETURNING id`,
      [v.outlet.id, v.userId, v.period, v.goals, v.outcome, v.feedback, v.publish ? "published" : "draft", v.publish, req.user.id]);
    await log(req.user, v.outlet.id, "created", `Appraisal ${v.publish ? "published" : "drafted"}`, "appraisals", rows[0].id);
    res.status(201).json({ id: rows[0].id });
  }));

  app.patch("/api/appraisals/:id", wrap(async (req, res) => {
    manager(req.user);
    const found = await pool.query(`SELECT * FROM appraisals WHERE id = $1`, [req.params.id]);
    if (!found.rows[0]) throw bad("Appraisal not found.", 404);
    const v = await writeAppraisal(req, found.rows[0]);
    await pool.query(
      `UPDATE appraisals SET period = $2, goals = $3::jsonb, outcome = $4, feedback = $5, updated_at = now(),
              status = CASE WHEN $6 THEN 'published' ELSE status END,
              published_at = CASE WHEN $6 AND published_at IS NULL THEN now() ELSE published_at END
       WHERE id = $1`,
      [req.params.id, v.period, v.goals, v.outcome, v.feedback, v.publish]);
    await log(req.user, v.outlet.id, "updated", `Appraisal ${v.publish ? "published" : "saved"}`, "appraisals", req.params.id);
    res.json({ id: req.params.id });
  }));

  app.delete("/api/appraisals/:id", wrap(async (req, res) => {
    manager(req.user);
    const { rows } = await pool.query(`SELECT id, outlet_id FROM appraisals WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw bad("Appraisal not found.", 404);
    const outlet = await assertOutlet(pool, req.user, rows[0].outlet_id);
    await pool.query(`DELETE FROM appraisals WHERE id = $1`, [rows[0].id]);
    await log(req.user, outlet.id, "deleted", "Appraisal removed", "appraisals", rows[0].id);
    res.json({ deleted: true });
  }));
}

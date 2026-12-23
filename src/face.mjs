const bad = (message, status = 400) => Object.assign(new Error(message), { status });

export const MIN_DIMS = 64;
export const MAX_DIMS = 1024;
/**
 * Cosine similarity at or above this counts as the same person. It depends on the embedding model, so it must be
 * calibrated against real photos of real staff before anyone relies on it (set FACE_MATCH_THRESHOLD to change it).
 */
export const DEFAULT_THRESHOLD = 0.6;

export function threshold(env = process.env) {
  const value = Number(env.FACE_MATCH_THRESHOLD);
  return Number.isFinite(value) && value > 0 && value < 1 ? value : DEFAULT_THRESHOLD;
}

/** Validates a vector from the phone and scales it to length 1, so every stored vector compares the same way. */
export function parseEmbedding(value) {
  if (!Array.isArray(value)) throw bad("A face vector is required.");
  if (value.length < MIN_DIMS || value.length > MAX_DIMS) throw bad(`A face vector has ${MIN_DIMS} to ${MAX_DIMS} numbers.`);
  const numbers = value.map(Number);
  if (!numbers.every(Number.isFinite)) throw bad("The face vector is not valid.");
  const length = Math.sqrt(numbers.reduce((sum, n) => sum + n * n, 0));
  if (length < 1e-6) throw bad("The face vector is empty.");
  return numbers.map((n) => n / length);
}

/** Cosine similarity of two unit-length vectors of the same size, -1..1. */
export function similarity(a, b) {
  if (a.length !== b.length) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return Math.max(-1, Math.min(1, dot));
}

/**
 * Judges the face seen now against the enrolled one. `template` is `{ embedding, model }` or null.
 * `ok` is null when there is nothing to check: no enrolled face, or the face was enrolled with another model
 * (the person has to set it up again). It is false for a mismatch or when the phone sent no usable vector.
 */
export function judgeFace({ template, vector, model, limit = threshold() }) {
  if (!template) return { state: "unenrolled", ok: null, score: null };
  if (model != null && model !== template.model) return { state: "model_changed", ok: null, score: null };
  if (vector == null) return { state: "missing", ok: false, score: null };
  let live;
  try { live = parseEmbedding(vector); } catch { return { state: "missing", ok: false, score: null }; }
  const score = similarity(template.embedding, live);
  return { state: score >= limit ? "matched" : "mismatch", ok: score >= limit, score };
}

export async function loadTemplate(pool, userId) {
  const { rows } = await pool.query(`SELECT embedding, model, enrolled_at FROM face_templates WHERE user_id = $1`, [userId]);
  return rows[0] ? { embedding: rows[0].embedding.map(Number), model: rows[0].model, enrolledAt: rows[0].enrolled_at } : null;
}

export function registerFace(app, { pool, wrap, log }) {
  const employeeOnly = (user) => {
    if (user.role !== "employee") throw bad("Face verification is set up by employees for themselves.", 403);
  };

  app.get("/api/face", wrap(async (req, res) => {
    const template = await loadTemplate(pool, req.user.id);
    res.json({ enrolled: Boolean(template), enrolledAt: template?.enrolledAt ?? null, model: template?.model ?? null });
  }));

  // Sets, or replaces, the reference face. Only the vector is kept.
  app.put("/api/face", wrap(async (req, res) => {
    employeeOnly(req.user);
    const embedding = parseEmbedding(req.body?.embedding);
    const model = String(req.body?.model ?? "").trim().slice(0, 60);
    if (!model) throw bad("Say which face model made the vector.");
    const existing = await loadTemplate(pool, req.user.id);
    await pool.query(
      `INSERT INTO face_templates (user_id, embedding, model) VALUES ($1, $2::real[], $3)
       ON CONFLICT (user_id) DO UPDATE SET embedding = EXCLUDED.embedding, model = EXCLUDED.model, updated_at = now()`,
      [req.user.id, embedding, model],
    );
    await log(req.user, null, "updated", existing ? "Face re-enrolled" : "Face enrolled", "face_templates", req.user.id);
    res.json({ enrolled: true });
  }));

  // A check against the saved face without punching in (the "Verify my face" button). Returns the verdict only.
  app.post("/api/face/verify", wrap(async (req, res) => {
    const template = await loadTemplate(pool, req.user.id);
    if (!template) throw bad("Set up face verification first.", 409);
    const verdict = judgeFace({ template, vector: req.body?.embedding, model: String(req.body?.model ?? "") || undefined });
    if (verdict.state === "missing") throw bad("A face vector is required.");
    if (verdict.state === "model_changed") throw bad("Your saved face needs to be set up again.", 409);
    res.json({ matched: verdict.ok, score: verdict.score, threshold: threshold() });
  }));
}

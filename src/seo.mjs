// Title, description, address and sharing overrides for the public Fintoz site (fintoz.co).
// The site's own defaults live in the landing repo; a row here only exists for a page someone edited.

const FIELDS = ["title", "description", "url", "ogTitle", "ogDescription", "ogImage"];
const LIMITS = { title: 200, description: 500, url: 200, ogTitle: 200, ogDescription: 500, ogImage: 500 };
const COLUMNS = { title: "title", description: "description", url: "url", ogTitle: "og_title", ogDescription: "og_description", ogImage: "og_image" };
const MAX_PAGES = 2000;

function dto(row) {
  return {
    title: row.title,
    description: row.description,
    url: row.url,
    ogTitle: row.og_title,
    ogDescription: row.og_description,
    ogImage: row.og_image,
    noindex: row.noindex,
  };
}

async function loadPages(pool) {
  const { rows } = await pool.query(`SELECT * FROM seo_pages ORDER BY path`);
  const pages = {};
  for (const row of rows) pages[row.path] = dto(row);
  return pages;
}

/** A custom address is a single lowercase path ("/pricing-plans"), never an existing one used twice. */
export function cleanUrl(raw) {
  const value = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!value) return "";
  const path = `/${value.replace(/^\/+/, "").replace(/\/+$/, "")}`;
  return path === "/" ? "" : path;
}

export function validateSeo(body, bad) {
  const input = body && typeof body.pages === "object" && body.pages ? body.pages : null;
  if (!input || Array.isArray(input)) throw bad("Send the pages to save.");
  const entries = Object.entries(input);
  if (entries.length > MAX_PAGES) throw bad("Too many pages.");
  const out = [];
  const taken = new Map();
  for (const [path, raw] of entries) {
    if (!/^\/[A-Za-z0-9\-._~/]*$/.test(path) || path.length > 300) throw bad(`"${path}" is not a page path.`);
    const entry = raw && typeof raw === "object" ? raw : {};
    const clean = { noindex: entry.noindex === true };
    for (const field of FIELDS) {
      const value = String(entry[field] ?? "").trim();
      if (value.length > LIMITS[field]) throw bad(`${path}: ${field} is too long (max ${LIMITS[field]}).`);
      clean[field] = field === "url" ? cleanUrl(value) : value;
    }
    if (clean.url) {
      if (path === "/") throw bad("The home page always lives at the main address.");
      if (!/^\/[a-z0-9\-._~/]+$/.test(clean.url)) throw bad(`${path}: the address can only use lowercase letters, numbers and dashes.`);
      if (/^\/(api|_next|admin)(\/|$)/.test(clean.url)) throw bad(`${path}: that address is reserved.`);
      if (taken.has(clean.url)) throw bad(`${path} and ${taken.get(clean.url)} cannot share the address ${clean.url}.`);
      taken.set(clean.url, path);
    }
    if (clean.ogImage && !/^https?:\/\//i.test(clean.ogImage) && !clean.ogImage.startsWith("/")) {
      throw bad(`${path}: the sharing image must be a full web address.`);
    }
    const empty = FIELDS.every((field) => !clean[field]) && !clean.noindex;
    out.push({ path, clean, empty });
  }
  // An address may not be another page's own path unless that page moves away too.
  for (const [url, owner] of taken) {
    const other = out.find((item) => item.path === url && item.path !== owner);
    if (other && !other.clean.url) throw bad(`${owner}: ${url} is already a page. Pick another address.`);
  }
  return out;
}

export function registerPublicSeo(app, { pool, wrap }) {
  app.get("/api/public/seo", wrap(async (_req, res) => {
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=300");
    res.json({ pages: await loadPages(pool) });
  }));
}

export function registerSeo(app, { pool, wrap, bad, requireSuper }) {
  app.get("/api/admin/seo", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    res.json({ pages: await loadPages(pool) });
  }));

  app.put("/api/admin/seo", wrap(async (req, res) => {
    requireSuper(req.user);
    res.set("Cache-Control", "no-store");
    const items = validateSeo(req.body, bad);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // The saved set replaces what was there: pages left out (or emptied) go back to the site's defaults.
      await client.query(`DELETE FROM seo_pages`);
      for (const { path, clean, empty } of items) {
        if (empty) continue;
        await client.query(
          `INSERT INTO seo_pages (path, ${Object.values(COLUMNS).join(", ")}, noindex, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [path, clean.title, clean.description, clean.url, clean.ogTitle, clean.ogDescription, clean.ogImage, clean.noindex, req.user.id],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    res.json({ pages: await loadPages(pool) });
  }));
}

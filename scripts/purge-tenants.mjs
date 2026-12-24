// Deletes every tenant (a `settings` row) except the ones named below, together with all data linked to them.
//
//   DATABASE_URL=postgres://… node scripts/purge-tenants.mjs            # dry run: shows what would go, changes nothing
//   DATABASE_URL=postgres://… node scripts/purge-tenants.mjs --apply    # really deletes (one all-or-nothing transaction)
//
// Their files in object storage (bill PDFs, product images, profile photos, uploads) are deleted too. Set the same
// AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and S3_BUCKET the API uses. --skip-files leaves them.
//
// Take a database backup before --apply. A deletion cannot be undone.
import { pathToFileURL } from "node:url";
import pg from "pg";
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

export const KEEP = ["Adiwebservices", "G Company", "Charan", "Jeevan", "Madesh"];

/** `client` is anything with query(text, params) returning { rows }. Returns the number of rows removed per table. */
export async function purgeTenants(client, { keep = KEEP, apply = false, log = console.log, storage = null } = {}) {
  const q = (text, params) => client.query(text, params);
try {
  await q("BEGIN");

  // 1. Which tenants stay. The name is the one the admin Tenants page shows.
  const { rows: tenants } = await q(`
    SELECT s.id, s.tenant_kind,
           COALESCE(NULLIF(s.business_name, ''), (SELECT u.name FROM users u WHERE u.settings_id = s.id AND u.role IN ('owner', 'admin') ORDER BY u.created_at LIMIT 1), 'Unnamed company') AS name
    FROM settings s ORDER BY s.created_at`);
  const keepNames = keep.map((name) => name.toLowerCase());
  const kept = tenants.filter((tenant) => keepNames.includes(tenant.name.toLowerCase()));
  const doomed = tenants.filter((tenant) => !keepNames.includes(tenant.name.toLowerCase()));
  for (const name of keep) {
    const matches = kept.filter((tenant) => tenant.name.toLowerCase() === name.toLowerCase()).length;
    if (matches !== 1) throw new Error(`Expected exactly one tenant named "${name}" but found ${matches}. Nothing was changed.`);
  }
  log("\nKEEP");
  for (const tenant of kept) log(`  ${tenant.name}  (${tenant.id})`);
  log("\nDELETE");
  for (const tenant of doomed) log(`  ${tenant.name}  (${tenant.id})`);
  if (!doomed.length) {
    log("\nNothing to delete.");
    await q("ROLLBACK");
    return;
  }

  // 2. Every row linked to those tenants, found by following foreign keys until nothing new turns up.
  const { rows: fks } = await q(`
    SELECT con.conrelid::regclass::text AS child, ca.attname AS child_col,
           con.confrelid::regclass::text AS parent, pa.attname AS parent_col
    FROM pg_constraint con
    JOIN pg_attribute ca ON ca.attrelid = con.conrelid AND ca.attnum = con.conkey[1]
    JOIN pg_attribute pa ON pa.attrelid = con.confrelid AND pa.attnum = con.confkey[1]
    WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
      AND con.connamespace = 'public'::regnamespace`);
  const marked = new Map(); // table -> Set of ctid
  const add = (table, ids) => {
    const set = marked.get(table) ?? new Set();
    let grew = false;
    for (const id of ids) if (!set.has(id)) { set.add(id); grew = true; }
    marked.set(table, set);
    return grew;
  };
  add("settings", (await q(`SELECT ctid::text AS c FROM settings WHERE id = ANY($1::uuid[])`, [doomed.map((t) => t.id)])).rows.map((r) => r.c));
  for (let grew = true; grew;) {
    grew = false;
    for (const fk of fks) {
      const parentSet = marked.get(fk.parent);
      if (!parentSet?.size) continue;
      const { rows } = await q(
        `SELECT c.ctid::text AS c FROM ${fk.child} c WHERE c.${fk.child_col} IN (SELECT ${fk.parent_col} FROM ${fk.parent} WHERE ctid = ANY($1::tid[]))`,
        [[...parentSet]],
      );
      if (add(fk.child, rows.map((r) => r.c))) grew = true;
    }
  }

  // Files in object storage that belong to these tenants: keys recorded in the database, and anything under an outlet's folder.
  const keys = new Set();
  const marks = (table) => (marked.get(table)?.size ? [[...marked.get(table)]] : null);
  for (const [table, column] of [["files", "object_key"], ["billing", "pdf_object_key"], ["products", "image_key"], ["users", "profile->>'photoKey'"]]) {
    const ctids = marks(table);
    if (!ctids) continue;
    for (const row of (await q(`SELECT ${column} AS k FROM ${table} WHERE ctid = ANY($1::tid[])`, ctids)).rows) if (row.k) keys.add(row.k);
  }
  const outletCtids = marks("outlets");
  const outletIds = outletCtids ? (await q(`SELECT id FROM outlets WHERE ctid = ANY($1::tid[])`, outletCtids)).rows.map((row) => row.id) : [];
  if (storage) for (const id of outletIds) for (const key of await storage.list(`${id}/`)) keys.add(key);
  if (keys.size && !storage && apply) {
    throw new Error(`${keys.size} files in object storage belong to these tenants, but storage is not configured. Set AWS_ENDPOINT_URL_S3, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and S3_BUCKET), or pass --skip-files to leave them. Nothing was changed.`);
  }

  // Never take a super admin with a tenant.
  const supers = marked.get("users")?.size
    ? (await q(`SELECT name FROM users WHERE role::text = 'super_admin' AND ctid = ANY($1::tid[])`, [[...marked.get("users")]])).rows
    : [];
  if (supers.length) throw new Error(`A super admin (${supers.map((s) => s.name).join(", ")}) belongs to a tenant that would be deleted. Nothing was changed.`);

  log("\nROWS LINKED TO THE TENANTS BEING DELETED");
  for (const [table, set] of [...marked].filter(([, set]) => set.size).sort((a, b) => b[1].size - a[1].size)) log(`  ${String(set.size).padStart(7)}  ${table}`);

  // 3. Delete, children before parents: keep retrying the tables whose rows are still referenced.
  let pending = [...marked].filter(([, set]) => set.size);
  while (pending.length) {
    const next = [];
    for (const [table, set] of pending) {
      await q("SAVEPOINT step");
      try {
        await q(`DELETE FROM ${table} WHERE ctid = ANY($1::tid[])`, [[...set]]);
        await q("RELEASE SAVEPOINT step");
      } catch (error) {
        if (error.code !== "23503") throw error;
        await q("ROLLBACK TO SAVEPOINT step");
        next.push([table, set]);
      }
    }
    if (next.length === pending.length) throw new Error(`Could not delete rows in: ${next.map(([table]) => table).join(", ")}. Nothing was changed.`);
    pending = next;
  }

  log(`\nFILES IN OBJECT STORAGE LINKED TO THESE TENANTS: ${keys.size}${keys.size && !storage ? " (storage not configured, they would be left)" : ""}`);

  if (apply) {
    await q("COMMIT");
    log("\nDatabase rows deleted. The changes are saved.");
    if (storage && keys.size) {
      const removed = await storage.remove([...keys]);
      log(`Removed ${removed} files from object storage.`);
    }
  } else {
    await q("ROLLBACK");
    log("\nDRY RUN: the deletion worked inside a transaction, which was then rolled back. Nothing was changed.\nRun again with --apply to delete for real.");
  }
} catch (error) {
  await q("ROLLBACK").catch(() => undefined);
  throw error;
}
}

/** The same bucket and credentials the API uses. */
function s3Storage(endpoint) {
  const bucket = process.env.S3_BUCKET || process.env.AWS_S3_BUCKET || "pettroz";
  const s3 = new S3Client({
    region: process.env.AWS_REGION || "us-east-2",
    endpoint,
    credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY },
    forcePathStyle: true,
  });
  return {
    async list(prefix) {
      const found = [];
      let token;
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
        for (const item of page.Contents ?? []) found.push(item.Key);
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
      return found;
    },
    async remove(keys) {
      let removed = 0;
      for (let at = 0; at < keys.length; at += 1000) {
        const batch = keys.slice(at, at + 1000);
        const out = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
        removed += batch.length - (out.Errors?.length ?? 0);
      }
      return removed;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes("--apply");
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL to the database you want to clean.");
    process.exit(1);
  }
  const endpoint = process.env.AWS_ENDPOINT_URL_S3;
  const skipFiles = process.argv.includes("--skip-files");
  const storage = !skipFiles && endpoint && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY ? s3Storage(endpoint) : null;
  const client = new pg.Client({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await purgeTenants(client, { apply, storage });
  } catch (error) {
    console.error(`\n${error.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

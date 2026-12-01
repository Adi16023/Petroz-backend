/** One-shot desk payload so the browser makes a single GET per page load. */

const ALL_KEYS = [
  "outlets",
  "dealer",
  "parties",
  "products",
  "tanks",
  "nozzles",
  "shifts",
  "readings",
  "documents",
  "attendance",
  "activity",
  "notifications",
  "payments",
  "banks",
  "vendors",
  "tempCredit",
  "queries",
  "capital",
];

function pathFor(key, outletId) {
  const oid = encodeURIComponent(outletId);
  switch (key) {
    case "outlets":
      return "/api/outlets";
    case "dealer":
      return `/api/dealer?outletId=${oid}`;
    case "parties":
      return `/api/parties?outletId=${oid}`;
    case "products":
      return `/api/products?outletId=${oid}`;
    case "tanks":
      return `/api/equipment?outletId=${oid}&kind=tank`;
    case "nozzles":
      return `/api/equipment?outletId=${oid}&kind=nozzle`;
    case "shifts":
      return `/api/shifts?outletId=${oid}`;
    case "readings":
      return `/api/readings?outletId=${oid}`;
    case "documents":
      return `/api/documents?outletId=${oid}`;
    case "attendance":
      return `/api/attendance?outletId=${oid}`;
    case "activity":
      return `/api/activity?outletId=${oid}`;
    case "notifications":
      return `/api/notifications?outletId=${oid}`;
    case "payments":
      return `/api/payment-methods?outletId=${oid}`;
    case "banks":
      return `/api/bank-accounts?outletId=${oid}`;
    case "vendors":
      return `/api/vendors?outletId=${oid}`;
    case "tempCredit":
      return `/api/temp-credit-customers?outletId=${oid}`;
    case "queries":
      return `/api/queries?outletId=${oid}`;
    case "capital":
      return `/api/capital?outletId=${oid}`;
    default:
      return null;
  }
}

/**
 * Register GET /api/desk?outletId=&keys=a,b,c
 * Fan-in happens on the server so the desk SPA only needs one GET.
 */
export function registerDeskBundle(app, { wrap, bad, assertOutlet, pool, port }) {
  app.get(
    "/api/desk",
    wrap(async (req, res) => {
      const outlet = await assertOutlet(pool, req.user, req.query.outletId);
      const raw = String(req.query.keys || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const keys = [...new Set(raw.length ? raw.filter((key) => ALL_KEYS.includes(key)) : ALL_KEYS)];
      const auth = req.headers.authorization || "";
      const base = `http://127.0.0.1:${port()}`;

      async function pull(key) {
        const path = pathFor(key, outlet.id);
        if (!path) return null;
        const response = await fetch(`${base}${path}`, {
          headers: auth ? { authorization: auth } : {},
        });
        if (response.status === 404) return key === "capital" ? null : [];
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw bad(text || `Could not load ${key}.`, response.status);
        }
        return response.json();
      }

      const pairs = await Promise.all(keys.map(async (key) => [key, await pull(key)]));
      res.json({
        outletId: outlet.id,
        keys,
        ...Object.fromEntries(pairs),
      });
    }),
  );
}

export { ALL_KEYS as DESK_BUNDLE_KEYS };

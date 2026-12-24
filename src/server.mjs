import "dotenv/config";
import bcrypt from "bcryptjs";
import express from "express";
import cors from "cors";
import { migrate } from "../db/migrate.mjs";
import { createPool } from "../db/pool.mjs";
import { assertOutlet, isMobileClient, login, outletIdsFor, requireAuth, signToken } from "./auth.mjs";
import { ensureDemo } from "./demo.mjs";
import { ensureAttendanceUser, ensureSeed, ensureSuperAdmin } from "./seed.mjs";
import { promoteDueShifts } from "./shift-entry.mjs";
import { registerBillPdf, registerPublicBillPdf } from "./bill-pdf.mjs";
import { registerFiles, signedUrl } from "./files.mjs";
import { registerWrites } from "./writes.mjs";
import { registerPublicBills } from "./public-bills.mjs";
import { registerContacts } from "./contacts.mjs";
import { registerOffers } from "./offers.mjs";
import { registerBlog, registerPublicBlog } from "./blog.mjs";
import { registerPublicVideoTutorials, registerVideoTutorials } from "./video-tutorials.mjs";
import { registerPublicSeo, registerSeo } from "./seo.mjs";
import { expireSubscriptions, PLAN_EXPIRED_MESSAGE, planExpired, registerBilling, startTrial } from "./billing.mjs";
import { registerReports } from "./reports.mjs";
import { pageAccess, pageGuard, registerFlags } from "./flags.mjs";
import { registerTeam } from "./team.mjs";
import { registerAdminPlatform, startHealthRecorder } from "./admin-platform.mjs";
import { registerPublicWhatsapp, registerWhatsapp } from "./whatsapp.mjs";
import { registerStockAudits } from "./stock-audits.mjs";
import { withDocumentCashiers } from "./shift-cashiers.mjs";
import { shiftReadingQty } from "./shift-readings.mjs";
import { registerDeskBundle } from "./desk-bundle.mjs";

const DOCUMENT_KINDS = [
  "sale",
  "quote",
  "order",
  "purchase_order",
  "purchase",
  "payment",
  "receipt",
  "transfer",
  "settlement",
  "expense",
  "expense_schedule",
  "salary",
  "adjustment",
  "dsr",
];

const PARTY_ROLES = [
  "owner",
  "manager",
  "staff",
  "credit_customer",
  "auditor",
  "accounts_auditor",
  "supplier",
  "bank",
  "provider",
  "hr",
  "employee",
];

function num(value) {
  if (value == null) return null;
  return Number(value);
}

function inr(value) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(Number(value) || 0);
}

function partyDto(row, extra = {}) {
  return {
    id: row.id,
    dealerId: row.settings_id,
    role: row.role,
    staffType: row.staff_type,
    name: row.name,
    phone: row.phone,
    altPhone: row.alt_phone,
    email: row.email,
    designation: row.designation,
    employeeCode: row.employee_code,
    permissionGrants: row.permission_grants ?? [],
    permissionRevokes: row.permission_revokes ?? [],
    managerCanAssign: row.manager_can_assign,
    address: row.address,
    gstin: row.gstin,
    customerType: row.customer_type,
    vehicle: row.vehicle,
    creditLimit: num(row.credit_limit),
    creditPeriodDays: row.credit_period_days,
    creditStatus: row.credit_status,
    dnd: row.dnd,
    bankName: row.bank_name,
    accountNo: row.account_no,
    active: row.active,
    profile: row.profile && typeof row.profile === "object" ? row.profile : {},
    outletIds: row.outlet_ids ?? [],
    businessType: row.business_type ?? null,
    businessName: row.business_name ?? null,
    officeAddress: row.office_address ?? null,
    ...extra,
  };
}

function businessFieldsFromBody(body) {
  const businessType = String(body?.businessType ?? "").trim();
  const businessName = String(body?.businessName ?? "").trim();
  const officeAddress = String(body?.officeAddress ?? "").trim();
  return { businessType, businessName, officeAddress };
}

function requireBusinessProfile({ businessType, businessName, officeAddress }) {
  if (!businessType) throw bad("Business type is required.");
  if (!businessName) throw bad("Business name is required.");
  if (!officeAddress) throw bad("Office address is required.");
}

async function loadBusinessSettings(pool, settingsId) {
  if (!settingsId) return { business_type: null, business_name: null, office_address: null };
  const { rows } = await pool.query(
    `SELECT business_type, business_name, office_address FROM settings WHERE id = $1`,
    [settingsId],
  );
  return rows[0] ?? { business_type: null, business_name: null, office_address: null };
}

function creditHealth(outstanding, limit) {
  const used = limit > 0 ? outstanding / limit : 0;
  if (used >= 0.85 || outstanding > 80000) return "critical";
  if (used >= 0.45 || outstanding > 20000) return "watch";
  return "healthy";
}

function lineDto(row) {
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    equipmentId: row.equipment_id,
    description: row.description,
    qty: num(row.qty),
    rate: num(row.rate),
    amount: num(row.amount),
    testQty: num(row.test_qty),
    qtyReceived: num(row.qty_received),
    stockCost: num(row.stock_cost),
  };
}

function documentDto(row) {
  return {
    id: row.id,
    outletId: row.outlet_id,
    partyId: row.user_id ?? row.party_id,
    partyName: row.party_name ?? null,
    counterpartyId: row.counterparty_id,
    shiftId: row.shift_id,
    parentId: row.parent_id,
    kind: row.kind,
    status: row.status,
    docNo: row.doc_no,
    docDate: row.doc_date,
    dueDate: row.due_date,
    amount: num(row.amount),
    tax: num(row.tax),
    charges: num(row.charges),
    net: num(row.net),
    mode: row.mode,
    category: row.category,
    reference: row.reference,
    vehicle: row.vehicle,
    note: row.note,
    frequency: row.frequency,
    nextDue: row.next_due,
    reimbursable: row.reimbursable,
    deductFromShiftCash: row.deduct_from_shift_cash,
    attachment: row.attachment,
    flag: row.flag ?? null,
    createdBy: row.created_by,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    lines: Array.isArray(row.lines) ? row.lines.map(lineDto) : [],
  };
}

function shiftDto(row) {
  const dutyRows = Array.isArray(row.duties) ? row.duties : [];
  return {
    id: row.id,
    outletId: row.outlet_id,
    label: row.label,
    type: row.type ?? null,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
    expectedCash: num(row.expected_cash),
    declaredCash: num(row.declared_cash),
    closedBy: row.closed_by,
    approvedBy: row.approved_by,
    unlockReason: row.unlock_reason,
    investigation: row.investigation,
    investigationNote: row.investigation_note,
    entry: row.entry && typeof row.entry === "object" ? row.entry : {},
    // Include duties on the list payload so the desk does not N+1 /api/shifts/:id.
    duties: dutyRows.map((duty) => ({
      id: duty.id,
      partyId: duty.userId ?? duty.partyId ?? null,
      nozzleId: duty.nozzleId ?? null,
      windowStart: duty.windowStart,
      windowEnd: duty.windowEnd,
      checkedOutAt: duty.checkedOutAt ?? null,
    })),
  };
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
}

function bad(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

const app = express();
app.use(cors());
// rawBody is kept so the WhatsApp webhook signature can be checked against the exact bytes Meta sent.
app.use(express.json({ limit: "12mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

const pool = createPool();
const auth = requireAuth(pool);

app.post("/api/login", wrap(async (req, res) => {
  const user = await login(pool, req.body?.phone, req.body?.password);
  if (user.settings_id && await planExpired(pool, user.settings_id)) throw bad(PLAN_EXPIRED_MESSAGE, 403);
  const outletIds = await outletIdsFor(pool, user);
  const business = await loadBusinessSettings(pool, user.settings_id);
  res.json({
    token: signToken(user, { mobile: isMobileClient(req) }),
    user: { ...partyDto({ ...user, ...business, outlet_ids: outletIds }), ...(await pageAccess(pool, user)) },
  });
}));

registerPublicBills(app, { pool, wrap, bad });
registerPublicBillPdf(app, { pool, wrap, bad });
registerPublicBlog(app, { pool, wrap, bad });
registerPublicVideoTutorials(app, { pool, wrap, bad });
registerPublicSeo(app, { pool, wrap });
registerPublicWhatsapp(app, { pool, wrap });
app.use("/api", auth);
app.use("/api", pageGuard(pool, { planExpired, expiredMessage: PLAN_EXPIRED_MESSAGE }));

app.get("/api/me", wrap(async (req, res) => {
  const outletIds = await outletIdsFor(pool, req.user);
  const business = await loadBusinessSettings(pool, req.user.settings_id);
  const photoKey = req.user.profile?.photoKey;
  res.json({ ...partyDto({ ...req.user, ...business, outlet_ids: outletIds }), ...(await pageAccess(pool, req.user)), photoUrl: photoKey ? await signedUrl(photoKey) : null });
}));

function keptText(current, fallback) {
  const value = typeof current === "string" ? current.trim() : "";
  return value || (fallback == null ? "" : String(fallback));
}

function deskWithOutlet(desk, outlet, owner) {
  const source = desk && typeof desk === "object" && !Array.isArray(desk) ? { ...desk } : {};
  const basic = source.basic && typeof source.basic === "object" ? { ...source.basic } : {};
  basic.outletName = keptText(basic.outletName, outlet?.name);
  basic.code = keptText(basic.code, outlet?.code);
  basic.phone = keptText(basic.phone, outlet?.phone);
  basic.address = keptText(basic.address, outlet?.address);
  basic.dealerName = keptText(basic.dealerName, owner?.name);
  basic.email = keptText(basic.email, owner?.email);
  source.basic = basic;
  const invoice = source.invoice && typeof source.invoice === "object" ? { ...source.invoice } : {};
  invoice.stationName = keptText(invoice.stationName, outlet?.name);
  invoice.address = keptText(invoice.address, outlet?.address);
  invoice.phone = keptText(invoice.phone, outlet?.phone);
  invoice.gstin = keptText(invoice.gstin, outlet?.gstin);
  source.invoice = invoice;
  const preferences = source.preferences && typeof source.preferences === "object" ? { ...source.preferences } : {};
  preferences.stationName = keptText(preferences.stationName, outlet?.name);
  preferences.phone = keptText(preferences.phone, outlet?.phone);
  preferences.email = keptText(preferences.email, owner?.email);
  source.preferences = preferences;
  return source;
}

app.get("/api/dealer", wrap(async (req, res) => {
  let settingsId = req.user.settings_id;
  let outlet = null;
  if (req.query.outletId) {
    outlet = await assertOutlet(pool, req.user, req.query.outletId);
    settingsId = outlet.settings_id;
  }
  if (!settingsId) {
    res.json({
      id: null,
      autoApproveBelow: 500,
      varianceAlert: 200,
      auditorCanFileFindings: false,
      schedules: [],
      desk: {},
    });
    return;
  }
  if (!outlet) {
    const found = await pool.query(
      `SELECT id, name, code, address, phone, gstin FROM outlets WHERE settings_id = $1 ORDER BY name LIMIT 1`,
      [settingsId],
    );
    outlet = found.rows[0] ?? null;
  }
  const owner = await pool.query(
    `SELECT name, email FROM users WHERE settings_id = $1 AND role = 'owner' ORDER BY created_at LIMIT 1`,
    [settingsId],
  );
  const { rows } = await pool.query(`SELECT * FROM settings WHERE id = $1`, [settingsId]);
  const dealer = rows[0];
  if (!dealer) throw bad("Dealer not found.", 404);
  let storedDesk = dealer.desk;
  if (outlet?.id) {
    const own = await pool.query(`SELECT desk FROM outlets WHERE id = $1`, [outlet.id]);
    const outletDesk = own.rows[0]?.desk;
    const filled = outletDesk && typeof outletDesk === "object" && !Array.isArray(outletDesk) && Object.keys(outletDesk).length > 0;
    if (filled) storedDesk = outletDesk;
  }
  const withImages = req.query.images === "1";
  res.json({
    id: dealer.id,
    autoApproveBelow: num(dealer.auto_approve_below),
    varianceAlert: num(dealer.variance_alert),
    auditorCanFileFindings: dealer.auditor_can_file_findings,
    schedules: dealer.schedules ?? [],
    prefs: dealer.prefs && typeof dealer.prefs === "object" ? dealer.prefs : {},
    desk: deskWithOutlet(storedDesk, outlet, owner.rows[0]),
    companyImage: withImages ? dealer.company_image || null : null,
    bannerImage: withImages ? dealer.banner_image || null : null,
    businessType: dealer.business_type || null,
    businessName: dealer.business_name || null,
    officeAddress: dealer.office_address || null,
    tenantKind: dealer.tenant_kind || null,
  });
}));

app.get("/api/pay-modes", wrap(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT e.enumlabel AS id
     FROM pg_enum e
     JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'pay_mode'
     ORDER BY e.enumsortorder`,
  );
  res.json(rows.map((row) => ({ id: row.id, name: row.id })));
}));

function methodCode(name, taken) {
  const raw = String(name ?? "").trim().toLowerCase();
  if (raw === "fleet card") return taken.has("fleet") ? "" : "fleet";
  let base = raw.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 24);
  if (!base) base = "method";
  if (!/^[a-z]/.test(base)) base = `m_${base}`.slice(0, 24);
  let code = base;
  let n = 2;
  while (taken.has(code)) code = `${base.slice(0, 20)}_${n++}`;
  return code;
}

function paymentDto(row) {
  return { id: row.id, code: row.code, name: row.name, active: row.active, sort: row.sort };
}

function vendorDto(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    serviceType: row.service_type,
    address: row.address,
  };
}

function bankDto(row) {
  return {
    id: row.id,
    bankName: row.bank_name,
    accountNumber: row.account_number,
    accountType: row.account_type,
    ifsc: row.ifsc,
    holderName: row.holder_name,
  };
}

async function ensurePaymentMethods(outletId) {
  await pool.query(
    `INSERT INTO payment_methods (outlet_id, code, name, active, sort)
     SELECT $1, v.code, v.name, true, v.sort
     FROM (VALUES
       ('cash', 'Cash', 1),
       ('credit', 'Credit', 2),
       ('upi', 'UPI', 3),
       ('card', 'Card', 4),
       ('fleet', 'Fleet Card', 5),
       ('temp_credit', 'Temporary Credit', 6),
       ('pos', 'POS', 7)
     ) AS v(code, name, sort)
     ON CONFLICT (outlet_id, code) DO NOTHING`,
    [outletId],
  );
  const { rows } = await pool.query(
    `SELECT id, code, name, active, sort FROM payment_methods WHERE outlet_id = $1 ORDER BY sort, name`,
    [outletId],
  );
  return rows;
}

app.get("/api/payment-methods", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const rows = await ensurePaymentMethods(outlet.id);
  res.json(rows.map(paymentDto));
}));

app.put("/api/payment-methods", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can change payment methods.", 403);
  }
  const incoming = Array.isArray(req.body?.methods) ? req.body.methods : null;
  if (!incoming) throw bad("Send the payment methods.");
  const existing = await ensurePaymentMethods(outlet.id);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const taken = new Set(existing.map((row) => row.code));
  for (const item of incoming) {
    const name = String(item?.name ?? "").trim();
    if (!name) throw bad("Each payment method needs a name.");
    const active = item?.active !== false;
    const current = byId.get(item?.id);
    if (current) {
      await pool.query(`UPDATE payment_methods SET name = $2, active = $3 WHERE id = $1 AND outlet_id = $4`, [current.id, name, active, outlet.id]);
      continue;
    }
    const code = methodCode(name, taken);
    if (!code || taken.has(code)) throw bad("That payment method is already on this outlet.");
    taken.add(code);
    const sort = existing.length + taken.size;
    await pool.query(
      `INSERT INTO payment_methods (outlet_id, code, name, active, sort) VALUES ($1, $2, $3, $4, $5)`,
      [outlet.id, code, name, active, sort],
    );
  }
  const rows = await ensurePaymentMethods(outlet.id);
  res.json(rows.map(paymentDto));
}));

function capitalDto(row) {
  return {
    id: row.id,
    outletId: row.outlet_id,
    kind: row.kind,
    party: row.party,
    docDate: String(row.doc_date).slice(0, 10),
    amount: Number(row.amount),
    mode: row.mode,
    note: row.note ?? "",
    status: row.status ?? "posted",
    createdBy: row.created_by_name ?? "",
    createdAt: row.created_at,
  };
}

const CAPITAL_KINDS = new Set(["investment", "withdrawal", "loan", "loan_repayment"]);

app.get("/api/capital", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT c.id, c.outlet_id, c.kind, c.party,
            to_char(c.doc_date, 'YYYY-MM-DD') AS doc_date,
            c.amount, c.mode, c.note, COALESCE(u.name, '') AS created_by_name, c.created_at
     FROM capital c
     LEFT JOIN users u ON u.id = c.created_by
     WHERE c.outlet_id = $1
     ORDER BY c.doc_date DESC, c.created_at DESC`,
    [outlet.id],
  );
  res.json(rows.map(capitalDto));
}));

app.get("/api/transactions", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT t.id, t.outlet_id, t.kind, t.party,
            to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date,
            t.amount, t.mode, t.note, t.status, COALESCE(u.name, '') AS created_by_name, t.created_at
     FROM transactions t
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.outlet_id = $1
     ORDER BY t.doc_date DESC, t.created_at DESC`,
    [outlet.id],
  );
  res.json(rows.map(capitalDto));
}));

app.post("/api/capital", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  if (!["owner", "manager", "super_admin", "accounts_auditor"].includes(req.user.role)) {
    throw bad("Capital entries stay with the bunk desk.", 403);
  }
  const kind = String(req.body?.kind ?? "").trim();
  if (!CAPITAL_KINDS.has(kind)) throw bad("Choose investment, withdrawal, loan, or loan repayment.");
  const party = String(req.body?.partyName ?? req.body?.party ?? "").trim();
  if (!party) throw bad("Enter a name.");
  const amount = Number(String(req.body?.amount ?? "").replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) throw bad("Enter an amount.");
  const docDate = String(req.body?.docDate ?? req.body?.at ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate)) throw bad("Choose a date.");
  const mode = String(req.body?.mode ?? "cash").toLowerCase() === "bank" ? "bank" : "cash";
  const note = String(req.body?.note ?? "").trim();
  const rounded = Math.round(amount * 100) / 100;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const capital = await client.query(
      `INSERT INTO capital (outlet_id, kind, party, doc_date, amount, mode, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, outlet_id, kind, party, to_char(doc_date, 'YYYY-MM-DD') AS doc_date, amount, mode, note, created_at`,
      [outlet.id, kind, party, docDate, rounded, mode, note || null, req.user.id],
    );
    const posted = await client.query(
      `INSERT INTO transactions (outlet_id, capital_id, kind, party, doc_date, amount, mode, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [outlet.id, capital.rows[0].id, kind, party, docDate, rounded, mode, note || null, req.user.id],
    );
    await client.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
       VALUES ($1, $2, $3, $4, 'capital', $5)`,
      [outlet.id, req.user.id, `Recorded ${kind}`, `${party} · ₹${rounded}`, capital.rows[0].id],
    );
    await client.query("COMMIT");
    res.status(201).json({ ...capitalDto({ ...capital.rows[0], created_by_name: req.user.name ?? "" }), transactionId: posted.rows[0].id });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}));

app.get("/api/vendors", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT id, name, phone, service_type, address
     FROM vendors WHERE outlet_id = $1 ORDER BY created_at, name`,
    [outlet.id],
  );
  res.json(rows.map(vendorDto));
}));

app.post("/api/vendors", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can add a vendor.", 403);
  }
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const serviceType = String(req.body?.serviceType ?? "").trim();
  const address = String(req.body?.address ?? "").trim();
  if (!name) throw bad("Enter the vendor name.");
  const { rows } = await pool.query(
    `INSERT INTO vendors (outlet_id, name, phone, service_type, address)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, name, phone, service_type, address`,
    [outlet.id, name, phone, serviceType, address],
  );
  res.status(201).json(vendorDto(rows[0]));
}));

app.patch("/api/vendors/:id", wrap(async (req, res) => {
  const { rows: found } = await pool.query(`SELECT outlet_id FROM vendors WHERE id = $1`, [req.params.id]);
  if (!found[0]) throw bad("Vendor not found.", 404);
  const outlet = await assertOutlet(pool, req.user, found[0].outlet_id);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can edit a vendor.", 403);
  }
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const serviceType = String(req.body?.serviceType ?? "").trim();
  const address = String(req.body?.address ?? "").trim();
  if (!name) throw bad("Enter the vendor name.");
  const { rows } = await pool.query(
    `UPDATE vendors
     SET name = $2, phone = $3, service_type = $4, address = $5
     WHERE id = $1 AND outlet_id = $6
     RETURNING id, name, phone, service_type, address`,
    [req.params.id, name, phone, serviceType, address, outlet.id],
  );
  res.json(vendorDto(rows[0]));
}));

function tempCreditDto(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone ?? "",
    vehicle: row.vehicle ?? "",
    outstanding: num(row.outstanding) ?? 0,
  };
}

app.get("/api/temp-credit-customers", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.phone, c.vehicle,
            COALESCE((
              SELECT SUM(s.net) FROM sales s
              WHERE s.reference = c.id::text
                AND s.category = 'shift_temp_credit'
                AND s.status <> 'cancelled'
            ), 0) AS outstanding
     FROM temp_credit_customers c
     WHERE c.outlet_id = $1
     ORDER BY c.name`,
    [outlet.id],
  );
  res.json(rows.map(tempCreditDto));
}));

app.post("/api/temp-credit-customers", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const vehicle = String(req.body?.vehicle ?? "").trim();
  if (!name) throw bad("Enter the customer name.");
  const { rows } = await pool.query(
    `INSERT INTO temp_credit_customers (outlet_id, name, phone, vehicle)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, phone, vehicle, 0::numeric AS outstanding`,
    [outlet.id, name, phone, vehicle],
  );
  res.status(201).json(tempCreditDto(rows[0]));
}));

app.patch("/api/temp-credit-customers/:id", wrap(async (req, res) => {
  const { rows: found } = await pool.query(`SELECT outlet_id FROM temp_credit_customers WHERE id = $1`, [req.params.id]);
  if (!found[0]) throw bad("Customer not found.", 404);
  const outlet = await assertOutlet(pool, req.user, found[0].outlet_id);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can edit a temporary credit customer.", 403);
  }
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const vehicle = String(req.body?.vehicle ?? "").trim();
  if (!name) throw bad("Enter the customer name.");
  const { rows } = await pool.query(
    `UPDATE temp_credit_customers
     SET name = $2, phone = $3, vehicle = $4
     WHERE id = $1 AND outlet_id = $5
     RETURNING id, name, phone, vehicle,
       COALESCE((
         SELECT SUM(s.net) FROM sales s
         WHERE s.reference = $1
           AND s.category = 'shift_temp_credit'
           AND s.status <> 'cancelled'
       ), 0) AS outstanding`,
    [req.params.id, name, phone, vehicle, outlet.id],
  );
  res.json(tempCreditDto(rows[0]));
}));

app.delete("/api/temp-credit-customers/:id", wrap(async (req, res) => {
  const { rows: found } = await pool.query(`SELECT outlet_id FROM temp_credit_customers WHERE id = $1`, [req.params.id]);
  if (!found[0]) throw bad("Customer not found.", 404);
  const outlet = await assertOutlet(pool, req.user, found[0].outlet_id);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can delete a temporary credit customer.", 403);
  }
  const { rows: due } = await pool.query(
    `SELECT COALESCE(SUM(net), 0) AS outstanding
     FROM sales
     WHERE reference = $1 AND category = 'shift_temp_credit' AND status <> 'cancelled'`,
    [req.params.id],
  );
  if (Number(due[0]?.outstanding) > 0) throw bad("This customer still has an outstanding balance.");
  await pool.query(`DELETE FROM temp_credit_customers WHERE id = $1 AND outlet_id = $2`, [req.params.id, outlet.id]);
  res.json({ ok: true });
}));

app.get("/api/bank-accounts", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT id, bank_name, account_number, account_type, ifsc, holder_name
     FROM bank_accounts WHERE outlet_id = $1 ORDER BY created_at, bank_name`,
    [outlet.id],
  );
  res.json(rows.map(bankDto));
}));

app.post("/api/bank-accounts", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can add a bank account.", 403);
  }
  const bankName = String(req.body?.bankName ?? "").trim();
  const accountNumber = String(req.body?.accountNumber ?? "").trim();
  const accountType = String(req.body?.accountType ?? "").trim();
  const ifsc = String(req.body?.ifsc ?? "").trim().toUpperCase();
  const holderName = String(req.body?.holderName ?? "").trim();
  if (!bankName) throw bad("Enter the bank name.");
  if (!accountNumber) throw bad("Enter the account number.");
  if (!holderName) throw bad("Enter the account holder name.");
  const { rows } = await pool.query(
    `INSERT INTO bank_accounts (outlet_id, bank_name, account_number, account_type, ifsc, holder_name)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, bank_name, account_number, account_type, ifsc, holder_name`,
    [outlet.id, bankName, accountNumber, accountType, ifsc, holderName],
  );
  res.status(201).json(bankDto(rows[0]));
}));

app.patch("/api/bank-accounts/:id", wrap(async (req, res) => {
  const { rows: found } = await pool.query(`SELECT outlet_id FROM bank_accounts WHERE id = $1`, [req.params.id]);
  if (!found[0]) throw bad("Bank account not found.", 404);
  const outlet = await assertOutlet(pool, req.user, found[0].outlet_id);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can edit a bank account.", 403);
  }
  const bankName = String(req.body?.bankName ?? "").trim();
  const accountNumber = String(req.body?.accountNumber ?? "").trim();
  const accountType = String(req.body?.accountType ?? "").trim();
  const ifsc = String(req.body?.ifsc ?? "").trim().toUpperCase();
  const holderName = String(req.body?.holderName ?? "").trim();
  if (!bankName) throw bad("Enter the bank name.");
  if (!accountNumber) throw bad("Enter the account number.");
  if (!holderName) throw bad("Enter the account holder name.");
  const { rows } = await pool.query(
    `UPDATE bank_accounts
     SET bank_name = $2, account_number = $3, account_type = $4, ifsc = $5, holder_name = $6
     WHERE id = $1 AND outlet_id = $7
     RETURNING id, bank_name, account_number, account_type, ifsc, holder_name`,
    [req.params.id, bankName, accountNumber, accountType, ifsc, holderName, outlet.id],
  );
  res.json(bankDto(rows[0]));
}));

app.delete("/api/bank-accounts/:id", wrap(async (req, res) => {
  const { rows: found } = await pool.query(`SELECT outlet_id FROM bank_accounts WHERE id = $1`, [req.params.id]);
  if (!found[0]) throw bad("Bank account not found.", 404);
  const outlet = await assertOutlet(pool, req.user, found[0].outlet_id);
  if (req.user.role !== "owner" && req.user.role !== "manager" && req.user.role !== "super_admin") {
    throw bad("Only the dealer can remove a bank account.", 403);
  }
  await pool.query(`DELETE FROM bank_accounts WHERE id = $1 AND outlet_id = $2`, [req.params.id, outlet.id]);
  res.json({ ok: true });
}));

app.get("/api/outlets", wrap(async (req, res) => {
  const ids = await outletIdsFor(pool, req.user);
  const { rows } = await pool.query(
    `SELECT id, name, code, brand, address, phone, gstin, city, state, pincode,
            business_type AS "businessType", opens_at AS "opensAt", closes_at AS "closesAt",
            open_days AS "openDays", next_bill_no AS "nextBillNo", bill, messages,
            CASE WHEN geo_lat IS NULL OR geo_lng IS NULL OR geo_radius IS NULL THEN NULL
                 ELSE json_build_object('lat', geo_lat, 'lng', geo_lng, 'radius', geo_radius, 'enforce', geo_enforce) END AS geo,
            attendance_mode AS "attendanceMode"
     FROM outlets WHERE id = ANY($1::uuid[]) ORDER BY name`,
    [ids],
  );
  res.json(rows);
}));

function requireSuper(user) {
  if (user.role !== "super_admin") {
    const error = new Error("Only a super admin can do that.");
    error.status = 403;
    throw error;
  }
}

app.get("/api/dealers", wrap(async (req, res) => {
  requireSuper(req.user);
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.phone, u.email, u.created_at,
            COALESCE(
              json_agg(json_build_object('id', o.id, 'name', o.name, 'code', o.code) ORDER BY o.name)
                FILTER (WHERE o.id IS NOT NULL),
              '[]'
            ) AS outlets
     FROM users u
     LEFT JOIN outlets o ON o.settings_id = u.settings_id
     WHERE u.role = 'owner'
     GROUP BY u.id
     ORDER BY u.name`,
  );
  res.json(rows.map((row) => ({
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    createdAt: row.created_at,
    outlets: row.outlets ?? [],
  })));
}));

app.post("/api/dealers", wrap(async (req, res) => {
  requireSuper(req.user);
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const email = String(req.body?.email ?? "").trim();
  const password = String(req.body?.password ?? "");
  const digits = phone.replace(/\D/g, "");
  if (!name) throw bad("Name is required.");
  if (!digits) throw bad("Mobile is required.");
  if (password.length < 4) throw bad("Password must be at least 4 characters.");
  const taken = await pool.query(
    `SELECT id FROM users
     WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1
       AND active = true
       AND role = ANY($2::user_role[])`,
    [digits, ["super_admin", "owner", "manager", "staff", "credit_customer", "auditor", "accounts_auditor"]],
  );
  if (taken.rows.length) throw bad("That mobile is already in use.");
  const hash = await bcrypt.hash(password, 10);
  const code = (name.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 3) || "OUT");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const settings = await client.query(
      `INSERT INTO settings (auto_approve_below, variance_alert) VALUES (500, 200) RETURNING id`,
    );
    const settingsId = settings.rows[0].id;
    await startTrial(client, settingsId, "Petrozz");
    const outlet = await client.query(
      `INSERT INTO outlets (settings_id, name, code) VALUES ($1, $2, $3) RETURNING id`,
      [settingsId, name, code],
    );
    const user = await client.query(
      `INSERT INTO users (
         settings_id, outlet_id, role, name, phone, email, password_hash, designation, active
       ) VALUES ($1, NULL, 'owner', $2, $3, $4, $5, 'Dealer', true)
       RETURNING id`,
      [settingsId, name, phone, email || null, hash],
    );
    await client.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
       VALUES ($1, $2, 'created', $3, 'users', $4)`,
      [outlet.rows[0].id, req.user.id, `Dealer ${name}`, user.rows[0].id],
    );
    await client.query("COMMIT");
    await ensurePaymentMethods(outlet.rows[0].id);
    res.status(201).json({ id: user.rows[0].id, outletId: outlet.rows[0].id });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}));

const DIRECTORY_ROLES = ["owner", "manager", "staff", "credit_customer", "auditor", "accounts_auditor", "supplier", "bank", "provider", "admin"];

app.post("/api/admin/outlets", wrap(async (req, res) => {
  requireSuper(req.user);
  const name = String(req.body?.name ?? "").trim();
  if (!name) throw bad("Outlet name is required.");
  const rawCode = String(req.body?.code ?? "").trim().toUpperCase();
  const code = (rawCode || name.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 4) || "OUT").slice(0, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const settings = await client.query(
      `INSERT INTO settings (auto_approve_below, variance_alert) VALUES (500, 200) RETURNING id`,
    );
    const created = await client.query(
      `INSERT INTO outlets (settings_id, name, code, address, phone, gstin, city)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name`,
      [
        settings.rows[0].id,
        name,
        code,
        String(req.body?.address ?? "").trim() || null,
        String(req.body?.phone ?? "").trim() || null,
        String(req.body?.gstin ?? "").trim() || null,
        String(req.body?.city ?? "").trim() || null,
      ],
    );
    await client.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
       VALUES ($1, $2, 'created', $3, 'outlets', $1)`,
      [created.rows[0].id, req.user.id, name],
    );
    await client.query("COMMIT");
    await ensurePaymentMethods(created.rows[0].id);
    res.status(201).json({ id: created.rows[0].id, name: created.rows[0].name });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") throw bad("That outlet code is already used.");
    throw error;
  } finally {
    client.release();
  }
}));

/** Super-admin hard delete — used by E2E cleanup for throwaway Journey Fuels outlets. */
app.delete("/api/admin/outlets/:id", wrap(async (req, res) => {
  requireSuper(req.user);
  const outletId = String(req.params.id || "").trim();
  if (!outletId) throw bad("Outlet id is required.");
  const found = await pool.query(`SELECT id, settings_id, name FROM outlets WHERE id = $1`, [outletId]);
  const outlet = found.rows[0];
  if (!outlet) throw bad("Outlet not found.", 404);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const settingsId = outlet.settings_id;

    await client.query(
      `DELETE FROM document_items WHERE document_id IN (SELECT id FROM documents WHERE outlet_id = $1)`,
      [outletId],
    );
    await client.query(`DELETE FROM documents WHERE outlet_id = $1`, [outletId]);
    await client.query(
      `DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE outlet_id = $1)`,
      [outletId],
    );
    await client.query(`DELETE FROM sales WHERE outlet_id = $1`, [outletId]);
    await client.query(
      `DELETE FROM purchase_items WHERE purchase_id IN (SELECT id FROM purchases WHERE outlet_id = $1)`,
      [outletId],
    );
    await client.query(`DELETE FROM purchases WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM expenses WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM banking WHERE outlet_id = $1`, [outletId]);
    await client.query(
      `DELETE FROM transactions WHERE outlet_id = $1`,
      [outletId],
    ).catch(() => undefined);
    await client.query(`DELETE FROM capital WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM billing WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM attendance WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(
      `DELETE FROM dip_readings WHERE equipment_id IN (SELECT id FROM equipment WHERE outlet_id = $1)`,
      [outletId],
    );
    await client.query(`DELETE FROM shifts WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM equipment WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM balances WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM vendors WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM contacts WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM temp_credit_customers WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM payment_methods WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM bank_accounts WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM offers WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM activity WHERE outlet_id = $1`, [outletId]);
    await client.query(`DELETE FROM queries WHERE outlet_id = $1`, [outletId]).catch(() => undefined);
    await client.query(`DELETE FROM files WHERE outlet_id = $1`, [outletId]).catch(() => undefined);

    // Deactivate / detach people tied only to this dealer settings row.
    await client.query(
      `UPDATE users SET active = false, outlet_id = NULL
       WHERE settings_id = $1 AND role <> 'super_admin'`,
      [settingsId],
    );

    await client.query(`DELETE FROM outlets WHERE id = $1`, [outletId]);

    const leftover = await client.query(`SELECT id FROM outlets WHERE settings_id = $1 LIMIT 1`, [settingsId]);
    if (!leftover.rows.length) {
      await client.query(
        `DELETE FROM products WHERE settings_id = $1`,
        [settingsId],
      ).catch(() => undefined);
      await client.query(`DELETE FROM users WHERE settings_id = $1 AND role <> 'super_admin'`, [settingsId]);
      await client.query(`DELETE FROM settings WHERE id = $1`, [settingsId]);
    }

    await client.query("COMMIT");
    res.json({ ok: true, id: outletId, name: outlet.name });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}));

app.get("/api/admin/users", wrap(async (req, res) => {
  requireSuper(req.user);
  const { rows } = await pool.query(
    `SELECT u.*,
            s.business_type,
            s.business_name,
            s.office_address,
            '{}'::uuid[] AS outlet_ids
     FROM users u
     LEFT JOIN settings s ON s.id = u.settings_id
     WHERE u.role = 'admin'
     ORDER BY u.name`,
  );
  res.json(rows.map((row) => partyDto(row)));
}));

app.post("/api/admin/users", wrap(async (req, res) => {
  requireSuper(req.user);
  const name = String(req.body?.name ?? "").trim();
  const phone = String(req.body?.phone ?? "").trim();
  const email = String(req.body?.email ?? "").trim();
  const password = String(req.body?.password ?? "");
  const role = String(req.body?.role ?? "");
  const digits = phone.replace(/\D/g, "");
  if (!name) throw bad("Name is required.");
  if (!digits) throw bad("Mobile is required.");
  if (password.length < 4) throw bad("Password must be at least 4 characters.");
  if (role === "staff" || role === "manager") throw bad("Add a dealer. Staff and managers are created by the dealer.");
  if (!DIRECTORY_ROLES.includes(role)) throw bad("Pick a role.");
  const staffType = null;
  let designation = "Staff";
  if (role === "owner") designation = "Dealer";
  else if (role === "credit_customer") designation = "Credit customer";
  else if (role === "accounts_auditor") designation = "Accounts auditor";
  else if (role === "admin") designation = "Admin";
  else designation = role.slice(0, 1).toUpperCase() + role.slice(1);
  const taken = await pool.query(
    `SELECT id FROM users
     WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1
       AND active = true
       AND role = ANY($2::user_role[])`,
    [digits, ["super_admin", ...DIRECTORY_ROLES]],
  );
  if (taken.rows.length) throw bad("That mobile is already in use.");
  const hash = await bcrypt.hash(password, 10);
  if (role === "admin") {
    const business = businessFieldsFromBody(req.body);
    requireBusinessProfile(business);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const settings = await client.query(
        `INSERT INTO settings (
           auto_approve_below, variance_alert, business_type, business_name, office_address, tenant_kind
         ) VALUES (500, 200, $1, $2, $3, 'attendance_business')
         RETURNING id`,
        [business.businessType, business.businessName, business.officeAddress],
      );
      const settingsId = settings.rows[0].id;
      await startTrial(client, settingsId, "Amigozz");
      const codeBase = business.businessName.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 8) || "BIZ";
      const code = `${codeBase}`.slice(0, 12);
      const outlet = await client.query(
        `INSERT INTO outlets (settings_id, name, code, address, business_type)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [settingsId, business.businessName, code, business.officeAddress, business.businessType],
      );
      const user = await client.query(
        `INSERT INTO users (
           settings_id, outlet_id, role, staff_type, name, phone, email, password_hash, designation, active
         ) VALUES ($1, NULL, 'admin', NULL, $2, $3, $4, $5, $6, true)
         RETURNING id`,
        [settingsId, name, phone, email || null, hash, designation],
      );
      await client.query(
        `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
         VALUES ($1, $2, 'created', $3, 'users', $4)`,
        [outlet.rows[0].id, req.user.id, `${designation} ${name}`, user.rows[0].id],
      );
      await client.query("COMMIT");
      res.status(201).json({
        id: user.rows[0].id,
        dealerId: settingsId,
        outletId: outlet.rows[0].id,
        businessType: business.businessType,
        businessName: business.businessName,
        officeAddress: business.officeAddress,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return;
  }
  const requestedOutlet = String(req.body?.outletId ?? "").trim();
  const outletBody = req.body?.outlet && typeof req.body.outlet === "object" ? req.body.outlet : {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let settingsId;
    let linkedOutletId;
    if (requestedOutlet) {
      const found = await client.query(`SELECT id, settings_id FROM outlets WHERE id = $1`, [requestedOutlet]);
      if (!found.rows[0]) throw bad("Outlet not found.");
      settingsId = found.rows[0].settings_id;
      linkedOutletId = found.rows[0].id;
    } else {
      const outletName = String(outletBody.name ?? "").trim();
      if (!outletName) throw bad("Outlet name is required.");
      const rawCode = String(outletBody.code ?? "").trim().toUpperCase();
      const code = (rawCode || outletName.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 4) || "OUT").slice(0, 12);
      const settings = await client.query(
        `INSERT INTO settings (auto_approve_below, variance_alert) VALUES (500, 200) RETURNING id`,
      );
      settingsId = settings.rows[0].id;
      const created = await client.query(
        `INSERT INTO outlets (settings_id, name, code, address, phone, gstin, city)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          settingsId,
          outletName,
          code,
          String(outletBody.address ?? "").trim() || null,
          String(outletBody.phone ?? "").trim() || null,
          String(outletBody.gstin ?? "").trim() || null,
          String(outletBody.city ?? "").trim() || null,
        ],
      );
      linkedOutletId = created.rows[0].id;
    }
    const userOutletId = role === "owner" ? null : linkedOutletId;
    const user = await client.query(
      `INSERT INTO users (
         settings_id, outlet_id, role, staff_type, name, phone, email, password_hash, designation, active
       ) VALUES ($1, $2, $3::user_role, $4::staff_type, $5, $6, $7, $8, $9, true)
       RETURNING id`,
      [settingsId, userOutletId, role, staffType, name, phone, email || null, hash, designation],
    );
    await client.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
       VALUES ($1, $2, 'created', $3, 'users', $4)`,
      [linkedOutletId, req.user.id, `${designation} ${name}`, user.rows[0].id],
    );
    await client.query("COMMIT");
    await ensurePaymentMethods(linkedOutletId);
    res.status(201).json({ id: user.rows[0].id, outletId: linkedOutletId });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") throw bad("That outlet code is already used.");
    throw error;
  } finally {
    client.release();
  }
}));

// Set once the WhatsApp routes are registered: template problems for the super admin's bell.
let whatsappNotes = async () => [];

app.get("/api/notifications", wrap(async (req, res) => {
  // Dealer desk alerts are for outlet owners/managers. The platform super admin only gets WhatsApp template alerts.
  if (req.user.role === "super_admin") {
    res.set("Cache-Control", "no-store");
    return res.json(await whatsappNotes().catch(() => []));
  }
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const dealer = await pool.query(`SELECT variance_alert FROM settings WHERE id = $1`, [outlet.settings_id]);
  const alertAt = num(dealer.rows[0]?.variance_alert) ?? 200;
  const [shifts, attendance, expenses, tanks, credit, deposits, settlements, stock, dips] = await Promise.all([
    pool.query(`SELECT * FROM shifts WHERE outlet_id = $1`, [outlet.id]),
    pool.query(
      `SELECT a.*, u.name FROM attendance a JOIN users u ON u.id = a.user_id WHERE a.outlet_id = $1`,
      [outlet.id],
    ),
    pool.query(
      `SELECT * FROM expenses WHERE outlet_id = $1 AND kind = 'expense' AND status = 'pending'`,
      [outlet.id],
    ),
    pool.query(
      `SELECT * FROM equipment WHERE outlet_id = $1 AND kind = 'tank' AND active = true`,
      [outlet.id],
    ),
    pool.query(
      `SELECT COALESCE(SUM(net), 0) AS outstanding
       FROM sales
       WHERE outlet_id = $1 AND mode = 'credit' AND status <> 'cancelled'`,
      [outlet.id],
    ),
    pool.query(
      `SELECT COALESCE(SUM(net), 0) AS deposited
       FROM banking
       WHERE outlet_id = $1 AND kind = 'deposit'`,
      [outlet.id],
    ),
    pool.query(
      `SELECT category, COALESCE(SUM(amount), 0) AS gross
       FROM banking
       WHERE outlet_id = $1 AND kind = 'settlement' AND status = 'pending'
       GROUP BY category`,
      [outlet.id],
    ),
    pool.query(
      `SELECT pr.name, b.on_hand, b.min_qty
       FROM balances b JOIN products pr ON pr.id = b.product_id
       WHERE b.outlet_id = $1`,
      [outlet.id],
    ),
    pool.query(
      `SELECT r.*, e.label
       FROM dip_readings r JOIN equipment e ON e.id = r.equipment_id
       WHERE e.outlet_id = $1 AND r.kind = 'dip'`,
      [outlet.id],
    ),
  ]);

  const notes = [];
  const open = shifts.rows.find((row) => row.status === "open");
  const onDuty = new Set();
  if (open) {
    const duties = Array.isArray(open.duties) ? open.duties : [];
    for (const duty of duties) {
      if (!duty.checkedOutAt) onDuty.add(duty.userId);
    }
  }

  for (const row of attendance.rows.filter((row) => row.spoof)) {
    notes.push({ id: `spoof-${row.id}`, tone: "bad", text: `${row.name} GPS spoof.`, href: "/attendance" });
  }
  for (const row of attendance.rows.filter((row) => !row.check_out && !onDuty.has(row.user_id))) {
    notes.push({ id: `out-${row.id}`, tone: "warn", text: `${row.name} never checked out.`, href: "/attendance" });
  }
  for (const row of expenses.rows) {
    notes.push({ id: `exp-${row.id}`, tone: "warn", text: `Expense waiting · ${inr(row.amount)}`, href: "/expenses" });
  }
  for (const row of shifts.rows.filter((row) => row.status === "closed")) {
    const variance = num(row.declared_cash) - num(row.expected_cash);
    const short = Math.abs(variance) > alertAt ? ` · cash short ${inr(Math.abs(variance))}` : "";
    notes.push({
      id: `shift-${row.id}`,
      tone: "warn",
      text: `${row.label} shift waiting for approval${short}.`,
      href: "/shifts",
    });
  }
  if (open) {
    notes.push({
      id: "dsr-open-shift",
      tone: "info",
      text: `${open.label} shift still open.`,
      href: "/dsr",
    });
  }
  if (tanks.rows.some((row) => num(row.capacity) > 0 && num(row.live_qty) / num(row.capacity) < 0.4)) {
    notes.push({ id: "dsr-low-tank", tone: "warn", text: "A tank is under 40% — check Dip.", href: "/dip" });
  }
  const outstanding = num(credit.rows[0]?.outstanding);
  if (outstanding > 0) {
    notes.push({ id: "credit-due", tone: "bad", text: `Credit still on the books · ${inr(outstanding)}.`, href: "/credit" });
  }
  const cashSales = await pool.query(
    `SELECT COALESCE(SUM(net), 0) AS cash
     FROM sales
     WHERE outlet_id = $1 AND mode = 'cash' AND doc_date = CURRENT_DATE AND status <> 'cancelled'`,
    [outlet.id],
  );
  const deposited = num(deposits.rows[0]?.deposited);
  const cash = num(cashSales.rows[0]?.cash);
  if (cash > deposited) {
    notes.push({ id: "bank-deposit-pending", tone: "warn", text: "Cash deposit is short of today's cash sales.", href: "/banking" });
  }
  for (const row of settlements.rows) {
    const label = row.category === "wallet" ? "Wallet" : "POS";
    notes.push({
      id: `settle-${row.category ?? "pos"}`,
      tone: "warn",
      text: `${label} settlement pending ${inr(row.gross)}.`,
      href: "/banking",
    });
  }
  for (const row of stock.rows) {
    const onHand = num(row.on_hand);
    const minQty = num(row.min_qty);
    if (onHand <= 0) {
      notes.push({ id: `stock-out-${row.name}`, tone: "bad", text: `Out of stock: ${row.name}`, href: "/lube" });
    } else if (onHand <= minQty) {
      notes.push({ id: `stock-low-${row.name}`, tone: "warn", text: `Low stock: ${row.name} — ${onHand} left (min ${minQty})`, href: "/lube" });
    }
  }
  for (const row of dips.rows.filter((row) => row.status === "pending")) {
    notes.push({ id: `dip-pending-${row.id}`, tone: "warn", text: `Pending dip reading — ${row.label}.`, href: "/dip" });
  }
  for (const row of dips.rows.filter((row) => row.status === "difference")) {
    const delta = num(row.qty) - num(row.book_qty);
    notes.push({
      id: `dip-diff-${row.id}`,
      tone: "warn",
      text: `Stock difference — ${row.label} ${Math.abs(delta).toFixed(1)} KL.`,
      href: "/dip",
    });
  }

  const rank = { bad: 0, warn: 1, info: 2 };
  notes.sort((a, b) => rank[a.tone] - rank[b.tone]);

  let unread = notes;
  try {
    const reads = await pool.query(
      `SELECT notification_id, text
       FROM notification_reads
       WHERE user_id = $1 AND outlet_id = $2`,
      [req.user.id, outlet.id],
    );
    const readText = new Map(reads.rows.map((row) => [row.notification_id, row.text]));
    // Hide only while the live alert still matches what the user dismissed.
    unread = notes.filter((note) => readText.get(note.id) !== note.text);
  } catch {
    // Table not migrated yet — show the live list unchanged.
  }
  res.set("Cache-Control", "no-store");
  res.json(unread);
}));

app.get("/api/notifications/history", wrap(async (req, res) => {
  if (req.user.role === "super_admin") {
    res.set("Cache-Control", "no-store");
    return res.json([]);
  }
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  try {
    const { rows } = await pool.query(
      `SELECT notification_id AS id, tone, text, href, read_at AS "readAt"
       FROM notification_reads
       WHERE user_id = $1 AND outlet_id = $2
       ORDER BY read_at DESC
       LIMIT 100`,
      [req.user.id, outlet.id],
    );
    res.set("Cache-Control", "no-store");
    return res.json(rows);
  } catch {
    res.set("Cache-Control", "no-store");
    return res.json([]);
  }
}));

app.post("/api/notifications/read", wrap(async (req, res) => {
  if (req.user.role === "super_admin") {
    return res.json({ ok: true, count: 0 });
  }
  const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length) throw bad("Nothing to mark as read.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let count = 0;
    for (const item of items) {
      const id = String(item?.id ?? "").trim();
      const text = String(item?.text ?? "").trim();
      const tone = ["bad", "warn", "info"].includes(item?.tone) ? item.tone : "info";
      const href = String(item?.href ?? "/").trim() || "/";
      if (!id || !text) continue;
      await client.query(
        `INSERT INTO notification_reads (user_id, outlet_id, notification_id, tone, text, href, read_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (user_id, outlet_id, notification_id)
         DO UPDATE SET tone = EXCLUDED.tone, text = EXCLUDED.text, href = EXCLUDED.href, read_at = now()`,
        [req.user.id, outlet.id, id, tone, text, href],
      );
      count += 1;
    }
    await client.query("COMMIT");
    res.json({ ok: true, count });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}));

app.get("/api/dashboard", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  await promoteDueShifts(pool, outlet.id);

  const settings = await pool.query(
    `SELECT company_image, banner_image, desk FROM settings WHERE id = $1`,
    [outlet.settings_id],
  );
  const desk = settings.rows[0]?.desk && typeof settings.rows[0].desk === "object" ? settings.rows[0].desk : {};
  const businessDayEnd = typeof desk.businessDayEnd === "string" ? desk.businessDayEnd : "00:00";

  const [todaySales, weekSales, expensesToday, tanks, fuels, shifts] = await Promise.all([
    pool.query(
      `SELECT s.net, s.mode, pr.kind AS product_kind, pr.name AS product_name
       FROM sales s
       LEFT JOIN sale_items l ON l.sale_id = s.id
       LEFT JOIN products pr ON pr.id = l.product_id
       WHERE s.outlet_id = $1 AND s.status <> 'cancelled' AND s.doc_date = CURRENT_DATE`,
      [outlet.id],
    ),
    pool.query(
      `SELECT to_char(s.doc_date, 'YYYY-MM-DD') AS day,
              COALESCE(SUM(s.net), 0) AS sales,
              COALESCE(SUM(s.net) FILTER (WHERE pr.kind = 'fuel'), 0) AS fuel,
              COALESCE(SUM(s.net) FILTER (WHERE pr.kind IN ('lube', 'fmcg')), 0) AS shop,
              COALESCE(SUM(s.net) FILTER (WHERE s.mode = 'cash'), 0) AS cash,
              COALESCE(SUM(s.net) FILTER (WHERE s.mode = 'credit'), 0) AS credit
       FROM sales s
       LEFT JOIN sale_items l ON l.sale_id = s.id
       LEFT JOIN products pr ON pr.id = l.product_id
       WHERE s.outlet_id = $1 AND s.status <> 'cancelled'
         AND s.doc_date >= CURRENT_DATE - 6 AND s.doc_date <= CURRENT_DATE
       GROUP BY s.doc_date
       ORDER BY s.doc_date`,
      [outlet.id],
    ),
    pool.query(
      `SELECT COALESCE(SUM(net), 0) AS total
       FROM expenses
       WHERE outlet_id = $1 AND kind = 'expense' AND status <> 'rejected'
         AND doc_date = CURRENT_DATE`,
      [outlet.id],
    ).catch(() => ({ rows: [{ total: 0 }] })),
    pool.query(
      `SELECT e.id, e.label, e.live_qty, e.capacity, e.active, pr.name AS product, pr.id AS product_id
       FROM equipment e LEFT JOIN products pr ON pr.id = e.product_id
       WHERE e.outlet_id = $1 AND e.kind = 'tank' AND e.active = true
       ORDER BY e.label`,
      [outlet.id],
    ),
    pool.query(
      `SELECT id, name, selling_price
       FROM products
       WHERE settings_id = $1 AND kind = 'fuel'
       ORDER BY name`,
      [outlet.settings_id],
    ),
    pool.query(
      `SELECT *
       FROM shifts
       WHERE outlet_id = $1
         AND starts_at::date <= CURRENT_DATE
         AND ends_at::date >= CURRENT_DATE
       ORDER BY starts_at`,
      [outlet.id],
    ),
  ]);

  const bills = todaySales.rows;
  const sum = (rows, pred = () => true) => rows.filter(pred).reduce((n, row) => n + (num(row.net) || 0), 0);
  const salesTotal = sum(bills);
  const fuelTotal = sum(bills, (row) => row.product_kind === "fuel");
  const shopTotal = sum(bills, (row) => row.product_kind === "lube" || row.product_kind === "fmcg");
  const cashTotal = sum(bills, (row) => row.mode === "cash");
  const creditTotal = sum(bills, (row) => row.mode === "credit");
  const expenseTotal = num(expensesToday.rows[0]?.total) || 0;
  const netProfit = salesTotal - expenseTotal;

  const weekMap = new Map(weekSales.rows.map((row) => [row.day, row]));
  const byDay = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const row = weekMap.get(key);
    byDay.push({
      date: key,
      sales: num(row?.sales) || 0,
      fuel: num(row?.fuel) || 0,
      shop: num(row?.shop) || 0,
      cash: num(row?.cash) || 0,
      credit: num(row?.credit) || 0,
    });
  }

  const productOrder = ["MS", "HSD", "POWER", "LUBE", "FMCG"];
  const byProductMap = new Map();
  for (const row of bills) {
    const name = String(row.product_name || "").toUpperCase();
    let key = "OTHER";
    if (name.includes("POWER") || name.includes("XP")) key = "POWER";
    else if (name.includes("HSD") || name.includes("DIESEL")) key = "HSD";
    else if (name.includes("MS") || name.includes("PETROL")) key = "MS";
    else if (row.product_kind === "lube") key = "LUBE";
    else if (row.product_kind === "fmcg") key = "FMCG";
    byProductMap.set(key, (byProductMap.get(key) || 0) + (num(row.net) || 0));
  }

  res.set("Cache-Control", "no-store");
  res.json({
    outletId: outlet.id,
    branch: {
      id: outlet.id,
      name: outlet.name,
      code: outlet.code,
      brand: outlet.brand || null,
      businessDayEnd,
    },
    bannerImage: settings.rows[0]?.banner_image || null,
    cards: {
      sales: salesTotal,
      fuel: fuelTotal,
      shop: shopTotal,
      cash: cashTotal,
      credit: creditTotal,
      netProfit,
    },
    byDay,
    byProduct: productOrder.map((product) => ({
      product,
      amount: byProductMap.get(product) || 0,
    })),
    tanks: tanks.rows.map((row) => ({
      id: row.id,
      label: row.label,
      product: row.product,
      liveQty: num(row.live_qty),
      capacity: num(row.capacity),
      active: row.active !== false,
    })),
    fuels: fuels.rows.map((row) => ({
      id: row.id,
      name: row.name,
      rate: num(row.selling_price) || 0,
    })),
    shifts: shifts.rows.map((row) => {
      const duties = Array.isArray(row.duties) ? row.duties : [];
      const staff = duties
        .map((duty) => ({
          id: duty.userId || duty.staffId || null,
          name: duty.name || duty.userName || "",
          designation: duty.designation || "",
        }))
        .filter((person) => person.id || person.name);
      const pumps = [...new Set(duties.flatMap((duty) => {
        if (Array.isArray(duty.nozzleIds)) return duty.nozzleIds;
        if (duty.nozzleId) return [duty.nozzleId];
        return [];
      }).map(String).filter(Boolean))];
      return {
        ...shiftDto(row),
        type: row.label,
        staff,
        pumps,
      };
    }),
    notifications: [],
  });
}));

app.get("/api/dsr", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  await promoteDueShifts(pool, outlet.id);
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const docs = await pool.query(
    `SELECT d.kind::text AS kind, d.net, d.mode::text AS mode, d.category, d.status, pr.kind AS product_kind
     FROM documents d
     LEFT JOIN document_items l ON l.document_id = d.id
     LEFT JOIN products pr ON pr.id = l.product_id
     WHERE d.outlet_id = $1 AND d.doc_date = $2 AND d.status <> 'cancelled'
     UNION ALL
     SELECT 'sale', s.net, s.mode::text, s.category, s.status, pr.kind
     FROM sales s
     LEFT JOIN sale_items l ON l.sale_id = s.id
     LEFT JOIN products pr ON pr.id = l.product_id
     WHERE s.outlet_id = $1 AND s.doc_date = $2 AND s.status <> 'cancelled'
     UNION ALL
     SELECT p.kind, p.net, p.mode::text, p.category, p.status, pr.kind
     FROM purchases p
     LEFT JOIN purchase_items l ON l.purchase_id = p.id
     LEFT JOIN products pr ON pr.id = l.product_id
     WHERE p.outlet_id = $1 AND p.doc_date = $2 AND p.status <> 'cancelled'
     UNION ALL
     SELECT e.kind, e.net, e.mode::text, e.category, e.status, NULL
     FROM expenses e
     WHERE e.outlet_id = $1 AND e.doc_date = $2 AND e.status <> 'cancelled'
     UNION ALL
     SELECT CASE WHEN b.kind = 'deposit' THEN 'receipt' ELSE b.kind END,
            b.net, b.mode::text,
            CASE WHEN b.kind = 'deposit' THEN 'cash_deposit' ELSE b.category END,
            b.status, NULL
     FROM banking b
     WHERE b.outlet_id = $1 AND b.doc_date = $2 AND b.status <> 'cancelled'`,
    [outlet.id, date],
  );
  const shifts = await pool.query(
    `SELECT * FROM shifts
     WHERE outlet_id = $1 AND starts_at::date <= $2::date AND ends_at::date >= $2::date
     ORDER BY starts_at`,
    [outlet.id, date],
  );
  const rows = docs.rows;
  const ofKind = (kind) => rows.filter((row) => row.kind === kind);
  const sum = (list) => list.reduce((n, row) => n + num(row.net), 0);
  const sales = ofKind("sale");
  const dsr = ofKind("dsr")[0];
  res.json({
    outletId: outlet.id,
    date,
    locked: dsr?.status === "locked",
    note: dsr?.note ?? null,
    collection: {
      total: sum(sales),
      fuel: sum(sales.filter((row) => row.product_kind === "fuel")),
      shop: sum(sales.filter((row) => row.product_kind === "lube" || row.product_kind === "fmcg")),
      cash: sum(sales.filter((row) => row.mode === "cash")),
      digital: sum(sales.filter((row) => row.mode === "upi" || row.mode === "pos" || row.mode === "card")),
      credit: sum(sales.filter((row) => row.mode === "credit")),
      otherIncome: sum(sales.filter((row) => row.category === "other_income")),
    },
    cash: {
      expenses: sum(ofKind("expense").filter((row) => row.status === "approved" || row.status === "paid")),
      deposited: sum(ofKind("receipt").filter((row) => row.category === "cash_deposit")),
      purchases: sum(ofKind("purchase")),
    },
    shifts: shifts.rows.map(shiftDto),
  });
}));

app.get("/api/shifts", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  await promoteDueShifts(pool, outlet.id);
  const status = req.query.status;
  if (status && !["upcoming", "open", "closed"].includes(status)) {
    throw bad("Unknown shift status.");
  }
  const { rows } = await pool.query(
    `SELECT * FROM shifts
     WHERE outlet_id = $1 AND ($2::shift_status IS NULL OR status = $2::shift_status)
     ORDER BY starts_at DESC`,
    [outlet.id, status || null],
  );
  res.json(rows.map(shiftDto));
}));

app.get("/api/shifts/:id", wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM shifts WHERE id = $1`, [req.params.id]);
  let shift = rows[0];
  if (!shift) throw bad("Shift not found.", 404);
  await assertOutlet(pool, req.user, shift.outlet_id);
  if (shift.status === "upcoming") {
    await promoteDueShifts(pool, shift.outlet_id);
    const fresh = await pool.query(`SELECT * FROM shifts WHERE id = $1`, [shift.id]);
    shift = fresh.rows[0] ?? shift;
  }
  const dutyRows = Array.isArray(shift.duties) ? shift.duties : [];
  const dutyUserIds = [...new Set(dutyRows.map((duty) => duty.userId).filter(Boolean))];
  const dutyNozzleIds = [...new Set(dutyRows.map((duty) => duty.nozzleId).filter(Boolean))];
  const [dutyUsers, dutyNozzles, readings] = await Promise.all([
    dutyUserIds.length
      ? pool.query(`SELECT id, name FROM users WHERE id = ANY($1::uuid[])`, [dutyUserIds])
      : Promise.resolve({ rows: [] }),
    dutyNozzleIds.length
      ? pool.query(`SELECT id, label FROM equipment WHERE id = ANY($1::uuid[])`, [dutyNozzleIds])
      : Promise.resolve({ rows: [] }),
    pool.query(
      `SELECT r.*, e.label AS equipment_label, u.name AS party_name
       FROM dip_readings r
       JOIN equipment e ON e.id = r.equipment_id
       LEFT JOIN users u ON u.id = r.user_id
       WHERE r.shift_id = $1
       ORDER BY r.at`,
      [shift.id],
    ),
  ]);
  const dutyNames = new Map(dutyUsers.rows.map((row) => [row.id, row.name]));
  const nozzleLabels = new Map(dutyNozzles.rows.map((row) => [row.id, row.label]));
  res.json({
    ...shiftDto(shift),
    duties: dutyRows.map((duty) => ({
      id: duty.id,
      partyId: duty.userId,
      partyName: dutyNames.get(duty.userId) ?? null,
      nozzleId: duty.nozzleId ?? null,
      nozzleLabel: duty.nozzleId ? nozzleLabels.get(duty.nozzleId) ?? null : null,
      windowStart: duty.windowStart,
      windowEnd: duty.windowEnd,
      checkedOutAt: duty.checkedOutAt ?? null,
    })),
    readings: readings.rows.map((row) => ({
      id: row.id,
      equipmentId: row.equipment_id,
      equipmentLabel: row.equipment_label,
      partyId: row.user_id,
      partyName: row.party_name,
      kind: row.kind,
      at: row.at,
      mm: num(row.mm),
      qty: num(shiftReadingQty(row, shift.entry)),
      bookQty: num(row.book_qty),
      status: row.status,
      remarks: row.remarks,
    })),
  });
}));

app.get("/api/readings", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const kind = req.query.kind || null;
  if (kind && !["opening", "closing", "dip"].includes(kind)) throw bad("Unknown reading kind.");
  const { rows } = await pool.query(
    `SELECT r.*, e.label AS equipment_label, e.kind AS equipment_kind, u.name AS party_name, s.label AS shift_label, s.entry AS shift_entry
     FROM dip_readings r
     JOIN equipment e ON e.id = r.equipment_id
     LEFT JOIN users u ON u.id = r.user_id
     LEFT JOIN shifts s ON s.id = r.shift_id
     WHERE e.outlet_id = $1
       AND ($2::reading_kind IS NULL OR r.kind = $2::reading_kind)
       AND ($3::uuid IS NULL OR r.shift_id = $3::uuid)
     ORDER BY r.at DESC`,
    [outlet.id, kind, req.query.shiftId || null],
  );
  res.json(rows.map((row) => ({
    id: row.id,
    shiftId: row.shift_id,
    shiftLabel: row.shift_label,
    equipmentId: row.equipment_id,
    equipmentLabel: row.equipment_label,
    equipmentKind: row.equipment_kind,
    partyId: row.user_id,
    partyName: row.party_name,
    kind: row.kind,
    at: row.at,
    mm: num(row.mm),
    qty: num(shiftReadingQty(row, row.shift_entry)),
    bookQty: num(row.book_qty),
    status: row.status,
    remarks: row.remarks,
    reviewNote: row.review_note,
    reviewedAt: row.reviewed_at,
  })));
}));

app.get("/api/equipment", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const kind = req.query.kind || null;
  if (kind && !["tank", "nozzle"].includes(kind)) throw bad("Unknown equipment kind.");
  const { rows } = await pool.query(
    `SELECT e.*, pr.name AS product_name, pr.kind AS product_kind
     FROM equipment e
     LEFT JOIN products pr ON pr.id = e.product_id
     WHERE e.outlet_id = $1 AND ($2::equipment_kind IS NULL OR e.kind = $2::equipment_kind)
     ORDER BY e.kind, e.label`,
    [outlet.id, kind],
  );
  const dto = (row) => ({
    id: row.id,
    outletId: row.outlet_id,
    parentId: row.parent_id,
    productId: row.product_id,
    productName: row.product_name,
    productKind: row.product_kind,
    kind: row.kind,
    label: row.label,
    capacity: num(row.capacity),
    liveQty: num(row.live_qty),
    meter: num(row.meter),
    pumpName: row.pump_name,
    settingsRef: row.settings_ref,
    active: row.active !== false,
    dipMethod: row.dip_method,
    tolerance: num(row.tolerance),
    dipChart: row.dip_chart ?? [],
  });
  const nozzles = rows.filter((row) => row.kind === "nozzle").map(dto);
  const tanks = rows.filter((row) => row.kind === "tank").map((row) => ({
    ...dto(row),
    nozzles: nozzles.filter((nozzle) => nozzle.parentId === row.id),
  }));
  if (kind === "nozzle") return res.json(nozzles);
  if (kind === "tank") return res.json(tanks);
  res.json([...tanks, ...nozzles.filter((nozzle) => !tanks.some((tank) => tank.id === nozzle.parentId))]);
}));

app.get("/api/products", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT pr.*, b.on_hand, b.min_qty,
        b.purchase_price AS active_purchase_price, b.selling_price AS active_selling_price,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', q.id::text, 'quantity', q.remaining, 'purchasePrice', q.purchase_price, 'sellingPrice', q.selling_price
        ) ORDER BY q.id) FROM stock_batches q WHERE q.product_id=pr.id AND q.outlet_id=$1 AND q.remaining>0),'[]'::jsonb) AS stock_batches,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'day', h.day, 'purchasePrice', h.purchase_price, 'sellingPrice', h.selling_price
        ) ORDER BY h.day) FROM outlet_product_daily_prices h WHERE h.product_id=pr.id AND h.outlet_id=$1),'[]'::jsonb) AS outlet_price_history,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'day', h.day, 'purchasePrice', h.purchase_price, 'sellingPrice', h.selling_price
       ) ORDER BY h.day) FROM product_daily_prices h WHERE h.product_id = pr.id), '[]'::jsonb) AS price_history
     FROM products pr
     LEFT JOIN balances b ON b.product_id = pr.id AND b.outlet_id = $1
     WHERE pr.settings_id = $2
     ORDER BY pr.kind, pr.name`,
    [outlet.id, outlet.settings_id],
  );
  res.json(await Promise.all(rows.map(async (row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    brand: row.brand,
    code: row.code,
    hsn: row.hsn,
    unit: row.unit,
    discount: num(row.discount) ?? 0,
    gst: num(row.gst),
    purchasePrice: num(row.active_purchase_price ?? row.purchase_price),
    sellingPrice: num(row.active_selling_price ?? row.selling_price),
    priceHistory: [...row.price_history.filter((price) => !row.outlet_price_history.some((entry) => entry.day <= price.day)), ...row.outlet_price_history],
    stockBatches: row.stock_batches,
    active: row.active !== false,
    onHand: num(row.on_hand) ?? 0,
    minQty: num(row.min_qty) ?? 0,
    imageUrl: await signedUrl(row.image_key),
  }))));
}));

app.get("/api/products/:id", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const product = await pool.query(
    `SELECT pr.*, b.on_hand, b.min_qty,
        b.purchase_price AS active_purchase_price, b.selling_price AS active_selling_price,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', q.id::text, 'quantity', q.remaining, 'purchasePrice', q.purchase_price, 'sellingPrice', q.selling_price
        ) ORDER BY q.id) FROM stock_batches q WHERE q.product_id=pr.id AND q.outlet_id=$2 AND q.remaining>0),'[]'::jsonb) AS stock_batches,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'day', h.day, 'purchasePrice', h.purchase_price, 'sellingPrice', h.selling_price
        ) ORDER BY h.day) FROM outlet_product_daily_prices h WHERE h.product_id=pr.id AND h.outlet_id=$2),'[]'::jsonb) AS outlet_price_history,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'day', h.day, 'purchasePrice', h.purchase_price, 'sellingPrice', h.selling_price
       ) ORDER BY h.day) FROM product_daily_prices h WHERE h.product_id = pr.id), '[]'::jsonb) AS price_history
     FROM products pr
     LEFT JOIN balances b ON b.product_id = pr.id AND b.outlet_id = $2
     WHERE pr.id = $1 AND pr.settings_id = $3`,
    [req.params.id, outlet.id, outlet.settings_id],
  );
  const row = product.rows[0];
  if (!row) throw bad("Product not found.", 404);
  const movement = await pool.query(
    `SELECT id, kind, doc_no, doc_date, status, qty, amount, qty_received, created_at
     FROM (
       SELECT d.id, d.kind::text AS kind, d.doc_no, d.doc_date, d.status, l.qty, l.amount, l.qty_received, d.created_at
       FROM document_items l
       JOIN documents d ON d.id = l.document_id
       WHERE l.product_id = $1 AND d.outlet_id = $2
       UNION ALL
       SELECT s.id, 'sale', s.doc_no, s.doc_date, s.status, l.qty, l.amount, NULL, s.created_at
       FROM sale_items l
       JOIN sales s ON s.id = l.sale_id
       WHERE l.product_id = $1 AND s.outlet_id = $2
       UNION ALL
       SELECT p.id, p.kind, p.doc_no, p.doc_date, p.status, l.qty, l.amount, l.qty_received, p.created_at
       FROM purchase_items l
       JOIN purchases p ON p.id = l.purchase_id
       WHERE l.product_id = $1 AND p.outlet_id = $2
     ) movement
     ORDER BY doc_date DESC, created_at DESC`,
    [row.id, outlet.id],
  );
  res.json({
    id: row.id,
    kind: row.kind,
    name: row.name,
    brand: row.brand,
    code: row.code,
    hsn: row.hsn,
    unit: row.unit,
    discount: num(row.discount) ?? 0,
    gst: num(row.gst),
    purchasePrice: num(row.active_purchase_price ?? row.purchase_price),
    sellingPrice: num(row.active_selling_price ?? row.selling_price),
    priceHistory: [...row.price_history.filter((price) => !row.outlet_price_history.some((entry) => entry.day <= price.day)), ...row.outlet_price_history],
    stockBatches: row.stock_batches,
    onHand: num(row.on_hand) ?? 0,
    minQty: num(row.min_qty) ?? 0,
    movement: movement.rows.map((line) => ({
      documentId: line.id,
      kind: line.kind,
      docNo: line.doc_no,
      docDate: line.doc_date,
      status: line.status,
      qty: num(line.qty),
      amount: num(line.amount),
      qtyReceived: num(line.qty_received),
    })),
  });
}));

async function creditExtras(outletId) {
  const { rows } = await pool.query(
    `SELECT user_id,
            COALESCE(SUM(CASE
              WHEN kind = 'sale' AND mode = 'credit' AND status <> 'cancelled' THEN net
              WHEN kind = 'adjustment' AND category = 'debit_note' THEN net
              WHEN kind = 'receipt' THEN -net
              WHEN kind = 'adjustment' AND category = 'credit_note' THEN -net
              ELSE 0 END), 0) AS outstanding,
            COALESCE(SUM(CASE
              WHEN kind = 'sale' AND mode = 'credit' AND status <> 'cancelled' AND due_date < CURRENT_DATE THEN net
              ELSE 0 END), 0) AS overdue_sales,
            COALESCE(SUM(CASE WHEN kind = 'receipt' THEN net ELSE 0 END), 0) AS receipts,
            MAX(CASE
              WHEN kind = 'sale' AND mode = 'credit' AND due_date < CURRENT_DATE THEN CURRENT_DATE - due_date
              ELSE 0 END) AS overdue_days
     FROM (
       SELECT user_id, 'sale'::text AS kind, mode::text AS mode, status, net, due_date, category
       FROM sales
       WHERE outlet_id = $1
       UNION ALL
       SELECT user_id, kind::text, mode::text, status, net, due_date, category
       FROM documents
       WHERE outlet_id = $1
     ) books
     GROUP BY user_id`,
    [outletId],
  );
  return new Map(rows.map((row) => [row.user_id, row]));
}

async function withPhoto(party) {
  const profile = party.profile && typeof party.profile === "object" ? { ...party.profile } : {};
  if (profile.photoKey) profile.photoUrl = await signedUrl(profile.photoKey);
  if (Array.isArray(profile.documents)) {
    profile.documents = await Promise.all(profile.documents.map(async (doc) => ({
      ...doc,
      url: doc?.key ? await signedUrl(doc.key) : null,
    })));
  }
  return { ...party, profile, photoUrl: profile.photoUrl ?? null };
}

function withCredit(row, extras) {
  if (row.role !== "credit_customer") return partyDto(row);
  const extra = extras.get(row.id);
  const outstanding = num(extra?.outstanding) ?? 0;
  const overdue = Math.max(0, (num(extra?.overdue_sales) ?? 0) - (num(extra?.receipts) ?? 0));
  return partyDto(row, {
    outstanding,
    overdue,
    overdueDays: overdue > 0 ? Number(extra?.overdue_days ?? 0) : 0,
    health: creditHealth(outstanding, num(row.credit_limit) ?? 0),
  });
}

app.get("/api/parties", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const role = req.query.role || null;
  if (role && !PARTY_ROLES.includes(role)) throw bad("Unknown role.");
  const { rows } = await pool.query(
    `SELECT u.*,
            CASE
              WHEN u.outlet_id IS NULL THEN (
                SELECT COALESCE(array_agg(id ORDER BY name), '{}') FROM outlets WHERE settings_id = u.settings_id
              )
              ELSE ARRAY[u.outlet_id]
            END AS outlet_ids
     FROM users u
     WHERE u.settings_id = $2
       AND (u.outlet_id IS NULL OR u.outlet_id = $1)
       AND ($3::user_role IS NULL OR u.role = $3::user_role)
       AND ($4::uuid IS NULL OR u.id = $4::uuid)
     ORDER BY u.name`,
    [outlet.id, outlet.settings_id, role, req.user.role === "employee" ? req.user.id : null],
  );
  const extras = await creditExtras(outlet.id);
  res.json(await Promise.all(rows.map((row) => withPhoto(withCredit(row, extras)))));
}));

app.get("/api/parties/:id", wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.*,
            CASE
              WHEN u.outlet_id IS NULL THEN (
                SELECT COALESCE(array_agg(id ORDER BY name), '{}') FROM outlets WHERE settings_id = u.settings_id
              )
              ELSE ARRAY[u.outlet_id]
            END AS outlet_ids
     FROM users u
     WHERE u.id = $1 AND ($2::uuid IS NULL OR u.settings_id = $2)`,
    [req.params.id, req.user.role === "super_admin" ? null : req.user.settings_id],
  );
  const row = rows[0];
  if (!row) throw bad("Party not found.", 404);
  const allowed = await outletIdsFor(pool, req.user);
  const shared = (row.outlet_ids ?? []).filter((id) => allowed.includes(id));
  if (!shared.length && req.user.role !== "owner" && req.user.role !== "super_admin") throw bad("Party not found.", 404);
  const outletId = req.query.outletId || shared[0] || allowed[0];
  if (outletId) await assertOutlet(pool, req.user, outletId);
  const extras = outletId ? await creditExtras(outletId) : new Map();
  res.json(await withPhoto(withCredit(row, extras)));
}));

const documentSelect = `
  SELECT d.*, d.user_id AS party_id, u.name AS party_name,
         COALESCE(json_agg(json_build_object(
           'id', l.id,
           'product_id', l.product_id,
           'product_name', pr.name,
           'equipment_id', l.equipment_id,
           'description', l.description,
           'qty', l.qty,
           'rate', l.rate,
           'amount', l.amount,
           'qty_received', l.qty_received
         )) FILTER (WHERE l.id IS NOT NULL), '[]') AS lines
  FROM documents d
  LEFT JOIN users u ON u.id = d.user_id
  LEFT JOIN document_items l ON l.document_id = d.id
  LEFT JOIN products pr ON pr.id = l.product_id
`;

const saleSelect = `
  SELECT s.*, s.user_id AS party_id, u.name AS party_name,
         COALESCE(json_agg(json_build_object(
           'id', l.id,
           'product_id', l.product_id,
           'product_name', pr.name,
           'equipment_id', l.equipment_id,
           'description', l.description,
           'qty', l.qty,
           'rate', l.rate,
           'amount', l.amount,
           'test_qty', l.test_qty,
           'stock_cost', l.stock_cost,
           'qty_received', NULL
         )) FILTER (WHERE l.id IS NOT NULL), '[]') AS lines
  FROM sales s
  LEFT JOIN users u ON u.id = s.user_id
  LEFT JOIN sale_items l ON l.sale_id = s.id
  LEFT JOIN products pr ON pr.id = l.product_id
`;

const purchaseSelect = `
  SELECT p.*, p.user_id AS party_id, u.name AS party_name,
         COALESCE(json_agg(json_build_object(
           'id', l.id, 'product_id', l.product_id, 'product_name', pr.name,
           'equipment_id', l.equipment_id, 'description', l.description,
           'qty', l.qty, 'rate', l.rate, 'amount', l.amount, 'qty_received', l.qty_received
         )) FILTER (WHERE l.id IS NOT NULL), '[]') AS lines
  FROM purchases p
  LEFT JOIN users u ON u.id = p.user_id
  LEFT JOIN purchase_items l ON l.purchase_id = p.id
  LEFT JOIN products pr ON pr.id = l.product_id
`;

const expenseSelect = `
  SELECT e.*, e.user_id AS party_id, u.name AS party_name, '[]'::json AS lines
  FROM expenses e
  LEFT JOIN users u ON u.id = e.user_id
`;

const bankingSelect = `
  SELECT b.*, b.user_id AS party_id, u.name AS party_name, '[]'::json AS lines
  FROM banking b
  LEFT JOIN users u ON u.id = b.user_id
`;

function picked(kinds, allowed) {
  if (!kinds) return null;
  return kinds.filter((kind) => allowed.includes(kind));
}

app.get("/api/documents", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const kinds = req.query.kind ? String(req.query.kind).split(",").map((item) => item.trim()).filter(Boolean) : null;
  if (kinds?.some((kind) => !DOCUMENT_KINDS.includes(kind))) throw bad("Unknown document kind.");
  if (req.query.mode && !/^[a-z0-9_]+$/i.test(String(req.query.mode))) throw bad("Unknown payment mode.");
  const documentKinds = picked(kinds, ["quote", "order", "payment", "receipt", "salary", "adjustment", "dsr"]);
  const purchaseKinds = picked(kinds, ["purchase", "purchase_order"]);
  const expenseKinds = picked(kinds, ["expense", "expense_schedule"]);
  const bankingKinds = !kinds
    ? null
    : [
        ...(kinds.includes("transfer") ? ["transfer"] : []),
        ...(kinds.includes("settlement") ? ["settlement"] : []),
        ...(kinds.includes("receipt") ? ["deposit"] : []),
      ];
  const filters = [
    req.query.partyId || null,
    req.query.shiftId || null,
    req.query.from || null,
    req.query.to || null,
    req.query.category || null,
    req.query.mode || null,
  ];
  const [docs, sales, purchases, expenses, banking] = await Promise.all([
    !kinds || documentKinds.length
      ? pool.query(
          `${documentSelect}
           WHERE d.outlet_id = $1
             AND ($2::document_kind[] IS NULL OR d.kind = ANY($2::document_kind[]))
             AND ($3::uuid IS NULL OR d.user_id = $3::uuid)
             AND ($4::uuid IS NULL OR d.shift_id = $4::uuid)
             AND ($5::date IS NULL OR d.doc_date >= $5::date)
             AND ($6::date IS NULL OR d.doc_date <= $6::date)
             AND ($7::text IS NULL OR d.category = $7)
             AND ($8::text IS NULL OR d.mode = $8::text)
           GROUP BY d.id, u.name`,
          [outlet.id, documentKinds, ...filters],
        )
      : Promise.resolve({ rows: [] }),
    !kinds || kinds.includes("sale")
      ? pool.query(
          `${saleSelect}
           WHERE s.outlet_id = $1
             AND ($2::uuid IS NULL OR s.user_id = $2::uuid)
             AND ($3::uuid IS NULL OR s.shift_id = $3::uuid)
             AND ($4::date IS NULL OR s.doc_date >= $4::date)
             AND ($5::date IS NULL OR s.doc_date <= $5::date)
             AND ($6::text IS NULL OR s.category = $6)
             AND ($7::text IS NULL OR s.mode = $7::text)
           GROUP BY s.id, u.name`,
          [outlet.id, ...filters],
        )
      : Promise.resolve({ rows: [] }),
    !kinds || purchaseKinds.length
      ? pool.query(
          `${purchaseSelect}
           WHERE p.outlet_id = $1
             AND ($2::text[] IS NULL OR p.kind = ANY($2::text[]))
             AND ($3::uuid IS NULL OR p.user_id = $3::uuid)
             AND ($4::uuid IS NULL OR p.shift_id = $4::uuid)
             AND ($5::date IS NULL OR p.doc_date >= $5::date)
             AND ($6::date IS NULL OR p.doc_date <= $6::date)
             AND ($7::text IS NULL OR p.category = $7)
             AND ($8::text IS NULL OR p.mode = $8::text)
           GROUP BY p.id, u.name`,
          [outlet.id, purchaseKinds, ...filters],
        )
      : Promise.resolve({ rows: [] }),
    !kinds || expenseKinds.length
      ? pool.query(
          `${expenseSelect}
           WHERE e.outlet_id = $1
             AND ($2::text[] IS NULL OR e.kind = ANY($2::text[]))
             AND ($3::uuid IS NULL OR e.user_id = $3::uuid)
             AND ($4::uuid IS NULL OR e.shift_id = $4::uuid)
             AND ($5::date IS NULL OR e.doc_date >= $5::date)
             AND ($6::date IS NULL OR e.doc_date <= $6::date)
             AND ($7::text IS NULL OR e.category = $7)
             AND ($8::text IS NULL OR e.mode = $8::text)`,
          [outlet.id, expenseKinds, ...filters],
        )
      : Promise.resolve({ rows: [] }),
    !kinds || bankingKinds.length
      ? pool.query(
          `${bankingSelect}
           WHERE b.outlet_id = $1
             AND ($2::text[] IS NULL OR b.kind = ANY($2::text[]))
             AND ($3::uuid IS NULL OR b.user_id = $3::uuid)
             AND ($4::uuid IS NULL OR b.shift_id = $4::uuid)
             AND ($5::date IS NULL OR b.doc_date >= $5::date)
             AND ($6::date IS NULL OR b.doc_date <= $6::date)
             AND ($7::text IS NULL OR b.category = $7)
             AND ($8::text IS NULL OR b.mode = $8::text)`,
          [outlet.id, bankingKinds, ...filters],
        )
      : Promise.resolve({ rows: [] }),
  ]);
  const rows = [
    ...docs.rows.map(documentDto),
    ...sales.rows.map((row) => documentDto({ ...row, kind: "sale" })),
    ...purchases.rows.map(documentDto),
    ...expenses.rows.map(documentDto),
    ...banking.rows.map((row) => documentDto({
      ...row,
      kind: row.kind === "deposit" ? "receipt" : row.kind,
      category: row.kind === "deposit" ? "cash_deposit" : row.category,
    })),
  ];
  rows.sort((a, b) => String(b.docDate).localeCompare(String(a.docDate)) || String(b.createdAt).localeCompare(String(a.createdAt)));
  res.json(await withDocumentCashiers(pool, rows));
}));

app.get("/api/documents/:id", wrap(async (req, res) => {
  const docs = await pool.query(`${documentSelect} WHERE d.id = $1 GROUP BY d.id, u.name`, [req.params.id]);
  let row = docs.rows[0] ? documentDto(docs.rows[0]) : null;
  if (!row) {
    const sales = await pool.query(`${saleSelect} WHERE s.id = $1 GROUP BY s.id, u.name`, [req.params.id]);
    row = sales.rows[0] ? documentDto({ ...sales.rows[0], kind: "sale" }) : null;
  }
  if (!row) {
    const purchases = await pool.query(`${purchaseSelect} WHERE p.id = $1 GROUP BY p.id, u.name`, [req.params.id]);
    row = purchases.rows[0] ? documentDto(purchases.rows[0]) : null;
  }
  if (!row) {
    const expenses = await pool.query(`${expenseSelect} WHERE e.id = $1`, [req.params.id]);
    row = expenses.rows[0] ? documentDto(expenses.rows[0]) : null;
  }
  if (!row) {
    const banking = await pool.query(`${bankingSelect} WHERE b.id = $1`, [req.params.id]);
    const found = banking.rows[0];
    row = found
      ? documentDto({
          ...found,
          kind: found.kind === "deposit" ? "receipt" : found.kind,
          category: found.kind === "deposit" ? "cash_deposit" : found.category,
        })
      : null;
  }
  if (!row) throw bad("Document not found.", 404);
  await assertOutlet(pool, req.user, row.outletId);
  const [document] = await withDocumentCashiers(pool, [row]);
  res.json(document);
}));

app.get("/api/attendance", wrap(async (req, res) => {
  const outlet = await assertOutlet(pool, req.user, req.query.outletId);
  const { rows } = await pool.query(
    `SELECT a.*, u.name AS party_name
     FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.outlet_id = $1 AND ($2::uuid IS NULL OR a.user_id = $2::uuid)
     ORDER BY a.check_in DESC`,
    [outlet.id, req.user.role === "employee" ? req.user.id : (req.query.partyId || null)],
  );
  res.json(rows.map((row) => ({
    id: row.id,
    partyId: row.user_id,
    partyName: row.party_name,
    outletId: row.outlet_id,
    checkIn: row.check_in,
    checkOut: row.check_out,
    gpsOk: row.gps_ok,
    geofenceOk: row.geofence_ok,
    selfie: row.selfie,
    spoof: row.spoof,
    device: row.device,
    manualBy: row.manual_by,
    lat: row.lat,
    lng: row.lng,
    gpsAccuracy: row.gps_accuracy,
    faceOk: row.face_ok,
    faceScore: row.face_score,
  })));
}));

app.get("/api/activity", wrap(async (req, res) => {
  const outletId = req.query.outletId;
  if (outletId) await assertOutlet(pool, req.user, outletId);
  const allowed = await outletIdsFor(pool, req.user);
  const { rows } = await pool.query(
    `SELECT a.*, u.name AS actor_name
     FROM activity a
     LEFT JOIN users u ON u.id = a.actor_id
     WHERE (a.outlet_id = ANY($1::uuid[]) OR a.outlet_id IS NULL)
       AND ($2::uuid IS NULL OR a.outlet_id = $2::uuid)
       AND ($3::text IS NULL OR a.action = $3)
       AND ($4::uuid IS NULL OR a.target_id = $4::uuid)
     ORDER BY a.at DESC
     LIMIT 200`,
    [allowed, outletId || null, req.query.action || null, req.query.targetId || null],
  );
  res.json(rows.map((row) => ({
    id: row.id,
    at: row.at,
    outletId: row.outlet_id,
    actorId: row.actor_id,
    actorName: row.actor_name,
    action: row.action,
    detail: row.detail,
    targetTable: row.target_table,
    targetId: row.target_id,
    status: row.status,
  })));
}));

registerFiles(app, { pool, wrap, bad, assertOutlet });
registerBillPdf(app, { pool, wrap, bad, assertOutlet });
registerContacts(app, { pool, wrap, bad, assertOutlet });
registerOffers(app, { pool, wrap, bad, assertOutlet });
registerStockAudits(app, { pool, wrap, bad, assertOutlet });
registerWrites(app, { pool, wrap, bad, assertOutlet });
registerBlog(app, { pool, wrap, bad, requireSuper });
registerVideoTutorials(app, { pool, wrap, bad, requireSuper });
registerSeo(app, { pool, wrap, bad, requireSuper });
({ notes: whatsappNotes } = registerWhatsapp(app, { pool, wrap, bad, requireSuper }));
registerAdminPlatform(app, { pool, wrap, bad, requireSuper });
registerTeam(app, { pool, wrap, bad, requireSuper });
registerBilling(app, { pool, wrap, bad, requireSuper });
registerFlags(app, { pool, wrap, bad, requireSuper });
registerReports(app, { pool, wrap, bad, requireSuper });

function ticketDto(row) {
  return {
    id: row.id,
    outletId: row.outlet_id,
    outletName: row.outlet_name ?? "",
    number: row.number,
    category: row.category,
    message: row.message,
    reply: row.reply ?? "",
    status: row.status === "closed" ? "closed" : "open",
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    userId: row.user_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

const ticketSelect = `
  SELECT t.*, o.name AS outlet_name
  FROM support_tickets t
  LEFT JOIN outlets o ON o.id = t.outlet_id
`;

/** Fintoz's super admin, customer support and admin team answer every ticket. */
function canAnswerTickets(user) {
  return user.role === "super_admin" || user.role === "team_support" || user.role === "team_admin";
}

app.get("/api/support-tickets", wrap(async (req, res) => {
  const mine = canAnswerTickets(req.user) ? null : req.user.id;
  const { rows } = await pool.query(
    `${ticketSelect}
     WHERE ($1::uuid IS NULL OR t.user_id = $1 OR t.created_by = $1)
     ORDER BY t.created_at DESC`,
    [mine],
  );
  res.json(rows.map(ticketDto));
}));

app.post("/api/support-tickets", wrap(async (req, res) => {
  const message = String(req.body?.message ?? "").trim();
  if (!message) throw bad("Write the issue.");
  const category = String(req.body?.category ?? "").trim();
  let outletId = req.body?.outletId ? String(req.body.outletId) : null;
  if (outletId) {
    if (req.user.role === "admin") {
      const found = await pool.query(`SELECT id FROM outlets WHERE id = $1`, [outletId]);
      if (!found.rows[0]) throw bad("Outlet not found.", 404);
    } else {
      const outlet = await assertOutlet(pool, req.user, outletId);
      outletId = outlet.id;
    }
  }
  const requested = String(req.body?.number ?? "").trim();
  const { rows: numbers } = await pool.query(
    `SELECT number FROM support_tickets WHERE number ~* '^PTS-[0-9]+$'`,
  );
  const max = numbers.reduce((highest, row) => {
    const match = String(row.number).match(/^PTS-(\d+)$/i);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  const taken = numbers.some((row) => String(row.number).toLowerCase() === requested.toLowerCase());
  const number = /^PTS-\d+$/i.test(requested) && !taken ? requested.toUpperCase().replace(/^PTS-/i, "PTS-") : `PTS-${max + 1}`;
  const { rows } = await pool.query(
    `INSERT INTO support_tickets (
       outlet_id, number, category, message, reply, status, name, email, phone, role, user_id, created_by
     ) VALUES ($1, $2, $3, $4, '', 'open', $5, $6, $7, $8, $9, $9)
     RETURNING *`,
    [
      outletId,
      number,
      category,
      message,
      String(req.body?.name ?? req.user.name ?? "").trim(),
      String(req.body?.email ?? req.user.email ?? "").trim(),
      String(req.body?.phone ?? req.user.phone ?? "").trim(),
      String(req.body?.role ?? req.user.role ?? "").trim(),
      req.user.id,
    ],
  );
  const saved = rows[0];
  const named = await pool.query(`${ticketSelect} WHERE t.id = $1`, [saved.id]);
  res.status(201).json(ticketDto(named.rows[0] ?? saved));
}));

app.patch("/api/support-tickets/:id", wrap(async (req, res) => {
  if (!canAnswerTickets(req.user)) throw bad("Only Fintoz support can update a ticket.", 403);
  const status = req.body?.status === "closed" ? "closed" : "open";
  const reply = String(req.body?.reply ?? "");
  const { rows } = await pool.query(
    `UPDATE support_tickets SET reply = $2, status = $3 WHERE id = $1 RETURNING id`,
    [req.params.id, reply, status],
  );
  if (!rows[0]) throw bad("Ticket not found.", 404);
  const named = await pool.query(`${ticketSelect} WHERE t.id = $1`, [rows[0].id]);
  res.json(ticketDto(named.rows[0]));
}));

app.use((error, _req, res, _next) => {
  const status = error.status || (error.code === "P0001" ? 400 : 500);
  if (status === 500) console.error(error);
  res.status(status).json({ error: status === 500 ? "Something went wrong." : error.message });
});

if (!process.env.JWT_SECRET) {
  console.error("JWT_SECRET is not set.");
  process.exit(1);
}

await migrate();
const seed = await ensureSeed(pool);
if (seed.seeded) console.log("Seeded one dealer and two outlets.");
const superAdmin = await ensureSuperAdmin(pool);
if (superAdmin.seeded) console.log("Seeded super admin.");
const attendanceUser = await ensureAttendanceUser(pool);
if (attendanceUser.seeded) console.log("Seeded attendance user.");
const demo = await ensureDemo(pool);
if (demo.seeded) console.log("Loaded desk data for both outlets.");

const port = Number(process.env.PORT) || 3001;
registerDeskBundle(app, {
  wrap,
  bad,
  assertOutlet,
  pool,
  port: () => port,
});
app.listen(port, () => {
  console.log(`Petroz API listening on ${port}`);
  startHealthRecorder({ pool });
  // Plans that have run out are marked expired now and every hour (requests are also checked live).
  const sweep = () => expireSubscriptions(pool).catch((error) => console.error("Plan expiry sweep failed", error));
  void sweep();
  setInterval(sweep, 60 * 60 * 1000).unref();
});

import bcrypt from "bcryptjs";
import { clearBillPdfCache } from "./bill-pdf.mjs";
import { billDto } from "./public-bills.mjs";
import { moveShopStock } from "./stock-batches.mjs";
import { syncDeskEquipment } from "./desk-equipment.mjs";
import { registerShiftEntry } from "./shift-entry.mjs";
import { registerExpenseCategories } from "./expense-categories.mjs";
import { assertCashierIds, assertShiftCashiers } from "./shift-cashiers.mjs";
import { refreshShiftFuelRates } from "./shift-fuel-rates.mjs";
import { judgeFace, loadTemplate, registerFace } from "./face.mjs";
import { registerPeople } from "./people.mjs";
import { registerAllowances } from "./allowances.mjs";
import { signedUrl } from "./files.mjs";
import { assertPunchAllowed, fenceOf, judgePunch, parseGeoBody, validPoint } from "./geofence.mjs";
import { assertFaceMatched, assertQrCode, MODES, modeOf, newQrSecret, QR_MANAGER_ROLES, qrCodeFor, strictFence } from "./qr-punch.mjs";
import { assertLinkedShiftDsrEditable, assertShiftDsrEditable } from "./shift-dsr-lock.mjs";

const PAY_MODES = ["cash", "upi", "pos", "card", "credit", "neft", "rtgs", "imps", "cheque", "bank"];
const STAFF_TYPES = ["cashier", "pump_boy", "supervisor", "air_boy", "dsm", "custom"];
const STAFF_LABEL = {
  cashier: "Cashier",
  pump_boy: "Pump operator",
  supervisor: "Supervisor",
  air_boy: "Air boy",
  dsm: "Dealer salesman",
  custom: "Staff",
};
const STATUSES = [
  "draft", "open", "partial", "approved", "rejected", "paid", "pending",
  "settled", "difference", "failed", "reversed", "cancelled", "locked",
  "sent", "received", "completed",
];
const FUEL_NAMES = { MS: "Petrol", HSD: "Diesel", POWER: "Power" };

function money(value) {
  if (value == null || value === "") return 0;
  const n = Number(String(value).replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function uuidList(value) {
  const ids = Array.isArray(value) ? [...new Set(value.map((id) => String(id)))] : [];
  const valid = ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  return valid ? ids : null;
}

function round2(value) {
  if (!Number.isFinite(value)) return 0;
  const negative = value < 0;
  const [whole, fraction = ""] = Math.abs(value).toFixed(8).split(".");
  const digits = `${fraction}000`.slice(0, 3);
  let paise = Number(digits.slice(0, 2));
  if (Number(digits[2]) >= 5) paise += 1;
  let rupees = Number(whole);
  if (paise >= 100) {
    rupees += 1;
    paise -= 100;
  }
  const rounded = rupees + paise / 100;
  return negative ? -rounded : rounded;
}

function payMode(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (!v) return null;
  if (v === "fleet" || v === "fleet card" || v === "fleet_card") return "fleet";
  if (v === "temp_credit" || v === "temporary_credit" || v === "temporary credit" || v === "temporarycredit") return "temp_credit";
  if (/^[a-z][a-z0-9_]{0,31}$/.test(v)) return v;
  if (v === "upi" || v.includes("upi")) return "upi";
  if (v === "card" || (v.includes("card") && !v.includes("fleet"))) return "card";
  if (v === "credit" || v.includes("credit")) return "credit";
  if (v.includes("neft")) return "neft";
  if (v.includes("rtgs")) return "rtgs";
  if (v.includes("imps")) return "imps";
  if (v.includes("cheque")) return "cheque";
  if (v === "bank" || v.includes("bank")) return "bank";
  if (PAY_MODES.includes(v)) return v;
  const slug = v.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 32);
  if (/^[a-z][a-z0-9_]{0,31}$/.test(slug)) return slug;
  return "cash";
}

function day(value) {
  if (!value || value === "Today") return new Date().toISOString().slice(0, 10);
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const match = text.match(/^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/);
  if (!match) return new Date().toISOString().slice(0, 10);
  const year = match[3].length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  return `${year}-${match[2]}-${match[1]}`;
}

function optionalDay(value) {
  if (!value) return null;
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function deskText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function deskAddress(basic) {
  const line = deskText(basic?.address);
  const place = [deskText(basic?.city), deskText(basic?.state)].filter(Boolean).join(", ");
  const tail = [place, deskText(basic?.pincode)].filter(Boolean).join(" - ");
  if (!tail) return line;
  if (!line) return tail;
  return `${line}, ${tail}`;
}

async function applyOutletFromDesk(pool, outlet, desk, bad) {
  const basic = desk?.basic && typeof desk.basic === "object" ? desk.basic : {};
  const invoice = desk?.invoice && typeof desk.invoice === "object" ? desk.invoice : {};
  const name = deskText(basic.outletName);
  const code = deskText(basic.code);
  const phone = deskText(basic.phone) || deskText(invoice.phone);
  const address = deskAddress(basic) || deskText(invoice.address);
  const gstin = deskText(invoice.gstin);
  if (code && code !== outlet.code) {
    const taken = await pool.query(
      `SELECT id FROM outlets WHERE settings_id = $1 AND code = $2 AND id <> $3 LIMIT 1`,
      [outlet.settings_id, code, outlet.id],
    );
    if (taken.rows.length) throw bad("That outlet code is already used.");
  }
  if (name || code || phone || address || gstin) {
    await pool.query(
      `UPDATE outlets SET
         name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
         code = CASE WHEN $3 <> '' THEN $3 ELSE code END,
         phone = CASE WHEN $4 <> '' THEN $4 ELSE phone END,
         address = CASE WHEN $5 <> '' THEN $5 ELSE address END,
         gstin = CASE WHEN $6 <> '' THEN $6 ELSE gstin END
       WHERE id = $1`,
      [outlet.id, name, code, phone, address, gstin],
    );
  }
  const dealerName = deskText(basic.dealerName);
  const email = deskText(basic.email);
  if (dealerName || email) {
    await pool.query(
      `UPDATE users SET
         name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
         email = CASE WHEN $3 <> '' THEN $3 ELSE email END
       WHERE settings_id = $1 AND role = 'owner'`,
      [outlet.settings_id, dealerName, email],
    );
  }
}

export function registerWrites(app, { pool, wrap, bad, assertOutlet }) {
  async function log(user, outletId, action, detail, targetTable, targetId) {
    await pool.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [outletId, user.id, action, detail ?? null, targetTable ?? null, targetId ?? null],
    );
  }

  async function takeEmployeeCode(settingsId, code, exceptId) {
    const value = String(code ?? "").trim();
    if (!value) return null;
    const taken = await pool.query(
      `SELECT id FROM users
       WHERE settings_id = $1
         AND lower(employee_code) = lower($2)
         AND ($3::uuid IS NULL OR id <> $3)
       LIMIT 1`,
      [settingsId, value, exceptId ?? null],
    );
    if (taken.rows.length) throw bad("That employee ID is already used.");
    return value;
  }


  async function rememberPartyVehicle(client, partyId, vehicle) {
    const name = String(vehicle ?? "").trim().slice(0, 40);
    if (!partyId || !name) return;
    const found = await client.query(`SELECT role, vehicle, profile FROM users WHERE id = $1`, [partyId]);
    const row = found.rows[0];
    if (!row || row.role !== "credit_customer") return;
    const profile = row.profile && typeof row.profile === "object" && !Array.isArray(row.profile) ? { ...row.profile } : {};
    const listed = Array.isArray(profile.vehicles)
      ? profile.vehicles.map((item) => String(item ?? "").trim()).filter(Boolean)
      : [];
    if (row.vehicle && !listed.some((item) => item.toLowerCase() === String(row.vehicle).toLowerCase())) {
      listed.unshift(String(row.vehicle).trim());
    }
    if (!listed.some((item) => item.toLowerCase() === name.toLowerCase())) listed.push(name);
    profile.vehicles = listed;
    await client.query(
      `UPDATE users
         SET vehicle = COALESCE(NULLIF(vehicle, ''), $2),
             profile = $3::jsonb
       WHERE id = $1`,
      [partyId, name, JSON.stringify(profile)],
    );
  }

  async function partyId(user, outletId, name, explicitId) {
    if (explicitId) return explicitId;
    const label = String(name ?? "").trim();
    if (!label) return null;
    const { rows } = await pool.query(
      `SELECT id FROM users
       WHERE settings_id = $1 AND lower(name) = lower($2)
         AND (outlet_id IS NULL OR outlet_id = $3)
       LIMIT 1`,
      [user.settings_id, label, outletId],
    );
    return rows[0]?.id ?? null;
  }

  async function productId(user, name) {
    const label = String(name ?? "").trim();
    if (!label) return null;
    const fuel = FUEL_NAMES[label.toUpperCase()] ?? label;
    const { rows } = await pool.query(
      `SELECT id FROM products
       WHERE settings_id = $1 AND (lower(name) = lower($2) OR lower(name) = lower($3))
       ORDER BY active DESC, created_at ASC
       LIMIT 1`,
      [user.settings_id, label, fuel],
    );
    return rows[0]?.id ?? null;
  }

  /** Tank stock is KL. Liquid purchase qty is litres (same unit as sales / rate-per-litre). */
  function purchaseStockKl(fuelName, qty) {
    const amount = money(qty);
    const key = String(fuelName ?? "").trim().toLowerCase();
    if (!key || key === "cng" || key.includes("ev")) return amount;
    return amount / 1000;
  }

  async function adjustFuelTank(client, outletId, productId, deltaKl) {
    if (!productId || !deltaKl) return;
    await client.query(
      `UPDATE equipment SET live_qty = GREATEST(0, live_qty + $3)
       WHERE id = (
         SELECT e.id
         FROM equipment e
         JOIN products target ON target.id = $2
         LEFT JOIN products mine ON mine.id = e.product_id
         WHERE e.outlet_id = $1
           AND e.kind = 'tank'
           AND e.active = true
           AND (
             e.product_id = $2
             OR lower(coalesce(mine.name, '')) = lower(target.name)
           )
         ORDER BY (e.product_id = $2) DESC, e.label
         LIMIT 1
       )`,
      [outletId, productId, deltaKl],
    );
  }

  app.post("/api/documents", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const kind = String(req.body?.kind ?? "");
    const allowed = [
      "sale", "quote", "order", "purchase_order", "purchase", "payment", "receipt",
      "transfer", "settlement", "expense", "expense_schedule", "salary", "adjustment", "dsr",
    ];
    if (!allowed.includes(kind)) throw bad("Unknown document kind.");
    const isOpeningCash = kind === "adjustment" && req.body?.category === "opening_cash";
    if (isOpeningCash && !["owner", "manager", "super_admin"].includes(req.user.role)) {
      throw bad("Only the dealer can add opening cash.", 403);
    }
    if (isOpeningCash) {
      const docDate = String(req.body?.docDate ?? "").slice(0, 10);
      const parsedDate = new Date(`${docDate}T00:00:00.000Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(docDate) ||
        !Number.isFinite(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== docDate
      ) {
        throw bad("Choose a valid opening cash date.");
      }
      if (money(req.body?.amount) <= 0) throw bad("Enter an opening cash amount greater than zero.");
    }
    let status = req.body?.status && STATUSES.includes(req.body.status) ? req.body.status : "open";
    const isAdvance = kind === "payment" && req.body?.category === "advance";
    if (kind === "expense" || isAdvance) {
      if (["owner", "manager", "super_admin", "admin", "hr"].includes(req.user.role)) status = "approved";
      else if (req.user.role === "staff") status = "pending";
    }
    const amount = money(req.body?.amount);
    const charges = money(req.body?.charges);
    const net = isOpeningCash ? amount : req.body?.net == null || req.body?.net === "" ? amount : money(req.body.net);
    const mode = payMode(req.body?.mode);
    const userId = await partyId(req.user, outlet.id, req.body?.partyName, req.body?.partyId);
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (req.body?.shiftId) await assertShiftCashiers(client, req.body.shiftId, outlet, bad, true);
      let id;
      let table;
      if (kind === "sale") {
        table = "sales";
        const inserted = await client.query(
          `INSERT INTO sales (
             outlet_id, user_id, shift_id, status, doc_no, doc_date, due_date,
             amount, charges, net, mode, category, reference, vehicle, note, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           RETURNING id`,
          [
            outlet.id, userId, req.body?.shiftId || null, status, req.body?.docNo || null,
            day(req.body?.docDate), optionalDay(req.body?.dueDate), amount, charges, net, mode,
            req.body?.category || null, req.body?.reference || null, req.body?.vehicle || null,
            req.body?.note || null, req.user.id,
          ],
        );
        id = inserted.rows[0].id;
        for (const line of lines) {
          const product = await productId(req.user, line.productName ?? line.description);
          const saleItem = await client.query(
            `INSERT INTO sale_items (sale_id, product_id, equipment_id, description, qty, rate, amount)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
            [id, product, line.equipmentId || null, line.description ?? line.productName ?? null, money(line.qty), money(line.rate), money(line.amount)],
          );
          const sold = product ? await client.query(`SELECT kind, name FROM products WHERE id = $1`, [product]) : { rows: [] };
          if (sold.rows[0]?.kind === "fuel") {
            await adjustFuelTank(client, outlet.id, product, -(money(line.qty) / 1000));
          } else if (product) {
            if (money(line.qty) < 0) throw bad("Sale quantity cannot be negative.");
            if (status === "cancelled") {
              // Mark new cancelled lines as batch-managed for later reactivation.
              await client.query("UPDATE sale_items SET stock_cost=0 WHERE id=$1", [saleItem.rows[0].id]);
            } else {
              await moveShopStock(client, outlet.id, product, -money(line.qty), { saleItemId: saleItem.rows[0].id });
            }
          }
        }
        if (mode === "cash" && req.body?.shiftId) {
          await client.query(`UPDATE shifts SET expected_cash = expected_cash + $2 WHERE id = $1`, [req.body.shiftId, net]);
        }
      } else if (kind === "purchase" || kind === "purchase_order") {
        table = "purchases";
        const inserted = await client.query(
          `INSERT INTO purchases (
             outlet_id, user_id, shift_id, kind, status, doc_no, doc_date, due_date,
             amount, charges, net, mode, category, reference, note, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           RETURNING id`,
          [outlet.id, userId, req.body?.shiftId || null, kind, status, req.body?.docNo || null, day(req.body?.docDate), optionalDay(req.body?.dueDate), amount, charges, net, mode, req.body?.category || null, req.body?.reference || null, req.body?.note || null, req.user.id],
        );
        id = inserted.rows[0].id;
        for (const line of lines) {
          const product = await productId(req.user, line.productName ?? line.description);
          const received = line.qtyReceived == null || line.qtyReceived === "" ? null : money(line.qtyReceived);
          if (kind === "purchase" && Object.prototype.hasOwnProperty.call(line, "sellingPrice")) {
            if (!product) throw bad("Select an existing product to update its purchase and selling prices.");
            for (const [label, value] of [["purchase rate", line.rate], ["selling price", line.sellingPrice]]) {
              if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" ||
                  !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 999999999999.99) {
                throw bad(`Enter a valid ${label}.`);
              }
            }
            await client.query(
              `UPDATE products SET purchase_price = $3, selling_price = $4, price_at = clock_timestamp()
               WHERE id = $1 AND settings_id = $2 AND kind = 'fuel'`,
              [product, outlet.settings_id, Number(line.rate), Number(line.sellingPrice)],
            );
          }
          const purchaseItem = await client.query(
            `INSERT INTO purchase_items (purchase_id, product_id, equipment_id, description, qty, rate, amount, qty_received)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [id, product, line.equipmentId || null, line.description ?? line.productName ?? null, money(line.qty), money(line.rate), money(line.amount), received],
          );
          const stockQty = received ?? (kind === "purchase" ? money(line.qty) : 0);
          const bought = product ? await client.query(`SELECT kind, name FROM products WHERE id = $1`, [product]) : { rows: [] };
          if (product && stockQty && bought.rows[0]?.kind === "fuel") {
            await adjustFuelTank(client, outlet.id, product, purchaseStockKl(bought.rows[0].name, stockQty));
          } else if (product && stockQty) {
            await moveShopStock(client, outlet.id, product, stockQty, {
              purchasePrice: money(line.rate),
              sellingPrice: Object.prototype.hasOwnProperty.call(line, "sellingPrice") ? Number(line.sellingPrice) : null,
              purchaseItemId: purchaseItem.rows[0].id,
            });
          }
        }
      } else if (kind === "expense" || kind === "expense_schedule") {
        table = "expenses";
        const inserted = await client.query(
          `INSERT INTO expenses (
             outlet_id, user_id, shift_id, kind, status, doc_no, doc_date, due_date,
             amount, charges, net, mode, category, note, frequency, next_due,
             reimbursable, deduct_from_shift_cash, created_by, attachment, flag
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           RETURNING id`,
          [
            outlet.id, userId, req.body?.shiftId || null, kind, status, req.body?.docNo || null,
            day(req.body?.docDate), optionalDay(req.body?.dueDate), amount, charges, net, mode,
            req.body?.category || null, req.body?.note || null, req.body?.frequency || null,
            optionalDay(req.body?.nextDue), Boolean(req.body?.reimbursable), Boolean(req.body?.deductFromShiftCash),
            req.user.id, req.body?.attachment || null, req.body?.flag || null,
          ],
        );
        id = inserted.rows[0].id;
      } else if (kind === "transfer" || kind === "settlement" || (kind === "receipt" && req.body?.category === "cash_deposit")) {
        table = "banking";
        const bankKind = kind === "receipt" ? "deposit" : kind;
        const inserted = await client.query(
          `INSERT INTO banking (
             outlet_id, user_id, shift_id, kind, status, doc_no, doc_date,
             amount, charges, net, mode, category, reference, note, created_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           RETURNING id`,
          [
            outlet.id, userId, req.body?.shiftId || null, bankKind, status, req.body?.docNo || null,
            day(req.body?.docDate), amount, charges, net, mode,
            kind === "receipt" ? "cash_deposit" : req.body?.category || null,
            req.body?.reference || null, req.body?.note || null, req.user.id,
          ],
        );
        id = inserted.rows[0].id;
      } else {
        table = "documents";
        const docKind = ["quote", "order", "payment", "receipt", "salary", "adjustment", "dsr"].includes(kind) ? kind : "adjustment";
        const inserted = await client.query(
          `INSERT INTO documents (
             outlet_id, user_id, shift_id, kind, status, doc_no, doc_date, due_date,
             amount, charges, net, mode, category, reference, vehicle, note,
             frequency, next_due, reimbursable, created_by
           ) VALUES ($1,$2,$3,$4::document_kind,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           RETURNING id`,
          [
            outlet.id, userId, req.body?.shiftId || null, docKind, status, req.body?.docNo || null,
            day(req.body?.docDate), optionalDay(req.body?.dueDate), amount, charges, net, mode,
            req.body?.category || null, req.body?.reference || null, req.body?.vehicle || null,
            req.body?.note || null, req.body?.frequency || null, optionalDay(req.body?.nextDue),
            Boolean(req.body?.reimbursable), req.user.id,
          ],
        );
        id = inserted.rows[0].id;
        for (const line of lines) {
          const product = await productId(req.user, line.productName ?? line.description);
          await client.query(
            `INSERT INTO document_items (document_id, product_id, equipment_id, description, qty, rate, amount, qty_received)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [id, product, line.equipmentId || null, line.description ?? line.productName ?? null, money(line.qty), money(line.rate), money(line.amount), line.qtyReceived == null ? null : money(line.qtyReceived)],
          );
          if (product && line.stockQty) {
            await moveShopStock(client, outlet.id, product, money(line.stockQty));
          }
        }
      }
      if (kind === "expense" && req.body?.shiftId && (mode === "cash" || req.body?.deductFromShiftCash) && status !== "rejected") {
        await client.query(
          `UPDATE shifts SET expected_cash = expected_cash - $2 WHERE id = $1`,
          [req.body.shiftId, net],
        );
      }
      if (kind === "sale" && mode === "credit" && userId && req.body?.vehicle) {
        await rememberPartyVehicle(client, userId, req.body.vehicle);
      }
      await client.query(
        `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [outlet.id, req.user.id, "created", req.body?.note || `${kind} ${amount}`, table, id],
      );
      await client.query("COMMIT");
      res.status(201).json({ id, kind });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  app.put("/api/cash-drawer-count", wrap(async (req, res) => {
    if (!["owner", "manager", "super_admin"].includes(req.user.role)) {
      throw bad("Only the dealer can update drawer denominations.", 403);
    }
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const docDate = String(req.body?.date ?? "").slice(0, 10);
    const parsedDate = new Date(`${docDate}T00:00:00.000Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(docDate) ||
      !Number.isFinite(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== docDate
    ) {
      throw bad("Choose a valid drawer count date.");
    }
    const source = req.body?.counts && typeof req.body.counts === "object" && !Array.isArray(req.body.counts)
      ? req.body.counts
      : {};
    const counts = {};
    let amount = 0;
    for (const denomination of [10, 20, 50, 100, 200, 500]) {
      const value = source[String(denomination)];
      const quantity = value == null || value === "" ? 0 : Number(value);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) {
        throw bad(`Enter a valid quantity for ₹${denomination}.`);
      }
      counts[String(denomination)] = quantity;
      amount += denomination * quantity;
    }
    const coinDenoms = [
      { key: "1", value: 1, label: "₹1 coin" },
      { key: "2", value: 2, label: "₹2 coin" },
      { key: "5", value: 5, label: "₹5 coin" },
      { key: "c10", value: 10, label: "₹10 coin" },
    ];
    let coinTotal = 0;
    let hasCoinCounts = false;
    for (const { key, value, label } of coinDenoms) {
      const raw = source[key];
      const quantity = raw == null || raw === "" ? 0 : Number(raw);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 100000) {
        throw bad(`Enter a valid quantity for ${label}.`);
      }
      counts[key] = quantity;
      if (quantity > 0) hasCoinCounts = true;
      coinTotal += value * quantity;
    }
    if (hasCoinCounts || source.coins == null || source.coins === "") {
      counts.coins = round2(coinTotal);
    } else {
      const coins = Number(source.coins);
      if (!Number.isFinite(coins) || coins < 0) throw bad("Enter a valid amount for coins.");
      counts.coins = round2(coins);
    }
    amount = round2(amount + counts.coins);
    const note = JSON.stringify(counts);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [outlet.id, docDate],
      );
      const existing = await client.query(
        `SELECT id FROM documents
         WHERE outlet_id = $1 AND kind = 'adjustment'
           AND category = 'drawer_cash_count' AND doc_date = $2
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [outlet.id, docDate],
      );
      let id;
      if (existing.rows[0]) {
        id = existing.rows[0].id;
        await client.query(
          `UPDATE documents
           SET amount = $2, net = $2, note = $3, created_by = $4
           WHERE id = $1`,
          [id, amount, note, req.user.id],
        );
      } else {
        const inserted = await client.query(
          `INSERT INTO documents (
             outlet_id, kind, status, doc_date, amount, net, mode, category, note, created_by
           ) VALUES ($1, 'adjustment', 'approved', $2, $3, $3, 'cash', 'drawer_cash_count', $4, $5)
           RETURNING id`,
          [outlet.id, docDate, amount, note, req.user.id],
        );
        id = inserted.rows[0].id;
      }
      await client.query(
        `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
         VALUES ($1, $2, 'updated', $3, 'documents', $4)`,
        [outlet.id, req.user.id, `Drawer count for ${docDate}`, id],
      );
      await client.query("COMMIT");
      res.json({ id, date: docDate, amount, counts });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  app.patch("/api/documents/:id", wrap(async (req, res) => {
    const status = req.body?.status;
    if (status && !STATUSES.includes(status)) throw bad("Unknown status.");
    const tables = ["sales", "purchases", "expenses", "banking", "documents"];
    for (const table of tables) {
      const found = await pool.query(`SELECT id, outlet_id, shift_id FROM ${table} WHERE id = $1`, [req.params.id]);
      const row = found.rows[0];
      if (!row) continue;
      const outlet = await assertOutlet(pool, req.user, row.outlet_id);
      if (row.shift_id) await assertShiftCashiers(pool, row.shift_id, outlet, bad);
      if (table === "documents") {
        const document = await pool.query(
          `SELECT 1 FROM documents WHERE id = $1 AND kind = 'adjustment' AND category = 'opening_cash'`,
          [row.id],
        );
        if (document.rows.length && !["owner", "manager", "super_admin"].includes(req.user.role)) {
          throw bad("Only the dealer can edit opening cash.", 403);
        }
      }
      if (table === "purchases" && req.body?.line) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const sets = [];
          const params = [row.id];
          const put = (column, value) => {
            params.push(value);
            sets.push(`${column} = $${params.length}`);
          };
          if (Object.prototype.hasOwnProperty.call(req.body, "reference")) put("reference", String(req.body.reference ?? "").trim() || null);
          if (Object.prototype.hasOwnProperty.call(req.body, "docNo")) put("doc_no", String(req.body.docNo ?? "").trim() || null);
          if (req.body.amount != null && req.body.amount !== "") {
            const total = money(req.body.amount);
            put("amount", total);
            put("net", total);
          }
          if (Object.prototype.hasOwnProperty.call(req.body, "dueDate")) put("due_date", optionalDay(req.body.dueDate));
          if (Object.prototype.hasOwnProperty.call(req.body, "docDate")) put("doc_date", day(req.body.docDate));
          if (Object.prototype.hasOwnProperty.call(req.body, "note")) put("note", String(req.body.note ?? "").trim() || null);
          if (status) {
            put("status", status);
            put("decided_by", req.user.id);
          }
          if (sets.length) await client.query(`UPDATE purchases SET ${sets.join(", ")} WHERE id = $1`, params);
          const line = req.body.line;
          const item = await client.query(
            `SELECT i.id, i.product_id, i.qty, i.qty_received, pr.kind, pr.name
             FROM purchase_items i
             LEFT JOIN products pr ON pr.id = i.product_id
             WHERE i.purchase_id = $1
             ORDER BY i.id
             LIMIT 1`,
            [row.id],
          );
          if (item.rows[0]) {
            const before = item.rows[0];
            const beforeQty = before.qty_received == null ? money(before.qty) : money(before.qty_received);
            const product = line.description ? await productId(req.user, line.description) : null;
            await client.query(
              `UPDATE purchase_items
               SET description = COALESCE($2, description),
                   product_id = COALESCE($3, product_id),
                   qty = COALESCE($4, qty),
                   rate = COALESCE($5, rate),
                   amount = COALESCE($6, amount),
                   qty_received = COALESCE($7, qty_received)
               WHERE id = $1`,
              [
                before.id,
                line.description == null || line.description === "" ? null : String(line.description),
                product,
                line.qty == null || line.qty === "" ? null : money(line.qty),
                line.rate == null || line.rate === "" ? null : money(line.rate),
                line.amount == null || line.amount === "" ? null : money(line.amount),
                line.qtyReceived == null || line.qtyReceived === "" ? null : money(line.qtyReceived),
              ],
            );
            const after = await client.query(
              `SELECT i.product_id, i.qty, i.qty_received, pr.kind, pr.name
               FROM purchase_items i
               LEFT JOIN products pr ON pr.id = i.product_id
               WHERE i.id = $1`,
              [before.id],
            );
            const next = after.rows[0] ?? before;
            const afterQty = next.qty_received == null ? money(next.qty) : money(next.qty_received);
            // Reverse the stock that was booked on create, then apply the edited line.
            // Without this, delete reverses the edited qty/product and desyncs tanks (and can hit the wrong fuel).
            if (before.product_id && beforeQty) {
              if (before.kind === "fuel") {
                await adjustFuelTank(client, outlet.id, before.product_id, -purchaseStockKl(before.name, beforeQty));
              } else {
                await moveShopStock(client, outlet.id, before.product_id, -beforeQty, { restore: true });
              }
            }
            if (next.product_id && afterQty) {
              if (next.kind === "fuel") {
                await adjustFuelTank(client, outlet.id, next.product_id, purchaseStockKl(next.name, afterQty));
              } else {
                await moveShopStock(client, outlet.id, next.product_id, afterQty, {
                  purchasePrice: line.rate == null || line.rate === "" ? null : money(line.rate),
                  purchaseItemId: before.id,
                });
              }
            }
          }
          await client.query(
            `INSERT INTO activity (outlet_id,actor_id,action,detail,target_table,target_id) VALUES($1,$2,'updated',$3,$4,$5)`,
            [row.outlet_id,req.user.id,`purchases ${status ?? "edited"}`,table,row.id],
          );
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          if (error.code === "P0001") error.status = 400;
          throw error;
        } finally { client.release(); }
        res.json({ id: row.id, status: status ?? null });
        return;
      }
      if (table === "expenses") {
        const sets = [];
        const params = [row.id];
        const put = (column, value) => {
          params.push(value);
          sets.push(`${column} = $${params.length}`);
        };
        if (req.body?.amount != null && req.body.amount !== "") {
          const total = money(req.body.amount);
          put("amount", total);
          put("net", total);
        }
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "note")) put("note", String(req.body.note ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "mode")) put("mode", payMode(req.body.mode));
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "category")) put("category", String(req.body.category ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "attachment")) put("attachment", String(req.body.attachment ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "flag")) put("flag", String(req.body.flag ?? "").trim() || null);
        if (status) {
          put("status", status);
          put("decided_by", req.user.id);
        }
        if (sets.length) await pool.query(`UPDATE expenses SET ${sets.join(", ")} WHERE id = $1`, params);
        await log(req.user, row.outlet_id, "updated", `expenses ${status ?? "edited"}`, table, row.id);
        res.json({ id: row.id, status: status ?? null });
        return;
      }
      if (table === "banking") {
        const sets = [];
        const params = [row.id];
        const put = (column, value) => {
          params.push(value);
          sets.push(`${column} = $${params.length}`);
        };
        if (req.body?.amount != null && req.body.amount !== "") put("amount", money(req.body.amount));
        if (req.body?.charges != null && req.body.charges !== "") put("charges", money(req.body.charges));
        if (req.body?.net != null && req.body.net !== "") put("net", money(req.body.net));
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "note")) put("note", String(req.body.note ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "reference")) put("reference", String(req.body.reference ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "docNo")) put("doc_no", String(req.body.docNo ?? "").trim() || null);
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "mode")) put("mode", payMode(req.body.mode));
        if (status) put("status", status);
        if (sets.length) await pool.query(`UPDATE banking SET ${sets.join(", ")} WHERE id = $1`, params);
        await log(req.user, row.outlet_id, "updated", `banking ${status ?? "edited"}`, table, row.id);
        res.json({ id: row.id, status: status ?? null });
        return;
      }
      if (table === "documents" && Array.isArray(req.body?.lines)) {
        const kindRow = await pool.query(`SELECT kind FROM documents WHERE id = $1`, [row.id]);
        if (kindRow.rows[0]?.kind === "salary") {
          if (!["owner", "manager", "super_admin"].includes(req.user.role)) throw bad("Only the dealer can edit payroll.", 403);
          const amount = money(req.body?.amount);
          const net = req.body?.net == null || req.body?.net === "" ? amount : money(req.body.net);
          if (!(amount > 0)) throw bad("Enter basic pay.");
          if (net < 0) throw bad("Deductions are higher than pay.");
          await pool.query(
            `UPDATE documents SET amount = $2, net = $3, note = COALESCE($4, note) WHERE id = $1`,
            [row.id, net, net, String(req.body?.note ?? "").trim() || null],
          );
          await pool.query(`DELETE FROM document_items WHERE document_id = $1`, [row.id]);
          for (const line of req.body.lines) {
            await pool.query(
              `INSERT INTO document_items (document_id, description, qty, rate, amount)
               VALUES ($1, $2, $3, 0, $4)`,
              [row.id, line.description ?? null, money(line.qty), money(line.amount)],
            );
          }
          await log(req.user, row.outlet_id, "updated", "Edited payroll", "documents", row.id);
          res.json({ id: row.id });
          return;
        }
      }
      if (table === "sales" && Object.prototype.hasOwnProperty.call(req.body ?? {}, "docNo")) {
        const docNo = String(req.body.docNo ?? "").trim() || null;
        await pool.query(`UPDATE sales SET doc_no = $2 WHERE id = $1`, [row.id, docNo]);
        await log(req.user, row.outlet_id, "updated", `invoice ${docNo ?? ""}`.trim(), table, row.id);
        res.json({ id: row.id, docNo });
        return;
      }
      if (table === "documents" && Object.prototype.hasOwnProperty.call(req.body ?? {}, "note")) {
        await pool.query(`UPDATE documents SET note = $2 WHERE id = $1`, [row.id, String(req.body.note ?? "")]);
      }
      if (status) {
        const decided = table === "expenses" || table === "purchases" ? ", decided_by = $3" : "";
        await pool.query(
          `UPDATE ${table} SET status = $2${decided} WHERE id = $1`,
          decided ? [row.id, status, req.user.id] : [row.id, status],
        );
      }
      await log(req.user, row.outlet_id, "updated", `${table} ${status ?? "saved"}`, table, row.id);
      res.json({ id: row.id, status: status ?? null });
      return;
    }
    throw bad("Document not found.", 404);
  }));

  app.delete("/api/documents/:id", wrap(async (req, res) => {
    const reason = String(req.body?.reason ?? "").trim();
    if (!reason) throw bad("A reason is required to delete.");
    const targets = [
      ["sales", "sale_items", "sale_id"],
      ["purchases", "purchase_items", "purchase_id"],
      ["documents", "document_items", "document_id"],
      ["expenses", null, null],
      ["banking", null, null],
    ];
    for (const [table, child, fk] of targets) {
      const found = await pool.query(`SELECT id, outlet_id, shift_id FROM ${table} WHERE id = $1`, [req.params.id]);
      const row = found.rows[0];
      if (!row) continue;
      const outlet = await assertOutlet(pool, req.user, row.outlet_id);
      if (row.shift_id) await assertLinkedShiftDsrEditable(pool, row.shift_id, outlet.id, bad);
      if (table === "documents") {
        const document = await pool.query(
          `SELECT 1 FROM documents WHERE id = $1 AND kind = 'adjustment' AND category = 'opening_cash'`,
          [row.id],
        );
        if (document.rows.length && !["owner", "manager", "super_admin"].includes(req.user.role)) {
          throw bad("Only the dealer can delete opening cash.", 403);
        }
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (table === "purchases") {
          const items = await client.query(
            `SELECT i.product_id, i.qty, i.qty_received, pr.kind, pr.name
             FROM purchase_items i
             LEFT JOIN products pr ON pr.id = i.product_id
             WHERE i.purchase_id = $1`,
            [row.id],
          );
          for (const item of items.rows) {
            const stockQty = item.qty_received == null ? money(item.qty) : money(item.qty_received);
            if (!item.product_id || !stockQty) continue;
            if (item.kind === "fuel") {
              await adjustFuelTank(client, outlet.id, item.product_id, -purchaseStockKl(item.name, stockQty));
            } else {
              await moveShopStock(client, outlet.id, item.product_id, -stockQty, { restore: true });
            }
          }
        } else if (table === "sales") {
          const items = await client.query(
            `SELECT i.id AS sale_item_id, i.product_id, i.qty, pr.kind
             FROM sale_items i
             LEFT JOIN products pr ON pr.id = i.product_id
             WHERE i.sale_id = $1`,
            [row.id],
          );
          const sale = await client.query(`SELECT status FROM sales WHERE id = $1`, [row.id]);
          if (sale.rows[0]?.status !== "cancelled") {
            for (const item of items.rows) {
              const qty = money(item.qty);
              if (!item.product_id || !qty) continue;
              if (item.kind === "fuel") {
                await adjustFuelTank(client, outlet.id, item.product_id, qty / 1000);
              } else {
                await moveShopStock(client, outlet.id, item.product_id, qty, { saleItemId: item.sale_item_id, restore: true });
              }
            }
          }
        }
        if (child) await client.query(`DELETE FROM ${child} WHERE ${fk} = $1`, [row.id]);
        await client.query(`DELETE FROM ${table} WHERE id = $1`, [row.id]);
        await client.query(
          `INSERT INTO activity (outlet_id,actor_id,action,detail,target_table,target_id) VALUES($1,$2,'deleted',$3,$4,$5)`,
          [row.outlet_id,req.user.id,reason,table,row.id],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        if (error.code === "P0001") error.status = 400;
        throw error;
      } finally { client.release(); }
      res.json({ id: row.id, deleted: true });
      return;
    }
    throw bad("Document not found.", 404);
  }));

  app.post("/api/payroll/process", wrap(async (req, res) => {
    if (!["owner", "manager", "super_admin", "admin", "hr"].includes(req.user.role)) throw bad("Only the dealer can process payroll.", 403);
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
    if (!ids.length) throw bad("Nothing to send.");
    const { rows } = await pool.query(
      `UPDATE documents
       SET status = 'sent', decided_by = $2
       WHERE outlet_id = $1
         AND kind = 'salary'
         AND status <> 'sent'
         AND id = ANY($3::uuid[])
       RETURNING id`,
      [outlet.id, req.user.id, ids],
    );
    await log(req.user, outlet.id, "updated", `Sent ${rows.length} payroll${rows.length === 1 ? "" : "s"}`, "documents", rows[0]?.id ?? null);
    res.json({ count: rows.length });
  }));

  function blank(value) {
    const text = String(value ?? "").trim();
    if (!text) return null;
    if (/^(optional|email|gstin|notes|mobile|name|address)$/i.test(text)) return null;
    return text;
  }

  app.post("/api/parties", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const name = String(req.body?.name ?? "").trim();
    if (!name) throw bad("Name is required.");
    const role = req.body?.role ?? "credit_customer";
    const roles = ["manager", "staff", "hr", "employee", "credit_customer", "supplier", "bank", "provider"];
    if (!roles.includes(role)) throw bad("Unknown role.");
    const phone = blank(req.body?.phone);
    const digits = (phone ?? "").replace(/\D/g, "");
    if (role === "credit_customer" && digits.length < 10) throw bad("Enter a 10-digit mobile.");
    let staffType = null;
    let passwordHash = null;
    let designation = blank(req.body?.designation);
    if (role === "staff" || role === "manager" || role === "hr" || role === "employee") {
      // Attendance tenants manage their own workforce; pump desks stay owner/super_admin only.
      if (!["owner", "super_admin", "admin", "hr"].includes(req.user.role)) throw bad("You cannot add staff.", 403);
      if (role === "hr" && !["owner", "super_admin", "admin"].includes(req.user.role)) throw bad("Only an admin can add HR.", 403);
      if (!digits) throw bad("Mobile is required.");
      const password = String(req.body?.password ?? "");
      if (password.length < 4) throw bad("Password must be at least 4 characters.");
      if (role === "staff") {
        staffType = String(req.body?.staffType ?? "");
        if (!STAFF_TYPES.includes(staffType)) throw bad("Pick a staff type.");
      }
      passwordHash = await bcrypt.hash(password, 10);
      if (!designation) {
        designation = role === "manager" ? "Manager" : role === "hr" ? "HR" : role === "employee" ? "Employee" : STAFF_LABEL[staffType];
      }
    }
    if (digits) {
      const taken = await pool.query(
        `SELECT id FROM users
         WHERE settings_id = $2
           AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1
           AND active = true
           AND role = ANY($3::user_role[])`,
        [digits, outlet.settings_id, ["super_admin", "owner", "manager", "staff", "credit_customer", "auditor", "accounts_auditor", "admin", "hr", "employee"]],
      );
      if (taken.rows.length) throw bad("That mobile is already in use.");
    }
    const employeeCode = await takeEmployeeCode(outlet.settings_id, req.body?.employeeCode);
    const gstin = blank(req.body?.gstin);
    let id;
    try {
      const { rows } = await pool.query(
        `INSERT INTO users (
           settings_id, outlet_id, role, name, phone, alt_phone, email, address, gstin,
           customer_type, vehicle, credit_limit, credit_period_days, credit_status, designation,
           staff_type, password_hash, bank_name, account_no, employee_code, profile
         ) VALUES (
           $1,$2,$3::user_role,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'clear',$14,
           $15::staff_type,$16,$17,$18,$19,'{}'::jsonb
         )
         RETURNING id`,
        [
          outlet.settings_id, outlet.id, role, name, phone, blank(req.body?.altPhone),
          blank(req.body?.email), blank(req.body?.address), gstin, blank(req.body?.customerType),
          blank(req.body?.vehicle), req.body?.creditLimit == null || req.body?.creditLimit === "" ? null : money(req.body.creditLimit),
          req.body?.creditPeriodDays == null || req.body?.creditPeriodDays === "" ? null : Number(String(req.body.creditPeriodDays).replace(/\D/g, "")) || null,
          designation, staffType, passwordHash, blank(req.body?.bankName), blank(req.body?.accountNo),
          employeeCode,
        ],
      );
      id = rows[0].id;
    } catch (error) {
      if (error.code === "23505") {
        throw bad("That mobile is already in use.");
      }
      throw error;
    }
    if (req.body?.profile && typeof req.body.profile === "object" && !Array.isArray(req.body.profile)) {
      await pool.query(`UPDATE users SET profile = $2::jsonb WHERE id = $1`, [id, JSON.stringify(req.body.profile)]);
    }
    await log(req.user, outlet.id, "created", name, "users", id);
    res.status(201).json({ id, canSignIn: role === "staff" || role === "manager" || role === "hr" || role === "employee" });
  }));

  app.patch("/api/parties/:id", wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, outlet_id, settings_id, role FROM users WHERE id = $1 AND ($2::uuid IS NULL OR settings_id = $2)`,
      [req.params.id, req.user.role === "super_admin" ? null : req.user.settings_id],
    );
    const row = rows[0];
    if (!row) throw bad("Party not found.", 404);
    if (row.outlet_id) await assertOutlet(pool, req.user, row.outlet_id);
    const touchesCode = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "employeeCode");
    let employeeCode = null;
    if (touchesCode) {
      if (!["owner", "super_admin", "manager"].includes(req.user.role)) throw bad("You cannot edit the employee ID.", 403);
      if (!["staff", "manager"].includes(row.role)) throw bad("Employee ID is for staff.");
      employeeCode = await takeEmployeeCode(row.settings_id, req.body.employeeCode, row.id);
    }
    const body = req.body ?? {};
    const touchesProfile = ["name", "phone", "altPhone", "email", "address", "active", "designation", "staffType", "bankName", "accountNo"].some((key) =>
      Object.prototype.hasOwnProperty.call(body, key),
    );
    if (touchesProfile) {
      if (row.role === "credit_customer") {
        if (!["owner", "super_admin", "manager"].includes(req.user.role)) throw bad("You cannot edit this customer.", 403);
      } else if (!["owner", "super_admin"].includes(req.user.role)) {
        throw bad("You cannot edit staff.", 403);
      }
      const name = String(body.name ?? "").trim();
      if (Object.prototype.hasOwnProperty.call(body, "name") && !name) throw bad("Name is required.");
      if (Object.prototype.hasOwnProperty.call(body, "phone")) {
        const digits = String(body.phone ?? "").replace(/\D/g, "");
        if (!digits) throw bad("Mobile is required.");
        const taken = await pool.query(
          `SELECT id FROM users
           WHERE regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $1
             AND active = true
             AND id <> $2
             AND role = ANY($3::user_role[])`,
          [digits, row.id, ["super_admin", "owner", "manager", "staff", "credit_customer", "auditor", "accounts_auditor", "admin", "hr", "employee"]],
        );
        if (taken.rows.length) throw bad("That mobile is already in use.");
      }
      let staffType = null;
      if (Object.prototype.hasOwnProperty.call(body, "staffType")) {
        staffType = String(body.staffType ?? "").trim();
        if (staffType && !STAFF_TYPES.includes(staffType)) throw bad("Pick a staff type.");
        const nextRole = body.role === "manager" || body.role === "staff" ? body.role : row.role;
        if (nextRole === "staff" && !staffType) throw bad("Pick a staff type.");
      }
      await pool.query(
        `UPDATE users SET
           name = CASE WHEN $2 THEN $3 ELSE name END,
           phone = CASE WHEN $4 THEN $5 ELSE phone END,
           email = CASE WHEN $6 THEN $7 ELSE email END,
           address = CASE WHEN $8 THEN $9 ELSE address END,
           active = CASE WHEN $10 THEN $11 ELSE active END,
           designation = CASE WHEN $12 THEN $13 ELSE designation END,
           staff_type = CASE WHEN $14 THEN $15::staff_type ELSE staff_type END,
           role = CASE WHEN $16 THEN $17::user_role ELSE role END,
           alt_phone = CASE WHEN $18 THEN $19 ELSE alt_phone END,
           bank_name = CASE WHEN $20 THEN $21 ELSE bank_name END,
           account_no = CASE WHEN $22 THEN $23 ELSE account_no END
         WHERE id = $1`,
        [
          row.id,
          Object.prototype.hasOwnProperty.call(body, "name"),
          name,
          Object.prototype.hasOwnProperty.call(body, "phone"),
          String(body.phone ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "email"),
          String(body.email ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "address"),
          String(body.address ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "active"),
          body.active !== false,
          Object.prototype.hasOwnProperty.call(body, "designation"),
          String(body.designation ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "staffType"),
          staffType || null,
          body.role === "manager" || body.role === "staff",
          body.role === "manager" ? "manager" : "staff",
          Object.prototype.hasOwnProperty.call(body, "altPhone"),
          String(body.altPhone ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "bankName"),
          String(body.bankName ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "accountNo"),
          String(body.accountNo ?? "").trim() || null,
        ],
      );
    }

    if (row.role === "credit_customer") {
      const creditKeys = ["customerType", "gstin", "creditLimit", "creditPeriodDays", "vehicle", "vehicles"];
      const touchesCredit = creditKeys.some((key) => Object.prototype.hasOwnProperty.call(body, key));
      if (touchesCredit) {
        if (!["owner", "super_admin", "manager"].includes(req.user.role)) throw bad("You cannot edit this customer.", 403);
        const vehicles = Array.isArray(body.vehicles)
          ? [...new Set(body.vehicles.map((item) => String(item ?? "").trim()).filter(Boolean))]
          : null;
        const profilePatch = vehicles ? { vehicles } : null;
        const period = Object.prototype.hasOwnProperty.call(body, "creditPeriodDays")
          ? (body.creditPeriodDays == null || body.creditPeriodDays === ""
            ? null
            : Number(String(body.creditPeriodDays).replace(/\D/g, "")) || null)
          : null;
        await pool.query(
          `UPDATE users SET
             gstin = CASE WHEN $2 THEN $3 ELSE gstin END,
             customer_type = CASE WHEN $4 THEN $5 ELSE customer_type END,
             credit_limit = CASE WHEN $6 THEN $7 ELSE credit_limit END,
             credit_period_days = CASE WHEN $8 THEN $9 ELSE credit_period_days END,
             vehicle = CASE WHEN $10 THEN $11 ELSE vehicle END,
             profile = CASE WHEN $12 THEN COALESCE(profile, '{}'::jsonb) || $13::jsonb ELSE profile END
           WHERE id = $1`,
          [
            row.id,
            Object.prototype.hasOwnProperty.call(body, "gstin"),
            String(body.gstin ?? "").trim() || null,
            Object.prototype.hasOwnProperty.call(body, "customerType"),
            String(body.customerType ?? "").trim() || null,
            Object.prototype.hasOwnProperty.call(body, "creditLimit"),
            body.creditLimit == null || body.creditLimit === "" ? null : money(body.creditLimit),
            Object.prototype.hasOwnProperty.call(body, "creditPeriodDays"),
            period,
            Object.prototype.hasOwnProperty.call(body, "vehicle") || vehicles != null,
            vehicles?.[0] ?? (Object.prototype.hasOwnProperty.call(body, "vehicle") ? String(body.vehicle ?? "").trim() || null : null),
            Boolean(profilePatch),
            profilePatch ? JSON.stringify(profilePatch) : null,
          ],
        );
      }
    }

    if (req.body?.profile && typeof req.body.profile === "object" && !Array.isArray(req.body.profile)) {
      if (!["owner", "super_admin", "manager", "admin", "hr"].includes(req.user.role)) throw bad("You cannot edit this profile.", 403);
      await pool.query(
        `UPDATE users SET profile = COALESCE(profile, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
        [row.id, JSON.stringify(req.body.profile)],
      );
    }
    await pool.query(
      `UPDATE users SET
         permission_grants = COALESCE($2::text[], permission_grants),
         permission_revokes = COALESCE($3::text[], permission_revokes),
         manager_can_assign = COALESCE($4, manager_can_assign),
         employee_code = CASE WHEN $5 THEN $6 ELSE employee_code END
       WHERE id = $1`,
      [
        row.id,
        Array.isArray(req.body?.permissionGrants) ? req.body.permissionGrants : null,
        Array.isArray(req.body?.permissionRevokes) ? req.body.permissionRevokes : null,
        req.body?.managerCanAssign == null ? null : Boolean(req.body.managerCanAssign),
        touchesCode,
        employeeCode,
      ],
    );
    const removing = body.active === false;
    await log(
      req.user,
      row.outlet_id,
      touchesProfile || (touchesCode && !Array.isArray(req.body?.permissionGrants)) ? "updated" : "permission",
      removing
        ? (body.detail || "Staff removed")
        : touchesProfile
          ? (body.detail || "Staff updated")
          : touchesCode && !Array.isArray(req.body?.permissionGrants)
            ? `Employee ID ${employeeCode || "cleared"}`
            : (req.body?.detail || "Permissions updated"),
      "users",
      row.id,
    );
    res.json({ id: row.id });
  }));



  app.get("/api/parties/:id/vehicles", wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, outlet_id, settings_id, role, vehicle, profile
         FROM users
        WHERE id = $1 AND ($2::uuid IS NULL OR settings_id = $2)`,
      [req.params.id, req.user.role === "super_admin" ? null : req.user.settings_id],
    );
    const row = rows[0];
    if (!row) throw bad("Party not found.", 404);
    if (row.role !== "credit_customer") throw bad("Vehicles belong on credit customers.");
    if (row.outlet_id) await assertOutlet(pool, req.user, row.outlet_id);
    const profile = row.profile && typeof row.profile === "object" && !Array.isArray(row.profile) ? row.profile : {};
    const listed = [];
    const seen = new Set();
    function push(value) {
      const name = String(value ?? "").trim().slice(0, 40);
      if (!name) return;
      const key = name.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      listed.push(name);
    }
    if (Array.isArray(profile.vehicles)) for (const item of profile.vehicles) push(item);
    push(row.vehicle);
    const sales = await pool.query(
      `SELECT DISTINCT TRIM(vehicle) AS vehicle
         FROM sales
        WHERE user_id = $1
          AND vehicle IS NOT NULL
          AND TRIM(vehicle) <> ''
        ORDER BY 1`,
      [row.id],
    );
    for (const item of sales.rows) push(item.vehicle);
    const docs = await pool.query(
      `SELECT DISTINCT TRIM(vehicle) AS vehicle
         FROM documents
        WHERE user_id = $1
          AND vehicle IS NOT NULL
          AND TRIM(vehicle) <> ''
        ORDER BY 1`,
      [row.id],
    ).catch(() => ({ rows: [] }));
    for (const item of docs.rows) push(item.vehicle);
    res.json({ id: row.id, vehicles: listed, vehicle: listed[0] ?? row.vehicle ?? "" });
  }));

  app.post("/api/parties/:id/vehicles", wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, outlet_id, settings_id, role, vehicle, profile
         FROM users
        WHERE id = $1 AND ($2::uuid IS NULL OR settings_id = $2)`,
      [req.params.id, req.user.role === "super_admin" ? null : req.user.settings_id],
    );
    const row = rows[0];
    if (!row) throw bad("Party not found.", 404);
    if (row.role !== "credit_customer") throw bad("Vehicles belong on credit customers.");
    if (row.outlet_id) await assertOutlet(pool, req.user, row.outlet_id);
    const name = String(req.body?.vehicle ?? "").trim().slice(0, 40);
    if (!name) throw bad("Vehicle number is required.");
    const profile = row.profile && typeof row.profile === "object" && !Array.isArray(row.profile) ? { ...row.profile } : {};
    const listed = Array.isArray(profile.vehicles) ? profile.vehicles.map((item) => String(item ?? "").trim()).filter(Boolean) : [];
    if (row.vehicle && !listed.some((item) => item.toLowerCase() === String(row.vehicle).toLowerCase())) {
      listed.unshift(String(row.vehicle).trim());
    }
    if (!listed.some((item) => item.toLowerCase() === name.toLowerCase())) listed.push(name);
    profile.vehicles = listed;
    await pool.query(
      `UPDATE users
         SET vehicle = COALESCE(NULLIF(vehicle, ''), $2),
             profile = $3::jsonb
       WHERE id = $1`,
      [row.id, name, JSON.stringify(profile)],
    );
    await log(req.user, row.outlet_id, "updated", `Vehicle ${name}`, "users", row.id);
    res.status(201).json({ id: row.id, vehicles: listed, vehicle: row.vehicle || name });
  }));

  app.post("/api/products", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const name = String(req.body?.name ?? "").trim();
    if (!name) throw bad("Product name is required.");
    const kind = req.body?.kind === "fmcg" ? "fmcg" : req.body?.kind === "fuel" ? "fuel" : "lube";
    const { rows } = await pool.query(
      `INSERT INTO products (settings_id, kind, name, brand, code, hsn, unit, discount, gst, purchase_price, selling_price)
       VALUES ($1, $2::product_kind, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        outlet.settings_id, kind, name, req.body?.brand || null, req.body?.code || null, req.body?.hsn || null,
        req.body?.unit || null, money(req.body?.discount), money(req.body?.gst), money(req.body?.purchasePrice), money(req.body?.sellingPrice),
      ],
    );
    const id = rows[0].id;
    await pool.query(
      `INSERT INTO balances (outlet_id, product_id, on_hand, min_qty) VALUES ($1, $2, $3, $4)`,
      [outlet.id, id, money(req.body?.onHand), money(req.body?.minQty)],
    );
    await log(req.user, outlet.id, "created", name, "products", id);
    res.status(201).json({ id });
  }));

  app.delete("/api/products/:id", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId || req.query.outletId);
    const product = await pool.query(
      `SELECT id FROM products WHERE id = $1 AND settings_id = $2`,
      [req.params.id, req.user.settings_id],
    );
    if (!product.rows[0]) throw bad("Product not found.", 404);
    const used = await pool.query(
      `SELECT 1 FROM equipment WHERE product_id = $1
       UNION ALL SELECT 1 FROM sale_items WHERE product_id = $1
       UNION ALL SELECT 1 FROM purchase_items WHERE product_id = $1
       UNION ALL SELECT 1 FROM document_items WHERE product_id = $1
       LIMIT 1`,
      [req.params.id],
    );
    if (used.rows.length) throw bad("This product is already used. Turn it off instead of removing it.");
    await pool.query(`DELETE FROM balances WHERE product_id = $1 AND outlet_id = $2`, [req.params.id, outlet.id]);
    await pool.query(`DELETE FROM products WHERE id = $1 AND settings_id = $2`, [req.params.id, req.user.settings_id]);
    await log(req.user, outlet.id, "deleted", req.body?.reason || "Product removed", "products", req.params.id);
    res.json({ id: req.params.id, deleted: true });
  }));

  app.patch("/api/products/:id", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const product = await pool.query(
      `SELECT id, name, kind FROM products WHERE id = $1 AND settings_id = $2`,
      [req.params.id, outlet.settings_id],
    );
    if (!product.rows[0]) throw bad("Product not found.", 404);
    const body = req.body ?? {};
    const name = String(body.name ?? "").trim();
    if (Object.prototype.hasOwnProperty.call(body, "name") && !name) throw bad("Product name is required.");
    await pool.query(
      `WITH updated AS (UPDATE products SET
         name = CASE WHEN $2 THEN $3 ELSE name END,
         unit = CASE WHEN $4 THEN $5 ELSE unit END,
         gst = CASE WHEN $6 THEN $7 ELSE gst END,
         purchase_price = CASE WHEN $8 THEN $9 ELSE purchase_price END,
         selling_price = CASE WHEN $10 THEN $11 ELSE selling_price END,
         price_at = CASE WHEN $8 OR $10 THEN clock_timestamp() ELSE price_at END,
         active = CASE WHEN $12 THEN $13 ELSE active END
       WHERE id = $1 RETURNING id,kind)
       SELECT set_active_stock_prices(id,CASE WHEN $8 THEN $9 ELSE NULL END,CASE WHEN $10 THEN $11 ELSE NULL END)
       FROM updated WHERE kind IN ('lube','fmcg') AND ($8 OR $10)`,
      [
        req.params.id,
        Object.prototype.hasOwnProperty.call(body, "name"),
        name,
        Object.prototype.hasOwnProperty.call(body, "unit"),
        String(body.unit ?? "").trim() || null,
        Object.prototype.hasOwnProperty.call(body, "gst"),
        money(body.gst),
        Object.prototype.hasOwnProperty.call(body, "purchasePrice"),
        money(body.purchasePrice),
        Object.prototype.hasOwnProperty.call(body, "sellingPrice"),
        money(body.sellingPrice),
        Object.prototype.hasOwnProperty.call(body, "active"),
        body.active !== false,
      ],
    );
    if (product.rows[0].kind === "fuel" && Object.prototype.hasOwnProperty.call(body, "sellingPrice")) {
      const fuelName = (name || product.rows[0].name).trim().toLowerCase().replace(/\s+/g, " ");
      const aliases = [
        ["petrol", "ms", "petrol / ms", "petrol (ms)"],
        ["diesel", "hsd", "diesel / hsd", "diesel (hsd)"],
      ].find((group) => group.includes(fuelName)) ?? [fuelName];
      await pool.query(
        `UPDATE products SET selling_price = $3, price_at = now()
         WHERE settings_id = $1 AND kind = 'fuel'
           AND lower(trim(name)) = ANY($2::text[])`,
        [outlet.settings_id, aliases, money(body.sellingPrice)],
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, "imageKey")) {
      await pool.query(`UPDATE products SET image_key = $2 WHERE id = $1`, [req.params.id, String(body.imageKey ?? "").trim() || null]);
    }
    if (Object.prototype.hasOwnProperty.call(body, "brand")) {
      await pool.query(`UPDATE products SET brand = $2 WHERE id = $1`, [req.params.id, String(body.brand ?? "").trim() || null]);
    }
    if (Object.prototype.hasOwnProperty.call(body, "code")) {
      await pool.query(`UPDATE products SET code = $2 WHERE id = $1`, [req.params.id, String(body.code ?? "").trim() || null]);
    }
    if (Object.prototype.hasOwnProperty.call(body, "hsn")) {
      await pool.query(`UPDATE products SET hsn = $2 WHERE id = $1`, [req.params.id, String(body.hsn ?? "").trim() || null]);
    }
    if (Object.prototype.hasOwnProperty.call(body, "discount")) {
      await pool.query(`UPDATE products SET discount = $2 WHERE id = $1`, [req.params.id, money(body.discount)]);
    }
    if (Object.prototype.hasOwnProperty.call(body, "kind")) {
      const kind = body.kind === "fmcg" ? "fmcg" : "lube";
      await pool.query(`UPDATE products SET kind = $2::product_kind WHERE id = $1 AND kind <> 'fuel'`, [req.params.id, kind]);
    }
    await log(req.user, outlet.id, "updated", name || "Product updated", "products", req.params.id);
    res.json({ id: req.params.id });
  }));

  async function fuelProduct(settingsId, name) {
    const label = String(name ?? "").trim();
    if (!label || label.toLowerCase() === "not assigned") return null;
    const found = await pool.query(
      `SELECT id FROM products WHERE settings_id = $1 AND kind = 'fuel' AND lower(name) = lower($2) ORDER BY active DESC, created_at LIMIT 1`,
      [settingsId, label],
    );
    if (found.rows[0]) return found.rows[0].id;
    const created = await pool.query(
      `INSERT INTO products (settings_id, kind, name, unit, gst, purchase_price, selling_price)
       VALUES ($1, 'fuel', $2, $3, 0, 0, 0)
       RETURNING id`,
      [settingsId, label, label.toLowerCase() === "cng" ? "Kg" : "Litre"],
    );
    return created.rows[0].id;
  }

  function stockKl(fuel, litres) {
    const amount = money(litres);
    const key = String(fuel ?? "").trim().toLowerCase();
    if (!key || key === "cng" || key.includes("ev")) return amount;
    return amount / 1000;
  }

  app.post("/api/equipment", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const kind = req.body?.kind === "nozzle" ? "nozzle" : req.body?.kind === "tank" ? "tank" : "";
    if (!kind) throw bad("Unknown equipment kind.");
    const label = String(req.body?.label ?? "").trim();
    if (!label) throw bad("Name is required.");
    const fuel = String(req.body?.productName ?? "").trim();
    const productId = await fuelProduct(outlet.settings_id, fuel);
    let parentId = null;
    if (kind === "nozzle") {
      parentId = req.body?.parentId || null;
      if (!parentId && productId) {
        const tank = await pool.query(
          `SELECT id FROM equipment WHERE outlet_id = $1 AND kind = 'tank' AND product_id = $2 AND active = true ORDER BY label LIMIT 1`,
          [outlet.id, productId],
        );
        parentId = tank.rows[0]?.id ?? null;
      }
      if (!parentId) {
        const created = await pool.query(
          `INSERT INTO equipment (outlet_id, product_id, kind, label, capacity, live_qty)
           VALUES ($1, $2, 'tank', $3, 0, 0)
           RETURNING id`,
          [outlet.id, productId, fuel || label],
        );
        parentId = created.rows[0].id;
      }
    }
    const { rows } = await pool.query(
      `INSERT INTO equipment (outlet_id, parent_id, product_id, kind, label, capacity, live_qty, meter, pump_name, active, dip_method)
       VALUES ($1, $2, $3, $4::equipment_kind, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        outlet.id,
        parentId,
        productId,
        kind,
        label,
        kind === "tank" ? stockKl(fuel, req.body?.capacityLitres) : null,
        kind === "tank" ? stockKl(fuel, req.body?.liveLitres) : 0,
        req.body?.meter == null || req.body?.meter === "" ? 0 : money(req.body.meter),
        req.body?.pumpName || null,
        req.body?.active !== false,
        req.body?.dipMethod || null,
      ],
    );
    await log(req.user, outlet.id, "created", label, "equipment", rows[0].id);
    res.status(201).json({ id: rows[0].id });
  }));

  app.delete("/api/equipment/:id", wrap(async (req, res) => {
    const found = await pool.query(`SELECT id, outlet_id, label FROM equipment WHERE id = $1`, [req.params.id]);
    const row = found.rows[0];
    if (!row) throw bad("Equipment not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    const used = await pool.query(
      `SELECT 1 FROM dip_readings WHERE equipment_id = $1
       UNION ALL SELECT 1 FROM sale_items WHERE equipment_id = $1
       UNION ALL SELECT 1 FROM purchase_items WHERE equipment_id = $1
       UNION ALL SELECT 1 FROM document_items WHERE equipment_id = $1
       UNION ALL SELECT 1 FROM equipment WHERE parent_id = $1
       LIMIT 1`,
      [row.id],
    );
    if (used.rows.length) throw bad("This is already used on the desk. Turn it off instead of removing it.");
    await pool.query(`DELETE FROM equipment WHERE id = $1`, [row.id]);
    await log(req.user, row.outlet_id, "deleted", row.label, "equipment", row.id);
    res.json({ id: row.id, deleted: true });
  }));

  app.post("/api/readings", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    if (req.body?.shiftId) await assertLinkedShiftDsrEditable(pool, req.body.shiftId, outlet.id, bad);
    const kind = req.body?.kind;
    if (!["opening", "closing", "dip"].includes(kind)) throw bad("Unknown reading kind.");
    const equipment = await pool.query(
      `SELECT id, kind FROM equipment WHERE id = $1 AND outlet_id = $2`,
      [req.body?.equipmentId, outlet.id],
    );
    if (!equipment.rows[0]) throw bad("Equipment not found.", 404);
    const { rows } = await pool.query(
      `INSERT INTO dip_readings (shift_id, equipment_id, user_id, kind, mm, qty, book_qty, status, remarks)
       VALUES ($1, $2, $3, $4::reading_kind, $5, $6, $7, $8::dip_status, $9)
       RETURNING id`,
      [
        req.body?.shiftId || null,
        equipment.rows[0].id,
        req.body?.partyId || req.user.id,
        kind,
        req.body?.mm == null || req.body?.mm === "" ? null : money(req.body.mm),
        req.body?.qty == null || req.body?.qty === "" ? null : money(req.body.qty),
        req.body?.bookQty == null || req.body?.bookQty === "" ? null : money(req.body.bookQty),
        req.body?.status && ["normal", "difference", "pending"].includes(req.body.status) ? req.body.status : null,
        req.body?.remarks || null,
      ],
    );
    if (kind === "dip" && req.body?.qty != null) {
      await pool.query(`UPDATE equipment SET live_qty = $2 WHERE id = $1`, [equipment.rows[0].id, money(req.body.qty)]);
    }
    if ((kind === "opening" || kind === "closing") && req.body?.qty != null) {
      await pool.query(`UPDATE equipment SET meter = $2 WHERE id = $1`, [equipment.rows[0].id, money(req.body.qty)]);
    }
    await log(req.user, outlet.id, "reading", `${kind} reading`, "dip_readings", rows[0].id);
    res.status(201).json({ id: rows[0].id });
  }));

  app.delete("/api/readings/:id", wrap(async (req, res) => {
    const found = await pool.query(
      `SELECT r.id, e.outlet_id FROM dip_readings r JOIN equipment e ON e.id = r.equipment_id WHERE r.id = $1`,
      [req.params.id],
    );
    const row = found.rows[0];
    if (!row) throw bad("Reading not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    await pool.query(`DELETE FROM dip_readings WHERE id = $1`, [row.id]);
    await log(req.user, row.outlet_id, "deleted", req.body?.reason || "Reading removed", "dip_readings", row.id);
    res.json({ id: row.id, deleted: true });
  }));

  app.patch("/api/equipment/:id", wrap(async (req, res) => {
    const found = await pool.query(`SELECT id, outlet_id, dip_chart FROM equipment WHERE id = $1`, [req.params.id]);
    const row = found.rows[0];
    if (!row) throw bad("Equipment not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    const body = req.body ?? {};
    const profile = ["label", "productName", "capacityLitres", "liveLitres", "meter", "pumpName", "active", "dipMethod"].some((key) =>
      Object.prototype.hasOwnProperty.call(body, key),
    );
    if (profile) {
      const current = await pool.query(
        `SELECT e.product_id, pr.name AS product_name
         FROM equipment e
         LEFT JOIN products pr ON pr.id = e.product_id
         WHERE e.id = $1`,
        [row.id],
      );
      const fuel = Object.prototype.hasOwnProperty.call(body, "productName")
        ? String(body.productName ?? "").trim()
        : current.rows[0]?.product_name ?? "";
      const home = await pool.query(`SELECT settings_id FROM outlets WHERE id = $1`, [row.outlet_id]);
      const productId = Object.prototype.hasOwnProperty.call(body, "productName")
        ? await fuelProduct(home.rows[0]?.settings_id, fuel)
        : current.rows[0]?.product_id ?? null;
      await pool.query(
        `UPDATE equipment SET
           label = CASE WHEN $2 THEN $3 ELSE label END,
           product_id = CASE WHEN $4 THEN $5 ELSE product_id END,
           capacity = CASE WHEN $6 THEN $7 ELSE capacity END,
           live_qty = CASE WHEN $8 THEN $9 ELSE live_qty END,
           meter = CASE WHEN $10 THEN $11 ELSE meter END,
           pump_name = CASE WHEN $12 THEN $13 ELSE pump_name END,
           active = CASE WHEN $14 THEN $15 ELSE active END,
           dip_method = CASE WHEN $16 THEN $17 ELSE dip_method END
         WHERE id = $1`,
        [
          row.id,
          Object.prototype.hasOwnProperty.call(body, "label"),
          String(body.label ?? "").trim(),
          Object.prototype.hasOwnProperty.call(body, "productName"),
          productId,
          Object.prototype.hasOwnProperty.call(body, "capacityLitres"),
          stockKl(fuel, body.capacityLitres),
          Object.prototype.hasOwnProperty.call(body, "liveLitres"),
          stockKl(fuel, body.liveLitres),
          Object.prototype.hasOwnProperty.call(body, "meter"),
          money(body.meter),
          Object.prototype.hasOwnProperty.call(body, "pumpName"),
          String(body.pumpName ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "active"),
          body.active !== false,
          Object.prototype.hasOwnProperty.call(body, "dipMethod"),
          String(body.dipMethod ?? "").trim() || null,
        ],
      );
      if (!Object.prototype.hasOwnProperty.call(body, "mm")) {
        await log(req.user, row.outlet_id, "updated", String(body.label ?? "").trim() || "Equipment updated", "equipment", row.id);
        res.json({ id: row.id });
        return;
      }
    }
    const mm = money(req.body?.mm);
    const litres = money(req.body?.litres);
    const chart = Array.isArray(row.dip_chart) ? row.dip_chart.filter((point) => Number(point.mm) !== mm) : [];
    chart.push({ mm, litres });
    chart.sort((a, b) => Number(a.mm) - Number(b.mm));
    await pool.query(`UPDATE equipment SET dip_chart = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(chart)]);
    await log(req.user, row.outlet_id, "updated", `Dip chart ${mm} mm`, "equipment", row.id);
    res.json({ id: row.id });
  }));

  // ---------- Workplace QR code ----------
  // Admin and HR print the code; with "required" on, employees check in and out by scanning it inside the area.
  async function qrOutlet(req) {
    if (!QR_MANAGER_ROLES.includes(req.user.role)) throw bad("Only the dealer, a manager, an admin or HR can manage the QR code.", 403);
    return assertOutlet(pool, req.user, req.params.id);
  }
  async function qrSecretFor(outlet, replace = false) {
    const { rows } = await pool.query(
      `UPDATE outlets SET qr_secret = ${replace ? "$2" : "COALESCE(qr_secret, $2)"} WHERE id = $1 RETURNING qr_secret`,
      [outlet.id, newQrSecret()],
    );
    return rows[0].qr_secret;
  }
  app.get("/api/outlets/:id/qr", wrap(async (req, res) => {
    const outlet = await qrOutlet(req);
    const secret = await qrSecretFor(outlet);
    res.json({ code: qrCodeFor(outlet.id, secret), mode: modeOf(outlet), hasArea: Boolean(fenceOf(outlet)) });
  }));
  // Exactly one way to check in is on: gps, face or qr. Face and qr are judged against the geofence, so it must be set.
  app.put("/api/outlets/:id/attendance-mode", wrap(async (req, res) => {
    const outlet = await qrOutlet(req);
    const mode = String(req.body?.mode ?? "");
    if (!MODES.includes(mode)) throw bad("Choose GPS, face or QR.");
    if (mode !== "gps" && !fenceOf(outlet)) throw bad("Set the geofence first. Face and QR check-in are checked against it.");
    await pool.query(`UPDATE outlets SET attendance_mode = $2 WHERE id = $1`, [outlet.id, mode]);
    await log(req.user, outlet.id, "updated", `Check-in method set to ${mode.toUpperCase()}`, "outlets", outlet.id);
    res.json({ mode });
  }));
  app.post("/api/outlets/:id/qr/rotate", wrap(async (req, res) => {
    const outlet = await qrOutlet(req);
    const secret = await qrSecretFor(outlet, true);
    await log(req.user, outlet.id, "updated", "QR code replaced", "outlets", outlet.id);
    res.json({ code: qrCodeFor(outlet.id, secret), mode: modeOf(outlet), hasArea: Boolean(fenceOf(outlet)) });
  }));

  function punchAt(value) {
    if (value == null || value === "") return new Date();
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw bad("Enter a valid date and time.");
    if (ms > Date.now() + 2 * 60 * 1000) throw bad("Date and time cannot be in the future.");
    return new Date(ms);
  }

  app.post("/api/attendance", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const employee = req.user.role === "employee";
    if (employee && req.body?.manual) throw bad("You cannot add manual punches.", 403);
    const party = employee ? req.user.id : (req.body?.partyId || req.user.id);
    const checkIn = punchAt(req.body?.at);
    const manual = Boolean(req.body?.manual);
    const fence = fenceOf(outlet);
    const lat = req.body?.lat == null ? null : Number(req.body.lat);
    const lng = req.body?.lng == null ? null : Number(req.body.lng);
    const accuracy = req.body?.accuracy == null ? null : Number(req.body.accuracy);
    // Face and QR mode: the employee must pass that check, and only from inside the area. GPS mode keeps the area's own setting.
    const mode = modeOf(outlet);
    const strict = !manual && employee && mode !== "gps";
    const judged = strict ? strictFence(fence) : fence;
    if (strict && mode === "qr") assertQrCode(outlet, req.body?.qrCode);
    const verdict = manual ? null : judgePunch({ fence: judged, lat, lng, accuracy, mocked: req.body?.mocked === true });
    if (verdict) assertPunchAllowed(judged, verdict);
    // Self check-ins are compared with the enrolled face. A mismatch or a missing vector is flagged for admin and HR, not blocked.
    const face = manual ? { state: null, ok: null, score: null } : judgeFace({ template: await loadTemplate(pool, party), vector: req.body?.faceEmbedding, model: String(req.body?.faceModel ?? "") || undefined });
    if (strict && mode === "face") assertFaceMatched(face);
    const hasPoint = lat != null && lng != null && validPoint(lat, lng);
    const { rows } = await pool.query(
      `INSERT INTO attendance (user_id, outlet_id, check_in, gps_ok, geofence_ok, selfie, spoof, device, manual_by, lat, lng, gps_accuracy, face_ok, face_score)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        party,
        outlet.id,
        checkIn.toISOString(),
        manual ? false : (fence ? verdict.gpsOk : true),
        manual ? true : verdict.geofenceOk,
        !manual,
        verdict ? verdict.spoof : false,
        manual ? "Manual desk" : (String(req.body?.device ?? "").trim().slice(0, 80) || "This browser"),
        manual ? req.user.id : null,
        !manual && hasPoint ? lat : null,
        !manual && hasPoint ? lng : null,
        !manual && hasPoint && Number.isFinite(accuracy) ? accuracy : null,
        face.ok,
        face.score,
      ],
    );
    await log(req.user, outlet.id, "check-in", req.body?.manual ? "Manual check-in" : strict ? `${mode === "qr" ? "QR" : "Face"} check-in` : "GPS check-in", "attendance", rows[0].id);
    res.status(201).json({ id: rows[0].id, faceState: face.state ?? null });
  }));

  app.patch("/api/attendance/:id", wrap(async (req, res) => {
    const found = await pool.query(`SELECT id, outlet_id, user_id, check_in, check_out FROM attendance WHERE id = $1`, [req.params.id]);
    const row = found.rows[0];
    if (!row) throw bad("Attendance not found.", 404);
    const outlet = await assertOutlet(pool, req.user, row.outlet_id);
    const outMode = req.user.role === "employee" ? modeOf(outlet) : "gps";
    if (req.user.role === "employee") {
      if (row.user_id !== req.user.id) throw bad("You can only change your own attendance.", 403);
      if (!req.body?.checkOut || req.body?.edit || req.body?.checkIn) throw bad("You can only check yourself out.", 403);
      if (outMode !== "gps") {
        // Checking out works like checking in: the same check, from inside the area.
        const judged = strictFence(fenceOf(outlet));
        if (outMode === "qr") assertQrCode(outlet, req.body?.qrCode);
        if (outMode === "face") assertFaceMatched(judgeFace({ template: await loadTemplate(pool, req.user.id), vector: req.body?.faceEmbedding, model: String(req.body?.faceModel ?? "") || undefined }));
        const lat = req.body?.lat == null ? null : Number(req.body.lat);
        const lng = req.body?.lng == null ? null : Number(req.body.lng);
        assertPunchAllowed(judged, judgePunch({ fence: judged, lat, lng, accuracy: req.body?.accuracy == null ? null : Number(req.body.accuracy), mocked: req.body?.mocked === true }));
      }
    }
    if (req.body?.edit) {
      const checkIn = punchAt(req.body?.checkIn);
      const checkOut = req.body?.checkOut ? punchAt(req.body.checkOut) : null;
      if (checkOut && checkOut.getTime() <= checkIn.getTime()) throw bad("Check out must be after check in.");
      await pool.query(`UPDATE attendance SET check_in = $2, check_out = $3 WHERE id = $1`, [
        row.id,
        checkIn.toISOString(),
        checkOut ? checkOut.toISOString() : null,
      ]);
      await log(req.user, row.outlet_id, "check-in", "Edited attendance", "attendance", row.id);
      res.json({ id: row.id });
      return;
    }
    if (req.body?.checkIn) {
      const checkIn = punchAt(req.body?.at);
      const checkOut = row.check_out ? new Date(row.check_out) : null;
      if (checkOut && checkIn.getTime() >= checkOut.getTime()) {
        await pool.query(`UPDATE attendance SET check_in = $2, check_out = NULL WHERE id = $1`, [row.id, checkIn.toISOString()]);
      } else {
        await pool.query(`UPDATE attendance SET check_in = $2 WHERE id = $1`, [row.id, checkIn.toISOString()]);
      }
      await log(req.user, row.outlet_id, "check-in", "Updated check-in time", "attendance", row.id);
      res.json({ id: row.id });
      return;
    }
    const checkOut = punchAt(req.body?.at);
    if (checkOut.getTime() <= new Date(row.check_in).getTime()) throw bad("Check out must be after check in.");
    await pool.query(`UPDATE attendance SET check_out = $2 WHERE id = $1`, [row.id, checkOut.toISOString()]);
    await log(req.user, row.outlet_id, "check-out", row.check_out ? "Updated check-out time" : outMode === "qr" ? "QR check-out" : outMode === "face" ? "Face check-out" : "Checked out", "attendance", row.id);
    res.json({ id: row.id });
  }));

  const QUERY_CATEGORIES = [
    "Missing check-in",
    "Missing check-out",
    "Wrong timing",
    "Late mark",
    "Leave",
    "Shift",
    "Payroll",
    "Other",
  ];

  function queryDto(row) {
    return {
      id: row.id,
      staffId: row.user_id,
      staffName: row.party_name,
      outletId: row.outlet_id,
      category: row.category,
      detail: row.detail,
      status: row.status,
      reply: row.reply,
      createdBy: row.created_by,
      createdByName: row.created_name,
      createdAt: row.created_at,
    };
  }

  app.get("/api/queries", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT q.*, u.name AS party_name, c.name AS created_name
       FROM queries q
       JOIN users u ON u.id = q.user_id
       LEFT JOIN users c ON c.id = q.created_by
       WHERE q.outlet_id = $1
       ORDER BY q.created_at DESC`,
      [outlet.id],
    );
    res.json(rows.map(queryDto));
  }));

  app.post("/api/queries", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const category = String(req.body?.category ?? "").trim();
    const detail = String(req.body?.detail ?? "").trim();
    if (!QUERY_CATEGORIES.includes(category)) throw bad("Pick a category.");
    if (!detail) throw bad("Enter the query.");
    if (detail.length > 2000) throw bad("Query is too long.");
    const found = await pool.query(
      `SELECT id, role, outlet_id, settings_id, active FROM users WHERE id = $1`,
      [req.body?.userId || null],
    );
    const person = found.rows[0];
    if (!person || person.settings_id !== outlet.settings_id) throw bad("Pick an employee.");
    if (!["staff", "manager"].includes(person.role)) throw bad("Pick an employee.");
    if (person.outlet_id && person.outlet_id !== outlet.id) throw bad("That employee is on another outlet.");
    if (person.active === false) throw bad("That employee is inactive.");
    const dealer = ["owner", "manager", "super_admin", "admin", "hr"].includes(req.user.role);
    if (!dealer && req.user.id !== person.id) throw bad("You can raise a query for yourself.");
    const inserted = await pool.query(
      `INSERT INTO queries (outlet_id, user_id, category, detail, status, created_by)
       VALUES ($1, $2, $3, $4, 'open', $5)
       RETURNING id`,
      [outlet.id, person.id, category, detail, req.user.id],
    );
    await log(req.user, outlet.id, "query", category, "queries", inserted.rows[0].id);
    res.status(201).json({ id: inserted.rows[0].id });
  }));

  app.patch("/api/queries/:id", wrap(async (req, res) => {
    if (!["owner", "manager", "super_admin", "admin", "hr"].includes(req.user.role)) throw bad("Queries are closed by the bunk desk.", 403);
    const status = req.body?.status;
    if (status !== "addressed" && status !== "clarified") throw bad("Mark the query addressed or clarified.");
    const reply = String(req.body?.reply ?? "").trim();
    if (!reply) throw bad(status === "clarified" ? "Enter the clarification." : "Enter how this was addressed.");
    if (reply.length > 2000) throw bad("Reply is too long.");
    const found = await pool.query(`SELECT id, outlet_id, status FROM queries WHERE id = $1`, [req.params.id]);
    const row = found.rows[0];
    if (!row) throw bad("Query not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    if (row.status !== "open") throw bad("This query is already closed.");
    await pool.query(
      `UPDATE queries SET status = $2, reply = $3, decided_by = $4 WHERE id = $1`,
      [row.id, status, reply, req.user.id],
    );
    await log(req.user, row.outlet_id, "query", status === "clarified" ? "Clarified a query" : "Addressed a query", "queries", row.id);
    res.json({ id: row.id });
  }));

  app.delete("/api/attendance/:id", wrap(async (req, res) => {
    const found = await pool.query(`SELECT id, outlet_id FROM attendance WHERE id = $1`, [req.params.id]);
    const row = found.rows[0];
    if (!row) throw bad("Attendance not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    if (req.user.role === "employee") throw bad("You cannot delete attendance.", 403);
    await pool.query(`DELETE FROM attendance WHERE id = $1`, [row.id]);
    await log(req.user, row.outlet_id, "deleted", "Deleted attendance", "attendance", row.id);
    res.json({ id: row.id });
  }));

  app.post("/api/shifts", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const label = String(req.body?.label ?? "").trim();
    const startsAt = req.body?.startsAt;
    const endsAt = req.body?.endsAt;
    if (!label || !startsAt || !endsAt) throw bad("Name, start, and end are required.");
    const startMs = Date.parse(startsAt);
    const endMs = Date.parse(endsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw bad("End must be after the start.");
    }
    const now = Date.now();
    const status = now >= startMs ? "open" : "upcoming";
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(endMs).toISOString();
    const requested = uuidList(req.body?.staffIds);
    const cashierIds = await assertCashierIds(pool, req.body?.cashierIds, outlet, bad);
    const nozzleIds = uuidList(req.body?.nozzleIds);
    if (!requested) throw bad("Pick staff from this outlet.");
    if (!nozzleIds) throw bad("Pick nozzles from this outlet.");
    if (!requested.length) throw bad("Pick at least one staff.");
    if (!nozzleIds.length) throw bad("Pick at least one nozzle.");
    let duties = [];
    if (requested.length) {
      const found = await pool.query(
        `SELECT id FROM users
         WHERE id = ANY($1::uuid[])
           AND settings_id = $2
           AND role IN ('staff', 'manager')
           AND active = true
           AND (outlet_id IS NULL OR outlet_id = $3)`,
        [requested, outlet.settings_id, outlet.id],
      );
      if (found.rows.length !== requested.length) throw bad("Pick staff from this outlet.");
      duties = found.rows.flatMap((row) => (
        nozzleIds.length
          ? nozzleIds.map((nozzleId) => ({
            id: crypto.randomUUID(),
            userId: row.id,
            nozzleId,
            windowStart: startIso,
            windowEnd: endIso,
            checkedOutAt: null,
          }))
          : [{
            id: crypto.randomUUID(),
            userId: row.id,
            nozzleId: null,
            windowStart: startIso,
            windowEnd: endIso,
            checkedOutAt: null,
          }]
      ));
    }
    if (nozzleIds.length) {
      const found = await pool.query(
        `SELECT id FROM equipment
         WHERE id = ANY($1::uuid[]) AND outlet_id = $2 AND kind = 'nozzle'`,
        [nozzleIds, outlet.id],
      );
      if (found.rows.length !== nozzleIds.length) throw bad("Pick nozzles from this outlet.");
    }
    const { rows } = await pool.query(
      `INSERT INTO shifts (outlet_id, label, starts_at, ends_at, status, duties, entry)
       VALUES ($1, $2, $3, $4, $5::shift_status, $6::jsonb, $7::jsonb)
       RETURNING id`,
      [outlet.id, label, startIso, endIso, status, JSON.stringify(duties), JSON.stringify({ cashierIds, nozzleIds })],
    );
    await log(req.user, outlet.id, "shift", `Opened ${label}`, "shifts", rows[0].id);
    res.status(201).json({ id: rows[0].id, staffIds: duties.map((duty) => duty.userId) });
  }));

  app.delete("/api/shifts/:id", wrap(async (req, res) => {
    const found = await pool.query(`SELECT * FROM shifts WHERE id = $1`, [req.params.id]);
    const shift = found.rows[0];
    if (!shift) throw bad("Shift not found.", 404);
    await assertOutlet(pool, req.user, shift.outlet_id);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const current = await client.query(`SELECT * FROM shifts WHERE id = $1 FOR UPDATE`, [shift.id]);
      if (!current.rows[0]) throw bad("Shift not found.", 404);
      await assertShiftDsrEditable(client, current.rows[0], bad);
      const stock = await client.query(
        `SELECT l.id AS sale_item_id, l.qty, l.product_id, pr.kind
         FROM sale_items l
         JOIN sales s ON s.id = l.sale_id
         LEFT JOIN products pr ON pr.id = l.product_id
         WHERE s.shift_id = $1 AND s.category IN ('shift_fuel', 'shift_lube') AND s.status <> 'cancelled'`,
        [shift.id],
      );
      for (const row of stock.rows) {
        const qty = Number(row.qty) || 0;
        if (!row.product_id || !qty) continue;
        if (row.kind === "fuel") {
          await adjustFuelTank(client, shift.outlet_id, row.product_id, qty / 1000);
          continue;
        }
        await moveShopStock(client, shift.outlet_id, row.product_id, qty, { saleItemId: row.sale_item_id, restore: true });
      }
      await client.query(`DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE shift_id = $1)`, [shift.id]);
      await client.query(`DELETE FROM sales WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM purchase_items WHERE purchase_id IN (SELECT id FROM purchases WHERE shift_id = $1)`, [shift.id]);
      await client.query(`DELETE FROM purchases WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM document_items WHERE document_id IN (SELECT id FROM documents WHERE shift_id = $1)`, [shift.id]);
      await client.query(
        `UPDATE documents SET parent_id = NULL WHERE parent_id IN (SELECT id FROM documents WHERE shift_id = $1)`,
        [shift.id],
      );
      await client.query(`DELETE FROM documents WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM expenses WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM banking WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM dip_readings WHERE shift_id = $1`, [shift.id]);
      await client.query(`DELETE FROM shifts WHERE id = $1`, [shift.id]);
      await client.query(
        `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id)
         VALUES ($1, $2, 'deleted', $3, 'shifts', $4)`,
        [shift.outlet_id, req.user.id, `Removed ${shift.label} and its records`, shift.id],
      );
      await client.query("COMMIT");
      res.json({ id: shift.id });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }));

  app.patch("/api/shifts/:id", wrap(async (req, res) => {
    const client = await pool.connect();
    const body = req.body ?? {};
    let shift;
    let status;
    try {
      await client.query("BEGIN");
      const found = await client.query(`SELECT * FROM shifts WHERE id = $1 FOR UPDATE`, [req.params.id]);
      shift = found.rows[0];
      if (!shift) throw bad("Shift not found.", 404);
      const outlet = await assertOutlet(client, req.user, shift.outlet_id);
      await assertShiftDsrEditable(client, shift, bad);
      const validatedCashiers = await assertCashierIds(client, body.cashierIds !== undefined ? body.cashierIds : shift.entry?.cashierIds, outlet, bad);
      let duties = Array.isArray(shift.duties) ? shift.duties : [];
      if (body.assign?.partyId && Array.isArray(body.assign.nozzleIds)) {
        duties = duties.filter((duty) => duty.userId !== body.assign.partyId);
        for (const nozzleId of body.assign.nozzleIds) {
          duties.push({
            id: crypto.randomUUID(),
            userId: body.assign.partyId,
            nozzleId,
            windowStart: body.assign.windowStart || shift.starts_at,
            windowEnd: body.assign.windowEnd || shift.ends_at,
            checkedOutAt: null,
          });
        }
      }
      if (body.checkoutPartyId) {
        const at = new Date().toISOString();
        duties = duties.map((duty) => duty.userId === body.checkoutPartyId && !duty.checkedOutAt ? { ...duty, checkedOutAt: at } : duty);
        await client.query(
          `UPDATE attendance SET check_out = now() WHERE user_id = $1 AND outlet_id = $2 AND check_out IS NULL`,
          [body.checkoutPartyId, shift.outlet_id],
        );
      }
      status = ["upcoming", "open", "closed"].includes(body.status) ? body.status : shift.status;
      const label = String(body.label ?? "").trim() || shift.label;
      const startsAt = body.startsAt ? new Date(body.startsAt).toISOString() : shift.starts_at;
      const endsAt = body.endsAt ? new Date(body.endsAt).toISOString() : shift.ends_at;
      if (Date.parse(endsAt) <= Date.parse(startsAt)) throw bad("End must be after the start.");
      let staffIds = null;
      let cashierIds = null;
      let nozzleIds = null;
      if (body.staffIds !== undefined) {
        staffIds = uuidList(body.staffIds);
        if (!staffIds || !staffIds.length) throw bad("Pick at least one staff.");
      }
      if (body.cashierIds !== undefined) {
        cashierIds = validatedCashiers;
      }
      if (body.nozzleIds !== undefined) {
        nozzleIds = uuidList(body.nozzleIds);
        if (!nozzleIds || !nozzleIds.length) throw bad("Pick at least one nozzle.");
      }
      if (staffIds) {
        const found = await client.query(
          `SELECT id FROM users
           WHERE id = ANY($1::uuid[])
             AND settings_id = $2
             AND role IN ('staff', 'manager')
             AND active = true
             AND (outlet_id IS NULL OR outlet_id = $3)`,
          [staffIds, outlet.settings_id, outlet.id],
        );
        if (found.rows.length !== staffIds.length) throw bad("Pick staff from this outlet.");
        const kept = new Map();
        for (const duty of duties) {
          if (!staffIds.includes(duty.userId)) continue;
          kept.set(`${duty.userId}:${duty.nozzleId || ""}`, duty);
        }
        const pumps = nozzleIds ?? [...new Set(duties.map((duty) => duty.nozzleId).filter(Boolean))];
        duties = [];
        for (const userId of staffIds) {
          const assigned = pumps.length ? pumps : [null];
          for (const nozzleId of assigned) {
            const existing = kept.get(`${userId}:${nozzleId || ""}`) || kept.get(`${userId}:`);
            duties.push({
              id: existing?.id || crypto.randomUUID(),
              userId,
              nozzleId: nozzleId || null,
              windowStart: existing?.windowStart || startsAt,
              windowEnd: existing?.windowEnd || endsAt,
              checkedOutAt: existing?.checkedOutAt ?? null,
            });
          }
        }
      }
      if (nozzleIds) {
        const found = await client.query(
          `SELECT id FROM equipment WHERE id = ANY($1::uuid[]) AND outlet_id = $2 AND kind = 'nozzle'`,
          [nozzleIds, shift.outlet_id],
        );
        if (found.rows.length !== nozzleIds.length) throw bad("Pick nozzles from this outlet.");
        duties = duties.filter((duty) => !duty.nozzleId || nozzleIds.includes(duty.nozzleId));
      }
      const entry = shift.entry && typeof shift.entry === "object" && !Array.isArray(shift.entry) ? { ...shift.entry } : {};
      if (cashierIds) entry.cashierIds = cashierIds;
      if (nozzleIds) entry.nozzleIds = nozzleIds;
      let entryPatch = cashierIds || nozzleIds ? entry : null;
      if (status === "closed" && shift.status !== "closed") {
        entry.fuelRates = await refreshShiftFuelRates(client, shift.id, shift.outlet_id, bad,
          [...new Set([...(entry.nozzleIds ?? []), ...duties.map((duty) => duty.nozzleId).filter(Boolean)])]);
        entryPatch = entry;
      }
      await client.query(
        `UPDATE shifts SET
           label = $2,
           starts_at = $3,
           ends_at = $4,
           closed_at = CASE
             WHEN $5::shift_status = 'closed' AND status <> 'closed' THEN clock_timestamp()
             WHEN $5::shift_status <> 'closed' THEN NULL
             ELSE closed_at
           END,
           status = $5::shift_status,
           declared_cash = COALESCE($6, declared_cash),
           closed_by = COALESCE($7, closed_by),
           approved_by = COALESCE($8, approved_by),
           unlock_reason = COALESCE($9, unlock_reason),
           investigation = COALESCE($10::investigation_status, investigation),
           investigation_note = COALESCE($11, investigation_note),
           duties = $12::jsonb,
           entry = COALESCE($13::jsonb, entry)
         WHERE id = $1`,
        [
          shift.id,
          label,
          startsAt,
          endsAt,
          status,
          body.declaredCash == null ? null : money(body.declaredCash),
          body.closedBy || null,
          body.approvedBy || null,
          body.unlockReason || null,
          body.investigation && ["open", "proof_requested", "resolved"].includes(body.investigation) ? body.investigation : null,
          body.investigationNote || null,
          JSON.stringify(duties),
          entryPatch ? JSON.stringify(entryPatch) : null,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await log(req.user, shift.outlet_id, "shift", body.detail || `Shift ${status}`, "shifts", shift.id);
    res.json({ id: shift.id });
  }));

  function storedImage(value, label) {
    if (value == null || value === "") return null;
    const text = String(value);
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(text)) {
      throw bad(`${label} needs a PNG or JPG.`);
    }
    if (text.length > 700_000) throw bad(`${label} is too large. Use the size shown on Settings.`);
    return text;
  }

  function billLines(body) {
    const raw = Array.isArray(body?.lines) ? body.lines : [];
    const lines = raw.map((line) => {
      const kind = line?.kind === "product" ? "product" : "fuel";
      const fuel = String(line?.fuel ?? "").trim();
      const unit = String(line?.unit ?? (kind === "product" ? "Nos" : "Ltr")).trim() || (kind === "product" ? "Nos" : "Ltr");
      const qty = money(line?.qty);
      const rate = money(line?.rate);
      const discount = money(line?.discount);
      if (!fuel) throw bad(kind === "product" ? "Pick a product." : "Pick a fuel type.");
      if (!(qty > 0)) throw bad(kind === "product" ? "Enter the quantity." : "Enter the litres.");
      if (rate < 0 || discount < 0) throw bad("Rate and discount stay at zero or above.");
      const amount = Math.max(0, round2(qty * rate - discount));
      return { fuel, qty, rate, discount, amount, kind, unit };
    });
    if (!lines.length) throw bad("Add a fuel or product line.");
    return lines;
  }

  function resolveGstRate(outlet, rateOverride) {
    if (rateOverride != null && Number.isFinite(Number(rateOverride))) {
      return Math.max(0, Number(rateOverride));
    }
    const bill = outlet.bill && typeof outlet.bill === "object" ? outlet.bill : {};
    if (bill.gstRate != null && Number.isFinite(Number(bill.gstRate))) {
      return Math.max(0, Number(bill.gstRate));
    }
    return 0;
  }

  function billGrandTotal(lines, outlet, rateOverride) {
    const lineSum = round2(lines.reduce((sum, line) => sum + line.amount, 0));
    const gstin = String(outlet.gstin || "").trim();
    if (!gstin) return lineSum;
    const bill = outlet.bill && typeof outlet.bill === "object" ? outlet.bill : {};
    const showBreakup = bill.showGstBreakup !== false;
    if (!showBreakup) return lineSum;
    if (bill.pricesIncludeGst) return lineSum;
    const gstRate = resolveGstRate(outlet, rateOverride);
    if (!(gstRate > 0)) return lineSum;
    // GST on product / lube lines only — fuel stays outside the tax base.
    const productSum = round2(
      lines.filter((line) => line.kind === "product").reduce((sum, line) => sum + line.amount, 0),
    );
    if (!(productSum > 0)) return lineSum;
    // gstRate is total GST; CGST + SGST each take half, so the grand total still adds the full rate.
    const tax = round2(productSum * (gstRate / 100));
    return round2(lineSum + tax);
  }

  function outletBillAddress(outlet) {
    const line = String(outlet?.address ?? "").trim();
    const place = [outlet?.city, outlet?.state].map((part) => String(part ?? "").trim()).filter(Boolean).join(", ");
    const pin = String(outlet?.pincode ?? "").trim();
    const tail = [place, pin].filter(Boolean).join(" - ");
    if (!tail) return line;
    if (!line) return tail;
    return `${line}, ${tail}`;
  }

  async function nextBillNo(outlet) {
    const { rows } = await pool.query(
      `SELECT COALESCE(MAX(NULLIF(split_part(bill_no, '-', 2), '')::int), 0) + 1 AS n
       FROM billing WHERE outlet_id = $1`,
      [outlet.id],
    );
    const n = Math.max(rows[0].n, Number(outlet.next_bill_no) || 1);
    return { n, label: `${outlet.code}-${String(n).padStart(5, "0")}` };
  }

  app.get("/api/billing", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.query.outletId);
    const { rows } = await pool.query(
      `SELECT * FROM billing WHERE outlet_id = $1 ORDER BY billed_at DESC LIMIT 200`,
      [outlet.id],
    );
    const { rows: brand } = await pool.query(
      `SELECT company_image, banner_image FROM settings WHERE id = $1`,
      [outlet.settings_id],
    );
    const next = await nextBillNo(outlet);
    res.json({
      stationName: outlet.name,
      address: outletBillAddress(outlet),
      phone: outlet.phone || "",
      gstin: outlet.gstin || "",
      brand: outlet.brand || "",
      ownerWhatsapp: outlet.owner_whatsapp || "",
      nextBillNumber: next.n,
      nextBillNo: next.label,
      bill: outlet.bill && typeof outlet.bill === "object" ? outlet.bill : {},
      companyImage: brand[0]?.company_image || null,
      bannerImage: brand[0]?.banner_image || null,
      bills: rows.map(billDto),
    });
  }));

  app.post("/api/billing", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    const lines = billLines(req.body);
    const wanted = String(req.body?.paymentMode ?? "").trim();
    const { rows: methodRows } = await pool.query(
      `SELECT code, name, active FROM payment_methods WHERE outlet_id = $1`,
      [outlet.id],
    );
    const match = methodRows.find((row) => row.active && (row.code === wanted || row.name === wanted));
    const paymentMode = match?.name || wanted || "Cash";
    const billedAt = req.body?.billedAt ? new Date(req.body.billedAt) : new Date();
    if (Number.isNaN(billedAt.getTime())) throw bad("Pick a date and time.");
    const rateOverride = Object.prototype.hasOwnProperty.call(req.body ?? {}, "gstRate")
      ? req.body.gstRate
      : undefined;
    if (rateOverride != null && rateOverride !== "" && !Number.isFinite(Number(rateOverride))) {
      throw bad("GST % must be a number.");
    }
    if (rateOverride != null && Number(rateOverride) < 0) throw bad("GST % cannot be negative.");
    const gstRate = resolveGstRate(outlet, rateOverride);
    const total = billGrandTotal(lines, outlet, rateOverride);
    const next = await nextBillNo(outlet);
    const billNo = next.label;
    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO billing (
           settings_id, outlet_id, bill_no, billed_at, customer_name, customer_gstin, vehicle_no, mobile,
           payment_mode, pump_nozzle, attendant, lines, total, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)
         RETURNING *`,
        [
          outlet.settings_id,
          outlet.id,
          billNo,
          billedAt.toISOString(),
          String(req.body?.customerName ?? "").trim() || null,
          String(req.body?.customerGstin ?? "").trim().toUpperCase() || null,
          String(req.body?.vehicleNo ?? "").trim() || null,
          String(req.body?.mobile ?? "").trim() || null,
          paymentMode,
          String(req.body?.pumpNozzle ?? "").trim() || null,
          String(req.body?.attendant ?? "").trim() || null,
          JSON.stringify(lines),
          total,
          req.user.id,
        ],
      ));
    } catch (error) {
      if (error.code === "23505") throw bad("That bill number was just used. Save again.");
      throw error;
    }
    const { rows: snapped } = await pool.query(
      `UPDATE billing
       SET station_snapshot = COALESCE(station_snapshot, '{}'::jsonb) || jsonb_build_object('gstRate', $2::numeric)
       WHERE id = $1
       RETURNING *`,
      [rows[0].id, gstRate],
    );
    await pool.query(`UPDATE outlets SET next_bill_no = $2 WHERE id = $1`, [outlet.id, next.n + 1]);
    await log(req.user, outlet.id, "created", `Bill ${billNo}`, "billing", rows[0].id);
    const following = await nextBillNo({ ...outlet, next_bill_no: next.n + 1 });
    res.status(201).json({ bill: billDto(snapped[0] || rows[0]), nextBillNo: following.label });
  }));

  app.patch("/api/billing/:id/cancel", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.body?.outletId);
    if (!uuidList([req.params.id])) throw bad("Invalid bill ID.");
    const { rows: existing } = await pool.query(
      `SELECT id, bill_no, pdf_object_key FROM billing WHERE id = $1 AND outlet_id = $2`,
      [req.params.id, outlet.id],
    );
    if (!existing.length) throw bad("Bill not found.", 404);
    await clearBillPdfCache(pool, existing[0]);
    const { rows } = await pool.query(
      `UPDATE billing SET cancelled_at = COALESCE(cancelled_at, now()), pdf_object_key = NULL
       WHERE id = $1 AND outlet_id = $2 RETURNING *`,
      [req.params.id, outlet.id],
    );
    await log(req.user, outlet.id, "cancelled", `Bill ${rows[0].bill_no}`, "billing", rows[0].id);
    res.json(billDto(rows[0]));
  }));

  const FUEL_BRANDS = ["iocl", "bpcl", "hpcl", "nayara", "jio-bp", "shell", "reliance", "mrpl"];

  app.post("/api/outlets", wrap(async (req, res) => {
    if (req.user.role !== "owner" && req.user.role !== "super_admin") {
      throw bad("The dealer adds outlets.", 403);
    }
    const settingsId = req.user.settings_id;
    if (!settingsId) throw bad("Pick a dealer first.");
    const name = String(req.body?.name ?? "").trim();
    const code = String(req.body?.code ?? "").trim().toUpperCase();
    const phone = String(req.body?.phone ?? "").trim();
    const address = String(req.body?.address ?? "").trim();
    if (!name) throw bad("Outlet name is required.");
    if (!code) throw bad("Outlet code is required.");
    const taken = await pool.query(
      `SELECT id FROM outlets WHERE settings_id = $1 AND lower(code) = lower($2) LIMIT 1`,
      [settingsId, code],
    );
    if (taken.rows.length) throw bad("That outlet code is already used.");
    const { rows } = await pool.query(
      `INSERT INTO outlets (settings_id, name, code, phone, address)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, code, address, phone, brand`,
      [settingsId, name, code, phone || null, address || null],
    );
    const outlet = rows[0];
    await log(req.user, outlet.id, "created", name, "outlets", outlet.id);
    res.status(201).json({
      id: outlet.id,
      name: outlet.name,
      code: outlet.code,
      address: outlet.address,
      phone: outlet.phone,
      brand: outlet.brand,
    });
  }));

  app.patch("/api/outlets/:id", wrap(async (req, res) => {
    const body = req.body ?? {};
    const touchesBrand = Object.prototype.hasOwnProperty.call(body, "brand");
    const stationKeys = ["name", "code", "address", "phone", "gstin", "ownerWhatsapp", "nextBillNo"];
    const profileKeys = ["city", "state", "pincode", "businessType", "opensAt", "closesAt", "openDays", "bill", "messages", "dealerName", "email"];
    const touchesStation = stationKeys.some((key) => Object.prototype.hasOwnProperty.call(body, key));
    const touchesProfile = profileKeys.some((key) => Object.prototype.hasOwnProperty.call(body, key));
    const touchesGeo = Object.prototype.hasOwnProperty.call(body, "geo");
    if (!touchesBrand && !touchesStation && !touchesProfile && !touchesGeo) throw bad("Nothing to save.");
    if (touchesGeo && !["owner", "super_admin", "manager", "admin", "hr"].includes(req.user.role)) {
      throw bad("Only the dealer, a manager, an admin or HR can set the check-in area.", 403);
    }
    const geo = touchesGeo ? parseGeoBody(body.geo) : null;
    if (touchesBrand && req.user.role !== "owner" && req.user.role !== "super_admin") {
      throw bad("The dealer sets the company.", 403);
    }
    if (touchesStation && !["owner", "super_admin", "manager"].includes(req.user.role)) {
      throw bad("The dealer saves the bill settings.", 403);
    }
    const outlet = await assertOutlet(pool, req.user, req.params.id);
    let brand = null;
    if (touchesBrand) {
      brand = String(body.brand ?? "").trim();
      if (brand && !FUEL_BRANDS.includes(brand)) throw bad("Pick a company from the list.");
    }
    const name = String(body.name ?? "").trim();
    if (Object.prototype.hasOwnProperty.call(body, "name") && !name) throw bad("Station name is required.");
    const code = String(body.code ?? "").trim();
    if (Object.prototype.hasOwnProperty.call(body, "code") && !code) throw bad("Outlet code is required.");
    if (code) {
      const taken = await pool.query(
        `SELECT id FROM outlets WHERE settings_id = $1 AND code = $2 AND id <> $3 LIMIT 1`,
        [outlet.settings_id, code, outlet.id],
      );
      if (taken.rows.length) throw bad("That outlet code is already used.");
    }
    let nextNo = null;
    if (Object.prototype.hasOwnProperty.call(body, "nextBillNo")) {
      nextNo = Math.round(Number(body.nextBillNo));
      if (!Number.isFinite(nextNo) || nextNo < 1) throw bad("Next bill number starts at 1.");
    }
    await pool.query(
      `UPDATE outlets SET
         brand = CASE WHEN $2 THEN $3 ELSE brand END,
         name = CASE WHEN $4 THEN $5 ELSE name END,
         code = CASE WHEN $6 THEN $7 ELSE code END,
         address = CASE WHEN $8 THEN $9 ELSE address END,
         phone = CASE WHEN $10 THEN $11 ELSE phone END,
         gstin = CASE WHEN $12 THEN $13 ELSE gstin END,
         owner_whatsapp = CASE WHEN $14 THEN $15 ELSE owner_whatsapp END,
         next_bill_no = CASE WHEN $16 THEN $17 ELSE next_bill_no END
       WHERE id = $1`,
      [
        outlet.id,
        touchesBrand,
        brand,
        Object.prototype.hasOwnProperty.call(body, "name"),
        name,
        Object.prototype.hasOwnProperty.call(body, "code"),
        code,
        Object.prototype.hasOwnProperty.call(body, "address"),
        String(body.address ?? "").trim() || null,
        Object.prototype.hasOwnProperty.call(body, "phone"),
        String(body.phone ?? "").trim() || null,
        Object.prototype.hasOwnProperty.call(body, "gstin"),
        String(body.gstin ?? "").trim() || null,
        Object.prototype.hasOwnProperty.call(body, "ownerWhatsapp"),
        String(body.ownerWhatsapp ?? "").trim() || null,
        nextNo != null,
        nextNo,
      ],
    );
    if (touchesGeo) {
      await pool.query(
        `UPDATE outlets SET geo_lat = $2, geo_lng = $3, geo_radius = $4, geo_enforce = $5 WHERE id = $1`,
        [outlet.id, geo?.lat ?? null, geo?.lng ?? null, geo?.radius ?? null, geo?.enforce ?? false],
      );
      // Face and QR check-in are judged against the area, so they cannot stay on once the area is gone.
      if (!geo) await pool.query(`UPDATE outlets SET attendance_mode = 'gps' WHERE id = $1`, [outlet.id]);
      await log(req.user, outlet.id, "updated", geo ? `Check-in area set (${geo.radius} m${geo.enforce ? ", enforced" : ""})` : "Check-in area removed", "outlets", outlet.id);
    }
    if (touchesProfile) {
      const days = Array.isArray(body.openDays) ? body.openDays.slice(0, 7).map((day) => day === true) : [];
      while (days.length < 7) days.push(false);
      const bill = body.bill && typeof body.bill === "object" && !Array.isArray(body.bill) ? body.bill : {};
      const messages = body.messages && typeof body.messages === "object" && !Array.isArray(body.messages) ? body.messages : {};
      await pool.query(
        `UPDATE outlets SET
           city = CASE WHEN $2 THEN $3 ELSE city END,
           state = CASE WHEN $4 THEN $5 ELSE state END,
           pincode = CASE WHEN $6 THEN $7 ELSE pincode END,
           business_type = CASE WHEN $8 THEN $9 ELSE business_type END,
           opens_at = CASE WHEN $10 THEN $11 ELSE opens_at END,
           closes_at = CASE WHEN $12 THEN $13 ELSE closes_at END,
           open_days = CASE WHEN $14 THEN $15::jsonb ELSE open_days END,
           bill = CASE WHEN $16 THEN $17::jsonb ELSE bill END,
           messages = CASE WHEN $18 THEN $19::jsonb ELSE messages END
         WHERE id = $1`,
        [
          outlet.id,
          Object.prototype.hasOwnProperty.call(body, "city"),
          String(body.city ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "state"),
          String(body.state ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "pincode"),
          String(body.pincode ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "businessType"),
          String(body.businessType ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "opensAt"),
          String(body.opensAt ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "closesAt"),
          String(body.closesAt ?? "").trim() || null,
          Object.prototype.hasOwnProperty.call(body, "openDays"),
          JSON.stringify(days),
          Object.prototype.hasOwnProperty.call(body, "bill"),
          JSON.stringify(bill),
          Object.prototype.hasOwnProperty.call(body, "messages"),
          JSON.stringify(messages),
        ],
      );
      const dealerName = String(body.dealerName ?? "").trim();
      const email = String(body.email ?? "").trim();
      if (Object.prototype.hasOwnProperty.call(body, "dealerName") || Object.prototype.hasOwnProperty.call(body, "email")) {
        await pool.query(
          `UPDATE users SET
             name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
             email = CASE WHEN $3 <> '' THEN $3 ELSE email END
           WHERE settings_id = $1 AND role = 'owner'`,
          [outlet.settings_id, dealerName, email],
        );
      }
    }
    await log(req.user, outlet.id, "updated", touchesStation || touchesProfile || touchesGeo ? "Outlet saved" : (brand ? `Company set to ${brand}` : "Company cleared"), "outlets", outlet.id);
    res.json({ id: outlet.id, brand: touchesBrand ? brand || null : outlet.brand ?? null });
  }));

  app.put("/api/outlets/:id/nozzles", wrap(async (req, res) => {
    const outlet = await assertOutlet(pool, req.user, req.params.id);
    if (!["owner", "super_admin"].includes(req.user.role)) throw bad("The dealer saves pumps.", 403);
    const pumps = Array.isArray(req.body?.pumps) ? req.body.pumps : null;
    if (!pumps) throw bad("Pumps are required.");
    await syncDeskEquipment(pool, {
      settingsId: outlet.settings_id,
      outletId: outlet.id,
      desk: { pumps },
      scope: { fuels: false, tanks: false, pumps: true },
    });
    await log(req.user, outlet.id, "updated", "Pumps saved", "equipment", outlet.id);
    res.json({ ok: true });
  }));

  app.patch("/api/readings/:id", wrap(async (req, res) => {
    const found = await pool.query(
      `SELECT r.id, e.outlet_id FROM dip_readings r JOIN equipment e ON e.id = r.equipment_id WHERE r.id = $1`,
      [req.params.id],
    );
    const row = found.rows[0];
    if (!row) throw bad("Reading not found.", 404);
    await assertOutlet(pool, req.user, row.outlet_id);
    const note = String(req.body?.reviewNote ?? "").trim();
    if (!note) throw bad("Add a reason.");
    await pool.query(
      `UPDATE dip_readings SET review_note = $2, reviewed_at = now(), remarks = $2 WHERE id = $1`,
      [row.id, note],
    );
    await log(req.user, row.outlet_id, "review", note, "dip_readings", row.id);
    res.json({ id: row.id });
  }));

  app.patch("/api/dealer", wrap(async (req, res) => {
    const hasCompany = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "companyImage");
    const hasBanner = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "bannerImage");
    if (hasCompany || hasBanner) {
      if (!["owner", "admin"].includes(req.user.role)) throw bad("Only the account owner saves the company images.", 403);
      if (!req.user.settings_id) throw bad("Save the business profile in Settings first, then add the images.");
      const company = hasCompany ? storedImage(req.body.companyImage, "Company image") : null;
      const banner = hasBanner ? storedImage(req.body.bannerImage, "Banner image") : null;
      await pool.query(
        `UPDATE settings SET
           company_image = CASE WHEN $2 THEN $3 ELSE company_image END,
           banner_image = CASE WHEN $4 THEN $5 ELSE banner_image END
         WHERE id = $1`,
        [req.user.settings_id, hasCompany, company, hasBanner, banner],
      );
    }
    if (req.body?.auditorCanFileFindings != null) {
      await pool.query(
        `UPDATE settings SET auditor_can_file_findings = $2 WHERE id = $1`,
        [req.user.settings_id, Boolean(req.body.auditorCanFileFindings)],
      );
    }
    if (req.body?.schedule?.name) {
      await pool.query(
        `UPDATE settings SET schedules = schedules || $2::jsonb WHERE id = $1`,
        [req.user.settings_id, JSON.stringify([{ name: req.body.schedule.name, cadence: req.body.schedule.cadence || "" }])],
      );
    }
    const hasBusinessType = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "businessType");
    const hasBusinessName = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "businessName");
    const hasOfficeAddress = req.body != null && Object.prototype.hasOwnProperty.call(req.body, "officeAddress");
    if (hasBusinessType || hasBusinessName || hasOfficeAddress) {
      if (!["owner", "super_admin", "admin"].includes(req.user.role)) throw bad("You cannot save business profile.", 403);
      let settingsId = req.user.settings_id;
      if (!settingsId && req.body.outletId) {
        const outlet = await assertOutlet(pool, req.user, req.body.outletId);
        settingsId = outlet.settings_id;
      }
      if (!settingsId && req.user.role === "admin") {
        const created = await pool.query(
          `INSERT INTO settings (auto_approve_below, variance_alert, tenant_kind)
           VALUES (500, 200, 'attendance_business')
           RETURNING id`,
        );
        settingsId = created.rows[0].id;
        await pool.query(`UPDATE users SET settings_id = $2 WHERE id = $1`, [req.user.id, settingsId]);
        req.user.settings_id = settingsId;
      }
      if (!settingsId) throw bad("Pick a dealer first.");
      const current = await pool.query(
        `SELECT business_type, business_name, office_address FROM settings WHERE id = $1`,
        [settingsId],
      );
      const row = current.rows[0] ?? {};
      const businessType = hasBusinessType ? String(req.body.businessType ?? "").trim() : String(row.business_type ?? "").trim();
      const businessName = hasBusinessName ? String(req.body.businessName ?? "").trim() : String(row.business_name ?? "").trim();
      const officeAddress = hasOfficeAddress ? String(req.body.officeAddress ?? "").trim() : String(row.office_address ?? "").trim();
      if (!businessType) throw bad("Business type is required.");
      if (!businessName) throw bad("Business name is required.");
      if (!officeAddress) throw bad("Office address is required.");
      await pool.query(
        `UPDATE settings SET
           business_type = $2,
           business_name = $3,
           office_address = $4,
           tenant_kind = COALESCE(NULLIF(tenant_kind, ''), CASE WHEN $5 THEN 'attendance_business' ELSE tenant_kind END)
         WHERE id = $1`,
        [settingsId, businessType, businessName, officeAddress, req.user.role === "admin"],
      );
      const home = await pool.query(
        `SELECT id FROM outlets WHERE settings_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [settingsId],
      );
      if (home.rows[0]) {
        await pool.query(
          `UPDATE outlets SET name = $2, address = $3, business_type = $4 WHERE id = $1`,
          [home.rows[0].id, businessName, officeAddress, businessType],
        );
      } else if (req.user.role === "admin") {
        const codeBase = businessName.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 8) || "BIZ";
        await pool.query(
          `INSERT INTO outlets (settings_id, name, code, address, business_type)
           VALUES ($1, $2, $3, $4, $5)`,
          [settingsId, businessName, codeBase.slice(0, 12), officeAddress, businessType],
        );
      }
    }
    if (req.body?.attendance && typeof req.body.attendance === "object" && !Array.isArray(req.body.attendance)) {
      if (!["owner", "super_admin", "manager", "admin", "hr"].includes(req.user.role)) throw bad("You cannot save attendance settings.", 403);
      let settingsId = req.user.settings_id;
      if (!settingsId && req.body.outletId) {
        const outlet = await assertOutlet(pool, req.user, req.body.outletId);
        settingsId = outlet.settings_id;
      }
      if (!settingsId && req.user.role === "admin") {
        const created = await pool.query(
          `INSERT INTO settings (auto_approve_below, variance_alert, tenant_kind)
           VALUES (500, 200, 'attendance_business')
           RETURNING id`,
        );
        settingsId = created.rows[0].id;
        await pool.query(`UPDATE users SET settings_id = $2 WHERE id = $1`, [req.user.id, settingsId]);
        req.user.settings_id = settingsId;
      }
      if (!settingsId) throw bad("Pick a dealer first.");
      await pool.query(
        `UPDATE settings SET prefs = jsonb_set(
           COALESCE(prefs, '{}'::jsonb),
           '{attendance}',
           COALESCE(prefs->'attendance', '{}'::jsonb) || $2::jsonb,
           true
         ) WHERE id = $1`,
        [settingsId, JSON.stringify(req.body.attendance)],
      );
    }
    if (req.body?.prefs && typeof req.body.prefs === "object" && !Array.isArray(req.body.prefs)) {
      if (req.user.role !== "owner" && req.user.role !== "super_admin") throw bad("The dealer saves settings.", 403);
      if (!req.user.settings_id) throw bad("Pick a dealer first.");
      await pool.query(`UPDATE settings SET prefs = $2::jsonb WHERE id = $1`, [req.user.settings_id, JSON.stringify(req.body.prefs)]);
    }
    if (req.body != null && Object.prototype.hasOwnProperty.call(req.body, "desk")) {
      if (req.user.role !== "owner" && req.user.role !== "super_admin") {
        throw bad("The dealer saves settings.", 403);
      }
      let settingsId = req.user.settings_id;
      let outlet = null;
      if (req.body.outletId) {
        outlet = await assertOutlet(pool, req.user, req.body.outletId);
        settingsId = outlet.settings_id;
      }
      if (!settingsId) throw bad("Pick a dealer first.");
      const desk = req.body.desk;
      if (!desk || typeof desk !== "object" || Array.isArray(desk)) throw bad("Settings must be an object.");
      const storedDesk = { ...desk };
      for (const key of ["basic", "fuels", "pumps", "tanks", "staff", "payments", "shifts", "invoice", "messages", "preferences"]) {
        delete storedDesk[key];
      }
      const encoded = JSON.stringify(storedDesk);
      if (encoded.length > 500000) throw bad("Settings are too large.");
      if (!outlet) {
        const found = await pool.query(
          `SELECT id, settings_id, code FROM outlets WHERE settings_id = $1 ORDER BY name LIMIT 1`,
          [settingsId],
        );
        outlet = found.rows[0] ?? null;
      }
      if (outlet) {
        await pool.query(`UPDATE outlets SET desk = $2::jsonb WHERE id = $1`, [outlet.id, encoded]);
        await applyOutletFromDesk(pool, outlet, desk, bad);
      } else {
        await pool.query(`UPDATE settings SET desk = $2::jsonb WHERE id = $1`, [settingsId, encoded]);
      }
    }
    await log(req.user, req.user.outlet_id, "settings", "Dealer settings updated", "settings", req.user.settings_id);
    res.json({ ok: true });
  }));

  app.post("/api/activity", wrap(async (req, res) => {
    const outletId = req.body?.outletId || null;
    if (outletId) await assertOutlet(pool, req.user, outletId);
    const action = String(req.body?.action ?? "").trim();
    if (!action) throw bad("Action is required.");
    const { rows } = await pool.query(
      `INSERT INTO activity (outlet_id, actor_id, action, detail, target_table, target_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [outletId, req.user.id, action, req.body?.detail || null, req.body?.targetTable || null, req.body?.targetId || null, req.body?.status || null],
    );
    res.status(201).json({ id: rows[0].id });
  }));

  registerExpenseCategories(app, { pool, wrap, bad, assertOutlet });
  registerFace(app, { pool, wrap, log });
  registerPeople(app, { pool, wrap, assertOutlet, log, signedUrl });
  registerAllowances(app, { pool, wrap, assertOutlet, log, signedUrl });
  registerShiftEntry(app, { pool, wrap, bad, assertOutlet, log, money, round2, payMode });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { registerWrites } from "./writes.mjs";

test("editing a fuel purchase adjusts tank stock so delete cannot hit the wrong tank", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE products (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), settings_id text, name text, kind text,
        purchase_price numeric(14,2), selling_price numeric(14,2), price_at timestamptz,
        created_at timestamptz DEFAULT now(), unit text, gst numeric, active boolean DEFAULT true
      );
      CREATE TABLE purchases (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, user_id text, shift_id text,
        kind text, status text, doc_no text, doc_date date, due_date date, amount numeric, charges numeric, net numeric,
        mode text, category text, reference text, note text, created_by text, decided_by text
      );
      CREATE TABLE purchase_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), purchase_id uuid REFERENCES purchases(id), product_id uuid,
        equipment_id text, description text, qty numeric, rate numeric, amount numeric, qty_received numeric
      );
      CREATE TABLE balances (outlet_id uuid, product_id uuid, on_hand numeric, min_qty numeric, PRIMARY KEY(outlet_id,product_id));
      CREATE TABLE sales (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, shift_id text);
      CREATE TABLE sale_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sale_id uuid);
      CREATE TABLE expenses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, shift_id text);
      CREATE TABLE banking (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, shift_id text);
      CREATE TABLE documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), outlet_id uuid, shift_id text, kind text, category text);
      CREATE TABLE document_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid);
      CREATE TABLE equipment (
        id uuid DEFAULT gen_random_uuid(), outlet_id uuid, product_id uuid, kind text, label text,
        live_qty numeric, active boolean DEFAULT true
      );
      CREATE TABLE activity (
        outlet_id text, actor_id text, action text, detail text, target_table text, target_id uuid
      );
      INSERT INTO products (settings_id,name,kind,purchase_price,selling_price)
        VALUES ('dealer','Diesel / HSD','fuel',90,110), ('dealer','Petrol / MS','fuel',100,125);
      INSERT INTO equipment (outlet_id,product_id,kind,label,live_qty)
        SELECT '00000000-0000-4000-8000-000000000001', id, 'tank', name, 10
        FROM products WHERE name='Diesel / HSD';
      INSERT INTO equipment (outlet_id,product_id,kind,label,live_qty)
        SELECT '00000000-0000-4000-8000-000000000001', id, 'tank', name, 7
        FROM products WHERE name='Petrol / MS';
    `);

    const routes = new Map();
    const app = Object.fromEntries(
      ["get", "post", "put", "patch", "delete"].map((method) => [
        method,
        (path, handler) => routes.set(`${method} ${path}`, handler),
      ]),
    );
    const client = {
      query: (sql, params) => db.query(sql, params),
      release() {},
    };
    const pool = { query: client.query, connect: async () => client };
    const bad = (message, status = 400) => Object.assign(new Error(message), { status });
    const outlet = {
      id: "00000000-0000-4000-8000-000000000001",
      settings_id: "dealer",
    };
    registerWrites(app, {
      pool,
      wrap: (handler) => handler,
      bad,
      assertOutlet: async () => outlet,
    });

    const user = { id: "owner", role: "owner", settings_id: "dealer" };
    const jsonRes = () => {
      let payload;
      return {
        status(code) {
          this.code = code;
          return this;
        },
        json(value) {
          payload = value;
          return value;
        },
        payload: () => payload,
      };
    };

    const createRes = jsonRes();
    await routes.get("post /api/documents")(
      {
        user,
        body: {
          outletId: outlet.id,
          kind: "purchase",
          status: "received",
          docDate: "2026-12-01",
          amount: 1100,
          net: 1100,
          lines: [{
            productName: "Diesel / HSD",
            qty: 100,
            qtyReceived: 100,
            rate: 11,
            sellingPrice: 110,
            amount: 1100,
          }],
        },
      },
      createRes,
    );
    const purchaseId = createRes.payload().id;
    const qty = async (name) => (
      await db.query(
        `SELECT e.live_qty::float AS qty
         FROM equipment e JOIN products p ON p.id = e.product_id
         WHERE p.name = $1`,
        [name],
      )
    ).rows[0].qty;

    assert.equal(await qty("Diesel / HSD"), 10.1);
    assert.equal(await qty("Petrol / MS"), 7);

    // Edit litres only — tank must move by the delta, not stay put.
    await routes.get("patch /api/documents/:id")(
      {
        user,
        params: { id: purchaseId },
        body: {
          amount: 6600,
          line: {
            description: "Diesel / HSD",
            qty: 6000,
            qtyReceived: 6000,
            rate: 1.1,
            amount: 6600,
          },
        },
      },
      jsonRes(),
    );
    assert.equal(await qty("Diesel / HSD"), 16);
    assert.equal(await qty("Petrol / MS"), 7);

    // Switch product on edit — old fuel reverses, new fuel receives.
    await routes.get("patch /api/documents/:id")(
      {
        user,
        params: { id: purchaseId },
        body: {
          amount: 6600,
          line: {
            description: "Petrol / MS",
            qty: 6000,
            qtyReceived: 6000,
            rate: 1.1,
            amount: 6600,
          },
        },
      },
      jsonRes(),
    );
    assert.equal(await qty("Diesel / HSD"), 10);
    assert.equal(await qty("Petrol / MS"), 13);

    await routes.get("delete /api/documents/:id")(
      {
        user,
        params: { id: purchaseId },
        body: { reason: "cleanup" },
      },
      jsonRes(),
    );
    assert.equal(await qty("Diesel / HSD"), 10);
    assert.equal(await qty("Petrol / MS"), 7);
  } finally {
    await db.close();
  }
});

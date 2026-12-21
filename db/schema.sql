-- Petroz dealer desk. Tables match the screens that are on:
-- Dashboard, DSR, Shifts, Sales, Dip, Stock, Lube / Products,
-- Credit customers, Staff, Attendance, Purchases, Expenses,
-- Banking, Exports, Activity log, Settings, Capital.
--
-- users.outlet_id is the one pump that person belongs to.
-- NULL means every outlet under that settings row (owner, auditor, a shared supplier).
-- shifts.duties is the people on that shift. One shift has many of them.
-- sales is forecourt and shop billing. sale_items is each product on a bill.
-- purchases and purchase_items are fuel and shop buying, including purchase orders.
-- banking is deposits, supplier transfers, and card or wallet settlements.
-- expenses is day-to-day costs and recurring bills.
-- capital is owner investment, withdrawal, and loan. transactions is the posted line for each of those.
-- capital is owner investment, withdrawal, and loan. transactions is the posted line for each of those.
-- documents is what is left: quotes, orders, credit receipts, salary, adjustments, and a locked DSR.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE user_role AS ENUM (
    'owner',
    'manager',
    'staff',
    'credit_customer',
    'auditor',
    'accounts_auditor',
    'supplier',
    'bank',
    'provider',
    'super_admin',
    'admin',
    'hr',
    'employee'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE staff_type AS ENUM (
    'cashier',
    'pump_boy',
    'supervisor',
    'air_boy',
    'dsm',
    'custom'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE credit_status AS ENUM (
    'clear',
    'restricted',
    'frozen',
    'blacklisted'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE product_kind AS ENUM ('fuel', 'lube', 'fmcg');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE equipment_kind AS ENUM ('tank', 'nozzle');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE shift_status AS ENUM (
    'upcoming',
    'open',
    'closed'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE investigation_status AS ENUM (
    'open',
    'proof_requested',
    'resolved'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE reading_kind AS ENUM ('opening', 'closing', 'dip');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE dip_status AS ENUM ('normal', 'difference', 'pending');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE document_kind AS ENUM (
    'quote',
    'order',
    'payment',
    'receipt',
    'salary',
    'adjustment',
    'dsr'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE pay_mode AS ENUM (
    'cash',
    'upi',
    'card',
    'credit',
    'neft',
    'rtgs',
    'imps',
    'cheque',
    'bank'
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auto_approve_below numeric(14, 2) NOT NULL DEFAULT 500,
  variance_alert numeric(14, 2) NOT NULL DEFAULT 200,
  auditor_can_file_findings boolean NOT NULL DEFAULT false,
  schedules jsonb NOT NULL DEFAULT '[]'::jsonb,
  company_image text,
  banner_image text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE settings ADD COLUMN IF NOT EXISTS company_image text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS banner_image text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS desk jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS prefs jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS business_type text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS business_name text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS office_address text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS tenant_kind text;

CREATE TABLE IF NOT EXISTS outlets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid NOT NULL REFERENCES settings (id),
  name text NOT NULL,
  code text NOT NULL,
  brand text,
  address text,
  phone text,
  gstin text,
  owner_whatsapp text,
  next_bill_no integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (settings_id, code)
);

ALTER TABLE outlets ADD COLUMN IF NOT EXISTS brand text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS gstin text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS owner_whatsapp text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS next_bill_no integer;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS desk jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS city text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS state text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS pincode text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS business_type text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS opens_at text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS closes_at text;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS open_days jsonb NOT NULL DEFAULT '[false,false,false,false,false,false,false]'::jsonb;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS bill jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE outlets ADD COLUMN IF NOT EXISTS messages jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE outlets o
SET desk = s.desk
FROM settings s
WHERE o.settings_id = s.id
  AND o.desk = '{}'::jsonb
  AND s.desk <> '{}'::jsonb
  AND (
    lower(o.name) = lower(COALESCE(s.desk->'basic'->>'outletName', ''))
    OR (SELECT count(*) FROM outlets x WHERE x.settings_id = s.id) = 1
  );

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid REFERENCES settings (id),
  outlet_id uuid REFERENCES outlets (id),
  role user_role NOT NULL,
  staff_type staff_type,
  name text NOT NULL,
  phone text,
  alt_phone text,
  email text,
  password_hash text,
  desk_code text,
  designation text,
  employee_code text,
  permission_grants text[] NOT NULL DEFAULT '{}',
  permission_revokes text[] NOT NULL DEFAULT '{}',
  manager_can_assign boolean NOT NULL DEFAULT false,
  address text,
  gstin text,
  customer_type text,
  vehicle text,
  credit_limit numeric(14, 2),
  credit_period_days integer,
  credit_status credit_status,
  dnd boolean NOT NULL DEFAULT false,
  bank_name text,
  account_no text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_settings_phone_uidx
  ON users (settings_id, phone)
  WHERE phone IS NOT NULL AND phone <> '';

ALTER TABLE users ADD COLUMN IF NOT EXISTS employee_code text;

CREATE UNIQUE INDEX IF NOT EXISTS users_settings_employee_code_uidx
  ON users (settings_id, lower(employee_code))
  WHERE employee_code IS NOT NULL AND employee_code <> '';

CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid NOT NULL REFERENCES settings (id),
  kind product_kind NOT NULL,
  name text NOT NULL,
  brand text,
  code text,
  hsn text,
  unit text,
  gst numeric(5, 2),
  discount numeric(5, 2) NOT NULL DEFAULT 0,
  purchase_price numeric(14, 2),
  selling_price numeric(14, 2),
  price_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS price_at timestamptz;
ALTER TABLE products ADD COLUMN IF NOT EXISTS discount numeric(5, 2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS equipment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  parent_id uuid REFERENCES equipment (id),
  product_id uuid REFERENCES products (id),
  kind equipment_kind NOT NULL,
  label text NOT NULL,
  capacity numeric(14, 3),
  live_qty numeric(14, 3) NOT NULL DEFAULT 0,
  meter numeric(14, 3) NOT NULL DEFAULT 0,
  tolerance numeric(14, 3),
  dip_chart jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'tank' AND parent_id IS NULL)
    OR (kind = 'nozzle' AND parent_id IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS balances (
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  product_id uuid NOT NULL REFERENCES products (id),
  on_hand numeric(14, 3) NOT NULL DEFAULT 0,
  min_qty numeric(14, 3) NOT NULL DEFAULT 0,
  PRIMARY KEY (outlet_id, product_id)
);

CREATE TABLE IF NOT EXISTS shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  label text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status shift_status NOT NULL DEFAULT 'upcoming',
  expected_cash numeric(14, 2) NOT NULL DEFAULT 0,
  declared_cash numeric(14, 2),
  closed_by uuid REFERENCES users (id),
  approved_by uuid REFERENCES users (id),
  unlock_reason text,
  investigation investigation_status,
  investigation_note text,
  duties jsonb NOT NULL DEFAULT '[]'::jsonb,
  entry jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dip_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id uuid REFERENCES shifts (id),
  equipment_id uuid NOT NULL REFERENCES equipment (id),
  user_id uuid REFERENCES users (id),
  kind reading_kind NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  mm numeric(14, 3),
  qty numeric(14, 3),
  book_qty numeric(14, 3),
  status dip_status,
  remarks text
);

CREATE TABLE IF NOT EXISTS sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid REFERENCES users (id),
  shift_id uuid REFERENCES shifts (id),
  status text NOT NULL DEFAULT 'open',
  doc_no text,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  tax numeric(14, 2) NOT NULL DEFAULT 0,
  charges numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL DEFAULT 0,
  mode pay_mode,
  category text,
  reference text,
  vehicle text,
  note text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    status IN (
      'draft', 'open', 'partial', 'approved', 'rejected', 'paid', 'pending',
      'settled', 'difference', 'failed', 'reversed', 'cancelled', 'locked',
      'sent', 'received', 'completed'
    )
  )
);

CREATE TABLE IF NOT EXISTS sale_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id uuid NOT NULL REFERENCES sales (id),
  product_id uuid REFERENCES products (id),
  equipment_id uuid REFERENCES equipment (id),
  description text,
  qty numeric(14, 3) NOT NULL DEFAULT 0,
  rate numeric(14, 4) NOT NULL DEFAULT 0,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  discount numeric(5, 2),
  gst numeric(5, 2),
  test_qty numeric(14, 3) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid REFERENCES users (id),
  shift_id uuid REFERENCES shifts (id),
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  doc_no text,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  tax numeric(14, 2) NOT NULL DEFAULT 0,
  charges numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL DEFAULT 0,
  mode pay_mode,
  category text,
  reference text,
  note text,
  created_by uuid REFERENCES users (id),
  decided_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind IN ('purchase', 'purchase_order')),
  CHECK (
    status IN (
      'draft', 'open', 'partial', 'approved', 'rejected', 'paid', 'pending',
      'settled', 'difference', 'failed', 'reversed', 'cancelled', 'locked',
      'sent', 'received', 'completed'
    )
  )
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL REFERENCES purchases (id),
  product_id uuid REFERENCES products (id),
  equipment_id uuid REFERENCES equipment (id),
  description text,
  qty numeric(14, 3) NOT NULL DEFAULT 0,
  rate numeric(14, 4) NOT NULL DEFAULT 0,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  qty_received numeric(14, 3)
);

CREATE TABLE IF NOT EXISTS banking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid REFERENCES users (id),
  counterparty_id uuid REFERENCES users (id),
  shift_id uuid REFERENCES shifts (id),
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  doc_no text,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  tax numeric(14, 2) NOT NULL DEFAULT 0,
  charges numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL DEFAULT 0,
  mode pay_mode,
  category text,
  reference text,
  note text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind IN ('deposit', 'transfer', 'settlement')),
  CHECK (
    status IN (
      'draft', 'open', 'partial', 'approved', 'rejected', 'paid', 'pending',
      'settled', 'difference', 'failed', 'reversed', 'cancelled', 'locked',
      'sent', 'received', 'completed'
    )
  )
);

CREATE TABLE IF NOT EXISTS expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid REFERENCES users (id),
  shift_id uuid REFERENCES shifts (id),
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  doc_no text,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  tax numeric(14, 2) NOT NULL DEFAULT 0,
  charges numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL DEFAULT 0,
  mode pay_mode,
  category text,
  note text,
  frequency text,
  next_due date,
  reimbursable boolean NOT NULL DEFAULT false,
  deduct_from_shift_cash boolean NOT NULL DEFAULT false,
  attachment text,
  created_by uuid REFERENCES users (id),
  decided_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind IN ('expense', 'expense_schedule')),
  CHECK (
    status IN (
      'draft', 'open', 'partial', 'approved', 'rejected', 'paid', 'pending',
      'settled', 'difference', 'failed', 'reversed', 'cancelled', 'locked',
      'sent', 'received', 'completed'
    )
  )
);

CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid REFERENCES users (id),
  counterparty_id uuid REFERENCES users (id),
  shift_id uuid REFERENCES shifts (id),
  parent_id uuid REFERENCES documents (id),
  kind document_kind NOT NULL,
  status text NOT NULL DEFAULT 'open',
  doc_no text,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  due_date date,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  tax numeric(14, 2) NOT NULL DEFAULT 0,
  charges numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL DEFAULT 0,
  mode pay_mode,
  category text,
  reference text,
  vehicle text,
  note text,
  frequency text,
  next_due date,
  reimbursable boolean NOT NULL DEFAULT false,
  deduct_from_shift_cash boolean NOT NULL DEFAULT false,
  attachment text,
  created_by uuid REFERENCES users (id),
  decided_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    status IN (
      'draft', 'open', 'partial', 'approved', 'rejected', 'paid', 'pending',
      'settled', 'difference', 'failed', 'reversed', 'cancelled', 'locked',
      'sent', 'received', 'completed'
    )
  )
);

CREATE TABLE IF NOT EXISTS document_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents (id),
  product_id uuid REFERENCES products (id),
  equipment_id uuid REFERENCES equipment (id),
  description text,
  qty numeric(14, 3) NOT NULL DEFAULT 0,
  rate numeric(14, 4) NOT NULL DEFAULT 0,
  amount numeric(14, 2) NOT NULL DEFAULT 0,
  qty_received numeric(14, 3)
);

CREATE TABLE IF NOT EXISTS attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  check_in timestamptz NOT NULL,
  check_out timestamptz,
  gps_ok boolean NOT NULL DEFAULT false,
  geofence_ok boolean NOT NULL DEFAULT false,
  selfie boolean NOT NULL DEFAULT false,
  spoof boolean NOT NULL DEFAULT false,
  device text,
  manual_by uuid REFERENCES users (id)
);

CREATE TABLE IF NOT EXISTS activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT now(),
  outlet_id uuid REFERENCES outlets (id),
  actor_id uuid REFERENCES users (id),
  action text NOT NULL,
  detail text,
  target_table text,
  target_id uuid,
  status text
);

CREATE INDEX IF NOT EXISTS outlets_settings_idx ON outlets (settings_id);
CREATE INDEX IF NOT EXISTS users_settings_idx ON users (settings_id);
CREATE INDEX IF NOT EXISTS users_role_idx ON users (role);
CREATE INDEX IF NOT EXISTS users_outlet_idx ON users (outlet_id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE products ADD COLUMN IF NOT EXISTS image_key text;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS flag text;
ALTER TABLE dip_readings ADD COLUMN IF NOT EXISTS review_note text;
ALTER TABLE dip_readings ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid REFERENCES outlets (id),
  settings_id uuid REFERENCES settings (id),
  kind text NOT NULL,
  name text NOT NULL,
  content_type text,
  object_key text NOT NULL,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS files_outlet_idx ON files (outlet_id, created_at DESC);

ALTER TABLE products ADD COLUMN IF NOT EXISTS settings_ref text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE equipment ADD COLUMN IF NOT EXISTS settings_ref text;
ALTER TABLE equipment ADD COLUMN IF NOT EXISTS pump_name text;
ALTER TABLE equipment ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
ALTER TABLE equipment ADD COLUMN IF NOT EXISTS dip_method text;
UPDATE equipment
SET pump_name = regexp_replace(label, ' N[0-9]+$', '')
WHERE kind = 'nozzle' AND (pump_name IS NULL OR pump_name = '');

CREATE UNIQUE INDEX IF NOT EXISTS products_settings_ref_uidx
  ON products (settings_id, settings_ref)
  WHERE settings_ref IS NOT NULL AND settings_ref <> '';

CREATE UNIQUE INDEX IF NOT EXISTS equipment_settings_ref_uidx
  ON equipment (outlet_id, settings_ref)
  WHERE settings_ref IS NOT NULL AND settings_ref <> '';

CREATE INDEX IF NOT EXISTS products_settings_idx ON products (settings_id);
CREATE INDEX IF NOT EXISTS equipment_outlet_idx ON equipment (outlet_id);
CREATE INDEX IF NOT EXISTS equipment_parent_idx ON equipment (parent_id);
CREATE INDEX IF NOT EXISTS balances_product_idx ON balances (product_id);
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS entry jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS closed_at timestamptz;

UPDATE shifts s
SET closed_at = COALESCE(
  (SELECT MAX(a.at) FROM activity a
   WHERE a.target_table = 'shifts' AND a.target_id = s.id
     AND a.action = 'shift'
     AND (a.detail IN ('Shift submitted', 'Shift closed') OR a.detail LIKE 'Variance %')),
  (SELECT MAX(r.at) FROM dip_readings r WHERE r.shift_id = s.id AND r.kind = 'closing')
)
WHERE s.status = 'closed' AND s.closed_at IS NULL;

CREATE INDEX IF NOT EXISTS shifts_closed_idx ON shifts (outlet_id, closed_at DESC) WHERE status = 'closed';

CREATE INDEX IF NOT EXISTS shifts_outlet_idx ON shifts (outlet_id, starts_at);
CREATE INDEX IF NOT EXISTS dip_readings_shift_idx ON dip_readings (shift_id);
CREATE INDEX IF NOT EXISTS dip_readings_equipment_idx ON dip_readings (equipment_id);
CREATE INDEX IF NOT EXISTS sales_outlet_idx ON sales (outlet_id, doc_date);
CREATE INDEX IF NOT EXISTS sales_user_idx ON sales (user_id);
CREATE INDEX IF NOT EXISTS sales_shift_idx ON sales (shift_id);
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS test_qty numeric(14, 3) NOT NULL DEFAULT 0;
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS gst numeric(5, 2);
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS discount numeric(5, 2);

CREATE INDEX IF NOT EXISTS sale_items_sale_idx ON sale_items (sale_id);
CREATE INDEX IF NOT EXISTS purchases_outlet_idx ON purchases (outlet_id, doc_date);
CREATE INDEX IF NOT EXISTS purchases_user_idx ON purchases (user_id);
CREATE INDEX IF NOT EXISTS purchase_items_purchase_idx ON purchase_items (purchase_id);
CREATE INDEX IF NOT EXISTS banking_outlet_idx ON banking (outlet_id, kind, doc_date);
CREATE INDEX IF NOT EXISTS expenses_outlet_idx ON expenses (outlet_id, kind, doc_date);
CREATE INDEX IF NOT EXISTS documents_outlet_idx ON documents (outlet_id, kind, doc_date);
CREATE INDEX IF NOT EXISTS documents_user_idx ON documents (user_id);
CREATE INDEX IF NOT EXISTS documents_parent_idx ON documents (parent_id);
CREATE INDEX IF NOT EXISTS documents_shift_idx ON documents (shift_id);
CREATE INDEX IF NOT EXISTS document_items_document_idx ON document_items (document_id);
CREATE INDEX IF NOT EXISTS attendance_user_idx ON attendance (user_id, check_in);
CREATE INDEX IF NOT EXISTS activity_outlet_idx ON activity (outlet_id, at);

CREATE TABLE IF NOT EXISTS billing (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid NOT NULL REFERENCES settings (id),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  bill_no text NOT NULL,
  billed_at timestamptz NOT NULL DEFAULT now(),
  customer_name text,
  vehicle_no text,
  mobile text,
  payment_mode text NOT NULL DEFAULT 'Cash',
  pump_nozzle text,
  attendant text,
  lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  total numeric(14, 2) NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outlet_id, bill_no)
);

CREATE INDEX IF NOT EXISTS billing_outlet_idx ON billing (outlet_id, billed_at DESC);

ALTER TABLE billing ADD COLUMN IF NOT EXISTS public_token text NOT NULL DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
ALTER TABLE billing ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE billing ADD COLUMN IF NOT EXISTS station_snapshot jsonb;
ALTER TABLE billing ADD COLUMN IF NOT EXISTS customer_gstin text;
ALTER TABLE billing ADD COLUMN IF NOT EXISTS pdf_object_key text;
CREATE UNIQUE INDEX IF NOT EXISTS billing_public_token_idx ON billing (public_token);

UPDATE billing b SET station_snapshot = jsonb_build_object(
  'name', o.name,
  'address', trim(both FROM concat_ws(', ',
    NULLIF(trim(COALESCE(o.address, '')), ''),
    NULLIF(trim(concat_ws(', ', NULLIF(trim(COALESCE(o.city, '')), ''), NULLIF(trim(COALESCE(o.state, '')), ''))), '')
  ) || CASE
    WHEN NULLIF(trim(COALESCE(o.pincode, '')), '') IS NULL THEN ''
    WHEN trim(COALESCE(o.address, '') || COALESCE(o.city, '') || COALESCE(o.state, '')) = '' THEN trim(o.pincode)
    ELSE ' - ' || trim(o.pincode)
  END),
  'phone', COALESCE(o.phone, ''),
  'gstin', COALESCE(o.gstin, ''), 'brand', COALESCE(o.brand, ''),
  'companyImage', s.company_image, 'bannerImage', s.banner_image,
  'tagline', COALESCE(o.bill->>'header', ''),
  'footer', COALESCE(o.bill->>'footer', ''),
  'showQr', COALESCE((o.bill->>'showQr')::boolean, true),
  'showThanks', COALESCE((o.bill->>'showThanks')::boolean, true),
  'showGstBreakup', COALESCE((o.bill->>'showGstBreakup')::boolean, true),
  'pricesIncludeGst', COALESCE((o.bill->>'pricesIncludeGst')::boolean, false),
  'gstRate', COALESCE((o.bill->>'gstRate')::numeric, 0)
)
FROM outlets o JOIN settings s ON s.id = o.settings_id
WHERE b.outlet_id = o.id AND b.station_snapshot IS NULL;

UPDATE billing b
SET station_snapshot = COALESCE(b.station_snapshot, '{}'::jsonb) || jsonb_build_object(
  'brand', COALESCE(o.brand, ''),
  'address', trim(both FROM concat_ws(', ',
    NULLIF(trim(COALESCE(o.address, '')), ''),
    NULLIF(trim(concat_ws(', ', NULLIF(trim(COALESCE(o.city, '')), ''), NULLIF(trim(COALESCE(o.state, '')), ''))), '')
  ) || CASE
    WHEN NULLIF(trim(COALESCE(o.pincode, '')), '') IS NULL THEN ''
    WHEN trim(COALESCE(o.address, '') || COALESCE(o.city, '') || COALESCE(o.state, '')) = '' THEN trim(o.pincode)
    ELSE ' - ' || trim(o.pincode)
  END)
)
FROM outlets o
WHERE b.outlet_id = o.id
  AND (
    b.station_snapshot->>'brand' IS NULL OR b.station_snapshot->>'brand' = ''
    OR b.station_snapshot->>'address' IS NULL OR b.station_snapshot->>'address' = ''
  );

CREATE OR REPLACE FUNCTION snapshot_bill_station() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  SELECT jsonb_build_object(
    'name', o.name,
    'address', trim(both FROM concat_ws(', ',
      NULLIF(trim(COALESCE(o.address, '')), ''),
      NULLIF(trim(concat_ws(', ', NULLIF(trim(COALESCE(o.city, '')), ''), NULLIF(trim(COALESCE(o.state, '')), ''))), '')
    ) || CASE
      WHEN NULLIF(trim(COALESCE(o.pincode, '')), '') IS NULL THEN ''
      WHEN trim(COALESCE(o.address, '') || COALESCE(o.city, '') || COALESCE(o.state, '')) = '' THEN trim(o.pincode)
      ELSE ' - ' || trim(o.pincode)
    END),
    'phone', COALESCE(o.phone, ''),
    'gstin', COALESCE(o.gstin, ''), 'brand', COALESCE(o.brand, ''),
    'companyImage', s.company_image, 'bannerImage', s.banner_image,
    'tagline', COALESCE(o.bill->>'header', ''),
    'footer', COALESCE(o.bill->>'footer', ''),
    'showQr', COALESCE((o.bill->>'showQr')::boolean, true),
    'showThanks', COALESCE((o.bill->>'showThanks')::boolean, true),
    'showGstBreakup', COALESCE((o.bill->>'showGstBreakup')::boolean, true),
    'pricesIncludeGst', COALESCE((o.bill->>'pricesIncludeGst')::boolean, false),
    'gstRate', COALESCE((o.bill->>'gstRate')::numeric, 0)
  ) INTO NEW.station_snapshot
  FROM outlets o JOIN settings s ON s.id = o.settings_id WHERE o.id = NEW.outlet_id;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS billing_station_snapshot ON billing;
CREATE TRIGGER billing_station_snapshot BEFORE INSERT ON billing
FOR EACH ROW EXECUTE FUNCTION snapshot_bill_station();

CREATE TABLE IF NOT EXISTS payment_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  sort integer NOT NULL DEFAULT 0,
  UNIQUE (outlet_id, code)
);

CREATE TABLE IF NOT EXISTS vendors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  service_type text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vendors_outlet_idx ON vendors (outlet_id, lower(name));

CREATE TABLE IF NOT EXISTS temp_credit_customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  vehicle text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS temp_credit_customers_outlet_idx ON temp_credit_customers (outlet_id, lower(name));

CREATE TABLE IF NOT EXISTS bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  bank_name text NOT NULL,
  account_number text NOT NULL,
  account_type text NOT NULL DEFAULT '',
  ifsc text NOT NULL DEFAULT '',
  holder_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO payment_methods (outlet_id, code, name, active, sort)
SELECT o.id, v.code, v.name, true, v.sort
FROM outlets o
CROSS JOIN (
  VALUES
    ('cash', 'Cash', 1),
    ('credit', 'Credit', 2),
    ('upi', 'UPI', 3),
    ('card', 'Card', 4),
    ('fleet', 'Fleet Card', 5),
    ('temp_credit', 'Temporary Credit', 6),
    ('pos', 'POS', 7)
) AS v(code, name, sort)
ON CONFLICT (outlet_id, code) DO NOTHING;

CREATE TABLE IF NOT EXISTS queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  user_id uuid NOT NULL REFERENCES users (id),
  category text NOT NULL,
  detail text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  reply text,
  created_by uuid REFERENCES users (id),
  decided_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('open', 'addressed', 'clarified'))
);

CREATE INDEX IF NOT EXISTS queries_outlet_idx ON queries (outlet_id, created_at DESC);

CREATE TABLE IF NOT EXISTS support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid REFERENCES outlets (id) ON DELETE CASCADE,
  number text NOT NULL,
  category text NOT NULL DEFAULT '',
  message text NOT NULL DEFAULT '',
  reply text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open',
  name text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  role text NOT NULL DEFAULT '',
  user_id uuid REFERENCES users (id),
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('open', 'closed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS support_tickets_number_idx ON support_tickets (number);
CREATE INDEX IF NOT EXISTS support_tickets_created_idx ON support_tickets (created_at DESC);
CREATE TABLE IF NOT EXISTS capital (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  kind text NOT NULL,
  party text NOT NULL,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  amount numeric(14, 2) NOT NULL,
  mode text NOT NULL DEFAULT 'cash',
  note text,
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind IN ('investment', 'withdrawal', 'loan', 'loan_repayment')),
  CHECK (mode IN ('cash', 'bank')),
  CHECK (amount > 0)
);

CREATE INDEX IF NOT EXISTS capital_outlet_idx ON capital (outlet_id, doc_date DESC);

CREATE TABLE IF NOT EXISTS transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id),
  capital_id uuid REFERENCES capital (id),
  kind text NOT NULL,
  party text NOT NULL,
  doc_date date NOT NULL DEFAULT CURRENT_DATE,
  amount numeric(14, 2) NOT NULL,
  mode text NOT NULL DEFAULT 'cash',
  note text,
  status text NOT NULL DEFAULT 'posted',
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind IN ('investment', 'withdrawal', 'loan', 'loan_repayment')),
  CHECK (mode IN ('cash', 'bank')),
  CHECK (status IN ('posted', 'reversed')),
  CHECK (amount > 0)
);

CREATE INDEX IF NOT EXISTS transactions_outlet_idx ON transactions (outlet_id, doc_date DESC);
CREATE INDEX IF NOT EXISTS transactions_capital_idx ON transactions (capital_id);

INSERT INTO capital (id, outlet_id, kind, party, doc_date, amount, mode, note, created_by, created_at)
SELECT d.id,
       d.outlet_id,
       CASE d.category
         WHEN 'capital_withdrawal' THEN 'withdrawal'
         WHEN 'capital_loan' THEN 'loan'
         ELSE 'investment'
       END,
       COALESCE(NULLIF(u.name, ''), 'Owner'),
       d.doc_date,
       d.net,
       CASE WHEN d.mode::text = 'bank' THEN 'bank' ELSE 'cash' END,
       d.note,
       d.created_by,
       d.created_at
FROM documents d
LEFT JOIN users u ON u.id = d.user_id
WHERE d.category IN ('capital_investment', 'capital_withdrawal', 'capital_loan')
  AND d.net > 0
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  tab text NOT NULL CHECK (tab IN ('customers', 'business', 'logins')),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  company text NOT NULL DEFAULT '',
  category text NOT NULL,
  phone text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  username text NOT NULL DEFAULT '',
  password_encrypted text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contacts_outlet_tab_idx ON contacts (outlet_id, tab);

INSERT INTO transactions (outlet_id, capital_id, kind, party, doc_date, amount, mode, note, status, created_by, created_at)
SELECT c.outlet_id, c.id, c.kind, c.party, c.doc_date, c.amount, c.mode, c.note, 'posted', c.created_by, c.created_at
FROM capital c
WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.capital_id = c.id);


DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT table_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'mode' AND udt_name = 'pay_mode'
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN mode TYPE text USING mode::text', rec.table_name);
  END LOOP;
END $$;

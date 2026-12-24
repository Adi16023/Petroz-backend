-- Plans, what each costs for each term, coupons, and what each tenant (a settings row) is subscribed to, invoiced and has paid.
CREATE TABLE IF NOT EXISTS plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product text NOT NULL CHECK (product IN ('Petrozz', 'Amigozz')),
  code text NOT NULL,
  name text NOT NULL,
  rank integer NOT NULL,
  attendance boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product, code)
);

CREATE TABLE IF NOT EXISTS plan_prices (
  plan_id uuid NOT NULL REFERENCES plans (id) ON DELETE CASCADE,
  term text NOT NULL,
  months integer NOT NULL,
  price numeric(12, 2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (plan_id, term)
);

CREATE TABLE IF NOT EXISTS coupons (
  code text PRIMARY KEY,
  percent_off numeric(5, 2) NOT NULL CHECK (percent_off > 0 AND percent_off <= 100),
  active boolean NOT NULL DEFAULT true,
  expires_on date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid NOT NULL UNIQUE REFERENCES settings (id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES plans (id),
  term text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled', 'expired')),
  amount numeric(12, 2) NOT NULL DEFAULT 0,
  coupon_code text REFERENCES coupons (code),
  started_on date NOT NULL DEFAULT current_date,
  renews_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS invoice_number_seq;

CREATE TABLE IF NOT EXISTS invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE,
  settings_id uuid NOT NULL REFERENCES settings (id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions (id) ON DELETE SET NULL,
  list_amount numeric(12, 2) NOT NULL,
  discount numeric(12, 2) NOT NULL DEFAULT 0,
  amount numeric(12, 2) NOT NULL,
  coupon_code text REFERENCES coupons (code),
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('due', 'paid', 'void')),
  issued_on date NOT NULL DEFAULT current_date,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
  settings_id uuid NOT NULL REFERENCES settings (id) ON DELETE CASCADE,
  amount numeric(12, 2) NOT NULL,
  method text NOT NULL DEFAULT 'cash',
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded', 'partly_refunded', 'failed')),
  refunded numeric(12, 2) NOT NULL DEFAULT 0,
  paid_at timestamptz NOT NULL DEFAULT now()
);

-- Expiry. A subscription stops (the tenant goes inactive) on expires_on: the term end plus the plan's free days,
-- or the end of the month for a plan that ends at month end, or the trial length for a trial.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS trial_days integer CHECK (trial_days IS NULL OR trial_days > 0);
ALTER TABLE plan_prices ADD COLUMN IF NOT EXISTS grace_days integer CHECK (grace_days IS NULL OR grace_days >= 0);
ALTER TABLE plan_prices ADD COLUMN IF NOT EXISTS month_end boolean NOT NULL DEFAULT false;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expires_on date;

-- The first day a tenant is inactive. A trial of 7 days started on day 1 is inactive from day 8.
CREATE OR REPLACE FUNCTION plan_expiry(start date, months integer, grace integer, month_end boolean, trial_days integer)
RETURNS date LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN trial_days IS NOT NULL THEN start + trial_days
    WHEN month_end THEN (date_trunc('month', start + (months || ' months')::interval) + interval '1 month')::date
    ELSE (start + (months || ' months')::interval)::date + COALESCE(grace, 0)
  END
$$;

-- Petrozz: Basic (no attendance) and Pro (with attendance), billed for 6 months, 1 year or 2 years.
-- Amigozz: Basic, Pro and Max, billed monthly or yearly. Prices are starting figures; the Plans page shows them.
INSERT INTO plans (product, code, name, rank, attendance) VALUES
  ('Petrozz', 'basic', 'Basic', 1, false),
  ('Petrozz', 'pro', 'Pro', 2, true),
  ('Amigozz', 'basic', 'Basic', 1, true),
  ('Amigozz', 'pro', 'Pro', 2, true),
  ('Amigozz', 'max', 'Max', 3, true)
ON CONFLICT (product, code) DO NOTHING;

INSERT INTO plan_prices (plan_id, term, months, price)
SELECT p.id, t.term, t.months, t.price
FROM plans p
JOIN (VALUES
  ('Petrozz', 'basic', '6 months', 6, 6000), ('Petrozz', 'basic', '1 year', 12, 10800), ('Petrozz', 'basic', '2 years', 24, 19200),
  ('Petrozz', 'pro', '6 months', 6, 9000), ('Petrozz', 'pro', '1 year', 12, 16200), ('Petrozz', 'pro', '2 years', 24, 28800),
  ('Amigozz', 'basic', 'Monthly', 1, 499), ('Amigozz', 'basic', 'Yearly', 12, 4990),
  ('Amigozz', 'pro', 'Monthly', 1, 999), ('Amigozz', 'pro', 'Yearly', 12, 9990),
  ('Amigozz', 'max', 'Monthly', 1, 1999), ('Amigozz', 'max', 'Yearly', 12, 19990)
) AS t (product, code, term, months, price) ON t.product = p.product AND t.code = p.code
ON CONFLICT (plan_id, term) DO NOTHING;

INSERT INTO plans (product, code, name, rank, attendance, trial_days) VALUES
  ('Petrozz', 'trial', 'Trial', 0, true, 7),
  ('Amigozz', 'trial', 'Trial', 0, true, 7)
ON CONFLICT (product, code) DO NOTHING;

INSERT INTO plan_prices (plan_id, term, months, price, grace_days)
SELECT id, 'Trial', 0, 0, 0 FROM plans WHERE code = 'trial'
ON CONFLICT (plan_id, term) DO NOTHING;

-- Free days after the paid term, once, for prices nobody has configured yet: 6 months +15, 1 year +30, 2 years +60,
-- Yearly +30, and Monthly ends at the end of the month.
UPDATE plan_prices SET
  grace_days = CASE term WHEN '6 months' THEN 15 WHEN '1 year' THEN 30 WHEN '2 years' THEN 60 WHEN 'Yearly' THEN 30 ELSE 0 END,
  month_end = (term = 'Monthly')
WHERE grace_days IS NULL;

CREATE TABLE IF NOT EXISTS plan_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settings_id uuid NOT NULL REFERENCES settings (id) ON DELETE CASCADE,
  from_plan_id uuid REFERENCES plans (id),
  from_term text,
  to_plan_id uuid NOT NULL REFERENCES plans (id),
  to_term text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('upgrade', 'downgrade', 'change')),
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- The free coupon is FREE100 (it was first seeded as Free100): move anything that used the old spelling.
INSERT INTO coupons (code, percent_off) VALUES ('FREE100', 100) ON CONFLICT (code) DO NOTHING;
UPDATE subscriptions SET coupon_code = 'FREE100' WHERE coupon_code = 'Free100';
UPDATE invoices SET coupon_code = 'FREE100' WHERE coupon_code = 'Free100';
DELETE FROM coupons WHERE code = 'Free100';

-- Every tenant that exists and has no subscription yet goes on its product's Pro plan (Petrozz: 1 year, Amigozz: yearly),
-- invoiced at the list price, 100% off with FREE100, and paid in cash.
DO $$
DECLARE
  tenant record;
  chosen record;
  sub uuid;
  inv uuid;
BEGIN
  FOR tenant IN
    SELECT s.id, CASE WHEN s.tenant_kind = 'attendance_business' THEN 'Amigozz' ELSE 'Petrozz' END AS product
    FROM settings s
    WHERE NOT EXISTS (SELECT 1 FROM subscriptions x WHERE x.settings_id = s.id)
    ORDER BY s.created_at
  LOOP
    SELECT p.id AS plan_id, pp.term, pp.months, pp.price, pp.grace_days, pp.month_end INTO chosen
    FROM plans p JOIN plan_prices pp ON pp.plan_id = p.id
    WHERE p.product = tenant.product AND p.code = 'pro' AND pp.term = CASE WHEN tenant.product = 'Petrozz' THEN '1 year' ELSE 'Yearly' END;
    CONTINUE WHEN chosen.plan_id IS NULL;
    INSERT INTO subscriptions (settings_id, plan_id, term, amount, coupon_code, started_on, renews_on, expires_on)
    VALUES (tenant.id, chosen.plan_id, chosen.term, 0, 'FREE100', current_date, (current_date + (chosen.months || ' months')::interval)::date, plan_expiry(current_date, chosen.months, chosen.grace_days, chosen.month_end, NULL))
    RETURNING id INTO sub;
    INSERT INTO invoices (number, settings_id, subscription_id, list_amount, discount, amount, coupon_code, status)
    VALUES ('FTZ-' || to_char(current_date, 'YYYY') || '-' || lpad(nextval('invoice_number_seq')::text, 4, '0'), tenant.id, sub, chosen.price, chosen.price, 0, 'FREE100', 'paid')
    RETURNING id INTO inv;
    INSERT INTO payments (invoice_id, settings_id, amount, method, status) VALUES (inv, tenant.id, 0, 'cash', 'paid');
  END LOOP;
END $$;

-- Subscriptions made before expiry existed get theirs from their plan's settings.
UPDATE subscriptions sub SET expires_on = plan_expiry(sub.started_on, pp.months, pp.grace_days, pp.month_end, p.trial_days)
FROM plans p, plan_prices pp
WHERE sub.expires_on IS NULL AND p.id = sub.plan_id AND pp.plan_id = sub.plan_id AND pp.term = sub.term;

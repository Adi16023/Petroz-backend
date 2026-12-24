-- Monthly allowances and the bills employees claim against them.
-- A limit applies from its month until a later row replaces it, so past months keep the amount they had.
-- An amount of 0 ends the allowance. `label` names an "other" allowance and is '' for the fixed types.
CREATE TABLE IF NOT EXISTS allowance_limits (
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('food', 'petrol', 'rent', 'travel', 'other')),
  label text NOT NULL DEFAULT '',
  from_month date NOT NULL,
  amount numeric(12, 2) NOT NULL CHECK (amount >= 0),
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (outlet_id, user_id, type, label, from_month)
);

CREATE TABLE IF NOT EXISTS allowance_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  outlet_id uuid NOT NULL REFERENCES outlets (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type text NOT NULL CHECK (type IN ('food', 'petrol', 'rent', 'travel', 'other')),
  label text NOT NULL DEFAULT '',
  amount numeric(12, 2) NOT NULL CHECK (amount > 0),
  spent_on date NOT NULL,
  note text,
  bill_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by uuid REFERENCES users (id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS allowance_claims_outlet_idx ON allowance_claims (outlet_id, status, spent_on DESC);
CREATE INDEX IF NOT EXISTS allowance_claims_user_idx ON allowance_claims (user_id, spent_on DESC);

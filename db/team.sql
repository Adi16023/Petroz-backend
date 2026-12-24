-- Fintoz team members sign in as users with a team_* role and no tenant. Pay is entered in the admin console.
CREATE TABLE IF NOT EXISTS team_pay (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  monthly_salary numeric(14, 2) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS team_incentives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  month text NOT NULL,
  title text NOT NULL,
  amount numeric(14, 2) NOT NULL,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS team_incentives_user_idx ON team_incentives (user_id, month);

CREATE TABLE IF NOT EXISTS team_payslips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  month text NOT NULL,
  basic numeric(14, 2) NOT NULL,
  incentives numeric(14, 2) NOT NULL DEFAULT 0,
  deductions numeric(14, 2) NOT NULL DEFAULT 0,
  net numeric(14, 2) NOT NULL,
  note text,
  issued_by uuid REFERENCES users (id) ON DELETE SET NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, month)
);

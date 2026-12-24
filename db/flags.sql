-- Page flags. A flag shows or hides one page. Missing rows mean "the default".
--   team_role: subject is a Fintoz team role (team_sales ...), page is a /work page.
--   plan:      subject is a plan id, page is a page of that plan's product.
--   tenant:    subject is a tenant (settings) id; it overrides the plan.
CREATE TABLE IF NOT EXISTS page_flags (
  scope text NOT NULL CHECK (scope IN ('team_role', 'plan', 'tenant')),
  subject text NOT NULL,
  page text NOT NULL,
  enabled boolean NOT NULL,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject, page)
);

-- Amigozz is attendance, so every Amigozz plan includes it.
UPDATE plans SET attendance = true WHERE product = 'Amigozz' AND attendance = false;

-- Reports the super admin generated. Each keeps the rows it was made from, so the history shows what was true that day.
CREATE TABLE IF NOT EXISTS admin_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('subscriptions', 'tenants', 'communication')),
  title text NOT NULL,
  product text,
  date_from date,
  date_to date,
  row_count integer NOT NULL DEFAULT 0,
  columns jsonb NOT NULL DEFAULT '[]',
  rows jsonb NOT NULL DEFAULT '[]',
  generated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_reports_created_idx ON admin_reports (created_at DESC);

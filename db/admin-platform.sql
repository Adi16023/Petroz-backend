-- Platform health history: one row per check of a service (API, database, each fintoz.co site, WhatsApp).
CREATE TABLE IF NOT EXISTS health_checks (
  id bigserial PRIMARY KEY,
  service text NOT NULL,
  status text NOT NULL CHECK (status IN ('operational', 'degraded', 'down', 'unconfigured')),
  latency_ms integer,
  detail text NOT NULL DEFAULT '',
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS health_checks_service_idx ON health_checks (service, checked_at DESC);

-- Add-ons are sold apart from plans. A row per company and add-on works like a feature flag.
CREATE TABLE IF NOT EXISTS addon_settings (
  addon text PRIMARY KEY,
  available boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_addons (
  settings_id uuid NOT NULL REFERENCES settings (id) ON DELETE CASCADE,
  addon text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (settings_id, addon)
);

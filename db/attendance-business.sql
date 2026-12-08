-- Business tenant fields for attendance (and other) settings rows.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS business_type text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS business_name text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS office_address text;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS tenant_kind text;

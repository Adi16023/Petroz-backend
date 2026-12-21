-- Every WhatsApp message Petrozz sends or receives through the Cloud API, with its delivery status.
CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  direction text NOT NULL CHECK (direction IN ('out', 'in')),
  outlet_id uuid REFERENCES outlets (id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'text',
  phone text NOT NULL,
  template text NOT NULL DEFAULT '',
  wamid text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'received')),
  error text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_wamid_uidx ON whatsapp_messages (wamid) WHERE wamid IS NOT NULL;
CREATE INDEX IF NOT EXISTS whatsapp_messages_outlet_idx ON whatsapp_messages (outlet_id, created_at DESC);

-- Which approved template each place in the app sends. No row means the built-in default (hello_world).
CREATE TABLE IF NOT EXISTS whatsapp_template_settings (
  purpose text PRIMARY KEY,
  template text NOT NULL,
  language text NOT NULL,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

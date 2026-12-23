-- Face verification. One reference face vector (an embedding, never a photo) per person, and the result of
-- comparing the face seen at each self check-in with it.
CREATE TABLE IF NOT EXISTS face_templates (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  embedding real[] NOT NULL,
  model text NOT NULL,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- face_ok: true matched, false mismatch or no vector sent, NULL when the person has no enrolled face (nothing to check).
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS face_ok boolean;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS face_score real;

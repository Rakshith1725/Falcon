BEGIN;
CREATE TABLE device_pairings (
  user_id text NOT NULL,
  org_id text NOT NULL,
  org_label text NOT NULL,
  name text NOT NULL,
  selector text NOT NULL UNIQUE,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, org_id)
);
CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  org_id text NOT NULL,
  name text NOT NULL,
  token_hash text UNIQUE,
  last_seen_at timestamptz
);
CREATE TABLE device_pairing_limits (
  bucket text PRIMARY KEY,
  resets_at timestamptz NOT NULL,
  attempts integer NOT NULL
);
COMMIT;

-- Cloudflare D1 schema for XMCL Shared Profiles (`xmcl-shared-profiles`)
CREATE TABLE IF NOT EXISTS shared_profiles (
  id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  runtime_json TEXT NOT NULL,
  mods_json TEXT NOT NULL,
  mod_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shared_profiles_owner_updated
  ON shared_profiles (owner_account_id, updated_at DESC);

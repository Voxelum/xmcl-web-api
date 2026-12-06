-- Cloudflare D1 schema for XMCL translations (`xmcl-translations`)
CREATE TABLE IF NOT EXISTS translations (
  locale TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('modrinth', 'curseforge')),
  project_id TEXT NOT NULL,
  content TEXT,
  content_type TEXT NOT NULL CHECK (content_type IN ('text/markdown', 'text/html')),
  source_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  access_count INTEGER NOT NULL DEFAULT 1,
  first_accessed_at TEXT NOT NULL,
  last_accessed_at TEXT NOT NULL,
  next_process_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  edge_sync_pending INTEGER NOT NULL DEFAULT 0 CHECK (edge_sync_pending IN (0, 1)),
  edge_sync_resume_at TEXT,
  PRIMARY KEY (locale, type, project_id)
);

CREATE INDEX IF NOT EXISTS idx_translations_due
  ON translations (next_process_at, edge_sync_pending DESC, access_count DESC);

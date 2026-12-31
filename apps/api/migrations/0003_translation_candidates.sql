-- Cover lease filtering and ranking without visiting content-bearing rows.
CREATE INDEX IF NOT EXISTS idx_translation_candidates ON translations (
  next_process_at, edge_sync_pending DESC, access_count DESC, status, lease_expires_at
);

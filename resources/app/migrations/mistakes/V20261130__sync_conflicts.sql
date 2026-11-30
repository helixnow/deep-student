-- @danger-ack: unique_constraint reason="Idempotent partial unique dedup index on newly formalized __sync_conflicts table"
CREATE TABLE IF NOT EXISTS __sync_conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('local','cloud')),
  data_json TEXT NOT NULL,
  data_hash TEXT NOT NULL DEFAULT '',
  winning_device_id TEXT,
  losing_device_id TEXT,
  detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolution TEXT
);

CREATE INDEX IF NOT EXISTS idx__sync_conflicts_unresolved
  ON __sync_conflicts(resolved_at) WHERE resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS idx__sync_conflicts_record
  ON __sync_conflicts(table_name, record_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx__sync_conflicts_dedup
  ON __sync_conflicts(table_name, record_id, side, data_hash)
  WHERE resolved_at IS NULL;

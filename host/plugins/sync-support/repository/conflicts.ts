/**
 * `conflict_resolver.rs` 的 SQL：冲突表结构、去重索引与写入（单点收敛于 repository/）。
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';

const CHECK_CONFLICT_TABLE = defineQuery<[], { count: number | bigint }>(
  "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = '__sync_conflicts'",
  { name: 'syncSupport.conflicts.hasTable' },
);

const CHECK_CONFLICT_DATA_HASH_COLUMN = defineQuery<[], { count: number | bigint }>(
  "SELECT COUNT(*) AS count FROM pragma_table_info('__sync_conflicts') WHERE name = 'data_hash'",
  { name: 'syncSupport.conflicts.hasDataHashColumn' },
);

const CHECK_CONFLICT_DEDUP_INDEX = defineQuery<[], { count: number | bigint }>(
  "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx__sync_conflicts_dedup'",
  { name: 'syncSupport.conflicts.hasDedupIndex' },
);

const DEDUP_UNRESOLVED_CONFLICTS_SQL = `
  DELETE FROM __sync_conflicts
  WHERE resolved_at IS NULL
    AND EXISTS (
      SELECT 1 FROM __sync_conflicts newer
      WHERE newer.resolved_at IS NULL
        AND newer.table_name = __sync_conflicts.table_name
        AND newer.record_id = __sync_conflicts.record_id
        AND newer.side = __sync_conflicts.side
        AND newer.data_hash = __sync_conflicts.data_hash
        AND newer.id > __sync_conflicts.id
    );
`;

const CREATE_CONFLICT_SCHEMA = `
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
`;

export function ensureConflictSchema(db: SqlExecutor): void {
  const existing = db.get(CHECK_CONFLICT_DEDUP_INDEX, []);
  if (existing !== undefined && Number(existing.count) > 0) return;
  const tableRow = db.get(CHECK_CONFLICT_TABLE, []);
  if (tableRow !== undefined && Number(tableRow.count) > 0) {
    const colRow = db.get(CHECK_CONFLICT_DATA_HASH_COLUMN, []);
    if (colRow === undefined || Number(colRow.count) === 0) {
      db.exec("ALTER TABLE __sync_conflicts ADD COLUMN data_hash TEXT NOT NULL DEFAULT ''");
    }
    db.exec(DEDUP_UNRESOLVED_CONFLICTS_SQL);
  }
  db.exec(CREATE_CONFLICT_SCHEMA);
}

export const hasUnsyncedChange = defineQuery<[string, string], { count: number | bigint }>(
  `SELECT COUNT(*) AS count FROM __change_log
   WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0`,
  { name: 'syncSupport.conflicts.hasUnsyncedChange' },
);

export const insertConflictRecord = defineQuery<
  [string, string, string, string, string, string | null, string | null],
  void
>(
  `INSERT INTO __sync_conflicts
   (table_name, record_id, side, data_json, data_hash, winning_device_id, losing_device_id)
   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
   ON CONFLICT(table_name, record_id, side, data_hash) WHERE resolved_at IS NULL
   DO NOTHING`,
  { name: 'syncSupport.conflicts.insert' },
);

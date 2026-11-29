/**
 * `conflict_resolver.rs` 的 SQL：冲突表结构、去重索引与写入（单点收敛于 repository/）。
 */
import type { SqlExecutor, SqlValue } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';

const CHECK_CONFLICT_TABLE = defineQuery<[], { count: number | bigint }>(
  "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = '__sync_conflicts'",
  { name: 'syncSupport.conflicts.hasTable' },
);

const CHECK_CONFLICT_DEDUP_INDEX = defineQuery<[], { count: number | bigint }>(
  "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = 'idx__sync_conflicts_dedup'",
  { name: 'syncSupport.conflicts.hasDedupIndex' },
);

const SYNC_CONFLICTS_CORE_COLUMNS = ['id', 'table_name', 'record_id', 'side', 'data_json', 'resolved_at'] as const;
const SYNC_CONFLICTS_OPTIONAL_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['data_hash', "TEXT NOT NULL DEFAULT ''"],
  ['winning_device_id', 'TEXT'],
  ['losing_device_id', 'TEXT'],
  ['detected_at', "TEXT NOT NULL DEFAULT ''"],
  ['resolution', 'TEXT'],
];

const CREATE_CONFLICT_TEMP_TABLE = `
  CREATE TABLE __sync_conflicts__upgrade_tmp (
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
`;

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

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
  return null;
}

function isResolvedLegacyConflictRow(row: Record<string, SqlValue>, columns: ReadonlySet<string>): boolean {
  if (columns.has('resolved_at')) {
    const val = row.resolved_at;
    return val !== null && val !== undefined && String(val).trim() !== '';
  }
  if (columns.has('resolved')) {
    const val = row.resolved;
    if (val === null || val === undefined) return false;
    if (typeof val === 'number' || typeof val === 'bigint') return Number(val) !== 0;
    const text = String(val).trim().toLowerCase();
    return text !== '' && text !== '0' && text !== 'false';
  }
  if (columns.has('status')) {
    const val = row.status;
    if (val === null || val === undefined) return false;
    const text = String(val).trim().toLowerCase();
    return text !== '' && text !== 'unresolved' && text !== 'pending' && text !== 'open';
  }
  return false;
}

function rebuildLegacyConflictTable(db: SqlExecutor, columns: ReadonlySet<string>): void {
  const fallbackDetectedAt = new Date().toISOString();
  const deduped = new Map<
    string,
    {
      tableName: string;
      recordId: string;
      side: 'local' | 'cloud';
      dataJson: string;
      dataHash: string;
      winningDeviceId: string | null;
      losingDeviceId: string | null;
      detectedAt: string;
    }
  >();

  if (
    columns.has('table_name')
    && columns.has('record_id')
    && (columns.has('local_data') || columns.has('remote_data') || columns.has('cloud_data'))
  ) {
    const orderClause = columns.has('id') ? ' ORDER BY id ASC' : '';
    const legacyRows = db.all<Record<string, SqlValue>>(`SELECT * FROM __sync_conflicts${orderClause}`);
    for (const row of legacyRows) {
      if (isResolvedLegacyConflictRow(row, columns)) continue;
      const tableName = typeof row.table_name === 'string' ? row.table_name.trim() : '';
      const recordId =
        row.record_id !== null && row.record_id !== undefined ? String(row.record_id).trim() : '';
      if (!tableName || !recordId) continue;

      const detectedAt =
        pickNonEmptyString(row.detected_at, row.created_at, row.timestamp) ?? fallbackDetectedAt;
      const winningDeviceId = pickNonEmptyString(row.winning_device_id);
      const losingDeviceId = pickNonEmptyString(row.losing_device_id);

      const candidates: Array<readonly ['local' | 'cloud', string]> = [];
      const localJson = columns.has('local_data') ? pickNonEmptyString(row.local_data) : null;
      if (localJson !== null) candidates.push(['local', localJson]);
      const cloudJson = pickNonEmptyString(
        columns.has('remote_data') ? row.remote_data : null,
        columns.has('cloud_data') ? row.cloud_data : null,
      );
      if (cloudJson !== null) candidates.push(['cloud', cloudJson]);

      for (const [side, dataJson] of candidates) {
        const dataHash = sha256HexSync(dataJson).slice(0, 32);
        const key = `${tableName}\u0000${recordId}\u0000${side}\u0000${dataHash}`;
        deduped.set(key, {
          tableName,
          recordId,
          side,
          dataJson,
          dataHash,
          winningDeviceId,
          losingDeviceId,
          detectedAt,
        });
      }
    }
  }

  db.exec('SAVEPOINT __sync_conflicts_upgrade');
  try {
    db.exec('DROP TABLE IF EXISTS __sync_conflicts__upgrade_tmp');
    db.exec(CREATE_CONFLICT_TEMP_TABLE);
    for (const entry of deduped.values()) {
      db.run(
        `INSERT INTO __sync_conflicts__upgrade_tmp
           (table_name, record_id, side, data_json, data_hash, winning_device_id, losing_device_id, detected_at, resolved_at, resolution)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)`,
        [
          entry.tableName,
          entry.recordId,
          entry.side,
          entry.dataJson,
          entry.dataHash,
          entry.winningDeviceId,
          entry.losingDeviceId,
          entry.detectedAt,
        ],
      );
    }
    db.exec('DROP TABLE __sync_conflicts');
    db.exec('ALTER TABLE __sync_conflicts__upgrade_tmp RENAME TO __sync_conflicts');
    db.exec('RELEASE SAVEPOINT __sync_conflicts_upgrade');
  } catch (error) {
    let rollbackFailed: unknown = null;
    try {
      db.exec('ROLLBACK TO SAVEPOINT __sync_conflicts_upgrade');
      db.exec('RELEASE SAVEPOINT __sync_conflicts_upgrade');
    } catch (rollbackError) {
      rollbackFailed = rollbackError;
    }
    if (rollbackFailed !== null && error instanceof Error && error.cause === undefined) {
      error.cause = rollbackFailed;
    }
    throw error;
  }
}

export function ensureConflictSchema(db: SqlExecutor): void {
  const tableRow = db.get(CHECK_CONFLICT_TABLE, []);
  const tableExists = tableRow !== undefined && Number(tableRow.count) > 0;
  if (tableExists) {
    const columnRows = db.all<{ name: unknown }>("PRAGMA table_info('__sync_conflicts')");
    const columns = new Set(columnRows.map((row) => String(row.name)));
    const hasCoreColumns = SYNC_CONFLICTS_CORE_COLUMNS.every((col) => columns.has(col));
    const existingIndex = db.get(CHECK_CONFLICT_DEDUP_INDEX, []);
    const hasDedupIndex = existingIndex !== undefined && Number(existingIndex.count) > 0;

    if (hasCoreColumns) {
      const missingOptional = SYNC_CONFLICTS_OPTIONAL_COLUMNS.filter(([col]) => !columns.has(col));
      if (hasDedupIndex && missingOptional.length === 0) return;
      for (const [column, definition] of missingOptional) {
        db.exec(`ALTER TABLE __sync_conflicts ADD COLUMN ${column} ${definition}`);
      }
      if (!hasDedupIndex) {
        db.exec(DEDUP_UNRESOLVED_CONFLICTS_SQL);
      }
    } else {
      rebuildLegacyConflictTable(db, columns);
    }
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

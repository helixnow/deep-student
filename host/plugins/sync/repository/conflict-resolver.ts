/**
 * 记录级冲突解决器（`conflict_resolver.rs` 移植）。
 */
import type { DatabaseHandle, SqlExecutor, SqlValue } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { SyncError } from '../src/errors.ts';
import { compareLwwTimestamps, lwwDevicePair, timestampValueToLwwString } from '../src/lww.ts';
import type { DbJson } from '../../../platform/util/lossless-json.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { canonicalizeSyncValueForCompare, differsSemantically, getRecordData, normalizeSqliteSecondDeleteTimestamp } from './record-data.ts';
import { stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import { ambiguousLegacyEditId, logicalRecordId, pluckSafe, syncCompositeKeyColumns, tableExists } from './sqlite-values.ts';
import { createHasherSync, sha256HexSync } from '../../../platform/crypto/sync.ts';
import { toHex } from '../../../platform/crypto/encoding.ts';
import { isRecordHeldByV5HeadCommit } from './v5-head-commit.ts';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function databaseError(detail: string): never {
  throw new SyncError(`Database error: ${detail}`);
}

export type ConflictPolicy = 'KeepCloud' | 'KeepLocal' | 'KeepLatest';
export type ConflictSide = 'Local' | 'Cloud';

export interface ConflictOutcome {
  winner: ConflictSide;
  loser: ConflictSide;
  winner_data: DbJson;
  loser_data: DbJson;
}

export interface ConflictRecordToSave {
  table_name: string;
  record_id: string;
  side: ConflictSide;
  data: DbJson;
  winning_device_id?: string | null;
  losing_device_id?: string | null;
  resolved_at?: string | null;
  resolution?: string | null;
}

/** 本地未同步变更查询（`local_has_unsynced_change`）。 */
export function localHasUnsyncedChange(db: SqlExecutor, tableName: string, recordId: string): boolean {
  if (!tableExists(db, '__change_log')) return false;
  try {
    if (syncCompositeKeyColumns(tableName)) {
      const key = logicalRecordId(tableName, recordId);
      const legacy = ambiguousLegacyEditId(tableName, key);
      return db.all<{ record_id: string; operation: string }>(
        'SELECT DISTINCT record_id, operation FROM __change_log WHERE table_name = ?1 AND sync_version = 0',
        [tableName],
      ).some(row => logicalRecordId(tableName, row.record_id) === key
        || (row.record_id === legacy && row.operation.toUpperCase() !== 'DELETE'));
    }
    return Number(pluckSafe<number | bigint>(
      db,
      'SELECT COUNT(*) FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0',
      [tableName, recordId],
    ) ?? 0) > 0;
  } catch {
    return false;
  }
}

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

/**
 * `ConflictResolver::ensure_conflict_table`.
 * Migrated production databases (`vfs` V20261129, `mistakes` V20261130) already own `__sync_conflicts`;
 * fast-path when present and keep idempotent schema fallback only for bare unit-test / unmigrated handles.
 */
export function ensureConflictTable(db: SqlExecutor): void {
  const exists = tableExists(db, '__sync_conflicts');
  try {
    if (exists) {
      const columnRows = db.all<{ name: unknown }>("PRAGMA table_info('__sync_conflicts')");
      const columns = new Set(columnRows.map((row) => String(row.name)));
      const hasCoreColumns = SYNC_CONFLICTS_CORE_COLUMNS.every((col) => columns.has(col));
      const hasDedupIndex = Number(pluckSafe<number | bigint>(
        db,
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx__sync_conflicts_dedup'",
      ) ?? 0) > 0;

      if (hasCoreColumns) {
        const missingOptional = SYNC_CONFLICTS_OPTIONAL_COLUMNS.filter(([col]) => !columns.has(col));
        if (hasDedupIndex && missingOptional.length === 0) return;
        for (const [column, definition] of missingOptional) {
          db.exec(`ALTER TABLE __sync_conflicts ADD COLUMN ${column} ${definition}`);
        }
        if (!hasDedupIndex) {
          db.exec(`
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
          `);
        }
      } else {
        rebuildLegacyConflictTable(db, columns);
      }
    }
    db.exec(`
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
    `);
  } catch (error) {
    databaseError(`创建 __sync_conflicts 失败: ${message(error)}`);
  }
}

/** `compute_data_hash`：规范化 JSON 的 SHA-256 前 16 字节 hex。 */
export function computeConflictDataHash(data: DbJson): string {
  const canonical = canonicalizeSyncValueForCompare(data);
  const encoded = stringifyJsonLossless(canonical);
  return toHex(createHasherSync('SHA-256').update(encoded).digest().subarray(0, 16));
}

/** `ConflictResolver::save_conflict_record`。 */
export function saveConflictRecord(db: SqlExecutor, record: ConflictRecordToSave): boolean {
  if ('transaction' in db && !db.inTransaction) {
    return (db as DatabaseHandle).transaction(tx => saveConflictRecord(tx, record), { behavior: 'immediate' });
  }
  if (isRecordHeldByV5HeadCommit(db, record)) {
    throw new SyncError('V5 head publication is unconfirmed for this record');
  }
  ensureConflictTable(db);
  const dataJson = stringifyJsonLossless(record.data);
  const dataHash = computeConflictDataHash(record.data);
  const resolvedAt = record.resolved_at ?? null;
  const resolution = record.resolution ?? null;
  try {
    const result = db.run(
      `INSERT INTO __sync_conflicts
       (table_name, record_id, side, data_json, data_hash, winning_device_id, losing_device_id, resolved_at, resolution)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(table_name, record_id, side, data_hash) WHERE resolved_at IS NULL
       DO NOTHING`,
      [
        record.table_name,
        record.record_id,
        record.side === 'Local' ? 'local' : 'cloud',
        dataJson,
        dataHash,
        record.winning_device_id ?? null,
        record.losing_device_id ?? null,
        resolvedAt,
        resolution,
      ],
    );
    return result.changes > 0;
  } catch (error) {
    databaseError(`写入冲突表失败: ${message(error)}`);
  }
}

function extractUpdatedAt(value: DbJson): string | null {
  if (!isJsonObject(value)) return null;
  return timestampValueToLwwString(value.updated_at);
}

export interface ConflictResolverOptions {
  policy: ConflictPolicy;
  hasPendingLocalChange?: boolean;
  /** Cloud 胜出、覆盖/删除本地行之前的快照钩子（history.rs）。 */
  snapshotLocalBeforeOverwrite?: (
    tableName: string,
    recordId: string,
    localData: DbJson,
  ) => void;
}

/** `ConflictResolver::resolve_one`。 */
export function resolveOne(
  db: SqlExecutor,
  change: EngineChange,
  idColumn: string,
  options: ConflictResolverOptions,
): ConflictOutcome | null {
  const { policy } = options;
  if (change.operation === 'Delete') {
    if (change.table_name === 'note_document_revisions') return null;
    if (!(options.hasPendingLocalChange ?? localHasUnsyncedChange(db, change.table_name, change.record_id))) return null;
    const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
    if (localData === null) return null;
    // If local already soft-deleted the row into Trash and cloud sends an explicit hard-purge,
    // allow the purge to proceed cleanly without raising a false conflict.
    if (
      change.hard_delete === true
      && isJsonObject(localData)
      && localData.deleted_at !== undefined
      && localData.deleted_at !== null
    ) {
      return null;
    }
    // Orphaned note resources whose parent note was already purged/replaced must not raise
    // a conflict solely because local background indexing touched index_state/indexed_at.
    if (
      change.table_name === 'resources'
      && isJsonObject(localData)
      && localData.source_table === 'notes'
      && tableExists(db, 'notes')
    ) {
      const stillReferenced = Boolean(
        db.pluck('SELECT EXISTS(SELECT 1 FROM notes WHERE resource_id = ?1)', [change.record_id]),
      );
      if (!stillReferenced) return null;
    }
    const cloudData: DbJson = null;
    const normalizedDeleteTs = normalizeSqliteSecondDeleteTimestamp(change.changed_at);
    let winner: ConflictSide;
    let loser: ConflictSide;
    if (policy === 'KeepCloud') {
      winner = 'Cloud';
      loser = 'Local';
    } else if (policy === 'KeepLocal') {
      winner = 'Local';
      loser = 'Cloud';
    } else {
      const localTimestamp = extractUpdatedAt(localData);
      if (localTimestamp !== null) {
        const [localDevice, cloudDevice] = lwwDevicePair(localData, null, change.source_device_id ?? null);
        const order = compareLwwTimestamps(
          localTimestamp,
          localDevice,
          stringifyJsonLossless(localData),
          normalizedDeleteTs,
          cloudDevice,
          '',
        );
        [winner, loser] = order < 0 ? ['Cloud', 'Local'] : ['Local', 'Cloud'];
      } else {
        [winner, loser] = ['Local', 'Cloud'];
      }
    }
    if (winner === 'Cloud') options.snapshotLocalBeforeOverwrite?.(change.table_name, change.record_id, localData);
    return {
      winner,
      loser,
      winner_data: winner === 'Cloud' ? cloudData : localData,
      loser_data: loser === 'Cloud' ? cloudData : localData,
    };
  }

  if (change.data === null || change.data === undefined) return null;
  const cloudData = change.data;
  if (!(options.hasPendingLocalChange ?? localHasUnsyncedChange(db, change.table_name, change.record_id))) return null;
  const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
  if (localData === null) return null;
  if (!differsSemantically(localData, cloudData, change.table_name)) return null;

  const cloudDeletedAt = isJsonObject(cloudData) ? cloudData.deleted_at : undefined;
  if (cloudDeletedAt !== undefined && cloudDeletedAt !== null && isJsonObject(localData)) {
    if (localData.deleted_at !== undefined && localData.deleted_at !== null) {
      return null;
    }
    const localMatchingDeletedAt: DbJson = { ...localData, deleted_at: cloudDeletedAt };
    if (!differsSemantically(localMatchingDeletedAt, cloudData)) {
      const localTs = extractUpdatedAt(localData);
      const cloudTs = extractUpdatedAt(cloudData) ?? change.changed_at;
      if (localTs === null || cloudTs === null) return null;
      const [localDev, cloudDev] = lwwDevicePair(localData, cloudData, change.source_device_id ?? null);
      if (compareLwwTimestamps(localTs, localDev, '', cloudTs, cloudDev, '') <= 0) {
        return null;
      }
    }
  }

  let winner: ConflictSide;
  let loser: ConflictSide;
  if (policy === 'KeepCloud') {
    winner = 'Cloud';
    loser = 'Local';
  } else if (policy === 'KeepLocal') {
    winner = 'Local';
    loser = 'Cloud';
  } else {
    const localTimestamp = extractUpdatedAt(localData);
    const cloudTimestamp = extractUpdatedAt(cloudData) ?? change.changed_at;
    if (localTimestamp !== null && cloudTimestamp !== null) {
      const [localDevice, cloudDevice] = lwwDevicePair(localData, cloudData, change.source_device_id ?? null);
      const order = compareLwwTimestamps(
        localTimestamp,
        localDevice,
        stringifyJsonLossless(localData),
        cloudTimestamp,
        cloudDevice,
        stringifyJsonLossless(cloudData),
      );
      [winner, loser] = order < 0 ? ['Cloud', 'Local'] : ['Local', 'Cloud'];
    } else if (localTimestamp !== null) {
      [winner, loser] = ['Local', 'Cloud'];
    } else if (cloudTimestamp !== null) {
      [winner, loser] = ['Cloud', 'Local'];
    } else {
      [winner, loser] = ['Local', 'Cloud'];
    }
  }

  if (winner === 'Cloud') options.snapshotLocalBeforeOverwrite?.(change.table_name, change.record_id, localData);
  return {
    winner,
    loser,
    winner_data: winner === 'Cloud' ? cloudData : localData,
    loser_data: loser === 'Cloud' ? cloudData : localData,
  };
}

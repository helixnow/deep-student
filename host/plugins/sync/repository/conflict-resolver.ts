/**
 * 记录级冲突解决器（`conflict_resolver.rs` 移植）。
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { SyncError } from '../src/errors.ts';
import { compareLwwTimestamps, lwwDevicePair, timestampValueToLwwString } from '../src/lww.ts';
import type { DbJson } from '../../../platform/util/lossless-json.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import { canonicalizeSyncValueForCompare, differsSemantically, getRecordData, normalizeSqliteSecondDeleteTimestamp } from './record-data.ts';
import { stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import { pluckSafe, tableExists } from './sqlite-values.ts';
import { createHasherSync } from '../../../platform/crypto/sync.ts';
import { toHex } from '../../../platform/crypto/encoding.ts';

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
}

/** 本地未同步变更查询（`local_has_unsynced_change`）。 */
export function localHasUnsyncedChange(db: SqlExecutor, tableName: string, recordId: string): boolean {
  if (!tableExists(db, '__change_log')) return false;
  try {
    return Number(pluckSafe<number | bigint>(
      db,
      'SELECT COUNT(*) FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0',
      [tableName, recordId],
    ) ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * `ConflictResolver::ensure_conflict_table`.
 * Migrated production databases (`vfs` V20261129, `mistakes` V20261130) already own `__sync_conflicts`;
 * fast-path when present and keep idempotent schema fallback only for bare unit-test / unmigrated handles.
 */
export function ensureConflictTable(db: SqlExecutor): void {
  const exists = tableExists(db, '__sync_conflicts');
  if (exists) {
    const hasDedupIndex = Number(pluckSafe<number | bigint>(
      db,
      "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx__sync_conflicts_dedup'",
    ) ?? 0) > 0;
    if (hasDedupIndex) return;
  }
  try {
    if (exists) {
      const hasDataHash = Number(pluckSafe<number | bigint>(
        db,
        "SELECT COUNT(*) FROM pragma_table_info('__sync_conflicts') WHERE name = 'data_hash'",
      ) ?? 0) > 0;
      if (!hasDataHash) {
        db.exec("ALTER TABLE __sync_conflicts ADD COLUMN data_hash TEXT NOT NULL DEFAULT ''");
      }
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
  ensureConflictTable(db);
  const dataJson = stringifyJsonLossless(record.data);
  const dataHash = computeConflictDataHash(record.data);
  try {
    const result = db.run(
      `INSERT INTO __sync_conflicts
       (table_name, record_id, side, data_json, data_hash, winning_device_id, losing_device_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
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
    if (!localHasUnsyncedChange(db, change.table_name, change.record_id)) return null;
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
  if (!localHasUnsyncedChange(db, change.table_name, change.record_id)) return null;
  const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
  if (localData === null) return null;
  if (!differsSemantically(localData, cloudData)) return null;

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

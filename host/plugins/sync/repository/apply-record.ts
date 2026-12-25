import { rustTrim } from '../../../platform/util/index.ts';
import { discardUnknownFieldsThrough, readStoredUnknownFields, replaceStoredUnknownFields, vaultUnknownFields } from './unknown-fields.ts';
import { blockedByOpaqueLegacyDelete } from './deletion-metadata.ts';
export { rehydrateUnknownFieldsIfColumnsExist } from './unknown-fields.ts';
import { getSafe } from './sqlite-values.ts';
import { availableNoteResourceHash } from './resource-hash.ts';
import { liveBlobReferences } from './apply-refcounts.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, SqlExecutor, SqlParam, StorageService } from '../../../platform/storage/api.ts';
import { fs } from '../src/local-runtime.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { serializeSyncChange } from '../src/change-payload.ts';
import { mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonFloat, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { canonicalLwwKey, compareLwwTimestamps, compareTimestamps, lwwDevicePair, lwwTimestampMillis, lwwWriterId, timestampValueToLwwString } from '../src/lww.ts';
import { chatCreationTime, replayUpsertTime } from './apply-order.ts';
import { forgetUpsertVersion, hasRowClock, readUpsertVersion, rememberUpsertVersion, rowClock } from './upsert-versions.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, mayBeSqliteDeleteCeiling, normalizeSqliteSecondDeleteTimestamp, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import { saveConflictRecord, ensureConflictTable, resolveOne } from './conflict-resolver.ts';
import {
  buildPrimaryKeyPredicate,
  allSafe,
  columnDeclaredType,
  ensureTableAllowedAndExists,
  getTableColumns,
  isLocalDerivedSyncColumn,
  jsonValueToAliasKey,
  jsonValueToSqlParam,
  logicalRecordId,
  parseRecordKeyValues,
  pluckSafe,
  primaryKeyColumns,
  quoteIdentifier,
  resolveLegacyCompositeUpsertId,
  rowToJson,
  selectWithTypes,
  syncCompositeKeyColumns,
  tableColumnNames,
  tableExists,
  tableHasColumn,
  tableInfo,
} from './sqlite-values.ts';
import {
  type ApplyChangeFailure,
  type ApplyChangesResult,
  type ApplyContext,
  type NoteHistoryHooks,
  beginApplySavepoint,
  databaseError,
  emptyApplyChangesResult,
  getDefaultNoteHistory,
  keyOf,
  message,
  releaseApplySavepoint,
  rollbackAndReleaseApplySavepoint,
  setDefaultNoteHistory,
  suppressEchoChangeLog,
} from './apply-shared.ts';
import { parseRfc3339, toRfc3339 } from '../../../platform/time/index.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

interface RecordVersion {
  changedAt: string;
  sourceDeviceId: string;
  sourceSeq: bigint;
  rowWriterId?: string | null;
  sqliteDeleteCeiling?: boolean;
}

export function ensureDeleteVersionsTable(db: SqlExecutor): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS __sync_delete_versions (
          table_name TEXT NOT NULL,
          record_id TEXT NOT NULL,
          changed_at TEXT NOT NULL,
          source_device_id TEXT NOT NULL,
          source_seq INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (table_name, record_id)
      );
    `);
  } catch (error) {
    databaseError(`创建 __sync_delete_versions 失败: ${message(error)}`);
  }
}

const COORDINATED_SYNC_DATABASES: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];

/** Local-only persisted HLC physical-ms upper bound (never triggers `__change_log`). */
export function ensureHlcFloorTable(db: SqlExecutor): void {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS __sync_hlc_floor (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          max_physical_ms INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
      );
    `);
  } catch (error) {
    databaseError(`创建 __sync_hlc_floor 失败: ${message(error)}`);
  }
}

export function readPersistedHlcFloorMs(db: SqlExecutor): number {
  if (!tableExists(db, '__sync_hlc_floor')) return 0;
  try {
    const row = getSafe(db, 'SELECT max_physical_ms FROM __sync_hlc_floor WHERE id = 1', []);
    if (row === undefined) return 0;
    const value = Number(row.max_physical_ms);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  } catch {
    return 0;
  }
}

export function advancePersistedHlcFloorMs(db: SqlExecutor, observedMs: number): number {
  if (!Number.isFinite(observedMs) || observedMs <= 0) return readPersistedHlcFloorMs(db);
  const candidate = Math.trunc(observedMs);
  ensureHlcFloorTable(db);
  const nowIso = toRfc3339();
  try {
    db.run(
      `INSERT INTO __sync_hlc_floor (id, max_physical_ms, updated_at)
       VALUES (1, ?1, ?2)
       ON CONFLICT(id) DO UPDATE SET
         max_physical_ms = MAX(__sync_hlc_floor.max_physical_ms, excluded.max_physical_ms),
         updated_at = CASE
           WHEN excluded.max_physical_ms > __sync_hlc_floor.max_physical_ms THEN excluded.updated_at
           ELSE __sync_hlc_floor.updated_at
         END`,
      [candidate, nowIso],
    );
  } catch (error) {
    databaseError(`推进 __sync_hlc_floor 失败: ${message(error)}`);
  }
  return readPersistedHlcFloorMs(db);
}

function observedRemoteTimestampMillis(change: EngineChange): number | null {
  let maxMs: number | null = null;
  const absorb = (raw: string | null, stripSyntheticDeleteCeiling = false): void => {
    if (raw === null) return;
    const parsed = lwwTimestampMillis(raw);
    if (parsed === null || parsed <= 0n) return;
    let asNum = Number(parsed);
    if (!Number.isFinite(asNum) || asNum <= 0) return;
    // `normalizeSqliteSecondDeleteTimestamp` pads second-precision SQLite DELETE timestamps
    // to `.999Z` for same-second LWW tie-breaking; strip that synthetic up-to-999ms future
    // ceiling so it does not push the HLC floor ahead of real wall-clock edits in the same second.
    if (stripSyntheticDeleteCeiling && mayBeSqliteDeleteCeiling(raw)) {
      asNum = Math.floor(asNum / 1000) * 1000;
    }
    if (maxMs === null || asNum > maxMs) maxMs = Math.trunc(asNum);
  };
  if (change.data !== null) {
    absorb(cloudUpdatedAtString(change.data));
  }
  if (change.changed_at) {
    const isDelete = change.operation === 'Delete';
    absorb(change.changed_at, isDelete);
  }
  return maxMs;
}

function isRemoteChange(change: EngineChange, localDeviceId: string): boolean {
  const src = change.source_device_id;
  if (typeof src !== 'string') return false;
  const trimmedSrc = rustTrim(src);
  if (trimmedSrc === '') return false;
  return trimmedSrc !== rustTrim(localDeviceId);
}

function observeRemoteChangeTimestamp(db: SqlExecutor, change: EngineChange, localDeviceId: string): number {
  if (!isRemoteChange(change, localDeviceId)) return readPersistedHlcFloorMs(db);
  const observedMs = observedRemoteTimestampMillis(change);
  if (observedMs === null) return readPersistedHlcFloorMs(db);
  return advancePersistedHlcFloorMs(db, observedMs);
}

/** Read the highest persisted HLC physical-ms floor across local coordinated databases. */
export function readMaxPersistedHlcFloorMs(localStorage: StorageService): number {
  if (typeof localStorage.pathOf !== 'function' || typeof localStorage.openFile !== 'function') return 0;
  let maxFloor = 0;
  for (const name of COORDINATED_SYNC_DATABASES) {
    const dbPath = localStorage.pathOf(name);
    if (!dbPath || !fs.existsSync(dbPath)) continue;
    let db: DatabaseHandle;
    try { db = localStorage.openFile(dbPath, { profile: 'plain' }); }
    catch { continue; }
    try {
      const floor = readPersistedHlcFloorMs(db);
      if (floor > maxFloor) maxFloor = floor;
    } finally {
      localStorage.close(db);
    }
  }
  return maxFloor;
}

/** Persist an advanced HLC physical-ms floor without touching `__change_log`. */
export function persistHlcFloorAcrossDatabases(
  localStorage: StorageService,
  floorMs: number,
  dbNames?: readonly string[],
): void {
  if (!Number.isFinite(floorMs) || floorMs <= 0) return;
  if (typeof localStorage.pathOf !== 'function' || typeof localStorage.openFile !== 'function') return;
  const targets = dbNames && dbNames.length > 0
    ? COORDINATED_SYNC_DATABASES.filter(name => dbNames.includes(name))
    : COORDINATED_SYNC_DATABASES;
  const effectiveTargets = targets.length > 0 ? targets : COORDINATED_SYNC_DATABASES;
  for (const name of effectiveTargets) {
    const dbPath = localStorage.pathOf(name);
    if (!dbPath || !fs.existsSync(dbPath)) continue;
    let db: DatabaseHandle;
    try { db = localStorage.openFile(dbPath, { profile: 'plain' }); }
    catch { continue; }
    try {
      advancePersistedHlcFloorMs(db, floorMs);
    } catch (_err) {
      void _err;
    } finally {
      localStorage.close(db);
    }
  }
}

// A writerless version with a proven publisher needs a fixed position
// alongside that publisher's other operations. Otherwise A1 can beat Z,
// Z beat A2, and A2 beat A1. Never replace an explicit row author with a
// relay. Within SQLite's last millisecond, a truly fractional writerless
// edit retains its existing rank above the artificial .999Z delete ceiling.
function versionWriter(version: RecordVersion): string | null {
  if (version.rowWriterId !== null) return version.rowWriterId ?? version.sourceDeviceId;
  if (!version.sourceDeviceId || version.sourceSeq <= 0n) return null;
  const key = canonicalLwwKey(version.changedAt, null, '');
  return (key.millis + 1n) % 1000n === 0n && key.subMillisNanos > 0 ? null : version.sourceDeviceId;
}

function ownSequence(version: RecordVersion): bigint {
  return version.rowWriterId == null || version.rowWriterId === version.sourceDeviceId ? version.sourceSeq : 0n;
}

function compareOperationVersions(left: RecordVersion, right: RecordVersion): number {
  const a = versionWriter(left);
  const b = versionWriter(right);
  const base = compareLwwTimestamps(left.changedAt, a, '', right.changedAt, b, '');
  if (base !== 0) return base;
  if (a === null && b === null) {
    const origin = compareUtf8(left.sourceSeq ? left.sourceDeviceId : '', right.sourceSeq ? right.sourceDeviceId : '');
    if (origin) return origin;
  }
  // Sequence numbers are scoped to a publisher. A relay's shard number
  // cannot supersede the original writer's deletion, however large it is.
  const l = ownSequence(left);
  const r = ownSequence(right);
  if (l !== r) return l < r ? -1 : 1;
  // An upsert in the same shard cannot undo its deletion.
  return Number(left.rowWriterId === undefined) - Number(right.rowWriterId === undefined);
}

// Resolve proven history before comparing independent writers. A reset and
// its undo can carry the same full-precision instant, even across schemas.
function publicationOrder(left: RecordVersion, right: RecordVersion): number | undefined {
  if (!left.sourceDeviceId || left.sourceDeviceId !== right.sourceDeviceId
      || ownSequence(left) <= 0n || ownSequence(right) <= 0n
      || lwwTimestampMillis(left.changedAt) === null || lwwTimestampMillis(right.changedAt) === null) return;
  // Even if a legacy writer gained or lost its author column, an earlier
  // instant cannot become a restore just because its shard number is larger.
  const time = compareTimestamps(left.changedAt, right.changedAt);
  if (time) return time;
  if (left.sourceSeq !== right.sourceSeq) return left.sourceSeq < right.sourceSeq ? -1 : 1;
  return Number(left.rowWriterId === undefined) - Number(right.rowWriterId === undefined);
}

function deleteVersionFromRow(row: Record<string, unknown>): RecordVersion {
  const seq = BigInt(row.source_seq as number | bigint);
  return {
    changedAt: String(row.changed_at),
    sourceDeviceId: String(row.source_device_id),
    sourceSeq: seq < 0n ? 0n : seq,
  };
}

function matchingStoredDeletes(db: SqlExecutor, tableName: string, recordId: string) {
  const key = logicalRecordId(tableName, recordId);
  return allSafe(db,
    'SELECT record_id, changed_at, source_device_id, source_seq FROM __sync_delete_versions WHERE table_name=?1',
    [tableName],
  ).filter(row => logicalRecordId(tableName, String(row.record_id)) === key);
}

function storedDeleteVersion(db: SqlExecutor, tableName: string, recordId: string): RecordVersion | null {
  ensureDeleteVersionsTable(db);
  try {
    if (syncCompositeKeyColumns(tableName)) {
      let latest: RecordVersion | null = null;
      for (const row of matchingStoredDeletes(db, tableName, recordId)) {
        const version = deleteVersionFromRow(row);
        if (latest === null || compareOperationVersions(version, latest) > 0) latest = version;
      }
      return latest;
    }
    const row = getSafe(db,
      'SELECT changed_at, source_device_id, source_seq FROM __sync_delete_versions WHERE table_name=?1 AND record_id=?2',
      [tableName, recordId],
    );
    return row === undefined ? null : deleteVersionFromRow(row);
  } catch (error) {
    databaseError(`读取 DELETE 版本失败: ${message(error)}`);
  }
}

function matchesStoredTombstone(value: DbJson | undefined, stored: RecordVersion): boolean {
  const clock = timestampValueToLwwString(value);
  if (clock === null) return false;
  // INTEGER deleted_at stores only the physical milliseconds of the ledger.
  return typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) === lwwTimestampMillis(stored.changedAt)
    : compareTimestamps(clock, stored.changedAt) === 0;
}

function localDeleteVersion(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  idColumn: string,
  defaultDeviceId: string,
  stored: RecordVersion | null,
): RecordVersion | null {
  let latest: RecordVersion | null = null;
  if (tableHasColumn(db, tableName, 'deleted_at')) {
    const local = getRecordData(db, tableName, recordId, idColumn);
    if (local !== null && typeof local === 'object' && !Array.isArray(local) && !isJsonFloat(local)) {
      const changedAt = timestampValueToLwwString(local.deleted_at);
      // A generic remote DELETE only writes deleted_at. Neither the former
      // editor nor the receiver is the author of that tombstone.
      if (changedAt !== null && (!stored || !matchesStoredTombstone(local.deleted_at, stored))) {
        const device = typeof local.device_id === 'string' && rustTrim(local.device_id) !== ''
          ? local.device_id
          : defaultDeviceId;
        latest = { changedAt, sourceDeviceId: device, sourceSeq: 0n };
      }
    }
  }

  if (!tableExists(db, '__change_log')) return latest;
  try {
    // Trigger echoes inherit the exact published timestamp. The durable
    // version already owns this deletion, including its device and sequence.
    const echo = stored && tableHasColumn(db, '__change_log', 'sync_version');
    const base = "FROM __change_log WHERE table_name=?1 AND upper(operation)='DELETE'"
      + (echo ? ' AND (COALESCE(sync_version,0)=0 OR changed_at<>?2)' : '');
    const params = echo ? [tableName, stored.changedAt] : [tableName];
    const key = logicalRecordId(tableName, recordId);
    const rows = syncCompositeKeyColumns(tableName)
      ? db.all<{ record_id: string; changed_at: string }>(
        `SELECT record_id, changed_at ${base}`, params,
      ).filter(candidate => logicalRecordId(tableName, candidate.record_id) === key)
      : db.all<{ changed_at: string }>(`SELECT changed_at ${base} AND record_id=?${params.length + 1}`, [...params, recordId]);
    for (const row of rows) {
      const changedAt = normalizeSqliteSecondDeleteTimestamp(String(row.changed_at));
      const version = {
        changedAt, sqliteDeleteCeiling: mayBeSqliteDeleteCeiling(changedAt),
        sourceDeviceId: defaultDeviceId, sourceSeq: 0n,
      };
      if (latest === null || compareOperationVersions(version, latest) > 0) latest = version;
    }
    return latest;
  } catch (error) {
    databaseError(`读取本地 DELETE 日志失败: ${message(error)}`);
  }
}

function changeVersion(change: EngineChange, defaultDeviceId: string): RecordVersion {
  const source = lwwWriterId(null, change.source_device_id);
  const changedAt = change.operation === 'Delete' ? normalizeSqliteSecondDeleteTimestamp(change.changed_at)
    : (source && change.source_seq ? replayUpsertTime(change) : cloudUpdatedAtString(change.data)) ?? change.changed_at;
  return {
    changedAt,
    sourceDeviceId: source || (change.operation === 'Delete' ? '' : defaultDeviceId),
    rowWriterId: change.operation === 'Delete' ? undefined : lwwWriterId(change.data, null),
    sourceSeq: source ? BigInt(change.source_seq ?? 0) : 0n,
  };
}

/** Use the same time, writer and sequence tie-breaks as the delete guard
 * when comparing different writers' unseen changes during upload preflight. */
export function comparePublishedVersions(left: EngineChange, right: EngineChange): number {
  return compareOperationVersions(changeVersion(left, ''), changeVersion(right, ''));
}

/** A shard number only orders this publisher's own operations at this instant. */
export function publicationInstantKey(change: EngineChange): string | undefined {
  const version = changeVersion(change, '');
  if (ownSequence(version) <= 0n || lwwTimestampMillis(version.changedAt) === null) return;
  const clock = canonicalLwwKey(version.changedAt, null, '');
  return JSON.stringify([change.table_name, logicalRecordId(change.table_name, change.record_id),
    version.sourceDeviceId, String(clock.millis), clock.counter, clock.subMillisNanos]);
}

/** Reduce proven history before ranking independent writers. A writerless
 * fractional edit can outrank an unrelated SQLite ceiling, but cannot
 * outlive its own later deletion. */
export function latestPublishedVersion(history: readonly EngineChange[]): EngineChange | undefined {
  if (history.length < 2) return history[0];
  const versions = new Map<string, { row: EngineChange; version: RecordVersion }>();
  let latest: EngineChange | undefined;
  const consider = (row: EngineChange) => {
    if (!latest || comparePublishedVersions(row, latest) >= 0) latest = row;
  };
  for (const row of history) {
    const version = changeVersion(row, '');
    if (ownSequence(version) <= 0n || lwwTimestampMillis(version.changedAt) === null) {
      consider(row);
      continue;
    }
    const previous = versions.get(version.sourceDeviceId);
    if (!previous || (publicationOrder(version, previous.version) || compareOperationVersions(version, previous.version)) > 0) {
      versions.set(version.sourceDeviceId, { row, version });
    }
  }
  for (const { row } of versions.values()) consider(row);
  return latest;
}

export function upsertBlockedByDeleteVersion(
  db: SqlExecutor,
  change: EngineChange,
  idColumn: string,
  defaultDeviceId: string,
  stored?: RecordVersion | null,
): boolean {
  // A release on one device does not invalidate the same immutable content
  // attached independently on another device, even when its upload is older.
  // The owner still has its own normal delete/version checks.
  if (change.table_name === 'blobs' && isJsonObject(change.data)
    && change.data.hash === change.record_id && /^[0-9a-f]{64}$/i.test(change.record_id)) return false;
  if (stored === undefined) stored = storedDeleteVersion(db, change.table_name, change.record_id);
  const local = localDeleteVersion(db, change.table_name, change.record_id, idColumn, defaultDeviceId, stored);
  const deleteVersion = local !== null && (stored === null || compareOperationVersions(local, stored) > 0) ? local : stored;
  if (deleteVersion === null) return false;
  const incoming = changeVersion(change, defaultDeviceId);
  const published = publicationOrder(deleteVersion, incoming);
  if (published !== undefined) return published >= 0;
  // A journaled physical DELETE already has a version before archival.
  // An ordinary upsert with deleted_at=null must not bypass its writer tie.
  const isExplicitTrashRestore = deleteVersion !== stored
    && !deleteVersion.sqliteDeleteCeiling
    && isJsonObject(change.data)
    && Object.hasOwn(change.data, 'deleted_at')
    && change.data.deleted_at === null;
  if (isExplicitTrashRestore) {
    const delMs = lwwTimestampMillis(deleteVersion.changedAt);
    const incMs = lwwTimestampMillis(incoming.changedAt);
    if (delMs !== null && incMs !== null) {
      return compareTimestamps(deleteVersion.changedAt, incoming.changedAt) > 0;
    }
    return compareOperationVersions(deleteVersion, incoming) > 0;
  }
  return compareOperationVersions(deleteVersion, incoming) >= 0;
}

/** A projected legacy delete cannot be assigned to either primary key without a user decision. */
export function saveOpaqueDeleteUpsertConflict(
  db: SqlExecutor, change: EngineChange, idColumn: string, deviceId: string,
): number | null {
  if (change.operation === 'Delete' || change.data === null
    || !blockedByOpaqueLegacyDelete(db, change.table_name, change.record_id, changeVersion(change, deviceId).changedAt)) {
    return null;
  }
  const conflict = {
    table_name: change.table_name,
    record_id: change.record_id,
    winning_device_id: deviceId,
    losing_device_id: change.source_device_id ?? null,
  };
  const local = getRecordData(db, change.table_name, change.record_id, idColumn);
  if (local !== null && recordsSemanticallyEqualForSync(local, change.data)) return 0;
  return Number(saveConflictRecord(db, { ...conflict, side: 'Local', data: local }))
    + Number(saveConflictRecord(db, { ...conflict, side: 'Cloud', data: change.data }));
}

function recordDeleteVersion(db: SqlExecutor, change: EngineChange, defaultDeviceId: string): void {
  ensureDeleteVersionsTable(db);
  const incoming = changeVersion(change, defaultDeviceId);
  try {
    // Keep the newest version of each stored encoding. Reads compare across equivalent keys.
    const existing = getSafe(db,
      'SELECT changed_at, source_device_id, source_seq FROM __sync_delete_versions WHERE table_name=?1 AND record_id=?2',
      [change.table_name, change.record_id],
    );
    if (existing !== undefined && compareOperationVersions(deleteVersionFromRow(existing), incoming) >= 0) return;
    db.run(
      `INSERT INTO __sync_delete_versions
       (table_name, record_id, changed_at, source_device_id, source_seq)
       VALUES(?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(table_name, record_id) DO UPDATE SET
         changed_at=excluded.changed_at,
         source_device_id=excluded.source_device_id,
         source_seq=excluded.source_seq`,
      [
        change.table_name,
        change.record_id,
        incoming.changedAt,
        incoming.sourceDeviceId,
        // SQLite INTEGER affinity rounds oversized decimal strings to REAL.
        // A hex string stays exact and is accepted by BigInt on readback.
        incoming.sourceSeq > 2n ** 63n - 1n ? '0x' + incoming.sourceSeq.toString(16) : incoming.sourceSeq,
      ],
    );
  } catch (error) {
    databaseError(`写入 DELETE 版本失败: ${message(error)}`);
  }
}

/** A receiving SQLite trigger timestamps the write at arrival. That can be
 * later than a subsequent restore from the same publisher. Preserve the
 * origin for this operation's own triggers, including FK cascade deletes. */
export function suppressDownloadedEcho(db: SqlExecutor, floor: bigint, change: EngineChange, deviceId: string,
  syncVersion = Math.floor(Date.now() / 1000)): void {
  if (!tableHasColumn(db, '__change_log', 'changed_at')) return suppressEchoChangeLog(db, syncVersion, floor);
  const version = changeVersion(change, deviceId);
  for (const row of db.all<{ table_name: string; record_id: string }>(
    "SELECT DISTINCT table_name,record_id FROM __change_log WHERE id>?1 AND sync_version=0 AND UPPER(operation)='DELETE'", [floor])) {
    recordDeleteVersion(db, { ...row, operation: 'Delete', data: null, changed_at: version.changedAt,
      source_device_id: version.sourceDeviceId, source_seq: version.sourceSeq }, deviceId);
  }
  suppressEchoChangeLog(db, syncVersion, floor, { changedAt: version.changedAt });
}

/** mod.rs:8390: archive callers must preserve all local DELETE versions first. */
export function prepareDeleteVersionsForCleanup(db: SqlExecutor, localDeviceId: string): void {
  ensureDeleteVersionsTable(db);
  if (!tableExists(db, '__change_log')) return;
  const independent = tableHasColumn(db, '__change_log', 'sync_version')
    ? ` AND (COALESCE(c.sync_version,0)=0 OR NOT EXISTS (
        SELECT 1 FROM __sync_delete_versions v WHERE v.table_name=c.table_name
        AND v.record_id=c.record_id AND v.changed_at=c.changed_at))` : '';
  // Native SQLite drivers may reject writes while a cursor is live on
  // this connection. Finish a bounded read before persisting versions.
  let after = 0n;
  for (;;) {
    let rows;
    try {
      rows = allSafe(db, `SELECT id, table_name, record_id, changed_at
        FROM __change_log c WHERE id>?1 AND UPPER(operation)='DELETE' ${independent} ORDER BY id LIMIT 500`, [after]);
    } catch (error) { databaseError(`读取 DELETE 版本回填失败: ${message(error)}`); }
    if (!rows.length) return;
    for (const row of rows) {
      after = BigInt(row.id as number | bigint);
      for (const [index, name] of ['table_name', 'record_id', 'changed_at'].entries()) {
        const value = row[name];
        if (typeof value === 'string') continue;
        const type = value === null ? 'Null' : value instanceof Uint8Array ? 'Blob'
          : typeof value === 'bigint' || Number.isInteger(value) ? 'Integer' : 'Real';
        databaseError(`读取 DELETE 版本回填失败: Invalid column type ${type} at index: ${index}, name: ${name}`);
      }
      recordDeleteVersion(db, { table_name: row.table_name as string, record_id: row.record_id as string, changed_at: row.changed_at as string,
        operation: 'Delete', data: null, change_log_id: null, database_name: null,
        suppress_change_log: true, source_device_id: localDeviceId, source_seq: null }, localDeviceId);
    }
  }
}

function clearDeleteVersion(db: SqlExecutor, tableName: string, recordId: string, stored: RecordVersion): void {
  try {
    const ids = syncCompositeKeyColumns(tableName)
      ? matchingStoredDeletes(db, tableName, recordId).map(row => String(row.record_id)) : [recordId];
    const hasEcho = stored.sourceSeq > 0n && tableHasColumn(db, '__change_log', 'sync_version');
    for (const id of ids) {
      // Once the ledger is cleared, cleanup would mistake its synced echo for
      // a new local delete. Retire only this exact echo, never a pending edit.
      if (hasEcho) db.run(`DELETE FROM __change_log WHERE table_name=?1 AND record_id=?2
        AND sync_version>0 AND UPPER(operation)='DELETE' AND changed_at=?3`, [tableName, id, stored.changedAt]);
      db.run('DELETE FROM __sync_delete_versions WHERE table_name=?1 AND record_id=?2', [tableName, id]);
    }
  } catch (error) {
    databaseError(`清理 DELETE 版本失败: ${message(error)}`);
  }
}

type UpsertFreshness =
  | { kind: 'proceed' }
  | { kind: 'skipStale' }
  | { kind: 'skipReplay' }
  | { kind: 'suspectDrift'; driftMs: number };

function cloudUpdatedAtString(data: DbJson): string | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data) || isJsonFloat(data)) return null;
  return timestampValueToLwwString(data.updated_at);
}

/** Positive means this publication supersedes the exact row still on disk. */
export function upsertPublicationOrder(db: SqlExecutor, change: EngineChange, live: DbJson): number | undefined {
  const incoming = changeVersion(change, '');
  const local = readUpsertVersion(db, change, live, incoming.changedAt);
  return local && publicationOrder(incoming, local);
}

function evaluateCloudUpsertFreshness(
  db: SqlExecutor,
  change: EngineChange,
  idColumn: string,
  stored: RecordVersion | null,
): UpsertFreshness {
  if (change.data === null) return { kind: 'proceed' };
  const cloudString = change.source_device_id && change.source_seq ? replayUpsertTime(change)
    : cloudUpdatedAtString(change.data) ?? (change.operation === 'Insert' ? chatCreationTime(change.table_name, change.data) : null);
  if (cloudString === null) return { kind: 'proceed' };

  const cloudMillis = lwwTimestampMillis(cloudString);
  if (cloudMillis !== null) {
    const effectiveNowMs = Math.max(Date.now(), readPersistedHlcFloorMs(db));
    const drift = Number(cloudMillis) - effectiveNowMs;
    if (drift > MAX_DRIFT_MS) return { kind: 'suspectDrift', driftMs: drift };
  }

  if (!hasRowClock(db, change.table_name)) return { kind: 'proceed' };
  const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
  if (localData === null) return { kind: 'proceed' };
  const localString = rowClock(change.table_name, localData);
  if (localString === null) return { kind: 'proceed' };
  // The delete guard already compared this restore to its tombstone. The
  // retained pre-delete body cannot veto a proven later publication.
  if (stored && isJsonObject(localData) && isJsonObject(change.data) && change.data.deleted_at === null
    && matchesStoredTombstone(localData.deleted_at, stored)
    && compareTimestamps(localString, stored.changedAt) <= 0
    && (publicationOrder(changeVersion(change, ''), stored) ?? 0) > 0) return { kind: 'proceed' };
  const incoming = changeVersion(change, '');
  const local = readUpsertVersion(db, change, localData, cloudString);
  const published = local && publicationOrder(incoming, local);
  if (published) {
    if (published > 0) return { kind: 'proceed' };
    return { kind: compareTimestamps(cloudString, localString) === 0 ? 'skipReplay' : 'skipStale' };
  }
  const order = compareLwwTimestamps(
    localString,
    local ? versionWriter(local) : lwwWriterId(localData, null),
    stringifyJsonLossless(localData),
    cloudString,
    versionWriter(incoming),
    stringifyJsonLossless(change.data),
  );
  return order > 0 ? { kind: 'skipStale' } : { kind: 'proceed' };
}

function buildInsertParts(obj: { [key: string]: DbJson }): {
  columns: string;
  placeholders: string;
  values: SqlParam[];
  columnList: string[];
} {
  const columns: string[] = [];
  const placeholders: string[] = [];
  const values: SqlParam[] = [];
  const columnList: string[] = [];
  let index = 0;
  for (const [key, value] of Object.entries(obj)) {
    index += 1;
    const quoted = quoteIdentifier(key);
    columns.push(quoted);
    columnList.push(quoted);
    placeholders.push(`?${index}`);
    const sqlValue = jsonValueToSqlParam(value);
    if (sqlValue === undefined) {
      databaseError(`字段 ${key} 的 JSON 值无法转换为 SQLite 参数`);
    }
    values.push(sqlValue);
  }
  return { columns: columns.join(', '), placeholders: placeholders.join(', '), values, columnList };
}

export function registryBusinessUniqueColumns(config: { databaseName?: string | null }, tableName: string): string[] {
  const entries = syncClassificationRegistry().filter(entry => entry.table_name === tableName);
  const registered = config.databaseName
    ? entries.filter(entry => entry.database === config.databaseName)
    : entries;
  const distinct = [...new Set(
    registered
      .map(entry => rustTrim(entry.business_unique_keys))
      .filter(value => value !== ''),
  )].sort(compareStrings);
  if (distinct.length !== 1) return [];
  return (distinct[0] as string).split(',').map(rustTrim).filter(part => part !== '');
}

export function uniqueIndexColumnGroups(db: SqlExecutor, tableName: string): string[][] {
  ensureTableAllowedAndExists(db, tableName);
  const tableIdent = quoteIdentifier(tableName);
  const indexes = db.all<{ name: string; unique: number | bigint }>(`PRAGMA index_list(${tableIdent})`);
  const groups: string[][] = [];
  for (const index of indexes) {
    if (Number(index.unique) === 0) continue;
    const indexIdent = quoteIdentifier(index.name);
    const rows = db.all<{ cid: number | bigint; name: string | null }>(`PRAGMA index_info(${indexIdent})`);
    const cols = rows
      .filter(row => Number(row.cid) >= 0 && row.name !== null)
      .map(row => String(row.name));
    if (cols.length > 0 && !groups.some(group => group.length === cols.length && group.every((c, i) => c === cols[i]))) {
      groups.push(cols);
    }
  }
  return groups;
}

function getFallbackUpsertSql(
  db: SqlExecutor,
  config: { databaseName?: string | null },
  tableName: string,
  tableIdent: string,
  columns: string,
  placeholders: string,
  columnsList: readonly string[],
  pkColumns: readonly string[],
): string {
  const registered = registryBusinessUniqueColumns(config, tableName);
  if (registered.length === 0) {
    databaseError(`表 ${tableName} 没有已注册且可验证的业务唯一键，id 冲突需要人工处理`);
  }
  const registeredSet = new Set(registered);
  const groups = uniqueIndexColumnGroups(db, tableName)
    .filter(group => group.every(column => registeredSet.has(column)))
    .sort((left, right) => compareStrings(left.join(','), right.join(',')));
  if (groups.length === 0) {
    databaseError(`表 ${tableName} 没有已注册且可验证的业务唯一键，id 冲突需要人工处理`);
  }
  const protectedColumns = new Set(pkColumns);
  const updateSet = columnsList
    .filter(column => {
      const raw = column.replaceAll('""', '"').replace(/^"|"$/g, '');
      return !protectedColumns.has(raw);
    })
    .map(column => `${column}=excluded.${column}`)
    .join(', ');
  const action = updateSet === '' ? 'DO NOTHING' : `DO UPDATE SET ${updateSet}`;
  return `INSERT INTO ${tableIdent} (${columns}) VALUES (${placeholders}) ON CONFLICT ${action}`;
}

export function compareStrings(left: string, right: string): number {
  return compareUtf8(left, right);
}

/** `ensure_table_allowed_and_exists_for`：未注册为 RowSync 的表 fail-close。 */
function ensureRowSyncTableAllowed(
  db: SqlExecutor,
  tableName: string,
  databaseName: string | null | undefined,
  allowTestFixtures: boolean | undefined,
): void {
  ensureTableAllowedAndExists(db, tableName);
  const table = rustTrim(tableName);
  // Rust `#[cfg(test)]` 豁免：测试 fixture 表名固定，不能放行任意表。
  if (allowTestFixtures === true
    && (table.startsWith('test_') || table.endsWith('_records') || table === 'resource_notes')) {
    return;
  }
  const registered = syncClassificationRegistry().some(entry =>
    entry.table_name === table
    && entry.category === 'RowSync'
    && (databaseName === null || databaseName === undefined || entry.database === databaseName));
  if (!registered) {
    databaseError(`禁止同步未注册为 RowSync 的表: ${databaseName ?? '*'}.${tableName}`);
  }
}

function applySingleRecord(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  data: DbJson,
  allowFieldMerge: boolean,
  context: ApplyContext,
  changedAt?: string,
): void {
  const noteHistory = context.noteHistory ?? getDefaultNoteHistory();

  const isRevision = tableName === 'note_document_revisions';
  if (!isRevision) noteHistory?.validateIncoming?.(db, tableName, recordId, data);
  const historyNotes = isRevision ? [] : noteHistory?.affectedNotes?.(db, tableName, recordId) ?? [];
  let previousNoteResource: string | null = null;
  let skipBeforeSyncForMetadataOnlyNote = false;
  if (tableName === 'notes' && historyNotes.length > 0) {
    try {
      const existingNote = getRecordData(db, 'notes', recordId, 'id');
      if (isJsonObject(existingNote)) {
        previousNoteResource = typeof existingNote.resource_id === 'string' ? existingNote.resource_id : null;
        if (isJsonObject(data)) {
          const sameField = (field: string): boolean => {
            if (!Object.hasOwn(data, field)) return true;
            const localVal = existingNote[field] ?? null;
            const remoteVal = data[field] ?? null;
            if (localVal === remoteVal) return true;
            return stringifyJsonLossless(canonicalizeSyncValueForCompare(localVal, 'column'))
              === stringifyJsonLossless(canonicalizeSyncValueForCompare(remoteVal, 'column'));
          };
          skipBeforeSyncForMetadataOnlyNote =
            sameField('resource_id')
            && sameField('title')
            && sameField('tags')
            && sameField('props');
        }
      }
    } catch (error) {
      databaseError(message(error));
    }
  }
  if (historyNotes.length > 0 && !skipBeforeSyncForMetadataOnlyNote) {
    noteHistory?.snapshotNotes?.(db, historyNotes, 'before_sync');
  }

  const tableIdent = quoteIdentifier(tableName);
  if (data === null || typeof data !== 'object' || Array.isArray(data) || isJsonFloat(data)) {
    databaseError(`记录数据不是有效的 JSON 对象: ${recordId}`);
  }
  const obj: { [key: string]: DbJson } = { ...data };

  let fieldDeltas: { [key: string]: DbJson } | null = null;
  const rawDeltas = obj[SYNC_FIELD_DELTAS_KEY];
  delete obj[SYNC_FIELD_DELTAS_KEY];
  if (rawDeltas !== undefined && rawDeltas !== null) {
    if (typeof rawDeltas !== 'object' || Array.isArray(rawDeltas) || isJsonFloat(rawDeltas)) {
      databaseError(`字段增量元数据格式错误: ${SYNC_FIELD_DELTAS_KEY} = ${stringifyJsonLossless(rawDeltas)}`);
    }
    fieldDeltas = { ...rawDeltas };
  }

  for (const column of Object.keys(obj)) {
    if (isLocalDerivedSyncColumn(tableName, column)) delete obj[column];
  }
  if (tableName === 'note_learning_relations') {
    if (!noteHistory?.prepareRelation) {
      databaseError('note history service unavailable (note_relation_repo)');
    }
    noteHistory.prepareRelation(db, recordId, obj);
  }
  if (fieldDeltas !== null) {
    for (const column of Object.keys(fieldDeltas)) {
      if (isLocalDerivedSyncColumn(tableName, column)) delete fieldDeltas[column];
    }
  }

  const knownColumns = new Set(tableColumnNames(db, tableName));
  const unknown: Record<string, DbJson> = {};
  for (const column of Object.keys(obj)) {
    if (!knownColumns.has(column)) { unknown[column] = obj[column]!; delete obj[column]; }
  }
  if (fieldDeltas !== null) {
    const unknownDeltas: Record<string, DbJson> = {};
    for (const column of Object.keys(fieldDeltas)) {
      if (!knownColumns.has(column)) { unknownDeltas[column] = fieldDeltas[column]!; delete fieldDeltas[column]; }
    }
    if (Object.keys(unknownDeltas).length) unknown[SYNC_FIELD_DELTAS_KEY] = unknownDeltas;
  }
  vaultUnknownFields(db, tableName, recordId, unknown, changedAt);
  if (Object.keys(obj).length === 0) databaseError(`记录数据为空: ${recordId}`);
  if (isRevision) {
    // Immutable history is owned by the note service. Only pass columns its
    // schema can consume and round-trip future fields through the same vault.
    if (!noteHistory?.applyRevision) databaseError('note history service unavailable (L10 note_format_repo)');
    noteHistory.applyRevision(db, recordId, obj);
    return;
  }

  const reviveRecord = Object.hasOwn(obj, 'deleted_at')
    && obj.deleted_at === null
    && tableHasColumn(db, tableName, 'deleted_at');

  const pkColumns = primaryKeyColumns(db, tableName);
  const pkValues = parseRecordKeyValues(tableName, recordId, pkColumns);
  const pkPredicate = buildPrimaryKeyPredicate(pkColumns);

  let payloadKeyValues: string[] | null = null;
  if (pkColumns.length === 1) {
    const pk = pkColumns[0] as string;
    if (Object.hasOwn(obj, pk)) {
      const value = obj[pk] as DbJson;
      payloadKeyValues = [jsonValueToAliasKey(value) ?? stringifyJsonLossless(value)];
    }
  } else if (pkColumns.every(column => Object.hasOwn(obj, column))) {
    payloadKeyValues = pkColumns.map(column => {
      const value = obj[column] as DbJson;
      return jsonValueToAliasKey(value) ?? stringifyJsonLossless(value);
    });
  }
  if (payloadKeyValues !== null) {
    const same = payloadKeyValues.length === pkValues.length
      && payloadKeyValues.every((value, index) => value === pkValues[index]);
    if (!same) {
      databaseError(
        `payload 主键不一致: record_id='${recordId}', payload_pk='${payloadKeyValues.join(':')}'。这可能是云端数据损坏或重放攻击，已拒绝。`,
      );
    }
  }

  if (tableName === 'resources' && typeof obj.hash === 'string'
    && db.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE hash = ?1 AND id <> ?2)', [obj.hash, recordId])) {
    obj.hash = availableNoteResourceHash(db, recordId, recordId, obj.hash);
  }

  // Prevent partial unique index `idx_vfs_study_space_profiles_memory_folder_unique`
  // (`WHERE deleted_at IS NULL AND memory_folder_id IS NOT NULL`) from quarantining
  // active Study Space profile rows without merging distinct `space_id` identities.
  if (
    tableName === 'vfs_study_space_profiles'
    && (obj.deleted_at === null || obj.deleted_at === undefined)
    && typeof obj.memory_folder_id === 'string'
    && rustTrim(obj.memory_folder_id) !== ''
  ) {
    const incomingFolderId = rustTrim(obj.memory_folder_id);
    const conflictingRows = allSafe(
      db,
      'SELECT space_id FROM vfs_study_space_profiles WHERE memory_folder_id = ?1 AND space_id <> ?2 AND deleted_at IS NULL',
      [incomingFolderId, recordId],
    );
    const incomingTs = cloudUpdatedAtString(obj) ?? changedAt ?? null;
    for (const conflictRow of conflictingRows) {
      const otherSpaceId = typeof conflictRow.space_id === 'string' ? conflictRow.space_id : '';
      if (otherSpaceId === '') continue;
      const otherData = getRecordData(db, 'vfs_study_space_profiles', otherSpaceId, 'space_id');
      const otherTs =
        otherData !== null && typeof otherData === 'object' && !Array.isArray(otherData) && !isJsonFloat(otherData)
          ? timestampValueToLwwString(otherData.updated_at)
          : null;
      if (otherData !== null && otherTs !== null && incomingTs !== null) {
        const [otherDev, incomingDev] = lwwDevicePair(otherData, obj, null);
        const order = compareLwwTimestamps(
          otherTs,
          otherDev,
          stringifyJsonLossless(otherData),
          incomingTs,
          incomingDev,
          stringifyJsonLossless(obj),
        );
        if (order > 0) {
          obj.memory_folder_id = null;
          break;
        }
      }
      db.run(
        'UPDATE vfs_study_space_profiles SET memory_folder_id = NULL WHERE space_id = ?1 AND deleted_at IS NULL',
        [otherSpaceId],
      );
    }
  }

  // These two links have no SQLite foreign key. The parent may have
  // failed its own savepoint even when present in the transfer file.
  // Check after alias remapping, including when replaying quarantine.
  if ((tableName === 'fsrs_card_states' || tableName === 'fsrs_review_logs')
      && typeof obj.anki_card_id === 'string') {
    if (!getSafe(db, 'SELECT 1 FROM anki_cards WHERE id=?1', [obj.anki_card_id])) {
      databaseError(`复习记录缺少对应卡片，请先恢复卡片再重试：${recordId}`);
    }
    if (tableName === 'fsrs_review_logs' && typeof obj.card_state_id === 'string'
        && !getSafe(db, 'SELECT 1 FROM fsrs_card_states WHERE id=?1 AND anki_card_id=?2', [obj.card_state_id, obj.anki_card_id])) {
      databaseError(`评分缺少同一卡片的复习状态，请先恢复复习状态再重试：${recordId}`);
    }
  }

  const { columns, placeholders, values, columnList } = buildInsertParts(obj);

  const localBefore = new Map<string, DbJson>();
  if (allowFieldMerge) {
    const picklist = fieldMergeColumnsForTable(tableName).filter(column => tableHasColumn(db, tableName, column));
    if (picklist.length > 0) {
      const colsSql = picklist.map(column => quoteIdentifier(column)).join(',');
      const readSql = `SELECT ${selectWithTypes(picklist)} FROM ${tableIdent} WHERE ${pkPredicate}`;
      const row = getSafe(db, readSql, pkValues);
      if (row !== undefined) {
        const json = rowToJson(row, picklist);
        for (const column of picklist) localBefore.set(column, json[column] as DbJson);
      }
    }
  }

  const updateSetFor = (exclude: readonly string[]): string => columnList
    .filter(column => {
      const raw = column.replaceAll('""', '"').replace(/^"|"$/g, '');
      return !exclude.includes(raw);
    })
    .map(column => `${column}=excluded.${column}`)
    .join(', ');

  let upsertSql: string;
  if (tableName === 'review_plans') {
    const action = updateSetFor(['id']);
    upsertSql = `INSERT INTO ${tableIdent} (${columns}) VALUES (${placeholders}) ON CONFLICT(question_id) WHERE question_id IS NOT NULL ${action === '' ? 'DO NOTHING' : `DO UPDATE SET ${action}`}`;
  } else if (tableName === 'resources') {
    const action = updateSetFor(['id']);
    upsertSql = `INSERT INTO ${tableIdent} (${columns}) VALUES (${placeholders}) ON CONFLICT(id) ${action === '' ? 'DO NOTHING' : `DO UPDATE SET ${action}`}`;
  } else if (tableName === 'folder_items') {
    const action = updateSetFor(['id']);
    upsertSql = `INSERT INTO ${tableIdent} (${columns}) VALUES (${placeholders}) ON CONFLICT(folder_id, item_type, item_id) WHERE deleted_at IS NULL ${action === '' ? 'DO NOTHING' : `DO UPDATE SET ${action}`}`;
  } else {
    const action = updateSetFor(pkColumns);
    upsertSql = `INSERT INTO ${tableIdent} (${columns}) VALUES (${placeholders}) ON CONFLICT(${pkColumns.map(quoteIdentifier).join(', ')}) ${action === '' ? 'DO NOTHING' : `DO UPDATE SET ${action}`}`;
  }

  try {
    db.run(upsertSql, values);
  } catch (error) {
    if (!message(error).includes('UNIQUE constraint failed')) {
      databaseError(`UPSERT (OnConflict) 记录失败: ${message(error)}`);
    }
    // Submission retries have already been mapped to their canonical ID.
    // A surviving, different ID may be an unresolved pre-reset answer.
    // Never overwrite its contents through the request-number index.
    if (tableName === 'answer_submissions') {
      databaseError(`作答编号仍属于另一条作答记录，请先处理进度重置冲突：${recordId}`);
    }
    if (tableName === 'fsrs_card_states') {
      databaseError(`卡片仍有另一份复习进度，请先处理进度重置冲突：${recordId}`);
    }
    const fallbackSql = getFallbackUpsertSql(db, { databaseName: null }, tableName, tableIdent, columns, placeholders, columnList, pkColumns);
    try {
      db.exec('SAVEPOINT sp_upsert_fallback');
      try {
        db.run(fallbackSql, values);
        db.exec('RELEASE SAVEPOINT sp_upsert_fallback');
      } catch (fallbackError) {
        db.exec('ROLLBACK TO SAVEPOINT sp_upsert_fallback');
        db.exec('RELEASE SAVEPOINT sp_upsert_fallback');
        databaseError(`UPSERT (业务键回落) 记录失败: ${message(fallbackError)}`);
      }
    } catch (savepointError) {
      if (savepointError instanceof SyncError) throw savepointError;
      databaseError(`创建 SAVEPOINT 失败: ${message(savepointError)}`);
    }
  }

  if (tableName === 'resources') {
    resetDerivedColumns(db, tableIdent, pkPredicate, pkValues, tableName, [
      ['index_state', "index_state = CASE WHEN index_state = 'disabled' THEN 'disabled' ELSE 'pending' END"],
      ['index_hash', 'index_hash = NULL'],
      ['index_error', 'index_error = NULL'],
      ['indexed_at', 'indexed_at = NULL'],
      ['index_retry_count', 'index_retry_count = 0'],
      ['index_next_retry_at', 'index_next_retry_at = 0'],
      ['index_generation', 'index_generation = 0'],
      ['mm_index_state', "mm_index_state = CASE WHEN mm_index_state IS NULL THEN NULL WHEN mm_index_state = 'disabled' THEN 'disabled' ELSE 'pending' END"],
      ['mm_index_error', 'mm_index_error = NULL'],
      ['mm_indexed_at', 'mm_indexed_at = NULL'],
      ['mm_embedding_dim', 'mm_embedding_dim = NULL'],
      ['mm_indexing_mode', 'mm_indexing_mode = NULL'],
      ['mm_index_retry_count', 'mm_index_retry_count = 0'],
      ['mm_index_next_retry_at', 'mm_index_next_retry_at = 0'],
      ['mm_index_generation', 'mm_index_generation = 0'],
    ], '远端资源落地后重置本机派生索引状态失败');
  } else if (tableName === 'files' || tableName === 'exam_sheets') {
    resetDerivedColumns(db, tableIdent, pkPredicate, pkValues, tableName, [
      ['mm_index_state', "mm_index_state = CASE WHEN mm_index_state IS NULL THEN NULL WHEN mm_index_state = 'disabled' THEN 'disabled' ELSE 'pending' END"],
      ['mm_index_error', 'mm_index_error = NULL'],
      ['mm_indexed_pages_json', 'mm_indexed_pages_json = NULL'],
      ['mm_embedding_dim', 'mm_embedding_dim = NULL'],
      ['mm_indexing_mode', 'mm_indexing_mode = NULL'],
      ['mm_indexed_at', 'mm_indexed_at = NULL'],
    ], '远端业务记录落地后重置本机多模态派生状态失败');
  }

  if (reviveRecord) {
    try {
      db.run(
        `UPDATE ${tableIdent} SET "deleted_at" = NULL WHERE ${pkPredicate} AND "deleted_at" IS NOT NULL`,
        pkValues,
      );
    } catch (error) {
      databaseError(`复活软删记录失败: ${message(error)}`);
    }
  }

  for (const [columnName, originalLocal] of localBefore) {
    const remoteValue = obj[columnName];
    if (remoteValue === undefined || remoteValue === null) continue;
    const [mergedValue, wasMerged] = mergeField(
      tableName,
      columnName,
      originalLocal as never,
      remoteValue as never,
      context.profileMerger,
    );
    if (!wasMerged) continue;
    const mergePredicate = buildPrimaryKeyPredicate(pkColumns, 2);
    const columnIdent = quoteIdentifier(columnName);
    const mergeSql = `UPDATE ${tableIdent} SET ${columnIdent} = ?1 WHERE ${mergePredicate}`;
    const sqlValue = jsonValueToSqlParam(mergedValue as DbJson);
    if (sqlValue === undefined) continue;
    let affected: number;
    try {
      affected = db.run(mergeSql, [sqlValue, ...pkValues]).changes;
    } catch (error) {
      databaseError(`字段级合并写入失败: ${tableName}.${columnName} ${message(error)}`);
    }
    if (affected === 0) {
      databaseError(`字段级合并未命中目标记录: ${tableName}.${columnName} record_id=${recordId}`);
    }
  }

  let finalHistoryNotes = historyNotes;
  if (tableName === 'notes' && tableHasColumn(db, 'note_document_revisions', 'version_id')) {
    if (!finalHistoryNotes.includes(recordId)) finalHistoryNotes = [...finalHistoryNotes, recordId];
  }
  if (finalHistoryNotes.length > 0) {
    noteHistory?.snapshotNotes?.(db, finalHistoryNotes, 'remote_sync');
  }
  if (previousNoteResource !== null) {
    noteHistory?.retargetNoteRelations?.(db, recordId, previousNoteResource);
  }
}

function resetDerivedColumns(
  db: SqlExecutor,
  tableIdent: string,
  pkPredicate: string,
  pkValues: readonly string[],
  tableName: string,
  candidates: ReadonlyArray<readonly [string, string]>,
  errorPrefix: string,
): void {
  const existing = new Set(tableColumnNames(db, tableName));
  const assignments = candidates
    .filter(([column]) => existing.has(column))
    .map(([, assignment]) => assignment);
  if (assignments.length === 0) return;
  try {
    db.run(`UPDATE ${tableIdent} SET ${assignments.join(', ')} WHERE ${pkPredicate}`, pkValues);
  } catch (error) {
    databaseError(`${errorPrefix}: ${message(error)}`);
  }
}

export function applySingleChange(
  db: SqlExecutor,
  change: EngineChange,
  idColumn: string,
  skipLww: boolean,
  allowFieldMerge: boolean,
  context: ApplyContext,
  forceMetadataRefresh = false,
): boolean {
  // Deletions, conflict resolutions and quarantine replays must observe the
  // same table ownership as inserts, before touching rows or tombstones.
  ensureRowSyncTableAllowed(db, change.table_name, change.database_name, context.allowSyncTestFixtureTables);
  if (change.operation !== 'Delete') {
    const recordId = resolveLegacyCompositeUpsertId(change.table_name, change.record_id, change.data);
    if (recordId !== change.record_id) change = { ...change, record_id: recordId };
  }
  if (change.table_name === 'note_document_revisions') {
    if (change.operation === 'Delete') return false;
    if (change.data === null) return false;
    if (isJsonObject(change.data) && typeof change.data.note_id === 'string' && tableExists(db, 'notes')) {
      const parentExists = Boolean(db.pluck('SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)', [change.data.note_id]));
      if (!parentExists) return false;
    }
    applySingleRecord(db, change.table_name, change.record_id, change.data, false, context, change.changed_at);
    return true;
  }
  ensureDeleteVersionsTable(db);

  if (change.operation === 'Delete') {
    const tableIdent = quoteIdentifier(change.table_name);
    const hasTombstone = tableHasColumn(db, change.table_name, 'deleted_at');
    const pkColumns = primaryKeyColumns(db, change.table_name);
    const pkValues = parseRecordKeyValues(change.table_name, change.record_id, pkColumns);
    const pkPredicate = buildPrimaryKeyPredicate(pkColumns);
    const pkPredicateAfter = buildPrimaryKeyPredicate(pkColumns, 2);
    const normalizedChangedAt = normalizeSqliteSecondDeleteTimestamp(change.changed_at);

    if (!skipLww) {
      const cloudMillis = lwwTimestampMillis(normalizedChangedAt);
      if (cloudMillis === null) {
        databaseError(
          `DELETE changed_at 不可解析，fail-closed 拒绝删除: ${change.table_name}.${idColumn} = ${change.record_id}, changed_at="${change.changed_at}"`,
        );
      }
      const effectiveNowMs = Math.max(Date.now(), readPersistedHlcFloorMs(db));
      const drift = Number(cloudMillis) - effectiveNowMs;
      if (drift > MAX_DRIFT_MS) {
        throw new ClockDriftSuspectedError(change.table_name, change.record_id, drift);
      }

      if (hasRowClock(db, change.table_name)) {
        const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
        if (localData !== null && typeof localData === 'object' && !Array.isArray(localData) && !isJsonFloat(localData)) {
          const live = readUpsertVersion(db, change, localData, normalizedChangedAt);
          const localTimestamp = live?.changedAt ?? rowClock(change.table_name, localData);
          if (localTimestamp !== null) {
            const [localDevice, cloudDevice] = lwwDevicePair(localData, null, change.source_device_id ?? null);
            const deletion = changeVersion(change, '');
            const order = live && publicationOrder(deletion, live);
            if (order !== undefined && order < 0 && compareTimestamps(localTimestamp, normalizedChangedAt) === 0) return false;
            const localOrder = order !== undefined ? -order : live ? compareOperationVersions(live, deletion) : compareLwwTimestamps(
              localTimestamp,
              localDevice,
              stringifyJsonLossless(localData),
              normalizedChangedAt,
              cloudDevice,
              '',
            );
            if (localOrder > 0) {
              const alreadyTombstoned = localData.deleted_at !== undefined && localData.deleted_at !== null;
              if (alreadyTombstoned && change.hard_delete === true) {
                // Local row is already in Trash; explicit remote hard-purge supersedes Trash cleanly.
              } else {
                if (!alreadyTombstoned) {
                  saveConflictRecord(db, {
                    table_name: change.table_name,
                    record_id: change.record_id,
                    side: 'Cloud',
                    data: null,
                    winning_device_id: null,
                    losing_device_id: change.source_device_id ?? null,
                  });
                }
                return false;
              }
            }
          }
        }
      }
    }

    // Legacy / generic `Delete` changes on tombstone-capable tables soft-delete via `deleted_at`
    // (preserving FK-safe tombstones). Explicit physical purges emitted from SQL `DELETE` triggers
    // carry `hard_delete: true` and physically delete the row so it leaves Trash and never resurrects.
    const isHardPurge = change.hard_delete === true;

    if (change.table_name === 'blobs'
      && (context.blobInUse?.(change.record_id) ?? liveBlobReferences(db, [change.record_id]).has(change.record_id))) {
      return false;
    }

    if (isHardPurge && change.table_name === 'resources' && tableExists(db, 'notes')) {
      const stillReferenced = Boolean(
        db.pluck('SELECT EXISTS(SELECT 1 FROM notes WHERE resource_id = ?1)', [change.record_id]),
      );
      if (stillReferenced) {
        return false;
      }
    }

    const deletion = changeVersion(change, context.deviceId);
    discardUnknownFieldsThrough(db, change.table_name, change.record_id, {
      hlc: deletion.changedAt, dev: deletion.sourceDeviceId,
    });
    if (hasTombstone && !isHardPurge) {
      const declared = columnDeclaredType(db, change.table_name, 'deleted_at') ?? 'TEXT';
      const sql = `UPDATE ${tableIdent} SET "deleted_at" = ?1 WHERE ${pkPredicateAfter} AND "deleted_at" IS NULL`;
      let tombstoneValue: SqlParam;
      if (declared.toUpperCase().includes('INT')) {
        const millis = lwwTimestampMillis(normalizedChangedAt);
        if (millis === null) databaseError(`软删除时间戳不可解析: "${change.changed_at}"`);
        tombstoneValue = millis;
      } else {
        const parsed = parseRfc3339(normalizedChangedAt);
        tombstoneValue = parsed === null ? normalizedChangedAt : toRfc3339(parsed.epochNanos);
      }
      try {
        db.run(sql, [tombstoneValue, ...pkValues]);
      } catch (error) {
        databaseError(`软删除记录失败: ${message(error)}`);
      }
    } else {
      if (change.table_name === 'notes' && tableHasColumn(db, 'note_document_revisions', 'version_id')) {
        try {
          db.run('UPDATE note_document_revisions SET pinned = 0 WHERE note_id = ?1 AND pinned = 1', pkValues);
        } catch (error) {
          databaseError(`清理待彻底删除笔记的保留版本标记失败: ${message(error)}`);
        }
      }
      try {
        // These device-local rows have no delete change of their own. Keep
        // them in the parent's savepoint so a live child still blocks the purge.
        if (isHardPurge && change.database_name === 'vfs') {
          if (change.table_name === 'questions') {
            if (tableExists(db, 'question_history')) db.run('DELETE FROM question_history WHERE question_id = ?1', pkValues);
            if (tableExists(db, 'question_sync_conflicts')) {
              db.run('DELETE FROM question_sync_conflicts WHERE question_id = ?1', pkValues);
            }
          } else if (change.table_name === 'exam_sheets') {
            if (tableExists(db, 'question_bank_stats')) db.run('DELETE FROM question_bank_stats WHERE exam_id = ?1', pkValues);
            if (tableExists(db, 'review_stats')) db.run('DELETE FROM review_stats WHERE exam_id = ?1', pkValues);
            if (tableExists(db, 'question_sync_logs')) db.run('DELETE FROM question_sync_logs WHERE exam_id = ?1', pkValues);
            if (tableExists(db, 'question_sync_conflicts')) {
              db.run('DELETE FROM question_sync_conflicts WHERE exam_id = ?1', pkValues);
            }
          }
        }
        const result = db.run(`DELETE FROM ${tableIdent} WHERE ${pkPredicate}`, pkValues);
        // Progress resets free request IDs locally. A synced reset must do the
        // same in this savepoint, without invalidating a newer answer's receipt.
        if (isHardPurge && result.changes > 0 && change.table_name === 'answer_submissions'
            && tableExists(db, 'qbank_answer_receipts')) {
          db.run('DELETE FROM qbank_answer_receipts WHERE submission_id=?1', [change.record_id]);
        }
      } catch (error) {
        databaseError(`删除记录失败: ${message(error)}`);
      }
    }
    forgetUpsertVersion(db, change.table_name, change.record_id);
    recordDeleteVersion(db, change, context.deviceId);
    observeRemoteChangeTimestamp(db, change, context.deviceId);
    return true;
  }

  const stored = storedDeleteVersion(db, change.table_name, change.record_id);
  if (upsertBlockedByDeleteVersion(db, change, idColumn, context.deviceId, stored)) return false;
  if (!skipLww && saveOpaqueDeleteUpsertConflict(db, change, idColumn, context.deviceId) !== null) return false;

  if (change.data === null) {
    if (change.database_name === null || change.database_name === undefined) return false;
    // If sender enriched an INSERT/UPDATE log entry after hard-purging the row (or child note tables),
    // treat absent payload on note/orphan records idempotently instead of poisoning quarantine.
    const existing = getRecordData(db, change.table_name, change.record_id, idColumn);
    if (
      existing === null
      && (
        change.table_name === 'notes'
        || change.table_name === 'note_document_formats'
        || change.table_name === 'note_learning_relations'
        || change.table_name === 'folder_items'
      )
    ) {
      return false;
    }
    databaseError(`INSERT/UPDATE 缺少 data 字段: ${change.table_name}.${idColumn} = ${change.record_id}`);
  }

  if (!skipLww) {
    const freshness = evaluateCloudUpsertFreshness(db, change, idColumn, stored);
    if (freshness.kind === 'suspectDrift') {
      throw new ClockDriftSuspectedError(change.table_name, change.record_id, freshness.driftMs);
    }
    if (freshness.kind === 'skipReplay') return false;
    if (freshness.kind === 'skipStale') {
      const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
      const isSemanticEcho = localData !== null && recordsSemanticallyEqualForSync(localData, change.data, change.table_name);
      if (!isSemanticEcho) {
        saveConflictRecord(db, {
          table_name: change.table_name,
          record_id: change.record_id,
          side: 'Cloud',
          data: change.data,
          winning_device_id: null,
          losing_device_id: change.source_device_id ?? null,
        });
      }
      return false;
    }
  }

  const localData = getRecordData(db, change.table_name, change.record_id, idColumn);
  const payload = change.data;
  const cloudTime = cloudUpdatedAtString(payload);
  const writerClock = cloudTime ?? (change.source_device_id && change.source_seq ? replayUpsertTime(change) : null);
  // A legacy row can omit device_id altogether. Once its version wins LWW,
  // retaining the previous writer would change its rank on the next replay.
  let clearWriterColumn = false;
  let clearedStoredWriter = false;
  if (!skipLww && isJsonObject(payload) && !Object.hasOwn(payload, 'device_id')
    && isJsonObject(localData) && typeof localData.device_id === 'string'
    && writerClock !== null && lwwTimestampMillis(writerClock) !== null && hasRowClock(db, change.table_name)) {
    const writer = tableInfo(db, change.table_name).find(column => column.name === 'device_id');
    if (writer) {
      clearWriterColumn = !writer.notNull && !writer.pkOrder;
    } else {
      // Old schemas round-trip device_id with other unknown fields. Drop
      // only the legacy string, never a separately versioned V5 field.
      const fields = readStoredUnknownFields(db, change.table_name, change.record_id);
      if (typeof fields.device_id === 'string') {
        delete fields.device_id;
        replaceStoredUnknownFields(db, change.table_name, change.record_id, fields);
        clearedStoredWriter = true;
      }
    }
  }
  if (localData !== null && recordsSemanticallyEqualForSync(localData, change.data, change.table_name)) {
    const updatedAtChanged = forceMetadataRefresh
      && isJsonObject(localData)
      && isJsonObject(change.data)
      && Object.hasOwn(change.data, 'updated_at')
      && localData.updated_at !== change.data.updated_at;
    if (!updatedAtChanged) {
      // An equal value can still supersede an older edit from a third writer.
      // Keep the causal timestamp without replacing local-only metadata, replaying
      // a partial upsert, or acknowledging an unsent local change as overwritten.
      const localTime = cloudUpdatedAtString(localData);
      if (!skipLww && cloudTime !== null && lwwTimestampMillis(cloudTime) !== null
        && (clearWriterColumn || clearedStoredWriter || localTime === null || compareTimestamps(cloudTime, localTime) > 0)
        && tableHasColumn(db, change.table_name, 'updated_at')) {
        const pk = primaryKeyColumns(db, change.table_name);
        const set = clearWriterColumn ? 'updated_at=?1, device_id=NULL' : 'updated_at=?1';
        db.run(`UPDATE ${quoteIdentifier(change.table_name)} SET ${set} WHERE ${buildPrimaryKeyPredicate(pk, 2)}`,
          [cloudTime, ...parseRecordKeyValues(change.table_name, change.record_id, pk)]);
        if (!allowFieldMerge) rememberUpsertVersion(db, change, idColumn);
      } else if (clearWriterColumn || clearedStoredWriter) {
        // A creation clock proves the winning author without changing a
        // legacy message's nullable edit clock or its displayed timestamp.
        if (clearWriterColumn) {
          const pk = primaryKeyColumns(db, change.table_name);
          db.run(`UPDATE ${quoteIdentifier(change.table_name)} SET device_id=NULL WHERE ${buildPrimaryKeyPredicate(pk)}`,
            parseRecordKeyValues(change.table_name, change.record_id, pk));
        }
        if (!allowFieldMerge) rememberUpsertVersion(db, change, idColumn);
      } else if (!allowFieldMerge && change.source_seq) {
        // The original publication may arrive after an identical relay, or
        // the writer may have restored the exact same value after a delete.
        const incoming = changeVersion(change, '');
        const previous = readUpsertVersion(db, change, localData, incoming.changedAt);
        if (previous && compareTimestamps(incoming.changedAt, previous.changedAt) === 0
            && compareOperationVersions(incoming, previous) > 0) rememberUpsertVersion(db, change, idColumn);
      }
      observeRemoteChangeTimestamp(db, change, context.deviceId);
      return false;
    }
  }

  const data = clearWriterColumn && isJsonObject(payload) ? { ...payload, device_id: null } : payload;
  applySingleRecord(db, change.table_name, change.record_id, data, allowFieldMerge, context,
    changeVersion(change, context.deviceId).changedAt);
  if (stored) clearDeleteVersion(db, change.table_name, change.record_id, stored);
  if (allowFieldMerge) forgetUpsertVersion(db, change.table_name, change.record_id);
  else rememberUpsertVersion(db, change, idColumn);
  observeRemoteChangeTimestamp(db, change, context.deviceId);
  return true;
}

import { toBase64, utf8Encode } from '../../../../platform/crypto/encoding.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../../platform/storage/api.ts';
import { concatBytes } from '../../../../platform/util/bytes.ts';
import { isJsonObject, type DbJson } from '../../../../platform/util/lossless-json.ts';
import { utf8ByteLength } from '../../../../platform/util/utf8.ts';
import {
  IndexChainManager,
  computeKeyedChunkId,
  encodeFramedPack,
  type CloudStorage,
  type IndexChainState,
  type KeyringSecrets,
  type PackContext,
  type RangeReader,
} from '../../../sync-providers/api.ts';
import { getRecordData, normalizeSqliteSecondDeleteTimestamp, recordIdsForPendingChange, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from '../../repository/record-data.ts';
import { unresolvedUploadKeyMatches, unresolvedUploadKeys } from '../../repository/conflicts.ts';
import { localOnlyPendingRows } from '../../repository/snapshot-scope.ts';
import { discardUnknownFieldsThrough } from '../../repository/unknown-fields.ts';
import { InvalidCompositeRecordIdError, ambiguousLegacyEditId, isAmbiguousLegacyCompositeRecordId, logicalRecordId, primaryKeyColumns, resolveLegacyCompositeUpsertId, syncCompositeKeyColumns, tableColumnNames, tableExists, usesLegacyColonRecordKey, v5CompositeRecordId } from '../../repository/sqlite-values.ts';
import {
  hasMaterializedV5ReviewPlan,
  recordV5ReviewPlanChange,
  v5ReviewPlanDeleteData,
} from '../../repository/v5-review-plans.ts';
import {
  deleteV5ColumnVersion,
  deleteV5PendingGcKey,
  getV5ChangeLogBinding,
  getV5JournalEntry,
  getV5RowMetaRow,
  listLaterV5JournalRecordIds,
  insertV5ChangeLogBinding,
  insertV5PendingGcKey,
  insertV5RuntimeOp,
  insertV5RuntimeReceipt,
  isolateV5OversizeOutboxOps,
  listV5PendingChangeLogRows,
  listV5PendingGcKeys,
  listV5PendingLocalCaptureOps,
  listV5UnpublishedOps,
  listV5JournalBindings,
  markV5JournalEntrySynced,
  markV5OpHeadAttempted,
  markV5OpLocalCaptured,
  markV5OpPublished,
  pendingV5Payloads,
  readV5ColumnVersion,
  readV5RuntimeSeq,
  recordV5OversizeQuarantine,
  retireV5JournalBinding,
  updateV5UnpublishedOpPayload,
  updateV5RuntimeHlc,
  updateV5RuntimeSeqAndHlc,
  upsertV5ColumnVersion,
  upsertV5RowMeta,
  type V5JournalBinding,
  type V5JournalEntry,
  type V5UnpublishedOp,
} from '../../repository/v5-runtime-bridge.ts';
import { guardV5HeadCommit, syncV5HeadCommitRecords } from '../../repository/v5-head-commit.ts';
import { hasV5AppliedOp, recordReceivedOp } from '../../repository/v5-vaults.ts';
import { parseSyncChange, serializeSyncChange, type EngineChange } from '../change-payload.ts';
import { isProtectedSyncTable } from '../classification.ts';
import { Hlc, type HlcClock } from '../hlc.ts';
import { compareLwwTimestamps, compareTimestamps, lwwTimestampMillis, timestampValueToLwwString } from '../lww.ts';
import { readUnknownFieldsForRoundTrip, type UnknownFieldVersion } from '../unknown-fields.ts';
import { computeCanonicalOpHash } from '../version-vector.ts';
import {
  MAX_V5_PACK_PLAINTEXT_BYTES,
  decodeV5Json,
  encodeV5Json,
  hexBytes,
  requireMasterKey,
  resolveV5IndexPath,
  restoreRemoteV5Head,
  reviewScheduleVersions,
  sealV5IndexObject,
  unsealV5IndexObject,
  valueHashV5,
  writerKeyOf,
  type ChunkReference,
  type RemoteHead,
  type RestoredHead,
  type V5RuntimeOperation,
  type Versions,
} from './blob-sync.ts';

export interface V5PushEnv {
  repoId: string;
  deviceId: string;
  incarnationId: string;
  stateDb: DatabaseHandle;
  databases: ReadonlyMap<string, DatabaseHandle>;
  storage: CloudStorage & RangeReader;
  secrets: KeyringSecrets;
  contentEpoch: number;
  supersededRetentionGenerations: number;
  maxPackPlaintextBytes: number;
  clock: HlcClock;
  now: () => number;
  observe: (op: { deviceId: string; incarnationId: string; seq: bigint }) => void;
}

export function opCanonicalHashV5(op: V5RuntimeOperation, change: EngineChange): Uint8Array {
  return computeCanonicalOpHash({
    ...op,
    ordinal: 0,
    db: change.database_name ?? 'vfs',
    table: change.table_name,
    recordId: change.record_id,
    op: change.operation === 'Delete' ? 2 : 1,
    hlc: change.changed_at,
    canonicalPayload: encodeV5Json(op),
  });
}

export function legacyBackfillCandidateHashesV5(op: V5RuntimeOperation, change: EngineChange): Uint8Array[] {
  if (!syncCompositeKeyColumns(change.table_name)) return [];
  const hashes: Uint8Array[] = [];
  if (op.sourceChangedAt !== undefined) {
    const { sourceChangedAt: _sourceChangedAt, ...legacy } = op;
    hashes.push(opCanonicalHashV5(legacy, change));
    return hashes;
  }
  let maxOwnVersionHlc: string | undefined;
  for (const v of Object.values(op.versions)) {
    if (v.dev !== op.deviceId) continue;
    if (maxOwnVersionHlc === undefined || compareTimestamps(maxOwnVersionHlc, v.hlc) < 0) {
      maxOwnVersionHlc = v.hlc;
    }
  }
  if (maxOwnVersionHlc !== undefined && compareTimestamps(change.changed_at, maxOwnVersionHlc) < 0) {
    const preFloorChange = { ...change, changed_at: maxOwnVersionHlc };
    hashes.push(opCanonicalHashV5({ ...op, change: serializeSyncChange(preFloorChange) }, preFloorChange));
  }
  if (isJsonObject(change.data)) {
    for (const candidate of [change.data.updated_at, change.data.created_at, change.data.added_at]) {
      const ts = timestampValueToLwwString(candidate);
      if (ts === null || lwwTimestampMillis(ts) === null) continue;
      hashes.push(opCanonicalHashV5({ ...op, sourceChangedAt: ts }, change));
      const ms = lwwTimestampMillis(ts);
      if (ms !== null && ms >= 0n) {
        const floorHlc = new Hlc(ms, 0).toString();
        if (compareTimestamps(floorHlc, change.changed_at) < 0) {
          const flooredChange = { ...change, changed_at: floorHlc };
          hashes.push(opCanonicalHashV5({ ...op, change: serializeSyncChange(flooredChange) }, flooredChange));
        }
      }
    }
  }
  return hashes;
}

/** Preserve opaque registers' original versions when an old writer edits known columns. */
export function mergeKnownRowWithUnknownVault(
  db: SqlExecutor,
  change: EngineChange,
  version: UnknownFieldVersion,
): { data: Record<string, DbJson>; versions: Versions } {
  const data = isJsonObject(change.data) ? { ...change.data } : {};
  const deltas = data[SYNC_FIELD_DELTAS_KEY];
  delete data[SYNC_FIELD_DELTAS_KEY];
  const versions: Versions = {};
  for (const [col, value] of Object.entries(data)) {
    const previous = readV5ColumnVersion(db, change.database_name ?? 'vfs', change.table_name, change.record_id, col);
    const supplied = isJsonObject(deltas) ? deltas[col] : undefined;
    if (isJsonObject(supplied) && typeof supplied.hlc === 'string' && typeof supplied.dev === 'string') {
      versions[col] = { hlc: supplied.hlc, dev: supplied.dev };
    } else if (previous && previous.value_hash === valueHashV5(value)) {
      versions[col] = { hlc: previous.col_hlc, dev: previous.col_dev };
    } else {
      versions[col] = { ...version };
    }
  }
  const opaque = readUnknownFieldsForRoundTrip(db, change.table_name, change.record_id);
  const known = new Set(tableColumnNames(db, change.table_name));
  for (const [key, value] of Object.entries(opaque.values)) {
    if (!known.has(key)) {
      data[key] = value;
      if (!opaque.fieldDeltas[key]) throw new Error(`Opaque column lacks original version: ${key}`);
      versions[key] = opaque.fieldDeltas[key]!;
    }
  }
  return { data, versions: reviewScheduleVersions(change.table_name, data, versions, version) };
}

function captureLocalRegisters(
  tx: SqlExecutor, op: V5RuntimeOperation, previousHash: Uint8Array | null, previousHlc: string | null,
): void {
  const change = parseSyncChange(op.change);
  const received = recordReceivedOp(
    tx,
    {
      source_device_id: op.deviceId,
      incarnation_id: op.incarnationId,
      source_seq: op.seq,
      op_hash: opCanonicalHashV5(op, change),
    },
    'materialized',
    previousHash ? () => previousHash : () => legacyBackfillCandidateHashesV5(op, change),
  );
  if (!received.shouldMaterialize && !received.isNew && previousHlc === null) return;
  let recordId: string;
  try {
    const pk = tableExists(tx, change.table_name) ? primaryKeyColumns(tx, change.table_name) : [];
    recordId = v5CompositeRecordId(change.table_name, change.record_id, pk, change.data);
  } catch (error) {
    if (error instanceof InvalidCompositeRecordIdError) return;
    throw error;
  }
  const incoming = reviewScheduleVersions(change.table_name, change.data, op.versions, {
    hlc: change.changed_at,
    dev: op.deviceId,
  });
  if (change.table_name === 'review_plans') {
    recordV5ReviewPlanChange(tx, change, incoming);
    if (change.operation === 'Delete' || !hasMaterializedV5ReviewPlan(tx, recordId)) return;
  }
  const meta = getV5RowMetaRow(tx, change.table_name, recordId);
  const versions = meta ? decodeV5Json<Versions>(meta.col_versions_json) : {};
  let floor = meta?.floor_deleted_hlc ?? null;
  let floorDev = meta?.floor_deleted_dev ?? null;
  if (change.operation === 'Delete') {
    if (!floor || compareLwwTimestamps(change.changed_at, op.deviceId, '', floor, floorDev ?? '', '') > 0) {
      floor = change.changed_at;
      floorDev = op.deviceId;
    }
    for (const [col] of Object.entries(versions)) {
      const v = versions[col]!;
      if (compareLwwTimestamps(v.hlc, v.dev, '', floor!, floorDev ?? '', '') <= 0) {
        delete versions[col];
        deleteV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, recordId, col);
      }
    }
    discardUnknownFieldsThrough(tx, change.table_name, recordId, { hlc: floor, dev: floorDev ?? '' });
  } else if (isJsonObject(change.data)) {
    const known = new Set(tableColumnNames(tx, change.table_name));
    const pk = new Set(primaryKeyColumns(tx, change.table_name));
    for (const [col, value] of Object.entries(change.data)) {
      if (pk.has(col)) continue;
      const v = incoming[col]!;
      const previous = versions[col];
      // Only replace the register this operation originally captured.
      const rewritten = previousHlc !== null && previous?.hlc === previousHlc
        && previous.dev === op.deviceId && v.dev === op.deviceId && v.hlc === change.changed_at;
      if (floor && compareLwwTimestamps(v.hlc, v.dev, '', floor, floorDev ?? '', '') <= 0) {
        if (rewritten) {
          delete versions[col];
          deleteV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, recordId, col);
        }
        continue;
      }
      if (previous && !rewritten && compareLwwTimestamps(v.hlc, v.dev, '', previous.hlc, previous.dev, '') < 0) continue;
      if (rewritten) deleteV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, recordId, col);
      versions[col] = v;
      if (known.has(col)) {
        upsertV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, recordId, col, v.hlc, valueHashV5(value), v.dev);
      }
    }
  }
  upsertV5RowMeta(tx, change.table_name, recordId, floor, floorDev, encodeV5Json(versions));
}

function localTable(database: string, table: string): boolean {
  // SQLite folds ASCII identifiers. Keep the original spelling on the wire.
  return isProtectedSyncTable(database, table.replace(/[A-Z]/g, letter => letter.toLowerCase()));
}

/** A private operation that already has a sequence cannot be skipped or renumbered.
 * Check every writer before either publishing or confirming a previously attempted HEAD. */
export function assertV5OutboxScope(stateDb: DatabaseHandle, repoId: string): void {
  for (const { payload } of pendingV5Payloads(stateDb, repoId)) {
    const change = parseSyncChange(decodeV5Json<V5RuntimeOperation>(payload).change);
    if (localTable(change.database_name ?? 'vfs', change.table_name)) {
      throw new Error('[E_SYNC_V5_LOCAL_OUTBOX] V5 发件箱中存在仅限本机的记录，已暂停同步并保留原队列。');
    }
  }
}

function uploadHoldCheck(env: V5PushEnv): (change: EngineChange) => boolean {
  const cached = new Map<string, Set<string>>();
  return change => {
    const name = change.database_name ?? 'vfs';
    const db = env.databases.get(name);
    if (!db) return false;
    let keys = cached.get(name);
    if (!keys) {
      keys = unresolvedUploadKeys(db);
      cached.set(name, keys);
    }
    const table = change.table_name;
    if (unresolvedUploadKeyMatches(keys, change.table_name, change.record_id)) return true;
    if (table === 'notes' && isJsonObject(change.data) && typeof change.data.resource_id === 'string'
      && unresolvedUploadKeyMatches(keys, 'resources', change.data.resource_id)) return true;
    const journal = change.change_log_id != null && usesLegacyColonRecordKey(table)
      ? getV5JournalEntry(db, change.change_log_id, table) : undefined;
    const legacy = journal && isAmbiguousLegacyCompositeRecordId(table, journal.record_id) ? journal : undefined;
    if (!legacy && !keys.size) return false;
    if (!tableExists(db, table)) return false;
    try {
      const id = v5CompositeRecordId(table, change.record_id, primaryKeyColumns(db, table), change.data);
      // Older runtimes could queue several exact rows from one ambiguous entry.
      return unresolvedUploadKeyMatches(keys, table, id) || (legacy !== undefined
        && (!recordIdsForPendingChange(db, table, legacy.record_id, change.operation).includes(id)
          || unresolvedUploadKeyMatches(keys, table, legacy.record_id)));
    } catch (error) {
      if (error instanceof InvalidCompositeRecordIdError) return legacy !== undefined;
      throw error;
    }
  };
}

export async function collectV5Garbage(env: V5PushEnv): Promise<void> {
  for (const row of listV5PendingGcKeys(env.stateDb, env.repoId)) {
    try {
      await env.storage.delete(row.obj_key);
    } catch (_err) {
      continue;
    }
    deleteV5PendingGcKey(env.stateDb, env.repoId, row.obj_key);
  }
}

const noteDependencies = new Set(['note_document_formats', 'note_document_revisions', 'note_learning_relations']);

function journalOwnsRecord(
  target: SqlExecutor, journal: V5JournalEntry, table: string, record: string, data?: DbJson | null, keepAmbiguous = false,
): boolean {
  if (journal.table_name !== table) {
    return journal.table_name === 'notes' && noteDependencies.has(table)
      && isJsonObject(data) && data.note_id === journal.record_id;
  }
  const id = logicalRecordId(table, record);
  if (logicalRecordId(table, journal.record_id) === id) return true;
  if (!isAmbiguousLegacyCompositeRecordId(table, journal.record_id)) return false;
  const candidates = recordIdsForPendingChange(target, table, journal.record_id, 'Update');
  // A collision can temporarily make an existing binding unverifiable. The
  // journal stays pending until its exact record is known again.
  if (!candidates.length) return keepAmbiguous && ambiguousLegacyEditId(table, id) === journal.record_id;
  return candidates.some(candidate => logicalRecordId(table, candidate) === id);
}

function journalMatchesChange(target: SqlExecutor, journal: V5JournalEntry, change: EngineChange): boolean {
  if (!journalOwnsRecord(target, journal, change.table_name, change.record_id, change.data)) return false;
  const operation = journal.operation.toUpperCase();
  if (operation !== change.operation.toUpperCase()) {
    if (journal.table_name === change.table_name) {
      // The collector emits a tombstone for a previously synced row missing at upload time.
      if (change.operation !== 'Delete' || operation === 'DELETE'
        || getRecordData(target, change.table_name, change.record_id, 'id') !== null) return false;
    } else if (operation === 'DELETE') return false;
  }
  return journal.changed_at === change.changed_at
    || (change.operation === 'Delete' && normalizeSqliteSecondDeleteTimestamp(journal.changed_at) === change.changed_at)
    || lwwTimestampMillis(change.changed_at) === null;
}

function bindingMatchesJournal(
  target: SqlExecutor, binding: V5JournalBinding, id: number | bigint, journal: V5JournalEntry, currentDeviceId: string,
): boolean {
  if (binding.published === 1 && binding.deviceId !== currentDeviceId) return false;
  const restoredWithoutAppliedOp = binding.local_captured === 1
    && tableExists(target, '__sync_applied_ops')
    && !hasV5AppliedOp(target, binding);
  let boundChange: EngineChange | undefined;
  const getBoundChange = (): EngineChange => {
    boundChange ??= parseSyncChange(decodeV5Json<V5RuntimeOperation>(binding.op_payload).change);
    return boundChange;
  };
  if (binding.changed_at !== null) {
    if (binding.changed_at !== journal.changed_at) return false;
  } else {
    if (binding.deviceId !== currentDeviceId) return false;
    if (restoredWithoutAppliedOp && journal.operation.toUpperCase() === 'DELETE') return false;
    const opHlc = Hlc.parse(getBoundChange().changed_at);
    const journalMs = lwwTimestampMillis(journal.changed_at);
    if (opHlc !== null && journalMs !== null && journalMs > opHlc.millis) return false;
  }
  if ((binding.published === 1 || binding.deviceId !== currentDeviceId || restoredWithoutAppliedOp)
    && journal.operation.toUpperCase() !== 'DELETE'
    && !noteDependencies.has(binding.table_name)) {
    try {
      const expected = getBoundChange();
      const recordId = resolveLegacyCompositeUpsertId(binding.table_name, binding.record_id, expected.data);
      const targetLogicalId = logicalRecordId(binding.table_name, recordId);
      const hasLaterSameRecord = listLaterV5JournalRecordIds(target, id, binding.table_name).some(laterId =>
        logicalRecordId(binding.table_name, laterId) === targetLogicalId
        || (isAmbiguousLegacyCompositeRecordId(binding.table_name, laterId)
          && ambiguousLegacyEditId(binding.table_name, recordId) === laterId));
      if (!hasLaterSameRecord) {
        const liveRow = getRecordData(target, binding.table_name, recordId, 'id');
        if (liveRow === null || expected.data === null || !recordsSemanticallyEqualForSync(liveRow, expected.data)) {
          return false;
        }
      }
    } catch (error) {
      if (!(error instanceof InvalidCompositeRecordIdError)) throw error;
    }
  }
  return true;
}

function matchingJournalBindings(
  state: SqlExecutor, repoId: string, name: string, target: SqlExecutor, id: number | bigint, journal: V5JournalEntry,
  currentDeviceId: string,
): V5JournalBinding[] {
  return listV5JournalBindings(state, repoId, name, id).filter(binding => {
    const sameOperation = binding.operation.toUpperCase() === journal.operation.toUpperCase();
    if (sameOperation
      && bindingMatchesJournal(target, binding, id, journal, currentDeviceId)
      && journalOwnsRecord(target, journal, binding.table_name, binding.record_id,
        binding.dependent_payload ? parseSyncChange(decodeV5Json<V5RuntimeOperation>(binding.dependent_payload).change).data : undefined,
        true)) {
      return true;
    }
    retireV5JournalBinding(state, binding);
    return false;
  });
}

function currentJournalBinding(binding: V5JournalBinding, deviceId: string): boolean {
  return binding.deviceId === deviceId || (binding.published === 0 && binding.head_attempted === 1);
}

export function enqueueLocalChangesV5(
  env: V5PushEnv,
  changes: readonly EngineChange[],
): {
  validCount: number;
  newOversize: number;
  quarantinedOversize: number;
  quarantinedLogIds: Array<{ databaseName: string; logId: number | bigint }>;
} {
  const { stateDb: db, repoId, deviceId, incarnationId } = env;
  let validCount = 0;
  let newOversize = 0;
  let quarantinedOversize = 0;
  const quarantinedLogIds: Array<{ databaseName: string; logId: number | bigint }> = [];
  if (!changes.length) return { validCount, newOversize, quarantinedOversize, quarantinedLogIds };
  const blocked = uploadHoldCheck(env);
  db.transaction(tx => {
    let seq = readV5RuntimeSeq(tx, repoId, deviceId);
    for (const input of changes) {
      if (blocked(input)) continue;
      const dbName = input.database_name ?? 'vfs';
      const target = env.databases.get(dbName);
      if (!target) throw new Error(`No database route: ${input.database_name}`);
      const id = input.change_log_id;
      const journal = id == null ? undefined : getV5JournalEntry(target, id);
      if (id != null && journal) {
        const bindings = matchingJournalBindings(tx, repoId, dbName, target, id, journal, deviceId);
        if (Number(journal.sync_version) !== 0 || !journalMatchesChange(target, journal, input)) continue;
        if (bindings.some(binding => binding.table_name === input.table_name
          && logicalRecordId(input.table_name, binding.record_id) === logicalRecordId(input.table_name, input.record_id)
          && currentJournalBinding(binding, deviceId))) {
          validCount++;
          continue;
        }
      } else if (id != null && listV5JournalBindings(tx, repoId, dbName, id).some(binding =>
        binding.deviceId === deviceId && binding.table_name === input.table_name && binding.record_id === input.record_id
        && binding.operation.toUpperCase() === input.operation.toUpperCase())) {
        validCount++;
        continue;
      }
      const nextSeq = seq + 1n;
      if (nextSeq > (1n << 63n) - 1n) throw new RangeError('Source sequence exhausted');
      const hlc = env.clock.tick(BigInt(env.now())).toString();
      const merged = input.operation === 'Delete'
        ? {
            data: input.table_name === 'review_plans' ? v5ReviewPlanDeleteData(target, input.record_id) : null,
            versions: {},
          }
        : mergeKnownRowWithUnknownVault(target, input, { hlc, dev: deviceId, seq: nextSeq });
      const change = { ...input, data: merged.data, changed_at: hlc, source_device_id: deviceId, source_seq: nextSeq };
      const maxPackBytes = env.maxPackPlaintextBytes ?? MAX_V5_PACK_PLAINTEXT_BYTES;
      const sourceMillis = input.change_log_id != null && Boolean(syncCompositeKeyColumns(input.table_name))
        ? lwwTimestampMillis(input.changed_at)
        : null;
      let op: V5RuntimeOperation = {
        deviceId,
        incarnationId,
        seq: nextSeq,
        change: serializeSyncChange(change),
        // Capture can happen days after the edit. Keep causal HLCs for the registers
        // and carry the source time independently for opaque legacy deletion floors.
        ...(sourceMillis !== null ? { sourceChangedAt: input.changed_at } : {}),
        versions: merged.versions,
      };
      let payload = encodeV5Json(op);
      let byteLen = utf8ByteLength(payload);
      if (byteLen > maxPackBytes && sourceMillis !== null) {
        const currentHlc = Hlc.parse(hlc);
        const floorChange = currentHlc !== null && sourceMillis >= 0n && sourceMillis <= currentHlc.millis
          ? { ...change, changed_at: new Hlc(sourceMillis, 0).toString() }
          : change;
        op = {
          deviceId,
          incarnationId,
          seq: nextSeq,
          change: serializeSyncChange(floorChange),
          versions: merged.versions,
        };
        payload = encodeV5Json(op);
        byteLen = utf8ByteLength(payload);
      }
      if (byteLen > maxPackBytes) {
        quarantinedOversize++;
        const key = [repoId, deviceId, dbName, input.change_log_id ?? -1, input.table_name, input.record_id, input.operation] as const;
        if (recordV5OversizeQuarantine(tx, key, byteLen)) newOversize++;
        if (input.change_log_id != null) quarantinedLogIds.push({ databaseName: dbName, logId: input.change_log_id });
        continue;
      }
      seq = nextSeq;
      validCount++;
      insertV5RuntimeOp(tx, repoId, deviceId, incarnationId, seq.toString(), payload);
      if (input.change_log_id != null) {
        insertV5ChangeLogBinding(
          tx,
          repoId,
          deviceId,
          dbName,
          String(input.change_log_id),
          input.table_name,
          input.record_id,
          journal?.operation ?? input.operation,
          incarnationId,
          seq.toString(),
          journal?.changed_at ?? input.changed_at,
        );
      }
      updateV5RuntimeSeqAndHlc(tx, seq.toString(), hlc, repoId, deviceId);
    }
  });
  return { validCount, newOversize, quarantinedOversize, quarantinedLogIds };
}

export function capturePendingLocalV5(env: V5PushEnv): void {
  const { stateDb: db, repoId, deviceId } = env;
  const blocked = uploadHoldCheck(env);
  for (const row of listV5PendingLocalCaptureOps(db, repoId, deviceId)) {
    const op = decodeV5Json<V5RuntimeOperation>(row.payload);
    op.seq = BigInt(op.seq);
    const change = parseSyncChange(op.change);
    if (!row.head_attempted && blocked(change)) continue;
    const target = env.databases.get(change.database_name ?? 'vfs');
    if (!target) throw new Error(`No database route: ${change.database_name}`);
    target.transaction(tx => captureLocalRegisters(tx, op, row.previous_local_hash, row.previous_local_hlc));
    markV5OpLocalCaptured(db, repoId, deviceId, op.incarnationId, op.seq.toString());
  }
}

export function captureUnboundLocalChangeLogsV5(env: V5PushEnv, table?: string): void {
  const changes: EngineChange[] = [];
  for (const [databaseName, db] of env.databases) {
    if (!tableExists(db, '__change_log') || !tableExists(db, '__sync_row_meta')) continue;
    const pending = listV5PendingChangeLogRows(db, table);
    if (!pending.length) continue;
    const unresolved = unresolvedUploadKeys(db);
    const localOnly = databaseName === 'vfs' || databaseName === 'mistakes' || databaseName === 'chat_v2'
      ? localOnlyPendingRows(db, databaseName) : null;
    for (const row of pending) {
      if (localOnly?.ids.has(String(row.id)) || localTable(databaseName, row.table_name)) continue;
      const operation = row.operation.toUpperCase() === 'DELETE'
        ? 'Delete'
        : row.operation.toUpperCase() === 'INSERT'
          ? 'Insert'
          : 'Update';
      if (!tableExists(db, row.table_name)) continue;
      if (unresolvedUploadKeyMatches(unresolved, row.table_name, row.record_id)) continue;
      const bindings = matchingJournalBindings(env.stateDb, env.repoId, databaseName, db, row.id, row, env.deviceId);
      for (const recordId of recordIdsForPendingChange(db, row.table_name, row.record_id, operation)) {
        if (unresolvedUploadKeyMatches(unresolved, row.table_name, recordId)) continue;
        if (bindings.some(binding => currentJournalBinding(binding, env.deviceId) && binding.table_name === row.table_name
          && logicalRecordId(row.table_name, binding.record_id) === logicalRecordId(row.table_name, recordId))) continue;
        let data: DbJson | null;
        try {
          data = operation === 'Delete' ? null : getRecordData(db, row.table_name, recordId, 'id');
        } catch (error) {
          if (error instanceof InvalidCompositeRecordIdError) continue;
          throw error;
        }
        if (operation !== 'Delete' && data === null) continue;
        changes.push({ ...row, record_id: recordId, operation, data, database_name: databaseName, change_log_id: row.id });
      }
    }
  }
  enqueueLocalChangesV5(env, changes);
  capturePendingLocalV5(env);
}

function serializeChain(chain: IndexChainState): unknown {
  return {
    generation: chain.generation,
    base: { key: chain.base.key },
    deltas: chain.deltas.map(index => ({ key: index.key })),
  };
}

function serializeRefs(refs: ChunkReference[]): unknown {
  return refs.map(ref => ({
    ...ref,
    location: { ...ref.location, chunkId: hexBytes(ref.location.chunkId) },
  }));
}

function v5HeadKey(env: Pick<V5PushEnv, 'repoId' | 'deviceId' | 'incarnationId'>): string {
  return `sync-v5/${env.repoId}/heads/${env.deviceId}_${env.incarnationId}.json`;
}

function backfillV5SourceTime(env: V5PushEnv, op: V5RuntimeOperation, change: EngineChange): string | undefined {
  if (op.sourceChangedAt !== undefined || !syncCompositeKeyColumns(change.table_name)) return;
  const { stateDb, repoId, deviceId } = env;
  const seq = op.seq.toString();
  const binding = getV5ChangeLogBinding(stateDb, repoId, deviceId, op.incarnationId, seq);
  const target = binding && env.databases.get(binding.database_name);
  if (!binding || !target) return;
  const journal = getV5JournalEntry(target, BigInt(binding.change_log_id), binding.table_name);
  let sourceTime = binding.changed_at ?? (journal && journal.operation.toUpperCase() === binding.operation.toUpperCase()
    && journalOwnsRecord(target, journal, binding.table_name, binding.record_id, change.data) ? journal.changed_at : undefined);
  let previousHlc: string | null = null;
  if (sourceTime == null && change.operation !== 'Delete') {
    // The queued snapshot belongs to this operation, even if the live row has moved on.
    const rowTime = (row: DbJson | null) => isJsonObject(row)
      ? timestampValueToLwwString(row.updated_at ?? row.created_at ?? row.added_at) : null;
    const recordId = resolveLegacyCompositeUpsertId(binding.table_name, binding.record_id, change.data);
    let fallback = rowTime(change.data);
    if (fallback === null) {
      try { fallback = rowTime(getRecordData(target, binding.table_name, recordId, 'id')); }
      catch (error) {
        if (!(error instanceof InvalidCompositeRecordIdError)) throw error;
      }
    }
    if (fallback !== null && lwwTimestampMillis(fallback) !== null && compareTimestamps(fallback, change.changed_at) < 0) {
      sourceTime = fallback;
    }
  }
  if (sourceTime == null) return;
  const sourceMillis = lwwTimestampMillis(sourceTime);
  if (sourceMillis === null) return;
  let payload = encodeV5Json({ ...op, sourceChangedAt: sourceTime });
  if (utf8ByteLength(payload) > env.maxPackPlaintextBytes) {
    // For a legacy op at the pack limit, carry sourceTime in the fixed-width change.changed_at
    // field while keeping op.versions untouched so pre-upgrade and post-upgrade heads converge.
    const currentHlc = Hlc.parse(change.changed_at);
    if (currentHlc === null || sourceMillis < 0n || compareTimestamps(sourceTime, change.changed_at) >= 0) return;
    const hlc = new Hlc(sourceMillis, 0).toString();
    payload = encodeV5Json({ ...op, change: serializeSyncChange({ ...change, changed_at: hlc }) });
    if (utf8ByteLength(payload) > env.maxPackPlaintextBytes) return;
  }
  updateV5UnpublishedOpPayload(stateDb, repoId, deviceId, op.incarnationId, seq, payload, opCanonicalHashV5(op, change), previousHlc);
  return payload;
}

const logKey = (database: string, id: number | bigint) => `${database}\u001f${id}`;
export const v5OpKey = (op: { deviceId: string; incarnationId: string; seq: string | bigint }): string =>
  `${writerKeyOf(op)}:${op.seq}`;

function settleV5ChangeLogs(
  env: V5PushEnv,
  changes: readonly EngineChange[],
  confirmed: readonly V5UnpublishedOp[] = [],
  quarantined = new Set<string>(),
): void {
  const { stateDb, repoId } = env;
  const confirmedKeys = new Set(confirmed.map(v5OpKey));
  const journals = new Map<string, { name: string; id: bigint; candidates: EngineChange[] }>();
  const add = (change: EngineChange) => {
    if (change.change_log_id == null) return;
    const name = change.database_name ?? 'vfs';
    const id = BigInt(change.change_log_id);
    const key = logKey(name, id);
    const group = journals.get(key) ?? { name, id, candidates: [] };
    group.candidates.push(change);
    journals.set(key, group);
  };
  for (const change of changes) add(change);
  for (const row of confirmed) {
    const binding = getV5ChangeLogBinding(stateDb, repoId, row.deviceId, row.incarnationId, row.seq);
    if (!binding) continue;
    const name = binding.database_name;
    const id = BigInt(binding.change_log_id);
    const key = logKey(name, id);
    if (!journals.has(key)) journals.set(key, { name, id, candidates: [] });
  }
  for (const [key, { name, id, candidates }] of journals) {
    const target = env.databases.get(name);
    if (!target) continue;
    target.transaction(tx => {
      const journal = getV5JournalEntry(tx, id);
      if (!journal) return;
      const bindings = matchingJournalBindings(stateDb, repoId, name, tx, id, journal, env.deviceId)
        .filter(binding => currentJournalBinding(binding, env.deviceId) || confirmedKeys.has(v5OpKey(binding)));
      if (Number(journal.sync_version) !== 0) return;
      const allowQuarantine = quarantined.has(key);
      const ready = (binding: V5JournalBinding) =>
        binding.published === 1 || confirmedKeys.has(v5OpKey(binding)) || (allowQuarantine && binding.published === -1);
      if (bindings.some(binding => !ready(binding))) return;
      const matches = (table: string, record: string) => bindings.some(binding => binding.table_name === table
        && logicalRecordId(table, binding.record_id) === logicalRecordId(table, record));
      const valid = candidates.filter(change => journalMatchesChange(tx, journal, change));
      const covered = (table: string, record: string) => matches(table, record)
        || (allowQuarantine && valid.some(change => change.table_name === table
          && logicalRecordId(table, change.record_id) === logicalRecordId(table, record)));
      const operation = journal.operation.toUpperCase() === 'DELETE' ? 'Delete' : 'Update';
      const records = recordIdsForPendingChange(tx, journal.table_name, journal.record_id, operation);
      if (!records.length || !records.every(id => covered(journal.table_name, id))
        || !valid.every(change => covered(change.table_name, change.record_id))) return;
      markV5JournalEntrySynced(tx, id, journal);
    }, { behavior: 'immediate' });
  }
}

export function refreshV5HeadCommitRecords(env: Pick<V5PushEnv, 'stateDb' | 'repoId' | 'databases'>, persist: boolean): void {
  const { stateDb, repoId, databases } = env;
  const headsByTarget = new Map<DatabaseHandle, Map<string, EngineChange[]>>();
  for (const target of databases.values()) headsByTarget.set(target, new Map());
  for (const row of listV5UnpublishedOps(stateDb, repoId, undefined, true)) {
    const change = parseSyncChange(decodeV5Json<V5RuntimeOperation>(row.payload).change);
    const heads = headsByTarget.get(databases.get(change.database_name ?? 'vfs')!);
    if (!heads) continue;
    const key = v5HeadKey({ repoId, ...row });
    const batch = heads.get(key) ?? [];
    batch.push(change);
    heads.set(key, batch);
  }
  for (const [target, heads] of headsByTarget) syncV5HeadCommitRecords(target, repoId, heads, persist);
}

export function confirmV5HeadOps(
  env: V5PushEnv, rows: readonly V5UnpublishedOp[], changes: readonly EngineChange[] = [],
  garbageKeys: readonly string[] = [],
): void {
  if (!rows.length) return;
  const { stateDb, repoId } = env;
  // If journal settlement fails, leave the outbox pending so observation can retry it.
  settleV5ChangeLogs(env, changes, rows);
  const receipted: V5UnpublishedOp[] = [];
  for (const row of rows) {
    const change = parseSyncChange(decodeV5Json<V5RuntimeOperation>(row.payload).change);
    const target = env.databases.get(change.database_name ?? 'vfs');
    if (!target || !tableExists(target, '__sync_applied_ops') || hasV5AppliedOp(target, row)) {
      receipted.push(row);
    }
  }
  stateDb.transaction(tx => {
    updateV5RuntimeHlc(tx, env.clock.tick(BigInt(env.now())).toString(), repoId, env.deviceId);
    for (const row of receipted) {
      insertV5RuntimeReceipt(tx, repoId, row.deviceId, row.incarnationId, row.seq);
    }
    for (const row of rows) {
      markV5OpPublished(tx, repoId, row.deviceId, row.incarnationId, row.seq);
    }
    for (const key of garbageKeys) insertV5PendingGcKey(tx, repoId, key);
  });
  refreshV5HeadCommitRecords(env, true);
  for (const row of receipted) env.observe({ ...row, seq: BigInt(row.seq) });
}

async function putV5HeadCommit(env: V5PushEnv, key: string, bytes: Uint8Array): Promise<void> {
  try {
    await env.storage.put(key, bytes);
  } catch (putError) {
    let remote: Uint8Array | null;
    try { remote = await env.storage.get(key); }
    catch { throw putError; }
    if (remote?.length !== bytes.length || !remote.every((byte, i) => byte === bytes[i])) throw putError;
  }
}

async function prepareV5Head(
  env: V5PushEnv,
  head: RestoredHead | undefined,
  fresh: ReadonlyArray<{ op: V5RuntimeOperation; plain: Uint8Array }>,
): Promise<{ bytes: Uint8Array; garbageKeys: string[] }> {
  const { repoId, deviceId, incarnationId, maxPackPlaintextBytes: limit } = env;
  const chain = new IndexChainManager(deviceId, head?.chain);
  const refs = [...(head?.refs ?? [])];
  const packKeys: string[] = [];
  const entries: Parameters<IndexChainManager['appendDelta']>[0]['entries'] = [];
  for (let start = 0; start < fresh.length;) {
    let end = start;
    let size = 0;
    while (end < fresh.length && size + fresh[end]!.plain.length <= limit) size += fresh[end++]!.plain.length;
    const batch = fresh.slice(start, end).map(({ plain }) => plain);
    const containerId = hexBytes(computeKeyedChunkId(env.secrets.kCid, concatBytes(batch)));
    const packKey = `sync-v5/${repoId}/packs/${deviceId}/${incarnationId}/${env.contentEpoch}/${containerId}.pack`;
    const context: PackContext = {
      magic: 'DSPK',
      repoId,
      deviceId,
      incarnationId,
      containerId,
      contentEpoch: env.contentEpoch,
    };
    const pack = encodeFramedPack(batch, requireMasterKey(env.secrets, env.contentEpoch), env.secrets.kCid, context);
    if (!await env.storage.exists(packKey)) await env.storage.put(packKey, pack.bytes);
    const packTableIndex = packKeys.length;
    packKeys.push(packKey);
    pack.entries.forEach((entry, i) => {
      const { op } = fresh[start + i]!;
      refs.push({
        deviceId,
        incarnationId,
        seq: op.seq,
        chunk: hexBytes(entry.chunkId),
        packKey,
        context,
        location: entry,
      });
      entries.push({ ...entry, compression: 0, packTableIndex, entryDataOffset: BigInt(entry.entryDataOffset) });
    });
    start = end;
  }
  const update = chain.appendDelta({ packKeys, entries });
  const indexPath = (key: string) => resolveV5IndexPath(repoId, incarnationId, key);
  const state = chain.getState();
  const sealParams = { repoId, deviceId, incarnationId, contentEpoch: env.contentEpoch, secrets: env.secrets };
  for (const index of [state.base, ...state.deltas]) {
    const path = indexPath(index.key);
    if (!await env.storage.exists(path)) {
      const chunks = new Set(index.index.entries.map(entry => hexBytes(entry.chunkId)));
      await env.storage.put(
        path,
        sealV5IndexObject(
          {
            binary: toBase64(index.bytes),
            refs: serializeRefs(refs.filter(ref => chunks.has(ref.chunk))),
          },
          sealParams,
        ),
      );
    }
  }
  const retired = [...(head?.retired ?? [])];
  if (update.supersedes.length) retired.push(update.supersedes);
  const garbage: string[] = [];
  while (retired.length > env.supersededRetentionGenerations) garbage.push(...retired.shift()!);
  const bytes = sealV5IndexObject(
    { incarnationId, chain: serializeChain(state), retired, pendingGc: garbage },
    sealParams,
  );
  return { bytes, garbageKeys: garbage.filter(key => ![state.base, ...state.deltas].some(index => index.key === key)).map(indexPath) };
}

async function publishV5Writer(
  env: V5PushEnv,
  writer: { deviceId: string; incarnationId: string },
  pending: readonly V5UnpublishedOp[],
  attemptedOnly: boolean,
  changes: readonly EngineChange[],
  quarantined: Set<string>,
  isolateOversize: boolean,
): Promise<{ published: number; oversize: number; newlyIsolated: boolean }> {
  const { stateDb, repoId, storage } = env;
  const writerEnv = { ...env, ...writer };
  const key = v5HeadKey(writerEnv);
  const headBytes = pending.length ? await storage.get(key) : null;
  const head = headBytes
    ? await restoreRemoteV5Head(unsealV5IndexObject<RemoteHead>(headBytes, repoId, env.secrets), storage, repoId, env.secrets)
    : undefined;
  const refs = new Map(head?.refs.map(ref => [v5OpKey(ref), ref]));
  const known = pending.filter(row => refs.has(v5OpKey(row)));
  for (const packKey of new Set(known.map(row => refs.get(v5OpKey(row))!.packKey))) {
    if (!await storage.stat(packKey)) throw new Error(`Missing committed V5 pack: ${packKey}`);
  }
  confirmV5HeadOps(env, known, changes, head?.pendingGc?.map(retired => resolveV5IndexPath(repoId, writer.incarnationId, retired)));
  const isolated = isolateV5OversizeOutboxOps(stateDb, repoId, writer.deviceId, writer.incarnationId,
    env.maxPackPlaintextBytes, payload => parseSyncChange(decodeV5Json<V5RuntimeOperation>(payload).change), attemptedOnly);
  if (isolated.some(op => op.newlyIsolated)) refreshV5HeadCommitRecords(env, true);
  let oversize = 0;
  const oversizedChanges: EngineChange[] = [];
  for (const { change, changedAt, newlyIsolated } of isolated) {
    const name = change.database_name ?? 'vfs';
    const id = change.change_log_id;
    const target = env.databases.get(name);
    const journal = id != null && target ? getV5JournalEntry(target, id) : undefined;
    const candidate = { ...change, changed_at: changedAt ?? journal?.changed_at ?? change.changed_at };
    const pendingJournal = target && journal && Number(journal.sync_version) === 0
      && journalMatchesChange(target, journal, candidate);
    if (newlyIsolated || pendingJournal) {
      oversize++;
      if (isolateOversize && id != null && pendingJournal) {
        quarantined.add(logKey(name, id));
        oversizedChanges.push(candidate);
      }
    }
  }
  const result = { published: known.length, oversize, newlyIsolated: isolated.some(op => op.newlyIsolated) };
  const blocked = uploadHoldCheck(env);
  const fresh: Array<{ row: V5UnpublishedOp; op: V5RuntimeOperation; plain: Uint8Array; change: EngineChange }> = [];
  const parsedCandidates: Array<{ row: V5UnpublishedOp; op: V5RuntimeOperation; change: EngineChange }> = [];
  for (const row of pending) {
    if (refs.has(v5OpKey(row)) || utf8ByteLength(row.payload) > env.maxPackPlaintextBytes) continue;
    const op = decodeV5Json<V5RuntimeOperation>(row.payload);
    op.seq = BigInt(op.seq);
    const change = parseSyncChange(op.change);
    parsedCandidates.push({ row, op, change });
  }
  if (parsedCandidates.some(({ row, op, change }) =>
    !row.head_attempted && op.sourceChangedAt === undefined && Boolean(syncCompositeKeyColumns(change.table_name)))) {
    const committedIndices = new Set(
      head
        ? [head.chain.base.key, ...head.chain.deltas.map(delta => delta.key), ...(head.retired ?? []).flat()]
            .map(indexKey => resolveV5IndexPath(repoId, writer.incarnationId, indexKey))
        : [],
    );
    const indexedKeys = new Set<string>();
    const checkedPacks = new Map<string, boolean>();
    for (const info of await storage.list(`sync-v5/${repoId}/indices/${writer.incarnationId}/`)) {
      if (committedIndices.has(info.key)) continue;
      let indexBytes: Uint8Array | null;
      try { indexBytes = await storage.get(info.key); } catch { continue; }
      if (!indexBytes) continue;
      try {
        const unsealed = unsealV5IndexObject<{ refs?: ChunkReference[] }>(indexBytes, repoId, env.secrets);
        for (const ref of unsealed.refs ?? []) {
          let packPresent = checkedPacks.get(ref.packKey);
          if (packPresent === undefined) {
            packPresent = await storage.exists(ref.packKey);
            checkedPacks.set(ref.packKey, packPresent);
          }
          if (packPresent) indexedKeys.add(v5OpKey({ deviceId: ref.deviceId, incarnationId: ref.incarnationId, seq: String(ref.seq) }));
        }
      } catch {
        continue;
      }
    }
    if (indexedKeys.size) {
      stateDb.transaction(tx => {
        for (const { row } of parsedCandidates) {
          if (!row.head_attempted && indexedKeys.has(v5OpKey(row))) {
            markV5OpHeadAttempted(tx, repoId, row);
            row.head_attempted = 1;
          }
        }
      });
      refreshV5HeadCommitRecords(env, true);
    }
  }
  let backfilled = false;
  for (const { row, op, change } of parsedCandidates) {
    if (!row.head_attempted && blocked(change)) continue;
    const updated = row.head_attempted ? undefined : backfillV5SourceTime(writerEnv, op, change);
    backfilled ||= updated !== undefined;
    fresh.push({ row, op, plain: utf8Encode(updated ?? row.payload), change });
  }
  if (backfilled) capturePendingLocalV5(env);
  if (fresh.length) {
    const { bytes, garbageKeys } = await prepareV5Head(writerEnv, head, fresh);
    const changesByDb = new Map<DatabaseHandle, EngineChange[]>();
    for (const { change } of fresh) {
      const name = change.database_name ?? 'vfs';
      const target = env.databases.get(name);
      if (!target) throw new Error(`No database route: ${name}`);
      const batch = changesByDb.get(target) ?? [];
      batch.push(change);
      changesByDb.set(target, batch);
    }
    const release = guardV5HeadCommit(changesByDb);
    try {
      // A retry can open a conflict while the immutable objects are being uploaded.
      const newlyBlocked = uploadHoldCheck(env);
      if (!fresh.some(({ row, change }) => !row.head_attempted && newlyBlocked(change))) {
        const rows = fresh.map(({ row }) => row);
        stateDb.transaction(tx => {
          for (const row of rows) markV5OpHeadAttempted(tx, repoId, row);
        });
        refreshV5HeadCommitRecords(env, true);
        await putV5HeadCommit(env, key, bytes);
        confirmV5HeadOps(env, rows, changes, garbageKeys);
        result.published += rows.length;
      }
    } finally {
      release();
    }
  }
  if (oversizedChanges.length) settleV5ChangeLogs(env, [...changes, ...oversizedChanges], [], quarantined);
  return result;
}

export async function publishChangesToV5CloudImpl(
  env: V5PushEnv,
  changes: readonly EngineChange[],
  options?: { isolateOversize?: boolean },
): Promise<{ published: number; quarantinedOversize?: number }> {
  const { stateDb, repoId, deviceId, incarnationId } = env;
  if (changes.some(change => localTable(change.database_name ?? 'vfs', change.table_name))) {
    throw new Error('[E_SYNC_V5_LOCAL_INPUT] 提交中包含仅限本机的记录，未发布本批变更。');
  }
  refreshV5HeadCommitRecords(env, true);
  const isolateOversize = options?.isolateOversize ?? false;
  const quarantined = new Set<string>();
  let published = 0;
  let quarantinedOversize = 0;
  let newlyIsolated = false;
  const publish = async (pending: V5UnpublishedOp[], attemptedOnly: boolean) => {
    const writers = new Map<string, V5UnpublishedOp[]>();
    for (const row of pending) {
      const key = writerKeyOf(row);
      const batch = writers.get(key) ?? [];
      batch.push(row);
      writers.set(key, batch);
    }
    if (!attemptedOnly && !writers.has(writerKeyOf(env))) writers.set(writerKeyOf(env), []);
    for (const batch of writers.values()) {
      const outcome = await publishV5Writer(env, batch[0] ?? { deviceId, incarnationId }, batch, attemptedOnly,
        changes, quarantined, isolateOversize);
      published += outcome.published;
      quarantinedOversize += outcome.oversize;
      newlyIsolated ||= outcome.newlyIsolated;
    }
  };
  await publish(listV5UnpublishedOps(stateDb, repoId, undefined, true).filter(row => row.deviceId !== deviceId), true);

  const queued = enqueueLocalChangesV5(env, changes);
  capturePendingLocalV5(env);
  if (isolateOversize) {
    for (const { databaseName, logId } of queued.quarantinedLogIds) quarantined.add(logKey(databaseName, logId));
  }
  await collectV5Garbage(env);
  await publish(listV5UnpublishedOps(stateDb, repoId, deviceId), false);
  settleV5ChangeLogs(env, changes, [], quarantined);
  await collectV5Garbage(env);
  if (isolateOversize) return { published, quarantinedOversize: quarantinedOversize + queued.quarantinedOversize };
  if (!published && (queued.newOversize || newlyIsolated)) throw new RangeError('V5 operation exceeds pack plaintext limit');
  return { published };
}

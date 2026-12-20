import { utf8Decode } from '../../../../platform/crypto/encoding.ts';
import { CommandError, isAppErrorValue } from '../../../../platform/errors/api.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../../platform/util/lossless-json.ts';
import { readPackEntryRange } from '../../../sync-providers/api.ts';
import { isProtectedSyncTable } from '../classification.ts';
import { changeLogMaxId } from '../../repository/apply-refcounts.ts';
import { suppressDownloadedEcho } from '../../repository/apply-record.ts';
import { blockedByOpaqueLegacyDelete } from '../../repository/deletion-metadata.ts';
import { saveConflictRecord } from '../../repository/conflict-resolver.ts';
import { noteResourceBodyFields } from '../../repository/conflict-copy.ts';
import { readStoredUnknownFields, replaceStoredUnknownFields } from '../../repository/unknown-fields.ts';
import { suppressEchoChangeLog } from '../../repository/apply-shared.ts';
import { InvalidCompositeRecordIdError, primaryKeyColumns, tableColumnNames, tableExists, v5CompositeRecordId } from '../../repository/sqlite-values.ts';
import {
  listV5ReviewRecoveryTargets,
  projectV5ReviewPlan,
  recordV5ReviewPlanChange,
  restoreV5ReviewMembers,
} from '../../repository/v5-review-plans.ts';
import {
  deleteV5ColumnVersion,
  deleteV5QuarantineRecord,
  getV5RowMetaRow,
  insertV5QuarantineRecord,
  insertV5RuntimeReceipt,
  listV5CapturedLocalOps,
  listV5ColumnVersionNames,
  listV5QuarantinePayloads,
  listV5UnknownFieldRecordIds,
  listV5UnknownFieldTables,
  listV5UnpublishedOps,
  type V5UnpublishedOp,
  updateV5RowMetaVersions,
  updateV5RuntimeHlc,
  upsertV5ColumnVersion,
} from '../../repository/v5-runtime-bridge.ts';
import {
  appendUnknownOp,
  applyRowWithColumnLifecycle,
  hasV5AppliedOp,
  IncompleteV5DeleteConflict,
  listV5MaterializedOpIds,
  recordReceivedOp,
  transitionOpMaterializationState,
} from '../../repository/v5-vaults.ts';
import { parseSyncChange, type EngineChange } from '../change-payload.ts';
import { Hlc } from '../hlc.ts';
import { compareLwwTimestamps } from '../lww.ts';
import { readUnknownFieldsForRoundTrip, type UnknownFieldVersion } from '../unknown-fields.ts';
import {
  DeduplicatedIntervalTree,
  MissingCommittedIndex,
  MissingV5Pack,
  V5_CDC_PARAMS,
  decodeV5Json,
  encodeV5Json,
  requireMasterKey,
  restoreRemoteV5Head,
  reviewScheduleVersions,
  unsealV5IndexObject,
  validateColumnHlc,
  valueHashV5,
  writerKeyOf,
  type RemoteHead,
  type RestoredHead,
  type V5RuntimeOperation,
  type Versions,
} from './blob-sync.ts';
import {
  captureUnboundLocalChangeLogsV5,
  legacyBackfillCandidateHashesV5,
  opCanonicalHashV5,
  confirmV5HeadOps,
  refreshV5HeadCommitRecords,
  v5OpKey,
  type V5PushEnv,
} from './push-pipeline.ts';

export interface V5PullEnv extends V5PushEnv {
  intervals: DeduplicatedIntervalTree;
}

export function applyIncomingRowV5(db: SqlExecutor, change: EngineChange, versions: Versions): boolean {
  if (!isJsonObject(change.data)) throw new Error('V5 row payload must be an object');
  return applyRowWithColumnLifecycle(db, change.table_name, change.record_id, change, change.data, versions);
}

export function applyIncomingTombstoneV5(db: SqlExecutor, change: EngineChange): boolean {
  return applyRowWithColumnLifecycle(db, change.table_name, change.record_id, change, {}, {}, {
    hlc: change.changed_at,
    dev: change.source_device_id ?? '',
    seq: change.source_seq ?? 0n,
  });
}

export function rehydrateUnknownFieldsV5(db: DatabaseHandle, table: string, databaseName = 'vfs'): void {
  if (!tableExists(db, table)) return;
  const known = new Set(tableColumnNames(db, table));
  const pk = primaryKeyColumns(db, table);
  for (const row of listV5UnknownFieldRecordIds(db, table)) {
    try {
      v5CompositeRecordId(table, row.record_id, pk, null);
    } catch (error) {
      if (error instanceof InvalidCompositeRecordIdError) continue;
      throw error;
    }
    db.transaction(tx => {
      const opaque = readUnknownFieldsForRoundTrip(tx, table, row.record_id, true);
      const meta = getV5RowMetaRow(tx, table, row.record_id);
      const stored = meta ? parseJsonLossless(meta.col_versions_json) as unknown as Versions : {};
      const data: Record<string, DbJson> = {};
      const versions: Versions = {};
      const compare = (a: UnknownFieldVersion, b: UnknownFieldVersion) =>
        compareLwwTimestamps(a.hlc, a.dev, '', b.hlc, b.dev, '');
      for (const [col, version] of Object.entries(opaque.fieldDeltas)) {
        if (!known.has(col) || (stored[col] && compare(stored[col]!, version) > 0)) continue;
        if (meta?.floor_deleted_hlc && compare(version, { hlc: meta.floor_deleted_hlc, dev: meta.floor_deleted_dev ?? '' }) <= 0) {
          continue;
        }
        data[col] = opaque.values[col]!;
        versions[col] = version;
        delete stored[col];
      }
      if (!Object.keys(data).length) return;
      updateV5RowMetaVersions(tx, stringifyJsonLossless(stored as unknown as DbJson), table, row.record_id);
      const remaining = readStoredUnknownFields(tx, table, row.record_id);
      for (const col of Object.keys(data)) delete remaining[col];
      replaceStoredUnknownFields(tx, table, row.record_id, remaining);
      const preLogMax = changeLogMaxId(tx);
      applyRowWithColumnLifecycle(tx, table, row.record_id, 'Update', data, versions);
      if (preLogMax !== null) suppressEchoChangeLog(tx, Math.floor(Date.now() / 1000), preLogMax);
      for (const [col, value] of Object.entries(data)) {
        const version = versions[col]!;
        upsertV5ColumnVersion(tx, databaseName, table, row.record_id, col, version.hlc, valueHashV5(value), version.dev);
      }
    });
  }
}

export function materializeRemoteOpV5(
  env: V5PullEnv, op: V5RuntimeOperation,
  conflictBody?: (writer: V5RuntimeOperation, noteId: string, resourceId: string) => string | undefined,
): 'applied' | 'pending_fk' | 'quarantined' | 'conflict' {
  let change = parseSyncChange(op.change);
  const parsedHlc = Hlc.parse(change.changed_at);
  if (!parsedHlc) throw new Error('Invalid remote V5 HLC');
  parsedHlc.toU64();
  validateColumnHlc(op.versions);
  const databaseName = change.database_name ?? 'vfs';
  const db = env.databases.get(databaseName);
  if (!db) throw new Error(`No database route: ${change.database_name}`);
  const identity = { source_device_id: op.deviceId, incarnation_id: op.incarnationId, source_seq: op.seq };
  const opHash = opCanonicalHashV5(op, change);
  const incoming = reviewScheduleVersions(change.table_name, change.data, op.versions, {
    hlc: change.changed_at,
    dev: op.deviceId,
  });
  let outcome: 'applied' | 'quarantined' | 'conflict';
  try {
    outcome = db.transaction(tx => {
      const received = recordReceivedOp(
        tx,
        { ...identity, op_hash: opHash },
        'pending_schema',
        () => legacyBackfillCandidateHashesV5(op, change),
      );
      if (!received.shouldMaterialize) return received.materializationState === 'quarantined' ? 'quarantined' : 'applied';
      const protectedTable = isProtectedSyncTable(databaseName, change.table_name);
      if (protectedTable || !tableExists(tx, change.table_name)) {
        if (protectedTable) transitionOpMaterializationState(tx, identity, 'quarantined');
        appendUnknownOp(tx, identity, change);
        insertV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString(), encodeV5Json(op));
        return protectedTable ? 'quarantined' : 'applied';
      }
      try {
        const recordId = v5CompositeRecordId(change.table_name, change.record_id, primaryKeyColumns(tx, change.table_name), change.data);
        if (recordId !== change.record_id) change = { ...change, record_id: recordId };
      } catch (error) {
        if (!(error instanceof InvalidCompositeRecordIdError)) throw error;
        transitionOpMaterializationState(tx, identity, 'quarantined');
        appendUnknownOp(tx, identity, change);
        insertV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString(), encodeV5Json(op));
        return 'quarantined';
      }
      if (change.operation !== 'Delete'
        && blockedByOpaqueLegacyDelete(tx, change.table_name, change.record_id, change.changed_at, op.sourceChangedAt)) {
        transitionOpMaterializationState(tx, identity, 'quarantined');
        appendUnknownOp(tx, identity, change);
        insertV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString(), encodeV5Json(op));
        return 'quarantined';
      }
      const preLogMax = changeLogMaxId(tx);
      if (change.table_name !== 'review_plans') {
        try {
          if (change.operation === 'Delete') applyIncomingTombstoneV5(tx, change);
          else applyIncomingRowV5(tx, change, incoming);
        } catch (error) {
          if (!(error instanceof IncompleteV5DeleteConflict)) throw error;
          // The row savepoint has rolled back, including its versions and
          // unknown fields. Preserve the two real choices and original op.
          const key = { table_name: change.table_name, record_id: change.record_id,
            winning_device_id: env.deviceId, losing_device_id: op.deviceId };
          let cloud = change.operation === 'Delete' ? null : change.data;
          if (databaseName === 'vfs' && change.table_name === 'notes' && isJsonObject(cloud)
              && !Object.hasOwn(cloud, 'content_md') && typeof cloud.resource_id === 'string') {
            const body = conflictBody?.(op, change.record_id, cloud.resource_id);
            if (body !== undefined) cloud = { ...cloud, ...noteResourceBodyFields(tx, body) };
          }
          saveConflictRecord(tx, { ...key, side: 'Local', data: error.local });
          saveConflictRecord(tx, { ...key, side: 'Cloud', data: cloud });
          transitionOpMaterializationState(tx, identity, 'quarantined');
          insertV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString(), encodeV5Json(op));
          return 'conflict';
        }
      }
      transitionOpMaterializationState(tx, identity, 'materialized');
      deleteV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString());
      if (change.table_name === 'review_plans') {
        for (const questionId of recordV5ReviewPlanChange(tx, change, incoming)) {
          projectV5ReviewPlan(tx, databaseName, questionId);
        }
      }
      if (preLogMax !== null) {
        // V5 uses the published HLC, even if a row contains a legacy
        // updated_at. Keep it for any cascading legacy trigger records.
        suppressDownloadedEcho(tx, preLogMax, { ...change, data: null }, env.deviceId, Math.floor(env.now() / 1000));
      }
      if (change.table_name === 'review_plans') return 'applied';

      const meta = getV5RowMetaRow(tx, change.table_name, change.record_id);
      const accepted = meta ? decodeV5Json<Versions>(meta.col_versions_json) : {};
      if (change.operation === 'Delete') {
        for (const row of listV5ColumnVersionNames(tx, change.database_name ?? 'vfs', change.table_name, change.record_id)) {
          if (!accepted[row.col_name]) {
            deleteV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, change.record_id, row.col_name);
          }
        }
      }
      const known = new Set(tableColumnNames(tx, change.table_name));
      if (isJsonObject(change.data)) {
        for (const [col, value] of Object.entries(change.data)) {
          if (!known.has(col) || !accepted[col] || !incoming[col]) continue;
          const a = accepted[col]!;
          const b = incoming[col]!;
          if (compareLwwTimestamps(a.hlc, a.dev, '', b.hlc, b.dev, '') !== 0) continue;
          upsertV5ColumnVersion(
            tx,
            change.database_name ?? 'vfs',
            change.table_name,
            change.record_id,
            col,
            a.hlc,
            valueHashV5(value),
            a.dev,
          );
        }
      }
      return 'applied';
    });
  } catch (error) {
    if (!(error instanceof Error) || !/FOREIGN KEY constraint failed/i.test(error.message)) throw error;
    db.transaction(tx => {
      recordReceivedOp(tx, { ...identity, op_hash: opHash }, 'pending_fk');
      insertV5QuarantineRecord(tx, op.deviceId, op.incarnationId, op.seq.toString(), encodeV5Json(op));
    });
    return 'pending_fk';
  }
  const wall = BigInt(env.now());
  let nextHlc: string;
  try {
    const received = env.clock.receive(parsedHlc, wall);
    nextHlc = (received.decision === 'absorb' ? received.localHlc : env.clock.tick(wall)).toString();
  } catch (_err) {
    nextHlc = env.clock.tick(wall).toString();
  }
  env.stateDb.transaction(tx => {
    updateV5RuntimeHlc(tx, nextHlc, env.repoId, env.deviceId);
    insertV5RuntimeReceipt(tx, env.repoId, op.deviceId, op.incarnationId, op.seq.toString());
  });
  env.observe(op);
  return outcome;
}

export async function pullAndApplyFromV5CloudImpl(
  env: V5PullEnv,
): Promise<{ applied: number; downloadedEntries: number; conflicts?: number; pendingForeignKeys?: number }> {
  refreshV5HeadCommitRecords(env, true);
  const localOps = new Map(listV5UnpublishedOps(env.stateDb, env.repoId).map(row => [v5OpKey(row), row]));
  const confirmed = new Map<string, V5UnpublishedOp>();
  const reviewDb = env.databases.get('vfs');
  const recoveryTargets = reviewDb ? listV5ReviewRecoveryTargets(reviewDb) : [];
  const reviewed = new Map<string, { change: EngineChange; versions: Versions }>();
  captureUnboundLocalChangeLogsV5(env);
  const identity = v5OpKey;
  const missingHistory = new Set(
    reviewDb && recoveryTargets.length ? listV5MaterializedOpIds(reviewDb).map(identity) : [],
  );
  const pending = new Map<string, V5RuntimeOperation>();
  const rememberReview = (op: V5RuntimeOperation, change: EngineChange): void => {
    const key = identity(op);
    missingHistory.delete(key);
    if (change.table_name !== 'review_plans' || (change.database_name ?? 'vfs') !== 'vfs') return;
    validateColumnHlc(op.versions);
    reviewed.set(key, {
      change,
      versions: reviewScheduleVersions(change.table_name, change.data, op.versions, {
        hlc: change.changed_at,
        dev: op.deviceId,
      }),
    });
  };
  for (const [databaseName, db] of env.databases) {
    for (const row of listV5QuarantinePayloads(db)) {
      const op = decodeV5Json<V5RuntimeOperation>(row.payload);
      op.seq = BigInt(op.seq);
      if (env.intervals.has(writerKeyOf(op), op.seq)) materializeRemoteOpV5(env, op);
      else pending.set(identity(op), op);
    }
    for (const row of listV5UnknownFieldTables(db)) rehydrateUnknownFieldsV5(db, row.table_name, databaseName);
  }
  let applied = 0;
  let conflicts = 0;
  let downloadedEntries = 0;
  const unavailablePacks = new Set<string>();
  for (const info of await env.storage.list(`sync-v5/${env.repoId}/heads/`)) {
    let head: RestoredHead | undefined;
    for (let attempt = 0; attempt <= 3; attempt++) {
      const bytes = await env.storage.get(info.key);
      if (!bytes) throw new Error(`Missing V5 head: ${info.key}`);
      try {
        head = await restoreRemoteV5Head(
          unsealV5IndexObject<RemoteHead>(bytes, env.repoId, env.secrets),
          env.storage,
          env.repoId,
          env.secrets,
        );
        break;
      } catch (error) {
        if (!(error instanceof MissingCommittedIndex) || attempt === 3) throw error;
      }
    }
    const headers = new Map<string, { bytes: Uint8Array; size: number | bigint }>();
    for (const ref of head!.refs) {
      const observed = env.intervals.has(writerKeyOf(ref), ref.seq);
      const key = identity(ref);
      const neededForRecovery = missingHistory.has(key);
      const local = localOps.get(key);
      if (confirmed.has(key) || (observed && !neededForRecovery && !local)) continue;
      if (!local && (pending.has(key) || reviewed.has(key))) continue;
      if (unavailablePacks.has(ref.packKey)) {
        if (neededForRecovery) continue;
        throw new MissingV5Pack(ref.packKey);
      }
      let plain: Uint8Array;
      try {
        let header = headers.get(ref.packKey);
        if (!header) {
          const stat = await env.storage.stat(ref.packKey);
          if (!stat) throw new MissingV5Pack(ref.packKey);
          header = { bytes: await env.storage.getRange(ref.packKey, 0, 64), size: stat.size };
          headers.set(ref.packKey, header);
        }
        plain = await readPackEntryRange(
          env.storage,
          ref.packKey,
          header.bytes,
          header.size,
          ref.location,
          requireMasterKey(env.secrets, ref.context.contentEpoch),
          env.secrets.kCid,
          ref.context,
          { actual: V5_CDC_PARAMS, pinned: V5_CDC_PARAMS },
        );
      } catch (error) {
        const missing = error instanceof MissingV5Pack
          || (error instanceof CommandError && isAppErrorValue(error.value) && error.value.error_type === 'NotFound');
        if (!neededForRecovery || !missing) throw error;
        unavailablePacks.add(ref.packKey);
        continue;
      }
      const op = decodeV5Json<V5RuntimeOperation>(utf8Decode(plain));
      op.seq = BigInt(op.seq);
      const change = parseSyncChange(op.change);
      if (
        writerKeyOf(op) !== writerKeyOf(ref)
        || op.seq !== ref.seq
        || change.source_device_id !== op.deviceId
        || BigInt(change.source_seq ?? -1) !== op.seq
      ) {
        throw new Error('Operation/index identity mismatch');
      }
      const hlc = Hlc.parse(change.changed_at);
      if (!hlc) throw new Error('Invalid remote V5 HLC');
      hlc.toU64();
      if (local) {
        validateColumnHlc(op.versions);
        confirmed.set(key, local);
        const targetDb = env.databases.get(change.database_name ?? 'vfs');
        if (targetDb && tableExists(targetDb, '__sync_applied_ops') && !hasV5AppliedOp(targetDb, op)) {
          downloadedEntries++;
          pending.set(key, op);
        }
      } else {
        downloadedEntries++;
        if (!observed) pending.set(key, op);
      }
      if (neededForRecovery) rememberReview(op, change);
    }
  }
  confirmV5HeadOps(env, [...confirmed.values()]);
  const ordered = [...pending.values()].sort((a, b) => {
    const ah = Hlc.parse(parseSyncChange(a.change).changed_at);
    const bh = Hlc.parse(parseSyncChange(b.change).changed_at);
    if (!ah || !bh) throw new Error('Invalid remote V5 HLC');
    if (ah.toU64() !== bh.toU64()) return ah.toU64() < bh.toU64() ? -1 : 1;
    return a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1
      : a.incarnationId < b.incarnationId ? -1 : a.incarnationId > b.incarnationId ? 1
      : a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
  });
  if (recoveryTargets.length || ordered.some(op => parseSyncChange(op.change).table_name === 'review_plans')) {
    captureUnboundLocalChangeLogsV5(env, 'review_plans');
  }
  if (reviewDb && recoveryTargets.length) {
    for (const { payload } of listV5CapturedLocalOps(env.stateDb, env.repoId, env.deviceId)) {
      const op = decodeV5Json<V5RuntimeOperation>(payload);
      rememberReview(op, parseSyncChange(op.change));
    }
    if (!missingHistory.size) {
      reviewDb.transaction(tx => {
        const preLogMax = changeLogMaxId(tx);
        for (const questionId of restoreV5ReviewMembers(tx, recoveryTargets, [...reviewed.values()])) {
          projectV5ReviewPlan(tx, 'vfs', questionId);
        }
        if (preLogMax !== null) suppressEchoChangeLog(tx, Math.floor(env.now() / 1000), preLogMax);
      });
    }
  }
  // A title-only edit can carry a companion resource whose column versions
  // predate a hard deletion. Preserve its text only in the conflict, never in
  // the live table. Do not guess between versions or borrow a different owner.
  let bodies: Map<string, string | null> | undefined;
  const conflictBody = (writer: V5RuntimeOperation, noteId: string, resourceId: string) => {
    if (!bodies) {
      bodies = new Map();
      for (const op of ordered) {
        const change = parseSyncChange(op.change);
        if ((change.database_name ?? 'vfs') !== 'vfs' || change.table_name !== 'resources') continue;
        const data = change.data;
        if (!isJsonObject(data) || data.source_table !== 'notes' || typeof data.source_id !== 'string'
            || data.type !== 'note' || data.id !== change.record_id || data.deleted_at != null || typeof data.data !== 'string') continue;
        const key = JSON.stringify([writerKeyOf(op), data.source_id, change.record_id]);
        bodies.set(key, bodies.has(key) && bodies.get(key) !== data.data ? null : data.data);
      }
    }
    return bodies.get(JSON.stringify([writerKeyOf(writer), noteId, resourceId])) ?? undefined;
  };
  let retry = ordered;
  while (retry.length) {
    const blocked: V5RuntimeOperation[] = [];
    for (const op of retry) {
      const outcome = materializeRemoteOpV5(env, op, conflictBody);
      if (outcome === 'applied') applied++;
      else if (outcome === 'conflict') conflicts++;
      else if (outcome === 'pending_fk') blocked.push(op);
    }
    if (blocked.length === retry.length) break;
    retry = blocked;
  }
  // Retry also includes durable rows from an earlier pull. Counting the
  // blocked operations directly avoids counting replayed rows as downloads.
  return {
    applied, downloadedEntries,
    ...(conflicts ? { conflicts } : {}),
    ...(retry.length ? { pendingForeignKeys: retry.length } : {}),
  };
}

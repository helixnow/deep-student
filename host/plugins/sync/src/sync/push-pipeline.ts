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
import { getRecordData, SYNC_FIELD_DELTAS_KEY } from '../../repository/record-data.ts';
import { primaryKeyColumns, tableColumnNames, tableExists } from '../../repository/sqlite-values.ts';
import {
  hasMaterializedV5ReviewPlan,
  recordV5ReviewPlanChange,
  v5ReviewPlanDeleteData,
} from '../../repository/v5-review-plans.ts';
import {
  deleteV5ColumnVersion,
  deleteV5PendingGcKey,
  getV5ChangeLogBindingSeq,
  getV5RowMetaRow,
  hasV5ChangeLogBinding,
  insertV5ChangeLogBinding,
  insertV5PendingGcKey,
  insertV5RuntimeOp,
  insertV5RuntimeReceipt,
  isolateV5OversizeOutboxOps,
  listV5PendingChangeLogRows,
  listV5PendingGcKeys,
  listV5PendingLocalCaptureOps,
  listV5UnpublishedOps,
  markV5OpLocalCaptured,
  markV5OpPublished,
  readV5ColumnVersion,
  readV5RuntimeSeq,
  recordV5OversizeQuarantine,
  updateV5RuntimeHlc,
  updateV5RuntimeSeqAndHlc,
  upsertV5ColumnVersion,
  upsertV5RowMeta,
} from '../../repository/v5-runtime-bridge.ts';
import { recordReceivedOp } from '../../repository/v5-vaults.ts';
import { parseSyncChange, serializeSyncChange, type EngineChange } from '../change-payload.ts';
import type { HlcClock } from '../hlc.ts';
import { compareLwwTimestamps } from '../lww.ts';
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

function captureLocalRegisters(tx: SqlExecutor, op: V5RuntimeOperation): void {
  const change = parseSyncChange(op.change);
  recordReceivedOp(
    tx,
    {
      source_device_id: op.deviceId,
      incarnation_id: op.incarnationId,
      source_seq: op.seq,
      op_hash: opCanonicalHashV5(op, change),
    },
    'materialized',
  );
  const recordId = change.record_id;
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
  } else if (isJsonObject(change.data)) {
    const known = new Set(tableColumnNames(tx, change.table_name));
    const pk = new Set(primaryKeyColumns(tx, change.table_name));
    for (const [col, value] of Object.entries(change.data)) {
      if (pk.has(col)) continue;
      const v = incoming[col]!;
      if (
        (versions[col] && compareLwwTimestamps(v.hlc, v.dev, '', versions[col]!.hlc, versions[col]!.dev, '') < 0)
        || (floor && compareLwwTimestamps(v.hlc, v.dev, '', floor, floorDev ?? '', '') <= 0)
      ) {
        continue;
      }
      versions[col] = v;
      if (known.has(col)) {
        upsertV5ColumnVersion(tx, change.database_name ?? 'vfs', change.table_name, recordId, col, v.hlc, valueHashV5(value), v.dev);
      }
    }
  }
  upsertV5RowMeta(tx, change.table_name, recordId, floor, floorDev, encodeV5Json(versions));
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
  db.transaction(tx => {
    let seq = readV5RuntimeSeq(tx, repoId, deviceId);
    for (const input of changes) {
      const dbName = input.database_name ?? 'vfs';
      if (input.change_log_id != null) {
        const bound = getV5ChangeLogBindingSeq(
          tx,
          repoId,
          deviceId,
          dbName,
          String(input.change_log_id),
          input.table_name,
          input.record_id,
          input.operation,
        );
        if (bound) {
          validCount++;
          continue;
        }
      }
      const nextSeq = seq + 1n;
      if (nextSeq > (1n << 63n) - 1n) throw new RangeError('Source sequence exhausted');
      const hlc = env.clock.tick(BigInt(env.now())).toString();
      const target = env.databases.get(dbName);
      if (!target) throw new Error(`No database route: ${input.database_name}`);
      const merged = input.operation === 'Delete'
        ? {
            data: input.table_name === 'review_plans' ? v5ReviewPlanDeleteData(target, input.record_id) : null,
            versions: {},
          }
        : mergeKnownRowWithUnknownVault(target, input, { hlc, dev: deviceId, seq: nextSeq });
      const change = { ...input, data: merged.data, changed_at: hlc, source_device_id: deviceId, source_seq: nextSeq };
      const op: V5RuntimeOperation = {
        deviceId,
        incarnationId,
        seq: nextSeq,
        change: serializeSyncChange(change),
        versions: merged.versions,
      };
      const payload = encodeV5Json(op);
      const byteLen = utf8ByteLength(payload);
      if (byteLen > (env.maxPackPlaintextBytes ?? MAX_V5_PACK_PLAINTEXT_BYTES)) {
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
          input.operation,
          incarnationId,
          seq.toString(),
        );
      }
      updateV5RuntimeSeqAndHlc(tx, seq.toString(), hlc, repoId, deviceId);
    }
  });
  return { validCount, newOversize, quarantinedOversize, quarantinedLogIds };
}

export function capturePendingLocalV5(env: V5PushEnv): void {
  const { stateDb: db, repoId, deviceId } = env;
  for (const row of listV5PendingLocalCaptureOps(db, repoId, deviceId)) {
    const op = decodeV5Json<V5RuntimeOperation>(row.payload);
    op.seq = BigInt(op.seq);
    const change = parseSyncChange(op.change);
    const target = env.databases.get(change.database_name ?? 'vfs');
    if (!target) throw new Error(`No database route: ${change.database_name}`);
    target.transaction(tx => captureLocalRegisters(tx, op));
    markV5OpLocalCaptured(db, repoId, deviceId, op.incarnationId, op.seq.toString());
  }
}

export function captureUnboundLocalChangeLogsV5(env: V5PushEnv, table?: string): void {
  const changes: EngineChange[] = [];
  for (const [databaseName, db] of env.databases) {
    if (!tableExists(db, '__change_log') || !tableExists(db, '__sync_row_meta')) continue;
    for (const row of listV5PendingChangeLogRows(db, table)) {
      const operation = row.operation.toUpperCase() === 'DELETE'
        ? 'Delete'
        : row.operation.toUpperCase() === 'INSERT'
          ? 'Insert'
          : 'Update';
      if (
        hasV5ChangeLogBinding(
          env.stateDb,
          env.repoId,
          env.deviceId,
          databaseName,
          String(row.id),
          row.table_name,
          row.record_id,
          operation,
        )
      ) {
        continue;
      }
      if (!tableExists(db, row.table_name)) continue;
      const data = operation === 'Delete' ? null : getRecordData(db, row.table_name, row.record_id, 'id');
      if (operation !== 'Delete' && data === null) continue;
      changes.push({ ...row, operation, data, database_name: databaseName, change_log_id: row.id });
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

export async function publishChangesToV5CloudImpl(
  env: V5PushEnv,
  changes: readonly EngineChange[],
  options?: { isolateOversize?: boolean },
): Promise<{
  published: number;
  quarantinedOversize?: number;
  quarantinedLogIds?: Array<{ databaseName: string; logId: number | bigint }>;
}> {
  const { stateDb: db, repoId, deviceId, incarnationId } = env;
  const headKey = `sync-v5/${repoId}/heads/${deviceId}_${incarnationId}.json`;
  const queued = enqueueLocalChangesV5(env, changes);
  capturePendingLocalV5(env);
  if (!options?.isolateOversize && queued.newOversize && !queued.validCount) {
    throw new RangeError('V5 operation exceeds pack plaintext limit');
  }
  const result = (published: number) =>
    options?.isolateOversize
      ? { published, quarantinedOversize: queued.quarantinedOversize, quarantinedLogIds: queued.quarantinedLogIds }
      : { published };

  await collectV5Garbage(env);
  isolateV5OversizeOutboxOps(db, repoId, deviceId, env.maxPackPlaintextBytes);
  const pending = listV5UnpublishedOps(db, repoId, deviceId);
  if (!pending.length) return result(0);
  const ops = pending.map(row => {
    const op = decodeV5Json<V5RuntimeOperation>(row.payload);
    op.seq = BigInt(op.seq);
    return op;
  });
  const previous = await env.storage.get(headKey);
  const head = previous
    ? await restoreRemoteV5Head(unsealV5IndexObject<RemoteHead>(previous, repoId, env.secrets), env.storage, repoId, env.secrets)
    : undefined;
  for (const key of head?.pendingGc ?? []) {
    insertV5PendingGcKey(db, repoId, resolveV5IndexPath(repoId, incarnationId, key));
  }
  const chain = new IndexChainManager(deviceId, head?.chain);
  const refs = head?.refs ?? [];
  const known = new Set(refs.map(ref => `${writerKeyOf(ref)}:${ref.seq}`));
  const fresh = ops.filter(op => !known.has(`${writerKeyOf(op)}:${op.seq}`));
  if (fresh.length) {
    const plains = fresh.map(op => utf8Encode(encodeV5Json(op)));
    const limit = env.maxPackPlaintextBytes;
    if (plains.some(plain => plain.length > limit)) {
      throw new RangeError('V5 operation exceeds pack plaintext limit');
    }
    const packKeys: string[] = [];
    const entries: Parameters<IndexChainManager['appendDelta']>[0]['entries'] = [];
    for (let start = 0; start < plains.length;) {
      let end = start;
      let size = 0;
      while (end < plains.length && size + plains[end]!.length <= limit) size += plains[end++]!.length;
      const batch = plains.slice(start, end);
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
        const op = fresh[start + i]!;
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
    await env.storage.put(
      headKey,
      sealV5IndexObject(
        { incarnationId, chain: serializeChain(state), retired, pendingGc: garbage },
        sealParams,
      ),
    );
    db.transaction(tx => {
      for (const key of garbage) {
        if (![state.base, ...state.deltas].some(index => index.key === key)) {
          insertV5PendingGcKey(tx, repoId, indexPath(key));
        }
      }
    });
  }
  await collectV5Garbage(env);
  db.transaction(tx => {
    updateV5RuntimeHlc(tx, env.clock.tick(BigInt(env.now())).toString(), repoId, deviceId);
    for (const op of ops) {
      insertV5RuntimeReceipt(tx, repoId, op.deviceId, op.incarnationId, op.seq.toString());
      markV5OpPublished(tx, repoId, deviceId, op.incarnationId, op.seq.toString());
    }
  });
  for (const op of ops) env.observe(op);
  return result(ops.length);
}

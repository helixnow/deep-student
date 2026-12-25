/** mod.rs:2456-2705: compress/encrypt once, verify remote bytes before publication. */
import { join } from '../../../platform/util/path.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { CloudStorage, UploadProgressCallback } from '../../sync-providers/api.ts';
import { isCloudRateLimited } from '../../sync-providers/api.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';
import { nowEpochNanos } from '../../../platform/time/index.ts';
import { ioMessage } from '../../../platform/paths/io-error.ts';
import type { EngineChange } from './change-payload.ts';
import { serializeSyncChange } from './change-payload.ts';
import { advanceMonotonicPhysicalMs, formatMonotonicTimestampLike } from './hlc.ts';
import { lwwTimestampMillis, timestampValueToLwwString } from './lww.ts';
import { persistHlcFloorAcrossDatabases, readMaxPersistedHlcFloorMs } from '../repository/apply-record.ts';
import { mayBeSqliteDeleteCeiling } from '../repository/record-data.ts';
import { projectFilePlacementsForUpload } from '../repository/apply-id-aliases.ts';
import { prepareUpsertPublication } from '../repository/sync-pass.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { checkManifestPublication, ensureRemoteInstanceId } from './manifest-upload.ts';
import { fs } from './local-runtime.ts';
import { maxCloudSeqForDevice, buildChangeKeyV3, buildChangeKeyV4, parseChangeKey } from './change-keys.ts';
import { retryRemote } from './remote-retry.ts';
import { SyncError } from './errors.ts';
import { encodeUtf8 } from '../../../platform/util/portable.ts';
import { timingSafeEqual } from '../../../platform/crypto/encoding.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import {
  cannotResume, payloadDigest, planUploadBatches, rememberNextInserts,
  retryOriginalShard, sourceDigest, takePendingInserts, type UploadIntent, type UploadRecovery,
} from './upload-recovery.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
function network(detail: string): never { throw new SyncError(`Network error: ${detail}`); }

async function verifyStreamed(storage: CloudStorage, key: string, bytes: Uint8Array, options: ValidateRemoteFormatOptions): Promise<boolean> {
  let info;
  try { info = await storage.stat(key); }
  catch (error) {
    if (isCloudRateLimited(message(error))) network(message(error));
    options.logger?.warn(`[sync] 上传 size 回验 stat 失败: key=${key}, err=${message(error)}`);
    return false;
  }
  if (info === null) {
    options.logger?.warn(`[sync] 上传后对象不存在（回验失败）: key=${key}`);
    return false;
  }
  if (BigInt(info.size) !== BigInt(bytes.length)) {
    options.logger?.warn(`[sync] 上传 size 回验不符: key=${key}, 期望=${bytes.length}, 实际=${info.size}`);
    return false;
  }
  let readback;
  try { readback = await storage.get(key); }
  catch (error) {
    if (isCloudRateLimited(message(error))) network(message(error));
    options.logger?.warn(`[sync] 上传后回读失败: key=${key}, err=${message(error)}`);
    return false;
  }
  if (readback === null) { options.logger?.warn(`[sync] 上传后回读对象不存在: key=${key}`); return false; }
  if (!timingSafeEqual(readback, bytes)) { options.logger?.warn(`[sync] 上传后回读不一致: key=${key}`); return false; }
  return true;
}

async function putVerified(storage: CloudStorage, key: string, bytes: Uint8Array, options: ValidateRemoteFormatOptions): Promise<void> {
  await retryRemote('上传变更数据', 2, async () => {
    try { await storage.put(key, bytes); }
    catch (error) { network(`上传变更数据失败: ${message(error)}`); }
    let info;
    try { info = await storage.stat(key); }
    catch (error) { network(`上传后回验失败: ${message(error)}`); }
    if (info === null) network(`上传后对象不存在: key=${key}`);
    if (BigInt(info.size) !== BigInt(bytes.length)) network(`上传后 size 校验失败: key=${key}, 期望=${bytes.length}, 实际=${info.size}`);
    let readback;
    try { readback = await storage.get(key); }
    catch (error) { network(`上传后回读失败: ${message(error)}`); }
    if (readback === null) network(`上传后对象不存在: key=${key}`);
    if (!timingSafeEqual(readback, bytes)) network('记录级变更 上传后回读不一致，已停止并不得推进水位');
  }, options.logger);
}

export interface UploadChangesOptions extends ValidateRemoteFormatOptions {
  localStorage?: StorageService;
  now?: () => number;
  hlcFloorMs?: number;
  /** Shared by the chunks of one upload, never across different sync runs. */
  reviewUpdatedAt?: Map<string, DbJson>;
  recovery?: UploadRecovery;
}

/**
 * Lift outgoing row-level change timestamps strictly above the persisted HLC
 * physical-ms floor (`max(wallClockMs, floorMs + 1)`) so slow-clock devices beat
 * previously pulled baselines in LWW without hitting `skipStale` or echoing `__change_log`.
 */
export function applyMonotonicHlcFloorToChanges(
  changes: readonly EngineChange[],
  initialFloorMs: number,
  wallClockMs: number = Date.now(),
  reviewUpdatedAt = new Map<string, DbJson>(),
  insertFloors: readonly number[] = [],
): { changes: EngineChange[]; nextFloorMs: number; advanced: boolean } {
  const baseFloorMs = Number.isFinite(initialFloorMs) && initialFloorMs > 0 ? Math.trunc(initialFloorMs) : 0;
  // Even a writer that has never pulled anything must remember its first
  // publication. Otherwise two SQLite edits in one second can tie forever.
  let liftedFloorMs = baseFloorMs;
  let maxObservedMs = baseFloorMs;
  let advanced = false;
  const output: EngineChange[] = [];
  for (const [index, change] of changes.entries()) {
    // Synthetic snapshot rows are historical observations, not new edits.
    if (change.change_log_id === null && change.operation === 'Insert') {
      output.push(change);
      continue;
    }
    const dataObj = isJsonObject(change.data) ? change.data : null;
    const hasUpdatedAt = dataObj !== null && Object.hasOwn(dataObj, 'updated_at');
    const updatedAtRaw = hasUpdatedAt ? dataObj.updated_at : undefined;
    const updatedAtStr = updatedAtRaw !== undefined ? timestampValueToLwwString(updatedAtRaw) : null;
    const updatedAtMs = updatedAtStr !== null ? lwwTimestampMillis(updatedAtStr) : null;
    const changedAtMs = change.changed_at ? lwwTimestampMillis(change.changed_at) : null;
    // The card state and its review log share a single revision. Undo checks
    // updated_at for exact equality, even when the two records span shards.
    const stateId = change.table_name === 'fsrs_card_states' ? change.record_id
      : change.table_name === 'fsrs_review_logs' ? dataObj?.card_state_id : null;
    const revision = typeof stateId === 'string' && updatedAtStr !== null
      ? JSON.stringify([stateId, updatedAtStr]) : null;

    // LWW compares `data.updated_at` for upserts (when present) and `changed_at` for deletes or rows without `updated_at`.
    // Avoid false-lifting normal-clock upserts merely because SQLite trigger `changed_at` is truncated to whole seconds,
    // and strip synthetic `.999Z` second-ceiling padding on Deletes when advancing the persisted HLC floor.
    const lwwEffectiveMs = updatedAtMs !== null ? Number(updatedAtMs) : (changedAtMs !== null ? Number(changedAtMs) : null);
    // An earlier chunk is not an observation that preceded these inserts.
    // Still mint genuinely slow revisions above the latest published floor.
    const threshold = change.operation === 'Insert' && updatedAtMs !== null
      ? insertFloors[index] ?? baseFloorMs : baseFloorMs;
    const needsLift = threshold > 0 && lwwEffectiveMs !== null && lwwEffectiveMs <= threshold;
    const floorCandidateMs = (
      lwwEffectiveMs !== null
      && updatedAtMs === null
      && change.operation === 'Delete'
      && mayBeSqliteDeleteCeiling(change.changed_at)
    )
      ? Math.floor(lwwEffectiveMs / 1000) * 1000
      : lwwEffectiveMs;

    if (needsLift) {
      const nextMs = advanceMonotonicPhysicalMs(wallClockMs, liftedFloorMs);
      liftedFloorMs = nextMs;
      if (nextMs > maxObservedMs) maxObservedMs = nextMs;
      advanced = true;
      let nextData: DbJson = change.data;
      if (dataObj !== null && updatedAtMs !== null) {
        let stamp: DbJson = formatMonotonicTimestampLike(updatedAtRaw, nextMs);
        if (revision !== null) {
          stamp = reviewUpdatedAt.get(revision) ?? stamp;
          reviewUpdatedAt.set(revision, stamp);
        }
        nextData = { ...dataObj, updated_at: stamp };
      }
      const nextChangedAt = changedAtMs !== null && Number(changedAtMs) <= nextMs - 1
        ? String(formatMonotonicTimestampLike(change.changed_at, nextMs))
        : change.changed_at;
      output.push({
        ...change,
        changed_at: nextChangedAt,
        data: nextData,
      });
    } else {
      if (revision !== null && updatedAtRaw != null) reviewUpdatedAt.set(revision, updatedAtRaw);
      output.push(change);
      if (floorCandidateMs !== null && Number.isFinite(floorCandidateMs) && floorCandidateMs > maxObservedMs) {
        maxObservedMs = Math.trunc(floorCandidateMs);
        advanced = true;
      }
    }
  }
  return { changes: output, nextFloorMs: maxObservedMs, advanced };
}

export async function uploadEnrichedChanges(
  storage: CloudStorage, changes: readonly EngineChange[], options: UploadChangesOptions,
  openState: () => SyncStateStore, compression: NativeCompression, progress?: UploadProgressCallback | null,
): Promise<void> {
  options.assertLeaseHealthy?.();
  for (const batch of await planUploadBatches(changes, options.recovery)) {
    await uploadShard(storage, batch, options, openState, compression, progress);
  }
}

export async function uploadShard(
  storage: CloudStorage, changes: readonly EngineChange[], options: UploadChangesOptions,
  openState: () => SyncStateStore, compression: NativeCompression, progress?: UploadProgressCallback | null,
): Promise<void> {
  options.assertLeaseHealthy?.();
  const { recovery } = options;
  const retry = recovery?.retry?.intent;
  if (recovery?.pendingInserts) for (const row of changes) recovery.pendingInserts.delete(row);
  const negotiated = await validateRemoteFormat(storage, true, options);
  const instanceId = await ensureRemoteInstanceId(storage, options, openState, recovery?.instanceId);
  if (recovery) recovery.instanceId = instanceId;
  const state = openState();
  // Allocating a fresh sequence must not hide an already visible gap between
  // this writer's verified progress and its manifest on the server.
  if (recovery && !retry) {
    const blocked = await checkManifestPublication(storage, options, state.publishedMaxSeq(instanceId, options.deviceId));
    if (blocked) throw blocked;
  }
  const maxSeq = await maxCloudSeqForDevice(storage, options.deviceId);
  const seq = state.nextUploadSeq(instanceId, options.deviceId, maxSeq);
  const version = nowEpochNanos() / 1_000_000_000n;
  const negotiatedV4 = negotiated.min_reader_version >= 4;
  const key = retry?.key ?? (negotiatedV4 ? buildChangeKeyV4 : buildChangeKeyV3)(options.deviceId, seq, version);
  const parsed = parseChangeKey(key);
  if (retry && (!parsed || parsed.kind === 'legacy' || parsed.seq !== seq)) cannotResume('上次上传的序号已被占用');
  // Completing an interrupted v3 PUT after a reader upgrade must reproduce
  // its v3 bytes. A downgraded reader cannot safely consume a v4 sequence.
  const useV4 = retry ? parsed?.kind === 'v4Shard' : negotiatedV4;
  if (useV4 && !negotiatedV4) cannotResume('原云目录不再要求 v4 读取器');
  const operation = parsed?.kind === 'v4Shard' ? parsed.operationId : null;
  const persistedFloorMs = options.localStorage ? readMaxPersistedHlcFloorMs(options.localStorage) : 0;
  const initialFloorMs = retry?.initialFloorMs ?? Math.max(options.hlcFloorMs ?? 0, persistedFloorMs);
  const wallClockMs = retry?.wallClockMs ?? (options.now ?? Date.now)();
  const source = recovery && changes.some(row => row.change_log_id != null) ? changes.map(sourceDigest) : undefined;
  let insertFloors = retry?.insertFloors;
  if (!retry && source && recovery?.insertFloors.size) {
    const floors = source.map(id => recovery.insertFloors.get(id) ?? initialFloorMs);
    if (floors.some(floor => floor < initialFloorMs)) insertFloors = floors;
  }
  let projected = changes;
  if (options.localStorage && changes.some(c => c.table_name === 'folder_items' || c.table_name === 'vfs_space_mounts')) {
    const local = options.localStorage;
    const path = local.pathOf('vfs');
    if (path && fs.existsSync(path)) {
      const db = local.openFile(path, { profile: 'plain' });
      try { projected = projectFilePlacementsForUpload(db, changes); }
      finally { local.close(db); }
    }
  }
  const { changes: outgoingChanges, nextFloorMs, advanced } = applyMonotonicHlcFloorToChanges(
    projected,
    initialFloorMs,
    wallClockMs,
    recovery?.reviewUpdatedAt ?? options.reviewUpdatedAt,
    insertFloors,
  );
  let json: Uint8Array;
  try {
    json = encodeUtf8(`{"changes":[${outgoingChanges.map(serializeSyncChange).join(',')}],"total_count":${outgoingChanges.length},"device_id":${JSON.stringify(options.deviceId)},"format_version":${useV4 ? 4 : 3},"source_seq":${seq},"source_device_id":${JSON.stringify(options.deviceId)},"operation_id":${JSON.stringify(operation)}}`);
  } catch (error) { throw new SyncError(`Database error: 序列化变更数据失败: ${message(error)}`); }
  const rememberPublication = options.localStorage
    && prepareUpsertPublication(options.localStorage, outgoingChanges, options.deviceId, seq);
  let compressed;
  try { compressed = await compression.zstdEncode(json, 0); }
  catch (error) { throw new SyncError(`Database error: 压缩变更数据失败: ${message(error)}`); }
  const bytes = await options.codec.encode(compressed);
  let intent: UploadIntent | undefined;
  let receipt: string | undefined;
  if (recovery && source) {
    const digest = await payloadDigest(compressed);
    if (retry && digest !== retry.digest) cannotResume('无法按原时间重建未确认的分片');
    // Bind each upcoming insert independently. A new edit between attempts
    // must still be lifted without advancing its unchanged neighbours.
    intent = retry ?? {
      key, instance: sha256HexSync(instanceId), source,
      digest, size: bytes.byteLength, initialFloorMs, wallClockMs, nextFloorMs,
      insertFloors,
      nextInserts: takePendingInserts(recovery, initialFloorMs),
    };
    receipt = recovery.retry?.raw ?? JSON.stringify(intent);
  }
  const beforePut = () => {
    options.assertLeaseHealthy?.();
    if (!recovery || !receipt) return;
    if (!retry) state.markLegacyProcessed(recovery.receipts.scope, receipt);
    if (!state.isLegacyProcessed(recovery.receipts.scope, receipt)) cannotResume('本机无法保存待上传的分片记录');
  };
  // The receipt hashes compressed bytes. Re-encryption generates
  // new bytes, so a backend without conditional creation can only replay
  // the original unencrypted shard after matching its digest and size.
  if (retry) {
    if (!receipt || bytes.byteLength !== retry.size) cannotResume('无法安全重建原分片的上传内容');
    const identical = !options.codec.encrypted && timingSafeEqual(bytes, compressed);
    options.assertLeaseHealthy?.();
    await retryOriginalShard(storage, instanceId, key, bytes, identical, beforePut);
    progress?.(bytes.byteLength, bytes.byteLength);
  } else if (progress != null) {
    let dir: string;
    try { dir = await fs.mkdtemp(join(fs.tmpDir(), 'sync-upload-')); }
    catch (error) { throw new SyncError(`Database error: 创建临时上传文件失败: ${ioMessage(error)}`); }
    try {
      const path = join(dir, 'payload');
      try { await fs.writeFile(path, bytes); }
      catch (error) { throw new SyncError(`Database error: 写入临时上传文件失败: ${ioMessage(error)}`); }
      beforePut();
      let uploaded = false;
      try { await storage.putFile(key, path, progress); uploaded = true; }
      catch (error) {
        options.logger?.warn(`[sync] 变更流式上传失败，将回退重试: key=${key}, err=${message(error)}`);
        if (isCloudRateLimited(message(error))) network(message(error));
      }
      if (!uploaded || !await verifyStreamed(storage, key, bytes, options)) await putVerified(storage, key, bytes, options);
    } finally {
      try { await fs.rm(dir, { recursive: true, force: true }); }
      catch { // boundary-allow empty-catch: Rust NamedTempFile Drop ignores temporary-file removal failures.
      }
    }
  } else {
    beforePut();
    await putVerified(storage, key, bytes, options);
  }
  options.assertLeaseHealthy?.();
  state.markPublishedSeq(instanceId, options.deviceId, seq);
  if (advanced && options.localStorage && nextFloorMs > persistedFloorMs) {
    const affectedDbs = [...new Set(outgoingChanges
      .map(change => change.database_name)
      .filter((name): name is string => typeof name === 'string' && name !== ''))];
    persistHlcFloorAcrossDatabases(options.localStorage, nextFloorMs, affectedDbs);
  }
  await rememberPublication?.();
  if (recovery && receipt && intent) {
    rememberNextInserts(recovery, intent);
    recovery.receipts.verified(receipt, changes);
    recovery.retry = undefined;
  }
  options.logger?.info(`[sync] 带完整数据的变更已上传: device=${options.deviceId}, count=${outgoingChanges.length}, key=${key}, compressed_size=${compressed.length}, uploaded_size=${bytes.length}, encrypted=${options.codec.encrypted}`);
}

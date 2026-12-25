/** mod.rs:2725-3075. Returns acknowledgement candidates, never persists cursors. */
import type { CloudStorage } from '../../sync-providers/api.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { deviceIdShortHash } from '../../sync-providers/api.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';
import { decodeUtf8Strict } from '../../../platform/util/index.ts';
import { parseFlexibleTimestampSqlite } from '../../../platform/time/index.ts';
import { parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from './change-payload.ts';
import { parseChangesPayload, parseLegacyPendingChanges, type ChangesPayload } from './download-payload.ts';
import { dedupeDownloadedChanges } from '../repository/record-data.ts';
import { ensureRemoteInstanceId, schemaMismatchError } from './manifest-upload.ts';
import { detectConflicts, type SyncManifest } from './merge.ts';
import { canonicalDeviceManifests, readDeviceManifests } from './remote-manifest.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { readRemoteInstanceId } from './change-availability.ts';
import { assertNoUploadDeleteConflict } from './upload-policy.ts';
import { SyncError } from './errors.ts';
import {
  parseChangeKey, listAllChangeKeys, sequenceGaps, changeSequenceInventory,
  changeLogGapDiagnostic, normalizeVersionToSeconds, manifestWriters, resolvePathDeviceId, pathIdMatchesDevice,
  missingSequenceIsProven, sequenceCursor,
} from './change-keys.ts';
import { compareUtf8, rustTrim } from '../../../platform/util/portable.ts';

export interface DownloadChangesResult {
  /** The remote namespace from which the candidate cursors were read. */
  instance_id?: string;
  /** The last successful local acknowledgement may have lost its manifest PUT. */
  needs_manifest_refresh?: boolean;
  changes: EngineChange[];
  decode_failures: string[];
  cursor_advancements: Map<string, bigint>;
  legacy_processed_keys: string[];
}
type OrderedChange = { device: string; seq: bigint; version: bigint; change: EngineChange };

/** mod.rs:3819-3832: called only after the caller has durably applied the batch. */
export async function commitDownloadProgress(
  storage: CloudStorage, downloaded: DownloadChangesResult, options: ValidateRemoteFormatOptions, openState: () => SyncStateStore,
): Promise<void> {
  options.assertLeaseHealthy?.();
  const instance = await ensureRemoteInstanceId(storage, options, openState, downloaded.instance_id);
  options.assertLeaseHealthy?.();
  const state = openState();
  if (state.commitDownloadBatch) {
    state.commitDownloadBatch(instance, downloaded.cursor_advancements, downloaded.legacy_processed_keys);
    return;
  }
  for (const [device, seq] of downloaded.cursor_advancements) state.setCursor(instance, device, seq);
  for (const key of downloaded.legacy_processed_keys) state.markLegacyProcessed(instance, key);
}
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const strCmp = (a: string, b: string): number => compareUtf8(a, b);
const intCmp = (a: bigint, b: bigint): number => a < b ? -1 : a > b ? 1 : 0;
const max = (a: bigint, b: bigint): bigint => a > b ? a : b;
const increment = (value: bigint): bigint => value === 18446744073709551615n ? value : value + 1n;

async function decodedValue(data: Uint8Array, compression: NativeCompression): Promise<DbJson> {
  let bytes = data;
  try { bytes = await compression.zstdDecode(data); }
  catch { // boundary-allow empty-catch: mod.rs:2885/2973 decode_all(...).unwrap_or(decrypted), for legacy plain JSON.
  }
  return parseJsonLossless(decodeUtf8Strict(bytes));
}

function compareChanges(a: OrderedChange, b: OrderedChange): number {
  let order = strCmp(a.device, b.device) || intCmp(a.seq, b.seq) || intCmp(a.version, b.version);
  if (order !== 0) return order;
  const ta = parseFlexibleTimestampSqlite(a.change.changed_at); const tb = parseFlexibleTimestampSqlite(b.change.changed_at);
  order = ta !== null && tb !== null ? intCmp(ta.epochNanos, tb.epochNanos)
    : ta !== null ? -1 : tb !== null ? 1 : strCmp(a.change.changed_at, b.change.changed_at);
  const ad = a.change.database_name; const bd = b.change.database_name;
  const dbOrder = ad == null ? bd == null ? 0 : -1 : bd == null ? 1 : strCmp(ad, bd);
  const ai = a.change.change_log_id; const bi = b.change.change_log_id;
  const idOrder = ai == null ? bi == null ? 0 : -1 : bi == null ? 1 : intCmp(BigInt(ai), BigInt(bi));
  return order || dbOrder || strCmp(a.change.table_name, b.change.table_name) || idOrder
    || strCmp(a.change.record_id, b.change.record_id) || strCmp(a.change.operation.toUpperCase(), b.change.operation.toUpperCase());
}

/** Ordinary pulls and the no-cursor recovery check must validate identical bytes. */
export async function readVerifiedChangeShard(
  storage: CloudStorage, key: string, uploader: string, seq: bigint,
  options: ValidateRemoteFormatOptions, compression: NativeCompression,
) {
  let data;
  try { data = await storage.get(key); }
  catch (error) { throw new SyncError(`Network error: 下载变更文件失败: ${message(error)}`); }
  if (data === null) throw new SyncError(`Network error: 云端文件缺失/无法解密，已停在安全点：${key}`);
  let payload;
  try { payload = parseChangesPayload(await decodedValue(await options.codec.decode(data), compression)); }
  catch (error) { throw new SyncError(`Network error: 云端文件缺失/无法解密，已停在安全点：${key} (${message(error)})`); }
  const path = parseChangeKey(key)!;
  if (payload.source_seq !== 0n && payload.source_seq !== seq) throw new SyncError(`Network error: 变更分片路径 seq 与 payload 不一致: ${key}`);
  if (payload.source_device_id !== '' && payload.source_device_id !== uploader && !pathIdMatchesDevice(path.deviceId, payload.source_device_id)) {
    throw new SyncError(`Network error: 变更分片路径 device 与 payload 不一致: ${key}`);
  }
  if (path.kind === 'v4Shard' && (payload.format_version !== 4n || payload.operation_id !== path.operationId)) {
    throw new SyncError(`Network error: v4 变更分片 operation_id/format 与路径不一致: ${key}`);
  }
  return payload;
}

export async function downloadChanges(
  storage: CloudStorage, sinceVersion: bigint, perDbSince: ReadonlyMap<string, bigint> | null,
  options: ValidateRemoteFormatOptions, openState: () => SyncStateStore, compression: NativeCompression,
  local?: SyncManifest,
): Promise<DownloadChangesResult> {
  const instanceId = await ensureRemoteInstanceId(storage, options, openState);
  const store = openState();
  let manifests;
  try { manifests = await readDeviceManifests(storage, options); }
  catch (error) { throw new SyncError(`Network error: 下载设备 manifest 失败: ${message(error)}`); }
  // A merged manifest only retains the newest schema of each database. A
  // current peer must not mask another writer with incompatible row shapes.
  if (local) for (const peer of manifests.values()) {
    if (peer.superseded_by != null || pathIdMatchesDevice(peer.device_id, options.deviceId)) continue;
    const mismatch = schemaMismatchError(detectConflicts(local, peer));
    if (mismatch) throw mismatch;
  }
  return readUnappliedChanges(storage, sinceVersion, perDbSince, options, store, compression, instanceId, manifests);
}

/** Caller holds the target lease. This read must neither create/bind an
 * instance nor acknowledge a cursor, including when a legacy root has no id. */
export async function checkUploadAgainstUnseenChanges(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, store: SyncStateStore, compression: NativeCompression,
  manifests: ReadonlyMap<string, SyncManifest>, pending: readonly EngineChange[], localStorage: StorageService,
): Promise<void> {
  const instance = await readRemoteInstanceId(storage);
  const { checkpoint } = await validateRemoteFormat(storage, false, options);
  const canonical = canonicalDeviceManifests(manifests);
  const writers = manifestWriters(canonical);
  const incoming = await readUnappliedChanges(storage, 0n, null, options, store, compression, instance ?? '', canonical);
  for (const [device, high] of Object.entries(checkpoint?.shard_cursors ?? {})) {
    if (pathIdMatchesDevice(device, options.deviceId)) continue;
    const cursor = (id: string) => incoming.cursor_advancements.get(id) ?? (instance ? store.getCursor(instance, id) : 0n);
    const read = sequenceCursor(device, writers, { get: cursor });
    if (read < BigInt(high)) throw new SyncError(changeLogGapDiagnostic({
      device_id: device, expected_seq: read + 1n, next_available_seq: null, published_max_seq: BigInt(high),
    }));
  }
  assertNoUploadDeleteConflict(pending, incoming.changes, localStorage);
}

/** Old shards can use the raw ID as their directory. Without a manifest,
 * require an explicit matching source and sequence before hashing that ID.
 * An ID inferred from the path alone might already be the writer's alias. */
function shardWriter(path: string, owner: string | undefined, payload: ChangesPayload): string | undefined {
  const writer = rustTrim(payload.device_id) ? payload.device_id : payload.source_device_id;
  const source = payload.source_device_id;
  if (owner) {
    if ([writer, source].some(id => id && id !== owner && id !== path)) {
      throw new SyncError(`Network error: 变更分片 device 与设备归属不一致: ${path}`);
    }
    return owner;
  }
  if (!writer || (source && source !== writer && source !== path)) return undefined;
  if (deviceIdShortHash(writer) === path) return writer;
  if (payload.device_id === path && source === path && payload.source_seq > 0n) return writer;
  return undefined;
}

async function readUnappliedChanges(
  storage: CloudStorage, sinceVersion: bigint, perDbSince: ReadonlyMap<string, bigint> | null,
  options: ValidateRemoteFormatOptions, store: SyncStateStore,
  compression: NativeCompression, instanceId: string, manifests: ReadonlyMap<string, SyncManifest>,
): Promise<DownloadChangesResult> {
  const keys = await listAllChangeKeys(storage);
  const cursors = instanceId ? store.cursors(instanceId) : new Map<string, bigint>();
  const inventory = changeSequenceInventory(keys, manifests, options.deviceId);
  const gaps = sequenceGaps(inventory, manifests, cursors, options.deviceId);
  if (gaps.length > 0) throw new SyncError(`Network error: ${gaps.map(changeLogGapDiagnostic).join('；')}`);
  const { writers, aliases } = inventory;
  const groups = new Map<string, { seq: bigint; version: bigint; key: string; path: string }[]>();
  const legacy: { device: string; version: bigint; key: string }[] = [];
  for (const key of keys) {
    const parsed = parseChangeKey(key);
    if (parsed === null || pathIdMatchesDevice(parsed.deviceId, options.deviceId)) continue;
    const device = resolvePathDeviceId(parsed.deviceId, options.deviceId, manifests, aliases);
    const version = normalizeVersionToSeconds(parsed.version);
    if (parsed.kind === 'legacy') legacy.push({ device, version, key });
    else {
      const group = groups.get(device) ?? [];
      group.push({ seq: parsed.seq, version, key, path: parsed.deviceId }); groups.set(device, group);
    }
  }
  const all: OrderedChange[] = [];
  const advancements = new Map<string, bigint>();
  const processed: string[] = [];
  for (const [uploader, files] of groups) {
    files.sort((a, b) => intCmp(a.seq, b.seq) || intCmp(a.version, b.version) || strCmp(a.key, b.key));
    for (let i = 1; i < files.length; i += 1) {
      if (files[i - 1]!.seq === files[i]!.seq) throw new SyncError(
        `Network error: 设备 ${uploader} 的不可变变更分片序号 ${files[i]!.seq} 对应多个对象（${files[i - 1]!.key} / ${files[i]!.key}），拒绝选择性覆盖`,
      );
    }
    let expected = increment(sequenceCursor(uploader, writers, cursors));
    const manifest = manifests.get(uploader) ?? [...manifests.values()].find(m => pathIdMatchesDevice(uploader, m.device_id));
    const published = max(BigInt(manifest?.published_max_seq ?? 0), files.at(-1)?.seq ?? 0n);
    for (const file of files) {
      const { seq, version, key, path } = file;
      if (seq < expected) continue;
      if (seq > expected) {
        if (missingSequenceIsProven(expected, seq, published)) throw new SyncError(`Network error: 云端文件缺失/无法解密，已停在安全点：设备 ${uploader} 缺少序号 ${expected}（已发布到 ${published}）`);
        break;
      }
      const payload = await readVerifiedChangeShard(storage, key, uploader, seq, options, compression);
      const source = payload.source_device_id === '' ? uploader : payload.source_device_id;
      const sourceSeq = payload.source_seq === 0n ? seq : payload.source_seq;
      for (const change of payload.changes) all.push({ device: source, seq: sourceSeq, version,
        change: { ...change, source_device_id: source, source_seq: sourceSeq } });
      const writer = shardWriter(path, writers.has(uploader) ? uploader : undefined, payload);
      advancements.set(path, seq);
      if (writer) {
        advancements.set(writer, seq);
        advancements.set(deviceIdShortHash(writer), seq);
      }
      expected = increment(expected);
    }
  }
  legacy.sort((a, b) => strCmp(a.device, b.device) || intCmp(a.version, b.version) || strCmp(a.key, b.key));
  const published = manifests.get(options.deviceId)?.cursors;
  let needsRefresh = [...cursors].some(([device, seq]) =>
    seq > BigInt(published && Object.hasOwn(published, device) ? published[device]! : 0));
  for (const { device, version, key } of legacy) {
    const stale = version < normalizeVersionToSeconds(sinceVersion);
    if (stale && (published || needsRefresh)) continue;
    if (instanceId && store.isLegacyProcessed(instanceId, key)) {
      // Legacy objects have receipts but no cursor to compare with the manifest.
      if (!published) needsRefresh = true;
      continue;
    }
    if (stale) continue;
    let data;
    try { data = await storage.get(key); }
    catch (error) { throw new SyncError(`Network error: 下载 legacy 变更文件失败: ${message(error)}`); }
    if (data === null) throw new SyncError(`Network error: legacy 云端变更文件缺失，已停在安全点：${key}`);
    let decrypted;
    try { decrypted = await options.codec.decode(data); }
    catch (error) { throw new SyncError(`Network error: legacy 云端变更无法解密，已停在安全点：${key} (${message(error)})`); }
    let value;
    try { value = await decodedValue(decrypted, compression); }
    catch { throw new SyncError(`Network error: legacy 云端变更无法解析，已停在安全点：${key}`); }
    let payload = null;
    try { payload = parseChangesPayload(value); }
    catch { // boundary-allow empty-catch: mod.rs:2975 falls through to PendingChanges on enriched-payload parse failure.
    }
    if (payload !== null) {
      const source = payload.source_device_id === '' ? device : payload.source_device_id;
      const seq = payload.source_seq === 0n ? version : payload.source_seq;
      for (const change of payload.changes) {
        const threshold = change.database_name == null ? undefined : perDbSince?.get(change.database_name);
        if (threshold !== undefined && version < normalizeVersionToSeconds(threshold)) continue;
        all.push({ device: 'legacy', seq: 0n, version, change: { ...change, source_device_id: source, source_seq: seq } });
      }
    } else {
      let changes;
      try { changes = parseLegacyPendingChanges(value); }
      catch { throw new SyncError(`Network error: legacy 云端变更无法解析，已停在安全点：${key}`); }
      for (const change of changes) all.push({ device: 'legacy', seq: 0n, version,
        change: { ...change, source_device_id: device, source_seq: version } });
    }
    processed.push(key);
  }
  all.sort(compareChanges);
  const changes = dedupeDownloadedChanges(all.map(item => item.change));
  options.logger?.info(`[sync] 从云端下载变更: since=${sinceVersion}, total=${changes.length}, deduped=${all.length - changes.length}, v3_devices=${advancements.size}, legacy=${processed.length}`);
  return { instance_id: instanceId, changes, decode_failures: [], cursor_advancements: advancements, legacy_processed_keys: processed,
    ...(needsRefresh && { needs_manifest_refresh: true }) };
}

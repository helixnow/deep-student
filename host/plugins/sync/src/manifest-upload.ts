/** mod.rs:1838-2103: schema gate, instance binding and verified device publication. */
import { captureTransfer, isUnconfirmedPublication, type CloudStorage } from '../../sync-providers/api.ts';
import { PublicationConflict, retryRemote } from './remote-retry.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';
import { rustTrim, decodeUtf8Strict } from '../../../platform/util/index.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { SyncError } from './errors.ts';
import { stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { SyncManifest, ConflictDetectionResult } from './merge.ts';
import { probeConditionalWrite, publicationRetry } from './publication-retry.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { readDeviceManifests, deviceManifestKey, deviceManifestLegacyKey, parseSyncManifest, pathIdMatchesDevice } from './remote-manifest.ts';
import { INSTANCE_KEY, readRemoteInstanceId } from './change-availability.ts';
import { compareUtf8, encodeUtf8 } from '../../../platform/util/portable.ts';
import { timingSafeEqual } from '../../../platform/crypto/encoding.ts';

export { probeConditionalWrite };

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
export interface SchemaVersionMismatch { database_name: string; local: number; cloud: number }

export class SchemaMismatchError extends SyncError {
  readonly mismatches: SchemaVersionMismatch[];
  constructor(mismatches: SchemaVersionMismatch[]) {
    // This error crosses the command boundary as text for uploads, downloads
    // and offline imports. A single package can require upgrades at both ends.
    const localOlder = mismatches.some(item => item.local < item.cloud);
    const remoteOlder = mismatches.some(item => item.local > item.cloud);
    const code = localOlder && remoteOlder ? 'E_SYNC_SCHEMA_MIXED'
      : localOlder ? 'E_SYNC_SCHEMA_LOCAL_OLDER' : 'E_SYNC_SCHEMA_REMOTE_OLDER';
    super(`[${code}] Schema mismatch: ` + mismatches.map(item => {
      const action = item.local < item.cloud
        ? '本端数据库版本过旧，请升级当前客户端后再同步'
        : '云端数据库版本过旧，请升级其他设备并完成同步后重试';
      return `${item.database_name} (local=${item.local}, cloud=${item.cloud})：${action}`;
    }).join('；'));
    this.mismatches = mismatches;
  }
}

/** mod.rs:1181: only actual schema mismatches, in stable database order. */
export function schemaMismatchError(detection: ConflictDetectionResult): SchemaMismatchError | null {
  const mismatches: SchemaVersionMismatch[] = [];
  for (const conflict of detection.database_conflicts) {
    if (conflict.conflict_type !== 'SchemaMismatch' || conflict.local_state === null || conflict.cloud_state === null) continue;
    if (conflict.local_state.schema_version !== conflict.cloud_state.schema_version) mismatches.push({
      database_name: conflict.database_name, local: conflict.local_state.schema_version, cloud: conflict.cloud_state.schema_version,
    });
  }
  mismatches.sort((a, b) => compareUtf8(a.database_name, b.database_name));
  return mismatches.length === 0 ? null : new SchemaMismatchError(mismatches);
}

/** mod.rs:1908: inspect every alias before deduplication; reject schema downgrade. */
export async function validateUploadSchemaCompatibility(
  storage: CloudStorage, local: SyncManifest, options: ValidateRemoteFormatOptions,
): Promise<void> {
  await checkedUploadManifests(storage, local, options);
}

export async function checkedUploadManifests(
  storage: CloudStorage, local: SyncManifest, options: ValidateRemoteFormatOptions,
): Promise<Map<string, SyncManifest>> {
  const manifests = await readDeviceManifests(storage, { ...options, preserveAliases: true });
  assertUploadSchema(local, manifests.values());
  return manifests;
}

function assertUploadSchema(local: SyncManifest, manifests: Iterable<SyncManifest>) {
  const mismatches: SchemaVersionMismatch[] = [];
  for (const manifest of manifests) {
    if (manifest.superseded_by != null) continue;
    for (const [name, state] of Object.entries(manifest.databases)) {
      const version = Object.hasOwn(local.databases, name) ? local.databases[name]!.schema_version : 0;
      if (state.schema_version > version) mismatches.push({ database_name: name, local: version, cloud: state.schema_version });
    }
  }
  mismatches.sort((a, b) => compareUtf8(a.database_name, b.database_name) || a.cloud - b.cloud);
  const distinct = mismatches.filter((item, index) => {
    const previous = mismatches[index - 1];
    return !previous || previous.database_name !== item.database_name || previous.local !== item.local || previous.cloud !== item.cloud;
  });
  if (distinct.length > 0) throw new SchemaMismatchError(distinct);
}

export async function putAndReread(
  storage: CloudStorage, key: string, payload: Uint8Array, context: string,
  options?: ValidateRemoteFormatOptions,
): Promise<void> {
  const active = captureTransfer(options?.assertLeaseHealthy);
  active();
  try {
    await publicationRetry(storage, key, payload, active).put();
  } catch (error) {
    if (error instanceof PublicationConflict) throw error;
    throw new SyncError(`Network error: ${context} 上传失败: ${message(error)}`, { cause: error });
  }
  await verifyReadback(storage, key, payload, context, active);
}

async function verifyReadback(
  storage: CloudStorage, key: string, payload: Uint8Array, context: string, active: () => void,
): Promise<void> {
  active();
  let bytes;
  try { bytes = await storage.get(key); }
  catch (error) {
    active();
    throw new SyncError(`Network error: ${context} 上传后回读失败: ${message(error)}`, { cause: error });
  }
  active();
  if (bytes === null) throw new SyncError(`Network error: ${context} 上传后对象不存在，已停止并不得报成功`);
  if (!timingSafeEqual(bytes, payload)) {
    throw new PublicationConflict(`[E_SYNC_MANIFEST_CONFLICT] ${context} 上传后回读不一致，已停止并不得报成功`);
  }
}

export async function ensureRemoteInstanceId(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, openState: () => SyncStateStore,
  expected?: string,
): Promise<string> {
  const active = captureTransfer(options.assertLeaseHealthy);
  await validateRemoteFormat(storage, expected === undefined, options);
  active();
  let instanceId = await readRemoteInstanceId(storage);
  active();
  options.assertUploadTarget?.(instanceId);
  if (expected !== undefined && instanceId !== expected) {
    throw new SyncError('Network error: 下载期间云端实例已更换或丢失，已停止同步。请核对云端目录后重新同步。');
  }
  if (instanceId === null) {
    instanceId = globalThis.crypto.randomUUID();
    const body = { instance_id: instanceId, format_version: 4, created_at: toRfc3339() };
    const payload = encodeUtf8(stringifyJsonLossless(body, true));
    await putAndReread(storage, INSTANCE_KEY, payload, '远端实例标识', options);
  }
  active();
  openState().bindInstance(instanceId, storage.providerName(), storage.instanceBindingHint());
  return instanceId;
}

interface ManifestRevision {
  bytes: Uint8Array;
  etag?: string;
  manifest: SyncManifest;
}

async function deleteLegacy(
  storage: CloudStorage, deviceId: string, previous: ManifestRevision | null, canDelete: boolean,
  options: ValidateRemoteFormatOptions, active: () => void,
): Promise<void> {
  const key = deviceManifestLegacyKey(deviceId);
  if (deviceManifestKey(deviceId) === key) return;
  active();
  const current = await storage.get(key);
  active();
  if (current === null) return;
  if (!previous || !timingSafeEqual(previous.bytes, current)) {
    throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 迁移期间旧设备清单已更换，已保留两份清单。');
  }
  if (!canDelete || !previous.etag || !storage.deleteIfMatch) {
    options.logger?.warn('[sync] 无法按版本删除旧设备清单，已保留原件');
    return;
  }
  let removed;
  try { removed = await storage.deleteIfMatch(key, previous.etag); }
  catch (error) {
    active();
    options.logger?.warn(`[sync] 迁移设备清单后删除旧对象 ${key} 失败（新清单已发布）: ${message(error)}`);
    return;
  }
  active();
  if (!removed) throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 旧设备清单版本已更换，已停止清理。');
}

const MANIFEST_CHANGED = '[E_SYNC_MANIFEST_CONFLICT] 上传期间设备清单已更换，已保留云端原件。';

function assertSameRevision(expected: ManifestRevision | null, actual: Uint8Array | null) {
  if (expected === null ? actual !== null : !actual || !timingSafeEqual(expected.bytes, actual)) {
    throw new PublicationConflict(MANIFEST_CHANGED);
  }
}

function manifestRetry(
  storage: CloudStorage, deviceId: string, payload: Uint8Array, current: ManifestRevision | null,
  legacy: ManifestRevision | null, active: () => void,
) {
  const key = deviceManifestKey(deviceId);
  const alias = deviceManifestLegacyKey(deviceId);
  return publicationRetry(storage, key, payload, active, {
    original: current?.bytes, conflict: MANIFEST_CHANGED,
    checkAlias: alias === key ? undefined : async () => assertSameRevision(legacy, await storage.get(alias)),
  });
}

async function writeManifest(
  storage: CloudStorage, deviceId: string, payload: Uint8Array, current: ManifestRevision | null,
  legacy: ManifestRevision | null, active: () => void,
) {
  const key = deviceManifestKey(deviceId);
  active();
  if (!storage.getWithEtag) {
    if (storage.providerName().toLowerCase() === 's3') {
      throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 无法读取 S3 设备清单的版本，已停止上传。');
    }
    if (storage.putWithFinalCheck) {
      // One staged attempt. Only the outer retry may authorize another one.
      await storage.putWithFinalCheck(key, payload, current?.bytes.byteLength ?? 0, async actual => {
        active();
        assertSameRevision(current, actual);
      });
    } else {
      await manifestRetry(storage, deviceId, payload, current, legacy, active).put();
    }
    return false;
  }
  const write = current === null
    ? () => storage.putIfAbsent(key, payload)
    : current.etag && storage.putIfMatch?.bind(storage, key, payload, current.etag);
  if (!write) {
    throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 无法确认已有设备清单的强 ETag，已停止上传。');
  }
  const conditions = await probeConditionalWrite(storage, key, active, current !== null);
  if (!conditions) {
    throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 云端未确认设备清单条件写入，已停止上传。');
  }
  active();
  if (!await write()) throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 设备清单版本已更换，已停止上传。');
  return conditions.canDelete;
}

function encodeManifest(manifest: SyncManifest, context: string): Uint8Array {
  const { superseded_by, ...rest } = manifest;
  try {
    return encodeUtf8(stringifyJsonLossless({ ...rest,
      ...(superseded_by == null ? {} : { superseded_by }),
    } as unknown as DbJson, true));
  } catch (error) { throw new SyncError(`Database error: ${context}: ${message(error)}`); }
}

async function markSuperseded(
  storage: CloudStorage, oldId: string, options: ValidateRemoteFormatOptions, local: SyncManifest,
): Promise<void> {
  const active = captureTransfer(options.assertLeaseHealthy);
  if (rustTrim(oldId) === '' || oldId === options.deviceId) return;
  await validateRemoteFormat(storage, true, options);
  active();
  const hashed = deviceManifestKey(oldId);
  const { primary, legacy } = await checkManifestPublication(storage, { ...options, deviceId: oldId }, undefined, local);
  if (primary?.manifest.superseded_by != null || legacy?.manifest.superseded_by != null) return;
  const previous = legacy && (!primary || BigInt(legacy.manifest.published_max_seq) > BigInt(primary.manifest.published_max_seq))
    ? legacy : primary;
  let manifest: SyncManifest;
  if (previous) {
    manifest = previous.manifest;
  } else {
    manifest = { sync_transaction_id: globalThis.crypto.randomUUID(), databases: {}, status: 'Complete', created_at: toRfc3339(),
      device_id: oldId, format_version: 3, published_max_seq: 0, cursors: {}, snapshot_seen: {}, superseded_by: null };
  }
  manifest.format_version = 4;
  manifest.device_id = oldId;
  manifest.superseded_by = options.deviceId;
  const payload = await options.codec.encode(encodeManifest(manifest, '序列化旧设备清单失败'));
  const canDelete = await writeManifest(storage, oldId, payload, primary, legacy, active);
  await verifyReadback(storage, hashed, payload, '旧设备 superseded_by 清单', active);
  await deleteLegacy(storage, oldId, legacy, canDelete, options, active);
}

function publicationConflict(remote: SyncManifest, device: string, published?: bigint): PublicationConflict | undefined {
  if (!pathIdMatchesDevice(remote.device_id, device) || (published !== undefined && remote.superseded_by != null)) {
    return new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 云端清单不再属于当前设备，已停止上传。请保留各端数据并核对设备身份。');
  }
  if (published !== undefined && BigInt(remote.published_max_seq) > published) {
    return new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] 同一设备在云端的发布序号高于本机，已停止上传。请保留各端数据并核对原设备和同步目录。');
  }
}

// LIST can omit the destination or the alias scheduled for migration. Check
// both on every attempt, finishing with the key we are about to replace.
export async function checkManifestPublication(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, published?: bigint, local?: SyncManifest,
) {
  const active = captureTransfer(options.assertLeaseHealthy);
  const { deviceId } = options;
  const read = async (key: string): Promise<ManifestRevision | null> => {
    active();
    const item = storage.getWithEtag ? await storage.getWithEtag(key) : { bytes: await storage.get(key) };
    active();
    if (!item?.bytes) return null;
    let manifest;
    try { manifest = parseSyncManifest(decodeUtf8Strict(await options.codec.decode(item.bytes))); }
    catch (error) {
      throw new PublicationConflict(`[E_SYNC_MANIFEST_CONFLICT] 无法读取已有设备清单，已停止上传：${message(error)}`);
    }
    active();
    const conflict = publicationConflict(manifest, deviceId, published);
    if (conflict) throw conflict;
    if (local) assertUploadSchema(local, [manifest]);
    return { ...item, bytes: item.bytes, manifest };
  };
  const key = deviceManifestKey(deviceId);
  const alias = deviceManifestLegacyKey(deviceId);
  const legacy = key === alias ? null : await read(alias);
  const primary = await read(key);
  return { legacy, primary };
}

/** mod.rs:1944: exactly two outer attempts; rate limits return immediately. */
export async function uploadManifest(
  storage: CloudStorage, input: SyncManifest, options: ValidateRemoteFormatOptions, openState: () => SyncStateStore,
  expectedInstance?: string,
): Promise<void> {
  const active = captureTransfer(options.assertLeaseHealthy);
  active();
  const manifest = { ...input, cursors: { ...input.cursors } };
  const manifests = await checkedUploadManifests(storage, manifest, options);
  active();
  const instanceId = await ensureRemoteInstanceId(storage, options, openState, expectedInstance);
  active();
  manifest.format_version = 4;
  manifest.device_id = options.deviceId;
  // A read failure cannot justify advertising an empty history or zero
  // cursors. Leave the last verified manifest intact until a retry succeeds.
  const state = openState();
  const published = state.publishedMaxSeq(instanceId, options.deviceId);
  manifest.published_max_seq = published;
  manifest.cursors = Object.fromEntries(state.cursors(instanceId));
  const key = deviceManifestKey(options.deviceId);
  const legacy = deviceManifestLegacyKey(options.deviceId);
  for (const [path, remote] of manifests) {
    if (path !== key && path !== legacy) continue;
    const conflict = publicationConflict(remote, options.deviceId, published);
    if (conflict) throw conflict;
  }
  let rotations: [string, string][] = [];
  try { rotations = state.deviceRotationsForNew(options.deviceId); }
  catch { // boundary-allow empty-catch: mod.rs:1958 uses if let Ok(rotations) without warning.
  }
  for (const [oldId, reason] of rotations) {
    active();
    try { await markSuperseded(storage, oldId, options, manifest); }
    catch (error) {
      const detail = message(error);
      if (isUnconfirmedPublication(detail)) throw error;
      active();
      options.logger?.warn(`[sync] 写入旧设备 superseded_by 失败: old=${oldId}, new=${options.deviceId}, reason=${reason}, err=${detail}`);
    }
  }
  active();
  const payload = await options.codec.encode(encodeManifest(manifest, '序列化清单失败'));
  let previousFailure: string | undefined;
  let written = false;
  let canDelete = false;
  let priorAlias: ManifestRevision | null = null;
  let priorPrimary: ManifestRevision | null | undefined;
  await retryRemote('上传清单', 2, async () => {
    // Acknowledged PUTs may be temporarily invisible. Only retry verification:
    // a second PUT could replace a newer manifest while GET is lagging.
    if (!written) {
      try {
        const before = await checkManifestPublication(storage, options, published, manifest);
        // A temporary refusal is not permission to adopt a peer's new
        // revision on retry, even if it advertises the same sequence.
        if (priorPrimary !== undefined) {
          if (!storage.putWithFinalCheck && storage.providerName().toLowerCase() === 'ftp') {
            throw new PublicationConflict('[E_SYNC_MANIFEST_CONFLICT] FTP 无法在改名前复核清单，已停止重试。');
          }
          assertSameRevision(priorAlias, before.legacy?.bytes ?? null);
          if (storage.putWithFinalCheck && before.primary && timingSafeEqual(before.primary.bytes, payload)) {
            written = true;
          } else if (priorPrimary === null && storage.providerName().toLowerCase() === 'webdav') {
            await manifestRetry(storage, options.deviceId, payload, priorPrimary, priorAlias, active)
              .resumeCreation(before.primary?.bytes ?? null);
            written = true;
          } else assertSameRevision(priorPrimary, before.primary?.bytes ?? null);
        }
        if (!written) {
          priorPrimary = before.primary;
          priorAlias = before.legacy;
          canDelete = await writeManifest(storage, options.deviceId, payload, before.primary, before.legacy, active);
          written = true;
        }
      } catch (error) {
        if (error instanceof SchemaMismatchError) throw new PublicationConflict(error.message, { cause: error });
        if (error instanceof PublicationConflict) {
          if (previousFailure) throw new PublicationConflict(`${previousFailure}。${error.message}`);
          throw error;
        }
        previousFailure = message(error);
        if (isUnconfirmedPublication(previousFailure)) {
          throw new PublicationConflict(`${previousFailure}。已停止本次清单发布，请保留各端数据并核对云端原件。`);
        }
        throw new SyncError(`Network error: 记录级设备清单 上传失败: ${previousFailure}`, { cause: error });
      }
    }
    await verifyReadback(storage, key, payload, '记录级设备清单', active);
  }, options.logger, active);
  await deleteLegacy(storage, options.deviceId, priorAlias, canDelete, options, active);
  active();
  options.logger?.info(`[sync] 清单已上传到云端: device=${manifest.device_id}, tx=${manifest.sync_transaction_id}, databases=${Object.keys(manifest.databases).length}, key=${key}, encrypted=${options.codec.encrypted}`);
}

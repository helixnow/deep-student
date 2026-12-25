/** `SyncManager::detect_change_log_gaps` (mod.rs:1572): remote read-only preflight. */
import type { CloudStorage } from '../../sync-providers/api.ts';
import { deviceIdShortHash } from '../../sync-providers/api.ts';
import type { SyncStateStore } from '../../sync-support/api.ts';
import { rustTrim, decodeUtf8Strict } from '../../../platform/util/index.ts';
import { isJsonObject, parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import { SyncError } from './errors.ts';
import { CURRENT_FORMAT_VERSION, MIN_COMPATIBLE_FORMAT_VERSION, validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { readDeviceManifests } from './remote-manifest.ts';
import {
  changeSequenceInventory, listAllChangeKeys, normalizeVersionToSeconds,
  parseChangeKey, parseVersionFromKey, pathIdMatchesDevice, sequenceGaps, type ChangeLogGap,
} from './change-keys.ts';

export const INSTANCE_KEY = 'data_governance/instance.json';

/** Upload-only sync must not retire a file that an unseen peer record may still use.
 * A failed manifest PUT can leave a readable shard past the published high-water mark. */
export async function hasUnappliedRemoteChanges(
  storage: CloudStorage, options: ValidateRemoteFormatOptions, state: SyncStateStore,
): Promise<boolean> {
  const instance = await readRemoteInstanceId(storage, true);
  if (!instance) return true;
  const cursors = state.cursors(instance);
  const manifests = await readDeviceManifests(storage, options);
  const unseen = (device: string, seq: bigint) =>
    seq > (cursors.get(device) ?? 0n) && seq > (cursors.get(deviceIdShortHash(device)) ?? 0n);
  for (const [device, manifest] of manifests) {
    if (!pathIdMatchesDevice(device, options.deviceId) && unseen(device, BigInt(manifest.published_max_seq))) return true;
  }
  const keys = await listAllChangeKeys(storage);
  for (const key of keys) {
    const entry = parseChangeKey(key);
    if (!entry) {
      // Provider scratch objects are outside both change formats. An invalid
      // JSON shard name, however, cannot prove that its contents were applied.
      if (key.endsWith('.json') || key.endsWith('.json.zst')) return true;
      continue;
    }
    if (entry.kind === 'legacy' && !pathIdMatchesDevice(entry.deviceId, options.deviceId)
        && !state.isLegacyProcessed(instance, key)) return true;
  }
  for (const [device, sequences] of changeSequenceInventory(keys, manifests, options.deviceId)) {
    // The downloader rejects a fork even below its current cursor: it cannot
    // tell which of two objects at the same sequence was acknowledged.
    if (new Set(sequences).size !== sequences.length || sequences.some(seq => unseen(device, seq))) return true;
  }
  return false;
}

/** L20b owns persistence; the engine only binds the instance and reads cursors. */
export interface SyncCursorStore {
  bindInstance(instanceId: string, provider: string, endpointHint: string): void;
  cursors(instanceId: string): ReadonlyMap<string, bigint>;
}

export interface ChangeLogAvailability {
  remote_format_version: number;
  instance_id: string | null;
  min_available_version: bigint | null;
  gaps: ChangeLogGap[];
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export async function readRemoteInstanceId(storage: CloudStorage, requireKnownVersion = false): Promise<string | null> {
  let bytes: Uint8Array | null;
  try {
    bytes = await storage.get(INSTANCE_KEY);
  } catch (error) {
    throw new SyncError(`Network error: 读取远端实例标识失败: ${message(error)}`);
  }
  let instanceId: string | null = null;
  if (bytes !== null) {
    let value;
    try {
      value = parseJsonLossless(decodeUtf8Strict(bytes));
    } catch (error) {
      throw new SyncError(`Database error: 远端实例标识损坏: ${message(error)}`);
    }
    const id = isJsonObject(value) ? value.instance_id : undefined;
    if (typeof id !== 'string' || rustTrim(id) === '') {
      throw new SyncError('Database error: 远端实例标识缺少 instance_id');
    }
    if (requireKnownVersion && (!isJsonObject(value) || typeof value.format_version !== 'number'
        || !Number.isInteger(value.format_version) || value.format_version < MIN_COMPATIBLE_FORMAT_VERSION
        || value.format_version > CURRENT_FORMAT_VERSION)) {
      throw new SyncError('无法验证云端同步实例的格式版本。');
    }
    instanceId = rustTrim(id);
  }
  return instanceId;
}

export async function detectChangeLogGaps(
  storage: CloudStorage,
  options: ValidateRemoteFormatOptions,
  openState: () => SyncCursorStore,
): Promise<ChangeLogAvailability> {
  const format = await validateRemoteFormat(storage, false, options);
  const instanceId = await readRemoteInstanceId(storage);
  options.assertUploadTarget?.(instanceId);
  let cursors: ReadonlyMap<string, bigint> = new Map();
  if (instanceId !== null) {
    const store = openState();
    store.bindInstance(instanceId, storage.providerName(), storage.instanceBindingHint());
    cursors = store.cursors(instanceId);
  }
  // Read publication watermarks BEFORE listing immutable shards, as in Rust.
  const manifests = await readDeviceManifests(storage, options);
  const keys = await listAllChangeKeys(storage);
  const sequences = changeSequenceInventory(keys, manifests, options.deviceId);
  const gaps = sequenceGaps(sequences, manifests, cursors, options.deviceId);
  let minVersion: bigint | null = null;
  for (const key of keys) {
    const raw = parseVersionFromKey(key);
    if (raw === null) continue;
    const version = normalizeVersionToSeconds(raw);
    if (minVersion === null || version < minVersion) minVersion = version;
  }
  options.logger?.info(
    `[sync] 序号断层检测: instance=${instanceId}, format=${format.format_version}, ` +
    `cursors=${[...cursors].map(([device, seq]) => `${device}:${seq}`).join(',')}, ` +
    `min_available=${minVersion}, gaps=${gaps.map(gap => `${gap.device_id}:${gap.expected_seq}`).join(',')}`,
  );
  return {
    remote_format_version: format.format_version,
    instance_id: instanceId,
    min_available_version: minVersion,
    gaps,
  };
}

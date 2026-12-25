/** Tombstone publication orchestration, mod.rs:12397-12570. */
import type { CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage } from '../../sync-support/api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { isSyncedAssetKey, sanitizeAssetKey } from './asset-filenames.ts';
import { assetLocalPath } from './asset-paths.ts';
import { mobilePluginFileAllowed } from './asset-sync.ts';
import { fs } from './local-runtime.ts';
import { isPortableAssetEnabled, pluginPrefix, type PortableAssetOptions } from './portable-assets.ts';
import type { AsyncTombstoneWriter } from './tombstone-needs.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';

interface AssetDeletionOptions extends PortableAssetOptions {
  appDataDir?: string;
  canDeletePluginManifest?: (key: string) => boolean;
}
export interface DeletionOptions extends ValidateRemoteFormatOptions, AssetDeletionOptions { tombstones: AsyncTombstoneWriter }

export function assetSettings<T extends PortableAssetOptions & { settings?: SettingsStore }>(options: T) {
  return {
    ...options,
    includeSkills: options.settings ? options.settings.get('sync.include_skills') !== 'false' : options.includeSkills,
    includePlugins: options.settings ? options.settings.get('sync.include_plugins') !== 'false' : options.includePlugins,
  };
}

/** Check a legacy plugin against its own local manifest, without scanning unrelated assets. */
export function assetDeletionKey(key: string, options: AssetDeletionOptions = {}, pluginManifests?: Map<string, boolean>): string | null {
  const canonical = sanitizeAssetKey(key);
  if (!canonical || !isSyncedAssetKey(canonical) || !isPortableAssetEnabled(canonical, options)) return null;
  if (!canonical.startsWith('app_data/plugins/')) return canonical;
  const manifest = canonical.slice(0, canonical.lastIndexOf('/') + 1) + 'manifest.json';
  if (canonical === manifest && options.canDeletePluginManifest?.(manifest) === false) return null;
  const app = options.appDataDir;
  if (!app) return options.mobile ? null : canonical;
  let allowed = pluginManifests?.get(manifest);
  if (allowed === undefined) {
    const path = assetLocalPath(app, app, manifest);
    try {
      allowed = !!path && (!options.mobile || (fs.lstatSync(path).isFile()
        && mobilePluginFileAllowed(new Map([[manifest, { path }]]), new Set())(canonical)));
    } catch { allowed = false; }
    pluginManifests?.set(manifest, allowed);
  }
  return allowed ? canonical : null;
}

type BlobDeletion = [hash: string, path: string | null, size: bigint | null, deletedAt: string];
type AssetDeletion = [key: string, size: bigint | null, deletedAt: string];
type WorkspaceDeletion = [id: string, deletedAt: string];
function prune<T extends { deleted_at: string }>(entries: Record<string, T>, tombstones: AsyncTombstoneWriter): Record<string, T> {
  const map = new Map(Object.entries(entries));
  tombstones.pruneTombstones(map, tombstones.DEFAULT_TOMBSTONE_RETENTION_DAYS, entry => entry.deleted_at);
  return Object.fromEntries(map);
}
async function publishBlobDeletions(storage: CloudStorage, entries: () => readonly BlobDeletion[], options: DeletionOptions): Promise<void> {
  await validateRemoteFormat(storage, true, options);
  const remote = adaptTombstoneStorage(storage), { codec, deviceId, tombstones } = options;
  const manifest = await tombstones.downloadBlobTombstonesForDevice(remote, codec, deviceId);
  for (const [hash, relative_path, size, deleted_at] of entries()) manifest.entries[hash] = { deleted_at, device_id: deviceId, size, relative_path };
  manifest.entries = prune(manifest.entries, tombstones);
  await tombstones.uploadBlobTombstones(remote, codec, deviceId, manifest);
}
export async function markBlobDeleted(storage: CloudStorage, hash: string, path: string | null, size: bigint | null, options: DeletionOptions): Promise<void> {
  await publishBlobDeletions(storage, () => [[hash, path, size, toRfc3339()]], options);
}
export async function markBlobDeletions(storage: CloudStorage, entries: readonly BlobDeletion[], options: DeletionOptions): Promise<void> {
  if (entries.length === 0) return;
  await publishBlobDeletions(storage, () => entries, options);
}
async function publishAssetDeletions(storage: CloudStorage, entries: () => readonly AssetDeletion[], options: DeletionOptions): Promise<readonly AssetDeletion[]> {
  await validateRemoteFormat(storage, true, options);
  const remote = adaptTombstoneStorage(storage), { codec, deviceId, tombstones } = options;
  const manifest = await tombstones.downloadAssetTombstonesForDevice(remote, codec, deviceId);
  const additions = entries();
  if (!additions.length) return additions;
  // Suppress private keys from older clients. Turning off transfers must
  // not retract a valid deletion already published by this device.
  for (const key of Object.keys(manifest.entries)) if (!assetDeletionKey(key)) delete manifest.entries[key];
  for (const [key, size, deleted_at] of additions) manifest.entries[key] = { deleted_at, device_id: deviceId, size };
  manifest.entries = prune(manifest.entries, tombstones);
  // The event writer publishes in insertion order. Replacing an older
  // manifest in place would put its event ahead of newly queued files.
  const earlierMarkers = new Set<string>();
  for (const key of Object.keys(manifest.entries)) {
    const prefix = pluginPrefix(key);
    if (!prefix) continue;
    const marker = prefix + 'manifest.json';
    if (key === marker) earlierMarkers.add(key);
    else if (earlierMarkers.delete(marker)) {
      const entry = manifest.entries[marker]!;
      delete manifest.entries[marker];
      manifest.entries[marker] = entry;
    }
  }
  await tombstones.uploadAssetTombstones(remote, codec, deviceId, manifest);
  return additions;
}
export async function markAssetDeleted(storage: CloudStorage, key: string, size: bigint | null, options: DeletionOptions): Promise<void> {
  if (!assetDeletionKey(key, options)) return;
  await publishAssetDeletions(storage, () => assetDeletionKey(key, options) ? [[key, size, toRfc3339()]] : [], options);
}
export async function markAssetDeletions(storage: CloudStorage, entries: readonly AssetDeletion[], options: DeletionOptions): Promise<ReadonlySet<string>> {
  const select = (rows: readonly AssetDeletion[]) => {
    const pluginManifests = new Map<string, boolean>();
    return rows.filter(([key]) => assetDeletionKey(key, options, pluginManifests));
  };
  const enabled = select(entries);
  if (!enabled.length) return new Set();
  const sent = await publishAssetDeletions(storage, () => select(enabled), options);
  return new Set(sent.map(([key]) => key));
}
async function publishWorkspaceDeletions(storage: CloudStorage, entries: () => readonly WorkspaceDeletion[], options: DeletionOptions): Promise<void> {
  await validateRemoteFormat(storage, true, options);
  const remote = adaptTombstoneStorage(storage), { codec, deviceId, tombstones } = options;
  const manifest = await tombstones.downloadWorkspaceTombstonesForDevice(remote, codec, deviceId);
  // The queue stores the logical ID. The filename prefix is separate,
  // including for IDs generated as ws_<ULID>.
  for (const [id, deleted_at] of entries()) manifest.entries[`ws_${id}`] = { deleted_at, device_id: deviceId };
  manifest.entries = prune(manifest.entries, tombstones);
  await tombstones.uploadWorkspaceTombstones(remote, codec, deviceId, manifest);
}
export async function markWorkspaceDeleted(storage: CloudStorage, id: string, options: DeletionOptions): Promise<void> {
  await publishWorkspaceDeletions(storage, () => [[id, toRfc3339()]], options);
}
export async function markWorkspaceDeletions(storage: CloudStorage, entries: readonly WorkspaceDeletion[], options: DeletionOptions): Promise<void> {
  if (entries.length === 0) return;
  await publishWorkspaceDeletions(storage, () => entries, options);
}

/** File deletion application and watermark ordering, mod.rs:12654-12945. */
import { fs } from '../src/local-runtime.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { nowEpochNanos, toRfc3339, parseFlexibleTimestamp } from '../../../platform/time/index.ts';
import { ioMessage } from '../../../platform/paths/io-error.ts';
import { calculateFileHash, type CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage, type SyncStateStore } from '../../sync-support/api.ts';
import { blobHashesWithLocalRefs, trashOnlyBlobHashes } from '../repository/blob-file-refs.ts';
import type { EngineChange } from './change-payload.ts';
import { syncVfsBlobs, downloadBlobsManifest, type BlobSyncOptions } from './blob-sync.ts';
import { mobilePluginFileAllowed, syncAssetDirectories } from './asset-sync.ts';
import { scanAssets } from './asset-paths.ts';
import { isSyncedAssetKey, sanitizeAssetKey } from './asset-filenames.ts';
import { downloadAssetsManifest, validateAssetObjectKey, ASSET_LEGACY_PREFIX, type AssetSyncOptions } from './asset-manifest.ts';
import { assetDeletionsByPath, type AssetEntry } from './unsynced-classification.ts';
import { isPortableAssetEnabled } from './portable-assets.ts';
import { timestampAfter } from './workspace-manifest.ts';
import { saveConflictCopy, type FileSyncDirection, type FileTransferProgress } from './workspace-sync.ts';
import { ensureRemoteInstanceId } from './manifest-upload.ts';
import type { AsyncAssetTombstones, AsyncBlobTombstones } from './tombstone-needs.ts';
import { SyncError } from './errors.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export interface BlobTombstoneSyncOptions extends BlobSyncOptions {
  tombstones: AsyncBlobTombstones;
  localStorage: StorageService;
  openState(): SyncStateStore;
}
export interface AssetTombstoneSyncOptions extends AssetSyncOptions {
  tombstones: AsyncAssetTombstones;
  retainedNoteAssets?: () => ReadonlySet<string>;
  openState(): SyncStateStore;
}

function afterDeletion(deletedAt: string): string {
  const now = nowEpochNanos(), parsed = parseFlexibleTimestamp(deletedAt);
  const after = parsed === null ? now : parsed.epochNanos + 1_000_000n;
  return toRfc3339(after > now ? after : now);
}
export async function applyBlobDeletions(
  storage: CloudStorage, root: string, direction: FileSyncDirection, options: BlobTombstoneSyncOptions,
) {
  const instance = await ensureRemoteInstanceId(storage, options, options.openState), state = options.openState();
  const remote = adaptTombstoneStorage(storage), { tombstones, codec, logger } = options;
  const all = await tombstones.downloadBlobTombstones(remote, codec);
  const [deleted, advances] = await tombstones.downloadBlobTombstonesAfter(remote, codec, device => state.getTombstoneWatermark(instance, device, 'blobs'));
  for (const [hash, entry] of Object.entries(deleted.entries)) {
    const seen = all.entries[hash];
    if (!seen || timestampAfter(entry.deleted_at, seen.deleted_at)) all.entries[hash] = entry;
  }
  const cloud = await downloadBlobsManifest(storage, options, all);
  // Recheck references even when a previous download already applied the
  // watermark. A later upload still needs to supersede the old deletion.
  const missing = Object.keys(all.entries).filter(hash => !cloud.entries.has(hash));
  for (const hash of missing) tombstones.validateTombstoneTimestamp(all.entries[hash]!.deleted_at, `blob/${hash}`);
  const referenced = blobHashesWithLocalRefs(options.localStorage, root, missing);
  const resurrection = new Map<string, string>();
  for (const hash of referenced) {
    const entry = all.entries[hash]!;
    resurrection.set(hash, afterDeletion(entry.deleted_at));
    logger.warn(`[sync] 本地仍有引用，保留附件并在上传时更新清单: ${hash}`);
  }
  const effective = structuredClone(deleted);
  for (const hash of Object.keys(effective.entries)) {
    if (referenced.has(hash) || cloud.entries.has(hash)) delete effective.entries[hash];
    else effective.entries[hash] = all.entries[hash]!;
  }
  const excluded = new Set<string>();
  if (Object.keys(effective.entries).length) {
    // Use the same durable removal path as asset sync. In a Worker it preserves
    // open readers and invalidates the cached OPFS File only after rm succeeds.
    const applied = await tombstones.applyBlobTombstones(
      remote, effective, root, 'data_governance/blobs', direction !== 'Download', path => fs.rm(path),
    );
    for (const hash of applied) excluded.add(hash);
  }
  const acknowledge = () => {
    for (const advance of advances) state.setTombstoneWatermark(instance, advance.source_device_id, 'blobs', advance.last_applied_offset);
  };
  return { excluded, resurrection, cloud, acknowledge };
}

export async function syncBlobsWithTombstones(
  storage: CloudStorage, root: string, direction: FileSyncDirection, options: BlobTombstoneSyncOptions,
  progress?: FileTransferProgress | null, publishing: readonly EngineChange[] = [],
) {
  const { excluded, resurrection, cloud, acknowledge } = await applyBlobDeletions(storage, root, direction, options);
  // Protect local trash from a remote purge, but don't create a new cloud
  // copy when the corresponding recycle-bin row isn't being published.
  if (direction !== 'Download' && fs.existsSync(root) && fs.existsSync(options.localStorage.pathOf('vfs'))) {
    for (const hash of trashOnlyBlobHashes(options.localStorage.database('vfs'), publishing)) {
      excluded.add(hash);
      resurrection.delete(hash);
    }
  }
  const outcome = await syncVfsBlobs(storage, root, direction, options, progress, excluded, resurrection, cloud);
  if (!outcome.upload_failures.length && !outcome.download_failures.length) acknowledge();
  return outcome;
}

export async function applyAssetDeletions(
  storage: CloudStorage, active: string, app: string, direction: FileSyncDirection, options: AssetTombstoneSyncOptions,
) {
  const instance = await ensureRemoteInstanceId(storage, options, options.openState), state = options.openState();
  const previous = new Map<string, AssetEntry>();
  const remote = adaptTombstoneStorage(storage), { tombstones, codec, logger } = options;
  const [delta, advances] = await tombstones.downloadAssetTombstonesAfter(remote, codec, device => state.getTombstoneWatermark(instance, device, 'assets'));
  const all = await tombstones.downloadAssetTombstones(remote, codec);
  const changed = assetDeletionsByPath(delta.entries);
  const deleted = assetDeletionsByPath(all.entries, changed);
  for (const [key, entry] of Object.entries(deleted)) tombstones.validateTombstoneTimestamp(entry.deleted_at, `asset/${key}`);
  const cloud = await downloadAssetsManifest(storage, options, previous, deleted);
  const scanned = await scanAssets(active, app, options);
  const [local, conflicts, ambiguous] = scanned;
  const missingReferences: string[] = [];
  if (Object.keys(deleted).length > 0) {
    // A device can turn a directory back on after it has consumed the deletion
    // cursor. Reconcile its actual files against all retained tombstones, but
    // only reclaim remote objects for newly received deletions.
    const live = new Set<string>(), livePaths = new Set<string>();
    for (const [key, entry] of cloud.entries) {
      live.add(entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${key}`);
      livePaths.add(sanitizeAssetKey(key) ?? key);
    }
    const retired = new Map<string, [string, AssetEntry][]>();
    const retained = Object.keys(deleted).some(key => key.startsWith('active/notes_assets/'))
      ? options.retainedNoteAssets?.() : undefined;
    for (const [raw, entry] of previous) {
      const key = sanitizeAssetKey(raw) ?? raw;
      if (retained?.has(key)) live.add(entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${raw}`);
      const aliases = retired.get(key) ?? [];
      aliases.push([raw, entry]);
      retired.set(key, aliases);
    }
    const deletedObjects = new Set<string>();
    const allowed = options.mobile ? mobilePluginFileAllowed(local, ambiguous) : undefined;
    const removals = Object.entries(deleted);
    // Keep the manifest available for retry if removing a plugin file fails.
    if (allowed) removals.sort(([a], [b]) => Number(a.endsWith('/manifest.json')) - Number(b.endsWith('/manifest.json')));
    for (const [key, entry] of removals) {
      if (!isSyncedAssetKey(key) || sanitizeAssetKey(key) === null) {
        logger.warn(`[sync] 跳过同步资产目录之外的 asset tombstone: ${JSON.stringify(key)}`); continue;
      }
      if (!isPortableAssetEnabled(key, options) || (allowed && !allowed(key))) continue;
      // mergeAssetManifests has already removed all pre-deletion aliases.
      if (livePaths.has(key)) continue;
      if (ambiguous.has(key)) throw new SyncError(conflicts.join('；'));
      const file = local.get(key);
      const path = file?.path;
      const aliases = retired.get(key) ?? [];
      if (retained?.has(key)) {
        // An old writer may not know that a pinned revision still uses this
        // image. A download can recover the original object but must never
        // publish. An uploader with local bytes supersedes the deletion.
        if (file) {
          if (!timestampAfter(file.updated_at, entry.deleted_at)) file.updated_at = afterDeletion(entry.deleted_at);
        } else if (aliases.length && direction !== 'Upload') {
          for (const [raw, old] of aliases) cloud.entries.set(raw, old);
        } else if (!aliases.length) {
          missingReferences.push(`${key}: 笔记或保留的历史版本仍引用此附件，本机和云端均缺少原件`);
        }
        continue;
      }
      // The mobile scan restores the source mtime. OPFS stat alone reports the
      // download time and would revive a file whose deletion arrived later.
      if (file && (options.mobile
        ? timestampAfter(file.updated_at, entry.deleted_at)
        : await tombstones.pathModifiedAfter(file.path, entry.deleted_at))) {
        logger.info(`[sync] 跳过过期 asset tombstone，本地文件更新: ${key} deleted_at=${entry.deleted_at}`); continue;
      }
      if (direction !== 'Download' && Object.hasOwn(changed, key)) {
        const objects = aliases.length
          ? aliases.map(([raw, old]) => old.object_key ?? `${ASSET_LEGACY_PREFIX}/${raw}`)
          : [`${ASSET_LEGACY_PREFIX}/${key}`];
        for (const object of objects) {
          validateAssetObjectKey(object);
          if (live.has(object) || deletedObjects.has(object)) continue;
          deletedObjects.add(object);
          try { await storage.delete(object); }
          catch (error) { throw new SyncError(`Network error: 删除云端资产失败 ${object}: ${message(error)}`); }
        }
      }
      if (path && fs.existsSync(path)) {
        let matches = false;
        if (aliases.length) {
          try {
            const hash = (await calculateFileHash(path)).toLowerCase();
            matches = aliases.some(([, old]) => old.sha256.toLowerCase() === hash);
          } catch { matches = false; }
        }
        if (!matches) await saveConflictCopy(path, options.deviceId);
        // OPFS deletion is asynchronous. Do not acknowledge the tombstone
        // until the file has been removed from storage, including after restart.
        try { await fs.rm(path); }
        catch (error) { throw new SyncError(`IO error: ${ioMessage(error)}`); }
      }
      local.delete(key);
    }
  }
  const acknowledge = () => {
    for (const advance of advances) state.setTombstoneWatermark(instance, advance.source_device_id, 'assets', advance.last_applied_offset);
  };
  return { cloud, previous, scanned, missingReferences, acknowledge };
}

export async function syncAssetsWithTombstones(storage: CloudStorage, active: string, app: string, direction: FileSyncDirection, options: AssetTombstoneSyncOptions, progress?: FileTransferProgress | null) {
  const { cloud, previous, scanned, missingReferences, acknowledge } = await applyAssetDeletions(storage, active, app, direction, options);
  const outcome = await syncAssetDirectories(storage, active, app, direction, options, progress, new Set(), { cloud, previous, scanned });
  outcome.download_failures.push(...missingReferences);
  if (!outcome.upload_failures.length && !outcome.download_failures.length) acknowledge();
  return outcome;
}

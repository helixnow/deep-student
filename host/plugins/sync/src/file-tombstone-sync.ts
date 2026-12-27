/** File deletion application and watermark ordering, mod.rs:12654-12945. */
import { fs } from '../src/local-runtime.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import { nowEpochNanos, toRfc3339, parseFlexibleTimestamp } from '../../../platform/time/index.ts';
import { errnoCode, ioMessage } from '../../../platform/paths/io-error.ts';
import { calculateFileHash, cleanupStaleParts, type CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage, type AssetTombstoneDelta, type SyncStateStore, type TombstoneDeltaSources, type TombstoneWatermarkAdvance } from '../../sync-support/api.ts';
import { pendingDeletionKeys } from '../repository/deletion-queues.ts';
import { blobHashesWithLocalRefs, referencedBlobHashes, trashOnlyBlobHashes } from '../repository/blob-file-refs.ts';
import type { EngineChange } from './change-payload.ts';
import { syncVfsBlobs, downloadBlobsManifest, type BlobSyncOptions } from './blob-sync.ts';
import { checkPluginManifest, mobilePluginFileAllowed, syncAssetDirectories, type PluginManifestCheck } from './asset-sync.ts';
import { assetLocalPath, scanAssets, type AssetDownloads } from './asset-paths.ts';
import { decodeAssetKey, isSyncedAssetKey, sanitizeAssetKey } from './asset-filenames.ts';
import { downloadAssetsManifest, validateAssetObjectKey, ASSET_LEGACY_PREFIX, ASSET_OBJECT_PREFIX, type AssetSyncOptions } from './asset-manifest.ts';
import { assetDeletionsByPath, type AssetEntry } from './unsynced-classification.ts';
import { assetObjectIdentity, assetReferenceMatches, isPortableAssetEnabled, pluginPrefix } from './portable-assets.ts';
import { timestampAfter } from './workspace-manifest.ts';
import { saveConflictCopy, type FileSyncDirection, type FileTransferProgress } from './workspace-sync.ts';
import { ensureRemoteInstanceId } from './manifest-upload.ts';
import { hasUnappliedRemoteChanges } from './change-availability.ts';
import type { AsyncAssetTombstones, AsyncBlobTombstones } from './tombstone-needs.ts';
import { SyncError } from './errors.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export interface BlobTombstoneSyncOptions extends BlobSyncOptions {
  tombstones: AsyncBlobTombstones;
  localStorage: StorageService;
  openState(): SyncStateStore;
}
export interface AssetTombstoneSyncOptions extends AssetSyncOptions {
  localStorage?: StorageService;
  tombstones: AsyncAssetTombstones;
  retainedNoteAssets?: () => ReadonlySet<string>;
  openState(): SyncStateStore;
}

function afterDeletion(deletedAt: string): string {
  const now = nowEpochNanos(), parsed = parseFlexibleTimestamp(deletedAt);
  const after = parsed === null ? now : parsed.epochNanos + 1_000_000n;
  return toRfc3339(after > now ? after : now);
}
function acknowledgeFiles(
  state: SyncStateStore, instance: string, kind: 'blobs' | 'assets', delta: TombstoneDeltaSources,
  candidates: readonly TombstoneWatermarkAdvance[], pending: (key: string) => boolean, hasPending: boolean, holdLegacy = false,
) {
  // One timestamp covers the entire manifest, including equal timestamps and
  // writers hidden by the path merge. Events instead have a contiguous prefix.
  const blocked = new Set<string>();
  if (holdLegacy) blocked.add('legacy');
  for (const [source, keys] of delta.manifestSources ?? []) {
    if (keys.some(pending)) blocked.add(source);
  }
  const limits = new Map<string, bigint>();
  for (const event of delta.events ?? []) {
    const source = `event:${event.device_id}`;
    if (!limits.has(source) && pending(event.object_id)) limits.set(source, event.seq - 1n);
  }
  for (const { source_device_id: source, last_applied_offset: offset } of candidates) {
    if (blocked.has(source)) continue;
    if (hasPending && !(source.startsWith('event:') ? delta.events : delta.manifestSources)) continue;
    const limit = limits.get(source);
    const applied = limit !== undefined && limit < offset ? limit : offset;
    if (applied > 0n) state.setTombstoneWatermark(instance, source, kind, applied);
  }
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
  // Older download-only clients may already have acknowledged an event
  // whose writer failed before publishing its compatibility manifest.
  // Retry it on upload only while neither a live reference nor a newer
  // cloud manifest protects the same bytes.
  const effective = { entries: { ...all.entries }, updated_at: all.updated_at };
  for (const hash of Object.keys(effective.entries)) {
    if (referenced.has(hash) || cloud.entries.has(hash)
      || (direction === 'Download' && !Object.hasOwn(deleted.entries, hash))) delete effective.entries[hash];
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
    // Download removed only the local file. Keep each contributing source
    // pending until a write-capable pass can also reclaim the cloud object.
    const pending = (hash: string) => direction === 'Download' && excluded.has(hash);
    acknowledgeFiles(state, instance, 'blobs', deleted, advances, pending, direction === 'Download' && excluded.size > 0);
  };
  return { excluded, resurrection, cloud, acknowledge };
}

export async function syncBlobsWithTombstones(
  storage: CloudStorage, root: string, direction: FileSyncDirection, options: BlobTombstoneSyncOptions,
  progress?: FileTransferProgress | null, publishing: readonly EngineChange[] = [],
) {
  const { excluded, resurrection, cloud, acknowledge } = await applyBlobDeletions(storage, root, direction, options);
  if (direction !== 'Upload') {
    const queued = pendingDeletionKeys(options.localStorage, 'blob');
    if (queued.length) {
      const retained = referencedBlobHashes(options.localStorage.database('vfs'), queued);
      for (const hash of queued) if (!retained.has(hash)) excluded.add(hash);
    }
  }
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

/** Without an installed manifest, do not combine unrelated partial deletions
 * into an uninstall. Each contributing stream must cover the same package. */
function pendingUninstalls(delta: AssetTombstoneDelta, pending: ReadonlySet<string>) {
  const events = new Map<string, string[]>();
  for (const event of delta.events ?? []) {
    if (!pluginPrefix(event.object_id)) continue;
    const source = `event:${event.device_id}`;
    const keys = events.get(source) ?? [];
    keys.push(event.object_id);
    events.set(source, keys);
  }
  const packages = new Map<string, Set<string> | null>();
  for (const [writer, keys] of [...events, ...(delta.manifestSources ?? [])]) {
    // Timestamp manifests replay even after being acknowledged.
    if (!pending.has(writer)) continue;
    const source = new Map<string, Set<string>>();
    for (const key of keys) {
      const prefix = pluginPrefix(key);
      if (!prefix || !isPortableAssetEnabled(key)) continue;
      const members = source.get(prefix) ?? new Set<string>();
      members.add(key);
      source.set(prefix, members);
    }
    for (const [prefix, members] of source) {
      const prior = packages.get(prefix);
      const complete = members.size > 1 && members.has(prefix + 'manifest.json')
        && (prior === undefined || (prior !== null && members.size === prior.size && [...members].every(key => prior.has(key))));
      packages.set(prefix, complete ? members : null);
    }
  }
  return packages;
}

// The portable scan also skips managed, unreadable and partial installations.
// Only absence of the retired files can stand in for a completed local removal.
function absentPluginFile(active: string, app: string, key: string): boolean {
  const path = assetLocalPath(active, app, key);
  if (!path) return false;
  try { fs.lstatSync(path); return false; }
  catch (error) { return errnoCode(error) === 'ENOENT'; }
}

async function checkRetiredPlugin(
  storage: CloudStorage, codec: AssetSyncOptions['codec'], active: string, app: string,
  manifest: string, members: ReadonlySet<string>, previous: ReadonlyMap<string, AssetEntry>, live: ReadonlySet<string>,
): Promise<PluginManifestCheck> {
  const blocked: PluginManifestCheck = { approved: false, kind: 'missingEntry', reason: '无法确认插件已完整卸载，已保留云端文件。' };
  const objects = new Set<string>();
  for (const key of members) {
    const old = previous.get(key);
    if (!old || !absentPluginFile(active, app, key) || codec.encrypted !== (old.cipher_sha256 !== null)) return blocked;
    const legacy = `${ASSET_LEGACY_PREFIX}/${key}`, object = old.object_key ?? legacy;
    const digest = old.cipher_sha256 ?? old.sha256;
    if (object !== legacy && (!/^[a-f0-9]{64}$/u.test(digest) || object !== `${ASSET_OBJECT_PREFIX}/${digest}`)) return blocked;
    validateAssetObjectKey(object);
    if (!live.has(assetObjectIdentity(object))) objects.add(object);
  }
  const check = await checkPluginManifest(storage, codec, manifest, previous.get(manifest)!, false);
  if (check.approved) return check;
  // Another device may have finished cleanup. A missing manifest alone
  // cannot authorize deleting any remaining objects.
  if (check.kind !== 'damagedObject') return blocked;
  for (const object of objects) if (await storage.stat(object)) return blocked;
  return { approved: false };
}

export async function applyAssetDeletions(
  storage: CloudStorage, active: string, app: string, direction: FileSyncDirection, options: AssetTombstoneSyncOptions,
) {
  const instance = await ensureRemoteInstanceId(storage, options, options.openState), state = options.openState();
  const previous = new Map<string, AssetEntry>();
  const remote = adaptTombstoneStorage(storage), { tombstones, codec, logger } = options;
  const [delta, candidates] = await tombstones.downloadAssetTombstonesAfter(remote, codec, device => state.getTombstoneWatermark(instance, device, 'assets'));
  const all = await tombstones.downloadAssetTombstones(remote, codec);
  const changed = assetDeletionsByPath(delta.entries);
  const deleted = assetDeletionsByPath(all.entries, changed);
  // Keep excluded paths live during the merge. An ordinary file being
  // deleted may share its content-addressed object with one of them.
  for (const [key, entry] of Object.entries(deleted)) {
    if (!isPortableAssetEnabled(key, options)) { delete deleted[key]; continue; }
    tombstones.validateTombstoneTimestamp(entry.deleted_at, `asset/${key}`);
  }
  const live = new Set<string>();
  const reclaiming = direction !== 'Download' && Object.keys(changed).length > 0;
  const parts: AssetDownloads = new Map();
  const receipts = new Set<string>();
  const trackDownloads = Object.keys(deleted).length > 0;
  const scanned = await scanAssets(active, app, options, trackDownloads ? parts : undefined, trackDownloads ? receipts : undefined);
  const [local, conflicts, ambiguous] = scanned;
  const cloud = await downloadAssetsManifest(storage, options, previous, deleted, reclaiming ? { live, local } : undefined);
  const missingReferences: string[] = [];
  const deferred = new Set<string>();
  const pluginChecks = new Map<string, PluginManifestCheck>();
  if (Object.keys(deleted).length > 0) {
    // A device can turn a directory back on after it has consumed the deletion
    // cursor. Reconcile its actual files against all retained tombstones, but
    // only reclaim remote objects for newly received deletions.
    const livePaths = new Set<string>(), livePackages = new Set<string>();
    for (const [key, entry] of cloud.entries) {
      live.add(assetObjectIdentity(entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${key}`));
      const path = sanitizeAssetKey(key) ?? key;
      livePaths.add(path);
      const prefix = pluginPrefix(path);
      if (prefix && isPortableAssetEnabled(path)) livePackages.add(prefix);
    }
    const retired = new Map<string, [string, AssetEntry][]>();
    const remoteOnly = new Set<string>();
    const uninstalls = options.mobile || options.includePlugins === false || !candidates.length ? undefined
      : pendingUninstalls(delta, new Set(candidates.map(candidate => candidate.source_device_id)));
    const mobileAllowed = options.mobile ? mobilePluginFileAllowed(local, ambiguous) : undefined;
    // Deletions run before transfers. A cloud package marker or a locally
    // excluded package must protect the whole directory at this point too.
    const allowed = (key: string) => {
      if (remoteOnly.has(key)) return true;
      const prefix = pluginPrefix(key);
      if (!prefix) return true;
      const manifest = prefix + 'manifest.json';
      return !cloud.entries.has(prefix + 'package.json') && local.has(manifest) && !ambiguous.has(manifest)
        && (!mobileAllowed || mobileAllowed(key)) && pluginChecks.get(manifest)?.approved !== false;
    };
    // Check live manifests before reclamation. A document can share
    // the retired object's bytes. An uninstall retires the manifest itself.
    for (const key of Object.keys(deleted)) {
      const prefix = pluginPrefix(key);
      // Even a receiver without an installed plugin must not acknowledge a
      // deletion while the remote package cannot be identified.
      if (!prefix || livePaths.has(key) || cloud.entries.has(prefix + 'package.json')) continue;
      const manifest = prefix + 'manifest.json', entry = cloud.entries.get(manifest);
      if (pluginChecks.has(manifest)) continue;
      if (entry) {
        pluginChecks.set(manifest, await checkPluginManifest(storage, codec, manifest, entry, !!options.mobile));
      } else if (!Object.hasOwn(deleted, manifest) || livePackages.has(prefix)) {
        // A missing index entry is not an uninstall. Only an explicit marker
        // with no remaining package members can retire a missing manifest.
        pluginChecks.set(manifest, { approved: false, kind: 'missingEntry', reason: '云端插件清单条目缺失，已保留插件文件。' });
      } else if (!local.has(manifest) && uninstalls?.has(prefix)) {
        // A previous download may already have removed the local manifest.
        // Use only indexed, explicitly retired objects, never guessed paths.
        const members = uninstalls.get(prefix);
        if (direction === 'Download' || !members) { deferred.add(key); continue; }
        const check = await checkRetiredPlugin(storage, codec, active, app, manifest, members, previous, live);
        pluginChecks.set(manifest, check);
        if (check.approved) for (const path of members) remoteOnly.add(path);
      }
    }
    const noteKeys = Object.keys(deleted).filter(key => key.startsWith('active/notes_assets/'));
    // Upload can consume an older client's tombstones before pulling the note
    // history. Protect shared objects before processing any other deletion.
    const behind = direction === 'Upload' && noteKeys.some(key => !livePaths.has(key))
      && await hasUnappliedRemoteChanges(storage, options, state);
    const retained = noteKeys.length ? options.retainedNoteAssets?.() : undefined;
    if (behind) for (const key of noteKeys) {
      if (!livePaths.has(key) && !retained?.has(key)) deferred.add(key);
    }
    for (const [raw, entry] of previous) {
      const key = sanitizeAssetKey(raw) ?? raw;
      if (retained?.has(key) || deferred.has(key) || !allowed(key)) {
        live.add(assetObjectIdentity(entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${raw}`));
      }
      const aliases = retired.get(key) ?? [];
      aliases.push([raw, entry]);
      retired.set(key, aliases);
    }
    const deletedObjects = new Set<string>();
    const removals = Object.entries(deleted);
    // Keep the manifest available for retry if removing a plugin file fails.
    const pluginManifest = (key: string) => key.startsWith('app_data/plugins/') && key.endsWith('/manifest.json');
    removals.sort(([a], [b]) => Number(pluginManifest(a)) - Number(pluginManifest(b)));
    for (const [key, entry] of removals) {
      if (!isSyncedAssetKey(key) || sanitizeAssetKey(key) === null) {
        logger.warn(`[sync] 跳过同步资产目录之外的 asset tombstone: ${JSON.stringify(key)}`); continue;
      }
      if (!allowed(key)) continue;
      // mergeAssetManifests has already removed all pre-deletion aliases.
      if (livePaths.has(key)) continue;
      if (ambiguous.has(key)) throw new SyncError(conflicts.join('；'));
      const file = remoteOnly.has(key) ? undefined : local.get(key);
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
      if (behind && deferred.has(key)) {
        // Leave the old file on disk without publishing it as a new edit.
        local.delete(key);
        continue;
      }
      // A download removes the local copy only. The event may be the only
      // durable deletion if its writer failed to publish the manifest.
      if (direction === 'Download') deferred.add(key);
      else if (Object.hasOwn(changed, key)) {
        const objects = aliases.length
          ? aliases.map(([raw, old]) => old.object_key ?? `${ASSET_LEGACY_PREFIX}/${raw}`)
          : [`${ASSET_LEGACY_PREFIX}/${key}`];
        for (const object of objects) {
          validateAssetObjectKey(object);
          if (!assetReferenceMatches(key, object) || live.has(assetObjectIdentity(object)) || deletedObjects.has(object)) continue;
          deletedObjects.add(object);
          try {
            await storage.delete(object);
            if (remoteOnly.has(key) && await storage.stat(object)) throw new Error('删除后对象仍存在');
          }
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
      // Only reclaim regular files found by the local scan for this exact destination.
      // Never synthesize a deletion path from an untrusted remote filename.
      const group = parts.get(key);
      if (group !== null && receipts.size && !remoteOnly.has(key)) {
        // An earlier cleanup may have removed the prefix before failing to
        // unlink its receipt. Match only names observed in this local scan.
        const names = group ? [group.rawKey] : new Set([key, decodeAssetKey(key)]);
        for (const rawKey of names) {
          if (sanitizeAssetKey(rawKey) !== key) continue;
          const dest = assetLocalPath(active, app, rawKey);
          if (!dest || (path && path !== dest) || fs.existsSync(dest)) continue;
          try {
            await cleanupStaleParts(dest, null, file => (receipts.has(file) || !!group?.paths.includes(file))
              && assetLocalPath(active, app, rawKey) === dest && !fs.existsSync(dest), receipts);
          } catch (error) {
            if (errnoCode(error) !== 'ENOENT') throw new SyncError(`IO error: ${ioMessage(error)}`);
          }
        }
      }
      local.delete(key);
    }
  }
  const acknowledge = () => {
    // Package validation can finish during transfer, after the deletion scan.
    const held = new Set(options.deferredPluginManifests);
    for (const [manifest, check] of pluginChecks) if (check.reason) held.add(manifest);
    const pending = (raw: string) => {
      const key = sanitizeAssetKey(raw) ?? raw;
      return deferred.has(key) || (held.has(pluginPrefix(key) + 'manifest.json') && isPortableAssetEnabled(key));
    };
    acknowledgeFiles(state, instance, 'assets', delta, candidates, pending, !!(held.size || deferred.size), held.size > 0);
  };
  return { cloud, previous, scanned, pluginChecks, missingReferences, acknowledge };
}

export async function syncAssetsWithTombstones(storage: CloudStorage, active: string, app: string, direction: FileSyncDirection, options: AssetTombstoneSyncOptions, progress?: FileTransferProgress | null) {
  const { cloud, previous, scanned, pluginChecks, missingReferences, acknowledge } = await applyAssetDeletions(storage, active, app, direction, options);
  const excluded = new Set<string>();
  if (direction !== 'Upload') {
    for (const raw of pendingDeletionKeys(options.localStorage, 'asset')) {
      const key = sanitizeAssetKey(raw);
      if (key) excluded.add(key);
    }
    if (excluded.size) {
      for (const key of options.retainedNoteAssets?.() ?? []) excluded.delete(key);
    }
  }
  const outcome = await syncAssetDirectories(storage, active, app, direction, options, progress, excluded, { cloud, previous, scanned, pluginChecks });
  outcome.download_failures.push(...missingReferences);
  if (!outcome.upload_failures.length && !outcome.download_failures.length) acknowledge();
  return outcome;
}

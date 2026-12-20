/** Asset alias/conflict-aware file synchronization, mod.rs:11600-12123. */
import { fs } from '../src/local-runtime.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { isCloudRateLimited, type CloudStorage } from '../../sync-providers/api.ts';
import type { FileSyncOutcome } from './blob-sync.ts';
import type { AssetEntry, FileManifest } from './unsynced-classification.ts';
import type { FileSyncDirection, FileTransferProgress } from './workspace-sync.ts';
import { localFileWins, preferLocalFile, saveConflictCopy } from './workspace-sync.ts';
import { compareTimestamps } from './lww.ts';
import { compareFileText } from './workspace-manifest.ts';
import { scanAssets, assetLocalPath, type LocalAsset } from './asset-paths.ts';
import {
  ASSET_OBJECT_PREFIX, ASSET_LEGACY_PREFIX, downloadAssetsManifest, publishAssetManifest, validateAssetObjectKey, type AssetSyncOptions,
} from './asset-manifest.ts';
import { ensureFileUploadEncryptionPolicy, prepareFileUpload, putFileAndVerifySize, downloadFileObject } from './file-transfer.ts';
import {
  sanitizeAssetKey, legacySanitizedAssetKey, casefoldKey, localCaseConflictMessage, uploadCaseConflictMessage,
  downloadCaseConflictMessage, shadowedDivergentMessage, isSyncedAssetKey, isSyncTemporaryFile, FILENAME_CONFLICT_MARKER,
} from './asset-filenames.ts';
import { dbJsonEquals } from '../../../platform/util/lossless-json.ts';
import { SyncError } from './errors.ts';
import { isPortableAssetEnabled, supportsMobilePlugin } from './portable-assets.ts';
import { mediaConflict } from '../repository/anki-media.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const increment = (value: bigint) => value === 18446744073709551615n ? value : value + 1n;
function equal(a: AssetEntry, b: AssetEntry | undefined): boolean { return dbJsonEquals({ ...a }, b ? { ...b } : undefined); }
function clone(manifest: FileManifest<AssetEntry>): FileManifest<AssetEntry> {
  return { entries: new Map([...manifest.entries].map(([key, entry]) => [key, { ...entry }])), updated_at: manifest.updated_at };
}

/** Read the local manifests once, before applying any deletion to their directories.
 * A missing, ambiguous or unsupported manifest cannot authorize a removal. */
export function mobilePluginFileAllowed(local: ReadonlyMap<string, LocalAsset>, ambiguous: ReadonlySet<string>): (key: string) => boolean {
  const approved = new Set<string>();
  for (const [key, file] of local) {
    const match = /^app_data\/plugins\/([^/]+)\/manifest\.json$/u.exec(key);
    if (!match || ambiguous.has(key)) continue;
    const text = new TextDecoder().decode(fs.readFileSync(file.path));
    let manifest: Record<string, unknown>;
    try { manifest = JSON.parse(text); }
    catch { continue; }
    if (manifest && supportsMobilePlugin(manifest)) approved.add(match[1]!);
  }
  return key => !key.startsWith('app_data/plugins/') || approved.has(key.split('/')[2]!);
}

/** Keep read-only diagnostics and transfers aligned with the mobile plugin allowlist. */
export async function filterMobileAssetKeys(
  storage: CloudStorage, codec: AssetSyncOptions['codec'], cloud: FileManifest<AssetEntry>, canonicalToCloud: Map<string, string>,
): Promise<void> {
  const approved = new Set<string>();
  for (const [canonical, key] of canonicalToCloud) {
    if (!/^app_data\/plugins\/[^/]+\/manifest\.json$/u.test(canonical)) continue;
    const entry = cloud.entries.get(key)!;
    const object = entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${key}`;
    validateAssetObjectKey(object);
    const bytes = await storage.get(object);
    if (!bytes || (entry.cipher_sha256 !== null && sha256HexSync(bytes) !== entry.cipher_sha256)) {
      throw new SyncError('Database error: 云端插件清单缺失或密文校验失败，未应用插件文件：' + canonical);
    }
    const plain = await codec.decode(bytes);
    if ((entry.size > 0n && BigInt(plain.byteLength) !== entry.size) || sha256HexSync(plain) !== entry.sha256) {
      throw new SyncError('Database error: 云端插件清单内容与同步记录不符，未应用插件文件：' + canonical);
    }
    const manifest = JSON.parse(new TextDecoder().decode(plain));
    if (manifest && supportsMobilePlugin(manifest)) approved.add(canonical.slice(0, -'manifest.json'.length));
  }
  for (const key of canonicalToCloud.keys()) if (key.startsWith('app_data/plugins/') && ![...approved].some(prefix => key.startsWith(prefix))) canonicalToCloud.delete(key);
}

/** A first download may have stopped before writing manifest.json. Its files
 * must already match the source. The portable scan omits native binaries and
 * consent files, so check the directory itself before adopting a partial tree. */
function canResumePluginDownload(dir: string, matches: ReadonlySet<string>): boolean {
  if (!fs.existsSync(dir)) return true;
  const meta = fs.lstatSync(dir);
  if (meta.isSymbolicLink() || !meta.isDirectory()) return false;
  return fs.readdirSync(dir).every(name => {
    const path = join(dir, name), stat = fs.lstatSync(path);
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) return canResumePluginDownload(path, matches);
    return stat.isFile() && (isSyncTemporaryFile(name) || matches.has(path));
  });
}

function isolateMobilePlugins(
  active: string, app: string, direction: FileSyncDirection, cloud: FileManifest<AssetEntry>, canonicalToCloud: Map<string, string>,
  roots: Map<string, string[]>, local: Map<string, LocalAsset>, ambiguous: ReadonlySet<string>, outcome: FileSyncOutcome,
): void {
  const allowed = mobilePluginFileAllowed(local, ambiguous), blocked = new Set<string>();
  for (const [prefix, remoteKeys] of roots) {
    const manifest = prefix + 'manifest.json';
    const sourceAllowed = canonicalToCloud.has(manifest), localAllowed = allowed(manifest);
    if (sourceAllowed === localAllowed) continue;
    const matches = new Set<string>();
    for (const raw of remoteKeys) {
      const key = sanitizeAssetKey(raw)!, file = local.get(key), entry = cloud.entries.get(raw)!;
      if (file && !ambiguous.has(key) && file.sha256 === entry.sha256 && file.size === entry.size) matches.add(file.path);
    }
    if (sourceAllowed) {
      const dest = assetLocalPath(active, app, manifest);
      if (!local.has(manifest) && dest && canResumePluginDownload(dirname(dest), matches)) continue;
      if (direction !== 'Upload') outcome.download_failures.push(FILENAME_CONFLICT_MARKER + ' ' + prefix +
        '：本机同名插件不兼容或目录中有未确认的文件。已保留两边内容，请先备份并移走本机冲突目录后再同步。');
    } else {
      // A partial first upload has no manifest and no divergent remote file.
      if (matches.size === remoteKeys.length && !remoteKeys.some(key => sanitizeAssetKey(key) === manifest)) continue;
      if (direction !== 'Download') outcome.upload_failures.push(FILENAME_CONFLICT_MARKER + ' ' + prefix +
        '：云端同名插件不兼容或未完整上传。已保留两边内容，请在来源设备确认插件目录后再同步。');
    }
    blocked.add(prefix);
  }
  for (const key of local.keys()) if (!allowed(key) || blocked.has(pluginPrefix(key))) local.delete(key);
  for (const key of canonicalToCloud.keys()) if (blocked.has(pluginPrefix(key))) canonicalToCloud.delete(key);
}
function pluginPrefix(key: string): string {
  return /^app_data\/plugins\/[^/]+\//u.exec(key)?.[0] ?? '';
}

export async function syncAssetDirectories(
  storage: CloudStorage, active: string, app: string, direction: FileSyncDirection, options: AssetSyncOptions,
  progress?: FileTransferProgress | null, excluded: ReadonlySet<string> = new Set(),
  loaded?: { cloud: FileManifest<AssetEntry>; previous: Map<string, AssetEntry>; scanned?: Awaited<ReturnType<typeof scanAssets>> },
): Promise<FileSyncOutcome> {
  const previous = loaded?.previous ?? new Map<string, AssetEntry>();
  const cloud = loaded?.cloud ?? await downloadAssetsManifest(storage, options, previous);
  for (const key of excluded) cloud.entries.delete(key);
  const [local, scanConflicts, ambiguous] = loaded?.scanned ?? await scanAssets(active, app, options);
  const canonicalToCloud = new Map<string, string>(), shadowed: [string, string][] = [];
  const pluginRoots = new Map<string, string[]>();
  for (const key of [...cloud.entries.keys()].sort(compareFileText)) {
    const canonical = sanitizeAssetKey(key);
    if (canonical === null) throw new SyncError(`Database error: 拒绝非法、损坏或超长资产键，未推进文件同步: ${JSON.stringify(key)}`);
    // RUST-FIX(RF-W32-asset-top-allowlist): Rust downloads any cloud key (mod.rs:11962), overwriting e.g. active/databases/vfs.db; such entries are left in the manifest untouched.
    if (!isSyncedAssetKey(canonical)) { options.logger.warn(`[sync] 跳过同步资产目录之外的云端条目: ${JSON.stringify(key)}`); continue; }
    const prefix = options.mobile && options.includePlugins !== false && pluginPrefix(canonical);
    if (prefix) {
      const members = pluginRoots.get(prefix) ?? [];
      members.push(key); pluginRoots.set(prefix, members);
    }
    if (!isPortableAssetEnabled(canonical, options)) continue;
    const existing = canonicalToCloud.get(canonical);
    if (existing === undefined) canonicalToCloud.set(canonical, key);
    else if (key === canonical && existing !== canonical) { shadowed.push([existing, key]); canonicalToCloud.set(canonical, key); }
    else shadowed.push([key, existing]);
  }
  const cloudCasefold = new Map<string, string>();
  for (const key of [...canonicalToCloud.keys()].sort(compareFileText)) if (!cloudCasefold.has(casefoldKey(key))) cloudCasefold.set(casefoldKey(key), key);
  const next = clone(cloud), migrated = new Map<string, string>();
  const outcome: FileSyncOutcome = { uploaded: 0, downloaded: 0, upload_failures: [], download_failures: [] };
  const { codec, logger } = options;
  if (options.mobile) {
    await filterMobileAssetKeys(storage, codec, cloud, canonicalToCloud);
    isolateMobilePlugins(active, app, direction, cloud, canonicalToCloud, pluginRoots, local, ambiguous, outcome);
  }
  const legacyCandidates = new Map<string, string[]>();
  for (const key of local.keys()) {
    const legacy = legacySanitizedAssetKey(key);
    if (legacy !== null && legacy !== key && !canonicalToCloud.has(key) && !local.has(legacy) && cloud.entries.has(legacy)
      && (!options.mobile || !pluginPrefix(legacy) || canonicalToCloud.has(legacy))) {
      const candidates = legacyCandidates.get(legacy) ?? []; candidates.push(key); legacyCandidates.set(legacy, candidates);
    }
  }
  const legacyOwners = new Map<string, string>();
  for (const [legacy, candidates] of legacyCandidates) {
    candidates.sort(compareFileText);
    if (candidates.length === 1) legacyOwners.set(candidates[0]!, legacy);
    else {
      const entry = cloud.entries.get(legacy)!;
      const matches = candidates.filter(key => local.get(key)!.sha256 === entry.sha256 && local.get(key)!.size === entry.size);
      if (matches.length === 1) legacyOwners.set(matches[0]!, legacy);
    }
  }
  if (direction !== 'Download') {
    await ensureFileUploadEncryptionPolicy(storage, codec.encrypted);
    outcome.upload_failures.push(...scanConflicts);
    const groups = new Map<string, string[]>(), losers = new Map<string, string>();
    for (const key of local.keys()) { const group = groups.get(casefoldKey(key)) ?? []; group.push(key); groups.set(casefoldKey(key), group); }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort(compareFileText); const winner = group.find(key => canonicalToCloud.has(key)) ?? group[0]!;
      for (const key of group) if (key !== winner) losers.set(key, winner);
    }
    for (const key of [...local.keys()].sort(compareFileText)) {
      const file = local.get(key)!, winner = losers.get(key);
      if (winner !== undefined) { outcome.upload_failures.push(localCaseConflictMessage(key, winner)); continue; }
      const alias = cloud.entries.has(key) ? key : canonicalToCloud.get(key) ?? legacyOwners.get(key);
      if (alias === undefined) {
        const occupied = cloudCasefold.get(casefoldKey(key));
        if (occupied !== undefined && occupied !== key) { outcome.upload_failures.push(uploadCaseConflictMessage(key, occupied)); continue; }
      }
      const entry = alias === undefined ? undefined : cloud.entries.get(alias);
      const unchanged = entry && entry.sha256 === file.sha256 && entry.size === file.size;
      if (entry && !unchanged && key.startsWith('active/anki_media/')) {
        outcome.upload_failures.push(mediaConflict(key));
        continue;
      }
      if (entry && !(unchanged ? codec.encrypted && entry.cipher_sha256 === null :
        preferLocalFile(file, entry, options.deviceId, cloud.supersededAtSameTime?.get(alias ?? key)))) continue;
      let upload;
      try { upload = await prepareFileUpload(file.path, file.sha256, file.size, codec); }
      catch (error) { logger.warn(`[sync] 资产上传准备失败（跳过）: ${key}: ${message(error)}`); outcome.upload_failures.push(key); continue; }
      // Encryption uses a random nonce. Address the actual uploaded bytes so
      // identical plaintext files cannot overwrite one another's ciphertext.
      const object = `${ASSET_OBJECT_PREFIX}/${upload.sha256}`;
      try {
        await putFileAndVerifySize(storage, object, upload.path, upload.size,
          progress ? (done, total) => progress(`资产文件 ${key}`, done, total) : null, '资产文件', options.isCancelled, logger, upload.sha256);
        next.entries.set(key, {
          sha256: file.sha256, size: file.size, updated_at: file.updated_at, object_key: object,
          base_sha256: entry?.sha256 ?? null, revision: increment(entry?.revision ?? previous.get(key)?.revision ?? 0n),
          device_id: options.deviceId, cipher_sha256: codec.encrypted ? upload.sha256 : null, cipher_size: codec.encrypted ? upload.size : null,
        });
        if (alias !== undefined && alias !== key) { next.entries.delete(alias); migrated.set(key, alias); }
        outcome.uploaded++;
      } catch (error) {
        if (isCloudRateLimited(message(error))) throw error;
        logger.warn(`[sync] 资产上传失败（跳过）: ${key}: ${message(error)}`); outcome.upload_failures.push(key);
      } finally { await upload.dispose(); }
    }
  }
  if (direction !== 'Upload') {
    const slots = new Map<string, string>();
    for (const key of [...local.keys()].sort(compareFileText)) if (!slots.has(casefoldKey(key))) slots.set(casefoldKey(key), key);
    for (const canonical of [...canonicalToCloud.keys()].sort(compareFileText)) {
      const key = canonicalToCloud.get(canonical)!, entry = cloud.entries.get(key)!;
      const owner = [...legacyOwners].find(([, legacy]) => legacy === canonical)?.[0];
      const file = local.get(canonical) ?? (owner === undefined ? undefined : local.get(owner));
      if (file && canonical.startsWith('active/anki_media/') && file.sha256 !== entry.sha256) {
        outcome.download_failures.push(mediaConflict(canonical));
        continue;
      }
      if (file && ((file.sha256 === entry.sha256 && file.size === entry.size) ||
        preferLocalFile(file, entry, options.deviceId, cloud.supersededAtSameTime?.get(key)))) continue;
      let dest;
      if (file) dest = file.path;
      else {
        const occupied = slots.get(casefoldKey(canonical));
        if (occupied !== undefined && occupied !== canonical) { outcome.download_failures.push(downloadCaseConflictMessage(key, occupied)); continue; }
        dest = assetLocalPath(active, app, canonical);
        if (dest === null) {
          logger.warn(`[sync] 资产路径不可安全写入: ${key}`);
          outcome.download_failures.push(key);
          continue;
        }
      }
      try { fs.mkdirSync(dirname(dest), { recursive: true }); }
      catch { // boundary-allow empty-catch: mod.rs:11962 ignores create_dir_all and leaves failure reporting to the download.
      }
      const object = entry.object_key ?? `${ASSET_LEGACY_PREFIX}/${key}`; validateAssetObjectKey(object);
      try {
        await downloadFileObject(storage, object, dest, entry.sha256, entry.cipher_sha256, codec, options.isCancelled,
          progress ? (done, total) => progress(`资产文件 ${key}`, done, total) : null, `资产文件 ${key}`, entry.size,
          () => saveConflictCopy(dest, options.deviceId), entry.updated_at);
        outcome.downloaded++; slots.set(casefoldKey(canonical), canonical);
      } catch (error) {
        if (isCloudRateLimited(message(error))) throw error;
        logger.warn(`[sync] 资产下载失败（跳过）: ${key}: ${message(error)}`); outcome.download_failures.push(key);
      }
    }
    for (const [hidden, kept] of shadowed) {
      const a = cloud.entries.get(hidden)!, b = cloud.entries.get(kept)!;
      if (a.sha256 !== b.sha256 && localFileWins(a.updated_at, b.updated_at, a.sha256, b.sha256)) outcome.download_failures.push(shadowedDivergentMessage(hidden, kept));
    }
  }
  const same = next.entries.size === cloud.entries.size && [...next.entries].every(([key, entry]) => equal(entry, cloud.entries.get(key)));
  if (direction !== 'Download' && !same) {
    const merged = await downloadAssetsManifest(storage, options);
    const failedMigrations = new Set<string>();
    for (const [key, entry] of next.entries) {
      if (equal(entry, cloud.entries.get(key))) continue;
      const counterpart = merged.entries.has(key) ? key : migrated.get(key) ?? key;
      const theirs = merged.entries.get(counterpart);
      const matches = theirs ? entry.base_sha256 === theirs.sha256 && (theirs.revision === 0n || entry.revision === increment(theirs.revision)) : entry.base_sha256 == null;
      if (!matches) {
        const file = local.get(key); if (file) await saveConflictCopy(file.path, options.deviceId);
        const alias = migrated.get(key); if (alias !== undefined) failedMigrations.add(alias);
        outcome.upload_failures.push(`${key}: 云端 base hash/revision 已变化，本地资产保留为冲突副本`); continue;
      }
      const newer = theirs && compareTimestamps(theirs.updated_at, entry.updated_at) > 0;
      const upgrades = entry.cipher_sha256 !== null && theirs?.cipher_sha256 === null;
      if (!newer || upgrades) merged.entries.set(key, { ...entry });
      else { const alias = migrated.get(key); if (alias !== undefined) failedMigrations.add(alias); }
    }
    for (const key of cloud.entries.keys()) if (!next.entries.has(key) && !failedMigrations.has(key)) merged.entries.delete(key);
    merged.updated_at = toRfc3339(); await publishAssetManifest(storage, merged, options);
  }
  return outcome;
}

/** commands_sync.rs:5395-5441,5813-5908. Read-only aggregation; no cursor acknowledgement. */
import { join } from '../../../platform/util/path.ts';
import { CommandError } from '../../../kernel/api.ts';
import { nowEpochNanos, toRfc3339Opts } from '../../../platform/time/index.ts';
import { calculateFileHash, type CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage } from '../../sync-support/api.ts';
import type { UnsyncedItemKind } from '../../../../contracts/ipc/generated/L20-sync.ts';
import type { AsyncTombstoneReader } from './tombstone-needs.ts';
import type { FilePayloadCodec, PayloadCodec } from './payload.ts';
import type { PortableAssetOptions } from './portable-assets.ts';
import { filterPluginAssetKeys } from './asset-sync.ts';
import { assetLocalPath } from './asset-paths.ts';
import { decodeAssetKey, sanitizeAssetKey } from './asset-filenames.ts';
import { downloadWorkspacesManifest, type WorkspaceManifestOptions } from './workspace-manifest.ts';
import { validateWorkspaceId } from './workspace-sync.ts';
import { fs } from './local-runtime.ts';
import { parseBlobManifest, parseAssetManifest } from './file-manifest.ts';
import {
  mergeBlobManifests, mergeAssetManifests, classifyBlobs, classifyAssets, type UnsyncedItem,
} from './unsynced-classification.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const kindOrder: Record<UnsyncedItemKind, number> = {
  downloadPending: 0, legacyPlaintext: 1, caseConflict: 2, sanitizedNameConflict: 3, invalidKey: 4,
};

export async function fetchUnsyncedManifests<T>(
  storage: CloudStorage, codec: PayloadCodec, legacyKey: string, prefix: string, label: string,
  parse: (bytes: Uint8Array) => T,
): Promise<T[]> {
  const manifests: T[] = [];
  let bytes;
  try { bytes = await storage.get(legacyKey); }
  catch (error) { throw new CommandError(`获取旧${label}清单失败: ${message(error)}`); }
  if (bytes !== null) {
    let decoded;
    try { decoded = await codec.decode(bytes); }
    catch (error) { throw new CommandError(`旧${label}清单无法解密（请检查加密密码）: ${message(error)}`); }
    try { manifests.push(parse(decoded)); }
    catch (error) { throw new CommandError(`旧${label}清单损坏: ${message(error)}`); }
  }
  let listed;
  try { listed = await storage.listOutcome(prefix); }
  catch (error) { throw new CommandError(`列举${label}清单失败: ${message(error)}`); }
  if (listed.truncated) throw new CommandError(`${label}清单列表被截断，无法给出可信的未同步清单`);
  for (const file of listed.files) {
    if (!file.key.endsWith('.json')) continue;
    try { bytes = await storage.get(file.key); }
    catch (error) { throw new CommandError(`读取${label}清单 ${file.key} 失败: ${message(error)}`); }
    if (bytes === null) throw new CommandError(`已列举的${label}清单消失: ${file.key}`);
    let decoded;
    try { decoded = await codec.decode(bytes); }
    catch (error) { throw new CommandError(`${label}清单 ${file.key} 无法解密: ${message(error)}`); }
    try { manifests.push(parse(decoded)); }
    catch (error) { throw new CommandError(`${label}清单 ${file.key} 损坏: ${message(error)}`); }
  }
  return manifests;
}

export interface UnsyncedItemsOptions extends PortableAssetOptions {
  activeDir: string;
  appDataDir: string;
  codec: FilePayloadCodec;
  encryptionEnabled: boolean;
  tombstones: AsyncTombstoneReader;
  workspace?: WorkspaceManifestOptions;
  retainedNoteAssets?: () => ReadonlySet<string>;
}

async function inspectWorkspaces(storage: CloudStorage, activeDir: string, options: WorkspaceManifestOptions): Promise<UnsyncedItem[]> {
  const items: UnsyncedItem[] = [];
  const root = join(activeDir, 'workspaces');
  const manifest = await downloadWorkspacesManifest(storage, options);
  for (const [key, entry] of manifest.entries) {
    const base = { scope: 'workspace', key, counterpart: null, size: entry.size };
    try { validateWorkspaceId(key); }
    catch { items.push({ ...base, kind: 'invalidKey', detail: '云端工作区标识非法，无法安全写入' }); continue; }
    const path = join(root, `${key}.db`);
    let detail = '云端工作区尚未下载到本设备。';
    try {
      if ((fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) || (fs.existsSync(path) && !fs.lstatSync(path).isFile())) {
        items.push({ ...base, kind: 'invalidKey', detail: '本地工作区路径不安全，已拒绝写入' });
        continue;
      }
      if (fs.existsSync(path)) {
        // Never open SQLite or checkpoint while inspecting. An active WAL
        // changes the logical state, so a raw database comparison is unsafe.
        if (fs.existsSync(path + '-wal') && fs.lstatSync(path + '-wal').size > 0) continue;
        if (fs.statBigSync(path).size === 0n) {
          detail = '本地工作区数据库为空，请先保留副本，再核对云端工作区。';
        } else {
          const hash = await calculateFileHash(path);
          // VACUUM INTO can change the on-disk representation and size.
          if (hash === entry.source_sha256 || hash === entry.sha256) continue;
          detail = '本地工作区与云端快照内容不同，可能有未同步的编辑。请先备份再同步。';
        }
      }
    } catch { detail = '无法读取本地工作区，请检查文件权限。'; }
    items.push(options.codec.encrypted && entry.cipher_sha256 === null
      ? { ...base, kind: 'legacyPlaintext', detail: '云端工作区是明文遗留对象，请先在持有原件的设备上启用同一加密密码并上传。' }
      : { ...base, kind: 'downloadPending', detail });
  }
  return items;
}

/** Registered through syncSupport's asynchronous tombstone decoding.
 * bigint sizes are preserved here and converted only at the command's IPC response boundary.
 */
export async function collectUnsyncedItems(storage: CloudStorage, options: UnsyncedItemsOptions) {
  const { codec, tombstones } = options;
  const blobsManifests = await fetchUnsyncedManifests(storage, codec,
    'data_governance/blobs_manifest.json', 'data_governance/file_manifests/blobs', ' blob ', parseBlobManifest);
  let deletedBlobs;
  try { deletedBlobs = await tombstones.downloadBlobTombstones(adaptTombstoneStorage(storage), codec); }
  catch (error) { throw new CommandError(`获取 blob tombstone 失败: ${message(error)}`); }
  const blobs = mergeBlobManifests(blobsManifests, deletedBlobs.entries);
  const assetsManifests = await fetchUnsyncedManifests(storage, codec,
    'data_governance/assets_manifest.json', 'data_governance/file_manifests/assets', '资产', parseAssetManifest);
  let deletedAssets;
  try { deletedAssets = await tombstones.downloadAssetTombstones(adaptTombstoneStorage(storage), codec); }
  catch (error) { throw new CommandError(`获取资产 tombstone 失败: ${message(error)}`); }
  const assets = mergeAssetManifests(assetsManifests, deletedAssets.entries);
  const unavailablePlugins: UnsyncedItem[] = [];
  const items = [
    ...await classifyBlobs(blobs, join(options.activeDir, 'vfs_blobs'), options.encryptionEnabled),
    ...await classifyAssets(assets, options.activeDir, options.appDataDir, options.encryptionEnabled, options,
      index => filterPluginAssetKeys(storage, codec, assets, index, !!options.mobile, (key, detail) => {
        unavailablePlugins.push({ scope: 'asset', key, kind: 'downloadPending', counterpart: null, size: null, detail });
      })),
    ...unavailablePlugins,
    ...options.workspace ? await inspectWorkspaces(storage, options.activeDir, options.workspace) : [],
  ];
  // A tombstone may hide the only cloud entry while a local or imported
  // revision still needs the original. A normal manifest walk misses it.
  const retained = options.retainedNoteAssets?.();
  if (retained?.size) {
    const live = new Set([...assets.entries.keys()].map(sanitizeAssetKey));
    for (const key of retained) {
      if (live.has(key)) continue;
      const exists = [key, decodeAssetKey(key)].some(candidate => {
        const path = assetLocalPath(options.activeDir, options.appDataDir, candidate);
        return path !== null && fs.existsSync(path) && fs.lstatSync(path).isFile();
      });
      if (!exists) items.push({
        scope: 'asset', key, counterpart: null, size: null, kind: 'downloadPending',
        detail: '笔记或保留的历史仍引用此附件，但本机和云端清单都缺少原件。请在仍有原件的设备上传，或从备份恢复。',
      });
    }
  }
  items.sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || compareUtf8(a.key, b.key));
  return {
    items: items.slice(0, 500).map(({ counterpart, size, ...item }) => ({
      ...item, ...(counterpart === null ? {} : { counterpart }), ...(size === null ? {} : { size }),
    })),
    itemsTruncated: items.length > 500, totalUnsynced: items.length,
    blobEntriesTotal: blobs.entries.size, assetEntriesTotal: assets.entries.size,
    encryptionEnabled: options.encryptionEnabled,
    generatedAt: toRfc3339Opts(nowEpochNanos(), 'AutoSi', true),
  };
}

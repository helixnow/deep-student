/** commands_sync.rs:5377-5805: file manifest selection and read-only diagnostics. */
import { fs } from '../src/local-runtime.ts';
import { join, relative, sep } from '../../../platform/util/path.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import { parseFlexibleTimestampSqlite } from '../../../platform/time/index.ts';
import { compareLwwTimestamps, compareTimestamps } from './lww.ts';
import type { UnsyncedItemKind } from '../../../../contracts/ipc/generated/L20-sync.ts';
import { sanitizeAssetKey, casefoldKey, decodeAssetKey, isSyncedAssetKey } from './asset-filenames.ts';
import { assetLocalPath } from './asset-paths.ts';
import { assetReferenceMatches, isPortableAssetEnabled, type PortableAssetOptions } from './portable-assets.ts';
import { blobRelativePathProblem } from './file-manifest.ts';
import { calculateFileHash } from '../../sync-providers/api.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';

export interface BlobEntry {
  relative_path: string;
  size: bigint;
  updated_at: string;
  cipher_sha256: string | null;
  cipher_size?: bigint | null;
}
export interface AssetEntry {
  sha256: string;
  size: bigint;
  updated_at: string;
  revision: bigint;
  cipher_sha256: string | null;
  cipher_size?: bigint | null;
  object_key?: string | null;
  base_sha256?: string | null;
  device_id?: string | null;
}
export interface FileManifest<T> {
  entries: Map<string, T>;
  updated_at: string;
  /** Read-time only. Old snapshots can have the same mtime as their successor. */
  supersededAtSameTime?: Map<string, Set<string>>;
}
export interface UnsyncedItem {
  kind: UnsyncedItemKind; scope: string; key: string; counterpart: string | null; size: bigint | null; detail: string;
}
const compare = (left: string, right: string): number => compareUtf8(left, right);

export function unsyncedTimestampAfter(candidate: string, reference: string): boolean {
  if (rustTrim(candidate) === '' || rustTrim(reference) === '') return false;
  const a = parseFlexibleTimestampSqlite(candidate); const b = parseFlexibleTimestampSqlite(reference);
  return a !== null && b !== null ? a.epochNanos > b.epochNanos : compare(candidate, reference) > 0;
}

type Deletions = Readonly<Record<string, { deleted_at: string }>>;

/** A recreated name may start at revision 1. Only compare revisions from the
 * same side of the deletion. Keep the previous winner for cleanup, never for
 * publication or download. */
export function mergeFileManifests<T extends {
  updated_at: string; revision?: bigint; sha256?: string; source_sha256?: string | null;
}>(
  manifests: readonly FileManifest<T>[],
  newer: (incoming: T, current: T) => boolean,
  deleted?: Deletions,
  previous?: Map<string, T>,
  deletionKey?: (key: string) => string | null,
): FileManifest<T> {
  const merged: FileManifest<T> = { entries: new Map(), updated_at: '' };
  for (const manifest of manifests) {
    if (compare(manifest.updated_at, merged.updated_at) > 0) merged.updated_at = manifest.updated_at;
    for (const [key, incoming] of manifest.entries) {
      const alias = deleted && deletionKey ? deletionKey(key) ?? key : key;
      const deletion = deleted && Object.hasOwn(deleted, alias) ? deleted[alias] : undefined;
      const target = deletion && !unsyncedTimestampAfter(incoming.updated_at, deletion.deleted_at)
        ? previous : merged.entries;
      if (!target) continue;
      const current = target.get(key);
      if (current === undefined || newer(incoming, current)) target.set(key, { ...incoming });
    }
  }
  // Use the manifests already fetched. VACUUM INTO changes the SQLite bytes,
  // so an earlier receiver may hold the snapshot hash, not the source hash in
  // the successor's base_sha256. The files can also be several revisions apart.
  if (manifests.length > 1) for (const manifest of manifests) {
    for (const [key, old] of manifest.entries) {
      if (old.revision === undefined || !old.sha256) continue;
      const current = merged.entries.get(key);
      if (!current?.revision || old.revision >= current.revision ||
          compareTimestamps(old.updated_at, current.updated_at) !== 0) continue;
      const versions = merged.supersededAtSameTime ??= new Map();
      const hashes = versions.get(key) ?? new Set<string>();
      hashes.add(old.sha256);
      if (old.source_sha256) hashes.add(old.source_sha256);
      versions.set(key, hashes);
    }
  }
  return merged;
}

export function mergeBlobManifests(manifests: readonly FileManifest<BlobEntry>[], deleted?: Deletions): FileManifest<BlobEntry> {
  return mergeFileManifests(manifests, (incoming, current) =>
    current.cipher_sha256 === null && incoming.cipher_sha256 !== null
    || ((current.cipher_sha256 === null) === (incoming.cipher_sha256 === null)
      && unsyncedTimestampAfter(incoming.updated_at, current.updated_at)), deleted);
}

/** Legacy raw names and the portable encoding refer to the same local file.
 * Keep the original key on manifest entries so old object paths remain usable. */
export function assetDeletionsByPath(...sources: Deletions[]): Record<string, { deleted_at: string }> {
  const result: Record<string, { deleted_at: string }> = Object.create(null);
  for (const entries of sources) {
    for (const [raw, value] of Object.entries(entries)) {
      const key = sanitizeAssetKey(raw) ?? raw;
      // A legacy deletion cannot hide a managed package marker during a later merge.
      if (!isPortableAssetEnabled(key)) continue;
      if (!result[key] || unsyncedTimestampAfter(value.deleted_at, result[key]!.deleted_at)) result[key] = value;
    }
  }
  return result;
}

export function mergeAssetManifests(
  manifests: readonly FileManifest<AssetEntry>[], deleted?: Deletions, previous?: Map<string, AssetEntry>,
): FileManifest<AssetEntry> {
  return mergeFileManifests(manifests, (incoming, current) =>
    incoming.revision > current.revision || (incoming.revision === current.revision
      && compareLwwTimestamps(incoming.updated_at, '', incoming.sha256, current.updated_at, '', current.sha256) > 0),
  deleted && Object.keys(deleted).length ? assetDeletionsByPath(deleted) : undefined, previous, sanitizeAssetKey);
}

function pathExistsExact(root: string, path: string, dirs: Map<string, Set<string>>): boolean {
  if (!fs.existsSync(path)) return false;
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    if (part === '.' || part === '..') return false;
    let entries = dirs.get(current);
    try {
      if (!entries) { entries = new Set(fs.readdirSync(current || '.')); dirs.set(current, entries); }
    }
    catch { return false; }
    if (!entries.has(part)) return false;
    current = join(current, part);
  }
  return true;
}

// Mobile files and desktop downloads restore times at different precisions.
// This report refreshes automatically. Only re-read immutable blobs whose
// metadata changed instead of hashing the library on each settings visit.
function modifiedMillis(value: string): bigint | undefined {
  const parsed = parseFlexibleTimestampSqlite(value);
  return parsed ? parsed.epochNanos / 1_000_000n : undefined;
}

export async function classifyBlobs(manifest: FileManifest<BlobEntry>, blobsDir: string, encrypted: boolean): Promise<UnsyncedItem[]> {
  const items: UnsyncedItem[] = [];
  for (const [key, entry] of manifest.entries) {
    const base = { scope: 'blob', key, counterpart: null, size: entry.size };
    const problem = blobRelativePathProblem(key, entry.relative_path);
    if (problem !== null) {
      items.push({ ...base, kind: 'invalidKey', detail: `附件路径 ${JSON.stringify(entry.relative_path)} 无法落地，${problem}` });
      continue;
    }
    const path = join(blobsDir, entry.relative_path);
    let detail = `云端对象 ${entry.relative_path} 尚未成功下载到本设备`;
    try {
      if ([blobsDir, join(blobsDir, key.slice(0, 2)), path].some(p => fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink())) {
        items.push({ ...base, kind: 'invalidKey', detail: '本地附件路径经过符号链接，无法安全写入' });
        continue;
      }
      if (fs.existsSync(path)) {
        const meta = fs.statBigSync(path);
        if (!meta.isFile()) {
          items.push({ ...base, kind: 'invalidKey', detail: '附件目标不是普通文件，无法安全写入' });
          continue;
        }
        if (entry.size !== 0n && meta.size !== entry.size) {
          detail = `本地附件大小为 ${meta.size} 字节，云端为 ${entry.size} 字节。请执行下载同步修复原件。`;
        } else {
          const expected = modifiedMillis(entry.updated_at);
          if (expected === undefined || expected === meta.mtimeNs / 1_000_000n || await calculateFileHash(path) === key) continue;
          detail = '本地附件内容与登记的校验值不符。请执行下载同步修复原件。';
        }
      }
    } catch { detail = '无法读取本地附件，请检查文件权限和可用空间。'; }
    items.push(encrypted && entry.cipher_sha256 === null
      ? { ...base, kind: 'legacyPlaintext', detail: `云端对象 ${entry.relative_path} 是启用加密前上传的明文遗留对象，本端已启用端到端加密，防降级拒收` }
      : { ...base, kind: 'downloadPending', detail });
  }
  return items;
}

export async function classifyAssets(
  manifest: FileManifest<AssetEntry>, active: string, app: string, encrypted: boolean, options: PortableAssetOptions = {},
  filterPluginKeys?: (index: Map<string, string>) => Promise<void>,
): Promise<UnsyncedItem[]> {
  const items: UnsyncedItem[] = [];
  const canonicalToCloud = new Map<string, string>();
  const shadowedItems: [string, UnsyncedItem][] = [];
  for (const key of [...manifest.entries.keys()].sort(compare)) {
    const canonical = sanitizeAssetKey(key);
    if (canonical === null) {
      items.push({ kind: 'invalidKey', scope: 'asset', key, counterpart: null, size: manifest.entries.get(key)!.size,
        detail: '云端 key 结构非法（应为 root/目录/相对路径 三段），无法映射到本地' });
      continue;
    }
    // RUST-FIX(RF-W32-asset-top-allowlist): Rust reports keys outside the scanned directories as DownloadPending although syncing them would overwrite non-asset files.
    if (!isSyncedAssetKey(canonical)) {
      items.push({ kind: 'invalidKey', scope: 'asset', key, counterpart: null, size: manifest.entries.get(key)!.size,
        detail: '云端 key 不在同步的资产目录内，已拒绝落地' });
      continue;
    }
    if (!isPortableAssetEnabled(canonical, options) || !assetReferenceMatches(canonical, manifest.entries.get(key)!.object_key)) continue;
    const current = canonicalToCloud.get(canonical);
    if (current === undefined) { canonicalToCloud.set(canonical, key); continue; }
    const replace = key === canonical && current !== canonical;
    const [shadowed, kept] = replace ? [current, key] : [key, current];
    if (replace) canonicalToCloud.set(canonical, key);
    if (manifest.entries.get(shadowed)!.sha256 !== manifest.entries.get(kept)!.sha256) {
      shadowedItems.push([canonical, { kind: 'sanitizedNameConflict', scope: 'asset', key: shadowed, counterpart: kept,
        size: manifest.entries.get(shadowed)!.size, detail: '与另一云端条目在文件名净化后重名且内容不同，本地无法同时物化' }]);
    }
  }
  await filterPluginKeys?.(canonicalToCloud);
  for (const [canonical, item] of shadowedItems) if (canonicalToCloud.has(canonical)) items.push(item);
  const dirs = new Map<string, Set<string>>();
  const localPaths = new Map<string, string>();
  for (const [canonical, key] of canonicalToCloud) {
    const candidates = new Set([canonical, key]);
    // On the uploading device a portable cloud name can still be stored
    // under its original filename. Only accept reversible aliases.
    const original = decodeAssetKey(canonical);
    if (sanitizeAssetKey(original) === canonical) candidates.add(original);
    for (const candidate of candidates) {
      const path = assetLocalPath(active, app, candidate);
      const root = candidate.startsWith('active/') ? active : app;
      if (path !== null && pathExistsExact(root, path, dirs)) { localPaths.set(canonical, path); break; }
    }
  }
  const canonicals = [...canonicalToCloud.keys()].sort(compare);
  const slots = new Map<string, string>();
  for (const canonical of canonicals) {
    const slot = casefoldKey(canonical);
    if (localPaths.has(canonical) && !slots.has(slot)) slots.set(slot, canonical);
  }
  for (const canonical of canonicals) {
    const slot = casefoldKey(canonical);
    if (!slots.has(slot)) slots.set(slot, canonical);
  }
  for (const canonical of canonicals) {
    const key = canonicalToCloud.get(canonical)!; const entry = manifest.entries.get(key)!;
    const base = { scope: 'asset', key, counterpart: null, size: entry.size };
    const local = localPaths.get(canonical);
    let detail = '云端条目尚未成功下载到本设备';
    if (local) {
      try {
        const meta = fs.lstatSync(local);
        if (!meta.isFile()) {
          items.push({ ...base, kind: 'invalidKey', detail: '资产目标不是普通文件，无法安全写入' });
          continue;
        }
        // A mobile download's physical OPFS timestamp is not its edit time.
        // Resolve the same version as scanAssets, even for same-ms replacements.
        const mobileHash = options.mobile ? await calculateFileHash(local) : undefined;
        const modified = fs.statBigSync(local, mobileHash).mtimeNs / 1_000_000n;
        const remote = modifiedMillis(entry.updated_at);
        // A newer editable file wins in asset-sync. Never call it a corrupt download.
        if (remote !== undefined && modified > remote) continue;
        if (BigInt(meta.size) !== entry.size) {
          detail = `本地文件大小为 ${meta.size} 字节，云端为 ${entry.size} 字节。请同步并检查两份内容。`;
        } else {
          // Restores and copies can preserve both size and modification time.
          if ((mobileHash ?? await calculateFileHash(local)) === entry.sha256) continue;
          detail = '本地文件与云端版本内容不同，请同步并检查两份内容。';
        }
      } catch { detail = '无法读取本地文件，请检查文件权限。'; }
    }
    if (assetLocalPath(active, app, canonical) === null) {
      items.push({ ...base, kind: 'invalidKey', detail: '净化后的 key 仍无法映射到本地安全路径，已拒绝落地' });
      continue;
    }
    const owner = slots.get(casefoldKey(canonical));
    if (owner !== undefined && owner !== canonical) {
      items.push({ ...base, kind: 'caseConflict', counterpart: owner,
        detail: '与另一文件仅文件名大小写不同，为避免在大小写不敏感的系统上互相覆盖已跳过下载' });
    } else if (encrypted && entry.cipher_sha256 === null) {
      items.push({ ...base, kind: 'legacyPlaintext', detail: '云端条目是启用加密前上传的明文遗留对象，本端已启用端到端加密，防降级拒收' });
    } else {
      items.push({ ...base, kind: 'downloadPending', detail });
    }
  }
  return items;
}

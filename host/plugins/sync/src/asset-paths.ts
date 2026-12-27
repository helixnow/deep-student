/** Asset scan and materialization paths, mod.rs:12242-12364. */
import { dirname, join, relative, sep, parse } from '../../../platform/util/path.ts';
import { compareUtf8 as compareFileText, decodeUtf8Lossy, encodeUtf8 } from '../../../platform/util/portable.ts';
import { calculateFileHash, downloadPartOwner } from '../../sync-providers/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { ioMessage } from '../../../platform/paths/io-error.ts';
import { decodeUtf8Strict } from '../../../platform/util/index.ts';
import { sanitizeAssetKey, sanitizeAssetKeySegments, isLocalConflictCopy, isSyncTemporaryFile, localDuplicateMessage, isSyncedAssetKey, SYNCED_ASSET_DIRS } from './asset-filenames.ts';
import { SyncError } from './errors.ts';
import { fs, type LocalPath } from './local-runtime.ts';
import { isPortableAssetDirectory, isPortableAssetEnabled, legacyPluginManifest, type PortableAssetOptions } from './portable-assets.ts';

/** 按字节拼接路径前缀与目录项名（不经过 UTF-8 解码，保留非 UTF-8 文件名）。 */
function joinRawBytes(dir: Uint8Array, separator: Uint8Array, name: Uint8Array): Uint8Array {
  const out = new Uint8Array(dir.byteLength + separator.byteLength + name.byteLength);
  out.set(dir, 0);
  out.set(separator, dir.byteLength);
  out.set(name, dir.byteLength + separator.byteLength);
  return out;
}

export interface LocalAsset { path: string; sha256: string; size: bigint; updated_at: string }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const database = (text: string) => new SyncError(`Database error: ${text}`);
// A null group has multiple local spellings for the same portable destination.
export type AssetDownloads = Map<string, { rawKey: string; paths: string[] } | null>;

async function scanTree(alias: string, top: string, base: string, dir: LocalPath, out: Map<string, LocalAsset>, conflicts: string[], ambiguous: Set<string>, options: PortableAssetOptions, parts?: AssetDownloads, receipts?: Set<string>): Promise<void> {
  let names;
  try { names = fs.readdirSyncRaw(dir); }
  catch (error) { throw database(`读取资产目录失败: ${ioMessage(error)}`); }
  for (const bytes of names) {
    const rawPath = joinRawBytes(typeof dir === 'string' ? encodeUtf8(dir) : dir, encodeUtf8(sep), bytes);
    let meta;
    try { meta = fs.lstatSync(rawPath); }
    catch (error) { throw database(`读取资产元数据失败: ${ioMessage(error)}`); }
    if (meta.isSymbolicLink()) continue;
    if (meta.isDirectory()) {
      if (top === 'plugins') {
        const path = decodeUtf8Lossy(rawPath);
        if (!isPortableAssetDirectory(top, relative(base, path).split(sep), options)) continue;
        const manifest = join(path, 'manifest.json');
        try {
          if (fs.existsSync(join(path, 'package.json')) || !fs.existsSync(manifest) || !fs.lstatSync(manifest).isFile()) continue;
          if (!legacyPluginManifest(fs.readFileSync(manifest))) continue;
        } catch {
          conflicts.push(`app_data/plugins/${relative(base, path)}/manifest.json：无法读取插件清单，已跳过该插件。`);
          continue;
        }
      }
      await scanTree(alias, top, base, rawPath, out, conflicts, ambiguous, options, parts, receipts);
      continue;
    }
    if (!meta.isFile()) continue;
    if (top === 'plugins' && decodeUtf8Lossy(bytes).includes('\uFFFD')) continue;
    let path;
    try { path = decodeUtf8Strict(rawPath); }
    catch { throw database(`资产文件名不是有效 UTF-8，无法无损生成云 key: ${JSON.stringify(decodeUtf8Lossy(rawPath))}`); }
    const name = decodeUtf8Strict(bytes);
    // A recovery copy made by saveConflictCopy belongs on this device only.
    if (isSyncTemporaryFile(name)) {
      if (receipts && /^\.download-[a-f0-9]{16}$/u.test(name)) receipts.add(path);
      const owner = parts && downloadPartOwner(name);
      if (parts && owner) {
        const rawKey = [alias, top, ...relative(base, join(dirname(path), owner)).split(sep)].join('/');
        const key = sanitizeAssetKey(rawKey);
        if (key && isPortableAssetEnabled(rawKey, options)) {
          const group = parts.get(key);
          if (group === undefined) parts.set(key, { rawKey, paths: [path] });
          else if (group?.rawKey === rawKey) group.paths.push(path);
          else parts.set(key, null);
        }
      }
      continue;
    }
    if (isLocalConflictCopy(name)) continue;
    const rel = relative(base, path);
    if (rel.startsWith(`..${sep}`) || parse(rel).root !== '') throw database(`资产路径越出扫描根目录，已拒绝同步: ${JSON.stringify(path)}`);
    const segments = rel.split(sep);
    if (!isPortableAssetEnabled(`${alias}/${top}/${segments.join('/')}`, options)) continue;
    if (segments.some(segment => segment === '.' || segment === '..' || segment === '')) throw database(`资产路径包含非普通段，已拒绝同步: ${JSON.stringify(path)}`);
    let key;
    try { key = sanitizeAssetKeySegments(alias, top, segments); }
    catch (error) { throw database(`资产文件名无法安全编码，已拒绝同步: ${message(error)}`); }
    if (top === 'plugins' && !isPortableAssetEnabled(key, options)) continue;
    const existing = out.get(key);
    if (existing) {
      ambiguous.add(key);
      if (compareFileText(existing.path, path) <= 0) { conflicts.push(localDuplicateMessage(key, existing.path, path)); continue; }
      conflicts.push(localDuplicateMessage(key, path, existing.path));
    }
    let sha256;
    try { sha256 = await calculateFileHash(path); }
    catch (error) { throw database(`计算资产文件校验和失败 ${JSON.stringify(path)}: ${message(error)}`); }
    // A stat error must never make this file appear to be the newest edit.
    let stat;
    try { stat = fs.statBigSync(path, sha256); }
    catch (error) { throw database(`读取资产文件大小或修改时间失败 ${JSON.stringify(path)}: ${message(error)}`); }
    out.set(key, { path, sha256, size: stat.size, updated_at: toRfc3339(stat.mtimeNs) });
  }
}
export async function scanAssets(active: string, app: string, options: PortableAssetOptions = {}, parts?: AssetDownloads, receipts?: Set<string>): Promise<[Map<string, LocalAsset>, string[], Set<string>]> {
  const files = new Map<string, LocalAsset>(), conflicts: string[] = [], ambiguous = new Set<string>();
  for (const [alias, base] of [['active', active], ['app_data', app]] as const) {
    for (const top of SYNCED_ASSET_DIRS.get(alias)!) {
      if (!isPortableAssetDirectory(top, [], options)) continue;
      const path = join(base, top === 'skills' ? '.skills' : top);
      if (fs.existsSync(path) && !symlink(path)) await scanTree(alias, top, path, path, files, conflicts, ambiguous, options, parts, receipts);
    }
  }
  return [files, conflicts, ambiguous];
}
function ordinary(value: string): boolean {
  const parts = value.split(sep === '\\' ? /[/\\]/u : '/');
  return parse(value).root === '' && parts[0] !== '.' && parts.some(p => p !== '' && p !== '.') && !parts.includes('..');
}
function symlink(path: string): boolean {
  try { return fs.lstatSync(path).isSymbolicLink(); } catch { return false; }
}
export function assetLocalPath(active: string, app: string, key: string): string | null {
  // RUST-FIX(RF-W32-asset-top-allowlist): Rust asset_local_path_from_key (mod.rs:12315) accepts any top directory, e.g. active/databases/vfs.db.
  if (!isSyncedAssetKey(key) || !isPortableAssetEnabled(key)) return null;
  const first = key.indexOf('/'), second = key.indexOf('/', first + 1);
  if (first < 0 || second < 0) return null;
  const root = key.slice(0, first), encodedTop = key.slice(first + 1, second), rel = key.slice(second + 1);
  const top = root === 'app_data' && encodedTop === 'skills' ? '.skills' : encodedTop;
  if (!ordinary(top) || !ordinary(rel)) return null;
  const base = root === 'active' ? active : root === 'app_data' ? app : null;
  if (base === null) return null;
  let parent = join(base, top); if (symlink(parent)) return null;
  const parts = rel.split(sep === '\\' ? /[/\\]/u : '/').filter(p => p !== '' && p !== '.');
  for (const part of parts.slice(0, -1)) { parent = join(parent, part); if (symlink(parent)) return null; }
  if (top === 'plugins' && fs.existsSync(join(parent, 'package.json'))) return null;
  const target = join(base, top, rel);
  return symlink(target) ? null : target;
}

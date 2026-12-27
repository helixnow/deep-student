/** VFS content-addressed file transfers, sync/mod.rs:11196-11560,12367. */
import { fs } from '../src/local-runtime.ts';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from '../../../platform/util/path.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { ioMessage } from '../../../platform/paths/io-error.ts';
import { captureTransfer, calculateFileHash, isCloudRateLimited, isUnconfirmedPublication, SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE, type CloudStorage } from '../../sync-providers/api.ts';
import { adaptTombstoneStorage, type BlobTombstones } from '../../sync-support/api.ts';
import type { AsyncTombstoneReader } from './tombstone-needs.ts';
import { blobRelativePathProblem, parseBlobManifest } from './file-manifest.ts';
import { mergeBlobManifests, type BlobEntry, type FileManifest } from './unsynced-classification.ts';
import { stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { PublicationConflict } from './remote-retry.ts';
import { SyncError } from './errors.ts';
import { putAndReread } from './manifest-upload.ts';
import { validateRemoteFormat, type ValidateRemoteFormatOptions } from './remote-format.ts';
import { assertFileTransferActive, prepareFileUpload, downloadFileObject, putFileAndVerifySize, ensureFileUploadEncryptionPolicy } from './file-transfer.ts';
import type { FilePayloadCodec } from './payload.ts';
import type { FileSyncDirection, FileTransferProgress } from './workspace-sync.ts';
import type { SyncLogger } from './log.ts';
import { encodeUtf8 } from '../../../platform/util/portable.ts';

export interface BlobSyncOptions extends ValidateRemoteFormatOptions {
  codec: FilePayloadCodec;
  tombstones: Pick<AsyncTombstoneReader, 'downloadBlobTombstones'>;
  logger: SyncLogger;
  isCancelled(): boolean;
}
export interface FileSyncOutcome { uploaded: number; downloaded: number; upload_failures: string[]; download_failures: string[] }
const PREFIX = 'data_governance/file_manifests/blobs';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export async function publishBlobManifest(storage: CloudStorage, manifest: FileManifest<BlobEntry>, options: ValidateRemoteFormatOptions): Promise<void> {
  const active = captureTransfer(options.assertLeaseHealthy);
  active();
  await validateRemoteFormat(storage, true, options);
  let bytes;
  try {
    const entries: Record<string, DbJson> = Object.fromEntries([...manifest.entries].map(([key, entry]) => [key,
      Object.fromEntries(Object.entries(entry).filter(([, value]) => value != null)),
    ]));
    bytes = encodeUtf8(stringifyJsonLossless({ entries, updated_at: manifest.updated_at }));
  } catch (error) { throw new SyncError(`Database error: 序列化blob清单失败: ${message(error)}`); }
  const payload = await options.codec.encode(bytes);
  active();
  await putAndReread(storage, `${PREFIX}/${globalThis.crypto.randomUUID()}.json`, payload, '文件级blob清单', options);
}
function captureBlobTransfer(options: BlobSyncOptions) {
  return captureTransfer(() => { options.assertLeaseHealthy?.(); assertFileTransferActive(options.isCancelled); });
}

export async function downloadBlobsManifest(
  storage: CloudStorage, options: BlobSyncOptions, knownDeletions?: BlobTombstones,
  active = captureBlobTransfer(options),
): Promise<FileManifest<BlobEntry>> {
  active();
  const manifests: FileManifest<BlobEntry>[] = [];
  let bytes;
  try { bytes = await storage.get('data_governance/blobs_manifest.json'); }
  catch (error) { throw new SyncError(`Network error: 获取旧 blob 清单失败: ${message(error)}`, { cause: error }); }
  active();
  if (bytes !== null) {
    const decoded = await options.codec.decode(bytes);
    active();
    try { manifests.push(parseBlobManifest(decoded)); }
    catch (error) { throw new SyncError(`Database error: 解析旧 blob 清单失败: ${message(error)}`); }
  }
  let list;
  try { list = await storage.listOutcome(PREFIX); }
  catch (error) { throw new SyncError(`Network error: 列举 blob 清单失败: ${message(error)}`, { cause: error }); }
  active();
  if (list.truncated) throw new SyncError('Network error: blob 清单列表被截断，无法安全合并');
  for (const file of list.files) {
    if (!file.key.endsWith('.json')) continue;
    try { bytes = await storage.get(file.key); }
    catch (error) { throw new SyncError(`Network error: 读取 blob 清单 ${file.key} 失败: ${message(error)}`, { cause: error }); }
    active();
    if (bytes === null) throw new SyncError(`Network error: 已列举的 blob 清单消失: ${file.key}`);
    const decoded = await options.codec.decode(bytes);
    active();
    try { manifests.push(parseBlobManifest(decoded)); }
    catch (error) { throw new SyncError(`Database error: 解析 blob 清单 ${file.key} 失败: ${message(error)}`); }
  }
  const deleted = knownDeletions ?? await options.tombstones.downloadBlobTombstones(adaptTombstoneStorage(storage), options.codec);
  active();
  return mergeBlobManifests(manifests, deleted.entries);
}
function scanBlobs(root: string, dir: string, result: Map<string, string>): void {
  let entries;
  try { entries = fs.readdirSync(dir); }
  catch (error) { throw new SyncError(`Database error: 读取 blobs 目录失败: ${ioMessage(error)}`); }
  for (const entry of entries) {
    const path = join(dir, entry);
    let meta;
    try { meta = fs.lstatSync(path); }
    catch (error) { throw new SyncError(`Database error: 读取 blob 元数据失败: ${ioMessage(error)}`); }
    if (meta.isSymbolicLink()) continue;
    if (meta.isDirectory() && dir === root && /^[a-f0-9]{2}$/u.test(entry)) scanBlobs(root, path, result);
    if (!meta.isFile()) continue;
    const hash = basename(path, extname(path));
    const rel = relative(root, path).split(sep).join('/');
    if (blobRelativePathProblem(hash, rel) === null) result.set(hash, path);
  }
}
function size(path: string): bigint {
  try { return fs.statBigSync(path).size; } catch { return 0n; }
}
function mtime(path: string): string {
  try { return toRfc3339(fs.statBigSync(path).mtimeNs); } catch { return toRfc3339(); }
}
/** Local target for a cloud blob entry, or the reason it is refused; nothing on disk is created here. */
// RUST-FIX(RF-W32-blob-relative-path-traversal): Rust mkdirs and downloads to blobs_dir.join(relative_path) without a containment or symlink check.
function downloadTarget(root: string, hash: string, relativePath: string): { dest: string } | { problem: string } {
  const problem = blobRelativePathProblem(hash, relativePath);
  if (problem !== null) return { problem };
  const dest = join(root, relativePath), inside = relative(root, dest);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return { problem: '目标路径越出 blobs 目录' };
  let current = root;
  for (const part of relativePath.split('/')) {
    current = join(current, part);
    let meta;
    try { meta = fs.lstatSync(current); } catch { break; }
    if (meta.isSymbolicLink()) return { problem: `目标路径经过符号链接 ${current}` };
  }
  return { dest };
}

export async function syncVfsBlobs(
  storage: CloudStorage, root: string, direction: FileSyncDirection, options: BlobSyncOptions,
  progress?: FileTransferProgress | null, excluded: ReadonlySet<string> = new Set(), resurrection: ReadonlyMap<string, string> = new Map(),
  loaded?: FileManifest<BlobEntry>,
): Promise<FileSyncOutcome> {
  const active = captureBlobTransfer(options);
  active();
  const outcome: FileSyncOutcome = { uploaded: 0, downloaded: 0, upload_failures: [], download_failures: [] };
  const hasRoot = fs.existsSync(root);
  if (!hasRoot && direction === 'Upload' && !resurrection.size) return outcome;
  if (hasRoot && fs.lstatSync(root).isSymbolicLink()) throw new SyncError('Database error: 拒绝同步符号链接指向的 blobs 目录');
  const cloud = loaded ?? await downloadBlobsManifest(storage, options, undefined, active);
  active();
  for (const hash of excluded) cloud.entries.delete(hash);
  const local = new Map<string, string>();
  if (hasRoot) scanBlobs(root, root, local);
  const next: FileManifest<BlobEntry> = { updated_at: cloud.updated_at, entries: new Map(cloud.entries) };
  const { codec, logger } = options;
  for (const hash of resurrection.keys()) {
    if (!local.has(hash) && !cloud.entries.has(hash)) {
      logger.error(`[sync] 附件仍有本地引用，但云端已删除且本机缺少原件: ${hash}`);
      if (direction === 'Download') outcome.download_failures.push(hash);
      else outcome.upload_failures.push(hash);
    }
  }
  if (direction !== 'Download') {
    active();
    await ensureFileUploadEncryptionPolicy(storage, codec.encrypted);
    active();
    // A previous scan may predate the writer lease. Unlike asset objects, a
    // blob's path is shared across encryptions. Never replace another device's
    // published ciphertext with a new encoding under that same path.
    let beforeUpload: FileManifest<BlobEntry> | undefined;
    for (const [hash, path] of local) {
      active();
      if (excluded.has(hash)) continue;
      const entry = cloud.entries.get(hash);
      if (entry && !(codec.encrypted && entry.cipher_sha256 === null)) continue;
      if (codec.encrypted && loaded) {
        beforeUpload ??= await downloadBlobsManifest(storage, options, undefined, active);
        active();
        const published = beforeUpload.entries.get(hash);
        if (published?.cipher_sha256) {
          cloud.entries.set(hash, published);
          next.entries.set(hash, published);
          continue;
        }
      }
      const rel = relative(root, path).replaceAll('\\', '/'), key = `data_governance/blobs/${rel}`;
      const plainSize = size(path), updated = resurrection.get(hash) ?? mtime(path);
      let upload;
      try { upload = await prepareFileUpload(path, hash, plainSize, codec); }
      catch (error) { logger.error(`[sync] blob 上传准备失败: ${hash}: ${message(error)}`); outcome.upload_failures.push(hash); continue; }
      // The transport owns retries. Replaying the file here would also replay
      // successful parts after an upload or verification failure.
      try {
        active();
        await putFileAndVerifySize(storage, key, upload.path, upload.size,
          progress ? (done, total) => progress(`VFS blob ${hash}`, done, total) : null,
          'VFS blob', options.isCancelled, logger, upload.sha256, options.assertLeaseHealthy);
        next.entries.set(hash, { relative_path: rel, size: plainSize, updated_at: updated,
          cipher_sha256: codec.encrypted ? upload.sha256 : null, cipher_size: codec.encrypted ? upload.size : null });
        outcome.uploaded++;
      } catch (error) {
        const detail = message(error);
        if (error instanceof PublicationConflict || isUnconfirmedPublication(detail) || isCloudRateLimited(detail)) throw error;
        logger.error(`[sync] blob 上传失败: ${hash}: ${detail}`);
        outcome.upload_failures.push(hash);
        if (options.isCancelled()) return outcome;
      } finally { await upload.dispose(); }
    }
  }
  if (direction !== 'Upload') {
    for (const [hash, entry] of cloud.entries) {
      active();
      const target = downloadTarget(root, hash, entry.relative_path);
      if ('problem' in target) {
        logger.error(`[sync] 拒绝下载 blob（清单路径不安全）: ${hash}: ${JSON.stringify(entry.relative_path)}: ${target.problem}`);
        outcome.download_failures.push(hash); continue;
      }
      const { dest } = target, key = `data_governance/blobs/${entry.relative_path}`;
      if (local.get(hash) === dest && (entry.size === 0n || size(dest) === entry.size)) {
        // Explicit download also repairs same-length damage without rehashing
        // the whole library on each background bidirectional run.
        if (direction !== 'Download' || await calculateFileHash(dest) === hash) continue;
      }
      try { fs.mkdirSync(dirname(dest), { recursive: true }); }
      catch { // boundary-allow empty-catch: mod.rs:11330 ignores directory creation; transfer reports write error.
      }
      if (codec.encrypted && entry.cipher_sha256 === null) {
        logger.error(`[sync] [${SYNC_E2EE_PLAINTEXT_LEGACY_REJECTED_CODE}] blob 下载被拒绝（明文遗留对象，本端已启用端到端加密）: ${hash}。请在仍持有该附件的设备上配置同一加密密码并执行一次上传同步，该对象会被自动重新加密上传。`);
        outcome.download_failures.push(hash); continue;
      }
      try {
        active();
        await downloadFileObject(storage, key, dest, hash, entry.cipher_sha256, codec, options.isCancelled,
          progress ? (done, total) => progress(`VFS blob ${hash}`, done, total) : null, `VFS blob ${hash}`, entry.size, undefined, entry.updated_at);
        outcome.downloaded++;
      } catch (error) {
        if (isCloudRateLimited(message(error))) throw error;
        logger.error(`[sync] blob 下载失败: ${hash}: ${message(error)}`);
        outcome.download_failures.push(hash);
        if (options.isCancelled()) return outcome;
      }
    }
  }
  if (outcome.uploaded > 0 || outcome.downloaded > 0) logger.info(`[sync] blob 同步: 上传 ${outcome.uploaded}, 下载 ${outcome.downloaded}, 上传失败 ${outcome.upload_failures.length}, 下载失败 ${outcome.download_failures.length}`);
  if (outcome.uploaded > 0) {
    active();
    const merged = await downloadBlobsManifest(storage, options, undefined, active);
    active();
    for (const [hash, entry] of next.entries) {
      if (cloud.entries.get(hash) === entry) continue;
      const current = merged.entries.get(hash);
      if (!current || (current.cipher_sha256 === null && entry.cipher_sha256 !== null)) merged.entries.set(hash, { ...entry });
    }
    merged.updated_at = toRfc3339();
    await publishBlobManifest(storage, merged, { ...options, assertLeaseHealthy: active });
  }
  active();
  return outcome;
}

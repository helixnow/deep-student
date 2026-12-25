// Local runtime filesystem and lazy JSZip I/O helpers co-located under
// `repository/archive/` for notes archive import/export.
import type JSZip from 'jszip';
import { dirname, join, resolve, sep } from '../../../../platform/util/path.ts';
import { notesLocalRuntime } from '../../src/local-runtime.ts';
import {
  filesystem,
  isPathTraversal,
  message,
  resolveImportAttachmentDiskPath,
  resolveSafePathUnder,
  sanitizeFilename,
  stripNotesAssetsPrefix,
  validation,
  type AttachmentInternal,
  type ExportNote,
} from '../export-common.ts';
import { notesLog } from '../log.ts';
import { AttachmentBudget, type ArchiveEntry, type AttachmentLimits } from './zip-security.ts';

/** Validates file existence/type/size before loading into memory and parsing with JSZip. */
export async function openImportZip(
  filePath: string,
  maxArchiveFileBytes: number,
  onParsingStart?: () => void,
): Promise<{ zip: JSZip; bytes: Uint8Array }> {
  const runtime = notesLocalRuntime();
  if (!runtime.exists(filePath)) validation('导入文件不存在');
  let archiveStat;
  try {
    archiveStat = runtime.stat(filePath);
  } catch (error) {
    filesystem(`读取导入文件状态失败: ${message(error)}`);
  }
  if (archiveStat.kind !== 'file') validation('导入路径不是普通文件');
  if (archiveStat.size > maxArchiveFileBytes) {
    validation('导入归档文件超过最大体积上限');
  }
  onParsingStart?.();
  let bytes: Uint8Array;
  try {
    bytes = runtime.readBytes(filePath);
  } catch (error) {
    filesystem(`打开导入文件失败: ${message(error)}`);
  }
  try {
    // JSZip installs global polyfills; load lazily only during archive I/O.
    const { default: Zip } = await import('jszip');
    return { zip: await Zip.loadAsync(bytes), bytes };
  } catch (error) {
    filesystem(`读取归档文件失败: ${message(error)}`);
  }
}

export async function writeEntryToDisk(diskPath: string, bytes: Uint8Array): Promise<void> {
  const runtime = notesLocalRuntime();
  let created = false;
  try {
    runtime.mkdirp(dirname(diskPath));
    runtime.writeBytes(diskPath, bytes, { exclusive: true });
    created = true;
    await runtime.ensureAssetPersisted?.(diskPath);
  } catch (error) {
    if (created) {
      try {
        runtime.unlink(diskPath);
      } catch (cleanupError) {
        notesLog.debugError('[notes] failed to unlink unpersisted import attachment', cleanupError);
      }
    }
    // The exclusive writer owns partial-file cleanup. A failed create may refer to an older file.
    filesystem(message(error));
  }
}

function isPathWithinRoot(candidate: string, normalizedRoot: string): boolean {
  if (candidate === normalizedRoot) return true;
  const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  return candidate.startsWith(rootPrefix);
}

export function cleanupRolledBackImportFiles(
  writtenDiskPaths: readonly string[],
  namespaceRoot?: string,
): void {
  const runtime = notesLocalRuntime();
  const normalizedRoot = namespaceRoot !== undefined ? resolve(namespaceRoot) : undefined;
  const pruneDirs = new Set<string>(normalizedRoot !== undefined ? [normalizedRoot] : []);
  for (const diskPath of writtenDiskPaths) {
    try {
      runtime.unlink(diskPath);
    } catch (cleanupError) {
      notesLog.debugError('[notes] failed to remove rolled-back import attachment', cleanupError);
    }
    if (normalizedRoot !== undefined) {
      let cursor = dirname(resolve(diskPath));
      while (isPathWithinRoot(cursor, normalizedRoot)) {
        pruneDirs.add(cursor);
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
  }
  for (const dir of [...pruneDirs].sort((a, b) => b.length - a.length)) {
    try {
      if (runtime.exists(dir) && runtime.readDirNames(dir).length === 0) {
        runtime.rmdir(dir);
      }
    } catch (cleanupError) {
      notesLog.debugError('[notes] failed to prune rolled-back import directory', cleanupError);
    }
  }
}

export async function prepareDocumentAssets(
  baseDir: string,
  namespace: string,
  assets: ReadonlyMap<string, { entry: ArchiveEntry; relative: string }>,
  limits?: AttachmentLimits,
): Promise<void> {
  const budget = new AttachmentBudget(limits);
  const runtime = notesLocalRuntime();
  const written: string[] = [];
  try {
    for (const { entry, relative } of assets.values()) {
      const path = resolveImportAttachmentDiskPath(baseDir, relative);
      if (path === null) validation('Unsafe attachment destination');
      const bytes = await budget.read(entry);
      if (runtime.exists(path)) {
        // On resume the per-import namespace may already hold durable attachments.
        const existing = runtime.readBytes(path);
        if (existing.length !== bytes.length || !bytes.every((byte, i) => byte === existing[i])) {
          filesystem(`File exists: ${path}`);
        }
        continue;
      }
      await writeEntryToDisk(path, bytes);
      written.push(path);
    }
  } catch (error) {
    cleanupRolledBackImportFiles(written, join(baseDir, namespace));
    throw error;
  }
}

function defaultExportName(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `notes_export_${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
    + `_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}.zip`;
}

export function resolveExportOutputPath(
  requested: string | null,
  baseDir: string,
  appDataDir: string | undefined,
  single: Pick<ExportNote, 'id' | 'title'> | null,
): string {
  const runtime = notesLocalRuntime();
  if (requested !== null) {
    if (requested.length === 0) validation('导出路径不能为空');
    if (runtime.exists(requested) && runtime.stat(requested).kind === 'directory') {
      const filename = single === null
        ? defaultExportName()
        : `note_export_${sanitizeFilename(single.title)}_${single.id}.zip`;
      return join(requested, filename);
    }
    return requested;
  }
  const exportsDir = join(appDataDir ?? baseDir, 'exports');
  if (single === null) return join(exportsDir, defaultExportName());
  return join(exportsDir, `note_export_${sanitizeFilename(single.title)}_${single.id}.zip`);
}

export async function createExportZip(): Promise<JSZip> {
  // Load JSZip only during archive I/O to avoid global polyfills at worker startup.
  const { default: Zip } = await import('jszip');
  return new Zip();
}

export async function writeExportZipFile(outputPath: string, zip: JSZip): Promise<void> {
  const runtime = notesLocalRuntime();
  const parent = dirname(outputPath);
  try {
    runtime.mkdirp(parent);
  } catch (error) {
    filesystem(`创建导出目录失败: ${message(error)} (${parent})`);
  }

  let bytes: Uint8Array;
  try {
    bytes = await zip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
      platform: 'UNIX',
    });
  } catch (error) {
    filesystem(`完成导出文件失败: ${message(error)}`);
  }
  try {
    if (runtime.writeDurableFile) await runtime.writeDurableFile(outputPath, bytes);
    else runtime.writeBytes(outputPath, bytes);
  } catch (error) {
    filesystem(`创建导出文件失败: ${message(error)} (${outputPath})`);
  }
}

export function verifyExportAttachmentsExist(
  baseDir: string,
  storedPaths: Iterable<string>,
): AttachmentInternal[] {
  const runtime = notesLocalRuntime();
  const attachments: AttachmentInternal[] = [];
  for (const storedPath of [...storedPaths].sort()) {
    if (isPathTraversal(storedPath)) validation('Unsafe note attachment reference');
    const normalized = stripNotesAssetsPrefix(storedPath);
    if (normalized === null) validation('Unsafe note attachment reference');
    const absolute = join(baseDir, storedPath);
    if (!runtime.exists(absolute) || runtime.stat(absolute).kind !== 'file') {
      filesystem('A referenced note/history attachment is missing');
    }
    attachments.push({ relative_path: normalized, absolute_path: absolute });
  }
  return attachments;
}

export function readExportAttachmentBytes(attachment: AttachmentInternal): Uint8Array {
  return attachment.inline_bytes ?? notesLocalRuntime().readBytes(attachment.absolute_path);
}

export function canonicalizeVfsBlobsRoot(baseDir: string): { blobsRoot: string; blobsCanonical: string | null } {
  const runtime = notesLocalRuntime();
  const blobsRoot = join(baseDir, 'vfs_blobs');
  let blobsCanonical: string | null = null;
  try {
    if (runtime.exists(blobsRoot)) {
      blobsCanonical = runtime.realpath(blobsRoot);
    }
  } catch {
    blobsCanonical = null;
  }
  return { blobsRoot, blobsCanonical };
}

export function resolveVfsBlobOnDisk(
  blobsRoot: string,
  blobsCanonical: string | null,
  blobRel: string | null,
  maxBytes: number,
): string | null {
  if (blobRel === null || blobsCanonical === null) return null;
  const runtime = notesLocalRuntime();
  const candidatePath = resolveSafePathUnder(blobsRoot, blobRel);
  if (candidatePath === null || !runtime.exists(candidatePath)) return null;
  try {
    const realCandidate = runtime.realpath(candidatePath);
    const stat = runtime.stat(realCandidate);
    if (
      realCandidate.startsWith(`${blobsCanonical}${sep}`)
      && stat.kind === 'file'
      && stat.size <= maxBytes
    ) {
      return realCandidate;
    }
  } catch (error) {
    notesLog.debugError('[notes] skipping inaccessible VFS blob during archive export', error);
  }
  return null;
}

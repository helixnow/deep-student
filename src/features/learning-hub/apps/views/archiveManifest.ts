/**
 * ZIP 导入时后端把条目清单写入 extracted_text，首行为语言中立的机器标记。
 * 历史数据带中文前缀，仅作只读兼容识别。
 */
import {
  END_OF_CENTRAL_DIRECTORY_SIGNATURE as EOCD,
  END_OF_CENTRAL_DIRECTORY_SIZE as EOCD_SIZE,
  FLAG_ENCRYPTED,
  LOCAL_FILE_HEADER_SIGNATURE,
  LOCAL_FILE_HEADER_SIZE,
  ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIGNATURE as ZIP64_LOCATOR,
  ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_SIZE as ZIP64_LOCATOR_SIZE,
  ZIP64_END_OF_CENTRAL_DIRECTORY_SIGNATURE as ZIP64_EOCD,
  ZIP64_END_OF_CENTRAL_DIRECTORY_SIZE as ZIP64_EOCD_SIZE,
  readSafeU64,
  zipUnixMode,
} from '../../../../../host/platform/zip/core/format.ts';

/** 与后端 attachment-utils 的 ARCHIVE_MANIFEST_MARKER 对齐。 */
export const ARCHIVE_MANIFEST_MARKER = '[#archive-manifest]';
const LEGACY_ARCHIVE_MANIFEST_PREFIX = '[压缩包清单]';

const MAX_CLIENT_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_CLIENT_ZIP_ENTRIES = 500;
const MAX_ZIP_PADDING = 64;
const MAX_NAME_CHARS = 512;
const MAX_MANIFEST_CHARS = 500_000;

function manifestStart(text: string): number | null {
  if (text.startsWith(LEGACY_ARCHIVE_MANIFEST_PREFIX)) return 0;
  if (text === ARCHIVE_MANIFEST_MARKER) return text.length;
  if (text.startsWith(`${ARCHIVE_MANIFEST_MARKER}\n`)) return ARCHIVE_MANIFEST_MARKER.length + 1;
  if (text.startsWith(`${ARCHIVE_MANIFEST_MARKER}\r\n`)) return ARCHIVE_MANIFEST_MARKER.length + 2;
  return null;
}

/** 区分压缩包清单与 "[文档: xxx]" 等占位文本。 */
export function isArchiveManifestText(text: string): boolean {
  return manifestStart(text) !== null;
}

function clipped(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…';
}

/** 保留旧清单前缀，剥除机器标记。已存清单的条目名也可能包含任意多的换行。 */
export function archiveManifestDisplayText(text: string): string {
  const start = manifestStart(text);
  if (start === null) return text;
  const body = clipped(text.slice(start), MAX_MANIFEST_CHARS);
  let lines = 1;
  for (const match of body.matchAll(/\r\n|[\r\n\u0085\u2028\u2029]/g)) {
    if (++lines > MAX_CLIENT_ZIP_ENTRIES + 3) return body.slice(0, match.index) + '…';
  }
  return body;
}

function displayName(name: string): string {
  return clipped(name, MAX_NAME_CHARS).replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
}

function formatEntryBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 核心按最后一个 EOCD 签名定位目录，不校验注释长度。先确认单卷尾记录完整，
 * 再排除注释和下载填充，避免注释里的签名被当成目录。空包没有局部文件头。
 */
function directoryView(bytes: Uint8Array): { archive: Uint8Array; directoryStart: number } | null {
  if (bytes.length < EOCD_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const first = view.getUint32(0, true);
  if (first !== LOCAL_FILE_HEADER_SIGNATURE && first !== EOCD && first !== ZIP64_EOCD) return null;

  const min = Math.max(0, bytes.length - EOCD_SIZE - 0xffff - MAX_ZIP_PADDING);
  for (let pos = bytes.length - EOCD_SIZE; pos >= min; pos--) {
    if (view.getUint32(pos, true) !== EOCD) continue;
    const end = pos + EOCD_SIZE + view.getUint16(pos + 20, true);
    if (end > bytes.length || bytes.length - end > MAX_ZIP_PADDING) continue;
    let count = view.getUint16(pos + 8, true);
    if (count !== view.getUint16(pos + 10, true)) continue;
    let directorySize = view.getUint32(pos + 12, true);
    let directoryStart = view.getUint32(pos + 16, true);
    let directoryEnd = pos;

    const locator = pos - ZIP64_LOCATOR_SIZE;
    const zip64 = locator >= 0 && view.getUint32(locator, true) === ZIP64_LOCATOR;
    if (zip64) {
      if (view.getUint32(locator + 4, true) !== 0 || view.getUint32(locator + 16, true) !== 1) continue;
      directoryEnd = readSafeU64(view, locator + 8);
      if (directoryEnd + ZIP64_EOCD_SIZE > locator || view.getUint32(directoryEnd, true) !== ZIP64_EOCD) continue;
      if (directoryEnd + 12 + readSafeU64(view, directoryEnd + 4) !== locator) continue;
      if (view.getBigUint64(directoryEnd + 16, true) !== 0n) continue;
      count = readSafeU64(view, directoryEnd + 32);
      if (count !== readSafeU64(view, directoryEnd + 24)) continue;
      directorySize = readSafeU64(view, directoryEnd + 40);
      directoryStart = readSafeU64(view, directoryEnd + 48);
    } else if (view.getUint32(pos + 4, true) !== 0) continue;

    if (directoryStart + directorySize !== directoryEnd) continue;
    if ((count === 0) !== (directoryEnd === 0) || (count > 0) !== (first === LOCAL_FILE_HEADER_SIGNATURE)) continue;
    // 普通 ZIP 的中央目录紧邻 EOCD，可兼容少量非空白下载填充。
    if ((zip64 || pos === 0) && bytes.subarray(end).some(byte => ![0, 9, 10, 13, 32].includes(byte))) continue;
    return { archive: bytes.subarray(0, pos + EOCD_SIZE), directoryStart };
  }
  return null;
}

/** 保持原有路径显示与同名覆盖规则，不将路径用于文件系统操作。 */
function entryPath(name: string): string {
  if (!name.includes('/')) return name;
  const parts: string[] = name.startsWith('/') ? [''] : [];
  for (const part of name.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

async function readZipFiles(bytes: Uint8Array): Promise<Map<string, number> | null> {
  const directory = directoryView(bytes);
  if (!directory) return null;

  // 只解析中央目录，分别限制目录项对象数和解码前的元数据体积。
  const { ZipReader, memoryZipSource } = await import('../../../../../host/platform/zip/core/index.ts');
  let unicodeNames: Map<number, string> | undefined;
  const zip = await ZipReader.open(memoryZipSource(directory.archive), {
    maxEntries: 100_000,
    maxCentralDirectoryBytes: 16 * 1024 * 1024,
    onUnicodeDisplayName(index, name) {
      (unicodeNames ??= new Map()).set(index, name);
    },
  });

  const files = new Map<string, number>();
  for (const entry of zip.entries) {
    // 仅用目录元数据排除越界条目和不支持的文件，无需打开条目流。
    if (entry.localHeaderOffset + LOCAL_FILE_HEADER_SIZE + entry.compressedSize > directory.directoryStart
      || (entry.flags & FLAG_ENCRYPTED) || entry.compression === 'unsupported'
      || (entry.compression === 'stored' && entry.size !== entry.compressedSize)) return null;
    const mode = zipUnixMode(entry.versionMadeBy, entry.externalAttributes) ?? 0;
    if (entry.isDirectory || (entry.externalAttributes & 0x10) || (mode & 0o170000) === 0o040000) continue;
    const name = entryPath(unicodeNames?.get(entry.index) ?? entry.name);
    if (name && !name.startsWith('__MACOSX/')) files.set(name, entry.size);
  }
  return files;
}

/** 后端未预写清单时从 ZIP 中央目录生成只读预览。 */
export async function buildZipManifestFromBytes(
  buffer: ArrayBuffer,
  fileName: string,
): Promise<string | null> {
  if (buffer.byteLength > MAX_CLIENT_ZIP_BYTES) return null;
  const files = await readZipFiles(new Uint8Array(buffer)).catch(() => null);
  if (!files) return null;

  let total = 0;
  for (const size of files.values()) total += size;
  if (!Number.isSafeInteger(total)) return null;
  const lines = [
    `${displayName(fileName)} (${files.size} files · ${formatEntryBytes(total)})`,
    '─'.repeat(32),
  ];
  const names = [...files.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of names.slice(0, MAX_CLIENT_ZIP_ENTRIES)) {
    lines.push(`${displayName(name)}  (${formatEntryBytes(files.get(name)!)})`);
  }
  if (files.size > MAX_CLIENT_ZIP_ENTRIES) {
    lines.push(`... (+${files.size - MAX_CLIENT_ZIP_ENTRIES} more)`);
  }
  return lines.join('\n');
}

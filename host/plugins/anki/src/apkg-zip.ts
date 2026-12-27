/**
 * APKG 的最小 ZIP 读写实现（`apkg_exporter_service.rs:1866-2072` 的 `zip` crate 用法，
 * 以及 `apkg_importer_service.rs` 的 `ZipArchive` 只读扫描）。
 *
 * APKG 是一个 zip 包：`collection.anki2` + `media` + 数字命名的媒体条目。
 * 这里只实现 stored / deflate 条目、无加密、无 zip64 的普通包，读写语义与 `zip` crate
 * 的 `FileOptions::default()`（deflated + 1980-01-01 时间戳）一致。
 *
 * 归档大小受 `MAX_APKG_ARCHIVE_BYTES`（256 MiB）限制，远小于 4 GiB，因此不需要 zip64。
 * 字节层只依赖 `Uint8Array`（`src/bytes.ts`）与纯函数 CRC-32；deflate 由本地运行时端口提供
 * （桌面 `node:zlib`，移动端 pako）。
 */
import type { LocalFileSnapshot } from '../../../platform/files/api.ts';
import { crc32 } from '../../../platform/util/crc32.ts';
import { decodeUtf8Lossy } from '../../../platform/util/utf8.ts';
import { latin1Decode, readU16LE, readU32LE, writeU16LE, writeU32LE } from './bytes.ts';
import { ankiLocalRuntime } from './local-runtime.ts';

export { crc32 };

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** 显式控制是否使用 STORE（不压缩）；未指定时对高熵已压缩媒体自动使用 STORE。 */
  store?: boolean;
}

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const VERSION_NEEDED = 20;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_UTF8 = 0x0800;
/** 1980-01-01 00:00:00（DOS 时间），与 `zip::DateTime::default()` 一致。 */
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;

const UTF8_ENCODER = new TextEncoder();

/** 已压缩高熵媒体扩展名：直接 STORE（method = 0），避免浪费 CPU 二次 deflate。 */
const INCOMPRESSIBLE_MEDIA_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.mp3',
  '.ogg',
  '.mp4',
  '.m4a',
  '.zst',
]);

function hasIncompressibleExtension(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return false;
  return INCOMPRESSIBLE_MEDIA_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

function hasCompressedFileMagic(data: Uint8Array): boolean {
  if (data.length < 4) return false;
  const b0 = data[0]!;
  const b1 = data[1]!;
  const b2 = data[2]!;
  const b3 = data[3]!;
  // Zstandard: 28 B5 2F FD
  if (b0 === 0x28 && b1 === 0xb5 && b2 === 0x2f && b3 === 0xfd) return true;
  // JPEG: FF D8 FF
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data.length >= 8
    && b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
  ) return true;
  // WebP: RIFF....WEBP
  if (
    data.length >= 12
    && b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) return true;
  // OGG: OggS
  if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return true;
  // MP3 (ID3 tag): "ID3"
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return true;
  // MP4 / M4A (ISO BMFF): ....ftyp
  if (
    data.length >= 8
    && data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70
  ) return true;
  return false;
}

function extractJsonMediaNameMap(entries: readonly ZipEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  const manifestEntry = entries.find((entry) => entry.name === 'media');
  if (manifestEntry === undefined || manifestEntry.data.length === 0) return map;
  // 跳过 zstd 帧或非 JSON 二进制清单。
  if (manifestEntry.data[0] !== 0x7b) return map;
  try {
    const parsed = JSON.parse(decodeUtf8Lossy(manifestEntry.data)) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return map;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') map.set(key, value);
    }
  } catch {
    return map;
  }
  return map;
}

/** 判定 ZIP 条目是否应直接使用 STORE（method = 0）。 */
export function shouldStoreZipEntry(entry: ZipEntry, mediaFilename?: string): boolean {
  if (entry.store === true) return true;
  if (entry.store === false) return false;
  if (entry.data.length === 0) return true;
  if (hasIncompressibleExtension(entry.name)) return true;
  if (mediaFilename !== undefined && hasIncompressibleExtension(mediaFilename)) return true;
  return hasCompressedFileMagic(entry.data);
}

/**
 * 流式迭代生成 ZIP 二进制分块（local headers + payloads → central directory → EOCD）。
 * 对已压缩高熵媒体自动使用 STORE（method = 0），避免无意义的 deflate 拷贝与 CPU 消耗。
 */
export function* iterateZipChunks(entries: readonly ZipEntry[]): IterableIterator<Uint8Array> {
  const mediaNames = extractJsonMediaNameMap(entries);
  const centralEntries: Uint8Array[] = [];
  let centralDirectoryLength = 0;
  let offset = 0;

  for (const entry of entries) {
    const name = UTF8_ENCODER.encode(entry.name);
    const checksum = crc32(entry.data);

    let method = METHOD_STORE;
    let payload: Uint8Array = entry.data;
    if (!shouldStoreZipEntry(entry, mediaNames.get(entry.name))) {
      const deflated = ankiLocalRuntime().deflateRaw(entry.data);
      if (deflated.length < entry.data.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    const local = new Uint8Array(30);
    writeU32LE(local, LOCAL_HEADER_SIGNATURE, 0);
    writeU16LE(local, VERSION_NEEDED, 4);
    writeU16LE(local, FLAG_UTF8, 6);
    writeU16LE(local, method, 8);
    writeU16LE(local, DOS_TIME, 10);
    writeU16LE(local, DOS_DATE, 12);
    writeU32LE(local, checksum, 14);
    writeU32LE(local, payload.length, 18);
    writeU32LE(local, entry.data.length, 22);
    writeU16LE(local, name.length, 26);
    writeU16LE(local, 0, 28);

    yield local;
    yield name;
    if (payload.length > 0) yield payload;

    const central = new Uint8Array(46);
    writeU32LE(central, CENTRAL_HEADER_SIGNATURE, 0);
    writeU16LE(central, VERSION_NEEDED, 4);
    writeU16LE(central, VERSION_NEEDED, 6);
    writeU16LE(central, FLAG_UTF8, 8);
    writeU16LE(central, method, 10);
    writeU16LE(central, DOS_TIME, 12);
    writeU16LE(central, DOS_DATE, 14);
    writeU32LE(central, checksum, 16);
    writeU32LE(central, payload.length, 20);
    writeU32LE(central, entry.data.length, 24);
    writeU16LE(central, name.length, 28);
    writeU16LE(central, 0, 30);
    writeU16LE(central, 0, 32);
    writeU16LE(central, 0, 34);
    writeU16LE(central, 0, 36);
    writeU32LE(central, 0, 38);
    writeU32LE(central, offset, 42);
    centralEntries.push(central, name);
    centralDirectoryLength += central.length + name.length;

    offset += local.length + name.length + payload.length;
  }

  for (const part of centralEntries) yield part;

  const eocd = new Uint8Array(22);
  writeU32LE(eocd, EOCD_SIGNATURE, 0);
  writeU16LE(eocd, 0, 4);
  writeU16LE(eocd, 0, 6);
  writeU16LE(eocd, entries.length, 8);
  writeU16LE(eocd, entries.length, 10);
  writeU32LE(eocd, centralDirectoryLength, 12);
  writeU32LE(eocd, offset, 16);
  writeU16LE(eocd, 0, 20);
  yield eocd;
}

/** 打包为 zip（文本/SQLite 自动 deflate，已压缩高熵媒体使用 STORE；单次定长拷贝避免双份大缓冲区）。 */
export function buildZip(entries: readonly ZipEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (const chunk of iterateZipChunks(entries)) {
    chunks.push(chunk);
    totalLength += chunk.length;
  }
  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

// ============================================================================
// 有界归档扫描（`apkg_importer_service.rs:453-528`、`1150-1184` 的 `ZipArchive` 用法）
// ============================================================================

/** 归档扫描/条目读取失败原因：与 Rust 侧错误码映射一一对应。 */
export type ZipErrorKind = 'archive' | 'open' | 'limit' | 'decompress';

/** 归档读取错误（调用方按 `kind` 映射到 APKG 错误码与文案）。 */
export class ZipError extends Error {
  readonly kind: ZipErrorKind;
  constructor(kind: ZipErrorKind, message: string) {
    super(message);
    this.name = 'ZipError';
    this.kind = kind;
  }
}

/** 中央目录里的一个条目（位于 zip 索引空间的固定位置）。 */
export interface ZipArchiveEntry {
  readonly flags: number;
  readonly versionMadeBy: number;
  readonly externalAttributes: number;
  readonly index: number;
  readonly name: string;
  readonly method: number;
  /** 中央目录声明的解压后字节数（`ZipFile::size()`）。 */
  readonly declaredSize: number;
  readonly compressedSize: number;
  readonly crc: number;
  readonly localHeaderOffset: number;
}

/** 桌面文件与移动 Worker 的 OPFS 快照均按需分段读取。 */
export type ZipSource = Uint8Array | (LocalFileSnapshot & { verify?(): void });

function range(source: ZipSource, start: number, end: number): Uint8Array {
  const bytes = source instanceof Uint8Array ? source.subarray(start, end) : source.read(start, end);
  if (bytes.length !== end - start) throw new ZipError('archive', 'invalid Zip archive: truncated range');
  return bytes;
}

/**
 * 只读 zip 归档：先完整扫描中央目录（条目数、名称、声明大小），
 * 再按索引/名称做有界读取。`by_name` 语义与 `zip` crate 一致——重名时取最后一个。
 */
export class ZipArchiveReader {
  private readonly data: ZipSource;
  private readonly entries: readonly ZipArchiveEntry[];
  private readonly lastIndexByName: Map<string, number>;

  private constructor(data: ZipSource, entries: ZipArchiveEntry[], lastIndexByName: Map<string, number>) {
    this.data = data;
    this.entries = entries;
    this.lastIndexByName = lastIndexByName;
  }

  /** 解析中央目录，在读取目录前按调用方的条目数上限拒绝超大归档。 */
  static open(source: ZipSource, maxEntries = 0xffff): ZipArchiveReader {
    const size = source instanceof Uint8Array ? source.length : source.size;
    // ZIP 尾记录为 22 字节，注释最长 65535 字节。
    const tailStart = Math.max(0, size - 65_557);
    const tail = range(source, tailStart, size);
    const eocd = findEocd(tail);
    if (eocd < 0) {
      throw new ZipError('archive', 'invalid Zip archive: Could not find central directory end');
    }
    const entryCount = readU16LE(tail, eocd + 10);
    if (entryCount > maxEntries) throw new ZipError('limit', `archive contains more than ${maxEntries} entries`);
    const centralSize = readU32LE(tail, eocd + 12);
    const centralOffset = readU32LE(tail, eocd + 16);
    const centralEnd = centralOffset + centralSize;
    if (centralEnd > tailStart + eocd) {
      throw new ZipError('archive', 'invalid Zip archive: central directory is out of bounds');
    }
    const entries: ZipArchiveEntry[] = [];
    const lastIndexByName = new Map<string, number>();
    // Only the 46-byte header and the name are needed. Skip extra fields and
    // comments by offset instead of loading a whole directory from the snapshot.
    let windowStart = tailStart;
    let data = tail;
    let position = centralOffset;
    for (let index = 0; index < entryCount; index += 1) {
      if (position + 46 > centralEnd) {
        throw new ZipError('archive', 'invalid Zip archive: truncated central directory');
      }
      if (position < windowStart || position + 46 > windowStart + data.length) {
        windowStart = position;
        data = range(source, position, Math.min(centralEnd, position + 46 + 0xffff));
      }
      const cursor = position - windowStart;
      if (readU32LE(data, cursor) !== CENTRAL_HEADER_SIGNATURE) {
        throw new ZipError('archive', 'invalid Zip archive: Invalid central directory header signature');
      }
      const flags = readU16LE(data, cursor + 8);
      const method = readU16LE(data, cursor + 10);
      const crc = readU32LE(data, cursor + 16);
      const compressedSize = readU32LE(data, cursor + 20);
      const declaredSize = readU32LE(data, cursor + 24);
      const nameLength = readU16LE(data, cursor + 28);
      const extraLength = readU16LE(data, cursor + 30);
      const commentLength = readU16LE(data, cursor + 32);
      const localHeaderOffset = readU32LE(data, cursor + 42);
      const nameStart = position + 46;
      position = nameStart + nameLength + extraLength + commentLength;
      if (position > centralEnd) {
        throw new ZipError('archive', 'invalid Zip archive: truncated directory entry');
      }
      const nameBytes = cursor + 46 + nameLength <= data.length
        ? data.subarray(cursor + 46, cursor + 46 + nameLength)
        : range(source, nameStart, nameStart + nameLength);
      const name = decodeEntryName(nameBytes, flags);
      entries.push({ index, name, method, declaredSize, compressedSize, crc, localHeaderOffset, flags,
        versionMadeBy: readU16LE(data, cursor + 4), externalAttributes: readU32LE(data, cursor + 38) });
      // `zip` crate 的 `name_to_index` 后写覆盖先写，因此 `by_name` 取最后一个。
      lastIndexByName.set(name, index);
    }
    return new ZipArchiveReader(source, entries, lastIndexByName);
  }

  get length(): number {
    return this.entries.length;
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** `archive.by_index(index)`：索引越界 / 本地头损坏时抛 {@link ZipError}（kind = `open`）。 */
  entry(index: number): ZipArchiveEntry {
    const entry = this.entries[index];
    if (entry === undefined) {
      throw new ZipError('open', `invalid Zip archive: could not find directory entry ${index}`);
    }
    return entry;
  }

  /** `archive.by_name(name)` 的索引（重名取最后一个）；不存在返回 undefined。 */
  findLastIndexByName(name: string): number | undefined {
    return this.lastIndexByName.get(name);
  }

  /** Validate the local header and data range without inflating the payload. */
  inspectEntry(index: number, limit?: number): { entry: ZipArchiveEntry; payload: Uint8Array } {
    const entry = this.entry(index);
    if (limit !== undefined && entry.declaredSize > limit) {
      throw new ZipError('limit', `entry exceeds the ${limit} byte limit`);
    }
    const size = this.data instanceof Uint8Array ? this.data.length : this.data.size;
    if (entry.localHeaderOffset + 30 > size) {
      throw new ZipError('open', 'invalid Zip archive: truncated local file header');
    }
    const header = range(this.data, entry.localHeaderOffset, entry.localHeaderOffset + 30);
    if (readU32LE(header, 0) !== LOCAL_HEADER_SIGNATURE) {
      throw new ZipError('open', 'invalid Zip archive: Invalid local file header signature');
    }
    const localNameLength = readU16LE(header, 26);
    const localExtraLength = readU16LE(header, 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > size) {
      throw new ZipError('decompress', 'invalid Zip archive: entry data is out of bounds');
    }
    if (entry.method !== METHOD_STORE && entry.method !== METHOD_DEFLATE) {
      throw new ZipError('decompress', `unsupported Zip compression method ${entry.method}`);
    }
    if (entry.method === METHOD_STORE && entry.compressedSize !== entry.declaredSize) {
      throw new ZipError('decompress', 'invalid Zip archive: stored entry size mismatch');
    }
    return { entry, payload: range(this.data, dataStart, dataEnd) };
  }

  /** 读取一个条目并解压。 */
  readEntry(index: number, limit?: number, inflate?: (bytes: Uint8Array, maxBytes: number) => Uint8Array): Uint8Array {
    const bytes = this.readEntryView(index, limit, inflate);
    // Use the typed-array copy even for subclasses whose own slice returns a view.
    return this.data instanceof Uint8Array && this.entry(index).method === METHOD_STORE
      ? Uint8Array.prototype.slice.call(bytes)
      : bytes;
  }

  /** For read-only consumers during import. Stored data can share the archive's
   * backing memory and must not be mutated or retained after the import. */
  readEntryView(index: number, limit?: number, inflate?: (bytes: Uint8Array, maxBytes: number) => Uint8Array): Uint8Array {
    const { entry, payload } = this.inspectEntry(index, limit);
    let bytes = payload;
    if (entry.method === METHOD_DEFLATE) {
      const maxOutputLength = entry.declaredSize + 1;
      try {
        bytes = inflate ? inflate(payload, maxOutputLength) : ankiLocalRuntime().inflateRaw(payload, maxOutputLength);
      } catch (error) {
        if (errorCode(error) === 'ERR_BUFFER_TOO_LARGE') {
          throw new ZipError(limit === entry.declaredSize ? 'limit' : 'decompress', 'invalid Zip archive: uncompressed size exceeds the declared size');
        }
        throw new ZipError('decompress', errorText(error));
      }
    }

    if (limit !== undefined && bytes.length > limit) {
      throw new ZipError('limit', `entry exceeds the ${limit} byte limit`);
    }
    if (bytes.length !== entry.declaredSize) {
      throw new ZipError('decompress', 'invalid Zip archive: entry size mismatch');
    }
    if (crc32(bytes) !== entry.crc) {
      throw new ZipError('decompress', 'invalid Zip archive: Invalid checksum');
    }
    return bytes;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code as string | undefined : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** zip 通用标志位第 11 位：文件名为 UTF-8；否则按单字节编码解码（CP437 的 ASCII 子集）。 */
function decodeEntryName(bytes: Uint8Array, flags: number): string {
  return (flags & FLAG_UTF8) !== 0 ? decodeUtf8Lossy(bytes) : latin1Decode(bytes);
}

/** 读取 zip 全部条目（APKG 测试与诊断用）。 */
export function readZip(data: Uint8Array): Map<string, Uint8Array> {
  const archive = ZipArchiveReader.open(data);
  const entries = new Map<string, Uint8Array>();
  for (let index = 0; index < archive.length; index += 1) {
    entries.set(archive.entry(index).name, archive.readEntry(index));
  }
  return entries;
}

function findEocd(data: Uint8Array): number {
  const lowest = Math.max(0, data.length - 65_557);
  for (let offset = data.length - 22; offset >= lowest; offset -= 1) {
    if (readU32LE(data, offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

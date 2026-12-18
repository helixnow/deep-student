/**
 * APKG 归档扫描：collection 解压、媒体落盘与临时集合库生命周期。
 */
import { decodeUtf8Lossy } from '../../../platform/util/utf8.ts';
import { hostPath as path } from '../../../platform/util/path.ts';
import { ZipArchiveReader, ZipError, type ZipSource } from './apkg-zip.ts';
import type { ApkgMediaReport } from './apkg-types.ts';
import { ioErrorText } from './files.ts';
import { equalBytes } from './bytes.ts';
import { ankiLocalRuntime } from './local-runtime.ts';
import {
  APKG_ERROR_COLLECTION_INVALID,
  APKG_ERROR_COLLECTION_MISSING,
  APKG_ERROR_COLPKG,
  APKG_ERROR_INVALID_ARCHIVE,
  APKG_ERROR_LIMIT_EXCEEDED,
  MAX_MEDIA_MANIFEST_BYTES,
  MEDIA_SKIP_REASON_ENTRY_MISSING,
  MEDIA_SKIP_REASON_ENTRY_OVERSIZED,
  MEDIA_SKIP_REASON_FILENAME_CONFLICT,
  MEDIA_SKIP_REASON_IMPORT_DISABLED,
  MEDIA_SKIP_REASON_IO_ERROR,
  MEDIA_SKIP_REASON_MANIFEST_UNPARSED,
  MEDIA_SKIP_REASON_MEDIA_DIR_UNAVAILABLE,
  MEDIA_SKIP_REASON_ORPHAN_ENTRY,
  MEDIA_SKIP_REASON_UNSAFE_FILENAME,
  SQLITE_HEADER,
  byteLen,
  eqIgnoreAsciiCase,
  rustExtension,
  compareUtf8,
  errorCodeOf,
  errorMessage,
  fileError,
  isAppErrorValue,
  limitError,
  validationError,
  type ApkgImportRuntime,
  type AppErrorValue,
  type ImportLimits,
  type ParsedPackage,
} from './apkg-import-types.ts';
import type { AnkiLogger } from './logger.ts';
import { MediaSkipTracker, sanitizeMediaFilename } from './apkg-import-media.ts';
import { parseCollectionDatabase } from './apkg-import-collection.ts';
import {
  isZstdFrame,
  parseModernMediaManifestDetailed,
  zstdDecompressUpTo,
  zstdDecompressUpToWith,
  type ModernMediaEntry,
} from './apkg-import-zstd.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';

// ============================================================================
// 真实累计解压字节预算（防御 zstd 多条目解压炸弹）
// ============================================================================

class UncompressedBudget {
  private used = 0;
  readonly maxTotal: number;

  constructor(maxTotal: number) {
    this.maxTotal = maxTotal;
  }

  get remaining(): number {
    return Math.max(0, this.maxTotal - this.used);
  }

  overflowError(): AppErrorValue {
    return limitError(
      `APKG uncompressed content exceeds the ${this.maxTotal} byte limit`,
    );
  }

  consume(bytes: number): void {
    this.used += bytes;
    if (!Number.isSafeInteger(this.used) || this.used > this.maxTotal) {
      throw this.overflowError();
    }
  }
}

// ============================================================================
// 集合库字节：SQLite 校验 / zstd 解压
// ============================================================================

export function decodeCollection(
  bytes: Uint8Array,
  limit: number,
  predecoded?: Uint8Array,
): Uint8Array {
  if (predecoded !== undefined) {
    if (!equalBytes(predecoded.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
      throw validationError(
        APKG_ERROR_COLLECTION_INVALID,
        'Decompressed APKG collection is not a SQLite database',
      );
    }
    return predecoded;
  }
  if (equalBytes(bytes.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) return bytes;
  if (!isZstdFrame(bytes)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'APKG collection is neither SQLite nor supported zstd-compressed SQLite',
    );
  }

  let decompressed: { overflow: boolean; data: Uint8Array };
  try {
    decompressed = zstdDecompressUpTo(bytes, limit);
  } catch (error) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      `Failed to decompress APKG collection: ${errorMessage(error)}`,
    );
  }
  if (decompressed.overflow || decompressed.data.length > limit) {
    throw limitError(`Decompressed APKG collection exceeds the ${limit} byte limit`);
  }
  const decoded = decompressed.data;
  if (!equalBytes(decoded.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'Decompressed APKG collection is not a SQLite database',
    );
  }
  return decoded;
}

function decodeCollectionWithBudget(
  bytes: Uint8Array,
  collectionLimit: number,
  budget: UncompressedBudget,
  predecoded?: Uint8Array,
): Uint8Array {
  if (predecoded !== undefined) {
    budget.consume(predecoded.length);
    return decodeCollection(bytes, collectionLimit, predecoded);
  }
  if (equalBytes(bytes.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
    budget.consume(bytes.length);
    return bytes;
  }
  if (!isZstdFrame(bytes)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'APKG collection is neither SQLite nor supported zstd-compressed SQLite',
    );
  }
  const remaining = budget.remaining;
  const budgetTighter = remaining < collectionLimit;
  const decodeLimit = budgetTighter ? remaining : collectionLimit;
  let decompressed: { overflow: boolean; data: Uint8Array };
  try {
    decompressed = zstdDecompressUpTo(bytes, decodeLimit);
  } catch (error) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      `Failed to decompress APKG collection: ${errorMessage(error)}`,
    );
  }
  if (decompressed.overflow || decompressed.data.length > decodeLimit) {
    throw budgetTighter
      ? budget.overflowError()
      : limitError(`Decompressed APKG collection exceeds the ${collectionLimit} byte limit`);
  }
  const decoded = decompressed.data;
  if (!equalBytes(decoded.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'Decompressed APKG collection is not a SQLite database',
    );
  }
  budget.consume(decoded.length);
  return decoded;
}

async function decodeCollectionWithBudgetAsync(
  bytes: Uint8Array,
  collectionLimit: number,
  budget: UncompressedBudget,
  compression: NativeCompression,
): Promise<Uint8Array> {
  if (equalBytes(bytes.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
    budget.consume(bytes.length);
    return bytes;
  }
  if (!isZstdFrame(bytes)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'APKG collection is neither SQLite nor supported zstd-compressed SQLite',
    );
  }
  const remaining = budget.remaining;
  const budgetTighter = remaining < collectionLimit;
  const decodeLimit = budgetTighter ? remaining : collectionLimit;
  let decompressed: { overflow: boolean; data: Uint8Array };
  try {
    decompressed = await zstdDecompressUpToWith(compression, bytes, decodeLimit);
  } catch (error) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      `Failed to decompress APKG collection: ${errorMessage(error)}`,
    );
  }
  if (decompressed.overflow || decompressed.data.length > decodeLimit) {
    throw budgetTighter
      ? budget.overflowError()
      : limitError(`Decompressed APKG collection exceeds the ${collectionLimit} byte limit`);
  }
  const decoded = decompressed.data;
  if (!equalBytes(decoded.subarray(0, SQLITE_HEADER.length), SQLITE_HEADER)) {
    throw validationError(
      APKG_ERROR_COLLECTION_INVALID,
      'Decompressed APKG collection is not a SQLite database',
    );
  }
  budget.consume(decoded.length);
  return decoded;
}

// ============================================================================
// 归档扫描与媒体落盘
// ============================================================================

function isSafeZipEntryName(name: string): boolean {
  if (name === '' || name.startsWith('/') || name.startsWith('\\') || name.includes('\\')) return false;
  if (name === '.' || name.startsWith('./')) return false;
  return !name.split('/').some((part) => part === '..');
}

function isNumericMediaName(name: string): boolean {
  return name !== '' && /^[0-9]+$/.test(name);
}

export function isColpkgSourceName(name: string): boolean {
  const extension = rustExtension(name);
  return extension !== null && eqIgnoreAsciiCase(extension, 'colpkg');
}

export function colpkgUnsupportedError(): AppErrorValue {
  return validationError(
    APKG_ERROR_COLPKG,
    '暂不支持导入 .colpkg 集合包。请在 Anki 中使用「文件 → 导出 → 牌组（.apkg）」按牌组导出后再导入。',
  );
}

function setUniqueEntry(
  slots: { anki21: number | null; anki2: number | null; anki21b: number | null; manifest: number | null },
  slot: 'anki21' | 'anki2' | 'anki21b' | 'manifest',
  index: number,
  name: string,
): void {
  if (slots[slot] !== null) {
    throw validationError(
      APKG_ERROR_INVALID_ARCHIVE,
      `APKG contains duplicate ${name} entries`,
    );
  }
  slots[slot] = index;
}

function readZipEntryBounded(
  archive: ZipArchiveReader,
  index: number,
  limit: number,
  label: string,
): Uint8Array {
  try {
    return archive.readEntry(index, limit);
  } catch (error) {
    if (error instanceof ZipError && error.kind === 'limit') {
      throw limitError(`APKG ${label} exceeds the ${limit} byte limit`);
    }
    if (error instanceof ZipError && error.kind === 'open') {
      throw validationError(
        APKG_ERROR_INVALID_ARCHIVE,
        `Failed to open APKG ${label}: ${error.message}`,
      );
    }
    throw validationError(
      APKG_ERROR_INVALID_ARCHIVE,
      `Failed to decompress APKG ${label}: ${errorMessage(error)}`,
    );
  }
}

type DecodeMediaOutcome =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'oversized' }
  | { kind: 'budget_exceeded' };

/** 把单个媒体条目按包版本与实时累计预算解出，避免解压炸弹耗尽内存。 */
function decodeMediaEntryBounded(
  entryBytes: Uint8Array,
  maxEntryBytes: number,
  budget: UncompressedBudget,
  modernPackage: boolean,
  predecoded?: Uint8Array,
): DecodeMediaOutcome {
  if (modernPackage && predecoded !== undefined) {
    if (predecoded.length > maxEntryBytes) return { kind: 'oversized' };
    if (predecoded.length > budget.remaining) return { kind: 'budget_exceeded' };
    return { kind: 'ok', bytes: predecoded };
  }
  if (!modernPackage || !isZstdFrame(entryBytes)) {
    if (entryBytes.length > maxEntryBytes) return { kind: 'oversized' };
    if (entryBytes.length > budget.remaining) return { kind: 'budget_exceeded' };
    return { kind: 'ok', bytes: entryBytes };
  }
  const remaining = budget.remaining;
  const budgetTighter = remaining < maxEntryBytes;
  const decodeLimit = budgetTighter ? remaining : maxEntryBytes;
  let result: { overflow: boolean; data: Uint8Array };
  try {
    result = zstdDecompressUpTo(entryBytes, decodeLimit);
  } catch (error) {
    throw new Error(errorMessage(error));
  }
  if (result.overflow || result.data.length > decodeLimit) {
    return budgetTighter ? { kind: 'budget_exceeded' } : { kind: 'oversized' };
  }
  return { kind: 'ok', bytes: result.data };
}

/** 异步按需单条目解压（F7 `nativeCompression`），受真实累计预算约束。 */
async function decodeMediaEntryBoundedAsync(
  entryBytes: Uint8Array,
  maxEntryBytes: number,
  budget: UncompressedBudget,
  modernPackage: boolean,
  compression: NativeCompression,
): Promise<DecodeMediaOutcome> {
  if (!modernPackage || !isZstdFrame(entryBytes)) {
    if (entryBytes.length > maxEntryBytes) return { kind: 'oversized' };
    if (entryBytes.length > budget.remaining) return { kind: 'budget_exceeded' };
    return { kind: 'ok', bytes: entryBytes };
  }
  const remaining = budget.remaining;
  const budgetTighter = remaining < maxEntryBytes;
  const decodeLimit = budgetTighter ? remaining : maxEntryBytes;
  let result: { overflow: boolean; data: Uint8Array };
  try {
    result = await zstdDecompressUpToWith(compression, entryBytes, decodeLimit);
  } catch (error) {
    throw new Error(errorMessage(error));
  }
  if (result.overflow || result.data.length > decodeLimit) {
    return budgetTighter ? { kind: 'budget_exceeded' } : { kind: 'oversized' };
  }
  return { kind: 'ok', bytes: result.data };
}

function rollbackCreatedMedia(createdPaths: ReadonlySet<string>): void {
  const local = ankiLocalRuntime();
  for (const writtenPath of createdPaths) {
    try {
      local.remove(writtenPath);
    } catch {
      // ignore rollback cleanup error
    }
  }
}

interface ExtractMediaResult {
  mediaPaths: Map<string, string>;
  createdPaths: Set<string>;
  importedKeys: number;
}

interface CachedSha1Blob {
  readonly targetPath: string;
  readonly size: number;
}

interface PreparedMediaTarget {
  readonly fileName: string;
  readonly target: string;
  readonly entryIndex: number;
  readonly existingMetadata: { kind: string; size: number } | null;
}

function prepareMediaTarget(
  archive: ZipArchiveReader,
  key: string,
  rawName: string,
  mediaDir: string,
  warnings: string[],
  skipTracker: MediaSkipTracker,
): PreparedMediaTarget | null {
  const fileName = sanitizeMediaFilename(rawName);
  if (fileName === null) {
    warnings.push(`媒体清单文件名不安全，已跳过: ${rawName}`);
    skipTracker.record(MEDIA_SKIP_REASON_UNSAFE_FILENAME, rawName);
    return null;
  }
  const target = path.join(mediaDir, fileName);
  // 纵深防御：安全化后的目标必须仍在媒体目录内（zip slip / 路径穿越兜底）。
  if (path.normalize(path.dirname(target)) !== path.normalize(mediaDir)) {
    warnings.push(`媒体目标路径越出媒体目录，已跳过: ${rawName}`);
    skipTracker.record(MEDIA_SKIP_REASON_UNSAFE_FILENAME, rawName);
    return null;
  }

  // 必须先确认包内条目存在，再考虑复用同名目标。
  const entryIndex = archive.findLastIndexByName(key);
  if (entryIndex === undefined) {
    warnings.push(`媒体清单声明的条目在包内缺失，已跳过: ${key} (${fileName})`);
    skipTracker.record(MEDIA_SKIP_REASON_ENTRY_MISSING, fileName);
    return null;
  }

  let existingMetadata: { kind: string; size: number } | null = null;
  try {
    const stats = ankiLocalRuntime().lstat(target);
    if (stats.kind !== 'file') {
      warnings.push(`媒体目标已存在但不是普通文件，已跳过: ${fileName}`);
      skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
      return null;
    }
    existingMetadata = stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(`检查媒体目标失败，已跳过 ${fileName}: ${ioErrorText(error)}`);
      skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
      return null;
    }
    existingMetadata = null;
  }

  return { fileName, target, entryIndex, existingMetadata };
}

function commitMediaBytes(
  bytes: Uint8Array,
  rawName: string,
  prepared: PreparedMediaTarget,
  entryMeta: ModernMediaEntry,
  mediaPaths: Map<string, string>,
  createdPaths: Set<string>,
  writtenBySha1: Map<string, CachedSha1Blob>,
  warnings: string[],
  skipTracker: MediaSkipTracker,
): boolean {
  const { fileName, target, existingMetadata } = prepared;
  if (existingMetadata !== null) {
    try {
      const existingBytes = ankiLocalRuntime().readBytes(target);
      if (equalBytes(bytes, existingBytes)) {
        mediaPaths.set(rawName, target);
        if (fileName !== rawName && !mediaPaths.has(fileName)) mediaPaths.set(fileName, target);
        if (entryMeta.sha1Hex !== null && !writtenBySha1.has(entryMeta.sha1Hex)) {
          writtenBySha1.set(entryMeta.sha1Hex, { targetPath: target, size: bytes.length });
        }
        return true;
      }
      warnings.push(`媒体目录已有同名但内容不同的文件，已跳过: ${fileName}`);
      skipTracker.record(MEDIA_SKIP_REASON_FILENAME_CONFLICT, fileName);
      return false;
    } catch (error) {
      warnings.push(`校验同名媒体内容失败，已跳过 ${fileName}: ${ioErrorText(error)}`);
      skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
      return false;
    }
  }

  try {
    // create_new 语义（O_CREAT|O_EXCL）：拒绝符号链接、绝不截断既有路径。
    ankiLocalRuntime().writeBytes(target, bytes, { exclusive: true });
    createdPaths.add(target);
  } catch (error) {
    warnings.push(`创建媒体文件失败，已跳过 ${fileName}: ${ioErrorText(error)}`);
    skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
    return false;
  }
  mediaPaths.set(rawName, target);
  if (fileName !== rawName && !mediaPaths.has(fileName)) mediaPaths.set(fileName, target);
  if (entryMeta.sha1Hex !== null && !writtenBySha1.has(entryMeta.sha1Hex)) {
    writtenBySha1.set(entryMeta.sha1Hex, { targetPath: target, size: bytes.length });
  }
  return true;
}

function tryReuseSha1Blob(
  cached: CachedSha1Blob,
  rawName: string,
  prepared: PreparedMediaTarget,
  limits: ImportLimits,
  budget: UncompressedBudget,
  mediaPaths: Map<string, string>,
  createdPaths: Set<string>,
  warnings: string[],
  skipTracker: MediaSkipTracker,
): boolean {
  const { fileName, target, existingMetadata } = prepared;
  if (cached.size > limits.maxEntryBytes) {
    warnings.push(`媒体文件解压后超过 ${limits.maxEntryBytes} 字节上限，已跳过: ${fileName}`);
    skipTracker.record(MEDIA_SKIP_REASON_ENTRY_OVERSIZED, fileName);
    return false;
  }
  if (existingMetadata !== null) {
    try {
      const same = target === cached.targetPath
        || equalBytes(ankiLocalRuntime().readBytes(cached.targetPath), ankiLocalRuntime().readBytes(target));
      if (same) {
        mediaPaths.set(rawName, target);
        if (fileName !== rawName && !mediaPaths.has(fileName)) mediaPaths.set(fileName, target);
        return true;
      }
      warnings.push(`媒体目录已有同名但内容不同的文件，已跳过: ${fileName}`);
      skipTracker.record(MEDIA_SKIP_REASON_FILENAME_CONFLICT, fileName);
      return false;
    } catch (error) {
      warnings.push(`校验同名媒体内容失败，已跳过 ${fileName}: ${ioErrorText(error)}`);
      skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
      return false;
    }
  }

  budget.consume(cached.size);
  try {
    const cachedBytes = ankiLocalRuntime().readBytes(cached.targetPath);
    ankiLocalRuntime().writeBytes(target, cachedBytes, { exclusive: true });
    createdPaths.add(target);
  } catch (error) {
    warnings.push(`创建媒体文件失败，已跳过 ${fileName}: ${ioErrorText(error)}`);
    skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, fileName);
    return false;
  }
  mediaPaths.set(rawName, target);
  if (fileName !== rawName && !mediaPaths.has(fileName)) mediaPaths.set(fileName, target);
  return true;
}

function sortManifestEntries(
  manifestEntries: ReadonlyMap<string, ModernMediaEntry>,
): Array<[string, ModernMediaEntry]> {
  // 按清单键排序，保证告警/报告顺序稳定可测：先字节长度，再字典序（数字键即数值序）。
  return [...manifestEntries.entries()].sort((left, right) => {
    const leftKey = left[0];
    const rightKey = right[0];
    return byteLen(leftKey) - byteLen(rightKey) || compareUtf8(leftKey, rightKey);
  });
}

function extractDeclaredMedia(
  archive: ZipArchiveReader,
  manifestEntries: ReadonlyMap<string, ModernMediaEntry>,
  mediaDir: string,
  limits: ImportLimits,
  budget: UncompressedBudget,
  warnings: string[],
  skipTracker: MediaSkipTracker,
  modernPackage: boolean,
  predecoded: ReadonlyMap<number, Uint8Array>,
): ExtractMediaResult {
  const mediaPaths = new Map<string, string>();
  const createdPaths = new Set<string>();
  let importedKeys = 0;
  if (manifestEntries.size === 0) return { mediaPaths, createdPaths, importedKeys };

  try {
    ankiLocalRuntime().mkdirp(mediaDir);
  } catch (error) {
    warnings.push(
      `创建媒体目录失败，本次导入跳过全部媒体 (${mediaDir}): ${ioErrorText(error)}`,
    );
    const names = [...manifestEntries.values()].map((entry) => entry.name).sort(compareUtf8);
    for (const name of names) skipTracker.record(MEDIA_SKIP_REASON_MEDIA_DIR_UNAVAILABLE, name);
    return { mediaPaths, createdPaths, importedKeys };
  }

  const writtenBySha1 = new Map<string, CachedSha1Blob>();
  try {
    for (const [key, entryMeta] of sortManifestEntries(manifestEntries)) {
      const rawName = entryMeta.name;
      const prepared = prepareMediaTarget(archive, key, rawName, mediaDir, warnings, skipTracker);
      if (prepared === null) continue;

      if (modernPackage && entryMeta.sha1Hex !== null) {
        const cached = writtenBySha1.get(entryMeta.sha1Hex);
        if (cached !== undefined && (entryMeta.size === null || cached.size === entryMeta.size)) {
          if (tryReuseSha1Blob(
            cached, rawName, prepared, limits, budget, mediaPaths, createdPaths, warnings, skipTracker,
          )) {
            importedKeys += 1;
          }
          continue;
        }
      }

      let entryBytes: Uint8Array;
      try {
        entryBytes = archive.readEntry(prepared.entryIndex);
      } catch (error) {
        warnings.push(`解压媒体文件失败，已跳过 ${prepared.fileName}: ${errorMessage(error)}`);
        skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, prepared.fileName);
        continue;
      }

      let outcome: DecodeMediaOutcome;
      try {
        outcome = decodeMediaEntryBounded(
          entryBytes,
          limits.maxEntryBytes,
          budget,
          modernPackage,
          modernPackage ? predecoded.get(prepared.entryIndex) : undefined,
        );
      } catch (error) {
        warnings.push(`解压媒体文件失败，已跳过 ${prepared.fileName}: ${errorMessage(error)}`);
        skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, prepared.fileName);
        continue;
      }

      if (outcome.kind === 'budget_exceeded') {
        throw budget.overflowError();
      }
      if (outcome.kind === 'oversized') {
        warnings.push(`媒体文件解压后超过 ${limits.maxEntryBytes} 字节上限，已跳过: ${prepared.fileName}`);
        skipTracker.record(MEDIA_SKIP_REASON_ENTRY_OVERSIZED, prepared.fileName);
        continue;
      }
      budget.consume(outcome.bytes.length);

      if (commitMediaBytes(
        outcome.bytes,
        rawName,
        prepared,
        entryMeta,
        mediaPaths,
        createdPaths,
        writtenBySha1,
        warnings,
        skipTracker,
      )) {
        importedKeys += 1;
      }
    }
  } catch (error) {
    rollbackCreatedMedia(createdPaths);
    throw error;
  }
  return { mediaPaths, createdPaths, importedKeys };
}

async function extractDeclaredMediaAsync(
  archive: ZipArchiveReader,
  manifestEntries: ReadonlyMap<string, ModernMediaEntry>,
  mediaDir: string,
  limits: ImportLimits,
  budget: UncompressedBudget,
  warnings: string[],
  skipTracker: MediaSkipTracker,
  modernPackage: boolean,
  compression: NativeCompression,
): Promise<ExtractMediaResult> {
  const mediaPaths = new Map<string, string>();
  const createdPaths = new Set<string>();
  let importedKeys = 0;
  if (manifestEntries.size === 0) return { mediaPaths, createdPaths, importedKeys };

  try {
    ankiLocalRuntime().mkdirp(mediaDir);
  } catch (error) {
    warnings.push(
      `创建媒体目录失败，本次导入跳过全部媒体 (${mediaDir}): ${ioErrorText(error)}`,
    );
    const names = [...manifestEntries.values()].map((entry) => entry.name).sort(compareUtf8);
    for (const name of names) skipTracker.record(MEDIA_SKIP_REASON_MEDIA_DIR_UNAVAILABLE, name);
    return { mediaPaths, createdPaths, importedKeys };
  }

  const persist = ankiLocalRuntime().persistFile;
  const writtenBySha1 = new Map<string, CachedSha1Blob>();
  try {
    for (const [key, entryMeta] of sortManifestEntries(manifestEntries)) {
      const rawName = entryMeta.name;
      const prepared = prepareMediaTarget(archive, key, rawName, mediaDir, warnings, skipTracker);
      if (prepared === null) continue;

      if (modernPackage && entryMeta.sha1Hex !== null) {
        const cached = writtenBySha1.get(entryMeta.sha1Hex);
        if (cached !== undefined && (entryMeta.size === null || cached.size === entryMeta.size)) {
          if (tryReuseSha1Blob(
            cached, rawName, prepared, limits, budget, mediaPaths, createdPaths, warnings, skipTracker,
          )) {
            if (persist && !prepared.existingMetadata) await persist(prepared.target);
            importedKeys += 1;
          }
          continue;
        }
      }

      let entryBytes: Uint8Array;
      try {
        entryBytes = archive.readEntry(prepared.entryIndex);
      } catch (error) {
        warnings.push(`解压媒体文件失败，已跳过 ${prepared.fileName}: ${errorMessage(error)}`);
        skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, prepared.fileName);
        continue;
      }

      let outcome: DecodeMediaOutcome;
      try {
        outcome = await decodeMediaEntryBoundedAsync(
          entryBytes,
          limits.maxEntryBytes,
          budget,
          modernPackage,
          compression,
        );
      } catch (error) {
        warnings.push(`解压媒体文件失败，已跳过 ${prepared.fileName}: ${errorMessage(error)}`);
        skipTracker.record(MEDIA_SKIP_REASON_IO_ERROR, prepared.fileName);
        continue;
      }

      if (outcome.kind === 'budget_exceeded') {
        throw budget.overflowError();
      }
      if (outcome.kind === 'oversized') {
        warnings.push(`媒体文件解压后超过 ${limits.maxEntryBytes} 字节上限，已跳过: ${prepared.fileName}`);
        skipTracker.record(MEDIA_SKIP_REASON_ENTRY_OVERSIZED, prepared.fileName);
        continue;
      }
      budget.consume(outcome.bytes.length);

      if (commitMediaBytes(
        outcome.bytes,
        rawName,
        prepared,
        entryMeta,
        mediaPaths,
        createdPaths,
        writtenBySha1,
        warnings,
        skipTracker,
      )) {
        // 提交后再取下一项，避免 OPFS 写队列保留整个媒体目录的解压数据。
        if (persist && !prepared.existingMetadata) await persist(prepared.target);
        importedKeys += 1;
      }
    }
  } catch (error) {
    rollbackCreatedMedia(createdPaths);
    throw error;
  }
  return { mediaPaths, createdPaths, importedKeys };
}

interface ScannedArchive {
  readonly archive: ZipArchiveReader;
  readonly slots: {
    anki21: number | null;
    anki2: number | null;
    anki21b: number | null;
    manifest: number | null;
  };
  readonly numericMedia: Set<string>;
  readonly collectionIndex: number;
  readonly modernPackage: boolean;
}

function scanArchiveHeaders(archiveBytes: ZipSource, limits: ImportLimits): ScannedArchive {
  let archive: ZipArchiveReader;
  try {
    archive = ZipArchiveReader.open(archiveBytes);
  } catch (error) {
    throw validationError(APKG_ERROR_INVALID_ARCHIVE, `Invalid APKG zip archive: ${errorMessage(error)}`);
  }
  if (archive.isEmpty) {
    throw validationError(APKG_ERROR_INVALID_ARCHIVE, 'APKG archive is empty');
  }
  if (archive.length > limits.maxEntries) {
    throw limitError(`APKG archive contains more than ${limits.maxEntries} entries`);
  }

  const slots: {
    anki21: number | null;
    anki2: number | null;
    anki21b: number | null;
    manifest: number | null;
  } = { anki21: null, anki2: null, anki21b: null, manifest: null };
  const numericMedia = new Set<string>();
  let totalDeclared = 0;

  for (let index = 0; index < archive.length; index += 1) {
    const entry = archive.entry(index);
    const name = entry.name;
    if (!isSafeZipEntryName(name)) {
      throw validationError(APKG_ERROR_INVALID_ARCHIVE, `APKG contains an unsafe zip entry path: ${name}`);
    }
    if (entry.declaredSize > limits.maxEntryBytes) {
      throw limitError(`APKG entry ${name} exceeds the ${limits.maxEntryBytes} byte limit`);
    }
    totalDeclared += entry.declaredSize;
    if (!Number.isSafeInteger(totalDeclared)) {
      throw limitError('APKG uncompressed size overflow');
    }
    if (totalDeclared > limits.maxTotalUncompressedBytes) {
      throw limitError(
        `APKG uncompressed content exceeds the ${limits.maxTotalUncompressedBytes} byte limit`,
      );
    }

    switch (name) {
      case 'collection.anki21':
        setUniqueEntry(slots, 'anki21', index, name);
        break;
      case 'collection.anki2':
        setUniqueEntry(slots, 'anki2', index, name);
        break;
      case 'collection.anki21b':
        setUniqueEntry(slots, 'anki21b', index, name);
        break;
      case 'media':
        setUniqueEntry(slots, 'manifest', index, name);
        break;
      default:
        if (isNumericMediaName(name) && numericMedia.has(name)) {
          throw validationError(APKG_ERROR_INVALID_ARCHIVE, `APKG contains duplicate media entry ${name}`);
        }
        if (isNumericMediaName(name)) numericMedia.add(name);
        break;
    }
  }

  // 集合优先级：legacy anki21 → 现代 anki21b → anki2。
  // 现代包里的 collection.anki2 只是“请升级 Anki”占位库，anki21b 必须先于 anki2；
  // 同时携带 legacy anki21 时仍优先走成熟的 legacy 路径。
  let collectionIndex: number;
  let modernPackage: boolean;
  if (slots.anki21 !== null) {
    collectionIndex = slots.anki21;
    modernPackage = false;
  } else if (slots.anki21b !== null) {
    collectionIndex = slots.anki21b;
    modernPackage = true;
  } else if (slots.anki2 !== null) {
    collectionIndex = slots.anki2;
    modernPackage = false;
  } else {
    throw validationError(
      APKG_ERROR_COLLECTION_MISSING,
      'APKG does not contain collection.anki21, collection.anki21b or collection.anki2',
    );
  }

  return { archive, slots, numericMedia, collectionIndex, modernPackage };
}

function parseLegacyManifestJson(manifest: Uint8Array, manifestEntries: Map<string, ModernMediaEntry>): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8Lossy(manifest)) as unknown;
  } catch (error) {
    throw validationError(
      APKG_ERROR_INVALID_ARCHIVE,
      `APKG media manifest is invalid JSON: ${errorMessage(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw validationError(
      APKG_ERROR_INVALID_ARCHIVE,
      'APKG media manifest is invalid JSON: invalid type: expected map',
    );
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw validationError(
        APKG_ERROR_INVALID_ARCHIVE,
        'APKG media manifest is invalid JSON: invalid type: expected string',
      );
    }
    manifestEntries.set(key, { name: value, size: null, sha1Hex: null });
  }
}

function validateManifestKeys(
  manifestEntries: ReadonlyMap<string, ModernMediaEntry>,
  declaredMedia: Set<string>,
): void {
  for (const key of manifestEntries.keys()) {
    if (!isNumericMediaName(key)) {
      throw validationError(
        APKG_ERROR_INVALID_ARCHIVE,
        `APKG media manifest contains an invalid key: ${key}`,
      );
    }
    declaredMedia.add(key);
  }
}

function finalizeParsedPackage(
  runtime: ApkgImportRuntime,
  limits: ImportLimits,
  modernPackage: boolean,
  collectionBytes: Uint8Array,
  mediaDir: string | null,
  declaredMedia: ReadonlySet<string>,
  mediaPaths: ReadonlyMap<string, string>,
  createdMediaPaths: ReadonlySet<string>,
  mediaImported: number,
  skipTracker: MediaSkipTracker,
  mediaWarnings: readonly string[],
  mediaToPersist?: Set<string>,
): ParsedPackage {
  const mediaSkipped = Math.max(0, declaredMedia.size - mediaImported);
  const mediaReport: ApkgMediaReport = {
    declared: declaredMedia.size,
    imported: mediaImported,
    skipped: mediaSkipped,
    skips: skipTracker.intoSkips(),
    mediaDir: mediaDir !== null && declaredMedia.size > 0 ? mediaDir : null,
  };

  let collectionPath: string | undefined;
  let packageResult: ParsedPackage;
  try {
    collectionPath = writeTemporaryCollection(runtime.tempDir, collectionBytes);
    packageResult = parseCollectionDatabase(
      runtime,
      collectionPath,
      limits.maxMaterializedCardBytes,
      mediaPaths,
      modernPackage,
    );
  } catch (collectionErr) {
    // 集合库校验失败时原子回滚本次新建的媒体文件，避免坏包/恶意包残留脏媒体
    rollbackCreatedMedia(createdMediaPaths);
    throw collectionErr;
  } finally {
    try {
      const local = ankiLocalRuntime();
      if (collectionPath !== undefined) {
        if (local.collections) local.collections.remove(collectionPath);
        else local.remove(collectionPath);
      }
    } catch (error) {
      runtime.logger.warn(`[apkg_import] 清理临时集合文件失败: ${ioErrorText(error)}`);
    }
  }
  if (mediaToPersist) for (const filePath of createdMediaPaths) mediaToPersist.add(filePath);

  packageResult.mediaSkipped = mediaSkipped;
  packageResult.mediaImported = mediaImported;
  packageResult.mediaReport = mediaReport;
  packageResult.warnings.push(...mediaWarnings);
  return packageResult;
}

/**
 * 兼容导出：有界预解压归档内 zstd 条目（先检查 `maxEntries`，并受累计真实解压字节预算约束）。
 * 正常异步导入路径已切换为按需单条目流式解压，不再把全部媒体预载进内存。
 */
export async function predecodeArchiveZstdEntries(
  archiveBytes: ZipSource,
  limits: ImportLimits,
  compression: NativeCompression,
  logger?: Pick<AnkiLogger, 'debug'>,
): Promise<Map<number, Uint8Array>> {
  const predecoded = new Map<number, Uint8Array>();
  let archive: ZipArchiveReader;
  try {
    archive = ZipArchiveReader.open(archiveBytes);
  } catch {
    return predecoded;
  }
  if (archive.length > limits.maxEntries) {
    throw limitError(`APKG archive contains more than ${limits.maxEntries} entries`);
  }
  const budget = new UncompressedBudget(limits.maxTotalUncompressedBytes);
  for (let index = 0; index < archive.length; index += 1) {
    let name: string;
    try {
      name = archive.entry(index).name;
    } catch {
      continue;
    }
    let entryLimit: number;
    let readLimit: number | undefined;
    if (name === 'collection.anki21' || name === 'collection.anki2' || name === 'collection.anki21b') {
      entryLimit = limits.maxCollectionBytes;
      readLimit = entryLimit;
    } else if (name === 'media') {
      entryLimit = MAX_MEDIA_MANIFEST_BYTES;
      readLimit = entryLimit;
    } else if (isNumericMediaName(name)) {
      entryLimit = limits.maxEntryBytes;
      readLimit = undefined;
    } else {
      continue;
    }
    let raw: Uint8Array;
    try {
      raw = archive.readEntry(index, readLimit);
    } catch {
      continue;
    }
    if (!isZstdFrame(raw)) continue;
    const remaining = budget.remaining;
    const budgetTighter = remaining < entryLimit;
    const decodeLimit = budgetTighter ? remaining : entryLimit;
    try {
      const decoded = await zstdDecompressUpToWith(compression, raw, decodeLimit);
      if (decoded.overflow || decoded.data.length > decodeLimit) {
        if (budgetTighter) throw budget.overflowError();
        continue;
      }
      budget.consume(decoded.data.length);
      predecoded.set(index, decoded.data);
    } catch (error) {
      if (isAppErrorValue(error) && errorCodeOf(error) === APKG_ERROR_LIMIT_EXCEEDED) throw error;
      logger?.debug(
        `[apkg_import] native zstd 预解压跳过 ${name}: ${errorMessage(error)}`,
      );
    }
  }
  return predecoded;
}

/** 异步路径入口：先校验条目数/头信息，再按需逐条目使用 F7 `nativeCompression` 流式解压并累计预算。 */
export async function parseArchiveWithNativeCompression(
  archiveBytes: ZipSource,
  limits: ImportLimits,
  runtime: ApkgImportRuntime,
  mediaDir: string | null,
): Promise<ParsedPackage> {
  const compression = runtime.compression;
  const local = ankiLocalRuntime();
  if (mediaDir) await local.readyForMedia?.();
  if (compression === null || compression === undefined) {
    const files = new Set<string>();
    const parsed = parseArchive(archiveBytes, limits, runtime, mediaDir, undefined, files);
    try {
      if (local.persistFile) for (const filePath of files) await local.persistFile(filePath);
      return parsed;
    } catch (error) {
      rollbackCreatedMedia(files);
      throw error;
    }
  }

  const { archive, slots, numericMedia, collectionIndex, modernPackage } = scanArchiveHeaders(
    archiveBytes,
    limits,
  );
  const budget = new UncompressedBudget(limits.maxTotalUncompressedBytes);

  const encodedCollection = readZipEntryBounded(
    archive,
    collectionIndex,
    limits.maxCollectionBytes,
    'collection database',
  );
  const collectionBytes = await decodeCollectionWithBudgetAsync(
    encodedCollection,
    limits.maxCollectionBytes,
    budget,
    compression,
  );

  const declaredMedia = new Set<string>();
  const manifestEntries = new Map<string, ModernMediaEntry>();
  const mediaWarnings: string[] = [];
  let manifestUnparsed = false;
  if (slots.manifest !== null) {
    const manifest = readZipEntryBounded(
      archive,
      slots.manifest,
      MAX_MEDIA_MANIFEST_BYTES,
      'media manifest',
    );
    if (modernPackage) {
      try {
        let decodedManifest = manifest;
        if (isZstdFrame(manifest)) {
          const remaining = budget.remaining;
          const budgetTighter = remaining < MAX_MEDIA_MANIFEST_BYTES;
          const decodeLimit = budgetTighter ? remaining : MAX_MEDIA_MANIFEST_BYTES;
          const result = await zstdDecompressUpToWith(compression, manifest, decodeLimit);
          if (result.overflow || result.data.length > decodeLimit) {
            if (budgetTighter) throw budget.overflowError();
            throw new Error(`解压后的媒体清单超过 ${MAX_MEDIA_MANIFEST_BYTES} 字节上限`);
          }
          decodedManifest = result.data;
        }
        budget.consume(decodedManifest.length);
        for (const [key, entry] of parseModernMediaManifestDetailed(manifest, decodedManifest)) {
          manifestEntries.set(key, entry);
        }
      } catch (error) {
        if (isAppErrorValue(error) && errorCodeOf(error) === APKG_ERROR_LIMIT_EXCEEDED) throw error;
        manifestUnparsed = true;
        mediaWarnings.push(
          `现代 APKG 媒体清单解析失败，本次导入跳过全部媒体: ${errorMessage(error)}`,
        );
      }
    } else {
      budget.consume(manifest.length);
      parseLegacyManifestJson(manifest, manifestEntries);
    }
    validateManifestKeys(manifestEntries, declaredMedia);
  }
  for (const key of numericMedia) declaredMedia.add(key);

  const skipTracker = new MediaSkipTracker();
  let mediaPaths = new Map<string, string>();
  let createdMediaPaths = new Set<string>();
  let mediaImported = 0;
  if (mediaDir !== null) {
    if (manifestUnparsed) {
      const keys = [...declaredMedia].sort(compareUtf8);
      for (const key of keys) skipTracker.record(MEDIA_SKIP_REASON_MANIFEST_UNPARSED, key);
    } else {
      const extracted = await extractDeclaredMediaAsync(
        archive,
        manifestEntries,
        mediaDir,
        limits,
        budget,
        mediaWarnings,
        skipTracker,
        modernPackage,
        compression,
      );
      mediaPaths = extracted.mediaPaths;
      createdMediaPaths = extracted.createdPaths;
      mediaImported = extracted.importedKeys;
      const orphans = [...numericMedia]
        .filter((key) => !manifestEntries.has(key))
        .sort(compareUtf8);
      for (const key of orphans) {
        mediaWarnings.push(`包内数字媒体条目未出现在 media 清单中，已跳过: ${key}`);
        skipTracker.record(MEDIA_SKIP_REASON_ORPHAN_ENTRY, key);
      }
    }
  } else {
    const names = [...declaredMedia]
      .map((key) => manifestEntries.get(key)?.name ?? key)
      .sort(compareUtf8);
    for (const name of names) skipTracker.record(MEDIA_SKIP_REASON_IMPORT_DISABLED, name);
  }

  return finalizeParsedPackage(
    runtime,
    limits,
    modernPackage,
    collectionBytes,
    mediaDir,
    declaredMedia,
    mediaPaths,
    createdMediaPaths,
    mediaImported,
    skipTracker,
    mediaWarnings,
  );
}

/** `parse_archive`：扫描归档 → 集合库 → 按需媒体落盘（受真实累计解压字节预算约束）。 */
export function parseArchive(
  archiveBytes: ZipSource,
  limits: ImportLimits,
  runtime: ApkgImportRuntime,
  mediaDir: string | null,
  predecoded: ReadonlyMap<number, Uint8Array> = new Map(),
  mediaToPersist?: Set<string>,
): ParsedPackage {
  const { archive, slots, numericMedia, collectionIndex, modernPackage } = scanArchiveHeaders(
    archiveBytes,
    limits,
  );
  const budget = new UncompressedBudget(limits.maxTotalUncompressedBytes);

  const encodedCollection = readZipEntryBounded(
    archive,
    collectionIndex,
    limits.maxCollectionBytes,
    'collection database',
  );
  const collectionBytes = decodeCollectionWithBudget(
    encodedCollection,
    limits.maxCollectionBytes,
    budget,
    predecoded.get(collectionIndex),
  );

  const declaredMedia = new Set<string>();
  const manifestEntries = new Map<string, ModernMediaEntry>();
  const mediaWarnings: string[] = [];
  let manifestUnparsed = false;
  if (slots.manifest !== null) {
    const manifest = readZipEntryBounded(
      archive,
      slots.manifest,
      MAX_MEDIA_MANIFEST_BYTES,
      'media manifest',
    );
    if (modernPackage) {
      // 现代包媒体清单是 zstd + protobuf（MediaEntries）；
      // 解析失败降级为“无媒体导入”，不阻断卡片导入；但超出总解压预算必须硬拒。
      try {
        const predecodedManifest = predecoded.get(slots.manifest);
        let decodedManifest = predecodedManifest ?? manifest;
        if (predecodedManifest === undefined && isZstdFrame(manifest)) {
          const remaining = budget.remaining;
          const budgetTighter = remaining < MAX_MEDIA_MANIFEST_BYTES;
          const decodeLimit = budgetTighter ? remaining : MAX_MEDIA_MANIFEST_BYTES;
          const result = zstdDecompressUpTo(manifest, decodeLimit);
          if (result.overflow || result.data.length > decodeLimit) {
            if (budgetTighter) throw budget.overflowError();
            throw new Error(`解压后的媒体清单超过 ${MAX_MEDIA_MANIFEST_BYTES} 字节上限`);
          }
          decodedManifest = result.data;
        }
        budget.consume(decodedManifest.length);
        for (const [key, entry] of parseModernMediaManifestDetailed(manifest, decodedManifest)) {
          manifestEntries.set(key, entry);
        }
      } catch (error) {
        if (isAppErrorValue(error) && errorCodeOf(error) === APKG_ERROR_LIMIT_EXCEEDED) throw error;
        manifestUnparsed = true;
        mediaWarnings.push(
          `现代 APKG 媒体清单解析失败，本次导入跳过全部媒体: ${errorMessage(error)}`,
        );
      }
    } else {
      budget.consume(manifest.length);
      parseLegacyManifestJson(manifest, manifestEntries);
    }
    validateManifestKeys(manifestEntries, declaredMedia);
  }
  for (const key of numericMedia) declaredMedia.add(key);

  // 媒体导入：仅当调用方提供媒体目录时进行；未提供时保持旧行为（全部计入 skipped）。
  const skipTracker = new MediaSkipTracker();
  let mediaPaths = new Map<string, string>();
  let createdMediaPaths = new Set<string>();
  let mediaImported = 0;
  if (mediaDir !== null) {
    if (manifestUnparsed) {
      // 清单不可解析时无法知道数字条目对应的真实文件名，按 zip 键统计。
      const keys = [...declaredMedia].sort(compareUtf8);
      for (const key of keys) skipTracker.record(MEDIA_SKIP_REASON_MANIFEST_UNPARSED, key);
    } else {
      const extracted = extractDeclaredMedia(
        archive,
        manifestEntries,
        mediaDir,
        limits,
        budget,
        mediaWarnings,
        skipTracker,
        modernPackage,
        predecoded,
      );
      mediaPaths = extracted.mediaPaths;
      createdMediaPaths = extracted.createdPaths;
      mediaImported = extracted.importedKeys;
      // 包内存在但清单未声明的数字条目：无文件名可用，结构化记为孤儿条目。
      const orphans = [...numericMedia]
        .filter((key) => !manifestEntries.has(key))
        .sort(compareUtf8);
      for (const key of orphans) {
        mediaWarnings.push(`包内数字媒体条目未出现在 media 清单中，已跳过: ${key}`);
        skipTracker.record(MEDIA_SKIP_REASON_ORPHAN_ENTRY, key);
      }
    }
  } else {
    const names = [...declaredMedia]
      .map((key) => manifestEntries.get(key)?.name ?? key)
      .sort(compareUtf8);
    for (const name of names) skipTracker.record(MEDIA_SKIP_REASON_IMPORT_DISABLED, name);
  }

  return finalizeParsedPackage(
    runtime,
    limits,
    modernPackage,
    collectionBytes,
    mediaDir,
    declaredMedia,
    mediaPaths,
    createdMediaPaths,
    mediaImported,
    skipTracker,
    mediaWarnings,
    mediaToPersist,
  );
}

function writeTemporaryCollection(tempDir: string, bytes: Uint8Array): string {
  try {
    ankiLocalRuntime().mkdirp(tempDir);
  } catch (error) {
    throw fileError(`Failed to create temporary APKG collection file: ${ioErrorText(error)}`);
  }
  const filePath = path.join(tempDir, `apkg_collection_${globalThis.crypto.randomUUID()}.anki2`);
  try {
    const local = ankiLocalRuntime();
    if (local.collections) local.collections.write(filePath, bytes);
    else local.writeBytes(filePath, bytes);
  } catch (error) {
    throw fileError(`Failed to write temporary APKG collection file: ${ioErrorText(error)}`);
  }
  return filePath;
}

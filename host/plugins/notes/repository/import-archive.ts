// notes_exporter.rs: schema 3 document import, schema 2 legacy Markdown ZIPs,
// and the zip-slip safe import helpers.
const randomUUID = () => globalThis.crypto.randomUUID();
import { decodeUtf8Lossy } from '../../../platform/util/utf8.ts';
import { dirname, join } from '../../../platform/util/path.ts';
import JSZip from 'jszip';
import type { NoteFormat, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { FolderRepository, VfsFolder } from '../../vfs-repos/api.ts';
import { noteRepository } from './notes.ts';
import { noteResourceRepos, vfsRepoCall } from './resource-deps.ts';
import { notesLog } from './log.ts';
import { notesLocalRuntime } from '../src/local-runtime.ts';
import { noteFormatRepository } from './format.ts';
import { noteRevisionRepository } from './revisions.ts';
import { noteRelationRepository } from './relations.ts';
import { decodeJson } from './json.ts';
import { blocks } from '../src/structure.ts';
import {
  deriveMarkdownNoteTitle, isValidFrontmatterNoteId, parseMarkdownFrontmatter, splitLeadingHeading,
  type FrontmatterPropValue,
} from '../src/import-markdown.ts';
import { parseRfc3339, toRfc3339 } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import {
  MAX_ARCHIVE_ENTRIES, MAX_IMPORT_ARCHIVE_FILE_BYTES, MAX_IMPORT_TEXT_BYTES,
  MAX_TOTAL_ARCHIVE_TEXT_BYTES, SCHEMA_VERSION, NotesExporterError,
  collectPropsAssets, database, extractNoteAssetPaths, filesystem, isUnsafeArchiveRelative, message,
  remapAssetText, remapProps, resolveImportAttachmentDiskPath, sanitizeFilename,
  validateDocumentFormat, validation,
  type DocumentArchive, type ExportNote, type Manifest,
} from './export-common.ts';


export type ImportConflictStrategy = 'skip' | 'overwrite' | 'merge_keep_newer';

export interface ImportProgress {
  stage: 'parsing' | 'importing_notes' | 'importing_attachments' | 'importing_preferences' | 'done';
  progress: number;
  current_item: string | null;
  processed: number;
  total: number;
}

export interface ImportOptions {
  conn: SqlExecutor;
  settings: SettingsStore;
  baseDir: string;
  filePath: string;
  conflictStrategy: ImportConflictStrategy;
  onProgress?: (progress: ImportProgress) => void;
  /** Defaults to {@link DEFAULT_ATTACHMENT_LIMITS}. */
  attachmentLimits?: AttachmentLimits;
  /** Physical archive byte cap before loading into memory (defaults to 512 MiB). */
  maxArchiveFileBytes?: number;
  /** Maximum ZIP central directory entry count (defaults to 20,000). */
  maxArchiveEntries?: number;
  /** Cumulative inflated byte cap across `.md` and `.json` entries (defaults to 256 MiB). */
  maxTotalTextBytes?: number;
}

export interface ImportSummary {
  subject_count: number;
  note_count: number;
  attachment_count: number;
  skipped_count: number;
  overwritten_count: number;
}

interface ArchiveEntry {
  name: string;
  /** Inflates at most `limit` bytes, failing with `overflow` past it; header sizes can lie. */
  bytes: (limit: number, overflow: string) => Promise<Uint8Array>;
  size: number;
  compressedSize: number;
  crc32: number | null;
}

/** Same per-entry ratio cap as backup imports (`backup/src/zip.ts` MAX_ARCHIVE_COMPRESSION_RATIO). */
const MAX_ATTACHMENT_COMPRESSION_RATIO = 200;
/** Small attachments may compress past the ratio (blank images, SVG) and stay importable up to this size. */
const ATTACHMENT_RATIO_FLOOR_BYTES = 1024 * 1024;

export interface AttachmentLimits {
  readonly entryBytes: number;
  readonly totalBytes: number;
}

export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
  entryBytes: 1024 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024 * 1024,
};

/**
 * Bounds what one archive import may inflate into attachments, counted on the actual
 * decompressed bytes.
 * RUST-FIX(RF-W10-notes-import-attachment-inflate-limits): notes_exporter.rs copies every
 * attachment entry with no size, ratio or total bound.
 */
export class AttachmentBudget {
  private used = 0;
  private readonly limits: AttachmentLimits;

  constructor(limits: AttachmentLimits = DEFAULT_ATTACHMENT_LIMITS) {
    this.limits = limits;
  }

  async read(entry: Pick<ArchiveEntry, 'name' | 'compressedSize' | 'bytes'>): Promise<Uint8Array> {
    const ratioLimit = Math.max(entry.compressedSize * MAX_ATTACHMENT_COMPRESSION_RATIO, ATTACHMENT_RATIO_FLOOR_BYTES);
    const entryLimit = Math.min(ratioLimit, this.limits.entryBytes);
    const remaining = this.limits.totalBytes - this.used;
    const bytes = remaining < entryLimit
      ? await entry.bytes(remaining, 'Archive attachments exceed total size limit')
      : await entry.bytes(entryLimit, `Archive attachment exceeds size limit: ${entry.name}`);
    this.used += bytes.length;
    return bytes;
  }
}

interface InflateStream {
  on(event: 'data', callback: (chunk: Uint8Array) => void): InflateStream;
  on(event: 'end', callback: () => void): InflateStream;
  on(event: 'error', callback: (error: Error) => void): InflateStream;
  resume(): InflateStream;
  pause(): InflateStream;
}

/** JSZip `internalStream` (runtime API, missing from its typings) with a running byte count. */
function inflateBounded(file: JSZip.JSZipObject, limit: number, overflow: string): Promise<Uint8Array> {
  const stream = (file as unknown as { internalStream(type: 'uint8array'): InflateStream }).internalStream('uint8array');
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        settled = true;
        stream.pause();
        try { validation(overflow); } catch (error) { reject(error); }
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(out);
    });
    stream.resume();
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Of(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function readArchiveJson(entry: ArchiveEntry, textBudget: TextInflationBudget): Promise<unknown> {
  return textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Archive JSON exceeds size limit').then((bytes) => {
    try {
      return decodeJson(decodeUtf8Lossy(bytes));
    } catch (error) {
      validation(`Invalid archive JSON: ${message(error)}`);
    }
  });
}

class TextInflationBudget {
  private used = 0;
  private readonly maxTotalBytes: number;

  constructor(maxTotalBytes: number = MAX_TOTAL_ARCHIVE_TEXT_BYTES) {
    this.maxTotalBytes = maxTotalBytes;
  }

  async read(entry: ArchiveEntry, perEntryMaxBytes: number, perEntryOverflow: string): Promise<Uint8Array> {
    if (entry.size > perEntryMaxBytes) validation(perEntryOverflow);
    const ratioLimit = Math.max(entry.compressedSize * MAX_ATTACHMENT_COMPRESSION_RATIO, ATTACHMENT_RATIO_FLOOR_BYTES);
    const boundedPerEntry = Math.min(perEntryMaxBytes, Math.max(ratioLimit, 16 * 1024 * 1024));
    const remaining = this.maxTotalBytes - this.used;
    if (remaining <= 0) validation('Archive text entries exceed total size limit');
    const bytes = remaining < boundedPerEntry
      ? await entry.bytes(remaining, 'Archive text entries exceed total size limit')
      : await entry.bytes(boundedPerEntry, perEntryOverflow);
    this.used += bytes.length;
    return bytes;
  }
}

const UNIX_S_IFMT = 0o170000;
const UNIX_S_IFLNK = 0o120000;

function isZipSymlinkEntry(file: JSZip.JSZipObject): boolean {
  const perms = file.unixPermissions;
  if (typeof perms !== 'number' || !Number.isFinite(perms)) return false;
  return (perms & UNIX_S_IFMT) === UNIX_S_IFLNK;
}

function entriesOf(zip: JSZip, maxEntries: number = MAX_ARCHIVE_ENTRIES): ArchiveEntry[] {
  const allEntries = Object.values(zip.files);
  if (allEntries.length > maxEntries) {
    validation(`Archive exceeds maximum entry count limit (${maxEntries})`);
  }
  for (const file of allEntries) {
    if (isZipSymlinkEntry(file)) {
      validation(`Archive contains symbolic link entry: ${file.name}`);
    }
  }
  return allEntries
    .filter((file) => !file.dir)
    .map((file) => {
      const data = (file as unknown as {
        _data?: { uncompressedSize?: number; compressedSize?: number; crc32?: number };
      })._data;
      const size = data?.uncompressedSize ?? 0;
      const expected = data?.crc32 ?? null;
      return {
        name: file.name,
        size,
        compressedSize: data?.compressedSize ?? 0,
        crc32: expected,
        bytes: async (limit: number, overflow: string) => {
          const bytes = await inflateBounded(file, limit, overflow);
          if (expected !== null && crc32Of(bytes) !== expected >>> 0) {
            filesystem(`Zip read error: invalid checksum for ${file.name}`);
          }
          if (size > 0 && bytes.length !== size) {
            filesystem(`Zip read error: size mismatch for ${file.name}`);
          }
          return bytes;
        },
      };
    });
}

interface ParsedMarkdown {
  id: string;
  explicit_id?: string | null;
  title: string;
  tags: string[];
  props?: Record<string, FrontmatterPropValue>;
  has_explicit_title?: boolean;
  created_at: string;
  updated_at: string;
  is_favorite: boolean;
  folder_path: string | null;
  body: string;
}

export function parseMarkdownExport(content: string): ParsedMarkdown {
  const fm = parseMarkdownFrontmatter(content);
  if (fm.hasFrontmatter) {
    const explicitId = fm.id !== null && isValidFrontmatterNoteId(fm.id) ? fm.id : null;
    const id = explicitId ?? randomUUID();
    const createdAt = fm.createdAt !== null && fm.createdAt.length > 0 ? fm.createdAt : toRfc3339();
    const updatedAt = fm.updatedAt !== null && fm.updatedAt.length > 0 ? fm.updatedAt : createdAt;
    const hasExplicitTitle = fm.title !== null && rustTrim(fm.title).length > 0;
    const title = hasExplicitTitle ? (fm.title as string) : '未命名笔记';
    return {
      id,
      explicit_id: explicitId,
      title,
      tags: fm.tags,
      ...(Object.keys(fm.props).length > 0 ? { props: fm.props } : {}),
      has_explicit_title: hasExplicitTitle,
      created_at: createdAt,
      updated_at: updatedAt,
      is_favorite: fm.isFavorite === true,
      folder_path: fm.folderPath,
      body: rustTrim(fm.body),
    };
  }

  const raw = content.startsWith('\ufeff') ? content.slice(1) : content;
  let rawId = '';
  let createdAt = '';
  let updatedAt = '';
  let isFavorite = false;
  let tags: string[] = [];
  let title = '未命名笔记';
  let hasExplicitTitle = false;
  const folderPath: string | null = null;
  const lines = raw.split(/\r?\n/);
  let contentStart = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = rustTrim((lines[index] as string));
    const strip = (prefix: string) => trimmed.startsWith(prefix)
      ? rustTrim(trimmed.slice(prefix.length).replace(/-->$/, '')) : '';
    if (trimmed.startsWith('<!-- Note ID:')) rawId = strip('<!-- Note ID:');
    else if (trimmed.startsWith('<!-- Created:')) createdAt = strip('<!-- Created:');
    else if (trimmed.startsWith('<!-- Updated:')) updatedAt = strip('<!-- Updated:');
    else if (trimmed.startsWith('<!-- Favorite:')) isFavorite = strip('<!-- Favorite:') === 'true';
    else if (trimmed.startsWith('<!-- Tags:')) {
      tags = strip('<!-- Tags:').split(',').map((tag) => rustTrim(tag)).filter((tag) => tag.length > 0);
    } else if (trimmed.startsWith('# ') && !trimmed.startsWith('<!--')) {
      title = trimmed.slice(2);
      hasExplicitTitle = rustTrim(title).length > 0;
      contentStart = index;
      break;
    } else if (trimmed.length > 0) {
      contentStart = index;
      break;
    }
  }
  const explicitId = rawId.length > 0 && isValidFrontmatterNoteId(rawId) ? rawId : null;
  const id = explicitId ?? randomUUID();
  if (createdAt.length === 0) createdAt = toRfc3339();
  if (updatedAt.length === 0) updatedAt = createdAt;
  const body = rustTrim(lines.slice(contentStart).join('\n'));
  return {
    id,
    explicit_id: explicitId,
    title,
    tags,
    has_explicit_title: hasExplicitTitle,
    created_at: createdAt,
    updated_at: updatedAt,
    is_favorite: isFavorite,
    folder_path: folderPath,
    body,
  };
}

function parseUtcEpochNanos(raw: string): bigint | null {
  const trimmed = rustTrim(raw);
  if (trimmed.length === 0) return null;
  const rfc = parseRfc3339(trimmed);
  if (rfc !== null) return rfc.epochNanos;
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) return BigInt(Math.trunc(ms)) * 1_000_000n;
  return null;
}

function isIncomingNotNewer(incomingUpdatedAt: string, existingUpdatedAt: string): boolean {
  const incomingNanos = parseUtcEpochNanos(incomingUpdatedAt);
  const existingNanos = parseUtcEpochNanos(existingUpdatedAt);
  if (incomingNanos !== null && existingNanos !== null) {
    return incomingNanos <= existingNanos;
  }
  if (incomingNanos === null && existingNanos !== null) {
    return true;
  }
  return incomingUpdatedAt <= existingUpdatedAt;
}

function safeDecodeUri(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isSkippedArchiveSystemEntry(entryName: string): boolean {
  const normalized = entryName.replaceAll('\\', '/');
  if (isUnsafeArchiveRelative(normalized)) return true;
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith('.')) return true;
    if (segment === '__MACOSX' || segment === '_versions' || segment === '_preferences') return true;
  }
  return false;
}

function isImportableMarkdownEntry(entryName: string, hasManifest: boolean): boolean {
  if (isSkippedArchiveSystemEntry(entryName)) return false;
  const normalized = entryName.replaceAll('\\', '/');
  if (hasManifest && normalized === 'README.md') return false;
  const lower = normalized.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

const EXTERNAL_ASSET_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico', 'tif', 'tiff',
  'pdf', 'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm',
]);

function hasExternalAssetExtension(entryName: string): boolean {
  const normalized = entryName.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return EXTERNAL_ASSET_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function sanitizeAssetPathSegment(segment: string): string {
  const cleaned = segment
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'asset';
}

function normalizeArchiveRelativeTarget(baseEntryName: string, rawTarget: string): string | null {
  let cleaned = rustTrim(rawTarget).replaceAll('\\', '/');
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
  const queryIdx = cleaned.indexOf('?');
  if (queryIdx >= 0) cleaned = cleaned.slice(0, queryIdx);
  cleaned = safeDecodeUri(rustTrim(cleaned));
  if (cleaned.length === 0) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned) || cleaned.startsWith('//')) return null;

  const baseNormalized = baseEntryName.replaceAll('\\', '/');
  const slash = baseNormalized.lastIndexOf('/');
  const baseSegments = cleaned.startsWith('/')
    ? []
    : (slash >= 0 ? baseNormalized.slice(0, slash).split('/').filter((s) => s.length > 0) : []);
  const relSegments = (cleaned.startsWith('/') ? cleaned.slice(1) : cleaned).split('/');
  const stack = [...baseSegments];
  for (const seg of relSegments) {
    if (seg.length === 0 || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  if (stack.length === 0) return null;
  const joined = stack.join('/');
  return isUnsafeArchiveRelative(joined) ? null : joined;
}

interface ExternalAssetIndex {
  byPath: Map<string, ArchiveEntry>;
  byLowerPath: Map<string, ArchiveEntry>;
  byBasenameLower: Map<string, ArchiveEntry[]>;
}

function buildExternalAssetIndex(entries: readonly ArchiveEntry[]): ExternalAssetIndex {
  const byPath = new Map<string, ArchiveEntry>();
  const byLowerPath = new Map<string, ArchiveEntry>();
  const byBasenameLower = new Map<string, ArchiveEntry[]>();
  for (const entry of entries) {
    if (isSkippedArchiveSystemEntry(entry.name)) continue;
    const norm = entry.name.replaceAll('\\', '/');
    if (norm === 'manifest.json' || norm === 'README.md') continue;
    const lower = norm.toLowerCase();
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) continue;
    byPath.set(norm, entry);
    if (!byLowerPath.has(lower)) byLowerPath.set(lower, entry);
    if (hasExternalAssetExtension(norm)) {
      const slash = norm.lastIndexOf('/');
      const baseLower = (slash >= 0 ? norm.slice(slash + 1) : norm).toLowerCase();
      const bucket = byBasenameLower.get(baseLower);
      if (bucket === undefined) byBasenameLower.set(baseLower, [entry]);
      else bucket.push(entry);
    }
  }
  return { byPath, byLowerPath, byBasenameLower };
}

function resolveObsidianOrRelativeAsset(
  mdEntryName: string,
  rawTarget: string,
  index: ExternalAssetIndex,
  allowBasenameLookup: boolean,
): ArchiveEntry | null {
  const relativeResolved = normalizeArchiveRelativeTarget(mdEntryName, rawTarget);
  if (relativeResolved !== null) {
    const exact = index.byPath.get(relativeResolved) ?? index.byLowerPath.get(relativeResolved.toLowerCase());
    if (exact !== undefined) return exact;
  }
  const rootResolved = normalizeArchiveRelativeTarget('', rawTarget);
  if (rootResolved !== null) {
    const fromRoot = index.byPath.get(rootResolved) ?? index.byLowerPath.get(rootResolved.toLowerCase());
    if (fromRoot !== undefined) return fromRoot;
  }
  if (!allowBasenameLookup) return null;
  let cleaned = rustTrim(rawTarget).replaceAll('\\', '/');
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
  cleaned = safeDecodeUri(cleaned);
  if (cleaned.includes('/') || !hasExternalAssetExtension(cleaned)) return null;
  const candidates = index.byBasenameLower.get(cleaned.toLowerCase());
  if (candidates === undefined || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const mdNorm = mdEntryName.replaceAll('\\', '/');
  const mdDir = mdNorm.includes('/') ? mdNorm.slice(0, mdNorm.lastIndexOf('/') + 1) : '';
  const sameDir = candidates.find((item) => item.name.replaceAll('\\', '/').startsWith(mdDir));
  return sameDir ?? candidates[0]!;
}

function computeMarkdownCodeSpans(markdown: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceStart = 0;
  let offset = 0;
  while (offset < markdown.length) {
    const nl = markdown.indexOf('\n', offset);
    const lineEnd = nl === -1 ? markdown.length : nl;
    const nextOffset = nl === -1 ? markdown.length : nl + 1;
    const line = markdown.slice(offset, lineEnd).replace(/\r$/, '');
    if (fenceChar !== null) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch !== null && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        spans.push([fenceStart, nextOffset]);
        fenceChar = null;
      }
    } else {
      const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (openMatch !== null) {
        fenceChar = openMatch[1]![0] as '`' | '~';
        fenceLen = openMatch[1]!.length;
        fenceStart = offset;
      }
    }
    offset = nextOffset;
  }
  if (fenceChar !== null) spans.push([fenceStart, markdown.length]);

  const inlineSpans: Array<[number, number]> = [];
  let fenceIdx = 0;
  let cursor = 0;
  while (cursor < markdown.length) {
    while (fenceIdx < spans.length && spans[fenceIdx]![1] <= cursor) fenceIdx += 1;
    if (fenceIdx < spans.length && cursor >= spans[fenceIdx]![0] && cursor < spans[fenceIdx]![1]) {
      cursor = spans[fenceIdx]![1];
      continue;
    }
    if (markdown[cursor] !== '`') {
      cursor += 1;
      continue;
    }
    let runEnd = cursor;
    while (runEnd < markdown.length && markdown[runEnd] === '`') runEnd += 1;
    const runLen = runEnd - cursor;
    const limit = fenceIdx < spans.length ? spans[fenceIdx]![0] : markdown.length;
    let probe = runEnd;
    let closeEnd = -1;
    while (probe < limit) {
      if (markdown[probe] === '\n' && markdown[probe + 1] === '\n') break;
      if (markdown[probe] !== '`') {
        probe += 1;
        continue;
      }
      let cEnd = probe;
      while (cEnd < limit && markdown[cEnd] === '`') cEnd += 1;
      if (cEnd - probe === runLen) {
        closeEnd = cEnd;
        break;
      }
      probe = cEnd;
    }
    if (closeEnd >= 0) {
      inlineSpans.push([cursor, closeEnd]);
      cursor = closeEnd;
    } else {
      cursor = runEnd;
    }
  }
  return [...spans, ...inlineSpans].sort((a, b) => a[0] - b[0]);
}

function rewriteNonCodeSegments(markdown: string, transform: (segment: string) => string): string {
  const codeSpans = computeMarkdownCodeSpans(markdown);
  if (codeSpans.length === 0) return transform(markdown);
  let out = '';
  let cursor = 0;
  for (const [start, end] of codeSpans) {
    if (start > cursor) out += transform(markdown.slice(cursor, start));
    out += markdown.slice(start, end);
    cursor = end;
  }
  if (cursor < markdown.length) out += transform(markdown.slice(cursor));
  return out;
}

function rewriteExternalMarkdownAssets(
  body: string,
  mdEntryName: string,
  assetNamespace: string,
  assetPaths: ReadonlyMap<string, string>,
  externalIndex: ExternalAssetIndex,
  mappedExternalEntries: Map<string, ArchiveEntry>,
  destByEntryName: Map<string, string>,
): string {
  const claimAssetDestination = (entry: ArchiveEntry): string => {
    const norm = entry.name.replaceAll('\\', '/');
    const existing = destByEntryName.get(norm);
    if (existing !== undefined) {
      mappedExternalEntries.set(existing, entry);
      return existing;
    }
    if (norm.startsWith('assets/')) {
      const preMapped = assetPaths.get(norm);
      if (preMapped !== undefined) {
        destByEntryName.set(norm, preMapped);
        return preMapped;
      }
    }
    const safeRel = norm.split('/').map(sanitizeAssetPathSegment).join('/');
    let candidate = `notes_assets/${assetNamespace}/vault/${safeRel}`;
    let disambiguator = 1;
    while (mappedExternalEntries.has(candidate) && mappedExternalEntries.get(candidate) !== entry) {
      const dot = candidate.lastIndexOf('.');
      candidate = dot > 0
        ? `${candidate.slice(0, dot)}_${disambiguator}${candidate.slice(dot)}`
        : `${candidate}_${disambiguator}`;
      disambiguator += 1;
    }
    destByEntryName.set(norm, candidate);
    mappedExternalEntries.set(candidate, entry);
    return candidate;
  };

  const encodeMdDest = (dest: string): string => dest.replaceAll(' ', '%20');

  return rewriteNonCodeSegments(body, (segment) => {
    let updated = segment.replace(/!\[\[([^\[\]\r\n]+?)\]\]/g, (full, inner: string) => {
      const pipe = inner.indexOf('|');
      const targetRaw = pipe >= 0 ? inner.slice(0, pipe) : inner;
      const labelRaw = pipe >= 0 ? rustTrim(inner.slice(pipe + 1)) : '';
      const matchedEntry = resolveObsidianOrRelativeAsset(mdEntryName, targetRaw, externalIndex, true);
      if (matchedEntry === null) return full;
      const dest = claimAssetDestination(matchedEntry);
      const baseName = matchedEntry.name.replaceAll('\\', '/').split('/').pop() ?? 'image';
      const dot = baseName.lastIndexOf('.');
      const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
      const alt = labelRaw.length > 0 && !/^\d+(?:x\d+)?$/i.test(labelRaw) ? labelRaw : stem;
      return `![${alt}](${encodeMdDest(dest)})`;
    });

    updated = updated.replace(
      /!\[([^\[\]\r\n]*)\]\((<[^>\r\n]+>|[^)\s]+)((?:[ \t]+["'][^"'\r\n]*["'])?)\)/g,
      (full, alt: string, rawUrlToken: string, titleSuffix: string) => {
        const unwrapped = rawUrlToken.startsWith('<') && rawUrlToken.endsWith('>')
          ? rawUrlToken.slice(1, -1)
          : rawUrlToken;
        const trimmedUrl = rustTrim(unwrapped);
        if (trimmedUrl.startsWith('notes_assets/')) return full;
        const matchedEntry = resolveObsidianOrRelativeAsset(mdEntryName, trimmedUrl, externalIndex, false);
        if (matchedEntry === null) return full;
        const dest = claimAssetDestination(matchedEntry);
        return `![${alt}](${encodeMdDest(dest)}${titleSuffix})`;
      },
    );

    updated = updated.replace(
      /(<img\b[^>]*?\bsrc=)(["'])([^"']+)\2/gi,
      (full, prefix: string, quote: string, rawSrc: string) => {
        const trimmedSrc = rustTrim(rawSrc);
        if (trimmedSrc.startsWith('notes_assets/')) return full;
        const matchedEntry = resolveObsidianOrRelativeAsset(mdEntryName, trimmedSrc, externalIndex, false);
        if (matchedEntry === null) return full;
        const dest = claimAssetDestination(matchedEntry);
        return `${prefix}${quote}${encodeMdDest(dest)}${quote}`;
      },
    );

    return updated;
  });
}

interface VfsFolderEnsurer {
  ensurePath(rawPath: string | null | undefined): string | null;
  mountNote(noteId: string, rawPath: string | null | undefined): void;
}

function createVfsFolderEnsurer(conn: SqlExecutor): VfsFolderEnsurer {
  let foldersRepo: Partial<FolderRepository> | null = null;
  try {
    const candidate = noteResourceRepos().folders as Partial<FolderRepository>;
    if (typeof candidate.createFolder === 'function'
      && typeof candidate.listFoldersByParent === 'function'
      && typeof candidate.moveItemToFolder === 'function') {
      foldersRepo = candidate;
    }
  } catch (error) {
    notesLog.debugError('[notes] VFS folder repository unavailable during archive import', error);
    foldersRepo = null;
  }

  const childrenByParent = new Map<string, Map<string, string>>();
  const loadChildren = (parentId: string | null): Map<string, string> => {
    const parentKey = parentId ?? '__root__';
    const cached = childrenByParent.get(parentKey);
    if (cached !== undefined) return cached;
    const map = new Map<string, string>();
    if (foldersRepo !== null) {
      const existing = vfsRepoCall(() => foldersRepo!.listFoldersByParent!(conn, parentId));
      for (const folder of existing) {
        if (!map.has(folder.title)) map.set(folder.title, folder.id);
      }
    }
    childrenByParent.set(parentKey, map);
    return map;
  };

  const ensurePath = (rawPath: string | null | undefined): string | null => {
    if (foldersRepo === null || rawPath === null || rawPath === undefined) return null;
    const rawSegments = rawPath
      .replaceAll('\\', '/')
      .split('/')
      .map((seg) => rustTrim(seg))
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
    if (rawSegments.length === 0) return null;
    const segments = rawSegments.length <= 10
      ? rawSegments
      : [...rawSegments.slice(0, 9), rawSegments.slice(9).join('_')];

    let parentId: string | null = null;
    for (const segment of segments) {
      const siblings = loadChildren(parentId);
      const existingId = siblings.get(segment);
      if (existingId !== undefined) {
        parentId = existingId;
        continue;
      }
      const now = Date.now();
      const createdFolder: VfsFolder = {
        id: `fld_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
        ...(parentId !== null ? { parentId } : {}),
        title: segment,
        isExpanded: true,
        isFavorite: false,
        sortOrder: siblings.size,
        createdAt: now,
        updatedAt: now,
      };
      vfsRepoCall(() => foldersRepo!.createFolder!(conn, createdFolder));
      siblings.set(segment, createdFolder.id);
      parentId = createdFolder.id;
    }
    return parentId;
  };

  const mountNote = (noteId: string, rawPath: string | null | undefined): void => {
    if (foldersRepo === null) return;
    const targetFolderId = ensurePath(rawPath);
    vfsRepoCall(() => foldersRepo!.moveItemToFolder!(conn, 'note', noteId, targetFolderId));
  };

  return { ensurePath, mountNote };
}

function extractLegacyPreferenceFolderHints(
  preferences: ReadonlyArray<readonly [string, unknown]>,
): Map<string, string> {
  const result = new Map<string, string>();
  const entry = [...preferences]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .find(([key]) => key.includes('notes_folders') || key.includes('notes.pref'));
  const value = entry?.[1];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
  const obj = value as Record<string, unknown>;
  const rawFolders = obj.folders;
  const rootChildren = Array.isArray(obj.rootChildren)
    ? obj.rootChildren.filter((item): item is string => typeof item === 'string') : [];
  const folders = new Map<string, { title: string; children: string[] }>();
  if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)) {
    for (const [folderId, raw] of Object.entries(rawFolders as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const folder = raw as Record<string, unknown>;
      folders.set(folderId, {
        title: typeof folder.title === 'string' ? folder.title : '未命名文件夹',
        children: Array.isArray(folder.children)
          ? folder.children.filter((item): item is string => typeof item === 'string') : [],
      });
    }
  }
  const visited = new Set<string>();
  const visit = (current: string, prefix: string[]) => {
    if (visited.has(current)) return;
    visited.add(current);
    const folder = folders.get(current);
    if (folder !== undefined) {
      const next = [...prefix];
      const safe = sanitizeFilename(folder.title);
      if (safe.length > 0) next.push(safe);
      for (const child of folder.children) visit(child, next);
    } else if (prefix.length > 0) {
      result.set(current, prefix.join('/'));
    }
  };
  for (const child of rootChildren) visit(child, []);
  return result;
}

async function validateLegacyDocuments(
  entries: ArchiveEntry[],
  hasManifest: boolean,
  textBudget: TextInflationBudget,
): Promise<Map<ArchiveEntry, ParsedMarkdown>> {
  const parsedByEntry = new Map<ArchiveEntry, ParsedMarkdown>();
  for (const entry of entries) {
    if (!isImportableMarkdownEntry(entry.name, hasManifest)) continue;
    const bytes = await textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Markdown entry exceeds size limit');
    const content = decodeUtf8Lossy(bytes);
    const parsed = parseMarkdownExport(content);
    validateDocumentFormat(parsed.id, parsed.body, null);
    parsedByEntry.set(entry, parsed);
  }
  return parsedByEntry;
}

function shouldReportProgress(processed: number, total: number): boolean {
  if (total <= 200) return true;
  const step = Math.max(Math.ceil(total / 200), 1);
  return processed === 1 || processed === total || processed % step === 0;
}

function report(options: ImportOptions, progress: ImportProgress): void {
  options.onProgress?.(progress);
}

function writeEntryToDisk(entry: ArchiveEntry, diskPath: string, bytes: Uint8Array): number {
  try {
    notesLocalRuntime().mkdirp(dirname(diskPath));
    notesLocalRuntime().writeBytes(diskPath, bytes, { exclusive: true });
    return bytes.length;
  } catch (error) {
    try {
      notesLocalRuntime().unlink(diskPath);
    } catch (cleanupError) {
      notesLog.debugError('[notes] failed to clean up partial attachment', cleanupError);
    }
    filesystem(message(error));
  }
}

export async function importNotes(options: ImportOptions): Promise<ImportSummary> {
  if (!notesLocalRuntime().exists(options.filePath)) validation('导入文件不存在');
  let archiveStat;
  try {
    archiveStat = notesLocalRuntime().stat(options.filePath);
  } catch (error) {
    filesystem(`读取导入文件状态失败: ${message(error)}`);
  }
  if (archiveStat.kind !== 'file') validation('导入路径不是普通文件');
  const maxArchiveFileBytes = options.maxArchiveFileBytes ?? MAX_IMPORT_ARCHIVE_FILE_BYTES;
  if (archiveStat.size > maxArchiveFileBytes) {
    validation('导入归档文件超过最大体积上限');
  }
  report(options, {
    stage: 'parsing', progress: 0, current_item: '正在解析归档文件...', processed: 0, total: 0,
  });
  let bytes: Uint8Array;
  try {
    bytes = notesLocalRuntime().readBytes(options.filePath);
  } catch (error) {
    filesystem(`打开导入文件失败: ${message(error)}`);
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (error) {
    filesystem(`读取归档文件失败: ${message(error)}`);
  }
  const entries = entriesOf(zip, options.maxArchiveEntries ?? MAX_ARCHIVE_ENTRIES);
  const textBudget = new TextInflationBudget(options.maxTotalTextBytes ?? MAX_TOTAL_ARCHIVE_TEXT_BYTES);
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  let manifest: Manifest | null = null;
  if (manifestEntry !== undefined) {
    const parsed = await readArchiveJson(manifestEntry, textBudget);
    if (parsed === null || typeof parsed !== 'object') validation('Invalid manifest: missing object');
    manifest = parsed as Manifest;
  }
  if (manifest !== null && manifest.schema_version === SCHEMA_VERSION) {
    return importDocumentArchive(options, entries, manifest, textBudget);
  }
  if (manifest !== null && manifest.schema_version !== 2) {
    validation(`不支持的备份格式版本: ${manifest.schema_version}，请使用新版本导出后重新导入`);
  }
  const hasManifest = manifest !== null;
  const preParsedMarkdown = await validateLegacyDocuments(entries, hasManifest, textBudget);
  const legacyManifest: Manifest = manifest ?? {
    schema_version: 2,
    exported_at: '',
    app_version: '',
    note_count: 0,
    attachment_count: 0,
    version_count: 0,
    preferences: [],
    subjects: [],
  };
  return importUnifiedZip(options, entries, legacyManifest, hasManifest, preParsedMarkdown, textBudget);
}

function deriveArchiveEntryFolderPath(entryName: string, stripLeadingNotesDir: boolean): string | null {
  const normalized = entryName.replaceAll('\\', '/');
  const segments = normalized.split('/').filter((seg) => seg.length > 0);
  if (segments.length <= 1) return null;
  const folderSegments = stripLeadingNotesDir && segments[0] === 'notes'
    ? segments.slice(1, -1)
    : segments.slice(0, -1);
  return folderSegments.length > 0 ? folderSegments.join('/') : null;
}

async function importUnifiedZip(
  options: ImportOptions,
  entries: ArchiveEntry[],
  manifest: Manifest,
  hasManifest: boolean,
  preParsedMarkdown: ReadonlyMap<ArchiveEntry, ParsedMarkdown>,
  textBudget: TextInflationBudget,
): Promise<ImportSummary> {
  const assetNamespace = `_global/import_${randomUUID().replaceAll('-', '')}`;
  const assetPaths = new Map<string, string>();
  const destByEntryName = new Map<string, string>();
  const plannedAssets = new Map<ArchiveEntry, { destination: string; label: string }>();
  const claimedDestinations = new Set<string>();

  for (const entry of entries) {
    const norm = entry.name.replaceAll('\\', '/');
    if (!norm.startsWith('assets/')) continue;
    const after = norm.slice('assets/'.length);
    if (isUnsafeArchiveRelative(after)) continue;
    const stripped = after.startsWith('notes_assets/')
      ? after.slice('notes_assets/'.length)
      : after;
    if (isUnsafeArchiveRelative(stripped)) continue;
    const safeParts = stripped.split('/').map(sanitizeAssetPathSegment);
    const baseDestination = safeParts.length === 1
      ? `notes_assets/${assetNamespace}/_root/${safeParts[0]!}`
      : `notes_assets/${assetNamespace}/${safeParts.join('/')}`;
    let destination = baseDestination;
    let disambiguator = 1;
    while (claimedDestinations.has(destination)) {
      const dot = baseDestination.lastIndexOf('.');
      const slash = baseDestination.lastIndexOf('/');
      destination = dot > slash
        ? `${baseDestination.slice(0, dot)}_${disambiguator}${baseDestination.slice(dot)}`
        : `${baseDestination}_${disambiguator}`;
      disambiguator += 1;
    }
    claimedDestinations.add(destination);
    const label = safeParts.length === 1 ? safeParts[0]! : safeParts.slice(1).join('/');
    plannedAssets.set(entry, { destination, label });
    assetPaths.set(`notes_assets/${stripped}`, destination);
    assetPaths.set(`assets/${stripped}`, destination);
    assetPaths.set(`assets/${after}`, destination);
    destByEntryName.set(norm, destination);
  }

  const preferences = new Map<string, unknown>();
  for (const preference of manifest.preferences) {
    const entry = entries.find((item) => item.name === preference.file);
    if (entry === undefined || entry.size > MAX_IMPORT_TEXT_BYTES) continue;
    try {
      preferences.set(preference.key, await readArchiveJson(entry, textBudget));
    } catch (error) {
      notesLog.debugError('[notes] skipping malformed import preference', error);
    }
  }

  const externalAssetIndex = buildExternalAssetIndex(entries);
  const mappedExternalEntries = new Map<string, ArchiveEntry>();
  const markdown = entries.filter((entry) => isImportableMarkdownEntry(entry.name, hasManifest));
  const total = markdown.length;
  report(options, {
    stage: 'importing_notes', progress: 0,
    current_item: `准备导入 ${total} 条笔记（VFS 模式）...`, processed: 0, total,
  });

  let noteCount = 0;
  let skipped = 0;
  let overwritten = 0;
  let processed = 0;
  let attachmentCount = 0;
  const folderPaths = new Map<string, string | null>();
  const writtenDiskPaths: string[] = [];

  options.conn.exec('SAVEPOINT import_unified_zip');
  try {
    const folderEnsurer = createVfsFolderEnsurer(options.conn);
    const manifestFolders = (manifest as Manifest & { folders?: unknown }).folders;
    if (Array.isArray(manifestFolders)) {
      for (const folderPath of manifestFolders) {
        if (typeof folderPath === 'string' && folderPath.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(folderPath)) {
          folderEnsurer.ensurePath(folderPath);
        }
      }
    }

    for (const entry of markdown) {
      let parsed = preParsedMarkdown.get(entry);
      if (parsed === undefined) {
        if (entry.size > MAX_IMPORT_TEXT_BYTES) {
          notesLog.warn(`[notes] 跳过异常大笔记条目 ${entry.name}（声明 ${entry.size} 字节）`);
          skipped += 1;
          continue;
        }
        let text: string;
        try {
          text = decodeUtf8Lossy(await textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Markdown entry exceeds size limit'));
        } catch (error) {
          if (error instanceof NotesExporterError && error.kind === 'validation') throw error;
          notesLog.warn(`[notes] 读取文件 ${entry.name} 失败: ${message(error)}`);
          continue;
        }
        try {
          parsed = parseMarkdownExport(text);
        } catch (error) {
          validation(message(error));
        }
      }

      let bodyToMap = parsed.body;
      let effectiveTitle = parsed.title;
      if (!hasManifest) {
        if (parsed.has_explicit_title) {
          const leading = splitLeadingHeading(bodyToMap);
          if (leading !== null && leading[0] === effectiveTitle) {
            bodyToMap = leading[1];
          }
        } else {
          effectiveTitle = deriveMarkdownNoteTitle(entry.name);
        }
      } else if (!parsed.has_explicit_title) {
        effectiveTitle = deriveMarkdownNoteTitle(entry.name);
      }

      const rewrittenExternal = rewriteExternalMarkdownAssets(
        bodyToMap,
        entry.name,
        assetNamespace,
        assetPaths,
        externalAssetIndex,
        mappedExternalEntries,
        destByEntryName,
      );
      const content = remapAssetText(rewrittenExternal, assetPaths);
      const effectiveFolderPath = parsed.folder_path
        ?? deriveArchiveEntryFolderPath(entry.name, hasManifest);

      processed += 1;
      if (shouldReportProgress(processed, total)) {
        report(options, {
          stage: 'importing_notes', progress: Math.floor((processed / Math.max(total, 1)) * 50),
          current_item: effectiveTitle, processed, total,
        });
      }
      const existing = noteRepository.getNote(parsed.id, options.conn);
      const parsedProps = parsed.props !== undefined && Object.keys(parsed.props).length > 0
        ? parsed.props
        : undefined;
      let finalId: string;
      let favoriteSync: boolean | null = null;
      if (existing !== null) {
        if (options.conflictStrategy === 'skip'
          || (options.conflictStrategy === 'merge_keep_newer' && isIncomingNotNewer(parsed.updated_at, existing.updatedAt))) {
          skipped += 1;
          continue;
        }
        let updated;
        try {
          updated = noteRepository.updateNote(parsed.id, {
            title: effectiveTitle, content, tags: parsed.tags, expectedUpdatedAt: null,
          }, options.conn);
          if (parsedProps !== undefined) {
            noteRepository.updateNoteMetadata(updated.id, { props: parsedProps }, options.conn);
          }
        } catch (error) {
          notesLog.warn(`[notes] VFS Import 更新笔记 ${parsed.id} 失败: ${message(error)}`);
          skipped += 1;
          continue;
        }
        overwritten += 1;
        noteCount += 1;
        finalId = updated.id;
        if (existing.isFavorite !== parsed.is_favorite) favoriteSync = parsed.is_favorite;
      } else {
        const requestedId = parsed.explicit_id !== null
          && parsed.explicit_id !== undefined
          && noteRepository.getNoteIncludingDeleted(parsed.explicit_id, options.conn) === null
          ? parsed.explicit_id
          : undefined;
        let created;
        try {
          created = noteRepository.createNoteWithConn(
            options.conn,
            {
              title: effectiveTitle,
              content,
              tags: parsed.tags,
              ...(parsedProps !== undefined ? { props: parsedProps } : {}),
              ...(parsed.is_favorite ? { isFavorite: true } : {}),
            },
            requestedId,
          );
        } catch (error) {
          notesLog.warn(`[notes] VFS Import 创建笔记 ${parsed.id} 失败: ${message(error)}`);
          skipped += 1;
          continue;
        }
        noteCount += 1;
        finalId = created.id;
      }
      if (favoriteSync !== null) {
        try {
          noteRepository.setFavorite(finalId, favoriteSync, options.conn);
        } catch (error) {
          notesLog.warn(`[VFS Import] 同步收藏状态失败 ${finalId}: ${message(error)}`);
        }
      }
      try {
        folderEnsurer.mountNote(finalId, effectiveFolderPath);
      } catch (error) {
        notesLog.warn(`[VFS Import] 同步目录挂载失败 ${finalId}: ${message(error)}`);
      }
      folderPaths.set(finalId, effectiveFolderPath);
    }

    if (noteCount > 0) {
      const writtenEntries = new Set<ArchiveEntry>();
      const extraAssetPairs: Array<[string, ArchiveEntry]> = [];
      for (const [destRel, entry] of mappedExternalEntries) {
        if (!plannedAssets.has(entry)) {
          extraAssetPairs.push([destRel, entry]);
        }
      }
      const totalAssetOps = plannedAssets.size + extraAssetPairs.length;
      report(options, {
        stage: 'importing_attachments', progress: 50,
        current_item: `准备导入 ${totalAssetOps} 个附件...`, processed: 0, total: totalAssetOps,
      });
      let processedAttachments = 0;
      const attachmentBudget = new AttachmentBudget(options.attachmentLimits);

      for (const [entry, planned] of plannedAssets) {
        const diskPath = resolveImportAttachmentDiskPath(options.baseDir, planned.destination);
        if (diskPath === null) continue;
        try {
          writeEntryToDisk(entry, diskPath, await attachmentBudget.read(entry));
          writtenDiskPaths.push(diskPath);
          writtenEntries.add(entry);
          attachmentCount += 1;
        } catch (error) {
          if (error instanceof NotesExporterError && error.kind === 'filesystem') {
            notesLog.warn(`[notes] failed to write import attachment: ${message(error)}`);
            skipped += 1;
          } else {
            throw error;
          }
        }
        processedAttachments += 1;
        if (shouldReportProgress(processedAttachments, totalAssetOps)) {
          report(options, {
            stage: 'importing_attachments',
            progress: 50 + Math.floor((processedAttachments / Math.max(totalAssetOps, 1)) * 40),
            current_item: planned.label, processed: processedAttachments, total: totalAssetOps,
          });
        }
      }

      for (const [relativePath, entry] of extraAssetPairs) {
        if (writtenEntries.has(entry)) continue;
        const diskPath = resolveImportAttachmentDiskPath(options.baseDir, relativePath);
        if (diskPath === null) continue;
        try {
          writeEntryToDisk(entry, diskPath, await attachmentBudget.read(entry));
          writtenDiskPaths.push(diskPath);
          writtenEntries.add(entry);
          attachmentCount += 1;
        } catch (error) {
          if (error instanceof NotesExporterError && error.kind === 'filesystem') {
            notesLog.warn(`[notes] failed to write external vault attachment: ${message(error)}`);
            skipped += 1;
          } else {
            throw error;
          }
        }
        processedAttachments += 1;
        if (shouldReportProgress(processedAttachments, totalAssetOps)) {
          report(options, {
            stage: 'importing_attachments',
            progress: 50 + Math.floor((processedAttachments / Math.max(totalAssetOps, 1)) * 40),
            current_item: entry.name, processed: processedAttachments, total: totalAssetOps,
          });
        }
      }
    }

    options.conn.exec('RELEASE import_unified_zip');
  } catch (error) {
    try {
      options.conn.exec('ROLLBACK TO import_unified_zip; RELEASE import_unified_zip');
    } catch (rollbackError) {
      notesLog.warnError('[notes] import_unified_zip rollback failed', rollbackError);
    }
    const namespaceRoot = join(options.baseDir, 'notes_assets', ...assetNamespace.split('/'));
    const pruneDirs = new Set<string>([namespaceRoot]);
    for (const diskPath of writtenDiskPaths) {
      try {
        notesLocalRuntime().unlink(diskPath);
      } catch (cleanupError) {
        notesLog.debugError('[notes] failed to remove rolled-back unified import attachment', cleanupError);
      }
      let cursor = dirname(diskPath);
      while (cursor.startsWith(namespaceRoot) && cursor.length >= namespaceRoot.length) {
        pruneDirs.add(cursor);
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    for (const dir of [...pruneDirs].sort((a, b) => b.length - a.length)) {
      try {
        if (notesLocalRuntime().exists(dir) && notesLocalRuntime().readDirNames(dir).length === 0) {
          notesLocalRuntime().rmdir(dir);
        }
      } catch (cleanupError) {
        notesLog.debugError('[notes] failed to prune rolled-back import directory', cleanupError);
      }
    }
    throw error;
  }

  if (noteCount > 0) {
    for (const [key, value] of preferences) {
      const fullKey = key.startsWith('notes.pref.') ? key : `notes.pref.${key}`;
      if (fullKey === 'notes.pref.notes_folders') continue;
      try {
        options.settings.save(fullKey, JSON.stringify(value));
      } catch (error) {
        notesLog.warn(`[notes] VFS import could not restore preference: ${message(error)}`);
      }
    }
    if (folderPaths.size > 0) {
      try {
        const existingRaw = options.settings.get('notes.pref.notes_folders');
        options.settings.save(
          'notes.pref.notes_folders',
          JSON.stringify(mergeFolderPref(existingRaw, folderPaths)),
        );
      } catch (error) {
        notesLog.warn(`[notes] VFS import could not rebuild folder preferences: ${message(error)}`);
      }
    }
  }
  report(options, {
    stage: 'done', progress: 100, current_item: null, processed: noteCount, total: noteCount,
  });
  return {
    subject_count: 0,
    note_count: noteCount,
    attachment_count: attachmentCount,
    skipped_count: skipped,
    overwritten_count: overwritten,
  };
}

function mergeFolderPref(
  existingRaw: string | null | undefined,
  noteFolderMap: ReadonlyMap<string, string | null>,
): unknown {
  const folders = new Map<string, string>();
  const children = new Map<string, string[]>();
  const movingNoteIds = new Set<string>(noteFolderMap.keys());

  if (typeof existingRaw === 'string' && rustTrim(existingRaw).length > 0) {
    try {
      const parsed = decodeJson(existingRaw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const rawFolders = obj.folders;
        if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)) {
          for (const [folderId, rawEntry] of Object.entries(rawFolders as Record<string, unknown>)) {
            if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
            const entryObj = rawEntry as Record<string, unknown>;
            const title = typeof entryObj.title === 'string' ? entryObj.title : '未命名文件夹';
            const entryChildren = Array.isArray(entryObj.children)
              ? entryObj.children.filter((item): item is string => typeof item === 'string' && !movingNoteIds.has(item))
              : [];
            folders.set(folderId, title);
            children.set(folderId, entryChildren);
          }
        }
        if (Array.isArray(obj.rootChildren)) {
          children.set(
            'root',
            obj.rootChildren.filter((item): item is string => typeof item === 'string' && !movingNoteIds.has(item)),
          );
        }
      }
    } catch (error) {
      notesLog.debugError('[notes] ignoring malformed existing notes_folders preference during merge', error);
    }
  }

  for (const [noteId, folderPath] of noteFolderMap) {
    let parent = 'root';
    if (folderPath !== null) {
      const segments = folderPath.split('/').map((segment) => rustTrim(segment)).filter((segment) => segment.length > 0);
      const accum: string[] = [];
      for (const segment of segments) {
        accum.push(segment);
        const parentChildren = children.get(parent) ?? [];
        const existingChildFolder = parentChildren.find((childId) => folders.get(childId) === segment);
        if (existingChildFolder !== undefined) {
          parent = existingChildFolder;
          continue;
        }
        const baseKey = `folder_${accum.join('_').replaceAll(' ', '_')}`;
        let folderKey = baseKey;
        let suffix = 1;
        while (folders.has(folderKey) && folders.get(folderKey) !== segment) {
          folderKey = `${baseKey}_${suffix}`;
          suffix += 1;
        }
        if (!folders.has(folderKey)) folders.set(folderKey, segment);
        if (!parentChildren.includes(folderKey)) parentChildren.push(folderKey);
        children.set(parent, parentChildren);
        parent = folderKey;
      }
    }
    const siblings = children.get(parent) ?? [];
    if (!siblings.includes(noteId)) siblings.push(noteId);
    children.set(parent, siblings);
  }

  const foldersValue: Record<string, unknown> = {};
  for (const [id, title] of folders) {
    foldersValue[id] = { title, children: children.get(id) ?? [] };
  }
  return { folders: foldersValue, rootChildren: children.get('root') ?? [] };
}

interface ArchiveRelationRow {
  id: string;
  note_id: string;
  block_id: string | null;
  relation_type: string;
  resource_id: string;
  locator: { type: string; value?: unknown };
  invalidated_at: string | null;
  created_at: string;
  updated_at: string;
}

async function importDocumentArchive(
  options: ImportOptions,
  entries: ArchiveEntry[],
  manifest: Manifest,
  textBudget: TextInflationBudget,
): Promise<ImportSummary> {
  const documentsEntry = entries.find((entry) => entry.name === '_versions/documents.json');
  if (documentsEntry === undefined) validation('Missing document archive: file not found');
  const documents = await readArchiveJson(documentsEntry, textBudget) as DocumentArchive;
  documents.notes = documents.notes ?? [];
  documents.revisions = documents.revisions ?? [];
  documents.note_files = documents.note_files ?? [];
  documents.revision_files = documents.revision_files ?? [];
  for (const path of documents.note_files) {
    const entry = entries.find((item) => item.name === path);
    if (entry === undefined) validation(`Missing document archive: ${path}`);
    documents.notes.push(await readArchiveJson(entry, textBudget) as ExportNote);
  }
  for (const path of documents.revision_files) {
    const entry = entries.find((item) => item.name === path);
    if (entry === undefined) validation(`Missing document archive: ${path}`);
    documents.revisions.push(await readArchiveJson(entry, textBudget) as NoteRevision);
  }
  if (documents.notes.length !== manifest.note_count
    || documents.revisions.length !== manifest.version_count) {
    validation('Document/history count mismatch');
  }
  const preferences: Array<[string, unknown]> = [];
  for (const preference of manifest.preferences ?? []) {
    const entry = entries.find((item) => item.name === preference.file);
    if (entry === undefined) validation(`Missing document archive: ${preference.file}`);
    preferences.push([preference.key, await readArchiveJson(entry, textBudget)]);
  }

  const noteIds = new Set<string>();
  const versionIds = new Set<string>();
  for (const note of documents.notes) {
    if (noteIds.has(note.id)) validation('Duplicate note ID');
    noteIds.add(note.id);
    validateDocumentFormat(note.id, note.content_md, note.format ?? null);
    const relationIds = new Set<string>();
    for (const relation of note.relations ?? []) {
      const locatorType = relation.locator !== null && typeof relation.locator === 'object'
        ? (relation.locator as { type?: string }).type : undefined;
      if (relation.id.length === 0
        || relationIds.has(relation.id)
        || !['source', 'card', 'mistake'].includes(relation.relation_type)
        || (relation.relation_type === 'card' && locatorType !== 'card')
        || (relation.relation_type === 'mistake' && locatorType !== 'question')) {
        validation('Invalid archive learning relation');
      }
      relationIds.add(relation.id);
    }
  }
  for (const revision of documents.revisions) {
    if (!noteIds.has(revision.note_id) || versionIds.has(revision.version_id)) {
      validation('Invalid history ownership/duplicate version');
    }
    versionIds.add(revision.version_id);
    validateDocumentFormat(revision.note_id, revision.content_md, {
      note_id: revision.note_id,
      content_format: revision.content_format,
      format_version: revision.format_version,
      serializer_version: revision.serializer_version,
      baseline_version_id: null,
    });
  }

  const namespace = `notes_assets/_global/import_${randomUUID().replaceAll('-', '')}/`;
  const assets = new Map<string, { entry: ArchiveEntry; relative: string }>();
  for (const entry of entries) {
    if (!entry.name.startsWith('assets/')) continue;
    const path = entry.name.slice('assets/'.length);
    if (isUnsafeArchiveRelative(path)) validation('Unsafe asset path');
    const key = `notes_assets/${path}`;
    if (assets.has(key)) validation('Duplicate asset path');
    assets.set(key, { entry, relative: `${namespace}${path}` });
  }
  const pathMap = new Map<string, string>();
  for (const [key, value] of assets) pathMap.set(key, value.relative);

  const required = new Set<string>();
  for (const note of documents.notes) {
    for (const path of extractNoteAssetPaths(note.content_md)) required.add(path);
    collectPropsAssets(note.props, required);
  }
  for (const revision of documents.revisions) {
    for (const path of extractNoteAssetPaths(revision.content_md)) required.add(path);
    collectPropsAssets(revision.props, required);
    for (const ref of revision.asset_refs) {
      if (ref.kind === 'notes_asset') required.add(ref.value.replaceAll('\\', '/'));
    }
  }
  for (const path of required) {
    if (!pathMap.has(path)) validation('Archive is missing a referenced current/history attachment');
  }

  const lineage = new Map<string, string>();
  for (const revision of documents.revisions) {
    for (const id of [revision.version_id, revision.parent_version_id, revision.restored_from_version_id]) {
      if (id !== null && !lineage.has(id)) lineage.set(id, `nrev_${randomUUID().replaceAll('-', '')}`);
    }
  }

  const mdFolderHints = new Map<string, string>();
  for (const entry of entries) {
    const norm = entry.name.replaceAll('\\', '/');
    if (!norm.startsWith('notes/') || !norm.endsWith('.md') || entry.size > MAX_IMPORT_TEXT_BYTES) continue;
    const dirPath = deriveArchiveEntryFolderPath(norm, true);
    if (dirPath === null) continue;
    const stem = norm.slice(norm.lastIndexOf('/') + 1, -3);
    const underscoreIdx = stem.lastIndexOf('_note_');
    if (underscoreIdx >= 0) {
      mdFolderHints.set(stem.slice(underscoreIdx + 1), dirPath);
    } else if (stem.startsWith('note_')) {
      mdFolderHints.set(stem, dirPath);
    }
  }

  const prefFolderHints = extractLegacyPreferenceFolderHints(preferences);

  const written: string[] = [];
  let summary: ImportSummary;
  const imported = new Map<string, string>();
  options.conn.exec('SAVEPOINT import_documents');
  try {
    const folderEnsurer = createVfsFolderEnsurer(options.conn);
    const manifestFolders = (manifest as Manifest & { folders?: unknown }).folders;
    if (Array.isArray(manifestFolders)) {
      for (const folderPath of manifestFolders) {
        if (typeof folderPath === 'string' && folderPath.length > 0) {
          folderEnsurer.ensurePath(folderPath);
        }
      }
    }

    let overwritten = 0;
    let skipped = 0;
    for (const note of documents.notes) {
      const existing = noteRepository.getNote(note.id, options.conn);
      if (existing !== null) {
        if (options.conflictStrategy === 'skip'
          || (options.conflictStrategy === 'merge_keep_newer' && isIncomingNotNewer(note.updated_at, existing.updatedAt))) {
          skipped += 1;
          continue;
        }
      }
      note.content_md = remapAssetText(note.content_md, pathMap);
      note.props = remapProps(note.props, pathMap);
      let id: string;
      if (existing !== null) {
        const currentFormat = noteFormatRepository.get(options.conn, existing.id);
        try {
          noteFormatRepository.ensureSupported(currentFormat);
        } catch (error) {
          validation(message(error));
        }
        const incoming: NoteFormat = note.format ?? noteFormatRepository.detect(existing.id, note.content_md);
        incoming.note_id = existing.id;
        incoming.baseline_version_id = incoming.baseline_version_id === null
          ? null : lineage.get(incoming.baseline_version_id) ?? null;
        const before = noteRevisionRepository.snapshot(options.conn, existing.id, 'before_import');
        options.conn.run('UPDATE note_document_revisions SET pinned=1 WHERE version_id=?1', [before]);
        const updated = noteRepository.updateNoteWithFormat(options.conn, existing.id, {
          title: note.title, content: note.content_md, tags: note.tags,
          expectedUpdatedAt: existing.updatedAt,
        }, incoming);
        overwritten += 1;
        id = updated.id;
      } else {
        const created = noteRepository.createNoteWithConn(options.conn, {
          title: note.title, content: note.content_md, tags: note.tags,
        });
        options.conn.run('DELETE FROM note_document_revisions WHERE note_id=?1', [created.id]);
        noteRevisionRepository.discardUnpublishedHistoryLogs(options.conn);
        id = created.id;
      }
      options.conn.run('UPDATE notes SET props=?2, is_favorite=?3, created_at=?4 WHERE id=?1',
        [id, note.props === null || note.props === undefined ? null : JSON.stringify(note.props),
          note.is_favorite ? 1 : 0, note.created_at]);
      if (note.format !== null && note.format !== undefined) {
        const format = { ...note.format, note_id: id };
        format.baseline_version_id = format.baseline_version_id === null
          ? null : lineage.get(format.baseline_version_id) ?? null;
        noteFormatRepository.insert(options.conn, format);
      }
      const explicitFolderPath = typeof (note as ExportNote & { folder_path?: unknown }).folder_path === 'string'
        ? (note as ExportNote & { folder_path: string }).folder_path
        : null;
      const resolvedFolderPath = (explicitFolderPath !== null && explicitFolderPath.length > 0
        ? explicitFolderPath
        : null) ?? mdFolderHints.get(note.id) ?? prefFolderHints.get(note.id) ?? null;
      folderEnsurer.mountNote(id, resolvedFolderPath);
      imported.set(note.id, id);
    }
    for (const revision of documents.revisions) {
      const id = imported.get(revision.note_id);
      if (id === undefined) continue;
      revision.note_id = id;
      revision.version_id = lineage.get(revision.version_id) as string;
      revision.parent_version_id = revision.parent_version_id === null
        ? null : lineage.get(revision.parent_version_id) ?? null;
      revision.restored_from_version_id = revision.restored_from_version_id === null
        ? null : lineage.get(revision.restored_from_version_id) ?? null;
      if (revision.title === undefined || revision.title === null) {
        // NoteRevisionSummary always carries title; malformed archives fail the count/format gates.
      }
      revision.content_md = remapAssetText(revision.content_md, pathMap);
      revision.props = remapProps(revision.props, pathMap);
      for (const asset of revision.asset_refs) asset.value = remapAssetText(asset.value, pathMap);
      insertArchiveRevision(options.conn, revision);
    }
    for (const id of imported.values()) noteRevisionRepository.snapshot(options.conn, id, 'import');
    importRelations(options.conn, documents.notes, imported);
    if (imported.size > 0) {
      const attachmentBudget = new AttachmentBudget(options.attachmentLimits);
      for (const value of assets.values()) {
        const diskPath = resolveImportAttachmentDiskPath(options.baseDir, value.relative);
        if (diskPath === null) validation('Unsafe attachment destination');
        if (notesLocalRuntime().exists(diskPath)) filesystem(`File exists: ${diskPath}`);
        const bytes = await attachmentBudget.read(value.entry);
        writeEntryToDisk(value.entry, diskPath, bytes);
        written.push(diskPath);
      }
    }
    options.conn.exec('RELEASE import_documents');
    summary = {
      subject_count: 0,
      note_count: imported.size,
      attachment_count: written.length,
      skipped_count: skipped,
      overwritten_count: overwritten,
    };
  } catch (error) {
    try {
      options.conn.exec('ROLLBACK TO import_documents; RELEASE import_documents');
    } catch (rollbackError) {
      notesLog.warnError('[notes] import_documents rollback failed', rollbackError);
    }
    for (const path of written) {
      try {
        notesLocalRuntime().unlink(path);
      } catch (cleanupError) {
        notesLog.debugError('[notes] failed to remove imported attachment', cleanupError);
      }
    }
    throw error;
  }

  for (const [key, value] of preferences) {
    const fullKey = key.startsWith('notes.pref.') ? key : `notes.pref.${key}`;
    try {
      options.settings.save(fullKey, JSON.stringify(remapPreferenceIds(value, imported)));
    } catch (error) {
      notesLog.warn(`[notes] Document import committed; preferences could not be restored: ${message(error)}`);
    }
  }
  report(options, {
    stage: 'done', progress: 100, current_item: null,
    processed: summary.note_count, total: summary.note_count,
  });
  return summary;
}

function remapPreferenceIds(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => remapPreferenceIds(item, ids));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, remapPreferenceIds(item, ids)]));
  }
  return value;
}

function insertArchiveRevision(conn: SqlExecutor, revision: NoteRevision): void {
  const created = Date.parse(revision.created_at);
  const bucket = Number.isFinite(created) ? Math.trunc(created / 1000 / 300) : 0;
  conn.run(`INSERT INTO note_document_revisions
     (version_id,note_id,parent_version_id,restored_from_version_id,title,content_md,tags_json,props_json,
       asset_refs_json,content_format,format_version,serializer_version,source,created_at,edit_bucket,pinned)
     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`, [
    revision.version_id, revision.note_id, revision.parent_version_id, revision.restored_from_version_id,
    revision.title, revision.content_md, JSON.stringify(revision.tags),
    revision.props === null || revision.props === undefined ? null : JSON.stringify(revision.props),
    JSON.stringify(revision.asset_refs), revision.content_format, revision.format_version,
    revision.serializer_version, revision.source, revision.created_at, bucket, revision.pinned ? 1 : 0,
  ]);
}

function importRelations(
  conn: SqlExecutor,
  notes: readonly ExportNote[],
  imported: ReadonlyMap<string, string>,
): void {
  const resources = new Map<string, string>();
  for (const note of notes) {
    if (note.resource_id === null || !imported.has(note.id)) continue;
    const target = imported.get(note.id) as string;
    const row = conn.get<{ resource_id: string }>(
      'SELECT resource_id FROM notes WHERE id=?1', [target]);
    if (row !== undefined) resources.set(note.resource_id, row.resource_id);
  }
  for (const note of notes) {
    const target = imported.get(note.id);
    if (target === undefined) continue;
    for (const relation of note.relations ?? []) {
      const locator = relation.locator as { type: string; value?: unknown };
      const card = locator.type === 'card';
      const resource = card ? relation.resource_id : resources.get(relation.resource_id) ?? relation.resource_id;
      let valid = false;
      if (!card) {
        const status = noteRelationRepository.referenceStatus(
          conn, null, resource, locator as never);
        valid = status.resource_exists && status.locator_exists;
      }
      let ownerValid = true;
      if (relation.block_id !== null && relation.block_id !== undefined) {
        const content = noteRepository.getNoteContent(target, conn) ?? '';
        try {
          ownerValid = blocks(content).some((block) => block.id === relation.block_id);
        } catch (error) {
          ownerValid = false;
        }
      }
      const invalidated = relation.invalidated_at !== null
        ? relation.invalidated_at
        : (!valid || !ownerValid ? toRfc3339() : null);
      conn.run(`INSERT INTO note_learning_relations
        (id,note_id,block_id,relation_type,resource_id,locator_json,revision,invalidated_at,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,1,?7,?8,?9)`, [
        `nrel_${randomUUID().replaceAll('-', '')}`, target, relation.block_id,
        relation.relation_type, resource, JSON.stringify(locator), invalidated,
        relation.created_at, relation.updated_at,
      ]);
    }
  }
}

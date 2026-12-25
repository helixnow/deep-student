// Pure archive asset path rewriting (Obsidian wikilink embeds, Markdown images,
// HTML <img> tags outside code spans), ZIP asset planning, and document-archive
// structural validation.
import type { NoteFormat, NoteRevision } from '../../../../../contracts/ipc/generated/L10-notes.ts';
import { BatchItemError } from '../../../../platform/storage-mobile/batch-cursor.ts';
import { charCount, rustTrim } from '../../../../platform/util/index.ts';
import {
  collectPropsAssets,
  extractNoteAssetPaths,
  isUnsafeArchiveRelative,
  MAX_IMPORT_TEXT_BYTES,
  validation,
  type ExportNote,
} from '../export-common.ts';
import { deriveArchiveEntryFolderPath, isSkippedArchiveSystemEntry } from './markdown-import.ts';
import type { ArchiveEntry } from './zip-security.ts';

const EXTERNAL_ASSET_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico', 'tif', 'tiff',
  'pdf', 'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm',
]);

function safeDecodeUri(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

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
    .replace(/\p{Cc}/gu, '')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'asset';
}

export function normalizeArchiveRelativeTarget(baseEntryName: string, rawTarget: string): string | null {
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

export interface ExternalAssetIndex {
  byPath: Map<string, ArchiveEntry>;
  byLowerPath: Map<string, ArchiveEntry>;
  byBasenameLower: Map<string, ArchiveEntry[]>;
}

export function buildExternalAssetIndex(entries: readonly ArchiveEntry[]): ExternalAssetIndex {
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

export function computeMarkdownCodeSpans(markdown: string): Array<[number, number]> {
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

export function rewriteExternalMarkdownAssets(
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
    let updated = segment.replace(/!\[\[([^[\]\r\n]+?)\]\]/g, (full, inner: string) => {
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
      /!\[([^[\]\r\n]*)\]\((<[^>\r\n]+>|[^)\s]+)((?:[ \t]+["'][^"'\r\n]*["'])?)\)/g,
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

// ---------------------------------------------------------------- archive planning & validation

export interface PlannedZipAsset {
  readonly destination: string;
  readonly label: string;
}

export function planUnifiedZipAssets(
  entries: readonly ArchiveEntry[],
  assetNamespace: string,
): {
  assetPaths: Map<string, string>;
  destByEntryName: Map<string, string>;
  plannedAssets: Map<ArchiveEntry, PlannedZipAsset>;
} {
  const assetPaths = new Map<string, string>();
  const destByEntryName = new Map<string, string>();
  const plannedAssets = new Map<ArchiveEntry, PlannedZipAsset>();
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
  return { assetPaths, destByEntryName, plannedAssets };
}

export function planDocumentArchiveAssets(
  entries: readonly ArchiveEntry[],
  namespace: string,
): {
  assets: Map<string, { entry: ArchiveEntry; relative: string }>;
  pathMap: Map<string, string>;
} {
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
  return { assets, pathMap };
}

export function extractMarkdownFolderHints(entries: readonly ArchiveEntry[]): Map<string, string> {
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
  return mdFolderHints;
}

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function optionalString(value: unknown): boolean {
  return value == null || typeof value === 'string';
}

/** Only block markers and column directives can change the document envelope. */
export function needsStructureParse(body: string): boolean {
  return body.includes('<!-- ds:') || body.includes(':::');
}

export function validateDocumentArchiveItem(
  kind: 'note' | 'revision',
  item: ExportNote | NoteRevision,
  paths: ReadonlyMap<string, string>,
  validateFormat: (noteId: string, content: string, format: NoteFormat | null) => void,
): void {
  if (item === null || typeof item !== 'object' || typeof item.content_md !== 'string'
    || !nonempty(item.title) || !nonempty(item.created_at)
    || !Array.isArray(item.tags) || item.tags.some(tag => typeof tag !== 'string')) {
    throw new BatchItemError('invalid_metadata');
  }
  const required = extractNoteAssetPaths(item.content_md);
  collectPropsAssets(item.props, required);
  let format: NoteFormat | null;
  let noteId: string;
  if (kind === 'note') {
    const note = item as ExportNote;
    if (!nonempty(note.id) || !nonempty(note.updated_at) || !optionalString(note.resource_id)
      || !rustTrim(note.title) || charCount(note.title) > 500 || /(?!\t)\p{Cc}/u.test(note.title)
      || note.tags.length > 100 || note.tags.some(tag => charCount(tag) > 100 || /\p{Cc}/u.test(tag))
      || (note.is_favorite != null && typeof note.is_favorite !== 'boolean')) {
      throw new BatchItemError('invalid_metadata');
    }
    noteId = note.id;
    format = note.format ?? null;
  } else {
    const revision = item as NoteRevision;
    if (!nonempty(revision.note_id) || !nonempty(revision.version_id) || !nonempty(revision.source)
      || !optionalString(revision.parent_version_id) || !optionalString(revision.restored_from_version_id)
      || !Array.isArray(revision.asset_refs)) throw new BatchItemError('invalid_metadata');
    for (const ref of revision.asset_refs) {
      if (!nonempty(ref?.kind) || !nonempty(ref.value)) throw new BatchItemError('invalid_metadata');
      if (ref.kind === 'notes_asset') required.add(ref.value.replaceAll('\\', '/'));
    }
    noteId = revision.note_id;
    format = {
      note_id: noteId, content_format: revision.content_format, format_version: revision.format_version,
      serializer_version: revision.serializer_version, baseline_version_id: null,
    };
  }
  if (format !== null && (!nonempty(format.content_format) || !Number.isSafeInteger(format.format_version)
    || !nonempty(format.serializer_version) || !optionalString(format.baseline_version_id))) {
    throw new BatchItemError('invalid_metadata');
  }
  // Unsupported formats and incomplete archives must still fail before any note is published.
  validateFormat(noteId, needsStructureParse(item.content_md) ? item.content_md : '', format);
  for (const path of required) {
    if (!paths.has(path)) validation('Archive is missing a referenced current/history attachment');
  }
}

/** Only pass actual asset references through the path remapper, never a character at a time across the body. */
export function remapDocumentText(text: string, paths: ReadonlyMap<string, string>): string {
  if (!paths.size || !text.includes('notes_assets')) return text;
  const variants = [...paths.keys()].sort((a, b) => b.length - a.length).flatMap(path =>
    [...new Set([path, path.replaceAll('/', '\\'), path.replaceAll(' ', '%20')])].map(from => ({ from, to: paths.get(path)! })));
  let offset = 0;
  let result = '';
  for (let i = text.indexOf('notes_assets'); i >= 0; i = text.indexOf('notes_assets', Math.max(i + 1, offset))) {
    const match = variants.find(({ from }) => text.startsWith(from, i)
      && (i + from.length === text.length || /[\s)\]}"'<>?,#]/.test(text[i + from.length]!)));
    if (!match) continue;
    result += text.slice(offset, i) + match.to;
    offset = i + match.from.length;
  }
  return result + text.slice(offset);
}

export function shouldReportProgress(processed: number, total: number): boolean {
  if (total <= 200) return true;
  const step = Math.max(Math.ceil(total / 200), 1);
  return processed === 1 || processed === total || processed % step === 0;
}

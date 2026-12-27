// note_repo.rs: VFS note metadata CRUD, FTS search, tags, links, trash and folder placement.
import { nanoid } from 'nanoid';
import { markdownLinkContext } from '../../../../contracts/markdown-code.ts';
import { blockIdFromHeading } from '../../../../contracts/note-block-link.ts';
import type { VfsNote, ResourceLocation } from '../api.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import {
  databaseFailure, invalid, invalidParam, NoteDocumentError, notFound,
} from './errors.ts';
import { noteTransaction } from './transaction.ts';
import { noteRelationRepository } from './relations.ts';
import { parsePropsCell, normalizeNoteProps } from './props.ts';
import { noteFormatRepository } from './format.ts';
import { noteRevisionRepository } from './revisions.ts';
import { noteResourceRepos, vfsRepoCall } from './resource-deps.ts';
import { runWithoutChangeLogEcho } from '../../vfs-repos/api.ts';
import { notesLog } from './log.ts';
import { decodeJson, decodeJsonExact } from './json.ts';
import { charCount, rustTrim, takeChars, utf8ByteLength } from '../../../platform/util/index.ts';
import { nowEpochNanos, parseRfc3339, toRfc3339Opts } from '../../../platform/time/index.ts';

let defaultConnection: SqlExecutor | null = null;

/** The plugin wires the VFS handle once; tests pass an executor explicitly. */
export function configureNotesRepository(conn: SqlExecutor | null): void {
  defaultConnection = conn;
}

function connection(conn?: SqlExecutor): SqlExecutor {
  const resolved = conn ?? defaultConnection;
  if (resolved === null) databaseFailure('VFS database not configured');
  return resolved;
}

export interface ParsedNoteLink {
  raw_target: string;
  heading: string | null;
  alias: string | null;
  position: number;
  kind: 'wikilink' | 'noteref';
}

export interface NoteBacklink {
  sourceId: string; sourceTitle: string; heading: string | null; alias: string | null;
  position: number; sourceUpdatedAt: string;
}

export interface NoteOutgoingLink {
  targetId: string | null; targetTitle: string; heading: string | null; alias: string | null;
  position: number; linkType: string; resolved: boolean;
}

export interface NoteUnresolvedLink {
  sourceId: string; sourceTitle: string; targetTitle: string; heading: string | null;
  alias: string | null; position: number; linkType: string;
}

interface NoteRow {
  id: string;
  resource_id: string;
  title: string;
  tags: string;
  is_favorite: number | boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  props?: string | null;
}

export interface NoteMetadataUpdate {
  title?: string | null;
  tags?: string[] | null;
  isFavorite?: boolean | null;
  props?: unknown;
  expectedUpdatedAt?: string | null;
}

export interface UpdateNoteParams {
  title?: string | null;
  content?: string | null;
  tags?: string[] | null;
  expectedUpdatedAt?: string | null;
}

export function nextUpdatedAt(current: string): string {
  const now = Date.now();
  const parsed = parseRfc3339(current)?.millis ?? null;
  const next = parsed !== null ? Math.max(now, parsed + 1) : now;
  return toRfc3339Opts(BigInt(next) * 1_000_000n, 'Millis', true);
}

function rowToNote(row: NoteRow): VfsNote {
  return noteFromRow(row, false);
}

function noteFromRow(row: NoteRow, exactProps: boolean): VfsNote {
  let tags: string[] = [];
  try {
    const parsed = decodeJson(row.tags);
    if (Array.isArray(parsed) && parsed.every((tag) => typeof tag === 'string')) tags = parsed;
    else notesLog.warn(`[VFS::NoteRepo] Failed to parse tags JSON for note ${row.id}: not a string array`);
  } catch (error) {
    notesLog.warn(`[VFS::NoteRepo] Failed to parse tags JSON for note ${row.id}: ${String(error)}; Raw JSON: ${row.tags}`);
  }
  return {
    id: row.id,
    resourceId: row.resource_id,
    title: row.title,
    tags,
    isFavorite: Number(row.is_favorite) !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    props: parsePropsCell(row.id, row.props, exactProps),
  };
}

const MAX_TITLE_CHARS = 500;

function numberedTitle(title: string, index: number): string {
  const suffix = ` (${index})`;
  return takeChars(title, MAX_TITLE_CHARS - suffix.length) + suffix;
}

function validateTitle(title: string): void {
  if (rustTrim(title).length === 0) invalidParam('title', '标题不能为空');
  if (charCount(title) > MAX_TITLE_CHARS) invalidParam('title', '标题过长（最多 500 个字符）');
  if (/(?!\t)\p{Cc}/u.test(title)) {
    invalidParam('title', '标题不能包含换行等控制字符');
  }
}

export const MAX_NOTE_CONTENT_BYTES = 64 * 1024 * 1024;

function validateContent(content: string): void {
  if (utf8ByteLength(content) > MAX_NOTE_CONTENT_BYTES) {
    invalidParam('content', '笔记正文超出最大体积限制（最多 64 MB）');
  }
}

function validateTags(tags: readonly string[]): void {
  if (tags.length > 100) invalidParam('tags', '标签数量超出上限（最多 100 个）');
  for (const tag of tags) {
    if (charCount(tag) > 100) invalidParam('tags', '标签过长（最多 100 个字符）');
    if (/\p{Cc}/u.test(tag)) invalidParam('tags', '标签不能包含控制字符');
  }
}

export function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** notes_fts uses trigram: <3 characters falls back to LIKE. */
function buildFtsMatchQuery(keyword: string): string | null {
  const trimmed = rustTrim(keyword);
  if (charCount(trimmed) < 3) return null;
  return `"${trimmed.replace(/"/g, '""')}"`;
}

function makeSearchSnippet(text: string, keyword: string, maxChars: number): string | null {
  const trimmedText = rustTrim(text);
  if (trimmedText.length === 0) return null;
  const lowerText = trimmedText.toLowerCase();
  const lowerKeyword = rustTrim(keyword).toLowerCase();
  const byteIndex = lowerKeyword.length === 0 ? -1 : lowerText.indexOf(lowerKeyword);
  const charIndex = byteIndex < 0 ? 0 : charCount(lowerText.slice(0, byteIndex));
  const chars = [...trimmedText];
  const half = Math.floor(maxChars / 2);
  const startChar = Math.max(0, charIndex - half);
  const endChar = startChar + maxChars;
  let snippet = chars.slice(startChar, Math.min(endChar, chars.length)).join('');
  if (startChar > 0) snippet = `…${snippet}`;
  if (endChar < chars.length) snippet = `${snippet}…`;
  return snippet;
}

interface HitRow extends NoteRow { body: string }

function hit(row: HitRow, keyword: string): [VfsNote, string | null] {
  return [rowToNote(row), makeSearchSnippet(row.body, keyword, 160)];
}

function sliceLimitOffset<T>(items: readonly T[], limit: number, offset = 0): T[] {
  const start = Math.max(0, offset);
  if (limit < 0) return items.slice(start);
  if (limit === 0) return [];
  return items.slice(start, start + limit);
}

function canonicalPropsEqual(existingRaw: string | null | undefined, normalizedRaw: string | null): boolean {
  const leftRaw = existingRaw ?? null;
  if (leftRaw === normalizedRaw) return true;
  if (leftRaw === null || normalizedRaw === null) return false;
  try {
    const leftParsed = decodeJsonExact(leftRaw);
    const rightParsed = decodeJsonExact(normalizedRaw);
    if (
      leftParsed === null
      || rightParsed === null
      || typeof leftParsed !== 'object'
      || typeof rightParsed !== 'object'
      || Array.isArray(leftParsed)
      || Array.isArray(rightParsed)
    ) {
      return false;
    }
    const leftEntries = Object.entries(leftParsed as Record<string, unknown>);
    const rightEntries = Object.entries(rightParsed as Record<string, unknown>);
    if (leftEntries.length === 0 || leftEntries.length !== rightEntries.length) return false;
    const cmp = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);
    return JSON.stringify(Object.fromEntries([...leftEntries].sort(cmp)))
      === JSON.stringify(Object.fromEntries([...rightEntries].sort(cmp)));
  } catch {
    return false;
  }
}

function sha256(content: string): string {
  return vfsRepoCall(() => noteResourceRepos().resources.computeHash(content));
}

function computeHashWithSalt(content: string, salt: string): string {
  return vfsRepoCall(() => noteResourceRepos().resources.computeHashWithSalt(content, salt));
}

function createOrReuse(conn: SqlExecutor, type: 'note', data: string, hash: string, sourceId: string | null, sourceTable: string | null): { resourceId: string; isNew: boolean } {
  const result = vfsRepoCall(() => noteResourceRepos().resources.createOrReuseWithHash(
    conn, type, data, hash, sourceId, sourceTable, null));
  return { resourceId: result.resourceId, isNew: result.isNew };
}

function purgeIndexArtifacts(conn: SqlExecutor, resourceId: string): void {
  vfsRepoCall(() => noteResourceRepos().embeddingUnits.purgeIndexArtifactsByResource(conn, resourceId));
}

function markIndexPending(conn: SqlExecutor, resourceId: string): void {
  vfsRepoCall(() => noteResourceRepos().indexStates.markPending(conn, resourceId));
}

function disableNoteUnits(conn: SqlExecutor, noteId: string): void {
  const resource = conn.get<{ resource_id: string; deleted_at: string | null }>(
    'SELECT resource_id,deleted_at FROM notes WHERE id=?1', [noteId],
  );
  if (resource === undefined || resource.resource_id === '') return;
  if (noteRelationRepository.preserveSharedNoteReferences(conn, resource.resource_id, resource.deleted_at)) return;
  const disabled = vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.disableNoteUnitsWithConn(conn, resource.resource_id));
  if (disabled > 0) notesLog.info(`[VFS::NoteRepo] Disabled ${disabled} index units for soft-deleted note ${noteId} (resource=${resource.resource_id})`);
}

function checkLeaseWrite(conn: SqlExecutor, noteId: string): void {
  const blocked = conn.get<{ blocked: number }>(
    'SELECT EXISTS(SELECT 1 FROM note_editor_lease_notes ln WHERE ln.note_id=?1 AND NOT EXISTS(SELECT 1 FROM note_editor_write_grants g WHERE g.token=ln.token)) AS blocked',
    [noteId]);
  if (Number(blocked?.blocked ?? 0) !== 0) throw new NoteDocumentError('conflict', 'Stored revision changed; reload before retrying', 'notes.lease_conflict');
}

// ------------------------------------------------------------------ Markdown links

function byteLengthPrefix(content: string, end: number): number {
  return utf8ByteLength(content.slice(0, end));
}

const STATIC_EMBED_MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?|heic|heif|pdf|mp3|wav|m4a|ogg|flac|aac|opus|mp4|webm|mov|mkv)$/i;

function firstDelimIndex(text: string, ascii: string, fullwidth: string): number {
  const a = text.indexOf(ascii);
  const f = text.indexOf(fullwidth);
  return a < 0 ? f : (f < 0 ? a : Math.min(a, f));
}

function parseNoteAliasesValue(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = rustTrim(raw);
    if (trimmed.length === 0) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed: unknown = decodeJson(trimmed);
        items = Array.isArray(parsed) ? parsed : trimmed.split(/[,，;；\r\n]+/);
      } catch {
        items = trimmed.split(/[,，;；\r\n]+/);
      }
    } else {
      items = trimmed.split(/[,，;；\r\n]+/);
    }
  } else if (typeof raw === 'number') {
    items = [String(raw)];
  } else {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const text = rustTrim(String(item));
    const lower = text.toLowerCase();
    if (text.length === 0 || seen.has(lower)) continue;
    seen.add(lower);
    out.push(text);
  }
  return out;
}

function extractNoteAliasesFromPropsObject(props: unknown): string[] {
  if (props === null || props === undefined || typeof props !== 'object' || Array.isArray(props)) return [];
  const combined: string[] = [];
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
    const lowerKey = rustTrim(key).toLowerCase();
    if (lowerKey !== 'aliases' && lowerKey !== 'alias') continue;
    for (const alias of parseNoteAliasesValue(value)) {
      const lower = alias.toLowerCase();
      if (!seen.has(lower)) { seen.add(lower); combined.push(alias); }
    }
  }
  return combined;
}

function extractNoteAliasesFromPropsRaw(rawProps: string | null): string[] {
  if (rawProps === null || rustTrim(rawProps).length === 0) return [];
  try {
    const parsed: unknown = decodeJson(rawProps);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return extractNoteAliasesFromPropsObject(parsed as Record<string, unknown>);
    }
  } catch (error) {
    notesLog.debugError('[VFS::NoteRepo] malformed props during alias link scan', error);
  }
  return [];
}

function stripMarkdownExt(value: string): string {
  return rustTrim(value.replace(/\.(?:md|markdown)$/i, ''));
}

function normalizeUnresolvedLinkNorm(rawDisplayTitle: string): string {
  const trimmed = rustTrim(rawDisplayTitle);
  if (!trimmed.includes('/') && !trimmed.includes('\\')) return trimmed.toLowerCase();
  const segments = trimmed.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    .split('/').map((seg) => rustTrim(seg)).filter((seg) => seg.length > 0);
  // Keep paths out of the shipped LOWER(title) trigger. A later literal
  // title containing a slash must not steal a qualified folder link.
  return 'PATH://' + (segments.length === 0 ? trimmed : segments.join('/')).toLowerCase();
}

interface CatalogNoteEntry {
  id: string;
  title: string;
  titleLower: string;
  strippedTitleLower: string;
  lowerAliases: string[];
  folderLowers: string[];
}

function buildNoteFolderPathsMap(conn: SqlExecutor): Map<string, string[]> {
  const byNoteId = new Map<string, string[]>();
  let snapshot: ReturnType<NonNullable<ReturnType<typeof noteResourceRepos>['folders']['readActiveFolderTreeSnapshot']>> | undefined;
  try {
    snapshot = noteResourceRepos().folders.readActiveFolderTreeSnapshot?.(conn, 'note');
  } catch (error) {
    notesLog.debugError('[VFS::NoteRepo] folder table probe failed', error);
    return byNoteId;
  }
  if (snapshot === undefined || !snapshot.tablesPresent) return byNoteId;
  const activeFolders = new Map<string, { parentId: string | null; title: string }>();
  for (const row of snapshot.folders) {
    activeFolders.set(row.id, { parentId: row.parentId, title: rustTrim(row.title) });
  }
  const cache = new Map<string, string | null>();
  const resolveLower = (folderId: string): string | null => {
    if (cache.has(folderId)) return cache.get(folderId) ?? null;
    const segments: string[] = [];
    const visited = new Set<string>();
    let cur: string | null = folderId;
    while (cur !== null) {
      if (visited.has(cur)) { cache.set(folderId, null); return null; }
      visited.add(cur);
      const folder = activeFolders.get(cur);
      if (folder === undefined) { cache.set(folderId, null); return null; }
      if (folder.title.length > 0) segments.push(folder.title);
      cur = folder.parentId;
    }
    const joined = segments.reverse().join('/').toLowerCase();
    cache.set(folderId, joined);
    return joined;
  };
  for (const row of snapshot.items) {
    const folderLower = row.folderId === null ? '' : resolveLower(row.folderId);
    if (folderLower === null) continue;
    const list = byNoteId.get(row.itemId);
    if (list === undefined) byNoteId.set(row.itemId, [folderLower]);
    else if (!list.includes(folderLower)) list.push(folderLower);
  }
  return byNoteId;
}

function createNoteLinkResolutionCatalog(conn: SqlExecutor) {
  let entries: CatalogNoteEntry[] | null = null;
  let foldersLoaded = false;
  const ensureEntries = (withFolders: boolean): CatalogNoteEntry[] => {
    if (entries === null) {
      entries = conn.all<{ id: string; title: string; props: string | null }>(
        'SELECT id, title, props FROM notes WHERE deleted_at IS NULL ORDER BY id ASC',
      ).map((row) => {
        const trimmedTitle = rustTrim(row.title);
        return {
          id: row.id,
          title: row.title,
          titleLower: trimmedTitle.toLowerCase(),
          strippedTitleLower: stripMarkdownExt(trimmedTitle).toLowerCase(),
          lowerAliases: extractNoteAliasesFromPropsRaw(row.props).map((a) => a.toLowerCase()),
          folderLowers: [],
        };
      });
    }
    if (withFolders && !foldersLoaded) {
      foldersLoaded = true;
      const folderMap = buildNoteFolderPathsMap(conn);
      for (const entry of entries) entry.folderLowers = folderMap.get(entry.id) ?? [''];
    }
    return entries;
  };

  return {
    resolveByTitle(target: string): { id: string; title: string } | undefined {
      const list = ensureEntries(false);
      const lower = rustTrim(target).toLowerCase();
      for (const item of list) if (item.titleLower === lower) return { id: item.id, title: item.title };
      const stripped = stripMarkdownExt(target).toLowerCase();
      if (stripped.length > 0 && stripped !== lower) {
        for (const item of list) if (item.titleLower === stripped) return { id: item.id, title: item.title };
      }
      return undefined;
    },
    resolveByPath(rawTarget: string): { id: string; title: string } | undefined {
      const trimmedRaw = rustTrim(rawTarget);
      if (!trimmedRaw.includes('/') && !trimmedRaw.includes('\\')) return undefined;
      const slashNorm = trimmedRaw.replace(/\\/g, '/');
      const segments = slashNorm.replace(/^\/+|\/+$/g, '').split('/').map((s) => rustTrim(s)).filter((s) => s.length > 0);
      if (segments.length === 0) return undefined;
      const requireExact = slashNorm.startsWith('/') || segments.length === 1;
      const targetFolderLower = segments.length > 1 ? segments.slice(0, -1).join('/').toLowerCase() : '';
      const leaf = segments[segments.length - 1]!;
      const leafLower = leaf.toLowerCase();
      const strippedLeaf = stripMarkdownExt(leaf).toLowerCase();
      const list = ensureEntries(true);
      for (const item of list) {
        if (item.folderLowers.includes(targetFolderLower) && item.titleLower === leafLower) return { id: item.id, title: item.title };
      }
      if (strippedLeaf.length > 0 && strippedLeaf !== leafLower) {
        for (const item of list) {
          if (item.folderLowers.includes(targetFolderLower) && (item.titleLower === strippedLeaf || item.strippedTitleLower === strippedLeaf)) {
            return { id: item.id, title: item.title };
          }
        }
      }
      if (!requireExact && targetFolderLower.length > 0) {
        const suffix = `/${targetFolderLower}`;
        for (const item of list) {
          if (item.folderLowers.some((f) => f.endsWith(suffix)) && item.titleLower === leafLower) return { id: item.id, title: item.title };
        }
        if (strippedLeaf.length > 0 && strippedLeaf !== leafLower) {
          for (const item of list) {
            if (item.folderLowers.some((f) => f.endsWith(suffix)) && (item.titleLower === strippedLeaf || item.strippedTitleLower === strippedLeaf)) {
              return { id: item.id, title: item.title };
            }
          }
        }
      }
      return undefined;
    },
    resolveByAlias(target: string): { id: string; title: string } | undefined {
      const list = ensureEntries(false);
      const lower = rustTrim(target).toLowerCase();
      for (const item of list) if (item.lowerAliases.includes(lower)) return { id: item.id, title: item.title };
      return undefined;
    },
  };
}

function collectNoteUnresolvedMatchNorms(conn: SqlExecutor, note: VfsNote): string[] {
  const norms = new Set<string>([NOTE_ID_PREFIX + note.id]);
  const addTitle = (value: string) => {
    for (const ext of ['', '.md', '.markdown']) norms.add(normalizeUnresolvedLinkNorm(value + ext));
  };
  const title = rustTrim(note.title);
  addTitle(title);
  for (const alias of extractNoteAliasesFromPropsObject(note.props)) {
    norms.add(normalizeUnresolvedLinkNorm(alias));
  }
  let chains: string[][] = [];
  try {
    chains = noteResourceRepos().folders.listActiveItemAncestorTitles?.(conn, 'note', note.id) ?? [];
  } catch (error) {
    notesLog.debugError('[VFS::NoteRepo] folder ancestor lookup failed', error);
  }
  for (const chain of [[], ...chains]) {
    const segments = chain.map((part) => rustTrim(part)).filter(Boolean);
    for (let i = 0; i < Math.max(1, segments.length); i += 1) {
      const folder = segments.slice(i).join('/');
      addTitle(`${folder}/${title}`);
      if (stripMarkdownExt(title) !== title) addTitle(`${folder}/${stripMarkdownExt(title)}`);
    }
  }
  return [...norms];
}

type NoteExcerpt = { url: string; label: string; blockId?: string };

function indexBodyLinks(conn: SqlExecutor, noteId: string, content: string, clearRemoved = true): ParsedNoteLink[] {
  const excerpts: NoteExcerpt[] = [];
  const links = extractNoteLinks(content, excerpts);
  if (clearRemoved || excerpts.length) {
    vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.syncNoteExcerptsWithConn(conn, noteId, excerpts));
  }
  return links;
}

export function extractNoteLinks(content: string, excerpts?: NoteExcerpt[]): ParsedNoteLink[] {
  const SCHEME = 'note://';
  const links: ParsedNoteLink[] = [];
  const hasExcerpts = excerpts && /ds-anchor:\/\/v1\/(?:media|pdf)\//.test(content);
  if (!hasExcerpts && !/\[\[|【【|note:\/\/|ds-block:\/\//.test(content)) return links;
  const { codeRanges, blockLinks } = markdownLinkContext(content, hasExcerpts ? (url, label, start, quoteStart) => {
    // Only the excerpt attribution line is managed. A pasted link or a handout
    // may have its own provenance and must not acquire a second backlink.
    if (!url.startsWith('ds-anchor://v1/')) return;
    const lead = content.slice(Math.max(quoteStart, start - 160), start);
    if (!/(?:^|[\r\n])[ \t>]*—[ \t]+[^[\]\r\n]*$/.test(lead)) return;
    const before = content.slice(Math.max(0, quoteStart - 180), quoteStart);
    const blockId = /<!-- ds:block-id=([A-Za-z0-9_-]{1,128}) -->\s*$/.exec(before)?.[1];
    excerpts.push({ url, label, blockId });
  } : undefined);
  const inCode = (position: number) => codeRanges.some(({ start, end }) => position >= start && position < end);
  const wikiRanges: Array<[number, number]> = [];

  const scanBracketLinks = (openDelim: '[[' | '【【', closeDelim: ']]' | '】】'): void => {
    let cursor = 0;
    while (true) {
      const bracketStart = content.indexOf(openDelim, cursor);
      if (bracketStart < 0) break;
      const innerStart = bracketStart + openDelim.length;
      const close = content.indexOf(closeDelim, innerStart);
      if (close < 0) break;
      const inner = content.slice(innerStart, close);
      const nestedOpen = inner.lastIndexOf(openDelim);
      if (nestedOpen >= 0) { cursor = innerStart + nestedOpen; continue; }
      cursor = close + closeDelim.length;
      if (inner.includes('\n') || inner.includes('\r')) continue;

      const prevChar = bracketStart > 0 ? content.charAt(bracketStart - 1) : '';
      const isEmbed = prevChar === '!' || prevChar === '！';
      const tokenStart = isEmbed ? bracketStart - 1 : bracketStart;
      if (inCode(tokenStart) || inCode(bracketStart)) continue;
      if (wikiRanges.some(([start, end]) => bracketStart >= start && bracketStart < end)) continue;
      wikiRanges.push([tokenStart, close + closeDelim.length]);
      const startByte = byteLengthPrefix(content, tokenStart);

      const pipe = firstDelimIndex(inner, '|', '｜');
      const targetPart = pipe < 0 ? inner : inner.slice(0, pipe);
      const alias = pipe < 0 ? null : rustTrim(inner.slice(pipe + 1)) || null;
      const hash = firstDelimIndex(targetPart, '#', '＃');
      const targetRaw = hash < 0 ? targetPart : targetPart.slice(0, hash);
      let heading: string | null = null;
      if (hash >= 0) {
        const fragment = rustTrim(targetPart.slice(hash + 1));
        if (fragment.startsWith('^')) {
          const blockId = rustTrim(fragment.slice(1));
          heading = blockId.length > 0 ? `^${blockId}` : null;
        } else if (fragment.length > 0) {
          heading = fragment;
        }
      }
      const target = rustTrim(targetRaw);
      if (target.length === 0) continue;
      if (target.startsWith(SCHEME)) {
        const id = rustTrim(target.slice(SCHEME.length));
        if (id.length === 0) continue;
        links.push({ raw_target: id, heading, alias, position: startByte, kind: 'noteref' });
      } else {
        const cleanMedia = rustTrim(target.split('?')[0] ?? '');
        if (isEmbed && STATIC_EMBED_MEDIA_EXT_RE.test(cleanMedia)) continue;
        links.push({ raw_target: target, heading, alias, position: startByte, kind: 'wikilink' });
      }
    }
  };

  scanBracketLinks('[[', ']]');
  scanBracketLinks('【【', '】】');

  // Block links are explicit ID references with the existing #^blockId anchor.
  for (const link of blockLinks) {
    if (wikiRanges.some(([start, end]) => link.start >= start && link.start < end)) continue;
    const position = byteLengthPrefix(content, link.start);
    links.push({ raw_target: link.target, heading: link.heading, alias: link.label, position, kind: 'noteref' });
  }

  let cursor = 0;
  while (true) {
    const relative = content.indexOf(SCHEME, cursor);
    if (relative < 0) break;
    const start = relative;
    const idStart = start + SCHEME.length;
    let idEnd = idStart;
    while (idEnd < content.length && /[A-Za-z0-9_-]/.test(content.charAt(idEnd))) idEnd += 1;
    cursor = Math.max(idEnd, idStart);
    if (wikiRanges.some(([rangeStart, rangeEnd]) => start >= rangeStart && start < rangeEnd)) continue;
    if (inCode(start)) continue;
    const startByte = byteLengthPrefix(content, start);
    const id = content.slice(idStart, idEnd);
    if (id.length === 0) continue;
    // Keep the URI byte offset used by existing indexes, but carry the
    // visible label and decoded anchor of [label](note://id#heading).
    const labelStart = content.startsWith('](', start - 2) ? content.lastIndexOf('[', start - 2) : -1;
    const label = labelStart >= 0 ? content.slice(labelStart + 1, start - 2) : '';
    const suffix = label && !/[\]\r\n]/.test(label)
      ? /^(?:\?[^\s)#]*)?(?:#([^\s)]*))?\)/.exec(content.slice(idEnd))
      : null;
    const rawHeading = suffix?.[1];
    let heading: string | null = null;
    if (rawHeading) {
      try { heading = rustTrim(decodeURIComponent(rawHeading)) || null; }
      catch { heading = rawHeading; } // Preserve malformed escapes as literal heading text.
    }
    links.push({ raw_target: id, heading, alias: suffix ? rustTrim(label) || null : null, position: startByte, kind: 'noteref' });
  }
  return links.sort((a, b) => a.position - b.position);
}

// The shipped resolver triggers match LOWER(title). An uppercase scheme keeps
// explicit, case-sensitive IDs out of that namespace, even for a title equal
// to the literal URI. This is local derived data, never sent over sync.
const NOTE_ID_PREFIX = 'NOTE://';
const AUTOCOMPLETE_NOTE_ID = /^note_[A-Za-z0-9_-]{10}$/;

function resolveIncomingNoteRefs(conn: SqlExecutor, id: string): void {
  conn.run(`UPDATE note_links SET target_id=?1
    WHERE target_id IS NULL AND target_title_norm=?2 AND target_title=?1
      AND EXISTS (SELECT 1 FROM notes WHERE id=?1 AND deleted_at IS NULL)`, [id, NOTE_ID_PREFIX + id]);
}

// A pre-upgrade index may already point to a namesake after a purge. Recover
// the written ID from the original byte position, not the cached target/title.
// Leave resolved title links alone: their targets may since have been renamed.
function repairLegacyNoteRefs(conn: SqlExecutor, batchSize: number, rebuilt: boolean): void {
  const owner = noteResourceRepos().noteOwnerWrites;
  // A legacy [[id|title]] and a title link have identical old graph rows. Read
  // their bodies in batches once, including sources still in the trash.
  const upgrade = !vfsRepoCall(() => owner.isNoteLinkIdentityRepairDoneWithConn(conn));
  const recoverBlocks = !vfsRepoCall(() => owner.isNoteLinkIdentityRepairDoneWithConn(conn, 'blocks'));
  const candidates = upgrade ? '1' : "l.link_type='noteref' AND l.target_title_norm != ('NOTE://' || l.target_title)";
  // Old libraries can have a block-only source with no graph rows. Check note
  // bodies once, including trash. Subsequent launches only inspect the graph.
  const sourcesSql = recoverBlocks
    ? `SELECT n.id, n.resource_id FROM notes n JOIN resources r ON r.id=n.resource_id
       WHERE n.id > ?1 ${rebuilt ? 'AND n.deleted_at IS NOT NULL' : ''}
         AND (instr(r.data,'ds-block://note/') > 0 OR EXISTS (
           SELECT 1 FROM note_links l WHERE l.source_id=n.id AND ${candidates}))
       ORDER BY n.id LIMIT ?2`
    : `SELECT l.source_id AS id, n.resource_id FROM note_links l JOIN notes n ON n.id=l.source_id
       WHERE l.source_id > ?1 AND ${candidates} ${rebuilt ? 'AND n.deleted_at IS NOT NULL' : ''}
       GROUP BY l.source_id ORDER BY l.source_id LIMIT ?2`;
  let after = '';
  const size = Math.min(2000, Math.max(1, batchSize));
  for (;;) {
    const sources = conn.all<{ id: string; resource_id: string }>(sourcesSql, [after, size]);
    if (sources.length === 0) break;
    noteTransaction(conn, () => {
      const bodies = vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
        conn, sources.map((row) => row.resource_id)));
      for (const source of sources) {
        for (const link of extractNoteLinks(bodies.get(source.resource_id) ?? '')) {
          const id = rustTrim(link.raw_target);
          if (link.kind !== 'noteref' && !AUTOCOMPLETE_NOTE_ID.test(id)) {
            // Older clients substituted the owner's title for an alias or path.
            // Preserve literal title bindings even when their owner was renamed.
            if (upgrade) {
              conn.run(`UPDATE note_links SET target_title=?1, target_title_norm=?2, target_id=NULL
                WHERE source_id=?3 AND position=?4 AND link_type='wikilink'
                  AND target_title_norm!=?5 AND target_title_norm!=?6`,
              [id, normalizeUnresolvedLinkNorm(id), source.id, link.position,
                NOTE_ID_PREFIX + id, /[\\/]/.test(id) ? normalizeUnresolvedLinkNorm(id) : id.toLowerCase()]);
            }
            continue;
          }
          if (recoverBlocks && link.kind === 'noteref' && blockIdFromHeading(link.heading)) {
            conn.run(`INSERT OR REPLACE INTO note_links
              (source_id, position, target_id, target_title, target_title_norm, heading, alias, link_type)
              VALUES (?1,?2,(SELECT id FROM notes WHERE id=?3 AND deleted_at IS NULL),?3,?4,?5,?6,'noteref')`,
            [source.id, link.position, id, NOTE_ID_PREFIX + id, link.heading, link.alias]);
            continue;
          }
          conn.run(`UPDATE note_links SET target_title=?1, target_title_norm=?2,
            target_id=(SELECT id FROM notes WHERE id=?1 AND deleted_at IS NULL), heading=?6, alias=?7
            WHERE source_id=?3 AND position=?4 AND link_type=?5`,
          [id, NOTE_ID_PREFIX + id, source.id, link.position, link.kind, link.heading, link.alias]);
        }
      }
    });
    after = sources[sources.length - 1]!.id;
  }
  if (upgrade) vfsRepoCall(() => owner.markNoteLinkIdentityRepairDoneWithConn(conn, Date.now()));
  if (recoverBlocks) vfsRepoCall(() => owner.markNoteLinkIdentityRepairDoneWithConn(conn, Date.now(), 'blocks'));
}

interface StoredLink {
  target_id: string | null;
  target_title: string;
  target_title_norm: string;
  link_type: string;
  heading: string | null;
  alias: string | null;
  position: number;
}

interface SourceLink extends StoredLink {
  source_id: string;
  title: string;
  updated_at: string;
}

// Alias properties and folder membership can change without touching a
// source note. Only literal titles and explicit IDs are durable bindings.
// Resolve the other rows against one lazy snapshot per query, in ID order.
function createPendingLinkResolver(conn: SqlExecutor) {
  const catalog = createNoteLinkResolutionCatalog(conn);
  type Owner = { id: string; title: string };
  const owners = new Map<string, Owner | undefined>();
  return (row: StoredLink): Owner | undefined => {
    const target = row.target_title;
    if (row.link_type === 'noteref' || row.target_title_norm === NOTE_ID_PREFIX + target) {
      return conn.get<Owner>('SELECT id, title FROM notes WHERE id=?1 AND deleted_at IS NULL', [target]);
    }
    if (!owners.has(target)) {
      owners.set(target, catalog.resolveByPath(target) ?? catalog.resolveByTitle(target) ?? catalog.resolveByAlias(target));
    }
    return owners.get(target);
  };
}

function incomingLinks(conn: SqlExecutor, note: VfsNote): SourceLink[] {
  const norms = collectNoteUnresolvedMatchNorms(conn, note);
  const resolve = createPendingLinkResolver(conn);
  return conn.all<SourceLink>(
    `SELECT l.*, n.title, n.updated_at
     FROM note_links l JOIN notes n ON n.id=l.source_id AND n.deleted_at IS NULL
     WHERE l.source_id != ? AND (l.target_id = ? OR
       (l.target_id IS NULL AND l.target_title_norm IN (${norms.map(() => '?').join(',')})))
     ORDER BY n.updated_at DESC, l.source_id ASC, l.position ASC`,
    [note.id, note.id, ...norms],
  ).filter((row) => row.target_id === note.id || resolve(row)?.id === note.id);
}

export const noteRepository = {
  getNote(id: string, conn?: SqlExecutor): VfsNote | null {
    const row = connection(conn).get<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE id=?1 AND deleted_at IS NULL`, [id]);
    return row === undefined ? null : rowToNote(row);
  },

  /** `exactProps`: history snapshots keep arbitrary_precision props text (raw atoms; not for IPC). */
  getNoteIncludingDeleted(id: string, conn?: SqlExecutor, exactProps = false): VfsNote | null {
    const row = connection(conn).get<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE id=?1`, [id]);
    return row === undefined ? null : noteFromRow(row, exactProps);
  },

  getNoteContent(id: string, conn?: SqlExecutor): string | null {
    const executor = connection(conn);
    const note = executor.get<{ resource_id: string }>(
      'SELECT resource_id FROM notes WHERE id=?1 AND deleted_at IS NULL',
      [id],
    );
    if (note === undefined) return null;
    // note_repo.rs:1014-1020: a failed resource lookup counts as missing.
    let resource: { hash: string; data: string } | null = null;
    try {
      resource = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataByIdWithConn(executor, note.resource_id),
      );
    } catch (error) {
      notesLog.debugError('[VFS::NoteRepo] resource existence check failed', error);
    }
    if (resource === null) {
      notesLog.warn(`[VFS::NoteRepo] Missing resource for note ${id} (resource_id: ${note.resource_id})`);
      databaseFailure(`Missing resource for note ${id}`);
    }
    return resource.data;
  },

  rewriteTagsWithoutTouchingUpdatedAtWithConn(conn: SqlExecutor, noteId: string, tagsJson: string): void {
    runWithoutChangeLogEcho(conn, 'notes', () => {
      conn.run('UPDATE notes SET tags = ?1 WHERE id = ?2', [tagsJson, noteId]);
    });
  },

  getNoteWithContent(id: string, conn?: SqlExecutor): [VfsNote, string] | null {
    const note = this.getNote(id, conn);
    if (note === null) return null;
    return [note, this.getNoteContent(id, conn) ?? ''];
  },

  createNote(params: { title: string; content: string; tags?: string[]; props?: Record<string, unknown> | null; isFavorite?: boolean }, conn?: SqlExecutor): VfsNote {
    return this.createNoteWithConn(connection(conn), params);
  },

  createNoteWithConn(
    conn: SqlExecutor,
    params: { title: string; content: string; tags?: string[]; props?: Record<string, unknown> | null; isFavorite?: boolean },
    noteId = `note_${nanoid(10)}`,
  ): VfsNote {
    validateTitle(params.title);
    validateContent(params.content);
    const tags = params.tags ?? [];
    validateTags(tags);
    const normalizedProps = params.props !== undefined && params.props !== null
      ? normalizeNoteProps(params.props)
      : { raw: null, value: null };
    const isFavorite = params.isFavorite === true;
    const hash = computeHashWithSalt(params.content, noteId);
    try {
      conn.exec('SAVEPOINT create_note');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notesLog.error(`[VFS::NoteRepo] Failed to create savepoint for create_note: ${message}`);
      databaseFailure(`Failed to create savepoint: ${message}`);
    }
    let note: VfsNote;
    try {
      const resource = createOrReuse(conn, 'note', params.content, hash, noteId, 'notes');
      const now = toRfc3339Opts(nowEpochNanos(), 'Millis', true);
      conn.run('INSERT INTO notes (id, resource_id, title, tags, is_favorite, created_at, updated_at, props) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)',
        [noteId, resource.resourceId, params.title, JSON.stringify(tags), isFavorite ? 1 : 0, now, now, normalizedProps.raw]);
      vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.bindNoteSourceIdWithConn(conn, resource.resourceId, noteId));
      resolveIncomingNoteRefs(conn, noteId);
      const parsed = indexBodyLinks(conn, noteId, params.content, false);
      if (parsed.length > 0) this.replaceNoteLinks(conn, noteId, parsed);
      notesLog.info(`[VFS::NoteRepo] Created note: ${noteId} (resource: ${resource.resourceId})`);
      const format = noteFormatRepository.detect(noteId, params.content);
      noteFormatRepository.insert(conn, format);
      noteRevisionRepository.snapshot(conn, noteId, 'created');
      note = {
        id: noteId, resourceId: resource.resourceId, title: params.title, tags,
        isFavorite, createdAt: now, updatedAt: now, deletedAt: null, props: normalizedProps.value,
      };
    } catch (error) {
      try {
        conn.exec('ROLLBACK TO create_note; RELEASE create_note');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] create_note rollback failed', rollbackError);
      }
      throw error;
    }
    // note_repo.rs:573-589: RELEASE errors are not body errors and do not
    // enter the rollback branch above.
    try {
      conn.exec('RELEASE create_note');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notesLog.error(`[VFS::NoteRepo] Failed to release savepoint create_note: ${message}`);
      databaseFailure(`Failed to release savepoint: ${message}`);
    }
    return note;
  },

  updateNote(id: string, params: UpdateNoteParams, conn?: SqlExecutor, source?: 'mastery'): VfsNote {
    // The caller, never an editable note property or IPC payload, identifies
    // projections written by the internal mastery service.
    return this.updateNoteWithFormat(connection(conn), id, params, null, [], source);
  },

  updateNoteWithCapabilities(conn: SqlExecutor, id: string, params: UpdateNoteParams, capabilities: readonly string[]): VfsNote {
    // Rust: expected_updated_at.is_none_or(str::is_empty) -> invalid.
    if (params.expectedUpdatedAt === undefined || params.expectedUpdatedAt === null
      || params.expectedUpdatedAt === '') {
      invalid('Capability-aware saves require expected_updated_at');
    }
    return this.updateNoteWithFormat(conn, id, params, null, capabilities);
  },

  updateNoteWithFormat(conn: SqlExecutor, id: string, params: UpdateNoteParams, formatUpgrade: import('../api.ts').NoteFormat | null,
    capabilities: readonly string[] = [], source: 'edit' | 'mastery' = 'edit'): VfsNote {
    if (params.title !== undefined && params.title !== null) validateTitle(params.title);
    if (params.content !== undefined && params.content !== null) validateContent(params.content);
    if (params.tags !== undefined && params.tags !== null) validateTags(params.tags);
    try {
      conn.exec('SAVEPOINT update_note');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notesLog.error(`[VFS::NoteRepo] Failed to create savepoint for update_note: ${message}`);
      databaseFailure(`Failed to create savepoint: ${message}`);
    }
    let updated: VfsNote;
    try {
      checkLeaseWrite(conn, id);
      const current = this.getNote(id, conn);
      if (current === null) notFound('Note', id);
      if (params.expectedUpdatedAt !== undefined && params.expectedUpdatedAt !== null && params.expectedUpdatedAt !== '') {
        if (params.expectedUpdatedAt !== current.updatedAt) {
          notesLog.warn(`[VFS::NoteRepo] Optimistic lock conflict for note ${id}: expected updated_at='${params.expectedUpdatedAt}', actual='${current.updatedAt}'`);
          throw new NoteDocumentError('conflict', 'The note has been updated elsewhere, please refresh.', 'notes.conflict');
        }
      }
      if (params.content !== undefined && params.content !== null && formatUpgrade === null) {
        noteFormatRepository.validateWriteCapabilities(conn, id, params.content, capabilities);
      }
      let contentHashChanged = false;
      let contentBodyChanged = false;
      let hadExcerpts = false;
      let newHash = '';
      if (params.content !== undefined && params.content !== null) {
        newHash = computeHashWithSalt(params.content, id);
        const currentResource = vfsRepoCall(
          () => noteResourceRepos().noteOwnerWrites.readResourceDataByIdWithConn(conn, current.resourceId),
        );
        if (currentResource === null) notFound('Resource', current.resourceId);
        hadExcerpts = currentResource.data.includes('ds-anchor://v1/');
        contentHashChanged = newHash !== currentResource.hash && sha256(params.content) !== currentResource.hash;
        contentBodyChanged = contentHashChanged || params.content !== currentResource.data;
      }
      const newTitle = params.title ?? current.title;
      const newTags = params.tags ?? current.tags;
      const tagsJson = JSON.stringify(newTags);
      const titleChanged = newTitle !== current.title;
      const tagsChanged = tagsJson !== JSON.stringify(current.tags);
      if (formatUpgrade === null && !contentBodyChanged && !titleChanged && !tagsChanged) {
        updated = current;
      } else {
        noteRevisionRepository.snapshot(conn, id, 'baseline');
        if (formatUpgrade !== null) noteFormatRepository.insert(conn, formatUpgrade);
        const now = nextUpdatedAt(current.updatedAt);
        let newResourceId: string | null = null;
        if (contentHashChanged && params.content !== undefined && params.content !== null) {
          newResourceId = createOrReuse(conn, 'note', params.content, newHash, id, 'notes').resourceId;
        }
        const finalResourceId = newResourceId ?? current.resourceId;
        const expected = params.expectedUpdatedAt == null ? null : rustTrim(params.expectedUpdatedAt) || null;
        const changed = expected !== null
          ? conn.run('UPDATE notes SET resource_id=?1, title=?2, tags=?3, updated_at=?4 WHERE id=?5 AND deleted_at IS NULL AND updated_at=?6',
            [finalResourceId, newTitle, tagsJson, now, id, expected]).changes
          : conn.run('UPDATE notes SET resource_id=?1, title=?2, tags=?3, updated_at=?4 WHERE id=?5 AND deleted_at IS NULL',
            [finalResourceId, newTitle, tagsJson, now, id]).changes;
        if (changed === 0) {
          if (expected !== null) throw new NoteDocumentError('conflict', 'The note has been updated elsewhere, please refresh.', 'notes.conflict');
          notFound('Note', id);
        }
        if (newResourceId !== null && current.resourceId !== finalResourceId) {
          const refs = conn.get<{ count: number }>('SELECT COUNT(*) AS count FROM notes WHERE resource_id=?1', [current.resourceId]);
          if (Number(refs?.count ?? 0) === 0) {
            conn.run(`UPDATE note_learning_relations SET resource_id=?1, revision=revision+1, updated_at=?2
              WHERE resource_id=?3 AND invalidated_at IS NULL`, [finalResourceId, now, current.resourceId]);
            purgeIndexArtifacts(conn, current.resourceId);
            vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.purgeNoteResourceRowWithConn(conn, current.resourceId));
            notesLog.debug(`[VFS::NoteRepo] Deleted superseded resource ${current.resourceId} for note ${id}`);
          } else {
            // Another note (possibly in Trash) still owns the old resource.
            // Only this page's own source follows the edit, as on download.
            noteRelationRepository.retargetOwnSources(conn, id, current.resourceId, finalResourceId, now);
          }
        }
        if (newResourceId !== null && params.content !== undefined && params.content !== null) {
          this.replaceNoteLinks(conn, id, indexBodyLinks(conn, id, params.content, hadExcerpts));
        }
        noteRevisionRepository.snapshot(conn, id, formatUpgrade !== null ? 'format_migration' : source);
        noteRelationRepository.invalidateMissingBlocks(conn, id);
        updated = {
          id, resourceId: finalResourceId, title: newTitle, tags: newTags,
          isFavorite: current.isFavorite, createdAt: current.createdAt, updatedAt: now,
          deletedAt: null, props: current.props,
        };
      }
    } catch (error) {
      try {
        conn.exec('ROLLBACK TO update_note; RELEASE update_note');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] update_note rollback failed', rollbackError);
      }
      throw error;
    }
    // note_repo.rs:885-901: a failed RELEASE is returned without rollback.
    try {
      conn.exec('RELEASE update_note');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notesLog.error(`[VFS::NoteRepo] Failed to release savepoint update_note: ${message}`);
      databaseFailure(`Failed to release savepoint: ${message}`);
    }
    return updated;
  },

  updateNoteMetadata(id: string, update: NoteMetadataUpdate, conn?: SqlExecutor): VfsNote {
    return this.updateNoteMetadataWithConn(connection(conn), id, update);
  },

  updateNoteMetadataWithConn(conn: SqlExecutor, id: string, update: NoteMetadataUpdate): VfsNote {
    return noteRevisionRepository.transaction(conn, () => {
      if (update.title !== undefined && update.title !== null) validateTitle(update.title);
      if (update.tags !== undefined && update.tags !== null) validateTags(update.tags);
      const normalized = update.props === undefined ? undefined : normalizeNoteProps(update.props);
      const row = conn.get<NoteRow>(
        `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
         FROM notes WHERE id=?1 AND deleted_at IS NULL`,
        [id],
      );
      if (row === undefined) notFound('Note', id);
      const current = rowToNote(row);
      const expected = update.expectedUpdatedAt == null ? null : rustTrim(update.expectedUpdatedAt) || null;
      if (expected !== null && expected !== current.updatedAt) {
        throw new NoteDocumentError('conflict', 'The note has been updated elsewhere, please refresh.', 'notes.conflict');
      }
      const titleChanged = update.title != null && update.title !== current.title;
      const tagsChanged = update.tags != null && JSON.stringify(update.tags) !== JSON.stringify(current.tags);
      const favoriteChanged = update.isFavorite != null && update.isFavorite !== current.isFavorite;
      const propsChanged = normalized !== undefined && !canonicalPropsEqual(row.props, normalized.raw);
      if (!titleChanged && !tagsChanged && !favoriteChanged && !propsChanged) {
        return current;
      }
      const documentUpdate = titleChanged || tagsChanged || propsChanged;
      if (documentUpdate) noteRevisionRepository.snapshot(conn, id, 'baseline');
      const note = this.updateNoteMetadataUncommitted(conn, id, update);
      if (documentUpdate) noteRevisionRepository.snapshot(conn, id, 'metadata');
      return note;
    });
  },

  updateNoteMetadataUncommitted(conn: SqlExecutor, id: string, update: NoteMetadataUpdate): VfsNote {
    if (update.title !== undefined && update.title !== null) validateTitle(update.title);
    if (update.tags !== undefined && update.tags !== null) validateTags(update.tags);
    const normalized = update.props === undefined ? undefined : normalizeNoteProps(update.props);
    const row = conn.get<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE id=?1 AND deleted_at IS NULL`,
      [id],
    );
    if (row === undefined) notFound('Note', id);
    const current = rowToNote(row);
    const expected = update.expectedUpdatedAt == null ? null : rustTrim(update.expectedUpdatedAt) || null;
    if (expected !== null && expected !== current.updatedAt) {
      throw new NoteDocumentError('conflict', 'The note has been updated elsewhere, please refresh.', 'notes.conflict');
    }
    const titleChanged = update.title != null && update.title !== current.title;
    const tagsChanged = update.tags != null && JSON.stringify(update.tags) !== JSON.stringify(current.tags);
    const favoriteChanged = update.isFavorite != null && update.isFavorite !== current.isFavorite;
    const propsChanged = normalized !== undefined && !canonicalPropsEqual(row.props, normalized.raw);
    if (!titleChanged && !tagsChanged && !favoriteChanged && !propsChanged) return current;
    const now = nextUpdatedAt(current.updatedAt);
    const assignments: string[] = [];
    const values: SqlParam[] = [];
    const push = (column: string, value: SqlParam) => {
      values.push(value);
      assignments.push(`${column} = ?${values.length}`);
    };
    if (titleChanged && update.title != null) push('title', update.title);
    if (tagsChanged && update.tags != null) push('tags', JSON.stringify(update.tags));
    if (favoriteChanged && update.isFavorite != null) push('is_favorite', update.isFavorite ? 1 : 0);
    if (propsChanged && normalized !== undefined) push('props', normalized.raw);
    push('updated_at', now);
    values.push(id);
    let sql = `UPDATE notes SET ${assignments.join(', ')} WHERE id = ?${values.length} AND deleted_at IS NULL`;
    if (expected !== null) {
      values.push(expected);
      sql += ` AND updated_at = ?${values.length}`;
    }
    const changed = conn.run(sql, values).changes;
    if (changed === 0) {
      if (expected !== null) throw new NoteDocumentError('conflict', 'The note has been updated elsewhere, please refresh.', 'notes.conflict');
      notFound('Note', id);
    }
    const updated = this.getNote(id, conn);
    if (updated === null) notFound('Note', id);
    return updated;
  },

  setNoteProps(id: string, props: unknown, conn?: SqlExecutor): VfsNote {
    return this.updateNoteMetadataWithConn(connection(conn), id, { props });
  },

  listNotes(search: string | null, limit: number, offset: number, conn?: SqlExecutor): VfsNote[] {
    const executor = connection(conn);
    if (search !== null && rustTrim(search).length > 0) {
      const fts = this.searchNotesFts(executor, search, limit, offset);
      if (fts.length > 0) return fts;
    }
    if (search !== null) {
      const pattern = `%${escapeLikePattern(search)}%`;
      const titleMatchIds = new Set(
        executor.all<{ id: string }>(
          "SELECT id FROM notes WHERE deleted_at IS NULL AND title LIKE ?1 ESCAPE '\\'",
          [pattern],
        ).map((row) => row.id),
      );
      const bodyResourceIds = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.findResourceIdsByDataLikeWithConn(executor, pattern),
      );
      if (titleMatchIds.size === 0 && bodyResourceIds.size === 0) return [];
      const activeRows = executor.all<NoteRow>(
        `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
         FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC`,
      );
      const titleHits: NoteRow[] = [];
      const bodyHits: NoteRow[] = [];
      for (const row of activeRows) {
        if (titleMatchIds.has(row.id)) titleHits.push(row);
        else if (bodyResourceIds.has(row.resource_id)) bodyHits.push(row);
      }
      return sliceLimitOffset([...titleHits, ...bodyHits], limit, offset).map(rowToNote);
    }
    return executor.all<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?1 OFFSET ?2`, [limit, offset]).map(rowToNote);
  },

  searchNotesFts(conn: SqlExecutor, keyword: string, limit: number, offset: number): VfsNote[] {
    const match = buildFtsMatchQuery(keyword);
    if (match === null) return [];
    try {
      return conn.all<NoteRow>(
        `SELECT n.id, n.resource_id, n.title, n.tags, n.is_favorite, n.created_at, n.updated_at, n.deleted_at, n.props
         FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ?1 AND n.deleted_at IS NULL
         ORDER BY bm25(notes_fts, 5.0, 1.0), n.updated_at DESC, n.id ASC LIMIT ?2 OFFSET ?3`,
        [match, limit, offset]).map(rowToNote);
    } catch (error) {
      notesLog.warn(`[VFS::NoteRepo] FTS list search failed (${String(error)}), falling back to LIKE`);
      return [];
    }
  },

  searchNotesWithSnippets(keyword: string, limit: number, conn?: SqlExecutor): Array<[VfsNote, string | null]> {
    const executor = connection(conn);
    const trimmed = rustTrim(keyword);
    if (trimmed.length === 0) return [];
    const match = buildFtsMatchQuery(trimmed);
    if (match !== null) {
      try {
        const rows = executor.all<NoteRow>(
          `SELECT n.id, n.resource_id, n.title, n.tags, n.is_favorite, n.created_at, n.updated_at, n.deleted_at, n.props
           FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
           WHERE notes_fts MATCH ?1 AND n.deleted_at IS NULL
           ORDER BY bm25(notes_fts, 5.0, 1.0), n.updated_at DESC, n.id ASC LIMIT ?2`, [match, limit]);
        if (rows.length > 0) {
          const dataMap = vfsRepoCall(
            () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
              executor,
              rows.map((row) => row.resource_id),
            ),
          );
          return rows.map((row) => hit({ ...row, body: dataMap.get(row.resource_id) ?? '' }, trimmed));
        }
      } catch (error) {
        notesLog.warn(`[VFS::NoteRepo] FTS search failed (${String(error)}), falling back to LIKE`);
      }
    }
    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const titleMatchIds = new Set(
      executor.all<{ id: string }>(
        "SELECT id FROM notes WHERE deleted_at IS NULL AND title LIKE ?1 ESCAPE '\\'",
        [pattern],
      ).map((row) => row.id),
    );
    const bodyResourceIds = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.findResourceIdsByDataLikeWithConn(executor, pattern),
    );
    if (titleMatchIds.size === 0 && bodyResourceIds.size === 0) return [];
    const activeRows = executor.all<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC`,
    );
    const titleHits: NoteRow[] = [];
    const bodyHits: NoteRow[] = [];
    for (const row of activeRows) {
      if (titleMatchIds.has(row.id)) titleHits.push(row);
      else if (bodyResourceIds.has(row.resource_id)) bodyHits.push(row);
    }
    const limited = sliceLimitOffset([...titleHits, ...bodyHits], limit);
    const dataMap = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
        executor,
        limited.map((row) => row.resource_id),
      ),
    );
    return limited.map((row) => hit({ ...row, body: dataMap.get(row.resource_id) ?? '' }, trimmed));
  },

  searchNotesByTags(keyword: string | null, tags: readonly string[], limit: number, conn?: SqlExecutor): Array<[VfsNote, string | null]> {
    const executor = connection(conn);
    const lowered = [...new Set(tags.map((tag) => rustTrim(tag).toLowerCase()).filter((tag) => tag.length > 0))].sort();
    if (lowered.length === 0) {
      return keyword !== null && rustTrim(keyword).length > 0 ? this.searchNotesWithSnippets(keyword, limit, executor) : [];
    }
    const trimmedKeyword = keyword === null ? null : rustTrim(keyword) || null;
    const placeholders = lowered.map(() => '?').join(',');
    const snippetKeyword = trimmedKeyword ?? '';
    const match = trimmedKeyword === null ? null : buildFtsMatchQuery(trimmedKeyword);
    if (trimmedKeyword === null || match !== null) {
      let sql = `SELECT n.id, n.resource_id, n.title, n.tags, n.is_favorite, n.created_at, n.updated_at, n.deleted_at, n.props
        FROM notes n JOIN note_tags nt ON nt.note_id=n.id
        WHERE n.deleted_at IS NULL AND LOWER(nt.tag) IN (${placeholders})`;
      const values: SqlParam[] = [...lowered];
      if (match !== null) {
        sql += ' AND n.rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?)';
        values.push(match);
      }
      sql += ' GROUP BY n.id HAVING COUNT(DISTINCT LOWER(nt.tag)) = ? ORDER BY n.updated_at DESC, n.id ASC LIMIT ?';
      values.push(lowered.length, limit);
      const rows = executor.all<NoteRow>(sql, values);
      if (rows.length === 0) return [];
      const dataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
          executor,
          rows.map((row) => row.resource_id),
        ),
      );
      return rows.map((row) => hit({ ...row, body: dataMap.get(row.resource_id) ?? '' }, snippetKeyword));
    }

    const pattern = `%${escapeLikePattern(trimmedKeyword)}%`;
    const titleMatchIds = new Set(
      executor.all<{ id: string }>(
        "SELECT id FROM notes WHERE deleted_at IS NULL AND title LIKE ?1 ESCAPE '\\'",
        [pattern],
      ).map((row) => row.id),
    );
    const bodyResourceIds = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.findResourceIdsByDataLikeWithConn(executor, pattern),
    );
    if (titleMatchIds.size === 0 && bodyResourceIds.size === 0) return [];
    const candidateRows = executor.all<NoteRow>(
      `SELECT n.id, n.resource_id, n.title, n.tags, n.is_favorite, n.created_at, n.updated_at, n.deleted_at, n.props
         FROM notes n JOIN note_tags nt ON nt.note_id=n.id
        WHERE n.deleted_at IS NULL AND LOWER(nt.tag) IN (${placeholders})
        GROUP BY n.id HAVING COUNT(DISTINCT LOWER(nt.tag)) = ?
        ORDER BY n.updated_at DESC, n.id ASC`,
      [...lowered, lowered.length],
    );
    const titleHits: NoteRow[] = [];
    const bodyHits: NoteRow[] = [];
    for (const row of candidateRows) {
      if (titleMatchIds.has(row.id)) titleHits.push(row);
      else if (bodyResourceIds.has(row.resource_id)) bodyHits.push(row);
    }
    const limited = sliceLimitOffset([...titleHits, ...bodyHits], limit);
    const dataMap = vfsRepoCall(
      () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
        executor,
        limited.map((row) => row.resource_id),
      ),
    );
    return limited.map((row) => hit({ ...row, body: dataMap.get(row.resource_id) ?? '' }, snippetKeyword));
  },

  noteIdsWithAllTags(tags: readonly string[], conn?: SqlExecutor): string[] {
    const lowered = [...new Set(tags.map((tag) => rustTrim(tag).toLowerCase()).filter((tag) => tag.length > 0))].sort();
    if (lowered.length === 0) return [];
    const placeholders = lowered.map(() => '?').join(',');
    return connection(conn).all<{ note_id: string }>(
      `SELECT nt.note_id FROM note_tags nt JOIN notes n ON n.id=nt.note_id AND n.deleted_at IS NULL
       WHERE LOWER(nt.tag) IN (${placeholders})
       GROUP BY nt.note_id HAVING COUNT(DISTINCT LOWER(nt.tag)) = ?`,
      [...lowered, lowered.length]).map((row) => row.note_id);
  },

  searchNoteTitles(keyword: string, limit: number, conn?: SqlExecutor): VfsNote[] {
    const trimmed = rustTrim(keyword);
    if (trimmed.length === 0) return [];
    const escaped = escapeLikePattern(trimmed);
    return connection(conn).all<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE deleted_at IS NULL AND title LIKE ?1 ESCAPE '\\'
       ORDER BY CASE WHEN title LIKE ?2 ESCAPE '\\' THEN 0 ELSE 1 END, LENGTH(title) ASC, updated_at DESC LIMIT ?3`,
      [`%${escaped}%`, `${escaped}%`, limit]).map(rowToNote);
  },

  listTags(limit: number, conn?: SqlExecutor): string[] {
    const executor = connection(conn);
    try {
      const tags = executor.all<{ tag: string }>(
        `SELECT nt.tag FROM note_tags nt JOIN notes n ON n.id=nt.note_id AND n.deleted_at IS NULL
         GROUP BY nt.tag ORDER BY COUNT(*) DESC, nt.tag ASC LIMIT ?1`, [limit]).map((row) => row.tag);
      if (tags.length > 0) return tags;
    } catch (error) {
      notesLog.warn(`[VFS::NoteRepo] note_tags query failed (${String(error)}), falling back to JSON scan`);
    }
    const counts = new Map<string, number>();
    for (const row of executor.all<{ tags: string }>('SELECT tags FROM notes WHERE deleted_at IS NULL')) {
      let tags: string[] = [];
      try {
        const parsed = decodeJson(row.tags);
        if (Array.isArray(parsed) && parsed.every((tag) => typeof tag === 'string')) tags = parsed;
      } catch {
        tags = [];
      }
      for (const tag of tags) {
        const trimmed = rustTrim(tag);
        if (trimmed.length === 0) continue;
        counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, limit)
      .map(([tag]) => tag);
  },

  deleteNote(id: string, conn?: SqlExecutor): void {
    const executor = connection(conn);
    // 与保存路径共用同一写屏障：活动编辑租约（或冻结中的写屏障）下拒绝软删除，
    // 否则正在编辑的草稿会被静默删除。
    checkLeaseWrite(executor, id);
    let foundOrDeleted = false;
    executor.exec('SAVEPOINT delete_note');
    try {
      const current = executor.get<{ updated_at: string; deleted_at: string | null }>(
        'SELECT updated_at, deleted_at FROM notes WHERE id=?1', [id]);
      if (current !== undefined) {
        foundOrDeleted = true;
        if (current.deleted_at === null) {
          const nextTs = nextUpdatedAt(current.updated_at);
          const changed = executor.run(
            'UPDATE notes SET deleted_at=?1, updated_at=?1 WHERE id=?2 AND deleted_at IS NULL',
            [nextTs, id],
          ).changes;
          if (changed > 0) disableNoteUnits(executor, id);
        }
      }
      executor.exec('RELEASE delete_note');
    } catch (error) {
      try {
        executor.exec('ROLLBACK TO delete_note; RELEASE delete_note');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] delete_note rollback failed', rollbackError);
      }
      throw error;
    }
    if (!foundOrDeleted) notFound('Note', id);
  },

  /**
   * note_repo.rs::delete_note_if_version: OCC soft delete. Already-deleted rows
   * are idempotent; a live row with a different revision is a conflict.
   */
  deleteNoteIfVersion(id: string, expectedUpdatedAt: string, conn?: SqlExecutor): void {
    const executor = connection(conn);
    const now = nextUpdatedAt(expectedUpdatedAt);
    let outcome: 'deleted' | { updated_at: string; deleted_at: string | null } | undefined;
    executor.exec('SAVEPOINT delete_note_if_version');
    try {
      const changed = executor.run(
        'UPDATE notes SET deleted_at=?1, updated_at=?1 WHERE id=?2 AND deleted_at IS NULL AND updated_at=?3',
        [now, id, expectedUpdatedAt],
      ).changes;
      if (changed === 1) {
        disableNoteUnits(executor, id);
        outcome = 'deleted';
      } else {
        outcome = executor.get<{ updated_at: string; deleted_at: string | null }>(
          'SELECT updated_at, deleted_at FROM notes WHERE id=?1', [id]);
      }
      executor.exec('RELEASE delete_note_if_version');
    } catch (error) {
      try {
        executor.exec('ROLLBACK TO delete_note_if_version; RELEASE delete_note_if_version');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] delete_note_if_version rollback failed', rollbackError);
      }
      throw error;
    }
    if (outcome === 'deleted') return;
    if (outcome === undefined) notFound('Note', id);
    if (outcome.deleted_at !== null) return;
    throw new NoteDocumentError(
      'conflict',
      `The note changed before deletion (expected ${expectedUpdatedAt}, actual ${outcome.updated_at}).`,
      'notes.conflict',
    );
  },

  /** Repeated deletes still clean up memberships but do not change the note again. */
  deleteNoteWithFolderItem(id: string, conn?: SqlExecutor): boolean {
    const executor = connection(conn);
    executor.exec('SAVEPOINT delete_note_with_folder_item');
    try {
      checkLeaseWrite(executor, id);
      const current = executor.get<{ updated_at: string; deleted_at: string | null }>(
        'SELECT updated_at, deleted_at FROM notes WHERE id=?1', [id]);
      if (current === undefined) {
        notFound('Note', id);
      }
      const nextTs = nextUpdatedAt(current.updated_at);
      const deleted = current.deleted_at === null && executor.run(
        'UPDATE notes SET deleted_at=?1, updated_at=?1 WHERE id=?2 AND deleted_at IS NULL', [nextTs, id],
      ).changes > 0;
      vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.softDeleteNoteMembershipsWithConn(executor, id, nextTs, Date.now()));
      disableNoteUnits(executor, id);
      notesLog.debug(`[VFS::NoteRepo] Soft deleted note ${id} and its folder_items`);
      executor.exec('RELEASE delete_note_with_folder_item');
      return deleted;
    } catch (error) {
      try {
        executor.exec('ROLLBACK TO delete_note_with_folder_item; RELEASE delete_note_with_folder_item');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] delete_note_with_folder_item rollback failed', rollbackError);
      }
      throw error;
    }
  },

  restoreNote(id: string, conn?: SqlExecutor): void {
    const executor = connection(conn);
    const note = this.getNoteIncludingDeleted(id, executor);
    if (note === null) notFound('Note', id);
    noteTransaction(executor, () => this.restoreNoteWithConn(executor, id));
    try {
      vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.reenableNoteUnitsWithConn?.(executor, note.resourceId));
      markIndexPending(executor, note.resourceId);
    } catch (error) {
      notesLog.warn(`[VfsNoteRepo] Failed to mark note for re-indexing after restore: ${String(error)}`);
    }
  },

  restoreNoteWithConn(conn: SqlExecutor, id: string): void {
    const nowMs = Date.now();
    const note = this.getNoteIncludingDeleted(id, conn);
    if (note === null) notFound('Note', id);
    const now = nextUpdatedAt(note.updatedAt);
    noteRevisionRepository.snapshot(conn, id, 'baseline');
    let restoredTitle: string | null = null;
    for (let index = 0; index < 1000; index += 1) {
      const candidate = index === 0 ? note.title : numberedTitle(note.title, index);
      const changed = conn.run(`UPDATE notes SET deleted_at=NULL, title=?1, updated_at=?2
        WHERE id=?3 AND deleted_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM notes WHERE title=?1 AND deleted_at IS NULL AND id != ?3)`,
      [candidate, now, id]).changes;
      if (changed === 1) { restoredTitle = candidate; break; }
      const stillDeleted = conn.get<{ present: number }>('SELECT 1 AS present FROM notes WHERE id=?1 AND deleted_at IS NOT NULL', [id]);
      if (stillDeleted === undefined) notFound('Note', id);
    }
    if (restoredTitle === null) throw new NoteDocumentError('conflict', `恢复笔记失败：标题冲突重试次数过多 (${id})`, 'note.restore.title_conflict');
    vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.restoreLatestDeletedNoteMembershipWithConn(conn, id, nowMs));
    noteRelationRepository.restoreNoteReferences(conn, note.resourceId, note.deletedAt ?? null, now);
    resolveIncomingNoteRefs(conn, id);
    noteRevisionRepository.snapshot(conn, id, 'trash_restore');
  },

  generateUniqueNoteTitle(conn: SqlExecutor, baseTitle: string, excludeId: string | null): string {
    if (!this.noteTitleExists(conn, baseTitle, excludeId)) return baseTitle;
    for (let index = 1; index < 100; index += 1) {
      const candidate = numberedTitle(baseTitle, index);
      if (!this.noteTitleExists(conn, candidate, excludeId)) return candidate;
    }
    return numberedTitle(baseTitle, Date.now());
  },

  noteTitleExists(conn: SqlExecutor, title: string, excludeId: string | null): boolean {
    const row = excludeId === null
      ? conn.get<{ count: number }>('SELECT COUNT(*) AS count FROM notes WHERE title=?1 AND deleted_at IS NULL', [title])
      : conn.get<{ count: number }>('SELECT COUNT(*) AS count FROM notes WHERE title=?1 AND deleted_at IS NULL AND id != ?2', [title, excludeId]);
    return Number(row?.count ?? 0) > 0;
  },

  purgeNote(id: string, conn?: SqlExecutor): void {
    this.purgeNoteWithConn(connection(conn), id);
  },

  purgeNoteWithConn(conn: SqlExecutor, id: string): void {
    const note = this.getNoteIncludingDeleted(id, conn);
    if (note === null) {
      const removed = vfsRepoCall(() => noteResourceRepos().folders.removeItemByItemId(conn, 'note', id));
      if (removed) return;
      notFound('Note', id);
    }
    conn.exec('SAVEPOINT vfs_note_purge_tx');
    try {
      vfsRepoCall(() => noteResourceRepos().folders.removeItemByItemId(conn, 'note', id));
      // Only notes already placed in the soft-deleted trash may release auto-pinned revisions
      // (`before_sync`, `before_restore`, `transfer`) on permanent purge; live notes keep
      // `trg_note_revisions_protect_purge` enforcement intact.
      if (note.deletedAt !== null) {
        conn.run('UPDATE note_document_revisions SET pinned=0 WHERE note_id=?1 AND pinned!=0', [id]);
        conn.run('DELETE FROM note_document_revisions WHERE note_id=?1', [id]);
      }
      const deleted = conn.run('DELETE FROM notes WHERE id=?1', [id]).changes;
      if (deleted === 0) databaseFailure(`Note record disappeared during deletion: ${id}. This may indicate a race condition.`);
      vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.syncNoteExcerptsWithConn(conn, id, []));
      noteRevisionRepository.discardUnpublishedHistoryLogs(conn);
      const resourceIds = new Set<string>([note.resourceId]);
      for (const resId of vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.listNoteResourceIdsByNoteIdWithConn(conn, id))) {
        resourceIds.add(resId);
      }
      for (const resourceId of resourceIds) {
        const refs = conn.get<{ count: number }>('SELECT COUNT(*) AS count FROM notes WHERE resource_id=?1', [resourceId]);
        if (Number(refs?.count ?? 0) > 0) continue;
        purgeIndexArtifacts(conn, resourceId);
        vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.purgeNoteResourceRowWithConn(conn, resourceId));
      }
      conn.exec('RELEASE vfs_note_purge_tx');
    } catch (error) {
      try {
        conn.exec('ROLLBACK TO vfs_note_purge_tx; RELEASE vfs_note_purge_tx');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] purge rollback failed', rollbackError);
      }
      if (error instanceof NoteDocumentError || error instanceof Error) throw error;
      databaseFailure(String(error));
    }
  },

  purgeNoteWithFolderItem(id: string, conn?: SqlExecutor): void {
    const executor = connection(conn);
    this.purgeNoteWithConn(executor, id);
    vfsRepoCall(() => noteResourceRepos().folders.removeItemByItemId(executor, 'note', id));
  },

  deletedNoteIds(conn?: SqlExecutor): string[] {
    return connection(conn)
      .all<{ id: string }>('SELECT id FROM notes WHERE deleted_at IS NOT NULL')
      .map((row) => row.id);
  },

  /** D1 seam: caller supplies the transaction/executor; SQL stays in this owner. */
  purgeDeletedNotesWithConn(conn: SqlExecutor): number {
    return this.purgeDeletedNotes(conn);
  },

  purgeDeletedNotes(conn?: SqlExecutor): number {
    const executor = connection(conn);
    const ids = executor.all<{ id: string }>('SELECT id FROM notes WHERE deleted_at IS NOT NULL').map((row) => row.id);
    if (ids.length === 0) return 0;
    return noteTransaction(executor, () => {
      let deleted = 0;
      for (const id of ids) {
        this.purgeNoteWithConn(executor, id);
        deleted += 1;
      }
      return deleted;
    });
  },

  setFavorite(id: string, favorite: boolean, conn?: SqlExecutor): void {
    const executor = connection(conn);
    const current = executor.get<{ is_favorite: number; updated_at: string }>(
      'SELECT is_favorite, updated_at FROM notes WHERE id=?1',
      [id],
    );
    if (current === undefined) return;
    const nextFavorite = favorite ? 1 : 0;
    if (Number(current.is_favorite) === nextFavorite) return;
    const nextTs = nextUpdatedAt(current.updated_at);
    executor.run('UPDATE notes SET is_favorite=?1, updated_at=?2 WHERE id=?3',
      [nextFavorite, nextTs, id]);
  },

  listDeletedNotes(limit: number, offset: number, conn?: SqlExecutor): VfsNote[] {
    return connection(conn).all<NoteRow>(
      `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
       FROM notes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT ?1 OFFSET ?2`, [limit, offset]).map(rowToNote);
  },

  countDeletedNotes(conn?: SqlExecutor): number {
    return Number(connection(conn).get<{ count: number }>('SELECT COUNT(*) AS count FROM notes WHERE deleted_at IS NOT NULL')?.count ?? 0);
  },

  createNoteInFolder(
    params: { title: string; content: string; tags?: string[]; props?: Record<string, unknown> | null; isFavorite?: boolean },
    folderId: string | null,
    conn?: SqlExecutor,
    noteId?: string,
  ): VfsNote {
    const executor = connection(conn);
    return noteTransaction(executor, () => {
      if (noteId) {
        const existing = this.getNoteIncludingDeleted(noteId, executor);
        if (existing?.deletedAt) notFound('Note', noteId);
        if (existing) return existing;
      }
      return this.createNoteInFolderUncommitted(executor, params, folderId, noteId);
    });
  },

  createNoteInFolderUncommitted(
    conn: SqlExecutor,
    params: { title: string; content: string; tags?: string[]; props?: Record<string, unknown> | null; isFavorite?: boolean },
    folderId: string | null,
    noteId?: string,
  ): VfsNote {
    // note_repo.rs delegates folder validation and membership to VfsFolderRepo.
    if (folderId !== null && !vfsRepoCall(() => noteResourceRepos().folders.folderExists(conn, folderId))) {
      notFound('Folder', folderId);
    }
    const note = this.createNoteWithConn(conn, params, noteId);
    vfsRepoCall(() => noteResourceRepos().folders.addItemToFolder(conn, {
      id: `fi_${nanoid(10)}`,
      ...(folderId === null ? {} : { folderId }),
      itemType: 'note',
      itemId: note.id,
      sortOrder: 0,
      createdAt: Date.now(),
    }));
    return note;
  },

  listNotesByFolder(folderId: string | null, limit: number, offset: number, conn?: SqlExecutor): VfsNote[] {
    const executor = connection(conn);
    const placements = vfsRepoCall(
      () => noteResourceRepos().folders.listActiveItemOrderByFolder?.(executor, 'note', folderId),
    ) ?? [];
    if (placements.length === 0) return [];
    const orderById = new Map<string, number>();
    for (const item of placements) orderById.set(item.itemId, item.minSortOrder);
    const rowsById = new Map<string, NoteRow>();
    const ids = placements.map((item) => item.itemId);
    const CHUNK = 200;
    for (let start = 0; start < ids.length; start += CHUNK) {
      const chunk = ids.slice(start, start + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const row of executor.all<NoteRow>(
        `SELECT id, resource_id, title, tags, is_favorite, created_at, updated_at, deleted_at, props
           FROM notes
          WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
        chunk,
      )) {
        rowsById.set(row.id, row);
      }
    }
    const orderedRows = placements
      .flatMap((item) => {
        const row = rowsById.get(item.itemId);
        return row === undefined ? [] : [row];
      })
      .sort((a, b) => {
        const orderDiff = (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0);
        if (orderDiff !== 0) return orderDiff;
        return a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0;
      });
    return sliceLimitOffset(orderedRows, limit, offset).map(rowToNote);
  },

  getNoteLocation(id: string, conn?: SqlExecutor): ResourceLocation | null {
    const executor = connection(conn);
    const location = vfsRepoCall(
      () => noteResourceRepos().folders.getResourceLocation(executor, 'note', id));
    if (location === null) return null;
    // The published L11 shape omits optional fields; the IPC contract requires
    // explicit nulls (serde \`Option\` serializes to null).
    return {
      id: location.id,
      resourceType: location.resourceType,
      folderId: location.folderId ?? null,
      folderPath: location.folderPath,
      fullPath: location.fullPath,
      hash: location.hash ?? null,
    };
  },

  replaceNoteLinks(conn: SqlExecutor, sourceId: string, parsed: readonly ParsedNoteLink[]): number {
    conn.exec('SAVEPOINT replace_note_links');
    try {
      conn.run('DELETE FROM note_links WHERE source_id=?1', [sourceId]);
      let catalog: ReturnType<typeof createNoteLinkResolutionCatalog> | null = null;
      const getCatalog = () => (catalog ??= createNoteLinkResolutionCatalog(conn));
      let written = 0;
      for (const link of parsed) {
        const target = rustTrim(link.raw_target);
        if (target.length === 0) continue;
        let resolved = conn.get<{ id: string; title: string }>(
          'SELECT id, title FROM notes WHERE id=?1 AND deleted_at IS NULL', [target]);
        // Autocomplete writes [[note_<nanoid>|label]] for duplicate titles.
        // A deleted ID must never enter the title resolver on a rebuild.
        const byId = link.kind === 'noteref' || resolved !== undefined || AUTOCOMPLETE_NOTE_ID.test(target);
        if (!byId && !/[\\/]/.test(target)) {
          const asciiOrCaseless = !/\P{ASCII}/u.test(target) || target.toLowerCase() === target.toUpperCase();
          if (asciiOrCaseless) {
            resolved = conn.get<{ id: string; title: string }>(
              'SELECT id, title FROM notes WHERE deleted_at IS NULL AND title=?1 COLLATE NOCASE ORDER BY id ASC LIMIT 1', [target]);
          } else {
            const match = getCatalog().resolveByTitle(target);
            if (match && rustTrim(match.title).toLowerCase() === target.toLowerCase()) resolved = match;
          }
        }
        const targetId = resolved?.id ?? null;
        const normTitle = byId ? NOTE_ID_PREFIX + target : normalizeUnresolvedLinkNorm(target);
        conn.run(`INSERT OR REPLACE INTO note_links
          (source_id, position, target_id, target_title, target_title_norm, heading, alias, link_type)
          VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`,
        [sourceId, link.position, targetId, target, normTitle, link.heading, link.alias, link.kind]);
        written += 1;
      }
      conn.exec('RELEASE replace_note_links');
      return written;
    } catch (error) {
      try {
        conn.exec('ROLLBACK TO replace_note_links; RELEASE replace_note_links');
      } catch (rollbackError) {
        notesLog.warnError('[VFS::NoteRepo] replace_note_links rollback failed', rollbackError);
      }
      throw error;
    }
  },

  replaceNoteLinksFromContent(sourceId: string, content: string, conn?: SqlExecutor): number {
    const executor = connection(conn);
    resolveIncomingNoteRefs(executor, sourceId);
    return this.replaceNoteLinks(executor, sourceId, indexBodyLinks(executor, sourceId, content));
  },

  backlinksFor(id: string, conn?: SqlExecutor): NoteBacklink[] {
    const executor = connection(conn);
    const note = this.getNote(id, executor);
    if (note === null) notFound('Note', id);
    return incomingLinks(executor, note).map((row) => ({
      sourceId: row.source_id, sourceTitle: row.title, heading: row.heading, alias: row.alias,
      position: Number(row.position), sourceUpdatedAt: row.updated_at,
    }));
  },

  outgoingLinksFor(id: string, conn?: SqlExecutor): NoteOutgoingLink[] {
    const executor = connection(conn);
    const resolve = createPendingLinkResolver(executor);
    return executor.all<StoredLink & { live_title: string | null }>(
      `SELECT l.*, t.title AS live_title
       FROM note_links l JOIN notes n ON n.id=l.source_id AND n.deleted_at IS NULL
       LEFT JOIN notes t ON t.id=l.target_id AND t.deleted_at IS NULL
       WHERE l.source_id=?1 ORDER BY l.position ASC`, [id])
      .map((row) => {
        const target = row.target_id === null ? resolve(row)
          : row.live_title === null ? undefined : { id: row.target_id, title: row.live_title };
        return {
          targetId: target?.id ?? null, targetTitle: target?.title ?? row.target_title, heading: row.heading,
          alias: row.alias, position: Number(row.position), linkType: row.link_type,
          resolved: target !== undefined,
        };
      });
  },

  unresolvedLinks(limit: number, conn?: SqlExecutor): NoteUnresolvedLink[] {
    const executor = connection(conn);
    const resolve = createPendingLinkResolver(executor);
    const results: NoteUnresolvedLink[] = [];
    // Apply the result limit after excluding aliases and paths that now resolve.
    const pageSize = 256;
    for (let offset = 0; results.length < limit; offset += pageSize) {
      const rows = executor.all<SourceLink>(
        `SELECT l.*, n.title, n.updated_at FROM note_links l
         JOIN notes n ON n.id=l.source_id AND n.deleted_at IS NULL
         LEFT JOIN notes t ON t.id=l.target_id AND t.deleted_at IS NULL
         WHERE t.id IS NULL
         ORDER BY l.target_title_norm, n.updated_at DESC, l.position, l.source_id LIMIT ?1 OFFSET ?2`,
        [pageSize, offset]);
      for (const row of rows) {
        if (row.target_id === null && resolve(row)) continue;
        results.push({
          sourceId: row.source_id, sourceTitle: row.title, targetTitle: row.target_title,
          heading: row.heading, alias: row.alias, position: Number(row.position), linkType: row.link_type,
        });
        if (results.length === limit) break;
      }
      if (rows.length < pageSize) break;
    }
    return results;
  },

  unlinkedMentionCandidates(id: string, limit: number, conn?: SqlExecutor): Array<[VfsNote, string | null]> {
    const executor = connection(conn);
    const note = this.getNote(id, executor);
    if (note === null) notFound('Note', id);
    const title = rustTrim(note.title);
    const aliases = extractNoteAliasesFromPropsObject(note.props);
    const searchTerms: string[] = [];
    const seenSearchLower = new Set<string>();
    for (const candidateTerm of [title, ...aliases]) {
      const trimmed = rustTrim(candidateTerm);
      const lower = trimmed.toLowerCase();
      if (trimmed.length === 0 || charCount(trimmed) < 2 || seenSearchLower.has(lower)) continue;
      seenSearchLower.add(lower);
      searchTerms.push(trimmed);
    }
    if (searchTerms.length === 0) return [];

    const linked = new Set(incomingLinks(executor, note).map((row) => row.source_id));

    const fetch = Math.min(200, Math.max(limit, limit * 3));
    const merged: Array<[VfsNote, string | null]> = [];
    const seenNoteIds = new Set<string>([id]);
    for (const term of searchTerms) {
      for (const [candidate, snippet] of this.searchNotesWithSnippets(term, fetch, executor)) {
        if (seenNoteIds.has(candidate.id) || linked.has(candidate.id)) continue;
        seenNoteIds.add(candidate.id);
        merged.push([candidate, snippet]);
        if (merged.length >= limit && searchTerms.length === 1) break;
      }
      if (merged.length >= limit) break;
    }
    return merged.slice(0, limit);
  },

  rebuildNoteLinks(batchSize: number): { noteCount: number; linkCount: number } {
    const executor = connection();
    const size = Math.min(2000, Math.max(1, batchSize));
    let lastId = '';
    let noteCount = 0;
    let linkCount = 0;
    for (;;) {
      const noteRows = executor.all<{ id: string; resource_id: string }>(
        'SELECT id, resource_id FROM notes WHERE deleted_at IS NULL AND id > ?1 ORDER BY id ASC LIMIT ?2',
        [lastId, size],
      );
      if (noteRows.length === 0) break;
      const dataMap = vfsRepoCall(
        () => noteResourceRepos().noteOwnerWrites.readResourceDataMapWithConn(
          executor,
          noteRows.map((row) => row.resource_id),
        ),
      );
      // Rust uses BEGIN IMMEDIATE per batch (not a savepoint): the rebuild owns
      // its connection and must take the write lock before parsing the batch.
      executor.exec('BEGIN IMMEDIATE');
      try {
        let written = 0;
        for (const item of noteRows) {
          written += this.replaceNoteLinks(executor, item.id, extractNoteLinks(dataMap.get(item.resource_id) ?? ''));
        }
        executor.exec('COMMIT');
        linkCount += written;
      } catch (error) {
        try {
          executor.exec('ROLLBACK');
        } catch (rollbackError) {
          notesLog.warnError('[VFS::NoteRepo] rebuild_note_links rollback failed', rollbackError);
        }
        throw error;
      }
      noteCount += noteRows.length;
      lastId = noteRows[noteRows.length - 1]!.id;
    }
    return { noteCount, linkCount };
  },

  backfillNoteLinksOnce(batchSize: number): boolean {
    const executor = connection();
    if (vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.isNoteLinksBackfillDoneWithConn(executor))) {
      repairLegacyNoteRefs(executor, batchSize, false);
      return false;
    }
    const { noteCount, linkCount } = this.rebuildNoteLinks(batchSize);
    // The full rebuild visits only live sources. A restored trash item can
    // carry a pre-upgrade direct reference too.
    repairLegacyNoteRefs(executor, batchSize, true);
    vfsRepoCall(() => noteResourceRepos().noteOwnerWrites.markNoteLinksBackfillDoneWithConn(executor, Date.now()));
    notesLog.info(`[VFS::NoteRepo] One-time note links backfill done: ${noteCount} notes, ${linkCount} links`);
    return true;
  },
};

export { makeSearchSnippet, buildFtsMatchQuery, rowToNote };

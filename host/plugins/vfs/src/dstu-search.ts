/** dstu/handler_utils/search_helpers.rs and `dstu_search` / `dstu_search_in_folder`. */
import { isFavoriteMetadata } from './dstu-list.ts';
import { noteQueryForText, noteSearchSource } from '../../../../contracts/markdown-code.ts';
import { CommandError } from '../../../kernel/api.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';
import type { VfsDatabase } from '../api.ts';
import type { DstuListOptions, DstuNode, DstuNodeType } from './dstu-types.ts';
import {
  DstuListOptions as ListOptions,
  dstuNodeTypeFromString,
} from './dstu-types.ts';
import {
  essayToDstuNode,
  examToDstuNode,
  fileToDstuNode,
  mindmapToDstuNode,
  noteToDstuNode,
  sessionToDstuNode,
  textbookToDstuNode,
  translationToDstuNode,
} from './node-converters.ts';
import { getFolderWithConn, listItemsByFolderWithConn } from '../repository/folders.ts';
import { folderIndexHits, folderNoteBodyHits, memorySearchNoteIds } from '../repository/dstu-search.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  getEssaySessionWithConn,
  getExamWithConn,
  getFileWithConn,
  getMindmapWithConn,
  getNoteContentWithConn,
  getNoteWithConn,
  getResourceSourceWithConn,
  getTextbookWithConn,
  getTranslationWithConn,
  listExamsWithConn,
  listNotesWithConn,
  listTranslationsWithConn,
  searchEssaySessionsWithConn,
  searchFilesWithConn,
  searchImagesWithConn,
  searchIndexSegmentsWithConn,
  searchPdfIndexPages,
  searchMindmapsWithConn,
  searchTextbooksWithConn,
  type NoteListLog,
} from '../repository/resources.ts';

export interface DstuSearchDeps {
  readonly database: VfsDatabase;
  readonly log?: NoteListLog;
}

function command<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError(error instanceof Error ? error.message : String(error));
  }
}

/** `build_snippet` (search_helpers.rs:55-80). */
export function buildSnippet(text: string, query: string, maxLength: number): string | undefined {
  const trimmed = rustTrim(query);
  if (trimmed === '') return undefined;
  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  if (!lowerText.includes(lowerQuery)) return undefined;
  // Map the lowercase byte offset back to a character index in the original text;
  // lowercasing rarely changes length, mirroring the Rust implementation.
  const charIndex = Array.from(lowerText.slice(0, lowerText.indexOf(lowerQuery))).length;
  const chars = Array.from(text);
  if (chars.length === 0) return undefined;
  // A long pasted phrase must still fit in the preview for Finder to bind the
  // in-note search. Give up preceding context before clipping the match.
  const before = Math.max(0, Math.min(Math.floor(maxLength / 2), maxLength - Array.from(trimmed).length));
  const start = Math.max(0, charIndex - before);
  const end = Math.min(start + maxLength, chars.length);
  let snippet = chars.slice(start, end).join('');
  if (start > 0) snippet = `…${snippet}`;
  if (end < chars.length) snippet = `${snippet}…`;
  return snippet;
}

export function normalizePropFilters(options: DstuListOptions): Array<[string, string]> {
  const filters = options.propFilters;
  if (filters === null || filters === undefined) return [];
  return filters
    .map(filter => {
      const key = typeof filter?.key === 'string' ? rustTrim(filter.key).toLowerCase() : '';
      const value = typeof filter?.value === 'string' ? rustTrim(filter.value).toLowerCase() : '';
      return [key, value] as [string, string];
    })
    .filter(([key]) => key !== '');
}

export function propsMatchFilters(props: unknown, required: Array<[string, string]>): boolean {
  if (required.length === 0) return true;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return false;
  const byKey = new Map<string, unknown>();
  for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
    byKey.set(rustTrim(key).toLowerCase(), value);
  }
  return required.every(([key, expected]) => {
    if (!byKey.has(key)) return false;
    const actual = byKey.get(key);
    let text: string;
    if (typeof actual === 'string') text = actual;
    else if (typeof actual === 'number' || typeof actual === 'boolean') text = String(actual);
    else return false;
    return text.toLowerCase().includes(expected);
  });
}

function typeFilterOf(options: DstuListOptions): DstuNodeType | undefined {
  const value = options.typeFilter;
  if (value !== null && value !== undefined && typeof value === 'object') {
    const key = Object.keys(value as unknown as Record<string, unknown>)[0];
    return key === undefined ? undefined : dstuNodeTypeFromString(key);
  }
  return typeof value === 'string' ? dstuNodeTypeFromString(value) : undefined;
}

function typesAllow(options: DstuListOptions, type: DstuNodeType): boolean {
  const types = options.types;
  if (types === null || types === undefined) return true;
  return types.some(value => dstuNodeTypeFromString(
    typeof value === 'string' ? value : Object.keys(value as unknown as Record<string, unknown>)[0] ?? '',
  ) === type);
}

function folderItemIds(deps: DstuSearchDeps, folderId: string): Set<string> {
  const conn = deps.database.getConnSafe();
  return new Set(listItemsByFolderWithConn(conn, folderId).map(item => item.itemId));
}

function metadataOf(node: DstuNode): Record<string, unknown> {
  return typeof node.metadata === 'object' && node.metadata !== null
    ? node.metadata as Record<string, unknown> : {};
}

function markMemoryNotes(conn: SqlExecutor, results: DstuNode[]): DstuNode[] {
  const notes = results.filter(node => node.type === 'note');
  const memoryIds = memorySearchNoteIds(conn, notes.map(node => node.id));
  for (const note of notes) {
    note.metadata = { ...metadataOf(note), isMemory: memoryIds.has(note.id) };
  }
  return results;
}

// A short, bounded set of excerpts, never an occurrence count. Use the existing
// note read. No index-only note may become an editor deep link.
const LOCATION_LIMIT = 8;

function attachNoteExcerpts(conn: SqlExecutor, node: DstuNode, query: string): boolean {
  const trimmed = rustTrim(query);
  if (!trimmed) return false;
  const source = getNoteContentWithConn(conn, node.id);
  if (!source) return false;
  const text = noteSearchSource(source);
  const needle = noteQueryForText(text, trimmed);
  if (needle !== trimmed && !source.toLowerCase().includes(trimmed.toLowerCase())) return false;
  const snippet = buildSnippet(text, needle, 160);
  if (snippet === undefined) return false;
  const locations = [];
  const literal = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  for (const match of text.matchAll(literal)) {
    if (locations.length > LOCATION_LIMIT) break;
    const end = match.index + match[0].length;
    const left = text.slice(Math.max(0, match.index - 64), match.index).split(/[\r\n]/).pop() ?? '';
    const right = text.slice(end, end + 92).split(/[\r\n]/)[0] ?? '';
    locations.push({
      before: left.slice(-24), after: right.slice(0, 24),
      snippet: left + match[0] + right,
      offset: left.length,
    });
  }
  node.metadata = {
    ...metadataOf(node), snippet,
    // The client must leave any remaining literal link syntax in code intact.
    ...(source.includes('](') && { noteLinksProjected: true }),
    ...(locations.length > 0 && { searchLocations: locations.slice(0, LOCATION_LIMIT) }),
    ...(locations.length > LOCATION_LIMIT && { moreLocations: true }),
  };
  return true;
}

/** `search_notes` (search_helpers.rs:124-244). */
export function searchNotes(
  deps: DstuSearchDeps,
  query: string,
  options: DstuListOptions,
): DstuNode[] {
  if (!typesAllow(options, 'note')) return [];
  const requiredTags = (options.tags ?? [])
    .map(tag => rustTrim(tag).toLowerCase())
    .filter(tag => tag !== '');
  const requiredProps = normalizePropFilters(options);
  const folderId = options.folderId ?? undefined;
  const folderIds = folderId === undefined ? undefined : folderItemIds(deps, folderId);

  const conn = deps.database.getConnSafe();
  const limit = options.getLimit();
  const offset = options.getOffset();
  const results: DstuNode[] = [];
  if (limit === 0) return results;

  // FTS and LIKE include Markdown destinations. Verify visible matches before
  // applying the result window, so a hidden URL cannot displace a real hit.
  const queryLower = query.toLowerCase();

  const pageSize = Math.min(Math.max(limit, 50), 200);
  let skipped = 0;
  let pageOffset = 0;
  let rounds = 0;
  for (;;) {
    const notes = listNotesWithConn(conn, query, pageSize, pageOffset, deps.log);
    if (notes.length === 0) break;
    for (const note of notes) {
      if (folderIds !== undefined && !folderIds.has(note.id)) continue;
      const noteTags = new Set(note.tags.map(tag => rustTrim(tag).toLowerCase()));
      if (!requiredTags.every(tag => noteTags.has(tag))) continue;
      if (!propsMatchFilters(note.props, requiredProps)) continue;
      const node = noteToDstuNode(note);
      if (!attachNoteExcerpts(conn, node, query) && !titleMatches(note.title, queryLower)) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      results.push(node);
      if (results.length >= limit) break;
    }
    if (results.length >= limit || notes.length < pageSize) break;
    pageOffset += pageSize;
    rounds += 1;
    if (rounds > 10_000) break;
  }
  return results;
}

function filterTypes(options: DstuListOptions, nodes: DstuNode[]): DstuNode[] {
  return nodes.filter(node => typesAllow(options, node.type));
}

/** `search_all` (search_helpers.rs:892-990). */
export function searchAll(deps: DstuSearchDeps, query: string, options: DstuListOptions): DstuNode[] {
  const conn = deps.database.getConnSafe();
  const folderId = options.folderId ?? undefined;
  const folderIds = folderId === undefined ? undefined : folderItemIds(deps, folderId);
  const requiredProps = normalizePropFilters(options);

  if (requiredProps.length > 0) {
    const filter = typeFilterOf(options);
    if ((filter !== undefined && filter !== 'note') || !typesAllow(options, 'note')) return [];
    return searchNotes(deps, query, options);
  }

  const typeFilter = typeFilterOf(options);
  if (typeFilter !== undefined) {
    let typed: DstuNode[];
    switch (typeFilter) {
      case 'note': typed = searchNotes(deps, query, options); break;
      case 'exam': typed = filterTypes(options, listExamsWithConn(conn, query, options.getLimit(), options.getOffset()).map(examToDstuNode)); break;
      case 'translation': typed = filterTypes(options, listTranslationsWithConn(conn, query, options.getLimit(), options.getOffset()).map(translationToDstuNode)); break;
      case 'textbook': typed = filterTypes(options, searchTextbooksWithConn(conn, query, options.getLimit(), options.getOffset()).map(textbookToDstuNode)); break;
      case 'essay': typed = filterTypes(options, searchEssaySessionsWithConn(conn, query, options.getLimit(), options.getOffset()).map(sessionToDstuNode)); break;
      case 'file': typed = filterTypes(options, searchFilesWithConn(conn, query, options.getLimit(), options.getOffset()).map(fileToDstuNode)); break;
      case 'image': typed = filterTypes(options, searchImagesWithConn(conn, query, options.getLimit(), options.getOffset()).map(fileToDstuNode)); break;
      case 'mindmap': typed = filterTypes(options, searchMindmapsWithConn(conn, query, options.getLimit(), options.getOffset()).map(mindmapToDstuNode)); break;
      default: typed = [];
    }
    return folderIds === undefined ? typed : typed.filter(node => folderIds.has(node.id));
  }

  const results: DstuNode[] = [];
  results.push(...searchNotes(deps, query, options));
  results.push(...filterTypes(options, listExamsWithConn(conn, query, options.getLimit(), options.getOffset()).map(examToDstuNode)));
  results.push(...filterTypes(options, listTranslationsWithConn(conn, query, options.getLimit(), options.getOffset()).map(translationToDstuNode)));
  results.push(...filterTypes(options, searchTextbooksWithConn(conn, query, options.getLimit(), options.getOffset()).map(textbookToDstuNode)));
  results.push(...filterTypes(options, searchEssaySessionsWithConn(conn, query, options.getLimit(), options.getOffset()).map(sessionToDstuNode)));
  results.push(...filterTypes(options, searchFilesWithConn(conn, query, options.getLimit(), options.getOffset()).map(fileToDstuNode)));
  results.push(...filterTypes(options, searchImagesWithConn(conn, query, options.getLimit(), options.getOffset()).map(fileToDstuNode)));
  results.push(...filterTypes(options, searchMindmapsWithConn(conn, query, options.getLimit(), options.getOffset()).map(mindmapToDstuNode)));

  let filtered = folderIds === undefined ? results : results.filter(node => folderIds.has(node.id));

  const existingIds = new Set(filtered.map(node => node.id));
  const indexLimit = Math.max(options.getLimit() - filtered.length, 20);
  const indexResults = options.getOffset() === 0 ? searchByIndex(deps, query, indexLimit, existingIds, folderId, filtered) : [];
  filtered = filtered.concat(filterTypes(options, indexResults));

  // A PDF can match both files and textbooks. Prefer the textbook projection.
  const unique = new Map<string, DstuNode>();
  for (const node of filtered) if (!unique.has(node.id)) unique.set(node.id, node);
  return [...unique.values()].sort((left, right) => right.updatedAt - left.updatedAt);
}

/** `resolve_source_to_node` (search_helpers.rs:789-836). */
function resolveSourceToNode(
  deps: DstuSearchDeps,
  sourceId: string,
  sourceTable: string,
): DstuNode | undefined {
  const conn = deps.database.getConnSafe();
  switch (sourceTable) {
    case 'notes': {
      const note = getNoteWithConn(conn, sourceId);
      return note === undefined ? undefined : noteToDstuNode(note);
    }
    case 'files': {
      const file = getFileWithConn(conn, sourceId);
      return file === undefined ? undefined : fileToDstuNode(file);
    }
    case 'textbooks': {
      const textbook = getTextbookWithConn(conn, sourceId);
      return textbook === undefined ? undefined : textbookToDstuNode(textbook);
    }
    case 'translations': {
      const translation = getTranslationWithConn(conn, sourceId);
      return translation === undefined ? undefined : translationToDstuNode(translation);
    }
    case 'exam_sheets': {
      const exam = getExamWithConn(conn, sourceId);
      return exam === undefined ? undefined : examToDstuNode(exam);
    }
    case 'essay_sessions': {
      const session = getEssaySessionWithConn(conn, sourceId);
      return session === undefined ? undefined : sessionToDstuNode(session);
    }
    case 'mindmaps': {
      const mindmap = getMindmapWithConn(conn, sourceId);
      return mindmap === undefined ? undefined : mindmapToDstuNode(mindmap);
    }
    default:
      return undefined;
  }
}

/** `search_by_index` (search_helpers.rs:701-787). */
export function searchByIndex(
  deps: DstuSearchDeps,
  query: string,
  limit: number,
  existingIds: Set<string>,
  folderId?: string,
  titleResults: DstuNode[] = [],
): DstuNode[] {
  const conn = deps.database.getConnSafe();
  const hits = folderId === undefined
    ? searchIndexSegmentsWithConn(conn, query, limit)
    : folderIndexHits(conn, folderId, query, limit);
  if (hits.length === 0) return [];
  const results: DstuNode[] = [];
  // searchAll keeps the first title projection when files and textbooks
  // describe the same PDF, so attach the excerpt to that same instance.
  const pdfTitles = new Map<string, DstuNode>();
  for (const node of titleResults) {
    if (node.type === 'textbook' && !pdfTitles.has(node.id)) pdfTitles.set(node.id, node);
  }
  let pageLookups = 0;
  for (const hit of hits) {
    const resource = getResourceSourceWithConn(conn, hit.resourceId);
    if (resource === undefined || resource.sourceId === null || resource.sourceTable === null) continue;
    const title = resource.sourceTable === 'files' || resource.sourceTable === 'textbooks'
      ? pdfTitles.get(resource.sourceId) : undefined;
    if (existingIds.has(resource.sourceId) && !title) continue;
    const node = title ?? resolveSourceToNode(deps, resource.sourceId, resource.sourceTable);
    if (node === undefined || isHidden(node.name)) continue;
    const live = node.type === 'note' && attachNoteExcerpts(conn, node, query);
    const snippet = live ? undefined : buildSnippet(
      node.type === 'note' ? noteSearchSource(hit.contentText) : hit.contentText, query, 160,
    );
    if (node.type === 'note' && !live && snippet === undefined) continue;
    if (snippet !== undefined) {
      node.metadata = { ...metadataOf(node), snippet, matchSource: 'index' };
      // Limit extra work on unpaged results. A missing page location always
      // remains an index excerpt, never a guessed page-1 link.
      if (node.type === 'textbook' && (node.previewType === 'pdf' || /\.pdf$/i.test(node.name))
        && pageLookups++ < 24) {
        const pages = searchPdfIndexPages(conn, hit.resourceId, query, LOCATION_LIMIT + 1);
        const searchLocations = pages.slice(0, LOCATION_LIMIT).flatMap(({ page, text }) => {
          const excerpt = buildSnippet(text, query, 160);
          return excerpt ? [{ page, snippet: excerpt }] : [];
        });
        if (searchLocations.length) node.metadata = {
          ...metadataOf(node), snippet: searchLocations[0]!.snippet, searchLocations,
          ...(pages.length > LOCATION_LIMIT && { moreLocations: true }),
        };
      }
    }
    if (title) continue;
    existingIds.add(node.id);
    results.push(node);
  }
  return results;
}

/** `dstu_search` (handlers.rs:3267-3286). */
export function searchCommand(
  deps: DstuSearchDeps,
  query: string,
  options: DstuListOptions | null | undefined,
): DstuNode[] {
  return command(() => {
    const opts = ListOptions.from(options ?? undefined);
    // An unpaged Finder search covers the whole library. Read in slices, leaving
    // explicit request windows intact. Filter favorites before taking their window.
    const complete = opts.limit == null || opts.isFavorite === true;
    const results = new Map<string, DstuNode>();
    const size = 500;
    for (let offset = opts.isFavorite ? 0 : opts.getOffset(); ; offset += size) {
      const page = searchAll(deps, query, complete ? ListOptions.from({ ...opts, limit: size, offset }) : opts);
      for (const node of page) {
        if (isHidden(node.name) || (opts.isFavorite && !isFavoriteMetadata(node))) continue;
        if (!results.has(node.id)) results.set(node.id, node);
      }
      if (!complete || page.length < size) break;
    }
    const visible = [...results.values()];
    const offset = opts.getOffset();
    return markMemoryNotes(deps.database.getConnSafe(), opts.isFavorite
      ? visible.slice(offset, opts.limit == null ? undefined : offset + opts.limit)
      : visible);
  });
}

function titleMatches(value: string | null | undefined, queryLower: string): boolean {
  return (value ?? '').toLowerCase().includes(queryLower);
}

/** `dstu_search_in_folder` (handlers.rs:5655-5783). */
export function searchInFolderCommand(
  deps: DstuSearchDeps,
  folderId: string | null | undefined,
  query: string,
  options: DstuListOptions | null | undefined,
): DstuNode[] {
  return command(() => {
    const opts = ListOptions.from(options ?? undefined);
    if (folderId === null || folderId === undefined) return searchCommand(deps, query, opts);

    const conn = deps.database.getConnSafe();
    if (getFolderWithConn(conn, folderId) === undefined) {
      throw new CommandError(`Folder not found: ${folderId}`);
    }
    if (opts.limit === 0) return [];
    const items = listItemsByFolderWithConn(conn, folderId);
    const bodyHits = folderNoteBodyHits(conn, folderId, query);
    const queryLower = query.toLowerCase();
    const results: DstuNode[] = [];

    for (const item of items) {
      let node: DstuNode | undefined;
      switch (item.itemType) {
        case 'note': {
          const note = getNoteWithConn(conn, item.itemId);
          if (!note) break;
          node = noteToDstuNode(note);
          const live = bodyHits.has(note.id) && attachNoteExcerpts(conn, node, query);
          if (!live && !titleMatches(note.title, queryLower)) node = undefined;
          break;
        }
        case 'textbook': {
          const textbook = getTextbookWithConn(conn, item.itemId);
          if (textbook !== undefined && titleMatches(textbook.fileName, queryLower)) node = textbookToDstuNode(textbook);
          break;
        }
        case 'file': {
          const file = getFileWithConn(conn, item.itemId);
          if (file !== undefined && titleMatches(file.fileName, queryLower)) node = fileToDstuNode(file);
          break;
        }
        case 'translation': {
          const translation = getTranslationWithConn(conn, item.itemId);
          if (translation !== undefined && titleMatches(translation.title, queryLower)) node = translationToDstuNode(translation);
          break;
        }
        case 'exam': {
          const exam = getExamWithConn(conn, item.itemId);
          if (exam !== undefined && titleMatches(exam.examName, queryLower)) node = examToDstuNode(exam);
          break;
        }
        case 'mindmap': {
          const mindmap = getMindmapWithConn(conn, item.itemId);
          if (mindmap !== undefined && titleMatches(mindmap.title, queryLower)) node = mindmapToDstuNode(mindmap);
          break;
        }
        default:
          break;
      }
      if (node === undefined || isHidden(node.name)) continue;
      results.push(node);
    }

    const existingIds = new Set(results.map(node => node.id));
    // SQLite LIMIT -1 leaves paging to the filtered, sorted union below.
    results.push(...searchByIndex(deps, query, -1, existingIds, folderId, results));
    const type = typeFilterOf(opts);
    const requiredProps = normalizePropFilters(opts);
    const requiredTags = (opts.tags ?? []).map(tag => rustTrim(tag).toLowerCase()).filter(Boolean);
    const visible = results.filter(node => {
      if (isHidden(node.name) || (type && node.type !== type) || !typesAllow(opts, node.type)) return false;
      if (opts.isFavorite && !isFavoriteMetadata(node)) return false;
      const metadata = metadataOf(node);
      if (!propsMatchFilters(metadata.props, requiredProps)) return false;
      if (!requiredTags.length) return true;
      const tags = Array.isArray(metadata.tags) ? metadata.tags.map(tag => rustTrim(tag).toLowerCase()) : [];
      return requiredTags.every(tag => tags.includes(tag));
    });
    visible.sort((left, right) => right.updatedAt - left.updatedAt);
    const offset = opts.getOffset();
    return markMemoryNotes(conn, visible.slice(offset, opts.limit == null ? undefined : offset + opts.limit));
  });
}

function isHidden(name: string): boolean {
  const trimmed = rustTrim(name);
  return utf8ByteLength(trimmed) > 4 && trimmed.startsWith('__') && trimmed.endsWith('__');
}

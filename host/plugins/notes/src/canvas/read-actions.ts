// Read and inspection actions for CanvasToolExecutor: note_read, note_links,
// note_list, note_search, and per-session read coverage tracking for note_set guard.
import type { ExecutionContext } from '../../../../kernel/agent-api.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim, takeChars } from '../../../../platform/util/index.ts';
import type { VfsNote } from '../../api.ts';
import { noteRepository } from '../../repository/notes.ts';
import { listNotesMeta } from '../../repository/notes-manager.ts';
import { getNotesPlacementMap, isHiddenSystemTitle } from '../../repository/scope-guard.ts';
import {
  booleanFlagArg,
  canvasPageSize,
  DEFAULT_PAGE_SIZE,
  DEFAULT_READ_MAX_CHARS,
  DEFAULT_SEARCH_PAGE_SIZE,
  MAX_READ_CHARS,
  MAX_READ_COVERAGE_ENTRIES,
  MAX_SEARCH_FANOUT,
  optionalFolderId,
  optionalSection,
  positiveInteger,
  SNIPPET_TRUNCATE_CHARS,
  stringArrayArg,
  toolErrorText,
  trimmedStringArg,
  type Args,
} from './args.ts';
import { extractMarkdownHeadings, readMarkdownSection } from './markdown-sections.ts';
import {
  companionCanvasNoteId,
  contextSessionId,
  isFolderBlockedByCanvasScope,
  isListedNoteVisibleInScope,
  loadScopedNote,
  loadScopedNoteWithContent,
  resolveNotePathMeta,
  scopeNeedsPlacementCheck,
  type ResolvedCanvasTurnScope,
} from './scope-and-watch.ts';

/** Tracks contiguous full-note read intervals per (session, note, updatedAt) for truncated-overwrite guard. */
export class ReadCoverageTracker {
  private readonly intervals = new Map<string, Array<[number, number]>>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = MAX_READ_COVERAGE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  record(
    sessionId: string,
    noteId: string,
    updatedAt: string,
    start: number,
    end: number,
  ): void {
    const key = `${sessionId || '__default__'}::${noteId}::${updatedAt}`;
    const existing = this.intervals.get(key) ?? [];
    const nextInterval: [number, number] = [Math.max(0, start), Math.max(0, end)];
    const merged: Array<[number, number]> = [...existing, nextInterval]
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const coalesced: Array<[number, number]> = [];
    for (const [s, e] of merged) {
      const prev = coalesced[coalesced.length - 1];
      if (prev !== undefined && s <= prev[1]) {
        prev[1] = Math.max(prev[1], e);
      } else {
        coalesced.push([s, e]);
      }
    }
    if (!this.intervals.has(key) && this.intervals.size >= this.maxEntries) {
      const oldest = this.intervals.keys().next().value;
      if (oldest !== undefined) this.intervals.delete(oldest);
    }
    this.intervals.set(key, coalesced);
  }

  contiguousPrefix(sessionId: string, noteId: string, updatedAt: string): number {
    const key = `${sessionId || '__default__'}::${noteId}::${updatedAt}`;
    const spans = this.intervals.get(key);
    if (!spans || spans.length === 0) return 0;
    const first = spans[0]!;
    if (first[0] > 0) return 0;
    return first[1];
  }
}

function queryScopedUnresolvedLinks(
  conn: SqlExecutor,
  scope: ResolvedCanvasTurnScope,
  limit: number,
): Array<Record<string, unknown>> {
  const raw = noteRepository.unresolvedLinks(Math.min(200, Math.max(limit, limit * 2)), conn);
  const placements = scopeNeedsPlacementCheck(scope)
    ? getNotesPlacementMap(conn, raw.map((item) => item.sourceId))
    : null;
  const out: Array<Record<string, unknown>> = [];
  for (const row of raw) {
    if (isHiddenSystemTitle(row.targetTitle)) continue;
    if (!isListedNoteVisibleInScope(scope, placements, row.sourceId, row.sourceTitle)) continue;
    out.push({
      sourceId: row.sourceId,
      sourceTitle: row.sourceTitle,
      targetTitle: row.targetTitle,
      heading: row.heading,
      alias: row.alias,
      linkType: row.linkType,
      ...resolveNotePathMeta(conn, row.sourceId),
    });
    if (out.length >= limit) break;
  }
  return out;
}

function queryScopedLinks(
  conn: SqlExecutor,
  noteId: string,
  scope: ResolvedCanvasTurnScope,
  limit: number,
  includeUnresolved: boolean,
): {
  outgoingLinks: Array<Record<string, unknown>>;
  backlinks: Array<Record<string, unknown>>;
  unlinkedMentions: Array<Record<string, unknown>>;
  unresolvedLinks?: Array<Record<string, unknown>>;
} {
  const needPlacements = scopeNeedsPlacementCheck(scope);
  const rawOutgoing = noteRepository.outgoingLinksFor(noteId, conn);
  const outgoingTargetIds = rawOutgoing
    .map((item) => item.targetId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const outgoingPlacements = needPlacements && outgoingTargetIds.length > 0
    ? getNotesPlacementMap(conn, outgoingTargetIds)
    : null;
  const outgoingLinks = rawOutgoing
    .filter((item) => !isHiddenSystemTitle(item.targetTitle))
    .map((item) => {
      let targetId = item.targetId;
      let resolved = item.resolved;
      if (targetId !== null && !isListedNoteVisibleInScope(scope, outgoingPlacements, targetId, item.targetTitle)) {
        targetId = null;
        resolved = false;
      }
      return {
        targetId,
        targetTitle: item.targetTitle,
        heading: item.heading,
        alias: item.alias,
        linkType: item.linkType,
        resolved,
      };
    });

  const rawBacklinks = noteRepository.backlinksFor(noteId, conn);
  const backlinkPlacements = needPlacements && rawBacklinks.length > 0
    ? getNotesPlacementMap(conn, rawBacklinks.map((item) => item.sourceId))
    : null;
  const backlinks = rawBacklinks
    .filter((item) => isListedNoteVisibleInScope(scope, backlinkPlacements, item.sourceId, item.sourceTitle))
    .map((item) => ({
      sourceId: item.sourceId,
      sourceTitle: item.sourceTitle,
      heading: item.heading,
      alias: item.alias,
      sourceUpdatedAt: item.sourceUpdatedAt,
      ...resolveNotePathMeta(conn, item.sourceId),
    }));

  const rawMentions = noteRepository.unlinkedMentionCandidates(noteId, Math.min(100, limit * 2), conn);
  const mentionPlacements = needPlacements && rawMentions.length > 0
    ? getNotesPlacementMap(conn, rawMentions.map(([candidate]) => candidate.id))
    : null;
  const unlinkedMentions: Array<Record<string, unknown>> = [];
  for (const [candidate, snippet] of rawMentions) {
    if (!isListedNoteVisibleInScope(
      scope, mentionPlacements, candidate.id, candidate.title, candidate.resourceId ?? null,
    )) {
      continue;
    }
    const [boundedSnippet] = takeChars(snippet ?? '', 300);
    unlinkedMentions.push({
      id: candidate.id,
      title: candidate.title,
      snippet: boundedSnippet,
      ...resolveNotePathMeta(conn, candidate.id),
    });
    if (unlinkedMentions.length >= limit) break;
  }

  return {
    outgoingLinks,
    backlinks,
    unlinkedMentions,
    ...(includeUnresolved ? { unresolvedLinks: queryScopedUnresolvedLinks(conn, scope, limit) } : {}),
  };
}

export function executeNoteLinks(
  conn: SqlExecutor,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const rawLimit = args.limit;
  const limit = typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 50)
    : 20;
  const includeUnresolved = booleanFlagArg(args, 'include_unresolved', 'includeUnresolved');
  const explicitId = trimmedStringArg(args, 'note_id', 'noteId');
  const noteId = explicitId ?? companionCanvasNoteId(ctx);

  if (noteId.length === 0) {
    if (includeUnresolved) {
      return {
        success: true,
        noteId: null,
        outgoingLinks: [],
        backlinks: [],
        unlinkedMentions: [],
        unresolvedLinks: queryScopedUnresolvedLinks(conn, scope, limit),
      };
    }
    throw new Error('Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
  }

  const note = loadScopedNote(conn, noteId, scope, true);
  const graph = queryScopedLinks(conn, noteId, scope, limit, includeUnresolved);
  return {
    success: true,
    noteId,
    title: note.title,
    ...graph,
  };
}

export function executeNoteRead(
  conn: SqlExecutor,
  noteId: string,
  args: Args,
  ctx: ExecutionContext,
  scope: ResolvedCanvasTurnScope,
  coverage: ReadCoverageTracker,
): Record<string, unknown> {
  const [note, body] = loadScopedNoteWithContent(conn, noteId, scope, true);
  const section = optionalSection(args);
  let content: string;
  if (section !== null) {
    const extracted = readMarkdownSection(body, section);
    if (extracted === null) throw new Error(`章节 '${section}' 未找到`);
    content = extracted;
  } else {
    content = body;
  }

  const rawOffset = args.offset;
  if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
    throw new Error('offset 必须是大于等于 0 的整数');
  }
  const rawMaxChars = args.max_chars ?? args.maxChars;
  if (rawMaxChars !== undefined && (typeof rawMaxChars !== 'number' || !Number.isSafeInteger(rawMaxChars) || rawMaxChars < 1)) {
    throw new Error('max_chars 必须是大于等于 1 的整数');
  }
  const maxChars = rawMaxChars !== undefined
    ? Math.min(rawMaxChars, MAX_READ_CHARS)
    : DEFAULT_READ_MAX_CHARS;

  const codepoints = Array.from(content);
  const totalChars = codepoints.length;
  const effectiveOffset = rawOffset !== undefined ? Math.min(rawOffset, totalChars) : 0;
  const slicedPoints = codepoints.slice(effectiveOffset, effectiveOffset + maxChars);
  const slicedContent = slicedPoints.join('');
  const returnedChars = slicedPoints.length;
  const hasMore = effectiveOffset + returnedChars < totalChars;
  const truncated = effectiveOffset > 0 || hasMore;
  const nextOffset = hasMore ? effectiveOffset + returnedChars : null;

  if (section === null) {
    coverage.record(
      contextSessionId(ctx),
      noteId,
      note.updatedAt,
      effectiveOffset,
      effectiveOffset + returnedChars,
    );
  }

  const headings = extractMarkdownHeadings(body);
  const includeLinks = booleanFlagArg(args, 'include_links', 'includeLinks');
  const linkGraph = includeLinks ? queryScopedLinks(conn, noteId, scope, 20, false) : null;

  const trimmedTitle = (note.title ?? '').trim();
  const isUntitled =
    trimmedTitle.length === 0 ||
    trimmedTitle === '无标题笔记' ||
    trimmedTitle.toLowerCase() === 'untitled' ||
    trimmedTitle.toLowerCase() === 'untitled note';
  return {
    noteId,
    title: note.title,
    isUntitled,
    content: slicedContent,
    wordCount: totalChars,
    totalChars,
    offset: effectiveOffset,
    maxChars,
    returnedChars,
    hasMore,
    nextOffset,
    truncated,
    isSection: section !== null,
    headings,
    ...(linkGraph !== null ? linkGraph : {}),
    updatedAt: note.updatedAt,
    updated_at: note.updatedAt,
  };
}

export function executeNoteList(
  conn: SqlExecutor,
  args: Args,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const page = positiveInteger(args.page, 1);
  const pageSize = canvasPageSize(args, DEFAULT_PAGE_SIZE);
  const tags = stringArrayArg(args.tags);
  const favoritesOnly = booleanFlagArg(args, 'favoritesOnly', 'favorites_only');
  const folderId = optionalFolderId(args, true);
  if (folderId !== undefined && isFolderBlockedByCanvasScope(folderId, scope)) {
    return { notes: [], total: 0, page, pageSize, hasMore: false };
  }
  const notes = folderId !== undefined
    ? noteRepository.listNotesByFolder(folderId === 'root' ? null : folderId, 0xFFFF_FFFF, 0, conn)
      .map((note) => ({
        id: note.id, title: note.title, tags: note.tags,
        isFavorite: note.isFavorite, updatedAt: note.updatedAt,
      }))
    : listNotesMeta(conn).map((note) => ({
      id: note.id, title: note.title, tags: note.tags,
      isFavorite: note.is_favorite, updatedAt: note.updated_at,
    }));
  const placements = scopeNeedsPlacementCheck(scope)
    ? getNotesPlacementMap(conn, notes.map((note) => note.id))
    : null;
  const filtered = notes.filter((note) => {
    if (!isListedNoteVisibleInScope(scope, placements, note.id, note.title)) return false;
    if (favoritesOnly && !note.isFavorite) return false;
    if (tags !== undefined && !tags.every((tag) => note.tags.includes(tag))) return false;
    return true;
  });
  const total = filtered.length;
  const start = (page - 1) * pageSize;
  const end = Math.min(start + pageSize, total);
  const pageItems = start < total ? filtered.slice(start, end) : [];
  const notesWithPaths = pageItems.map((note) => ({ ...note, ...resolveNotePathMeta(conn, note.id) }));
  return { notes: notesWithPaths, total, page, pageSize, hasMore: end < total };
}

/**
 * Mirrors Rust `canvas_executor.rs::execute_search` -> `VfsNoteRepo::search_notes_with_snippets`
 * (FTS5 bm25 ranking first, LIKE fallback on an FTS error).
 */
export function executeNoteSearch(
  conn: SqlExecutor,
  args: Args,
  scope: ResolvedCanvasTurnScope,
): Record<string, unknown> {
  const rawQuery = args.query;
  if (typeof rawQuery !== 'string') throw new Error('缺少必需参数: query');
  if (rustTrim(rawQuery).length === 0) throw new Error('搜索关键词不能为空');
  const page = positiveInteger(args.page, 1);
  const pageSize = canvasPageSize(args, DEFAULT_SEARCH_PAGE_SIZE);
  const searchLimit = Math.min(page * pageSize + 1, MAX_SEARCH_FANOUT);
  const folderId = optionalFolderId(args, false);
  if (folderId !== undefined && isFolderBlockedByCanvasScope(folderId, scope)) {
    return { results: [], count: 0, page, pageSize, hasMore: false, total: 0, totalExact: true };
  }
  const needExpandedFetch = folderId !== undefined || scopeNeedsPlacementCheck(scope);
  const fetchLimit = needExpandedFetch ? MAX_SEARCH_FANOUT : searchLimit;
  let hits: Array<[VfsNote, string | null]>;
  try {
    hits = noteRepository.searchNotesWithSnippets(rawQuery, fetchLimit, conn);
  } catch (error) {
    throw new Error(`搜索笔记失败: ${toolErrorText(error)}`);
  }
  const placements = needExpandedFetch
    ? getNotesPlacementMap(conn, hits.map(([note]) => note.id))
    : null;
  const filteredAll = hits.filter(([note]) => {
    if (!isListedNoteVisibleInScope(scope, placements, note.id, note.title, note.resourceId ?? null)) {
      return false;
    }
    if (folderId !== undefined && placements !== null) {
      const meta = placements.get(note.id) ?? { resourceId: note.resourceId ?? null, folderId: null };
      const expectedFolder = folderId === 'root' ? null : folderId;
      return meta.folderId === expectedFolder;
    }
    return true;
  });
  const filtered = filteredAll.slice(0, searchLimit);
  const items = filtered.map(([note, snippet]) => {
    const [bounded, truncated] = takeChars(snippet ?? '', SNIPPET_TRUNCATE_CHARS);
    return { id: note.id, title: note.title, snippet: bounded, truncated };
  });
  const totalExact = items.length < searchLimit;
  const start = (page - 1) * pageSize;
  const end = Math.min(start + pageSize, items.length);
  const pageItems = start < items.length ? items.slice(start, end) : [];
  const resultsWithPaths = pageItems.map((item) => ({ ...item, ...resolveNotePathMeta(conn, item.id) }));
  return {
    results: resultsWithPaths,
    count: resultsWithPaths.length,
    page,
    pageSize,
    hasMore: end < items.length,
    total: items.length,
    totalExact,
  };
}

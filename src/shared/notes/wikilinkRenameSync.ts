/**
 * Shared wikilink rename synchronization across Workbench and Classic/Mobile shells.
 *
 * Rewrites title-based `[[Old Title]]` links (preserving `#heading`, `|alias`, path prefixes,
 * and `.md` extensions) across referencing notes using DSTU optimistic concurrency (`expectedUpdatedAtMs`),
 * while skipping any source note that currently has unsaved dirty edits.
 */

import { dstu, type DstuNode } from '@/dstu';
import { isContentDirty } from '@/shared/content/contentDirtyRegistry';

export const RENAME_SYNC_SOURCE_LIMIT = 256;

export interface WikiLinkNoteReference {
  id: string;
  title: string;
  path?: string;
  aliases?: readonly string[] | string;
  metadata?: Record<string, unknown>;
}

export interface BacklinkSourceRow {
  sourceId: string;
}

export interface WikilinkRenameSyncRequest {
  noteId: string;
  oldTitle: string;
  newTitle: string;
  knownNotes: readonly WikiLinkNoteReference[];
  /** Optional backend backlink fetcher override (primarily for host injection or unit tests). */
  fetchBacklinks?: (noteId: string) => Promise<readonly BacklinkSourceRow[]>;
}

export interface WikilinkRenameSyncSummary {
  updatedSources: number;
  rewrittenLinks: number;
  skippedDirtySources: number;
  failedSources: number;
  scanFailed: boolean;
  truncated: boolean;
}

export interface RewriteWikiLinkTargetsResult {
  content: string;
  rewritten: number;
}

interface ParsedWikiLink {
  raw: string;
  target: string;
  heading?: string;
  label: string | undefined;
  start: number;
  end: number;
}

interface TextRange {
  start: number;
  end: number;
}

interface OpenFence {
  marker: '`' | '~';
  length: number;
  start: number;
}

type MatchKind = 'id' | 'title' | 'path' | 'alias' | null;

const WIKI_LINK_PATTERN = /\[\[([^[\]\r\n]+?)\]\]/g;

function normalizeTitle(title: string): string {
  return title.trim().toLocaleLowerCase();
}

function stripMarkdownExt(value: string): string {
  return value.replace(/\.(?:md|markdown)$/i, '').trim();
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function openingFence(line: string): Pick<OpenFence, 'marker' | 'length'> | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return {
    marker: match[1]![0] as '`' | '~',
    length: match[1]!.length,
  };
}

function closesFence(line: string, fence: OpenFence): boolean {
  const markerPattern = fence.marker === '`' ? '`+' : '~+';
  const match = new RegExp(`^ {0,3}(${markerPattern})[ \\t]*$`).exec(line);
  return Boolean(match && match[1]!.length >= fence.length);
}

function fencedCodeRanges(markdown: string): TextRange[] {
  const ranges: TextRange[] = [];
  let openFence: OpenFence | null = null;
  let offset = 0;

  while (offset < markdown.length) {
    const newline = markdown.indexOf('\n', offset);
    const lineEnd = newline === -1 ? markdown.length : newline;
    const nextOffset = newline === -1 ? markdown.length : newline + 1;
    const line = markdown.slice(offset, lineEnd).replace(/\r$/, '');

    if (openFence) {
      if (closesFence(line, openFence)) {
        ranges.push({ start: openFence.start, end: nextOffset });
        openFence = null;
      }
    } else {
      const opener = openingFence(line);
      if (opener) {
        openFence = { ...opener, start: offset };
      }
    }
    offset = nextOffset;
  }

  if (openFence) {
    ranges.push({ start: openFence.start, end: markdown.length });
  }
  return ranges;
}

function isEscaped(markdown: string, start: number): boolean {
  let slashCount = 0;
  for (let cursor = start - 1; cursor >= 0 && markdown[cursor] === '\\'; cursor -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function inlineCodeRanges(markdown: string, fencedRanges: TextRange[]): TextRange[] {
  const ranges: TextRange[] = [];
  let fenceIndex = 0;
  let cursor = 0;

  while (cursor < markdown.length) {
    while (fenceIndex < fencedRanges.length && fencedRanges[fenceIndex]!.end <= cursor) {
      fenceIndex += 1;
    }
    if (
      fenceIndex < fencedRanges.length
      && cursor >= fencedRanges[fenceIndex]!.start
      && cursor < fencedRanges[fenceIndex]!.end
    ) {
      cursor = fencedRanges[fenceIndex]!.end;
      continue;
    }
    if (markdown[cursor] !== '`' || isEscaped(markdown, cursor)) {
      cursor += 1;
      continue;
    }
    let openerEnd = cursor;
    while (openerEnd < markdown.length && markdown[openerEnd] === '`') openerEnd += 1;
    const runLength = openerEnd - cursor;

    const fenceLimit = fenceIndex < fencedRanges.length
      ? fencedRanges[fenceIndex]!.start
      : markdown.length;
    const blankOffset = markdown.slice(openerEnd, fenceLimit).search(/\n[ \t]*\r?\n/);
    const searchLimit = blankOffset >= 0 ? openerEnd + blankOffset : fenceLimit;
    let probe = openerEnd;
    let closerEnd = -1;
    while (probe < searchLimit) {
      if (markdown[probe] !== '`') {
        probe += 1;
        continue;
      }
      let runEnd = probe;
      while (runEnd < searchLimit && markdown[runEnd] === '`') runEnd += 1;
      if (runEnd - probe === runLength) {
        closerEnd = runEnd;
        break;
      }
      probe = runEnd;
    }
    if (closerEnd >= 0) {
      ranges.push({ start: cursor, end: closerEnd });
      cursor = closerEnd;
    } else {
      cursor = openerEnd;
    }
  }
  return ranges;
}

function parseWikiLinksLocal(markdown: string): ParsedWikiLink[] {
  const links: ParsedWikiLink[] = [];
  const fenced = fencedCodeRanges(markdown);
  const skippedRanges = [...fenced, ...inlineCodeRanges(markdown, fenced)]
    .sort((left, right) => left.start - right.start);
  let rangeIndex = 0;

  WIKI_LINK_PATTERN.lastIndex = 0;
  for (let match = WIKI_LINK_PATTERN.exec(markdown); match; match = WIKI_LINK_PATTERN.exec(markdown)) {
    const start = match.index;
    while (rangeIndex < skippedRanges.length && skippedRanges[rangeIndex]!.end <= start) {
      rangeIndex += 1;
    }
    if (
      isEscaped(markdown, start)
      || (rangeIndex < skippedRanges.length
        && start >= skippedRanges[rangeIndex]!.start
        && start < skippedRanges[rangeIndex]!.end)
    ) {
      continue;
    }
    const source = match[1]!;
    const separator = source.indexOf('|');
    const destination = (separator === -1 ? source : source.slice(0, separator)).trim();
    const headingSeparator = destination.indexOf('#');
    const target = (headingSeparator < 0 ? destination : destination.slice(0, headingSeparator)).trim();
    const heading = headingSeparator < 0 ? '' : destination.slice(headingSeparator + 1).trim();
    if (!target) continue;
    links.push({
      raw: match[0],
      target,
      ...(heading ? { heading } : {}),
      label: separator === -1 ? undefined : source.slice(separator + 1).trim(),
      start,
      end: start + match[0].length,
    });
  }
  return links;
}

function parseAliases(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        items = Array.isArray(parsed) ? parsed : trimmed.split(/[,;，；\r\n]+/);
      } catch {
        items = trimmed.split(/[,;，；\r\n]+/);
      }
    } else {
      items = trimmed.split(/[,;，；\r\n]+/);
    }
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const value = String(item).trim();
    if (!value) continue;
    const key = normalizeTitle(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function resolveEntryFolder(note: WikiLinkNoteReference): string {
  if (!note.path) return '';
  const normalized = normalizeSlashes(note.path);
  if (!normalized) return '';
  const slashIdx = normalized.lastIndexOf('/');
  const lastSeg = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const isFileSeg =
    lastSeg === note.id ||
    /\.(?:md|markdown)$/i.test(lastSeg) ||
    normalizeTitle(stripMarkdownExt(lastSeg)) === normalizeTitle(note.title);
  if (isFileSeg) {
    return slashIdx > 0 ? normalized.slice(0, slashIdx) : '';
  }
  return normalized;
}

function createLocalResolver(notes: readonly WikiLinkNoteReference[]) {
  const notesById = new Map<string, WikiLinkNoteReference>();
  for (const note of notes) {
    if (!note || typeof note.id !== 'string' || typeof note.title !== 'string' || !note.id) continue;
    notesById.set(note.id, note);
  }
  const sortedIds = Array.from(notesById.keys()).sort(compareIds);
  const titleToIds = new Map<string, string[]>();
  const aliasToIds = new Map<string, string[]>();
  const exactPathToIds = new Map<string, string[]>();
  const leafToPathEntries = new Map<string, Array<{ id: string; folderLower: string }>>();

  const pushUnique = (map: Map<string, string[]>, key: string, id: string) => {
    if (!key) return;
    const list = map.get(key);
    if (!list) map.set(key, [id]);
    else if (!list.includes(id)) list.push(id);
  };
  const pushLeaf = (leafKey: string, entry: { id: string; folderLower: string }) => {
    if (!leafKey) return;
    const list = leafToPathEntries.get(leafKey);
    if (!list) leafToPathEntries.set(leafKey, [entry]);
    else if (!list.some((item) => item.id === entry.id)) list.push(entry);
  };

  for (const id of sortedIds) {
    const note = notesById.get(id)!;
    const lowerTitle = normalizeTitle(note.title);
    if (lowerTitle) pushUnique(titleToIds, lowerTitle, id);
    const props = note.metadata?.props as Record<string, unknown> | undefined;
    const lowerAliases = parseAliases(note.aliases !== undefined ? note.aliases : (props?.aliases ?? note.metadata?.aliases));
    for (const alias of lowerAliases) pushUnique(aliasToIds, alias, id);
    if (note.path) {
      const normPath = normalizeSlashes(note.path).toLocaleLowerCase();
      if (normPath) pushUnique(exactPathToIds, normPath, id);
    }
    const entry = { id, folderLower: resolveEntryFolder(note).toLocaleLowerCase() };
    pushLeaf(lowerTitle, entry);
    const strippedLower = normalizeTitle(stripMarkdownExt(note.title));
    if (strippedLower && strippedLower !== lowerTitle) pushLeaf(strippedLower, entry);
    pushLeaf(id.toLocaleLowerCase(), entry);
  }

  const resolvePathQualified = (rawTarget: string): string[] => {
    if (!rawTarget.includes('/') && !rawTarget.includes('\\')) return [];
    const strippedTarget = stripMarkdownExt(rawTarget);
    const cleanPath = normalizeSlashes(strippedTarget || rawTarget);
    if (!cleanPath) return [];
    const exactMatches = exactPathToIds.get(cleanPath.toLocaleLowerCase());
    if (exactMatches && exactMatches.length > 0) return exactMatches;
    const slashIdx = cleanPath.lastIndexOf('/');
    const targetFolder = slashIdx > 0 ? cleanPath.slice(0, slashIdx).toLocaleLowerCase() : '';
    const leaf = (slashIdx >= 0 ? cleanPath.slice(slashIdx + 1) : cleanPath).trim();
    if (!leaf) return [];
    const requireRoot = slashIdx < 0 && /^[\\/]/.test(rawTarget);
    const candidates = leafToPathEntries.get(normalizeTitle(leaf)) ?? [];
    return candidates
      .filter((item) => (
        requireRoot
          ? item.folderLower === ''
          : !targetFolder || item.folderLower === targetFolder || item.folderLower.endsWith(`/${targetFolder}`)
      ))
      .map((item) => item.id);
  };

  return (target: string): { noteId: string | null; matchedBy: MatchKind } => {
    const normalizedTarget = target.trim();
    if (!normalizedTarget) return { noteId: null, matchedBy: null };
    if (notesById.has(normalizedTarget)) return { noteId: normalizedTarget, matchedBy: 'id' };
    const targetKey = normalizeTitle(normalizedTarget);
    const titleCandidates = titleToIds.get(targetKey);
    if (titleCandidates && titleCandidates.length > 0) {
      return { noteId: titleCandidates[0]!, matchedBy: 'title' };
    }
    const pathCandidates = resolvePathQualified(normalizedTarget);
    if (pathCandidates.length > 0) {
      return { noteId: pathCandidates[0]!, matchedBy: 'path' };
    }
    const aliasCandidates = aliasToIds.get(targetKey);
    if (aliasCandidates && aliasCandidates.length > 0) {
      return { noteId: aliasCandidates[0]!, matchedBy: 'alias' };
    }
    return { noteId: null, matchedBy: null };
  };
}

function decomposeRenamedTarget(
  rawTarget: string,
  oldTitleKey: string,
): { pathPrefix: string; baseTitle: string; extension: string } | null {
  if (normalizeTitle(rawTarget) === oldTitleKey) {
    return { pathPrefix: '', baseTitle: rawTarget, extension: '' };
  }
  const slashIndex = Math.max(rawTarget.lastIndexOf('/'), rawTarget.lastIndexOf('\\'));
  const pathPrefix = slashIndex >= 0 ? rawTarget.slice(0, slashIndex + 1) : '';
  const leaf = slashIndex >= 0 ? rawTarget.slice(slashIndex + 1) : rawTarget;
  if (normalizeTitle(leaf) === oldTitleKey) {
    return { pathPrefix, baseTitle: leaf, extension: '' };
  }
  const extMatch = leaf.match(/^(.+?)(\.(?:md|mdown|markdown))$/i);
  if (extMatch && normalizeTitle(extMatch[1]!) === oldTitleKey) {
    return { pathPrefix, baseTitle: extMatch[1]!, extension: extMatch[2]! };
  }
  return null;
}

export function rewriteWikiLinkTargets(
  content: string,
  request: Pick<WikilinkRenameSyncRequest, 'noteId' | 'oldTitle' | 'newTitle' | 'knownNotes'>,
): RewriteWikiLinkTargetsResult {
  const { noteId, oldTitle, newTitle, knownNotes } = request;
  const oldTitleKey = normalizeTitle(oldTitle);
  if (!oldTitleKey || oldTitleKey === normalizeTitle(newTitle)) {
    return { content, rewritten: 0 };
  }
  const resolveTarget = createLocalResolver(knownNotes);
  const links = parseWikiLinksLocal(content);
  let result = content;
  let rewritten = 0;
  for (let cursor = links.length - 1; cursor >= 0; cursor -= 1) {
    const link = links[cursor]!;
    if (resolveTarget(link.target).matchedBy === 'id') continue;
    const decomposed = decomposeRenamedTarget(link.target, oldTitleKey);
    if (!decomposed) continue;
    const resolution = resolveTarget(decomposed.baseTitle);
    if (resolution.matchedBy !== 'title' || resolution.noteId !== noteId) continue;
    const heading = link.heading ? `#${link.heading}` : '';
    const alias = link.label !== undefined ? `|${link.label}` : '';
    result = `${result.slice(0, link.start)}[[${decomposed.pathPrefix}${newTitle}${decomposed.extension}${heading}${alias}]]${result.slice(link.end)}`;
    rewritten += 1;
  }
  return { content: result, rewritten };
}

function renameSearchQueries(oldTitle: string): string[] {
  const target = oldTitle.trim();
  if (!target) return [];
  return [
    `[[${target}]]`,
    `[[${target}|`,
    `[[${target}#`,
    `[[${target} `,
    `[[ ${target}]]`,
    `[[ ${target}|`,
    `[[ ${target}#`,
    `[[ ${target} `,
    `[[${target}.md`,
    `/${target}]]`,
    `/${target}|`,
    `/${target}#`,
    `/${target}.md`,
  ];
}

async function defaultFetchBacklinks(noteId: string): Promise<readonly BacklinkSourceRow[]> {
  const { invoke } = await import('@tauri-apps/api/core');
  const rows = await invoke<BacklinkSourceRow[]>('notes_get_backlinks', { noteId });
  return Array.isArray(rows) ? rows : [];
}

interface RenameSourceRef {
  id: string;
  path: string;
}

async function findRenameSources(
  request: WikilinkRenameSyncRequest,
): Promise<{ refs: RenameSourceRef[]; truncated: boolean } | null> {
  const sourcesById = new Map<string, RenameSourceRef>();
  let backendOk = false;
  let clientOk = false;
  const fetchBacklinks = request.fetchBacklinks ?? defaultFetchBacklinks;

  try {
    const rows = await fetchBacklinks(request.noteId);
    backendOk = true;
    for (const row of rows) {
      if (!row.sourceId || row.sourceId === request.noteId) continue;
      if (!sourcesById.has(row.sourceId)) {
        sourcesById.set(row.sourceId, { id: row.sourceId, path: `/${row.sourceId}` });
      }
    }
  } catch {
    // Fall back to client search when backend note_links command is unavailable.
  }

  try {
    const results = await Promise.all(renameSearchQueries(request.oldTitle).map(async (query) => {
      const result = await dstu.search(query, {
        typeFilter: 'note',
        limit: RENAME_SYNC_SOURCE_LIMIT,
      });
      if (!result.ok) throw result.error;
      return result.value;
    }));
    clientOk = true;
    for (const nodes of results) {
      for (const node of nodes) {
        if (node.type !== 'note' || node.id === request.noteId) continue;
        if (!sourcesById.has(node.id)) {
          sourcesById.set(node.id, { id: node.id, path: node.path || `/${node.id}` });
        }
      }
    }
  } catch {
    // Keep going if backend graph already succeeded.
  }

  if (!backendOk && !clientOk) return null;
  const sorted = Array.from(sourcesById.values())
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return {
    refs: sorted.slice(0, RENAME_SYNC_SOURCE_LIMIT),
    truncated: sorted.length > RENAME_SYNC_SOURCE_LIMIT,
  };
}

export async function syncWikiLinksAfterNoteRename(
  request: WikilinkRenameSyncRequest,
): Promise<WikilinkRenameSyncSummary> {
  const summary: WikilinkRenameSyncSummary = {
    updatedSources: 0,
    rewrittenLinks: 0,
    skippedDirtySources: 0,
    failedSources: 0,
    scanFailed: false,
    truncated: false,
  };
  const oldTitle = request.oldTitle.trim();
  const newTitle = request.newTitle.trim();
  if (!oldTitle || !newTitle || normalizeTitle(oldTitle) === normalizeTitle(newTitle)) {
    return summary;
  }

  const found = await findRenameSources(request);
  if (found === null) {
    summary.scanFailed = true;
    return summary;
  }
  const { refs: sources, truncated } = found;
  summary.truncated = truncated;

  for (const source of sources) {
    if (isContentDirty('note', source.id)) {
      summary.skippedDirtySources += 1;
      continue;
    }
    try {
      const nodeResult = await dstu.get(source.path);
      const node: DstuNode | null = nodeResult.ok ? nodeResult.value : null;
      if (!node || node.path.startsWith('/_trash')) {
        continue;
      }
      const contentResult = await dstu.getContent(node.path);
      if (!contentResult.ok || typeof contentResult.value !== 'string') {
        summary.failedSources += 1;
        continue;
      }
      const { content, rewritten } = rewriteWikiLinkTargets(contentResult.value, {
        noteId: request.noteId,
        oldTitle,
        newTitle,
        knownNotes: request.knownNotes,
      });
      if (rewritten === 0) continue;
      const updateResult = await dstu.update(node.path, content, 'note', {
        expectedUpdatedAtMs: node.updatedAt,
      });
      if (!updateResult.ok) {
        summary.failedSources += 1;
        continue;
      }
      summary.updatedSources += 1;
      summary.rewrittenLinks += rewritten;
    } catch {
      summary.failedSources += 1;
    }
  }
  return summary;
}

/**
 * Shared wikilink rename synchronization across Workbench and Classic/Mobile shells.
 *
 * Rewrites title-based `[[Old Title]]` links (preserving `#heading`, `|alias`, path prefixes,
 * and `.md` extensions) across referencing notes using DSTU optimistic concurrency (`expectedUpdatedAtMs`),
 * while skipping any source note that currently has unsaved dirty edits.
 */

import { dstu, type DstuNode } from '@/dstu';
import { createWikiPathResolver, isAutocompleteNoteId, stripMarkdownExt } from './wikilinkPaths';
import { parseWikiLinks } from './wikilinkParser';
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

function normalizeTitle(title: string): string {
  return title.trim().toLocaleLowerCase();
}

// Use the same folder precedence as the editor. Never substitute a leaf
// title when the path explicitly identifies a different note.
function createRenameResolver(notes: readonly WikiLinkNoteReference[]) {
  const sorted = [...notes].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const byId = new Set(sorted.map((note) => note.id));
  const byTitle = new Map<string, string[]>();
  for (const note of sorted) {
    const key = normalizeTitle(note.title);
    const ids = byTitle.get(key);
    if (ids) ids.push(note.id);
    else byTitle.set(key, [note.id]);
  }
  const resolvePath = createWikiPathResolver(sorted);
  const pathless = !sorted.some((note) => note.path);
  return (target: string, baseTitle: string): string[] => {
    if (byId.has(target) || isAutocompleteNoteId(target)) return [];
    const pathIds = resolvePath(target);
    if (pathIds.length) return pathIds;
    const key = normalizeTitle(target);
    const titles = byTitle.get(key) ?? byTitle.get(stripMarkdownExt(key));
    if (titles) return titles;
    // Older hosts supplied no paths. Only infer a folder owner if there
    // is exactly one possible title, never for homonyms.
    const leaf = byTitle.get(normalizeTitle(baseTitle));
    return pathless && leaf?.length === 1 ? leaf : [];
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

type RenameTarget = Pick<WikilinkRenameSyncRequest, 'noteId' | 'oldTitle' | 'newTitle' | 'knownNotes'>;

export function rewriteWikiLinkTargets(content: string, request: RenameTarget): RewriteWikiLinkTargetsResult {
  return createTargetRewriter(request)(content);
}

// Build the two ownership snapshots once for all referencing documents.
function createTargetRewriter({ noteId, oldTitle, newTitle, knownNotes }: RenameTarget) {
  const oldTitleKey = normalizeTitle(oldTitle);
  if (!oldTitleKey || oldTitleKey === normalizeTitle(newTitle)) {
    return (content: string) => ({ content, rewritten: 0 });
  }
  const resolveBefore = createRenameResolver(knownNotes);
  const resolveAfter = createRenameResolver(knownNotes.map((note) => (
    note.id === noteId ? { ...note, title: newTitle } : note
  )));
  return (content: string): RewriteWikiLinkTargetsResult => {
    const links = parseWikiLinks(content);
    let result = content;
    let rewritten = 0;
    for (let cursor = links.length - 1; cursor >= 0; cursor -= 1) {
      const link = links[cursor]!;
      const decomposed = decomposeRenamedTarget(link.target, oldTitleKey);
      if (!decomposed || resolveBefore(link.target, decomposed.baseTitle)[0] !== noteId) continue;
      const nextTarget = `${decomposed.pathPrefix}${newTitle}${decomposed.extension}`;
      const owners = resolveAfter(nextTarget, newTitle);
      const unsafeLabel = /[[\]【】\r\n]/.test(newTitle);
      const bindId = owners.length !== 1 || owners[0] !== noteId || unsafeLabel || /[#|＃｜]/.test(newTitle);
      // Replace only the destination. Preserve spaces, full-width delimiters,
      // headings and explicit labels exactly as they appeared in the source.
      const start = link.start + link.raw.indexOf(link.target, 2);
      const end = start + link.target.length;
      const suffix = result.slice(end, link.end - 2);
      const alias = bindId && link.label === undefined ? '|' + (unsafeLabel ? link.target : newTitle) : '';
      result = result.slice(0, start) + (bindId ? noteId : nextTarget) + suffix + alias + result.slice(link.end - 2);
      rewritten += 1;
    }
    return { content: result, rewritten };
  };
}

function renameSearchQueries(oldTitle: string): string[] {
  const target = oldTitle.trim();
  if (!target) return [];
  // Path rows are dynamically resolved, so the old backlink set can
  // already be empty after the title changes. Search both path separators.
  return [
    `[[${target}]]`,
    `[[${target}#`,
    `[[${target}`,
    `[[ ${target}`,
    `【【${target}`,
    `【【 ${target}`,
    `/${target}`,
    `\\${target}`,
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
  let searchAtLimit = false;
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
      if (nodes.length >= RENAME_SYNC_SOURCE_LIMIT) searchAtLimit = true;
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
    truncated: searchAtLimit || sorted.length > RENAME_SYNC_SOURCE_LIMIT,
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

  if (!sources.length) return summary;
  const rewrite = createTargetRewriter({ ...request, oldTitle, newTitle });
  for (const source of sources) {
    if (isContentDirty('note', source.id)) {
      summary.skippedDirtySources += 1;
      continue;
    }
    try {
      const nodeResult = await dstu.get(source.path);
      const node: DstuNode | null = nodeResult.ok ? nodeResult.value : null;
      if (!node || node.id !== source.id || node.type !== 'note' || node.path.startsWith('/_trash')) {
        if (!nodeResult.ok) summary.failedSources += 1;
        continue;
      }
      const contentResult = await dstu.getContent(node.path);
      if (!contentResult.ok || typeof contentResult.value !== 'string') {
        summary.failedSources += 1;
        continue;
      }
      const { content, rewritten } = rewrite(contentResult.value);
      if (rewritten === 0) continue;
      if (isContentDirty('note', source.id)) {
        summary.skippedDirtySources += 1;
        continue;
      }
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

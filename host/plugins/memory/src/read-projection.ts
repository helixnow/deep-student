/**
 * Read-side memory projections: listing, tree rendering, export, Anki document
 * generation, category/profile summaries, and extraction target indexing.
 */
import { isInternalMemoryVfsName, isInternalMemoryVfsNode } from '../../../../contracts/memory-vfs.ts';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  MemoryAnkiDocument, MemoryCategorySummary, MemoryExportItem, MemoryListItem,
  MemoryOperationScope, MemoryProfileSection, MemoryReadOutput,
} from '../api.ts';
import {
  buildFolderPath, createNote, factTexts, findNoteByTitle, getFolder,
  getFolderIdsRecursive, getNote, getNoteContent, getNoteLocation,
  listCategoryNotes, listFoldersByParent, listItemsByFolder, listNoteIdsInFolders,
  updateNote, type MemoryVfsDependencies, type VfsNote,
} from '../repository/vfs.ts';
import { captureTitles } from '../repository/write-guards.ts';
import { decodeCategoryKey, extractMemberIds } from './category-manager.ts';
import type { MemoryConfig } from './config.ts';
import {
  findNoteInRootOrSystemByRootId, findSystemFolderId, isNoteInMemoryRoot,
} from './folder-store.ts';
import {
  PROFILE_NOTE_TITLE, TAG_ARCHIVED, TAG_IMPORTANT, TAG_NEEDS_DEDUP_REVIEW,
  TAG_STALE, extractHits, folderJson, itemJson, localDateStamp,
  memoryPurposeFromTags, memoryTypeFromTags, relativizeFolderPath,
} from './memory-utils.ts';
import {
  SPACES_CONTAINER_TITLE, TAG_SESSION_PREFIX, isNoteReadableInNamespace,
  isVisibleMemoryNote, listVisibleMemoryNotes, normalizeScopedRelativeFolderPath,
  type ResolvedMemoryNamespace,
} from './namespace-scope.ts';

export interface ReadProjectionHost {
  readonly db: SqlExecutor;
  readonly vfsDatabase: DatabaseHandle;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly isScopedView: boolean;
  readonly activeScope: MemoryOperationScope | null | undefined;
  scoped(scope: MemoryOperationScope | null | undefined): ReadProjectionHost;
  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace;
  activeWriteRootId(): string | null;
  resolveFolderId(rootId: string, path: string): string | null;
  inspectWriteFolder(folderPath: string | null | undefined): { id: string | null; pathKey: string };
  ensureSystemFolderId(): string;
  markDisabledBestEffort(resourceId: string, reason: string): void;
}

export function toMemoryListItem(note: VfsNote, folderPath: string): MemoryListItem {
  return {
    id: note.id,
    title: note.title,
    folderPath,
    updatedAt: note.updatedAt,
    hits: extractHits(note.tags),
    isImportant: note.tags.includes(TAG_IMPORTANT),
    isStale: note.tags.includes(TAG_STALE),
    isArchived: note.tags.includes(TAG_ARCHIVED),
    needsDedupReview: note.tags.includes(TAG_NEEDS_DEDUP_REVIEW),
    memoryType: memoryTypeFromTags(note.tags),
    memoryPurpose: memoryPurposeFromTags(note.tags),
  };
}

/** `handlers.rs:249 memory_read` returns `get_note_folder_path` (root title included), not the relative path tools use. */
export function readWithAbsoluteFolderPath(
  host: ReadProjectionHost,
  noteId: string,
): MemoryReadOutput | null {
  const ns = host.resolveReadNamespace();
  const note = getNote(host.deps, host.db, noteId);
  if (note === undefined || !isNoteReadableInNamespace(host.db, note, ns)) return null;
  if (ns.mode === 'unscoped' && (ns.globalRootId === null || !isNoteInMemoryRoot(host.db, noteId, ns.globalRootId))) {
    return null;
  }
  const folderPath = getNoteLocation(host.db, noteId)?.folderPath;
  if (folderPath === undefined || !isVisibleMemoryNote(note, folderPath)) return null;
  return {
    noteId,
    title: note.title,
    folderPath,
    updatedAt: note.updatedAt,
    content: getNoteContent(host.deps, host.db, noteId),
  };
}

export function listMemoryItems(
  host: ReadProjectionHost,
  folderPath: string | null | undefined,
  limit: number,
  offset: number,
): MemoryListItem[] {
  const ns = host.resolveReadNamespace();
  if (ns.status === 'unavailable') return [];

  if (ns.mode === 'unscoped') {
    if (ns.globalRootId === null) return [];
    const rootId = ns.globalRootId;
    let targetId = rootId;
    if (folderPath !== null && folderPath !== undefined && folderPath !== '') {
      const resolved = host.resolveFolderId(rootId, folderPath);
      if (resolved === null) return [];
      targetId = resolved;
    }
    const folderIds = getFolderIdsRecursive(host.db, targetId);
    const rootPath = buildFolderPath(host.db, rootId);
    return listVisibleMemoryNotes(host.db, folderIds)
      .slice(offset, offset + limit)
      .map(({ note, folderPath: itemPath }) => toMemoryListItem(note, relativizeFolderPath(itemPath, rootPath)));
  }

  const candidates = new Map<string, { note: VfsNote; folderPath: string }>();
  const addSubtreeNotes = (
    rootId: string | null,
    allowedFolders: ReadonlySet<string>,
    subPath: string | null | undefined,
  ) => {
    if (rootId === null) return;
    let targetId = rootId;
    if (subPath !== null && subPath !== undefined && subPath !== '') {
      const resolved = host.resolveFolderId(rootId, subPath);
      if (resolved === null) return;
      targetId = resolved;
    }
    const folderIds = getFolderIdsRecursive(host.db, targetId).filter(fid => allowedFolders.has(fid));
    if (folderIds.length === 0) return;
    const rootPath = buildFolderPath(host.db, rootId);
    for (const { note, folderPath: itemPath } of listVisibleMemoryNotes(host.db, folderIds)) {
      candidates.set(note.id, { note, folderPath: relativizeFolderPath(itemPath, rootPath) });
    }
  };

  if (ns.mode === 'global_only') {
    addSubtreeNotes(ns.globalRootId, ns.globalPoolFolderIds, folderPath);
  } else if (ns.mode === 'space_isolated') {
    const normalizedSpacePath = ns.spaceMemoryFolderId !== null
      ? normalizeScopedRelativeFolderPath(folderPath, host.db, ns.spaceMemoryFolderId, host.activeScope)
      : folderPath;
    addSubtreeNotes(ns.spaceMemoryFolderId, ns.spaceSubtreeIds, normalizedSpacePath);
  } else if (ns.mode === 'space_and_global') {
    const normalizedSpacePath = ns.spaceMemoryFolderId !== null
      ? normalizeScopedRelativeFolderPath(folderPath, host.db, ns.spaceMemoryFolderId, host.activeScope)
      : folderPath;
    addSubtreeNotes(ns.spaceMemoryFolderId, ns.spaceSubtreeIds, normalizedSpacePath);
    addSubtreeNotes(ns.globalRootId, ns.globalPoolFolderIds, folderPath);
  }

  const ordered = [...candidates.values()].sort(
    (a, b) => b.note.updatedAt.localeCompare(a.note.updatedAt) || a.note.id.localeCompare(b.note.id),
  );
  return ordered
    .slice(offset, offset + limit)
    .map(entry => toMemoryListItem(entry.note, entry.folderPath));
}

export function getMemoryTree(
  host: ReadProjectionHost,
  userView = false,
): Record<string, unknown> | null {
  const ns = host.resolveReadNamespace();
  if (ns.status === 'unavailable') return null;

  let rootId: string | null = null;
  let allowedFolders: ReadonlySet<string> | null = null;
  if (ns.mode === 'unscoped') {
    rootId = ns.globalRootId;
  } else if (ns.mode === 'global_only') {
    rootId = ns.globalRootId;
    allowedFolders = ns.globalPoolFolderIds;
  } else {
    rootId = ns.spaceMemoryFolderId;
    allowedFolders = ns.spaceSubtreeIds;
  }
  if (rootId === null) return null;
  const rootFolder = getFolder(host.db, rootId);
  if (rootFolder === undefined) return null;
  // The management tree also contains rows beyond the first list page. Do not
  // rely on the renderer having fetched their titles to hide system notes.
  if (userView && isInternalMemoryVfsNode({ path: buildFolderPath(host.db, rootId) })) return null;
  const visibleNoteIds = userView
    ? new Set(listVisibleMemoryNotes(host.db, getFolderIdsRecursive(host.db, rootId)).map(({ note }) => note.id))
    : null;
  const itemsOf = (id: string) => listItemsByFolder(host.db, id)
    .filter(item => visibleNoteIds === null || item.itemType !== 'note' || visibleNoteIds.has(item.itemId))
    .map(itemJson);
  const build = (parentId: string): Record<string, unknown>[] => {
    const children = listFoldersByParent(host.db, parentId).filter(folder => {
      if (userView && isInternalMemoryVfsName(folder.title)) return false;
      if (allowedFolders !== null && !allowedFolders.has(folder.id)) return false;
      if (ns.mode === 'global_only' && parentId === rootId && folder.title === SPACES_CONTAINER_TITLE) return false;
      return true;
    });
    const nodes = children.map(folder => ({
      folder: folderJson(folder),
      children: build(folder.id),
      items: itemsOf(folder.id),
    }));
    return nodes.sort((a, b) =>
      (a.folder as { sortOrder: number }).sortOrder - (b.folder as { sortOrder: number }).sortOrder);
  };
  return { folder: folderJson(rootFolder), children: build(rootId), items: itemsOf(rootId) };
}

export function listShallowMemoryItems(
  host: ReadProjectionHost,
  folderPath: string | null | undefined,
  limit: number,
  offset: number,
): MemoryListItem[] {
  const ns = host.resolveReadNamespace();
  if (ns.status === 'unavailable') return [];
  const rootId = ns.mode === 'unscoped' || ns.mode === 'global_only'
    ? ns.globalRootId
    : ns.spaceMemoryFolderId;
  if (rootId === null) return [];
  const normalizedPath = ns.mode === 'space_isolated' || ns.mode === 'space_and_global'
    ? normalizeScopedRelativeFolderPath(folderPath, host.db, rootId, host.activeScope)
    : folderPath;
  const targetId = normalizedPath === null || normalizedPath === undefined || normalizedPath === ''
    ? rootId
    : host.resolveFolderId(rootId, normalizedPath);
  if (targetId === null) return [];
  if (ns.mode === 'global_only' && !ns.globalPoolFolderIds.has(targetId)) return [];
  const relativePath = relativizeFolderPath(buildFolderPath(host.db, targetId), buildFolderPath(host.db, rootId));
  return listNoteIdsInFolders(host.db, [targetId], limit, offset).flatMap(noteId => {
    const note = getNote(host.deps, host.db, noteId);
    if (note === undefined) return [];
    return [toMemoryListItem(note, relativePath)];
  });
}

export function exportAllMemories(host: ReadProjectionHost): MemoryExportItem[] {
  return listMemoryItems(host, null, 500, 0).map(item => ({
    title: item.title,
    content: getNoteContent(host.deps, host.db, item.id),
    folder: item.folderPath,
    updatedAt: item.updatedAt,
  }));
}

export function listCategorySummariesWithMembers(
  host: ReadProjectionHost,
  scopeOverride?: MemoryOperationScope | null,
): MemoryCategorySummary[] {
  const ns = host.resolveReadNamespace(scopeOverride);
  if (ns.status === 'unavailable') return [];

  const candidateRoots: string[] = [];
  if (ns.mode === 'space_isolated') {
    // Isolated kernel: NEVER read global summaries derived from other/mixed spaces.
    if (ns.spaceMemoryFolderId !== null) candidateRoots.push(ns.spaceMemoryFolderId);
  } else if (ns.mode === 'space_and_global') {
    if (ns.spaceMemoryFolderId !== null) candidateRoots.push(ns.spaceMemoryFolderId);
    if (ns.globalRootId !== null) candidateRoots.push(ns.globalRootId);
  } else {
    if (ns.globalRootId !== null) candidateRoots.push(ns.globalRootId);
  }
  if (candidateRoots.length === 0) return [];

  const folderIds: string[] = [];
  for (const rid of candidateRoots) {
    const systemId = findSystemFolderId(host.db, rid);
    if (systemId !== null) folderIds.push(systemId);
    folderIds.push(rid);
  }
  const seen = new Set<string>();
  const results: MemoryCategorySummary[] = [];
  for (const folderId of folderIds) {
    for (const note of listCategoryNotes(host.db, folderId)) {
      const key = note.title.startsWith('__cat_') && note.title.endsWith('__')
        ? note.title.slice('__cat_'.length, -2)
        : note.title;
      const decoded = decodeCategoryKey(key);
      if (seen.has(decoded)) continue;
      seen.add(decoded);
      const content = getNoteContent(host.deps, host.db, note.id);
      if (content.length > 0) {
        results.push({ category: decoded, content, memberIds: extractMemberIds(note.tags) });
      }
    }
  }
  return results;
}

export function listCategorySummaries(
  host: ReadProjectionHost,
  scopeOverride?: MemoryOperationScope | null,
): MemoryProfileSection[] {
  return listCategorySummariesWithMembers(host, scopeOverride)
    .map(({ category, content }) => ({ category, content }));
}

export function getProfileSummary(
  host: ReadProjectionHost,
  scopeOverride?: MemoryOperationScope | null,
): string | null {
  const ns = host.resolveReadNamespace(scopeOverride);
  if (ns.status === 'unavailable') return null;

  if (ns.mode === 'space_isolated') {
    const spaceNote = findNoteInRootOrSystemByRootId(host.db, ns.spaceMemoryFolderId, PROFILE_NOTE_TITLE);
    if (spaceNote === undefined) return null;
    const content = getNoteContent(host.deps, host.db, spaceNote.id);
    return content.length === 0 ? null : content;
  }
  if (ns.mode === 'space_and_global') {
    const spaceNote = findNoteInRootOrSystemByRootId(host.db, ns.spaceMemoryFolderId, PROFILE_NOTE_TITLE);
    if (spaceNote !== undefined) {
      const spaceContent = getNoteContent(host.deps, host.db, spaceNote.id);
      if (spaceContent.length > 0) return spaceContent;
    }
  }
  const note = findNoteInRootOrSystemByRootId(host.db, ns.globalRootId, PROFILE_NOTE_TITLE);
  if (note === undefined) return null;
  const content = getNoteContent(host.deps, host.db, note.id);
  return content.length === 0 ? null : content;
}

/** Rust `generate_structured_profile` (BTreeMap ordering: folders sorted). */
export function generateStructuredProfile(facts: readonly (readonly [string, string])[]): string {
  const grouped = new Map<string, string[]>();
  for (const [folder, text] of facts) {
    const key = folder === '' ? '其他' : folder;
    const items = grouped.get(key);
    if (items === undefined) grouped.set(key, [text]);
    else items.push(text);
  }
  return [...grouped.keys()].sort()
    .map(key => `## ${key}\n${grouped.get(key)!.map(item => `- ${item}`).join('\n')}`)
    .join('\n\n');
}

export function buildProfileSummary(host: ReadProjectionHost): string | null {
  const allMemories = listMemoryItems(host, null, 15, 0);
  const facts: Array<[string, string]> = [];
  for (const memory of allMemories) {
    if (memory.title.startsWith('__')) continue;
    if (memory.memoryType === 'note') {
      facts.push([memory.folderPath, `[经验笔记] ${memory.title}`]);
      continue;
    }
    if (memory.memoryType === 'study') {
      facts.push([memory.folderPath, `[学习记忆] ${memory.title}`]);
      continue;
    }
    const content = getNoteContent(host.deps, host.db, memory.id);
    facts.push([memory.folderPath, content.length > 0 ? content : memory.title]);
  }
  return facts.length === 0 ? null : generateStructuredProfile(facts);
}

/** Rust `refresh_profile_summary` (structured profile from atomic facts, DB only). */
export function refreshProfileSummary(host: ReadProjectionHost): void {
  const profileContent = buildProfileSummary(host);
  if (profileContent === null) return;
  const systemId = host.ensureSystemFolderId();
  const existing = findNoteByTitle(host.db, systemId, PROFILE_NOTE_TITLE);
  if (existing !== undefined) {
    updateNote(host.deps, host.db, existing.id, { content: profileContent });
    return;
  }
  const note = createNote(host.deps, host.db, {
    title: PROFILE_NOTE_TITLE,
    content: profileContent,
    tags: ['_system'],
  }, systemId);
  host.markDisabledBestEffort(note.resourceId, 'system profile note');
}

export function getProfileSections(host: ReadProjectionHost): MemoryProfileSection[] {
  const rootId = host.config.getRootFolderId();
  if (rootId === null) return [];
  const summaries = listCategorySummaries(host);
  if (summaries.length > 0) return summaries;
  // Direct edits in Notes bypass maintenance. Only refresh the management
  // view of a structured system digest. Legacy root notes can also carry
  // the _system tag, and scoped reads must keep their namespace resolution.
  const systemId = host.isScopedView ? null : findSystemFolderId(host.db, rootId);
  const note = systemId === null ? undefined : findNoteByTitle(host.db, systemId, PROFILE_NOTE_TITLE);
  const saved = note === undefined ? getProfileSummary(host) : getNoteContent(host.deps, host.db, note.id);
  const profile = note?.tags.includes('_system') && saved && /^## [^\n]+\n- /u.test(saved)
    ? buildProfileSummary(host.scoped({ spaceId: null, memoryScope: 'global_only' }))
    : saved || null;
  return profile === null ? [] : [{ category: '画像', content: profile }];
}

export function buildAnkiDocument(
  host: ReadProjectionHost,
  folderPath: string | null | undefined,
  purposeFilter: string | null | undefined,
  limit: number,
): MemoryAnkiDocument {
  const items = listMemoryItems(host, folderPath, Math.min(1000, Math.max(1, limit)), 0);
  const lines: string[] = [];
  let count = 0;
  for (const item of items) {
    if (item.title.startsWith('__')) continue;
    if (purposeFilter !== null && purposeFilter !== undefined && item.memoryPurpose !== purposeFilter) continue;
    const content = getNoteContent(host.deps, host.db, item.id);
    const text = content.length === 0 ? item.title : content;
    lines.push(`## ${item.title}\n\n${text}\n\n---\n`);
    count += 1;
  }
  const documentContent = lines.length === 0 ? ''
    : `# 用户记忆知识卡片\n\n以下是从用户记忆库中提取的 ${count} 条记忆，请为每条生成对应的 Anki 卡片。\n\n${lines.join('\n')}`;
  return {
    documentContent,
    memoryCount: count,
    documentName: `记忆卡片_${localDateStamp(new Date())}`,
  };
}

export function collectExtractionTargets(host: ReadProjectionHost) {
  const ns = host.resolveReadNamespace();
  const root = host.activeWriteRootId();
  if (ns.status !== 'ready' || !root) return [];
  const folders = root === ns.spaceMemoryFolderId ? ns.spaceSubtreeIds : ns.globalPoolFolderIds;
  const path = buildFolderPath(host.db, root);
  const facts = listVisibleMemoryNotes(host.db, [...folders])
    .filter(({ note }) => memoryTypeFromTags(note.tags) === 'fact'
      && !note.tags.includes(TAG_ARCHIVED) && !note.tags.includes(TAG_STALE));
  const text = factTexts(host.db, facts.map(({ note }) => note.id));
  const sessionId = host.activeScope?.sessionId?.trim();
  return facts.map(({ note, folderPath }) => ({
    title: note.title,
    folder: relativizeFolderPath(folderPath, path) || null,
    sameSession: !!sessionId && note.tags.includes(`${TAG_SESSION_PREFIX}${sessionId}`),
    read: () => text.get(note.id) ?? '',
  }));
}

export function captureExtractionEpoch(
  host: ReadProjectionHost,
): (folder: string | null, title: string) => boolean {
  const ns = host.resolveReadNamespace();
  if (ns.status !== 'ready') return () => false;
  const folders = host.activeWriteRootId() === ns.spaceMemoryFolderId ? ns.spaceSubtreeIds : ns.globalPoolFolderIds;
  return captureTitles(host.vfsDatabase, [...folders], path => host.inspectWriteFolder(path).id ?? '');
}

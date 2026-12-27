/** dstu/handlers.rs `dstu_list`, `dstu_list_deleted` and handler_utils/list_helpers.rs. */
import { isInternalMemoryVfsName } from '../../../../contracts/memory-vfs.ts';
import { listKeysWithConn, type ListKey } from '../repository/dstu-list.ts';
import { CommandError } from '../../../kernel/api.ts';
import { rustTrim, utf8ByteLength, compareUtf8 } from '../../../platform/util/portable.ts';
import { parseRfc3339 } from '../../../platform/time/index.ts';
import type { VfsDatabase } from '../api.ts';
import type { DstuNode, DstuNodeType } from './dstu-types.ts';
import {
  DstuListOptions,
  createFolderNode,
  dstuNodeTypeFromString,
  inferDstuResourceType,
  withNodeTimestamps,
} from './dstu-types.ts';
import {
  essayToDstuNode,
  examToDstuNode,
  fileToDstuNode,
  itemTypeToDstuNodeType,
  mindmapToDstuNode,
  noteToDstuNode,
  sessionToDstuNode,
  textbookToDstuNode,
  translationToDstuNode,
} from './node-converters.ts';
import { buildSimpleResourcePath } from './paths.ts';
import type { VfsFolderItem } from './folder-types.ts';
import {
  buildFolderPathWithConn,
  folderExistsWithConn,
  listAllFoldersWithConn,
  listFoldersByParentWithConn,
  listItemsByFolderWithConn,
} from '../repository/folders.ts';
import {
  getCanonicalFolderIdForItemWithConn,
  safeListFolderMountsWithConn,
} from '../repository/study-spaces.ts';
import type { StudySpaceMount } from '../../vfs-repos/api.ts';
import { getResourcePathWithConn } from '../repository/locations.ts';
import {
  getFolderWithConn,
  getListedResourcesWithConn,
  listDeletedEssaySessionsWithConn,
  listDeletedExamsWithConn,
  listDeletedNotesWithConn,
  listDeletedTextbooksWithConn,
  listDeletedTranslationsWithConn,
  listFavoriteItemsWithConn,
  parseStringArray,
  type NoteListLog,
} from '../repository/resources.ts';

export interface DstuListDeps {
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

/** `is_memory_system_hidden_name` (handlers.rs:92-98; `len` is UTF-8 bytes). */
export function isMemorySystemHiddenName(name: string): boolean {
  const trimmed = rustTrim(name);
  return utf8ByteLength(trimmed) > 4 && trimmed.startsWith('__') && trimmed.endsWith('__');
}

/** Rust `String::cmp` is byte-wise over UTF-8. */
function compareRustStrings(left: string, right: string): number {
  return compareUtf8(left, right);
}

export function isFavoriteMetadata(node: DstuNode): boolean {
  if (node.metadata === null || typeof node.metadata !== 'object') return false;
  const metadata = node.metadata as Record<string, unknown>;
  return metadata.isFavorite === true || metadata.favorite === true || metadata.is_favorite === true;
}

function sortNodes(results: DstuNode[], sortBy: string | undefined, sortOrder: string | undefined): void {
  const field = sortBy ?? 'updatedAt';
  const ascending = sortOrder === 'asc';
  results.sort((left, right) => {
    const cmp = field === 'name'
      ? compareRustStrings(left.name, right.name)
      : field === 'createdAt'
        ? left.createdAt - right.createdAt
        : left.updatedAt - right.updatedAt;
    return (ascending ? cmp : -cmp) || compareRustStrings(left.id, right.id);
  });
}

function paginate(results: DstuNode[], limit: number, offset: number): DstuNode[] {
  let page = results;
  if (offset > 0) page = page.slice(offset);
  if (page.length > limit) page = page.slice(0, limit);
  return page;
}

function nodeTypeOfFilter(value: DstuNodeType | null | undefined): DstuNodeType | undefined {
  if (value !== null && value !== undefined && typeof value === 'object') {
    // Generated `de` unions model unit variants as `{ note: null }`.
    const key = Object.keys(value as unknown as Record<string, unknown>)[0];
    return key === undefined ? undefined : dstuNodeTypeFromString(key);
  }
  return typeof value === 'string' ? dstuNodeTypeFromString(value) : undefined;
}

type ListConnection = ReturnType<VfsDatabase['getConnSafe']>;

// Preserve the Rust whitespace/byte rule as well as the Markdown variants
// recognized by Finder. Ordinary notes under a user memory root remain visible.
function hiddenName(name: string): boolean {
  return name.includes('__') && (isMemorySystemHiddenName(name) || isInternalMemoryVfsName(name));
}

function hiddenFolderIds(conn: ListConnection): Set<string> {
  const folders = listAllFoldersWithConn(conn);
  const children = new Map<string, string[]>();
  const hidden = new Set<string>();
  for (const folder of folders) {
    if (hiddenName(folder.title)) hidden.add(folder.id);
    if (folder.parentId) {
      const ids = children.get(folder.parentId) ?? [];
      ids.push(folder.id);
      children.set(folder.parentId, ids);
    }
  }
  // Set iteration includes newly added descendants and terminates on cycles.
  for (const id of hidden) {
    for (const child of children.get(id) ?? []) hidden.add(child);
  }
  return hidden;
}

function requiredNoteTags(options: DstuListOptions): string[] {
  return (options.tags ?? []).map(tag => rustTrim(tag).toLowerCase()).filter(Boolean);
}

function matchesTags(tags: string[], required: string[]): boolean {
  const normalized = new Set(tags.map(tag => rustTrim(tag).toLowerCase()));
  return required.every(tag => normalized.has(tag));
}

type ListItem = Pick<VfsFolderItem, 'itemId' | 'itemType'>;

// A legacy image mount and a file membership can refer to the same files row.
function membershipKey(item: ListItem): string {
  const type = item.itemType === 'image' || item.itemType === 'textbook' ? 'file' : item.itemType;
  return `${type}:${item.itemId}`;
}

function listedNodes(conn: ListConnection, items: readonly ListItem[]) {
  const rows = getListedResourcesWithConn(conn, items);
  return ({ itemId, itemType }: ListItem): DstuNode | undefined => {
    switch (itemType) {
      case 'note': {
        const note = rows.notes.get(itemId);
        return note && noteToDstuNode(note);
      }
      case 'textbook': {
        const book = rows.textbooks.get(itemId);
        return book && textbookToDstuNode(book);
      }
      case 'exam': {
        const exam = rows.exams.get(itemId);
        return exam && examToDstuNode(exam);
      }
      case 'translation': {
        const translation = rows.translations.get(itemId);
        return translation && translationToDstuNode(translation);
      }
      case 'essay': {
        const essay = rows.essays.get(itemId);
        if (essay) return essayToDstuNode(essay);
        const session = rows.sessions.get(itemId);
        return session && sessionToDstuNode(session);
      }
      case 'image':
      case 'file': {
        const file = rows.files.get(itemId);
        return file && fileToDstuNode(file);
      }
      case 'mindmap': {
        const mindmap = rows.mindmaps.get(itemId);
        return mindmap && mindmapToDstuNode(mindmap);
      }
      default:
        return undefined;
    }
  };
}

function listPaths(conn: ListConnection) {
  const paths = new Map<string, string>();
  return (item: ListItem & Pick<ListKey, 'folderId' | 'membershipType'>): string => {
    if (!item.folderId) return item.itemId;
    // The join matches by ID alone. Only reuse a file location when the stored
    // membership agrees with the source ID, including attachment and textbook IDs.
    const sourceType = inferDstuResourceType(item.itemId);
    const note = item.itemType === 'note' && sourceType === 'note';
    const file = item.membershipType === 'file' && sourceType === 'file';
    if (!note && !file) return getResourcePathWithConn(conn, item.itemId);
    const path = paths.get(item.folderId) ?? buildFolderPathWithConn(conn, item.folderId);
    paths.set(item.folderId, path);
    return `${path}/${item.itemId}`;
  };
}

function listByType(
  deps: DstuListDeps,
  type: DstuNodeType,
  options: DstuListOptions,
  unassigned: boolean,
): DstuNode[] {
  const conn = deps.database.getConnSafe();
  const limit = options.limit ?? (unassigned || type === 'mindmap' ? Infinity : options.getLimit());
  if (limit === 0) return [];
  const hidden = unassigned ? new Set<string>() : hiddenFolderIds(conn);
  const required = requiredNoteTags(options);
  const page: ListKey[] = [];
  let skip = options.getOffset();
  for (const key of listKeysWithConn(conn, type, options, unassigned, deps.log)) {
    if (hiddenName(key.name) || (key.folderId && hidden.has(key.folderId))) continue;
    if (required.length && !matchesTags(parseStringArray(key.tags), required)) continue;
    if (skip > 0) {
      skip--;
      continue;
    }
    page.push(key);
    if (page.length >= limit) break;
  }

  const items = page.map(key => ({
    itemType: type, itemId: key.id, folderId: key.folderId, membershipType: key.membershipType,
  }));
  const nodeFor = listedNodes(conn, items);
  const results: DstuNode[] = [];
  const pathFor = listPaths(conn);
  for (const item of items) {
    const node = nodeFor(item);
    if (!node) continue;
    if (!unassigned) node.path = pathFor(item);
    results.push(node);
  }
  return results;
}

export function listResourcesByTypeWithFolderPath(
  deps: DstuListDeps,
  typeFilter: DstuNodeType,
  options: DstuListOptions,
): DstuNode[] {
  return listByType(deps, typeFilter, options, false);
}

function listRoot(deps: DstuListDeps, options: DstuListOptions): DstuNode[] {
  const conn = deps.database.getConnSafe();
  const results: DstuNode[] = [];
  for (const folder of listFoldersByParentWithConn(conn, null)) {
    if (hiddenName(folder.title)) continue;
    results.push(withNodeTimestamps(
      createFolderNode(folder.id, folder.title, folder.title),
      folder.createdAt,
      folder.updatedAt,
    ));
  }

  const items = listItemsByFolderWithConn(conn, null);
  const nodeFor = listedNodes(conn, items);
  for (const item of items) {
    const node = nodeFor(item);
    if (node && !hiddenName(node.name)) results.push(node);
  }

  // Keep the historical root order (folders, explicit members, then unassigned
  // resources by kind). Files are already covered by the textbook query.
  const end = options.limit == null ? Infinity : options.getOffset() + options.limit;
  for (const type of ['note', 'textbook', 'exam', 'translation', 'essay', 'mindmap'] as const) {
    if (results.length >= end) break;
    const section = listByType(deps, type, DstuListOptions.from({ limit: end - results.length }), true);
    for (const node of section) results.push(node);
  }
  return paginate(results, options.limit ?? results.length, options.getOffset());
}

function attachMountMetadata(
  node: DstuNode,
  mount: StudySpaceMount,
  extra: Record<string, unknown>,
): DstuNode {
  const existing =
    node.metadata !== null && typeof node.metadata === 'object' && !Array.isArray(node.metadata)
      ? (node.metadata as Record<string, unknown>)
      : {};
  node.metadata = {
    ...existing,
    ...extra,
    isMounted: true,
    mountId: mount.id,
    mountSpaceId: mount.spaceId,
  };
  return node;
}

function listFolder(deps: DstuListDeps, folderId: string, options: DstuListOptions): DstuNode[] {
  const conn = deps.database.getConnSafe();
  const folder = getFolderWithConn(conn, folderId);
  if (folder === undefined) throw new CommandError('文件夹不存在');
  const folderPath = buildFolderPathWithConn(conn, folderId);
  const typeFilter = nodeTypeOfFilter(options.getTypeFilter());
  const results: DstuNode[] = [];
  const seen = new Set<string>();

  for (const subFolder of listFoldersByParentWithConn(conn, folderId)) {
    seen.add(`folder:${subFolder.id}`);
    if (hiddenName(subFolder.title)) continue;
    results.push(withNodeTimestamps(
      createFolderNode(subFolder.id, `${folderPath}/${subFolder.title}`, subFolder.title),
      subFolder.createdAt,
      subFolder.updatedAt,
    ));
  }

  const items = listItemsByFolderWithConn(conn, folderId);
  const mounts = safeListFolderMountsWithConn(conn, folderId);
  const matchesType = (item: ListItem) =>
    typeFilter === undefined || itemTypeToDstuNodeType(item.itemType) === typeFilter;
  const nodeFor = listedNodes(conn, [...items, ...mounts].filter(matchesType));
  for (const item of items) {
    if (!matchesType(item)) continue;
    seen.add(membershipKey(item));
    const node = nodeFor(item);
    if (node === undefined) continue;
    if (hiddenName(node.name)) continue;
    results.push(node);
  }

  for (const mount of mounts) {
    if (!matchesType(mount)) continue;
    const key = membershipKey(mount);
    if (seen.has(key)) continue;
    seen.add(key);

    if (mount.itemType === 'folder') {
      if (!folderExistsWithConn(conn, mount.itemId)) continue;
      const mountedFolder = getFolderWithConn(conn, mount.itemId);
      if (mountedFolder === undefined || hiddenName(mountedFolder.title)) continue;
      const folderNode = withNodeTimestamps(
        createFolderNode(mountedFolder.id, `${folderPath}/${mountedFolder.title}`, mountedFolder.title),
        mountedFolder.createdAt,
        mountedFolder.updatedAt,
      );
      results.push(
        attachMountMetadata(folderNode, mount, {
          canonicalParentId: mountedFolder.parentId ?? null,
        }),
      );
      continue;
    }

    const node = nodeFor(mount);
    if (node === undefined || hiddenName(node.name)) continue;
    const canonicalFolderId = getCanonicalFolderIdForItemWithConn(conn, mount.itemType, mount.itemId);
    results.push(
      attachMountMetadata(node, mount, {
        canonicalFolderId,
      }),
    );
  }

  return results;
}

/** `dstu_list` (handlers.rs:172-446). `path` is only logged by Rust. */
export function listCommand(
  deps: DstuListDeps,
  options: DstuListOptions | null | undefined,
): DstuNode[] {
  return command(() => {
    const opts = DstuListOptions.from(options ?? undefined);
    const folderId = opts.getFolderId() ?? undefined;
    const isRoot = folderId === undefined
      || folderId === ''
      || folderId === 'root'
      || folderId === 'null';
    const typeFilter = nodeTypeOfFilter(opts.getTypeFilter());

    if (opts.isFavorite === true) {
      const conn = deps.database.getConnSafe();
      const results: DstuNode[] = [];
      const items = listFavoriteItemsWithConn(conn);
      const nodeFor = listedNodes(conn, items);
      const hidden = hiddenFolderIds(conn);
      const pathFor = listPaths(conn);
      const required = requiredNoteTags(opts);
      for (const item of items) {
        if (item.folderId && hidden.has(item.folderId)) continue;
        const node = nodeFor(item);
        if (!node || hiddenName(node.name) || !isFavoriteMetadata(node)) continue;
        if (typeFilter && node.type !== typeFilter) continue;
        if (required.length && !matchesTags((node.metadata as { tags?: string[] }).tags ?? [], required)) continue;
        node.path = pathFor(item);
        results.push(node);
      }
      sortNodes(results, opts.sortBy ?? undefined, opts.sortOrder ?? undefined);
      return paginate(results, opts.limit ?? results.length, opts.getOffset());
    }

    if (isRoot) {
      return typeFilter === undefined
        ? listRoot(deps, opts)
        : listResourcesByTypeWithFolderPath(deps, typeFilter, opts);
    }

    const results = listFolder(deps, folderId, opts);
    sortNodes(results, opts.sortBy ?? undefined, opts.sortOrder ?? undefined);
    return paginate(results, opts.getLimit(), opts.getOffset());
  });
}

function deletedNoteNodes(deps: DstuListDeps, limit: number, offset: number): DstuNode[] {
  const conn = deps.database.getConnSafe();
  return listDeletedNotesWithConn(conn, limit, offset).map(note => ({
    id: note.id,
    sourceId: note.id,
    name: note.title,
    path: buildSimpleResourcePath(note.id),
    type: 'note',
    createdAt: parseRfc3339(note.createdAt)?.millis ?? 0,
    updatedAt: parseRfc3339(note.updatedAt)?.millis ?? 0,
    resourceId: note.resourceId,
    previewType: 'markdown',
    metadata: {
      tags: note.tags,
      is_favorite: note.isFavorite,
      deleted_at: note.deletedAt ?? null,
    },
  }));
}

function deletedTextbookNodes(deps: DstuListDeps, limit: number, offset: number): DstuNode[] {
  const conn = deps.database.getConnSafe();
  return listDeletedTextbooksWithConn(conn, limit, offset).map(textbook => ({
    id: textbook.id,
    sourceId: textbook.id,
    name: textbook.fileName,
    path: buildSimpleResourcePath(textbook.id),
    type: 'textbook',
    size: textbook.size,
    createdAt: parseRfc3339(textbook.createdAt)?.millis ?? 0,
    updatedAt: parseRfc3339(textbook.updatedAt)?.millis ?? 0,
    ...(textbook.resourceId === null || textbook.resourceId === undefined
      ? {}
      : { resourceId: textbook.resourceId }),
    previewType: 'pdf',
    metadata: {
      file_name: textbook.fileName,
      page_count: textbook.pageCount ?? null,
      isFavorite: textbook.isFavorite,
    },
  }));
}

function deletedExamNodes(deps: DstuListDeps, limit: number, offset: number): DstuNode[] {
  const conn = deps.database.getConnSafe();
  return listDeletedExamsWithConn(conn, limit, offset).map(exam => ({
    id: exam.id,
    sourceId: exam.id,
    name: exam.examName ?? '未命名题目集',
    path: buildSimpleResourcePath(exam.id),
    type: 'exam',
    createdAt: parseRfc3339(exam.createdAt)?.millis ?? 0,
    updatedAt: parseRfc3339(exam.updatedAt)?.millis ?? 0,
    resourceId: exam.resourceId ?? `res_${exam.id}`,
    previewType: 'exam',
    metadata: {
      status: exam.status,
      temp_id: exam.tempId,
      linked_mistake_ids: exam.linkedMistakeIds ?? null,
    },
  }));
}

function deletedTranslationNodes(deps: DstuListDeps, limit: number, offset: number): DstuNode[] {
  const conn = deps.database.getConnSafe();
  return listDeletedTranslationsWithConn(conn, limit, offset).map(translation => {
    const createdAt = parseRfc3339(translation.createdAt)?.millis ?? 0;
    return {
      id: translation.id,
      sourceId: translation.id,
      name: `${translation.srcLang} → ${translation.tgtLang}`,
      path: buildSimpleResourcePath(translation.id),
      type: 'translation',
      createdAt,
      updatedAt: createdAt,
      resourceId: translation.resourceId,
      previewType: 'translation',
      metadata: {
        src_lang: translation.srcLang,
        tgt_lang: translation.tgtLang,
        engine: translation.engine ?? null,
        model: translation.model ?? null,
        is_favorite: translation.isFavorite,
        quality_rating: translation.qualityRating ?? null,
      },
    };
  });
}

function deletedEssayNodes(deps: DstuListDeps, limit: number, offset: number): DstuNode[] {
  const conn = deps.database.getConnSafe();
  return listDeletedEssaySessionsWithConn(conn, limit, offset).map(session => {
    const createdAt = parseRfc3339(session.createdAt)?.millis ?? 0;
    return {
      id: session.id,
      sourceId: session.id,
      name: session.title,
      path: buildSimpleResourcePath(session.id),
      type: 'essay',
      createdAt,
      updatedAt: parseRfc3339(session.updatedAt)?.millis ?? 0,
      resourceId: session.id,
      previewType: 'essay',
      metadata: {
        essay_type: session.essayType ?? null,
        grade_level: session.gradeLevel ?? null,
        total_rounds: session.totalRounds,
        latest_score: session.latestScore ?? null,
        is_favorite: session.isFavorite,
        is_session: true,
      },
    };
  });
}

/** `dstu_list_deleted` (handlers.rs:4858-5093). */
export function listDeletedCommand(
  deps: DstuListDeps,
  resourceType: string,
  limit?: number | null,
  offset?: number | null,
): DstuNode[] {
  return command(() => {
    const pageLimit = limit ?? 100;
    const pageOffset = offset ?? 0;
    switch (resourceType) {
      case 'notes': return deletedNoteNodes(deps, pageLimit, pageOffset);
      case 'textbooks': return deletedTextbookNodes(deps, pageLimit, pageOffset);
      case 'exams': return deletedExamNodes(deps, pageLimit, pageOffset);
      case 'translations': return deletedTranslationNodes(deps, pageLimit, pageOffset);
      case 'essays': return deletedEssayNodes(deps, pageLimit, pageOffset);
      default:
        throw new CommandError(
          `Resource type '${resourceType}' does not support list_deleted operation`,
        );
    }
  });
}

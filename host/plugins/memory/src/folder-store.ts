/**
 * Namespace-scoped folder navigation, authorization, and system-folder helpers
 * extracted from `MemoryServiceImpl`.
 */
import type { SqlExecutor, TransactionBehavior } from '../../../platform/storage/api.ts';
import type { MemoryOperationScope } from '../api.ts';
import {
  buildFolderPath, createFolder, findNoteByTitle, getFolder, getFolderIdsRecursive,
  getNote, getNoteLocation, listFoldersByParent, type MemoryVfsDependencies,
  type VfsFolder, type VfsNote,
} from '../repository/vfs.ts';
import { digestFields } from '../repository/write-guards.ts';
import type { MemoryConfig } from './config.ts';
import {
  isNoteWritableInNamespace, normalizeScopedRelativeFolderPath,
  owningNamespaceRootForNote, SPACES_CONTAINER_TITLE,
  type ResolvedMemoryNamespace,
} from './namespace-scope.ts';
import {
  SYSTEM_FOLDER_TITLE, isReservedSystemName, normalizeFolderSegments,
  relativizeFolderPath,
} from './memory-utils.ts';

export interface FolderStoreHost {
  readonly db: SqlExecutor;
  readonly deps: MemoryVfsDependencies;
  readonly config: MemoryConfig;
  readonly activeScope: MemoryOperationScope | null | undefined;
  inOuterTransaction(): boolean;
  runInTransaction<T>(fn: (txHost: FolderStoreHost) => T, behavior?: TransactionBehavior): T;
  rootId(): string;
  resolveReadNamespace(scopeOverride?: MemoryOperationScope | null): ResolvedMemoryNamespace;
}

function rootTitle(host: FolderStoreHost, rootId: string): string | null {
  return getFolder(host.db, rootId)?.title ?? null;
}

/** A path is an untrusted hint. Authorize the actual parent before creating a child. */
export function assertWriteFolder(host: FolderStoreHost, rootId: string, folderId: string): void {
  if (!host.activeScope) return; // explicit, unscoped memory manager
  const ns = host.resolveReadNamespace();
  const scope = host.activeScope;
  const global = rootId === ns.globalRootId && ns.mode !== 'space_isolated' && scope.targetPool !== 'space';
  const space = rootId === ns.spaceMemoryFolderId && ns.mode !== 'global_only' && scope.targetPool !== 'global';
  if (ns.status !== 'ready' || !((global && ns.globalPoolFolderIds.has(folderId))
    || (space && ns.spaceSubtreeIds.has(folderId)))) {
    throw new Error('CONFLICT(memory.fact.folder): 目标目录不在当前可写记忆空间内');
  }
}

export function ensureFolder(host: FolderStoreHost, rootId: string, path: string): string {
  // A path can fail halfway through (e.g. the VFS depth limit). Do not leave
  // the intermediate folders behind or cross an authorization change.
  if (!host.inOuterTransaction() && !host.db.inTransaction) {
    return host.runInTransaction(txHost => ensureFolder(txHost, rootId, path), 'immediate');
  }
  const parts = normalizeFolderSegments(path, rootTitle(host, rootId));
  let parentId = rootId;
  for (const part of parts) {
    const existing = listFoldersByParent(host.db, parentId).find(folder => folder.title.trim() === part);
    if (existing !== undefined) { parentId = existing.id; continue; }
    assertWriteFolder(host, rootId, parentId);
    if (host.activeScope && parentId === rootId && part === SPACES_CONTAINER_TITLE
      && rootId === host.resolveReadNamespace().globalRootId) {
      throw new Error('CONFLICT(memory.fact.folder): 不能在全局记忆中新建空间专用目录');
    }
    parentId = createFolder(host.deps, host.db, part, parentId).id;
  }
  assertWriteFolder(host, rootId, parentId);
  return parentId;
}

export function resolveFolderId(host: FolderStoreHost, rootId: string, path: string): string | null {
  const parts = normalizeFolderSegments(path, rootTitle(host, rootId));
  let current = rootId;
  for (const part of parts) {
    const existing = listFoldersByParent(host.db, current).find(folder => folder.title.trim() === part);
    if (existing === undefined) return null;
    current = existing.id;
  }
  return current;
}

export function validateFolderPath(path: string | null | undefined): void {
  if (path === null || path === undefined) return;
  for (const segment of normalizeFolderSegments(path, null)) {
    if (isReservedSystemName(segment)) {
      throw new Error("Invalid argument 'folder_path': 路径包含系统保留目录（'__*'）");
    }
  }
}

/**
 * Do not provision model-proposed categories during retrieval or inference.
 * An empty target is identified by its normalized path until commit.
 */
export function inspectWriteFolder(
  host: FolderStoreHost,
  folderPath: string | null | undefined,
): { id: string | null; pathKey: string } {
  const rootId = host.rootId();
  const relative = normalizeScopedRelativeFolderPath(folderPath, host.db, rootId, host.activeScope);
  const path = relative || host.config.getDefaultCategory();
  const parts = normalizeFolderSegments(path, rootTitle(host, rootId));
  let id: string | null = rootId;
  for (const part of parts) {
    const next: VfsFolder | undefined = listFoldersByParent(host.db, id).find(f => f.title.trim() === part);
    if (!next) {
      assertWriteFolder(host, rootId, id);
      if (host.config.isAutoCreateSubfolders()) id = null;
      else if (relative) throw new Error('Folder not found: requested memory category');
      else id = rootId;
      break;
    }
    id = next.id;
  }
  if (id !== null) assertWriteFolder(host, rootId, id);
  return { id, pathKey: digestFields([rootId, id === rootId ? [] : parts]) };
}

export function resolveWriteTargetFolderId(
  host: FolderStoreHost,
  folderPath: string | null | undefined,
  strictMissing: boolean,
): string {
  const rootId = host.rootId();
  const relative = normalizeScopedRelativeFolderPath(folderPath, host.db, rootId, host.activeScope);
  const explicit = !!relative;
  const path = relative || host.config.getDefaultCategory();
  if (path.trim() && host.config.isAutoCreateSubfolders()) return ensureFolder(host, rootId, path);
  const found = path.trim() ? resolveFolderId(host, rootId, path) : rootId;
  if (explicit && strictMissing && found === null) throw new Error(`Folder not found: ${folderPath}`);
  assertWriteFolder(host, rootId, found ?? rootId);
  return found ?? rootId;
}

export function isNoteInMemoryRoot(db: SqlExecutor, noteId: string, rootId: string): boolean {
  const location = getNoteLocation(db, noteId);
  if (location === undefined || location.folderId === null) return false;
  if (location.folderId === rootId) return true;
  return getFolderIdsRecursive(db, rootId).includes(location.folderId);
}

export function isNoteWritableInActiveScope(host: FolderStoreHost, noteId: string): boolean {
  const ns = host.resolveReadNamespace();
  if (ns.status === 'unavailable') return false;
  const note = getNote(host.deps, host.db, noteId);
  if (note === undefined) return false;
  return isNoteWritableInNamespace(host.db, note, ns, host.activeScope?.targetPool);
}

export function noteRelativeFolderPath(
  host: FolderStoreHost,
  noteId: string,
  ownerRootId?: string | null,
): string {
  const effectiveRootId = ownerRootId !== undefined
    ? ownerRootId
    : owningNamespaceRootForNote(host.db, noteId, host.resolveReadNamespace());
  if (effectiveRootId === null) return '';
  const rootPath = buildFolderPath(host.db, effectiveRootId);
  return relativizeFolderPath(getNoteLocation(host.db, noteId)?.folderPath ?? '', rootPath);
}

export function findSystemFolderId(db: SqlExecutor, rootId: string): string | null {
  return listFoldersByParent(db, rootId).find(folder => folder.title === SYSTEM_FOLDER_TITLE)?.id ?? null;
}

export function ensureSystemFolderId(host: FolderStoreHost): string {
  const rootId = host.rootId();
  const existing = findSystemFolderId(host.db, rootId);
  if (existing !== null) return existing;
  return createFolder(host.deps, host.db, SYSTEM_FOLDER_TITLE, rootId).id;
}

export function findNoteInRootOrSystemByRootId(
  db: SqlExecutor,
  rootId: string | null,
  title: string,
): VfsNote | undefined {
  if (rootId === null) return undefined;
  const systemId = findSystemFolderId(db, rootId);
  if (systemId !== null) {
    const note = findNoteByTitle(db, systemId, title);
    if (note !== undefined) return note;
  }
  return findNoteByTitle(db, rootId, title);
}

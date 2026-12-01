/**
 * Study Space physical memory namespace resolution, lazy atomic provisioning,
 * and read/write entity authorization (`space_isolated`, `space_and_global`, `global_only`).
 */
import { nanoid } from 'nanoid';
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import type { MemoryIsolationMode, MemoryOperationScope } from '../api.ts';
import {
  bindSpaceMemoryFolder,
  createFolder,
  folderExists,
  getFolder,
  getFolderIdsRecursive,
  getNote,
  getNoteLocation,
  getSpaceMemoryBinding,
  listActiveSpaceMemoryBindings,
  listFoldersByParent,
  listLiveNotesInFolders,
  type MemoryVfsDependencies,
  type VfsNote,
} from '../repository/vfs.ts';
import { isReservedSystemName, normalizeFolderSegments, TAG_ARCHIVED, TAG_IMPORTANT } from './memory-utils.ts';

export const SPACES_CONTAINER_TITLE = 'Spaces';
export const TAG_AUTO_IMPORTANT = '_auto_important';
export const TAG_PINNED = '_pinned';
export const TAG_SPACE_PREFIX = '_space:';
export const TAG_SESSION_PREFIX = '_session:';
export const TAG_MESSAGE_PREFIX = '_msg:';

export interface SpaceGroupLookupResult {
  readonly id: string;
  readonly name: string;
  readonly rootFolderId: string | null;
  readonly isNameUnique: boolean;
}

export type SpaceGroupLookupFn = (spaceId: string) => SpaceGroupLookupResult | null;

export interface ResolvedMemoryNamespace {
  readonly status: 'ready' | 'unavailable';
  readonly reason?: string;
  readonly mode: 'unscoped' | MemoryIsolationMode;
  readonly spaceId: string | null;
  readonly globalRootId: string | null;
  readonly spaceMemoryFolderId: string | null;
  readonly globalPoolFolderIds: ReadonlySet<string>;
  readonly spaceSubtreeIds: ReadonlySet<string>;
  readonly allMemoryFolderIds: ReadonlySet<string>;
  readonly allowExplicitGlobalPinsOnRead: boolean;
}

export function isExplicitGlobalPin(note: Pick<VfsNote, 'isFavorite' | 'tags'>): boolean {
  if (note.isFavorite) return true;
  if (
    note.tags.includes(TAG_PINNED)
    || note.tags.includes('pinned')
    || note.tags.includes('global_pin')
  ) {
    return true;
  }
  if (note.tags.includes(TAG_IMPORTANT) && !note.tags.includes(TAG_AUTO_IMPORTANT)) {
    return true;
  }
  return false;
}

export function sanitizeSpaceFolderLabel(
  rawLabel: string | null | undefined,
  spaceId: string,
): string {
  const cleaned = (rawLabel ?? '')
    .replace(/[/\\\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const suffix = spaceId.replace(/[^A-Za-z0-9_-]/g, '').slice(-6) || 'space';
  if (cleaned === '' || cleaned === '.' || cleaned === '..' || isReservedSystemName(cleaned)) {
    return `Space-${suffix}`;
  }
  return Array.from(cleaned).slice(0, 80).join('');
}

/**
 * Strips a redundant `Spaces/<spaceLabel>/...` prefix when a caller writes into an
 * already-scoped Space memory folder, avoiding `Spaces/Calculus/Spaces/Calculus`.
 */
export function normalizeScopedRelativeFolderPath(
  folderPath: string | null | undefined,
  db: SqlExecutor,
  targetRootId: string,
  scope: MemoryOperationScope | null | undefined,
): string | null | undefined {
  if (folderPath === null || folderPath === undefined || folderPath === '') {
    return folderPath;
  }
  if (!scope || scope.spaceId === null) {
    return folderPath;
  }
  const effectiveMode = scope.memoryScope;
  if (effectiveMode === 'global_only' || scope.targetPool === 'global') {
    return folderPath;
  }
  const segments = normalizeFolderSegments(folderPath, null);
  if (segments.length >= 2 && segments[0]?.toLowerCase() === 'spaces') {
    const targetFolderTitle = getFolder(db, targetRootId)?.title?.trim() ?? '';
    const candidateLabel = segments[1]?.trim() ?? '';
    const contextLabel = scope.contextLabel?.trim() ?? '';
    if (
      candidateLabel !== ''
      && (
        candidateLabel === targetFolderTitle
        || (contextLabel !== '' && candidateLabel === contextLabel)
      )
    ) {
      return segments.slice(2).join('/');
    }
  }
  return folderPath;
}

function unavailableNamespace(
  reason: string,
  scope?: MemoryOperationScope | null,
): ResolvedMemoryNamespace {
  return {
    status: 'unavailable',
    reason,
    mode: scope ? (scope.spaceId === null ? 'global_only' : scope.memoryScope) : 'unscoped',
    spaceId: scope?.spaceId ?? null,
    globalRootId: null,
    spaceMemoryFolderId: null,
    globalPoolFolderIds: new Set(),
    spaceSubtreeIds: new Set(),
    allMemoryFolderIds: new Set(),
    allowExplicitGlobalPinsOnRead: false,
  };
}

function findUnambiguousLegacySpaceFolder(
  db: SqlExecutor,
  globalRootId: string,
  spaceId: string,
  boundFolderIds: ReadonlySet<string>,
  lookupGroup?: SpaceGroupLookupFn,
): string | null {
  if (!lookupGroup) return null;
  const groupInfo = lookupGroup(spaceId);
  if (groupInfo === null || !groupInfo.isNameUnique) {
    return null;
  }
  const expectedTitle = groupInfo.name
    .replace(/[/\\\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (expectedTitle === '' || isReservedSystemName(expectedTitle)) {
    return null;
  }
  const spacesContainer = listFoldersByParent(db, globalRootId)
    .find(folder => folder.title === SPACES_CONTAINER_TITLE);
  if (spacesContainer === undefined) return null;

  const matchingChildren = listFoldersByParent(db, spacesContainer.id)
    .filter(folder => folder.title.trim() === expectedTitle);
  if (matchingChildren.length !== 1) return null;

  const candidate = matchingChildren[0]!;
  if (boundFolderIds.has(candidate.id)) return null;

  // Verify no existing note inside the candidate carries conflicting `_space:<otherId>` provenance.
  const candidateSubtree = getFolderIdsRecursive(db, candidate.id);
  const placedNotes = listLiveNotesInFolders(db, candidateSubtree);
  for (const { note } of placedNotes) {
    for (const tag of note.tags) {
      if (tag.startsWith(TAG_SPACE_PREFIX)) {
        const tagSpaceId = tag.slice(TAG_SPACE_PREFIX.length).trim();
        if (tagSpaceId !== '' && tagSpaceId !== spaceId) {
          return null;
        }
      }
    }
  }
  return candidate.id;
}

export function resolveMemoryNamespaceReadOnly(params: {
  deps: MemoryVfsDependencies;
  db: SqlExecutor;
  configuredGlobalRootId: string | null;
  scope: MemoryOperationScope | null | undefined;
  lookupGroup?: SpaceGroupLookupFn;
}): ResolvedMemoryNamespace {
  const { deps, db, configuredGlobalRootId, scope, lookupGroup } = params;
  if (scope?.unavailable) {
    return unavailableNamespace(scope.unavailableReason ?? 'turn_context_unavailable', scope);
  }

  const globalRootId = configuredGlobalRootId !== null && folderExists(db, configuredGlobalRootId)
    ? configuredGlobalRootId
    : null;

  const bindings = listActiveSpaceMemoryBindings(db);
  const boundRootIds = new Set<string>();
  const allBoundSpaceSubtrees = new Set<string>();
  for (const b of bindings) {
    if (b.memoryFolderId !== null && folderExists(db, b.memoryFolderId)) {
      boundRootIds.add(b.memoryFolderId);
      for (const fid of getFolderIdsRecursive(db, b.memoryFolderId)) {
        allBoundSpaceSubtrees.add(fid);
      }
    }
  }

  const spacesContainerSubtree = new Set<string>();
  if (globalRootId !== null) {
    const spacesContainer = listFoldersByParent(db, globalRootId)
      .find(folder => folder.title === SPACES_CONTAINER_TITLE);
    if (spacesContainer !== undefined) {
      for (const fid of getFolderIdsRecursive(db, spacesContainer.id)) {
        spacesContainerSubtree.add(fid);
      }
    }
  }

  const globalSubtree = globalRootId !== null ? getFolderIdsRecursive(db, globalRootId) : [];
  const globalPoolFolderIds = new Set(
    globalSubtree.filter(fid => !allBoundSpaceSubtrees.has(fid) && !spacesContainerSubtree.has(fid)),
  );
  const allMemoryFolderIds = new Set<string>([...globalSubtree, ...allBoundSpaceSubtrees]);

  if (scope === undefined || scope === null) {
    return {
      status: 'ready',
      mode: 'unscoped',
      spaceId: null,
      globalRootId,
      spaceMemoryFolderId: null,
      globalPoolFolderIds,
      spaceSubtreeIds: new Set(),
      allMemoryFolderIds,
      allowExplicitGlobalPinsOnRead: false,
    };
  }

  const effectiveMode: MemoryIsolationMode = scope.spaceId === null
    ? 'global_only'
    : scope.memoryScope;

  if (effectiveMode === 'global_only') {
    return {
      status: 'ready',
      mode: 'global_only',
      spaceId: scope.spaceId,
      globalRootId,
      spaceMemoryFolderId: null,
      globalPoolFolderIds,
      spaceSubtreeIds: new Set(),
      allMemoryFolderIds,
      allowExplicitGlobalPinsOnRead: false,
    };
  }

  const spaceId = scope.spaceId!.trim();
  if (spaceId === '') {
    return unavailableNamespace('empty_space_id', scope);
  }

  const binding = getSpaceMemoryBinding(deps, db, spaceId);
  if (binding !== null && binding.memoryFolderId !== null) {
    if (!folderExists(db, binding.memoryFolderId)) {
      return unavailableNamespace('deleted_memory_folder_binding', scope);
    }
    if (
      scope.namespaceFolderId !== undefined
      && scope.namespaceFolderId !== null
      && scope.namespaceFolderId !== ''
      && scope.namespaceFolderId !== binding.memoryFolderId
    ) {
      return unavailableNamespace('mismatched_memory_folder_binding', scope);
    }
    const spaceSubtreeIds = new Set(getFolderIdsRecursive(db, binding.memoryFolderId));
    for (const fid of spaceSubtreeIds) allMemoryFolderIds.add(fid);
    return {
      status: 'ready',
      mode: effectiveMode,
      spaceId,
      globalRootId,
      spaceMemoryFolderId: binding.memoryFolderId,
      globalPoolFolderIds,
      spaceSubtreeIds,
      allMemoryFolderIds,
      allowExplicitGlobalPinsOnRead: effectiveMode === 'space_isolated',
    };
  }

  if (
    scope.namespaceFolderId !== undefined
    && scope.namespaceFolderId !== null
    && scope.namespaceFolderId !== ''
  ) {
    if (!folderExists(db, scope.namespaceFolderId)) {
      return unavailableNamespace('deleted_explicit_namespace_folder', scope);
    }
    // Ensure no OTHER space owns this folder.
    const conflictingOwner = bindings.find(
      b => b.memoryFolderId === scope.namespaceFolderId && b.spaceId !== spaceId,
    );
    if (conflictingOwner !== undefined) {
      return unavailableNamespace('conflicting_namespace_folder_owner', scope);
    }
    const spaceSubtreeIds = new Set(getFolderIdsRecursive(db, scope.namespaceFolderId));
    for (const fid of spaceSubtreeIds) allMemoryFolderIds.add(fid);
    return {
      status: 'ready',
      mode: effectiveMode,
      spaceId,
      globalRootId,
      spaceMemoryFolderId: scope.namespaceFolderId,
      globalPoolFolderIds,
      spaceSubtreeIds,
      allMemoryFolderIds,
      allowExplicitGlobalPinsOnRead: effectiveMode === 'space_isolated',
    };
  }

  // Space has no bound memory folder yet — check unambiguous legacy `Spaces/<name>` without creating anything.
  const legacyFolderId = globalRootId !== null
    ? findUnambiguousLegacySpaceFolder(db, globalRootId, spaceId, boundRootIds, lookupGroup)
    : null;
  const spaceSubtreeIds = legacyFolderId !== null
    ? new Set(getFolderIdsRecursive(db, legacyFolderId))
    : new Set<string>();

  return {
    status: 'ready',
    mode: effectiveMode,
    spaceId,
    globalRootId,
    spaceMemoryFolderId: legacyFolderId,
    globalPoolFolderIds,
    spaceSubtreeIds,
    allMemoryFolderIds,
    allowExplicitGlobalPinsOnRead: effectiveMode === 'space_isolated',
  };
}

/**
 * Resolves (and lazily provisions + atomically binds on first write) the root folder ID
 * of the target memory namespace for a write operation.
 */
export function provisionWriteNamespaceRoot(params: {
  deps: MemoryVfsDependencies;
  db: DatabaseHandle;
  vfsDatabase: DatabaseHandle;
  inOuterTransaction: boolean;
  getOrCreateGlobalRoot: (conn?: SqlExecutor) => string;
  scope: MemoryOperationScope | null | undefined;
  lookupGroup?: SpaceGroupLookupFn;
}): string {
  const {
    deps,
    db,
    vfsDatabase,
    inOuterTransaction,
    getOrCreateGlobalRoot,
    scope,
    lookupGroup,
  } = params;

  if (scope?.unavailable) {
    throw new Error(`Memory namespace unavailable: ${scope.unavailableReason ?? 'unavailable'}`);
  }
  if (scope === undefined || scope === null) {
    return getOrCreateGlobalRoot();
  }
  const effectiveMode: MemoryIsolationMode = scope.spaceId === null
    ? 'global_only'
    : scope.memoryScope;

  if (effectiveMode === 'global_only') {
    return getOrCreateGlobalRoot();
  }
  if (effectiveMode === 'space_and_global' && scope.targetPool === 'global') {
    return getOrCreateGlobalRoot();
  }

  const spaceId = scope.spaceId!.trim();
  if (spaceId === '') {
    throw new Error('Memory namespace unavailable: empty spaceId');
  }

  const bindOrCreateInTx = (tx: SqlExecutor): string => {
    const globalRootId = getOrCreateGlobalRoot(tx);
    const currentBinding = getSpaceMemoryBinding(deps, tx, spaceId);
    if (currentBinding !== null && currentBinding.memoryFolderId !== null) {
      if (!folderExists(tx, currentBinding.memoryFolderId)) {
        throw new Error(
          `Memory namespace unavailable: bound memory_folder_id '${currentBinding.memoryFolderId}' was deleted`,
        );
      }
      if (
        scope.namespaceFolderId !== undefined
        && scope.namespaceFolderId !== null
        && scope.namespaceFolderId !== ''
        && scope.namespaceFolderId !== currentBinding.memoryFolderId
      ) {
        throw new Error(
          `Memory namespace unavailable: mismatched memory_folder_id for space '${spaceId}'`,
        );
      }
      return currentBinding.memoryFolderId;
    }

    const groupInfo = lookupGroup ? lookupGroup(spaceId) : null;
    const rootFolderId = currentBinding?.rootFolderId
      ?? scope.rootFolderId
      ?? groupInfo?.rootFolderId
      ?? null;
    if (rootFolderId === null || rootFolderId.trim() === '' || !folderExists(tx, rootFolderId)) {
      throw new Error(
        `Memory namespace unavailable: Study Space '${spaceId}' has no valid root_folder_id`,
      );
    }

    if (
      scope.namespaceFolderId !== undefined
      && scope.namespaceFolderId !== null
      && scope.namespaceFolderId !== ''
    ) {
      if (!folderExists(tx, scope.namespaceFolderId)) {
        throw new Error(
          `Memory namespace unavailable: explicit namespaceFolderId '${scope.namespaceFolderId}' not found`,
        );
      }
      return bindSpaceMemoryFolder(deps, tx, {
        spaceId,
        rootFolderId,
        memoryFolderId: scope.namespaceFolderId,
        memoryScope: effectiveMode,
      });
    }

    const boundRootIds = new Set(
      listActiveSpaceMemoryBindings(tx)
        .map(b => b.memoryFolderId)
        .filter((id): id is string => id !== null),
    );
    const legacyFolderId = findUnambiguousLegacySpaceFolder(
      tx,
      globalRootId,
      spaceId,
      boundRootIds,
      lookupGroup,
    );
    if (legacyFolderId !== null) {
      return bindSpaceMemoryFolder(deps, tx, {
        spaceId,
        rootFolderId,
        memoryFolderId: legacyFolderId,
        memoryScope: effectiveMode,
      });
    }

    const existingSpacesContainer = listFoldersByParent(tx, globalRootId)
      .find(folder => folder.title === SPACES_CONTAINER_TITLE);
    const spacesContainerId = existingSpacesContainer !== undefined
      ? existingSpacesContainer.id
      : createFolder(deps, tx, SPACES_CONTAINER_TITLE, globalRootId).id;

    const baseLabel = sanitizeSpaceFolderLabel(
      scope.contextLabel ?? groupInfo?.name ?? null,
      spaceId,
    );
    const siblingTitles = new Set(
      listFoldersByParent(tx, spacesContainerId).map(folder => folder.title),
    );
    const suffix = spaceId.replace(/[^A-Za-z0-9_-]/g, '').slice(-6) || nanoid(4);
    let uniqueTitle = baseLabel;
    if (siblingTitles.has(uniqueTitle)) {
      uniqueTitle = `${baseLabel} (${suffix})`;
    }
    if (siblingTitles.has(uniqueTitle)) {
      uniqueTitle = `${baseLabel} (${nanoid(6)})`;
    }

    const created = createFolder(deps, tx, uniqueTitle, spacesContainerId);
    return bindSpaceMemoryFolder(deps, tx, {
      spaceId,
      rootFolderId,
      memoryFolderId: created.id,
      memoryScope: effectiveMode,
    });
  };

  if (inOuterTransaction) {
    return bindOrCreateInTx(db);
  }
  return vfsDatabase.transaction(tx => bindOrCreateInTx(tx), { behavior: 'immediate' });
}

export function isNoteReadableInNamespace(
  db: SqlExecutor,
  note: VfsNote,
  ns: ResolvedMemoryNamespace,
): boolean {
  if (ns.status === 'unavailable') return false;
  const loc = getNoteLocation(db, note.id);
  if (loc === undefined || loc.folderId === null) return false;
  switch (ns.mode) {
    case 'unscoped':
      return ns.allMemoryFolderIds.has(loc.folderId);
    case 'global_only':
      return ns.globalPoolFolderIds.has(loc.folderId);
    case 'space_and_global':
      return ns.spaceSubtreeIds.has(loc.folderId) || ns.globalPoolFolderIds.has(loc.folderId);
    case 'space_isolated':
      if (ns.spaceSubtreeIds.has(loc.folderId)) return true;
      if (
        ns.allowExplicitGlobalPinsOnRead
        && ns.globalPoolFolderIds.has(loc.folderId)
        && !note.title.startsWith('__')
        && isExplicitGlobalPin(note)
      ) {
        return true;
      }
      return false;
  }
}

export function isNoteWritableInNamespace(
  db: SqlExecutor,
  note: VfsNote,
  ns: ResolvedMemoryNamespace,
  targetPool?: 'default' | 'space' | 'global',
): boolean {
  if (ns.status === 'unavailable') return false;
  const loc = getNoteLocation(db, note.id);
  if (loc === undefined || loc.folderId === null) return false;
  switch (ns.mode) {
    case 'unscoped':
      return ns.allMemoryFolderIds.has(loc.folderId);
    case 'global_only':
      return ns.globalPoolFolderIds.has(loc.folderId);
    case 'space_isolated':
      return ns.spaceSubtreeIds.has(loc.folderId);
    case 'space_and_global':
      if (targetPool === 'global') return ns.globalPoolFolderIds.has(loc.folderId);
      if (targetPool === 'space') return ns.spaceSubtreeIds.has(loc.folderId);
      return ns.spaceSubtreeIds.has(loc.folderId) || ns.globalPoolFolderIds.has(loc.folderId);
  }
}

export function owningNamespaceRootForNote(
  db: SqlExecutor,
  noteId: string,
  ns: ResolvedMemoryNamespace,
): string | null {
  const loc = getNoteLocation(db, noteId);
  if (loc === undefined || loc.folderId === null) return null;
  if (ns.spaceMemoryFolderId !== null && ns.spaceSubtreeIds.has(loc.folderId)) {
    return ns.spaceMemoryFolderId;
  }
  if (ns.globalRootId !== null && ns.globalPoolFolderIds.has(loc.folderId)) {
    return ns.globalRootId;
  }
  return ns.globalRootId ?? ns.spaceMemoryFolderId;
}

export function ensureNoteReadableInNamespace(
  deps: MemoryVfsDependencies,
  db: SqlExecutor,
  noteId: string,
  ns: ResolvedMemoryNamespace,
): VfsNote {
  if (ns.status === 'unavailable') {
    throw new Error(`MemoryNote not found: ${noteId}`);
  }
  const note = getNote(deps, db, noteId);
  if (note === undefined) throw new Error(`Note not found: ${noteId}`);
  if (!isNoteReadableInNamespace(db, note, ns)) {
    throw new Error(`MemoryNote not found: ${noteId}`);
  }
  return note;
}

export function ensureNoteWritableInNamespace(
  deps: MemoryVfsDependencies,
  db: SqlExecutor,
  noteId: string,
  ns: ResolvedMemoryNamespace,
  targetPool?: 'default' | 'space' | 'global',
): VfsNote {
  if (ns.status === 'unavailable') {
    throw new Error(`Memory namespace unavailable: ${ns.reason ?? 'unavailable'}`);
  }
  const note = getNote(deps, db, noteId);
  if (note === undefined) throw new Error(`Note not found: ${noteId}`);
  if (!isNoteWritableInNamespace(db, note, ns, targetPool)) {
    throw new Error(`MemoryNote not found: ${noteId}`);
  }
  return note;
}

/**
 * Collects all eligible live memory notes for search/list in `ns` BEFORE top-K,
 * compression, reranking, or LLM calls. Never creates folders.
 */
export function collectEligibleSearchNotes(
  db: SqlExecutor,
  ns: ResolvedMemoryNamespace,
  purpose: 'user_retrieval' | 'internal_dedup',
  targetPool?: 'default' | 'space' | 'global',
): Map<string, { note: VfsNote; folderId: string; namespaceRootId: string }> {
  const out = new Map<string, { note: VfsNote; folderId: string; namespaceRootId: string }>();
  if (ns.status === 'unavailable') return out;

  const addFromFolders = (
    folderIds: Iterable<string>,
    namespaceRootId: string | null,
    predicate?: (note: VfsNote) => boolean,
  ) => {
    if (namespaceRootId === null) return;
    const placed = listLiveNotesInFolders(db, [...folderIds], { excludeSystemNotes: true });
    for (const { note, folderId } of placed) {
      if (note.tags.includes(TAG_ARCHIVED)) continue;
      if (predicate && !predicate(note)) continue;
      out.set(note.id, { note, folderId, namespaceRootId });
    }
  };

  switch (ns.mode) {
    case 'unscoped':
      addFromFolders(ns.allMemoryFolderIds, ns.globalRootId);
      break;
    case 'global_only':
      addFromFolders(ns.globalPoolFolderIds, ns.globalRootId);
      break;
    case 'space_and_global':
      if (purpose === 'internal_dedup') {
        if (targetPool === 'global') {
          addFromFolders(ns.globalPoolFolderIds, ns.globalRootId);
        } else {
          addFromFolders(ns.spaceSubtreeIds, ns.spaceMemoryFolderId);
        }
      } else {
        addFromFolders(ns.spaceSubtreeIds, ns.spaceMemoryFolderId);
        addFromFolders(ns.globalPoolFolderIds, ns.globalRootId);
      }
      break;
    case 'space_isolated':
      addFromFolders(ns.spaceSubtreeIds, ns.spaceMemoryFolderId);
      if (purpose === 'user_retrieval' && ns.allowExplicitGlobalPinsOnRead) {
        addFromFolders(ns.globalPoolFolderIds, ns.globalRootId, isExplicitGlobalPin);
      }
      break;
  }

  return out;
}

/**
 * Turn-admission session scope resolution (`loadSessionRagScope` + `resolveTurnStudyContext`).
 *
 * Resolves the sending session's Study Space, root folder, workspace, runtime root,
 * persisted folder selection, and memory isolation policy once per turn.
 * Distinguishes ungrouped Inbox sessions from unavailable/deleted/corrupt state.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { RuntimeRootsService } from '../../agent-workspace/api.ts';
import type { FolderRepository, StudySpaceProfile, StudySpaceRepository } from '../../vfs-repos/api.ts';
import type {
  ChatSession,
  ChatV2Database,
  InspectedSpaceGroup,
  MemoryIsolationScope,
  SessionGroup,
  StudyContextResolution,
} from '../api.ts';
import { firstPinnedFolderIdFromList, getGroup, listGroups } from '../repository/groups.ts';
import { loadBackendRagScope } from '../repository/session-state.ts';
import { getSession } from '../repository/sessions.ts';

export interface StudyContextResolverDeps {
  vfsDatabase?: () => { getConnSafe(): SqlExecutor } | null | undefined;
  folders?: () => Pick<FolderRepository, 'folderExists' | 'getFolder' | 'getFolderIdsRecursive' | 'buildFolderPath'> | null | undefined;
  studySpaces?: () => Pick<StudySpaceRepository, 'getProfile' | 'resolveMountScopeForFolders'> | null | undefined;
  runtimeRoots?: () => Pick<RuntimeRootsService, 'rootById'> | null | undefined;
}

export function inspectSpaceGroupInDb(
  database: ChatV2Database,
  spaceId: string,
): InspectedSpaceGroup | null {
  const trimmed = spaceId.trim();
  if (trimmed === '') return null;
  try {
    const conn = database.getConnSafe();
    const group = getGroup(conn, trimmed);
    if (group === null || group.persistStatus === 'deleted') {
      return null;
    }
    const allGroups = listGroups(conn, null, null).filter(item => item.persistStatus !== 'deleted');
    const normalizedName = group.name.trim();
    const sameNameCount = allGroups.filter(item => item.name.trim() === normalizedName).length;
    const explicitRoot = typeof group.rootFolderId === 'string' && group.rootFolderId.trim() !== ''
      ? group.rootFolderId.trim()
      : null;
    const rootFolderId = explicitRoot ?? (
      group.rootFolderId === null
        ? null
        : firstPinnedFolderIdFromList(group.pinnedResourceIds ?? [])
    );
    return {
      id: group.id,
      name: group.name,
      rootFolderId,
      isNameUnique: normalizedName !== '' && sameNameCount === 1,
    };
  } catch {
    return null;
  }
}

export function loadSessionRagScope(database: ChatV2Database, sessionId: string): string[] | null {
  try {
    return loadBackendRagScope(database.getConnSafe(), sessionId);
  } catch {
    return null;
  }
}

function extractSessionWorkspaceId(session: ChatSession): string | null {
  const meta = session.metadata;
  if (meta !== null && typeof meta === 'object' && !Array.isArray(meta)) {
    const raw = (meta as Record<string, unknown>).workspace_id;
    if (typeof raw === 'string' && raw.trim() !== '') {
      return raw.trim();
    }
  }
  return null;
}

function normalizeMemoryScope(raw: string | null | undefined): MemoryIsolationScope {
  if (raw === 'space_isolated' || raw === 'space_and_global' || raw === 'global_only') {
    return raw;
  }
  return 'space_and_global';
}

function basenameOfPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/[\\/]+$/, '').trim();
  if (normalized === '') return null;
  const lastSep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  const base = (lastSep >= 0 ? normalized.slice(lastSep + 1) : normalized).trim();
  return base === '' ? null : base;
}

export function resolveTurnStudyContext(
  database: ChatV2Database,
  sessionId: string,
  deps?: StudyContextResolverDeps,
): StudyContextResolution {
  const trimmedSessionId = sessionId.trim();
  if (trimmedSessionId === '') {
    return { kind: 'unavailable', reason: 'empty_session_id' };
  }

  let conn: SqlExecutor;
  try {
    conn = database.getConnSafe();
  } catch {
    return { kind: 'unavailable', reason: 'chat_v2_db_unavailable' };
  }

  let session: ChatSession | null;
  let ragScope: string[] | null;
  try {
    session = getSession(conn, trimmedSessionId);
    ragScope = loadBackendRagScope(conn, trimmedSessionId);
  } catch {
    return { kind: 'unavailable', reason: 'session_read_failed' };
  }

  if (session === null) {
    return { kind: 'unavailable', reason: 'session_not_found' };
  }
  if (session.persistStatus === 'deleted') {
    return { kind: 'unavailable', reason: 'session_deleted' };
  }

  const sessionWorkspaceId = extractSessionWorkspaceId(session);
  const groupId = typeof session.groupId === 'string' && session.groupId.trim() !== ''
    ? session.groupId.trim()
    : null;

  // 1. Known ungrouped session -> Inbox (`spaceId: null`, `memoryScope: 'global_only'`)
  if (groupId === null) {
    if (ragScope === null) {
      return {
        kind: 'resolved',
        value: {
          sessionId: trimmedSessionId,
          spaceId: null,
          workspaceId: sessionWorkspaceId,
          runtimeRootId: null,
          rootFolderId: null,
          folderIds: [],
          spaceRootFolderPath: null,
          contextLabel: null,
          memoryScope: 'global_only',
          memoryFolderId: null,
          kbRestricted: false,
          mountedResourceIds: [],
        },
      };
    }

    const vfsDatabase = deps?.vfsDatabase?.();
    const folders = deps?.folders?.();
    const studySpaces = deps?.studySpaces?.();
    if (!vfsDatabase || !folders) {
      return { kind: 'unavailable', reason: 'vfs_services_unavailable' };
    }
    let vfsConn: SqlExecutor;
    try {
      vfsConn = vfsDatabase.getConnSafe();
    } catch {
      return { kind: 'unavailable', reason: 'vfs_db_unavailable' };
    }

    try {
      const liveSelected = ragScope.filter(id => folders.folderExists(vfsConn, id));
      const selectedFolderTitle = liveSelected.length > 0
        ? (folders.getFolder(vfsConn, liveSelected[0]!)?.title?.trim() || null)
        : null;
      const subtree = new Set<string>();
      for (const id of liveSelected) {
        for (const childId of folders.getFolderIdsRecursive(vfsConn, id)) {
          subtree.add(childId);
        }
      }
      const baseIds = [...subtree];
      const expanded = studySpaces
        ? studySpaces.resolveMountScopeForFolders(vfsConn, baseIds)
        : { effectiveFolderIds: baseIds, mountedResourceIds: [] };
      return {
        kind: 'resolved',
        value: {
          sessionId: trimmedSessionId,
          spaceId: null,
          workspaceId: sessionWorkspaceId,
          runtimeRootId: null,
          rootFolderId: null,
          folderIds: [...new Set(expanded.effectiveFolderIds)].sort(),
          spaceRootFolderPath: null,
          contextLabel: selectedFolderTitle,
          memoryScope: 'global_only',
          memoryFolderId: null,
          kbRestricted: true,
          mountedResourceIds: [...new Set(expanded.mountedResourceIds)].sort(),
        },
      };
    } catch {
      return { kind: 'unavailable', reason: 'rag_scope_expansion_failed' };
    }
  }

  // 2. Grouped / Study Space session
  let group: SessionGroup | null;
  try {
    group = getGroup(conn, groupId);
  } catch {
    return { kind: 'unavailable', reason: 'group_read_failed' };
  }
  if (group === null) {
    return { kind: 'unavailable', reason: 'group_not_found' };
  }
  if (group.persistStatus === 'deleted') {
    return { kind: 'unavailable', reason: 'group_deleted' };
  }

  const workspaceId = (typeof group.workspaceId === 'string' && group.workspaceId.trim() !== ''
    ? group.workspaceId.trim()
    : null) ?? sessionWorkspaceId;

  let runtimeRootId: string | null = null;
  let boundProjectLabel: string | null = null;
  const candidateRuntimeRootId = typeof group.defaultRuntimeRootId === 'string'
    ? group.defaultRuntimeRootId.trim()
    : '';
  if (candidateRuntimeRootId !== '') {
    const roots = deps?.runtimeRoots?.();
    if (roots) {
      try {
        const resolved = roots.rootById(candidateRuntimeRootId, { session_id: trimmedSessionId });
        if (resolved && typeof resolved.path === 'string' && resolved.path.trim() !== '') {
          runtimeRootId = typeof resolved.id === 'string' && resolved.id.trim() !== ''
            ? resolved.id.trim()
            : candidateRuntimeRootId;
          boundProjectLabel = basenameOfPath(resolved.path);
        }
      } catch {
        runtimeRootId = null;
      }
    }
  }

  const vfsDatabase = deps?.vfsDatabase?.();
  const folders = deps?.folders?.();
  const studySpaces = deps?.studySpaces?.();
  if (!vfsDatabase || !folders || !studySpaces) {
    return { kind: 'unavailable', reason: 'vfs_services_unavailable' };
  }

  let vfsConn: SqlExecutor;
  try {
    vfsConn = vfsDatabase.getConnSafe();
  } catch {
    return { kind: 'unavailable', reason: 'vfs_db_unavailable' };
  }

  let profile: StudySpaceProfile | null;
  try {
    profile = studySpaces.getProfile(vfsConn, groupId);
  } catch {
    return { kind: 'unavailable', reason: 'space_profile_read_failed' };
  }

  const memoryScope = normalizeMemoryScope(profile?.memoryScope);

  let memoryFolderId: string | null = null;
  if (profile?.memoryFolderId != null && profile.memoryFolderId.trim() !== '') {
    const candidateFolderId = profile.memoryFolderId.trim();
    let validBinding = false;
    try {
      validBinding = candidateFolderId !== 'fld_inbox' && folders.folderExists(vfsConn, candidateFolderId);
    } catch {
      return { kind: 'unavailable', reason: 'memory_folder_check_failed' };
    }
    if (!validBinding) {
      return { kind: 'unavailable', reason: 'invalid_memory_folder_binding' };
    }
    memoryFolderId = candidateFolderId;
  }

  const rawRootFolderId =
    (profile?.rootFolderId && profile.rootFolderId.trim() !== '' ? profile.rootFolderId.trim() : null)
    ?? (group.rootFolderId && group.rootFolderId.trim() !== '' ? group.rootFolderId.trim() : null)
    ?? firstPinnedFolderIdFromList(group.pinnedResourceIds);

  let rootFolderId: string | null = null;
  let spaceRootFolderPath: string | null = null;
  let allowedSpaceFolders: string[] = [];
  let mountedResourceIds: string[] = [];
  let kbRestricted = true;

  if (rawRootFolderId !== null) {
    let exists = false;
    try {
      exists = rawRootFolderId !== 'fld_inbox' && folders.folderExists(vfsConn, rawRootFolderId);
    } catch {
      return { kind: 'unavailable', reason: 'space_root_check_failed' };
    }
    if (!exists) {
      return { kind: 'unavailable', reason: 'deleted_space_root' };
    }
    if (memoryFolderId !== null && memoryFolderId === rawRootFolderId) {
      return { kind: 'unavailable', reason: 'invalid_memory_folder_binding' };
    }
    rootFolderId = rawRootFolderId;
    try {
      spaceRootFolderPath = folders.buildFolderPath(vfsConn, rootFolderId);
      const subtree = folders.getFolderIdsRecursive(vfsConn, rootFolderId);
      const expanded = studySpaces.resolveMountScopeForFolders(vfsConn, subtree);
      allowedSpaceFolders = expanded.effectiveFolderIds;
      mountedResourceIds = expanded.mountedResourceIds;
    } catch {
      return { kind: 'unavailable', reason: 'space_scope_expansion_failed' };
    }
  } else if (memoryScope === 'space_isolated' || profile !== null) {
    return { kind: 'unavailable', reason: 'unresolved_isolated_root' };
  } else {
    kbRestricted = ragScope !== null;
  }

  let folderIds: string[];
  let selectedFolderTitle: string | null = null;
  if (ragScope !== null) {
    kbRestricted = true;
    try {
      const liveSelected = ragScope.filter(id => folders.folderExists(vfsConn, id));
      if (liveSelected.length > 0) {
        selectedFolderTitle = folders.getFolder(vfsConn, liveSelected[0]!)?.title?.trim() || null;
      }
      const subtree = new Set<string>();
      for (const id of liveSelected) {
        for (const childId of folders.getFolderIdsRecursive(vfsConn, id)) {
          subtree.add(childId);
        }
      }
      const expanded = studySpaces.resolveMountScopeForFolders(vfsConn, [...subtree]);
      if (rootFolderId !== null) {
        const allowedSet = new Set(allowedSpaceFolders);
        folderIds = expanded.effectiveFolderIds.filter(id => allowedSet.has(id)).sort();
        const allowedMountedRes = new Set(mountedResourceIds);
        mountedResourceIds = expanded.mountedResourceIds.filter(id => allowedMountedRes.has(id)).sort();
      } else {
        folderIds = [...new Set(expanded.effectiveFolderIds)].sort();
        mountedResourceIds = [...new Set(expanded.mountedResourceIds)].sort();
      }
    } catch {
      return { kind: 'unavailable', reason: 'rag_scope_expansion_failed' };
    }
  } else {
    folderIds = [...new Set(allowedSpaceFolders)].sort();
    mountedResourceIds = [...new Set(mountedResourceIds)].sort();
  }

  const groupName = typeof group.name === 'string' && group.name.trim() !== '' ? group.name.trim() : null;
  const contextLabel = groupName ?? selectedFolderTitle ?? boundProjectLabel ?? null;

  return {
    kind: 'resolved',
    value: {
      sessionId: trimmedSessionId,
      spaceId: groupId,
      workspaceId,
      runtimeRootId,
      rootFolderId,
      folderIds,
      spaceRootFolderPath,
      contextLabel,
      memoryScope,
      memoryFolderId,
      kbRestricted,
      mountedResourceIds,
    },
  };
}

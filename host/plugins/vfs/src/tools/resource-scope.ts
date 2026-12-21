/**
 * Unconditional system/memory subtree exclusion and TurnStudyContext scope enforcement
 * for `BuiltinResourceExecutor` (`resource_list`, `resource_search`, `resource_read`, `folder_list`).
 *
 * Portable: zero Node native runtime imports and zero inline SQL (`repository/resource-scope.ts`).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim, utf8ByteLength } from '../../../../platform/util/portable.ts';
import type { ChatRetrievalScope, ChatSessionService, ExecutionContext, StudyContextResolution, TurnStudyContext } from '../../../chat/api.ts';
import type { VfsReposService } from '../../../vfs-repos/api.ts';
import type { DstuNode } from '../dstu-types.ts';
import { fileToDstuNode } from '../node-converters.ts';
import { getFileWithConn } from '../../repository/resources.ts';
import {
  inspectDstuEntityAnyStateWithConn,
  inspectReadEntityWithConn,
  loadEssaySessionFolderIdsMapWithConn,
  loadExcludedSystemAndMemoryFolderIdsWithConn,
  loadItemFolderIdsMapIncludingDeletedWithConn,
  loadItemFolderIdsMapWithConn,
  loadUnassignedFolderRootsWithConn,
  matchingFolderFilesWithConn,
  type FileKeywordFilter,
  type ReadEntityInspection,
} from '../../repository/resource-scope.ts';
import { resolveNoteEntitiesForResourcesWithConn } from '../../repository/retrieval-tools.ts';
import { isSessionImportedResource } from './mindmap-import.ts';
import { fileResourceIds, liveResourceHeader, resourceEvidence } from '../../repository/resource-evidence.ts';
import type { ResolvedReadTarget } from './resource-read.ts';
import { grantsAllow, folderIntersection, type ResourceGrant } from './resource-grants.ts';
import { toolVfsDatabase } from './tool-services.ts';

export interface ResourceStudyContextLike {
  readonly spaceId: string | null;
  readonly rootFolderId: string | null;
  readonly folderIds: readonly string[];
  readonly kbRestricted?: boolean;
  readonly mountedResourceIds?: readonly string[];
}

export type ResourceStudyContextResolutionLike =
  | { readonly kind: 'resolved'; readonly value: ResourceStudyContextLike }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface ResolvedResourceTurnScope {
  readonly rootFolderId: string | null;
  readonly excludedFolderIds: ReadonlySet<string>;
  readonly allowedFolderIds: ReadonlySet<string> | null;
  readonly mountedResourceIds: ReadonlySet<string>;
  readonly readGrants?: readonly ResourceGrant[];
  readonly companionNoteId: string;
  readonly explicitReadIds?: ReadonlySet<string>;
  readonly sessionId: string;
}

export function isHiddenResourceTitle(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = rustTrim(raw);
  return utf8ByteLength(trimmed) > 4 && trimmed.startsWith('__') && trimmed.endsWith('__');
}

export function extraMemoryRootsFromServices(services: Context | undefined): string[] {
  if (!services || typeof services.get !== 'function') return [];
  const out: string[] = [];
  const memRetrieval = services.get('memoryRetrieval') as { getRootFolderId?(): string | null } | undefined;
  const rootId = typeof memRetrieval?.getRootFolderId === 'function' ? memRetrieval.getRootFolderId() : null;
  if (typeof rootId === 'string' && rustTrim(rootId) !== '') out.push(rustTrim(rootId));

  const memSvc = services.get('memory') as { getConfig?(): { memoryRootFolderId?: string | null } } | undefined;
  const cfgRootId = typeof memSvc?.getConfig === 'function' ? memSvc.getConfig()?.memoryRootFolderId : null;
  if (typeof cfgRootId === 'string' && rustTrim(cfgRootId) !== '') out.push(rustTrim(cfgRootId));
  return out;
}

export function defaultResourceTurnScope(services: Context): ResolvedResourceTurnScope {
  const vfsDb = services.get('vfsDatabase') as { getConnSafe(): SqlExecutor } | undefined;
  const excludedFolderIds = vfsDb
    ? loadExcludedSystemAndMemoryFolderIdsWithConn(vfsDb.getConnSafe(), extraMemoryRootsFromServices(services))
    : new Set<string>();
  return {
    rootFolderId: null,
    excludedFolderIds,
    allowedFolderIds: null,
    mountedResourceIds: new Set(),
    companionNoteId: '',
    sessionId: '',
  };
}

export interface DstuScopeContextInput {
  readonly services?: Context;
  readonly chat_v2_db?: ExecutionContext['chat_v2_db'];
  readonly session_id?: string;
  readonly study_context?: TurnStudyContext | ResourceStudyContextLike | null;
  readonly study_context_resolution?: StudyContextResolution | ResourceStudyContextResolutionLike | null;
  readonly canvas_note_id?: string | null;
}

export function resolveTurnScopeWithConn(
  conn: SqlExecutor,
  ctx: DstuScopeContextInput,
  extraMemoryRootIds: readonly (string | null | undefined)[] = [],
  expandRoot = true,
): ResolvedResourceTurnScope {
  let study: TurnStudyContext | ResourceStudyContextLike | null = null;
  const resolution = ctx.study_context_resolution;

  if (resolution !== undefined && resolution !== null) {
    if (resolution.kind === 'unavailable') {
      throw new Error(`学习空间上下文当前不可用（${resolution.reason}），已拒绝执行资源操作`);
    }
    study = resolution.value;
  } else if (ctx.study_context !== undefined && ctx.study_context !== null) {
    study = ctx.study_context;
  } else if (ctx.chat_v2_db != null && ctx.session_id !== undefined && rustTrim(ctx.session_id) !== '') {
    const scopePort = ctx.services?.get('chatRetrievalScope') as ChatRetrievalScope | undefined;
    if (typeof scopePort?.resolveTurnStudyContext === 'function') {
      const resolved = scopePort.resolveTurnStudyContext(ctx.chat_v2_db, rustTrim(ctx.session_id));
      if (resolved.kind === 'resolved') {
        study = resolved.value;
      } else if (resolved.reason !== 'session_not_found') {
        throw new Error(`学习空间上下文当前不可用（${resolved.reason}），已拒绝执行资源操作`);
      }
    }
  }

  const mergedSeeds = [...extraMemoryRootsFromServices(ctx.services), ...extraMemoryRootIds];
  const excludedFolderIds = loadExcludedSystemAndMemoryFolderIdsWithConn(conn, mergedSeeds);

  const kbRestricted =
    study !== null && (study.kbRestricted ?? (study.spaceId !== null || study.folderIds.length > 0));
  const allowedFolderIds = kbRestricted
    ? new Set(study!.folderIds.filter((id) => !excludedFolderIds.has(id)))
    : null;
  const rawRoot = study?.rootFolderId ? rustTrim(study.rootFolderId) : '';
  const rootFolderId = rawRoot !== '' && !excludedFolderIds.has(rawRoot) ? rawRoot : null;
  // The turn context predates folders created by tools during this turn.
  if (expandRoot && rootFolderId !== null && allowedFolderIds?.has(rootFolderId)) {
    const repos = ctx.services?.get('vfsRepo') as VfsReposService | undefined;
    for (const id of repos?.folders.getFolderIdsRecursive(conn, rootFolderId) ?? []) {
      if (!excludedFolderIds.has(id)) allowedFolderIds.add(id);
    }
  }
  const mountedResourceIds = new Set(study?.mountedResourceIds ?? []);
  const companionNoteId = typeof ctx.canvas_note_id === 'string' ? rustTrim(ctx.canvas_note_id) : '';
  const sessionId = typeof ctx.session_id === 'string' ? rustTrim(ctx.session_id) : '';

  return {
    rootFolderId,
    excludedFolderIds,
    allowedFolderIds,
    mountedResourceIds,
    companionNoteId,
    sessionId,
  };
}

type ReadContext = DstuScopeContextInput & { readonly services: Context };

/** Read tools do not inherit new grants after turn admission. Do not use the
 * write-side descendant expansion here: the live resolver already expands
 * the permitted roots and may contain a narrower, explicitly selected scope. */
function currentReadScope(conn: SqlExecutor, ctx: ReadContext, requireLive: boolean): ResolvedResourceTurnScope {
  const initial = ctx.study_context_resolution;
  if (initial?.kind === 'unavailable') throw new Error(`学习空间上下文当前不可用（${initial.reason}），已拒绝执行资源操作`);
  const frozen = initial?.value ?? ctx.study_context;
  const database = ctx.chat_v2_db ?? ctx.services.get('chatSession')?.database;
  const sid = ctx.session_id?.trim();
  const service = ctx.services.get('chatRetrievalScope');
  if (!database || !sid || !service?.resolveTurnStudyContext) {
    if (requireLive || (database && (frozen || sid))) throw new Error('无法核验当前学习空间');
    return resolveTurnScopeWithConn(conn, ctx, [], false);
  }
  if (conn.inTransaction || database.getConnSafe().inTransaction) throw new Error('无法在已有事务内核验当前授权');
  const resolved = service.resolveTurnStudyContext(database, sid);
  if (resolved.kind !== 'resolved' || resolved.value.sessionId !== sid) throw new Error('当前学习空间不可用');
  const live = resolved.value;
  const now = resolveTurnScopeWithConn(conn, { ...ctx, study_context_resolution: resolved }, [], false);
  if (!frozen) return now;
  if (frozen.spaceId !== live.spaceId || frozen.rootFolderId !== live.rootFolderId
    || ('sessionId' in frozen && frozen.sessionId !== sid)
    || ('workspaceId' in frozen && frozen.workspaceId !== live.workspaceId)) throw new Error('学习空间已切换，请重新发起读取');
  const before = resolveTurnScopeWithConn(conn, ctx, [], false);
  return {
    ...now,
    allowedFolderIds: folderIntersection(before.allowedFolderIds, now.allowedFolderIds),
    mountedResourceIds: new Set([...before.mountedResourceIds].filter(id => now.mountedResourceIds.has(id))),
    readGrants: [before, now],
  };
}

export function resolveResourceTurnScope(ctx: ReadContext, includeExplicitReads = false, readOnly = false,
  requireLive = false): ResolvedResourceTurnScope {
  const vfsDb = ctx.services.get('vfsDatabase') as { getConnSafe(): SqlExecutor } | undefined;
  if (!vfsDb) {
    if (requireLive) throw new Error('VFS database not available');
    const resolution = ctx.study_context_resolution as StudyContextResolution | ResourceStudyContextResolutionLike | null | undefined;
    if (resolution?.kind === 'unavailable') {
      throw new Error(`学习空间上下文当前不可用（${resolution.reason}），已拒绝执行资源操作`);
    }
    return defaultResourceTurnScope(ctx.services);
  }
  const scope = readOnly ? currentReadScope(vfsDb.getConnSafe(), ctx, requireLive)
    : resolveTurnScopeWithConn(vfsDb.getConnSafe(), ctx);
  if (!includeExplicitReads || scope.allowedFolderIds === null || !ctx.session_id) return scope;
  const chat = ctx.services.get('chatSession') as ChatSessionService | undefined;
  const explicitReadIds = new Set<string>();
  for (const message of chat?.getSessionMessages(ctx.session_id) ?? []) {
    if (message.role !== 'user') continue;
    for (const ref of message._meta?.contextSnapshot?.userRefs ?? []) {
      explicitReadIds.add(ref.resourceId);
      if (ref.resourceId.startsWith('res_')) {
        const sourceId = liveResourceHeader(vfsDb.getConnSafe(), ref.resourceId)?.sourceId;
        if (sourceId) explicitReadIds.add(sourceId);
      }
    }
  }
  return { ...scope, explicitReadIds };
}

function unassignedFolderRoots(conn: SqlExecutor, scope: ResolvedResourceTurnScope) {
  return loadUnassignedFolderRootsWithConn(conn, new Set([...scope.excludedFolderIds, ...(scope.allowedFolderIds ?? [])]));
}

export function resourceReadScope(ctx: Context, scope: ResolvedResourceTurnScope | undefined,
  includeUnassigned: unknown): ResolvedResourceTurnScope {
  const effective = scope ?? defaultResourceTurnScope(ctx);
  if (effective.allowedFolderIds === null || includeUnassigned !== true) return effective;
  const roots = unassignedFolderRoots(toolVfsDatabase(ctx).getConnSafe(), effective);
  return { ...effective, allowedFolderIds: new Set([...effective.allowedFolderIds, ...roots.keys()]) };
}

export function unassignedResourceHint(ctx: Context, scope: ResolvedResourceTurnScope, folder: string | null,
  candidates: () => readonly DstuNode[], filter?: FileKeywordFilter): { count: number; folders: string[]; hint: string } | undefined {
  const conn = toolVfsDatabase(ctx).getConnSafe();
  const unassigned = unassignedFolderRoots(conn, scope);
  if (unassigned.size === 0 || (folder !== null && !unassigned.has(folder))) return undefined;
  const matches = filterDstuNodesForScope(conn, candidates(), {
    ...scope, allowedFolderIds: new Set(unassigned.keys()), mountedResourceIds: new Set(), readGrants: undefined, sessionId: '',
  });
  const matchedIds = new Set(matches.map(node => node.id));
  const itemIds = matches.flatMap(node => [node.id, ...(node.sourceId ? [node.sourceId] : [])]);
  const placementIds = [
    ...loadItemFolderIdsMapWithConn(conn, itemIds).values(),
    ...loadEssaySessionFolderIdsMapWithConn(conn, matches.filter(node => node.type === 'essay').map(node => node.id)).values(),
  ].flat();
  if (filter) {
    for (const row of matchingFolderFilesWithConn(conn, folder ? [folder] : [...unassigned.keys()], scope.excludedFolderIds, filter)) {
      matchedIds.add(row.id);
      placementIds.push(row.folderId);
    }
  }
  if (!matchedIds.size) return undefined;
  const names = new Set<string>();
  for (const id of new Set(placementIds)) {
    const name = unassigned.get(id);
    if (name !== undefined) names.add(name);
  }
  const count = matchedIds.size;
  return { count, folders: [...names].sort(),
    hint: `未归属目录中有 ${count} 项匹配。可传 include_unassigned: true 核对其中的资料及版本。` };
}

export function scopedKeywordResults(conn: SqlExecutor, candidates: readonly DstuNode[], scope: ResolvedResourceTurnScope,
  folder: string | null, filter: FileKeywordFilter, limit: number): DstuNode[] {
  const visible = filterDstuNodesForScope(conn, candidates, scope);
  if (!scope.allowedFolderIds || !filter.query.trim()) return visible.slice(0, limit);
  const byId = new Map(visible.map(node => [node.id, node]));
  const folders = folder === null ? [...scope.allowedFolderIds] : scope.allowedFolderIds.has(folder) ? [folder] : [];
  for (const { id } of matchingFolderFilesWithConn(conn, folders, scope.excludedFolderIds, filter, limit)) {
    if (byId.has(id)) continue;
    const file = getFileWithConn(conn, id);
    if (file) byId.set(id, fileToDstuNode(file));
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function filterDstuNodesForScope(
  conn: SqlExecutor,
  nodes: readonly DstuNode[],
  scope: ResolvedResourceTurnScope,
): DstuNode[] {
  if (nodes.length === 0) return [];
  const candidateItemIds: string[] = [];
  const essayNodeIds: string[] = [];
  for (const node of nodes) {
    candidateItemIds.push(node.id);
    if (typeof node.sourceId === 'string' && node.sourceId !== '') candidateItemIds.push(node.sourceId);
    if (node.type === 'essay') essayNodeIds.push(node.id);
  }
  const files = fileResourceIds(conn, nodes.filter(n => n.id.startsWith('file_') || n.id.startsWith('att_')).map(n => n.id));
  const needFolderCheck = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
  const itemFolders = needFolderCheck ? loadItemFolderIdsMapWithConn(conn, candidateItemIds) : new Map<string, string[]>();
  const essaySessionFolders =
    needFolderCheck && essayNodeIds.length > 0
      ? loadEssaySessionFolderIdsMapWithConn(conn, essayNodeIds)
      : new Map<string, string[]>();

  return nodes.filter((node) => {
    if (isHiddenResourceTitle(node.name)) return false;

    if (needFolderCheck) {
      const folders = new Set<string>(itemFolders.get(node.id) ?? []);
      if (typeof node.sourceId === 'string' && node.sourceId !== '') {
        for (const fid of itemFolders.get(node.sourceId) ?? []) folders.add(fid);
      }
      if (node.type === 'essay') {
        for (const fid of essaySessionFolders.get(node.id) ?? []) folders.add(fid);
      }

      for (const fid of folders) {
        if (scope.excludedFolderIds.has(fid)) return false;
      }

      if (scope.allowedFolderIds !== null) {
        let inAllowedFolder = false;
        for (const fid of folders) {
          if (scope.allowedFolderIds.has(fid)) {
            inAllowedFolder = true;
            break;
          }
        }
        if (inAllowedFolder) return true;

        const candidateIds = [node.id, node.sourceId, files.get(node.id) ?? node.resourceId].filter(
          (id): id is string => typeof id === 'string' && id !== '',
        );
        if (grantsAllow(scope.readGrants ?? [scope], [...folders], candidateIds)) return true;
        if (isSessionImportedResource(scope.sessionId, candidateIds)) return true;
        return false;
      }
    }

    return true;
  });
}

function isEntityAllowedInResourceScope(
  scope: ResolvedResourceTurnScope,
  requestedId: string,
  readId: string,
  resourceType: string,
  inspection: ReadEntityInspection,
): boolean {
  // Legacy user attachments can be an alias resource pointing at a live file.
  // Such an alias is readable only when that exact alias was attached.
  if (requestedId.startsWith('res_') && inspection.resourceId !== requestedId
    && !(resourceType === 'files' && scope.explicitReadIds?.has(requestedId))) return false;
  if (!inspection.exists) return scope.allowedFolderIds === null;
  if (isHiddenResourceTitle(inspection.title)) return false;
  if (inspection.folderIds.some((fid) => scope.excludedFolderIds.has(fid))) return false;
  if (scope.allowedFolderIds === null) return true;
  if (inspection.folderIds.some((fid) => scope.allowedFolderIds!.has(fid))) return true;

  const candidateIds = [requestedId, readId, inspection.resourceId, ...inspection.extraIds].filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
  if (grantsAllow(scope.readGrants ?? [scope], inspection.folderIds, candidateIds)) return true;
  if (resourceType === 'files' && candidateIds.some(id => scope.explicitReadIds?.has(id))) return true;
  if (isSessionImportedResource(scope.sessionId, candidateIds)) return true;
  if (resourceType === 'notes' && scope.companionNoteId !== '' && scope.companionNoteId === readId) {
    return true;
  }
  return false;
}

export function enforceScopedReadTarget(
  conn: SqlExecutor,
  resolved: ResolvedReadTarget,
  scope: ResolvedResourceTurnScope,
): ResolvedReadTarget {
  const initialInspection = inspectReadEntityWithConn(conn, resolved.resourceType, resolved.readId);
  if (
    isEntityAllowedInResourceScope(
      scope,
      resolved.requestedId,
      resolved.readId,
      resolved.resourceType,
      initialInspection,
    )
  ) {
    return resolved;
  }

  // Shared `res_...` content hash across multiple live notes: if the primary `resources.source_id`
  // points to an excluded memory note or cross-space note, rebind to a live allowed note entity.
  if (resolved.requestedId.startsWith('res_') && resolved.resourceType === 'notes') {
    const placements = resolveNoteEntitiesForResourcesWithConn(conn, [resolved.requestedId]).get(resolved.requestedId) ?? [];
    for (const candidate of placements) {
      if (candidate.noteId === resolved.readId) continue;
      const candidateInspection: ReadEntityInspection = {
        exists: true,
        title: candidate.title,
        resourceId: candidate.resourceId,
        extraIds: [],
        folderIds: candidate.folderId !== null ? [candidate.folderId] : [],
      };
      if (
        isEntityAllowedInResourceScope(
          scope,
          resolved.requestedId,
          candidate.noteId,
          'notes',
          candidateInspection,
        )
      ) {
        return {
          ...resolved,
          readId: candidate.noteId,
          resolvedBy: 'scoped_note_entity',
        };
      }
    }
  }

  throw new Error(
    `Resource '${resolved.requestedId}' not found or not accessible in current Study Space.`,
  );
}

export function enforceScopedTargetFolder(
  requestedFolderId: string | null | undefined,
  scope: ResolvedResourceTurnScope,
): string | null {
  const normalized =
    requestedFolderId == null || rustTrim(requestedFolderId) === '' || rustTrim(requestedFolderId) === 'root'
      ? null
      : rustTrim(requestedFolderId);
  const effective = normalized ?? scope.rootFolderId ?? null;
  if (effective !== null && scope.excludedFolderIds.has(effective)) {
    throw new Error(`Target folder '${effective}' is reserved for system or memory data and cannot be modified.`);
  }
  if (scope.allowedFolderIds !== null) {
    if (effective === null || !scope.allowedFolderIds.has(effective)) {
      throw new Error(
        effective === null
          ? 'Current isolated Study Space has no accessible root folder for writing.'
          : `Target folder '${effective}' is outside the current Study Space.`,
      );
    }
  }
  return effective;
}

export function enforceScopedMindmapTarget(
  conn: SqlExecutor,
  mindmapId: string,
  scope: ResolvedResourceTurnScope,
  allowMountedRead = false,
): void {
  const inspection = inspectReadEntityWithConn(conn, 'mindmaps', mindmapId);
  if (!inspection.exists) {
    if (scope.allowedFolderIds !== null) {
      throw new Error(`Mindmap '${mindmapId}' not found or not accessible in current Study Space.`);
    }
    return;
  }
  if (isHiddenResourceTitle(inspection.title) || inspection.folderIds.some((fid) => scope.excludedFolderIds.has(fid))) {
    throw new Error(`Mindmap '${mindmapId}' not found or not accessible in current Study Space.`);
  }
  if (scope.allowedFolderIds !== null) {
    if (inspection.folderIds.some((fid) => scope.allowedFolderIds!.has(fid))) return;
    const candidateIds = [mindmapId, inspection.resourceId, ...inspection.extraIds].filter(
      (id): id is string => typeof id === 'string' && id !== '',
    );
    if (isSessionImportedResource(scope.sessionId, candidateIds)) return;
    if (allowMountedRead && candidateIds.some((id) => scope.mountedResourceIds.has(id))) return;
    throw new Error(`Mindmap '${mindmapId}' not found or not accessible in current Study Space.`);
  }
}

export function enforceScopedDstuEntity(
  conn: SqlExecutor,
  resourceType: string,
  entityId: string,
  scope: ResolvedResourceTurnScope,
): void {
  if (resourceType === 'folders' || resourceType === 'folder') {
    if (scope.excludedFolderIds.has(entityId)) {
      throw new Error(`Folder '${entityId}' is reserved for system or memory data and cannot be accessed.`);
    }
    const inspection = inspectDstuEntityAnyStateWithConn(conn, 'folders', entityId);
    if (!inspection.exists) {
      if (scope.allowedFolderIds !== null) {
        throw new Error(`Folder '${entityId}' not found or not accessible in current Study Space.`);
      }
      return;
    }
    if (isHiddenResourceTitle(inspection.title) || inspection.folderIds.some((fid) => scope.excludedFolderIds.has(fid))) {
      throw new Error(`Folder '${entityId}' is reserved for system or memory data and cannot be accessed.`);
    }
    if (scope.allowedFolderIds !== null && !scope.allowedFolderIds.has(entityId)) {
      throw new Error(`Folder '${entityId}' is outside the current Study Space.`);
    }
    return;
  }

  const inspection = inspectDstuEntityAnyStateWithConn(conn, resourceType, entityId);
  if (!inspection.exists) {
    if (scope.allowedFolderIds !== null) {
      throw new Error(`Resource '${entityId}' not found or not accessible in current Study Space.`);
    }
    return;
  }
  if (isHiddenResourceTitle(inspection.title) || inspection.folderIds.some((fid) => scope.excludedFolderIds.has(fid))) {
    throw new Error(`Resource '${entityId}' not found or not accessible in current Study Space.`);
  }
  if (scope.allowedFolderIds !== null) {
    if (inspection.folderIds.some((fid) => scope.allowedFolderIds!.has(fid))) return;
    const candidateIds = [entityId, inspection.resourceId, ...inspection.extraIds].filter(
      (id): id is string => typeof id === 'string' && id !== '',
    );
    if (isSessionImportedResource(scope.sessionId, candidateIds)) return;
    throw new Error(`Resource '${entityId}' not found or not accessible in current Study Space.`);
  }
}

export function filterTrashedNodesForScope(
  conn: SqlExecutor,
  nodes: readonly DstuNode[],
  scope: ResolvedResourceTurnScope,
): DstuNode[] {
  if (nodes.length === 0) return [];
  const candidateItemIds: string[] = [];
  for (const node of nodes) {
    candidateItemIds.push(node.id);
    if (typeof node.sourceId === 'string' && node.sourceId !== '') candidateItemIds.push(node.sourceId);
  }
  const needFolderCheck = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
  const itemFolders = needFolderCheck
    ? loadItemFolderIdsMapIncludingDeletedWithConn(conn, candidateItemIds)
    : new Map<string, string[]>();

  return nodes.filter((node) => {
    if (isHiddenResourceTitle(node.name)) return false;
    if (node.type === 'folder') {
      if (scope.excludedFolderIds.has(node.id)) return false;
      if (scope.allowedFolderIds !== null) {
        const meta = node.metadata as Record<string, unknown> | undefined;
        const parentId = typeof meta?.parentId === 'string' ? meta.parentId : null;
        return scope.allowedFolderIds.has(node.id) || (parentId !== null && scope.allowedFolderIds.has(parentId));
      }
      return true;
    }
    if (needFolderCheck) {
      const folders = new Set<string>(itemFolders.get(node.id) ?? []);
      if (typeof node.sourceId === 'string' && node.sourceId !== '') {
        for (const fid of itemFolders.get(node.sourceId) ?? []) folders.add(fid);
      }
      for (const fid of folders) {
        if (scope.excludedFolderIds.has(fid)) return false;
      }
      if (scope.allowedFolderIds !== null) {
        for (const fid of folders) {
          if (scope.allowedFolderIds.has(fid)) return true;
        }
        const candidateIds = [node.id, node.sourceId, node.resourceId].filter(
          (id): id is string => typeof id === 'string' && id !== '',
        );
        return isSessionImportedResource(scope.sessionId, candidateIds);
      }
    }
    return true;
  });
}

/** Batch only the authorized page of catalog entries. */
export function catalogEvidence(conn: SqlExecutor, nodes: readonly DstuNode[]) {
  const files = fileResourceIds(conn, nodes.filter(n => n.id.startsWith('file_') || n.id.startsWith('att_')).map(n => n.id));
  const id = (node: DstuNode) => files.get(node.id) ?? node.resourceId ?? '';
  const revisions = resourceEvidence(conn, nodes.map(id).filter(Boolean));
  return (node: DstuNode) => revisions.get(id(node));
}

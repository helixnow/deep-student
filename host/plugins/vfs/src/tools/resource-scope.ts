/**
 * Unconditional system/memory subtree exclusion and TurnStudyContext scope enforcement
 * for `BuiltinResourceExecutor` (`resource_list`, `resource_search`, `resource_read`, `folder_list`).
 *
 * Portable: zero Node native runtime imports and zero inline SQL (`repository/resource-scope.ts`).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim, utf8ByteLength } from '../../../../platform/util/portable.ts';
import type { ChatRetrievalScope, StudyContextResolution, TurnStudyContext } from '../../../chat/api.ts';
import type { DstuNode } from '../dstu-types.ts';
import {
  inspectReadEntityWithConn,
  loadEssaySessionFolderIdsMapWithConn,
  loadExcludedSystemAndMemoryFolderIdsWithConn,
  loadItemFolderIdsMapWithConn,
  type ReadEntityInspection,
} from '../../repository/resource-scope.ts';
import { resolveNoteEntitiesForResourcesWithConn } from '../../repository/retrieval-tools.ts';
import { isSessionImportedResource } from './mindmap-import.ts';
import type { ResourceToolContext } from './resource-executor.ts';
import type { ResolvedReadTarget } from './resource-read.ts';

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
  readonly excludedFolderIds: ReadonlySet<string>;
  readonly allowedFolderIds: ReadonlySet<string> | null;
  readonly mountedResourceIds: ReadonlySet<string>;
  readonly companionNoteId: string;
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
    excludedFolderIds,
    allowedFolderIds: null,
    mountedResourceIds: new Set(),
    companionNoteId: '',
    sessionId: '',
  };
}

export function resolveResourceTurnScope(ctx: ResourceToolContext): ResolvedResourceTurnScope {
  let study: TurnStudyContext | ResourceStudyContextLike | null = null;
  const resolution = ctx.study_context_resolution as StudyContextResolution | ResourceStudyContextResolutionLike | null | undefined;

  if (resolution !== undefined && resolution !== null) {
    if (resolution.kind === 'unavailable') {
      throw new Error(`学习空间上下文当前不可用（${resolution.reason}），已拒绝执行资源操作`);
    }
    study = resolution.value;
  } else if (ctx.study_context !== undefined && ctx.study_context !== null) {
    study = ctx.study_context;
  } else if (ctx.chat_v2_db != null && ctx.session_id !== undefined && rustTrim(ctx.session_id) !== '') {
    const scopePort = ctx.services.get('chatRetrievalScope') as ChatRetrievalScope | undefined;
    if (typeof scopePort?.resolveTurnStudyContext === 'function') {
      const resolved = scopePort.resolveTurnStudyContext(ctx.chat_v2_db, rustTrim(ctx.session_id));
      if (resolved.kind === 'resolved') {
        study = resolved.value;
      } else if (resolved.reason !== 'session_not_found') {
        throw new Error(`学习空间上下文当前不可用（${resolved.reason}），已拒绝执行资源操作`);
      }
    }
  }

  const vfsDb = ctx.services.get('vfsDatabase') as { getConnSafe(): SqlExecutor } | undefined;
  const excludedFolderIds = vfsDb
    ? loadExcludedSystemAndMemoryFolderIdsWithConn(vfsDb.getConnSafe(), extraMemoryRootsFromServices(ctx.services))
    : new Set<string>();

  const kbRestricted =
    study !== null && (study.kbRestricted ?? (study.spaceId !== null || study.folderIds.length > 0));
  const allowedFolderIds = kbRestricted
    ? new Set(study!.folderIds.filter((id) => !excludedFolderIds.has(id)))
    : null;
  const mountedResourceIds = new Set(study?.mountedResourceIds ?? []);
  const companionNoteId = typeof ctx.canvas_note_id === 'string' ? rustTrim(ctx.canvas_note_id) : '';
  const sessionId = typeof ctx.session_id === 'string' ? rustTrim(ctx.session_id) : '';

  return {
    excludedFolderIds,
    allowedFolderIds,
    mountedResourceIds,
    companionNoteId,
    sessionId,
  };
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

        const candidateIds = [node.id, node.sourceId, node.resourceId].filter(
          (id): id is string => typeof id === 'string' && id !== '',
        );
        if (candidateIds.some((id) => scope.mountedResourceIds.has(id))) return true;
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
  if (!inspection.exists) return scope.allowedFolderIds === null;
  if (isHiddenResourceTitle(inspection.title)) return false;
  if (inspection.folderIds.some((fid) => scope.excludedFolderIds.has(fid))) return false;
  if (scope.allowedFolderIds === null) return true;
  if (inspection.folderIds.some((fid) => scope.allowedFolderIds!.has(fid))) return true;

  const candidateIds = [requestedId, readId, inspection.resourceId, ...inspection.extraIds].filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
  if (candidateIds.some((id) => scope.mountedResourceIds.has(id))) return true;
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

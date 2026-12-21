import type { SourceInfo, TurnStudyContext } from '../../../chat/api.ts';
import type { MemoryOperationScope } from '../../../memory/api.ts';
import { inspectReadEntityWithConn, loadExcludedSystemAndMemoryFolderIdsWithConn } from '../../repository/resource-scope.ts';
import { inspectNoteExcerpts, resolveNoteEntitiesForResourcesWithConn } from '../../repository/retrieval-tools.ts';
import { extraMemoryRootsFromServices, isHiddenResourceTitle } from './resource-scope.ts';
import type { ChatRetrievalScopePort, RetrievalToolContext } from './retrieval-executor.ts';
import { objectOf, stringOf } from './retrieval-sources.ts';
import { liveResourceHeader } from '../../repository/resource-evidence.ts';
import { inferTypeFromId } from './resource-read-helpers.ts';
import { grantsAllow } from './resource-grants.ts';
import { toolVfsDatabase, toolVfsRepos } from './tool-services.ts';

/** Resolve from the session owner, never the cached turn or an open read snapshot. */
function currentTurn(
  ctx: RetrievalToolContext, scope: ChatRetrievalScopePort, initial: MemoryOperationScope,
): TurnStudyContext | null {
  if (initial.unavailable || !ctx.chat_v2_db || ctx.isCancelled() || ctx.chat_v2_db.getConnSafe().inTransaction) return null;
  if (toolVfsDatabase(ctx.services).getConnSafe().inTransaction) return null;
  const resolution = scope.resolveTurnStudyContext?.(ctx.chat_v2_db, ctx.session_id);
  if (resolution?.kind !== 'resolved') return null;
  const current = resolution.value;
  if (current.sessionId !== ctx.session_id || current.spaceId !== initial.spaceId
    || current.workspaceId !== initial.workspaceId || current.rootFolderId !== initial.rootFolderId) return null;
  return current;
}

function sameMemoryScope(current: TurnStudyContext, initial: MemoryOperationScope): boolean {
  return current.memoryScope === initial.memoryScope
    && (current.memoryFolderId ?? null) === (initial.namespaceFolderId ?? null);
}

export function canCompressMemory(
  ctx: RetrievalToolContext, scope: ChatRetrievalScopePort, initial: MemoryOperationScope | undefined,
): boolean {
  if (!initial) return !ctx.isCancelled();
  try {
    const current = currentTurn(ctx, scope, initial);
    return current !== null && sameMemoryScope(current, initial);
  } catch { return false; }
}

/**
 * Validate immediately before model access and again before delivery. An
 * unrestricted Inbox still has a live session and authoritative note bodies.
 * Only legacy hosts with no resolved turn may return opaque provider hits.
 */
export function currentScopedSources(
  ctx: RetrievalToolContext, scope: ChatRetrievalScopePort, initial: MemoryOperationScope | undefined,
  folderIds: readonly string[] | null, resourceIds: readonly string[] | null, sources: SourceInfo[],
  initialMounts: readonly string[],
): SourceInfo[] {
  if (!sources.length || ctx.isCancelled()) return [];
  try {
    const current = initial ? currentTurn(ctx, scope, initial) : null;
    if (initial && !current) return [];
    const restricted = current && (current.kbRestricted ?? (current.spaceId !== null || current.folderIds.length > 0));
    const grants = [
      { allowedFolderIds: folderIds === null ? null : new Set(folderIds), mountedResourceIds: new Set(initialMounts) },
      { allowedFolderIds: current && restricted ? new Set(current.folderIds) : null,
        mountedResourceIds: new Set(current?.mountedResourceIds) },
    ];
    const memoryAllowed = !initial || (!!current && sameMemoryScope(current, initial));
    if (sources.every(s => objectOf(s.metadata).sourceType === 'memory')) return memoryAllowed ? sources : [];
    const resources = sources.flatMap(s => {
      const id = stringOf(objectOf(s.metadata).resourceId);
      return id ? [id] : [];
    });
    const db = toolVfsDatabase(ctx.services).getConnSafe();
    if (db.inTransaction) return [];
    return db.transaction(tx => {
      const excluded = loadExcludedSystemAndMemoryFolderIdsWithConn(tx, extraMemoryRootsFromServices(ctx.services));
      const positions = resolveNoteEntitiesForResourcesWithConn(tx, resources);
      const excerpts = inspectNoteExcerpts(tx, sources.flatMap((s, ordinal) => {
        const meta = objectOf(s.metadata);
        if (meta.resourceType !== 'note' || meta.titleLink) return [];
        const resourceId = stringOf(meta.resourceId);
        return resourceId ? [{ ordinal, resourceId, text: s.snippet ?? '' }] : [];
      }));
      const checked = [...sources];
      const keep = sources.map((s, i) => {
        const meta = objectOf(s.metadata);
        if (meta.sourceType === 'memory') return memoryAllowed;
        const resource = stringOf(meta.resourceId);
        if (!resource || (resourceIds && !resourceIds.includes(resource))) return false;
        const folder = stringOf(meta.folderId);
        if (folder && excluded.has(folder)) return false;
        if (!Object.hasOwn(meta, 'boundNoteHash')) {
          if (positions.has(resource)) return false;
          if (!initial) return grantsAllow(grants, folder ? [folder] : [], [resource])
            && (meta.resourceType !== 'note' || !excerpts.has(i));
          if (meta.resourceType === 'note') return false;
          // Provider placement can predate a move, deletion, or a file overwrite
          // during reranking. Rebind against the live entity without reading its body.
          const header = liveResourceHeader(tx, resource);
          if (!header?.revision || (meta.boundResourceRevision && meta.boundResourceRevision !== header.revision)) return false;
          const id = stringOf(meta.sourceId) ?? header.sourceId;
          const type = id && inferTypeFromId(id);
          if (!id || !type || type === 'notes') return false;
          const entity = inspectReadEntityWithConn(tx, type, id);
          if (!entity.exists || entity.resourceId !== resource || isHiddenResourceTitle(entity.title)
            || entity.folderIds.some(fid => excluded.has(fid)) || (folder && !entity.folderIds.includes(folder))
            || !grantsAllow(grants, entity.folderIds, [resource])) return false;
          // The VL reranker checks object identity across its asynchronous
          // image read. Rebind once and preserve the verified object afterwards.
          if (meta.sourceId !== id || meta.boundResourceRevision !== header.revision) {
            checked[i] = { ...s, metadata: { ...meta, sourceId: id, boundResourceRevision: header.revision } };
          }
          return true;
        }
        if (!grantsAllow(grants, folder ? [folder] : [], [resource])) return false;
        if (!meta.boundNoteHash || isHiddenResourceTitle(s.title)) return false;
        const live = positions.get(resource) ?? [];
        if (live.some(e => e.noteId === meta.sourceId && e.folderId && excluded.has(e.folderId))) return false;
        if (!live.some(e => e.noteId === meta.sourceId && e.folderId === folder
          && e.title === s.title && e.resourceHash === meta.boundNoteHash)) return false;
        if (meta.titleLink) return true;
        const row = excerpts.get(i);
        if (!row?.live || !s.snippet || row.hash !== meta.boundNoteHash || meta.blobHash) return false;
        if (row.containsText) return true;
        // A valid resource ID does not prove that the indexed excerpt belongs
        // to that revision. Return a complete verified note only if it fits.
        if (!row.currentText || !row.owner) return false;
        const repo = toolVfsRepos(ctx.services).resources;
        if (repo.computeHashWithSalt(row.currentText, row.owner) !== row.hash
            && repo.computeHash(row.currentText) !== row.hash) return false;
        checked[i] = { ...s, snippet: row.currentText, metadata: { ...meta, chunkIndex: null } };
        return true;
      });
      if (keep.includes(false) && sources.some(s => objectOf(s.metadata).fullNote)) return [];
      return checked.filter((_, i) => keep[i]);
    });
  } catch {
    ctx.services.logger.debug('[BuiltinRetrievalExecutor] scoped delivery skipped: current bindings unavailable');
    return [];
  }
}

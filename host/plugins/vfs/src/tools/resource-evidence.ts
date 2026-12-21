import type { Context } from '@deepseek-ai/cordis';
import type { StudyContextResolution } from '../../../chat/api.ts';
import type { VfsService } from '../../portable.ts';
import { liveResourceHeader } from '../../repository/resource-evidence.ts';
import { inspectReadEntityWithConn } from '../../repository/resource-scope.ts';
import { enforceScopedReadTarget, resolveResourceTurnScope } from './resource-scope.ts';
import { isSupportedReadId } from './resource-read-helpers.ts';
import { executeResourceRead, resolveReadTarget } from './resource-read.ts';
import { verifyPayload } from './resource-payload.ts';
import { toolVfsDatabase } from './tool-services.ts';

/** Synchronous, per-call checks. Receipts identify a revision, never a reusable grant. */
export function createEvidenceService(ctx: Context): NonNullable<VfsService['evidence']> {
  function resolve(sessionId: string, id: string, initial?: StudyContextResolution | null) {
    if (!sessionId.trim() || !isSupportedReadId(id)) return null;
    const conn = toolVfsDatabase(ctx).getConnSafe();
    const input = { services: ctx, session_id: sessionId, study_context_resolution: initial };
    let scope = resolveResourceTurnScope(input, false, true, true);
    const resolved = resolveReadTarget(ctx, id);
    let target;
    try { target = enforceScopedReadTarget(conn, resolved, scope); }
    catch {
      // Only otherwise-inaccessible files need an explicit attachment lookup.
      if (resolved.resourceType !== 'files') return null;
      scope = resolveResourceTurnScope(input, true, true, true);
      target = enforceScopedReadTarget(conn, resolved, scope);
    }
    const entity = inspectReadEntityWithConn(conn, target.resourceType, target.readId);
    if (!entity.exists || !entity.resourceId || (id.startsWith('res_') && entity.resourceId !== id)) return null;
    const resource = liveResourceHeader(conn, entity.resourceId);
    if (!resource?.revision) return null;
    if (target.resourceType === 'exams' && (resource.type !== 'exam'
      || (resource.sourceId && resource.sourceId !== target.readId))) return null;
    return { scope, binding: { resourceId: resource.id, revision: resource.revision,
      sourceId: target.readId, resourceType: target.resourceType } };
  }
  return {
    verifyPayload,
    current(sessionId, id, initial) {
      try { return resolve(sessionId, id, initial)?.binding ?? null; } catch { return null; }
    },
    read(sessionId, id, initial, args) {
      try {
        const verified = resolve(sessionId, id, initial);
        if (!verified) return null;
        const result = executeResourceRead(ctx, { ...args, resource_id: id, include_unassigned: false }, verified.scope);
        const evidence = result.evidence as { resourceId?: string; revision?: string } | undefined;
        const { binding } = verified;
        if (result.success !== true || result.resolvedResourceId !== binding.sourceId
          || evidence?.resourceId !== binding.resourceId || evidence.revision !== binding.revision) return null;
        const live = resolve(sessionId, id, initial)?.binding;
        return live?.sourceId === binding.sourceId && live.resourceId === binding.resourceId
          && live.revision === binding.revision ? result : null;
      } catch { return null; }
    },
  };
}

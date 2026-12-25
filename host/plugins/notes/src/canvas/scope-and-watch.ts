// Turn study-space scope resolution, note lookup/revision guards, DSTU path
// enrichment, and `dstu:change` watch event emission for canvas tools.
import type { Context } from '@deepseek-ai/cordis';
import type { ExecutionContext } from '../../../../kernel/agent-api.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { parseRfc3339 } from '../../../../platform/time/index.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import type { VfsNote } from '../../api.ts';
import { notesLog } from '../../repository/log.ts';
import { noteRepository } from '../../repository/notes.ts';
import {
  getNoteScopePlacement,
  isHiddenSystemTitle,
  loadExcludedSystemAndMemoryFolderIds,
  type ScopedEntityPlacement,
} from '../../repository/scope-guard.ts';
import { noteRevisionConflict, toolErrorText } from './args.ts';

export interface CanvasStudyContextLike {
  readonly spaceId: string | null;
  readonly rootFolderId: string | null;
  readonly folderIds: readonly string[];
  readonly kbRestricted?: boolean;
  readonly mountedResourceIds?: readonly string[];
}

export type CanvasStudyContextResolutionLike =
  | { readonly kind: 'resolved'; readonly value: CanvasStudyContextLike }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface CanvasExecutionContextCompat {
  readonly session_id?: string;
  readonly message_id?: string;
  readonly canvas_note_id?: string | null;
  readonly services?: Context;
  readonly chat_v2_db?: unknown;
  readonly study_context?: CanvasStudyContextLike | null;
  readonly study_context_resolution?: CanvasStudyContextResolutionLike | null;
}

export interface ResolvedCanvasTurnScope {
  readonly excludedFolderIds: ReadonlySet<string>;
  readonly allowedFolderIds: ReadonlySet<string> | null;
  readonly mountedResourceIds: ReadonlySet<string>;
  readonly companionNoteId: string;
  readonly rootFolderId: string | null;
  readonly spaceId: string | null;
}

export function contextSessionId(ctx: ExecutionContext): string {
  const fromIds = typeof ctx.ids?.sessionId === 'string' ? ctx.ids.sessionId : '';
  if (fromIds !== '') return fromIds;
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  return typeof compat.session_id === 'string' ? compat.session_id : '';
}

export function contextMessageId(ctx: ExecutionContext): string {
  const fromIds = typeof ctx.ids?.messageId === 'string' ? ctx.ids.messageId : '';
  if (fromIds !== '') return fromIds;
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  return typeof compat.message_id === 'string' ? compat.message_id : '';
}

export function companionCanvasNoteId(ctx: ExecutionContext): string {
  const fromRequest = typeof ctx.request?.canvasNoteId === 'string' ? rustTrim(ctx.request.canvasNoteId) : '';
  if (fromRequest !== '') return fromRequest;
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  return typeof compat.canvas_note_id === 'string' ? rustTrim(compat.canvas_note_id) : '';
}

function extraMemoryRootsFromServices(services: Context | undefined): string[] {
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

export function resolveCanvasTurnScope(conn: SqlExecutor, ctx: ExecutionContext): ResolvedCanvasTurnScope {
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  let study: CanvasStudyContextLike | null = null;

  if (compat.study_context_resolution !== undefined && compat.study_context_resolution !== null) {
    if (compat.study_context_resolution.kind === 'unavailable') {
      throw new Error(
        `学习空间上下文当前不可用（${compat.study_context_resolution.reason}），已拒绝执行笔记操作`,
      );
    }
    study = compat.study_context_resolution.value;
  } else if (compat.study_context !== undefined && compat.study_context !== null) {
    study = compat.study_context;
  } else if (compat.chat_v2_db != null && compat.services && typeof compat.services.get === 'function') {
    const sessionId = rustTrim(contextSessionId(ctx));
    if (sessionId !== '') {
      const scopePort = compat.services.get('chatRetrievalScope') as {
        resolveTurnStudyContext?: (db: unknown, sid: string) => CanvasStudyContextResolutionLike;
      } | undefined;
      if (typeof scopePort?.resolveTurnStudyContext === 'function') {
        const resolved = scopePort.resolveTurnStudyContext(compat.chat_v2_db, sessionId);
        if (resolved.kind === 'resolved') {
          study = resolved.value;
        } else if (resolved.reason !== 'session_not_found') {
          throw new Error(`学习空间上下文当前不可用（${resolved.reason}），已拒绝执行笔记操作`);
        }
      }
    }
  }

  const excludedFolderIds = loadExcludedSystemAndMemoryFolderIds(
    conn,
    extraMemoryRootsFromServices(compat.services),
  );
  const kbRestricted =
    study !== null && (study.kbRestricted ?? (study.spaceId !== null || study.folderIds.length > 0));
  const allowedFolderIds = kbRestricted
    ? new Set(study!.folderIds.filter((id) => !excludedFolderIds.has(id)))
    : null;
  const mountedResourceIds = new Set(study?.mountedResourceIds ?? []);
  const rawCompanionId = companionCanvasNoteId(ctx);
  const rootFolderId =
    study?.rootFolderId !== null && study?.rootFolderId !== undefined && rustTrim(study.rootFolderId) !== ''
      ? rustTrim(study.rootFolderId)
      : null;

  return {
    excludedFolderIds,
    allowedFolderIds,
    mountedResourceIds,
    companionNoteId: rawCompanionId,
    rootFolderId,
    spaceId: study?.spaceId ?? null,
  };
}

export function isNoteExcludedFromCanvas(
  scope: ResolvedCanvasTurnScope,
  placement: ScopedEntityPlacement,
): boolean {
  if (isHiddenSystemTitle(placement.title)) return true;
  if (placement.folderId !== null && scope.excludedFolderIds.has(placement.folderId)) return true;
  return false;
}

export function isNoteAllowedInCanvasScope(
  scope: ResolvedCanvasTurnScope,
  noteId: string,
  placement: ScopedEntityPlacement,
  allowCompanion: boolean,
): boolean {
  if (!placement.exists) return false;
  if (isNoteExcludedFromCanvas(scope, placement)) return false;
  if (scope.allowedFolderIds === null) return true;
  if (placement.folderId !== null && scope.allowedFolderIds.has(placement.folderId)) return true;
  if (scope.mountedResourceIds.has(noteId)) return true;
  if (placement.resourceId !== null && scope.mountedResourceIds.has(placement.resourceId)) return true;
  if (allowCompanion && scope.companionNoteId !== '' && scope.companionNoteId === noteId) return true;
  return false;
}

export function scopeNeedsPlacementCheck(scope: ResolvedCanvasTurnScope): boolean {
  return scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
}

export function isListedNoteVisibleInScope(
  scope: ResolvedCanvasTurnScope,
  placements: ReadonlyMap<string, { resourceId: string | null; folderId: string | null }> | null,
  noteId: string,
  title: string,
  fallbackResourceId: string | null = null,
): boolean {
  if (isHiddenSystemTitle(title)) return false;
  if (placements === null) return true;
  const meta = placements.get(noteId) ?? { resourceId: fallbackResourceId, folderId: null };
  return isNoteAllowedInCanvasScope(scope, noteId, { exists: true, title, ...meta }, false);
}

export function isFolderBlockedByCanvasScope(folderId: string, scope: ResolvedCanvasTurnScope): boolean {
  if (folderId !== 'root' && scope.excludedFolderIds.has(folderId)) return true;
  if (scope.allowedFolderIds !== null && (folderId === 'root' || !scope.allowedFolderIds.has(folderId))) {
    return true;
  }
  return false;
}

export function assertNoteWritableInCanvasScope(
  conn: SqlExecutor,
  noteId: string,
  scope: ResolvedCanvasTurnScope,
): void {
  const placement = getNoteScopePlacement(conn, noteId);
  if (!placement.exists) return;
  if (isNoteExcludedFromCanvas(scope, placement)) {
    throw new Error('系统或记忆笔记受保护，禁止通过 note_* 工具修改或删除；请改用 memory_* 工具');
  }
  if (scope.allowedFolderIds !== null && !isNoteAllowedInCanvasScope(scope, noteId, placement, true)) {
    throw new Error('笔记不存在或无权在当前学习空间修改');
  }
}

export function loadScopedNote(
  conn: SqlExecutor,
  noteId: string,
  scope: ResolvedCanvasTurnScope,
  allowCompanion: boolean,
): VfsNote {
  const placement = getNoteScopePlacement(conn, noteId);
  if (!isNoteAllowedInCanvasScope(scope, noteId, placement, allowCompanion)) {
    throw new Error('笔记不存在或已被删除');
  }
  const note = noteRepository.getNote(noteId, conn);
  if (note === null || isHiddenSystemTitle(note.title)) {
    throw new Error('笔记不存在或已被删除');
  }
  return note;
}

export function loadScopedNoteWithContent(
  conn: SqlExecutor,
  noteId: string,
  scope: ResolvedCanvasTurnScope,
  allowCompanion: boolean,
): [VfsNote, string] {
  const placement = getNoteScopePlacement(conn, noteId);
  if (!isNoteAllowedInCanvasScope(scope, noteId, placement, allowCompanion)) {
    throw new Error('笔记不存在或已被删除');
  }
  const found = noteRepository.getNoteWithContent(noteId, conn);
  if (found === null || isHiddenSystemTitle(found[0].title)) {
    throw new Error('笔记不存在或已被删除');
  }
  return found;
}

export function verifyNoteRevision(conn: SqlExecutor, noteId: string, expected: string): void {
  const note = noteRepository.getNote(noteId, conn);
  if (note === null) throw new Error('笔记不存在或已被删除');
  if (note.updatedAt !== expected) throw new Error(noteRevisionConflict(expected, note.updatedAt));
}

export function noteNodePath(noteId: string): string {
  // vfs path_parser.rs::build_simple_resource_path.
  return `/${noteId}`;
}

/**
 * Path enrichment for `note_list` / `note_search` / `note_links`: every summary
 * carries a DSTU path whose last segment is the note ID, so the Agent can pass
 * it straight to `dstu_rename` / `dstu_move`.
 */
export function resolveNotePathMeta(
  conn: SqlExecutor,
  noteId: string,
): { path: string; folderId: string | null } {
  let location: ReturnType<typeof noteRepository.getNoteLocation>;
  try {
    location = noteRepository.getNoteLocation(noteId, conn);
  } catch {
    location = null;
  }
  if (location === null) return { path: `/${noteId}`, folderId: null };
  const folderPath = location.folderPath === '' || location.folderPath === '/'
    ? '' : location.folderPath.replace(/^\/+|\/+$/g, '');
  return {
    path: folderPath === '' ? `/${noteId}` : `/${folderPath}/${noteId}`,
    folderId: location.folderId ?? null,
  };
}

function noteWatchNode(note: VfsNote): Record<string, unknown> {
  return {
    id: note.id,
    path: noteNodePath(note.id),
    name: note.title,
    type: 'note',
    createdAt: parseRfc3339(note.createdAt)?.millis ?? 0,
    updatedAt: parseRfc3339(note.updatedAt)?.millis ?? 0,
    resourceId: note.resourceId,
    sourceId: note.id,
    previewType: 'markdown',
    metadata: {
      isFavorite: note.isFavorite,
      tags: note.tags,
      props: note.props ?? {},
    },
  };
}

export function emitDstuWatch(ctx: ExecutionContext, event: Record<string, unknown>): void {
  const path = typeof event.path === 'string' ? event.path : '';
  try {
    if (ctx.host && typeof ctx.host.emit === 'function') {
      ctx.host.emit(`dstu:change:${path}`, event);
      ctx.host.emit('dstu:change', event);
      return;
    }
    const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
    compat.services?.backendEvents?.emit(`dstu:change:${path}`, event);
    compat.services?.backendEvents?.emit('dstu:change', event);
  } catch (error) {
    notesLog.warn(`[CanvasToolExecutor] Failed to emit dstu:change: ${toolErrorText(error)}`);
  }
}

export function emitNoteUpdatedWatch(ctx: ExecutionContext, noteId: string, conn: SqlExecutor): void {
  const note = noteRepository.getNote(noteId, conn);
  if (note === null) {
    notesLog.warn(`[CanvasToolExecutor] skip dstu:change: note not found after write (note_id=${noteId})`);
    return;
  }
  emitDstuWatch(ctx, { type: 'updated', path: noteNodePath(note.id), node: noteWatchNode(note) });
}

export function emitNoteDeletedWatch(ctx: ExecutionContext, noteId: string): void {
  emitDstuWatch(ctx, { type: 'deleted', path: noteNodePath(noteId) });
}

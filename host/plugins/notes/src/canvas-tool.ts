// chat_v2/tools/canvas_executor.rs: tool routing, backend read/write branches,
// OCC payloads, ACR delegation envelope and the AgentOp envelope assembled for
// the frontend editor. Frontend ACK/result callbacks live in
// repository/canvas-edits.ts; the chat registry is owned by L04.
import type { Context } from '@deepseek-ai/cordis';
import type {} from '../../vfs-repos/api.ts';
import { noteRepository } from '../repository/notes.ts';
import { noteReviewRepository } from '../repository/review.ts';
import { listNotesMeta } from '../repository/notes-manager.ts';
import {
  getMindmapScopePlacement,
  getNoteScopePlacement,
  getNotesPlacementMap,
  isHiddenSystemTitle,
  loadExcludedSystemAndMemoryFolderIds,
  type ScopedEntityPlacement,
} from '../repository/scope-guard.ts';
import { notesLog } from '../repository/log.ts';
import { NoteDatabaseError, NoteDocumentError } from '../repository/errors.ts';
import {
  executeAgentToolWithLifecycle,
  type AgentToolCall, type AgentToolResultInfo, type ExecutionContext,
} from '../../../kernel/agent-api.ts';
import type { WindowRef } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { parseRfc3339 } from '../../../platform/time/index.ts';
import { charCount, rustTrim, rustTrimEnd, takeChars } from '../../../platform/util/index.ts';
import type {
  AcrBridgeLogger, BridgeEventBus, WorkbenchGateEnvironment,
} from '../../agent-skills/api.ts';
import { notesAgentBridge } from './agent-bridge.ts';
import { replaceContent, resolveMarkdownSectionOffsets } from './canvas-commands.ts';
import type { CanvasNativeRegex } from './canvas-commands.ts';

export const canvasToolNames = {
  NOTE_READ: 'note_read',
  NOTE_LINKS: 'note_links',
  NOTE_REVIEW: 'note_review',
  NOTE_APPEND: 'note_append',
  NOTE_REPLACE: 'note_replace',
  NOTE_SET: 'note_set',
  NOTE_LIST: 'note_list',
  NOTE_SEARCH: 'note_search',
  NOTE_CREATE: 'note_create',
  NOTE_DELETE: 'note_delete',
  NOTE_UPDATE_TAGS: 'note_update_tags',
} as const;

export type CanvasToolSensitivity = 'low' | 'medium' | 'high';

/** dstu-core/tool_names.rs::strip_tool_namespace. */
export function stripToolNamespace(toolName: string): string {
  if (toolName.startsWith('builtin-')) return toolName.slice('builtin-'.length);
  if (toolName.startsWith('mcp_')) return toolName.slice('mcp_'.length);
  return toolName;
}

export const stripCanvasBuiltinPrefix = stripToolNamespace;

export function isCanvasTool(toolName: string): boolean {
  return Object.values(canvasToolNames).includes(
    stripCanvasBuiltinPrefix(toolName) as (typeof canvasToolNames)[keyof typeof canvasToolNames],
  );
}

/** clean/dirty/hot delegate to the frontend; frozen/closed/disabled/unknown fail closed. */
export function shouldDelegateFrontend(probeState: string): boolean {
  return probeState === 'clean' || probeState === 'dirty' || probeState === 'hot';
}

/** Backend fallback is only safe when no live editor can hold unsaved changes. */
export function isSafeBackendFallbackState(probeState: string): boolean {
  return probeState === 'closed' || probeState === 'disabled';
}

export function isDestructiveNoteTool(toolName: string): boolean {
  return toolName === canvasToolNames.NOTE_REPLACE || toolName === canvasToolNames.NOTE_SET;
}

export function isNoteWriteTool(toolName: string): boolean {
  return toolName === canvasToolNames.NOTE_APPEND
    || toolName === canvasToolNames.NOTE_REPLACE
    || toolName === canvasToolNames.NOTE_SET;
}

export function canvasSensitivityLevel(toolName: string): CanvasToolSensitivity {
  const stripped = stripCanvasBuiltinPrefix(toolName);
  if (stripped === canvasToolNames.NOTE_SET || stripped === canvasToolNames.NOTE_REPLACE) return 'high';
  if (stripped === canvasToolNames.NOTE_CREATE
    || stripped === canvasToolNames.NOTE_APPEND
    || stripped === canvasToolNames.NOTE_DELETE
    || stripped === canvasToolNames.NOTE_UPDATE_TAGS) return 'medium';
  return 'low';
}

export function managesCanvasCancellation(toolName: string): boolean {
  const stripped = stripCanvasBuiltinPrefix(toolName);
  return stripped === canvasToolNames.NOTE_APPEND
    || stripped === canvasToolNames.NOTE_REPLACE
    || stripped === canvasToolNames.NOTE_SET;
}

export function extractProbeState(data: unknown): string | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  const state = (data as { state?: unknown }).state;
  return typeof state === 'string' ? state : null;
}

/**
 * Rust `ExecutionContext::try_window()`; the kernel context does not expose
 * the calling window yet (L04 publishes it). Reading it structurally lets the
 * production ACR path light up as soon as that field lands without changing
 * this executor again.
 */
export function executionWindow(ctx: ExecutionContext): WindowRef | null {
  const candidate = ctx as ExecutionContext & { tryWindow?: () => WindowRef | null };
  if (typeof candidate.tryWindow !== 'function') return null;
  return candidate.tryWindow();
}

/** ACR transport required for frontend delegation; absent means backend-only. */
export interface CanvasAcrPort {
  events: BridgeEventBus;
  /**
   * Per-call transport for window-targeted response/progress listeners. Rust
   * calls `ctx.window_ref()` for every bridge invocation; when supplied this
   * factory takes precedence over `events`. Returning null means the calling
   * window is unknown, so frontend delegation must fail instead of falling
   * back to an app-level broadcast.
   */
  eventsForCall?: (ctx: ExecutionContext) => BridgeEventBus | null;
  /** Rust `resolve_workbench_gates`; null/undefined means the gate is unavailable. */
  gates: () => WorkbenchGateEnvironment | null | undefined;
  logger?: AcrBridgeLogger;
  uuid?: () => string;
  drainMs?: number;
}

export interface CanvasToolExecutorPorts {
  conn: () => SqlExecutor;
  acr?: CanvasAcrPort | null;
  /** Context `nativeRegex`; resolved per call so profiles can replace the engine. */
  nativeRegex?: () => CanvasNativeRegex | undefined;
}

export const DEFAULT_READ_MAX_CHARS = 12_000;
export const MAX_READ_CHARS = 30_000;
const SNIPPET_TRUNCATE_CHARS = 2_000;
const MAX_READ_COVERAGE_ENTRIES = 512;
const MAX_HEADING_OUTLINE_ITEMS = 200;
const PREVIEW_CHARS = 200;
const ADDED_CONTENT_CHARS = 300;
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_SEARCH_PAGE_SIZE = 10;
const MAX_CANVAS_PAGE_SIZE = 20;
const MAX_SEARCH_FANOUT = 201;
const BACKEND_FALLBACK_MESSAGE = '笔记未打开/桌面未就绪，已直接写入数据';
const FRONTEND_DELEGATE_MESSAGE = '已在前端实时应用';

function toolArgs(value: unknown): Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Args : {};
}

function isRevisionConflict(error: unknown): boolean {
  return error instanceof NoteDocumentError && error.kind === 'conflict';
}

function toolErrorText(error: unknown): string {
  // CommandError wraps a structured IPC value; Rust returns its Display message.
  const value = (error as { value?: unknown } | null)?.value;
  if (value !== null && typeof value === 'object'
    && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message;
  }
  return error instanceof Error ? error.message : String(error);
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value : fallback;
}

function canvasPageSize(args: Args, fallback: number): number {
  const raw = args.page_size ?? args.limit;
  const value = typeof raw === 'number' && Number.isSafeInteger(raw)
    ? Math.min(Math.max(raw, 1), MAX_CANVAS_PAGE_SIZE) : fallback;
  return value;
}

function stringArrayArg(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value as string[] : undefined;
}

function noteNodePath(noteId: string): string {
  // vfs path_parser.rs::build_simple_resource_path.
  return `/${noteId}`;
}

function noteWatchNode(note: import('../api.ts').VfsNote): Record<string, unknown> {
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

interface CanvasStudyContextLike {
  readonly spaceId: string | null;
  readonly rootFolderId: string | null;
  readonly folderIds: readonly string[];
  readonly kbRestricted?: boolean;
  readonly mountedResourceIds?: readonly string[];
}

type CanvasStudyContextResolutionLike =
  | { readonly kind: 'resolved'; readonly value: CanvasStudyContextLike }
  | { readonly kind: 'unavailable'; readonly reason: string };

interface CanvasExecutionContextCompat {
  readonly session_id?: string;
  readonly message_id?: string;
  readonly canvas_note_id?: string | null;
  readonly services?: Context;
  readonly chat_v2_db?: unknown;
  readonly study_context?: CanvasStudyContextLike | null;
  readonly study_context_resolution?: CanvasStudyContextResolutionLike | null;
}

interface ResolvedCanvasTurnScope {
  readonly excludedFolderIds: ReadonlySet<string>;
  readonly allowedFolderIds: ReadonlySet<string> | null;
  readonly mountedResourceIds: ReadonlySet<string>;
  readonly companionNoteId: string;
  readonly rootFolderId: string | null;
  readonly spaceId: string | null;
}

function contextSessionId(ctx: ExecutionContext): string {
  const fromIds = typeof ctx.ids?.sessionId === 'string' ? ctx.ids.sessionId : '';
  if (fromIds !== '') return fromIds;
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  return typeof compat.session_id === 'string' ? compat.session_id : '';
}

function contextMessageId(ctx: ExecutionContext): string {
  const fromIds = typeof ctx.ids?.messageId === 'string' ? ctx.ids.messageId : '';
  if (fromIds !== '') return fromIds;
  const compat = ctx as ExecutionContext & CanvasExecutionContextCompat;
  return typeof compat.message_id === 'string' ? compat.message_id : '';
}

function companionCanvasNoteId(ctx: ExecutionContext): string {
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

function resolveCanvasTurnScope(conn: SqlExecutor, ctx: ExecutionContext): ResolvedCanvasTurnScope {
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

function isNoteExcludedFromCanvas(
  scope: ResolvedCanvasTurnScope,
  placement: ScopedEntityPlacement,
): boolean {
  if (isHiddenSystemTitle(placement.title)) return true;
  if (placement.folderId !== null && scope.excludedFolderIds.has(placement.folderId)) return true;
  return false;
}

function isNoteAllowedInCanvasScope(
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

function assertNoteWritableInCanvasScope(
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

function emitDstuWatch(ctx: ExecutionContext, event: Record<string, unknown>): void {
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

function emitNoteUpdatedWatch(ctx: ExecutionContext, noteId: string, conn: SqlExecutor): void {
  const note = noteRepository.getNote(noteId, conn);
  if (note === null) {
    notesLog.warn(`[CanvasToolExecutor] skip dstu:change: note not found after write (note_id=${noteId})`);
    return;
  }
  emitDstuWatch(ctx, { type: 'updated', path: noteNodePath(note.id), node: noteWatchNode(note) });
}

function emitNoteDeletedWatch(ctx: ExecutionContext, noteId: string): void {
  emitDstuWatch(ctx, { type: 'deleted', path: noteNodePath(noteId) });
}

function verifyNoteRevision(conn: SqlExecutor, noteId: string, expected: string): void {
  const note = noteRepository.getNote(noteId, conn);
  if (note === null) throw new Error('笔记不存在或已被删除');
  if (note.updatedAt !== expected) throw new Error(noteRevisionConflict(expected, note.updatedAt));
}

function requireExpectedRevision(args: Args, reason: string): string {
  const expected = expectedNoteRevision(args);
  if (expected === null) throw new Error(noteOccRequired(reason));
  return expected;
}

function cancelledReceipt(noteId: string, message: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    status: 'cancelled',
    mode: 'frontend',
    applied: 0,
    totalOps: 1,
    entityIds: [noteId],
    done: [],
    undone: [message],
    message,
    ...extra,
  };
}

export interface CanvasAIEditRequestPayload {
  requestId: string;
  noteId: string;
  operation: 'append' | 'replace' | 'set';
  content?: string;
  search?: string;
  replace?: string;
  isRegex?: boolean;
  section?: string;
  position?: 'section_end' | 'after_heading';
  replaceAll?: boolean;
}

/**
 * `CanvasAIEditRequest` (canvas_executor.rs:69-91) shape for the legacy
 * `canvas:ai-edit-request` path. The ACR write path uses `apply_ops` instead.
 */
export function buildCanvasAIEditRequest(
  toolName: string,
  requestId: string,
  noteId: string,
  args: Args,
): CanvasAIEditRequestPayload {
  const stripped = stripCanvasBuiltinPrefix(toolName);
  if (stripped === canvasToolNames.NOTE_APPEND) {
    const payload: CanvasAIEditRequestPayload = { requestId, noteId, operation: 'append' };
    const content = stringArg(args, 'content');
    if (content !== null) payload.content = content;
    const section = stringArg(args, 'section');
    if (section !== null) payload.section = section;
    const position = parseAppendPosition(args);
    if (position !== null) payload.position = position;
    return payload;
  }
  if (stripped === canvasToolNames.NOTE_REPLACE) {
    const payload: CanvasAIEditRequestPayload = { requestId, noteId, operation: 'replace' };
    const search = stringArg(args, 'search');
    if (search !== null) payload.search = search;
    const replace = stringArg(args, 'replace');
    if (replace !== null) payload.replace = replace;
    const flag = args.is_regex ?? args.isRegex;
    if (typeof flag === 'boolean') payload.isRegex = flag;
    const section = optionalSection(args);
    if (section !== null) payload.section = section;
    const replaceAll = parseReplaceAll(args);
    if (replaceAll !== undefined) payload.replaceAll = replaceAll;
    return payload;
  }
  if (stripped === canvasToolNames.NOTE_SET) {
    const payload: CanvasAIEditRequestPayload = { requestId, noteId, operation: 'set' };
    const content = stringArg(args, 'content');
    if (content !== null) payload.content = content;
    return payload;
  }
  throw new Error(`未知的 Canvas 写入工具: ${toolName}`);
}

/** Tool executor for `note_*` (chat_v2/tools/canvas_executor.rs). */
export class CanvasToolExecutor {
  private readonly ports: CanvasToolExecutorPorts | null;
  private readonly fullReadIntervals = new Map<string, Array<[number, number]>>();

  constructor(ports?: CanvasToolExecutorPorts) {
    this.ports = ports ?? null;
  }

  canHandle(toolName: string): boolean {
    return isCanvasTool(toolName);
  }

  sensitivityLevel(toolName: string): CanvasToolSensitivity {
    return canvasSensitivityLevel(toolName);
  }

  managesCancellation(toolName: string): boolean {
    return managesCanvasCancellation(toolName);
  }

  name(): string {
    return 'CanvasToolExecutor';
  }

  async execute(call: AgentToolCall, ctx: ExecutionContext): Promise<AgentToolResultInfo> {
    return executeAgentToolWithLifecycle(call, ctx, () => this.run(call, toolArgs(call.arguments), ctx), {
      omitEmptyBlockId: true,
      formatError: error => {
        const message = toolErrorText(error);
        notesLog.warn(`[CanvasToolExecutor] Tool ${call.name} failed: ${message}`);
        return message;
      },
      warn: message => notesLog.warn(`[CanvasToolExecutor] ${message}`),
    });
  }

  private requirePorts(): CanvasToolExecutorPorts {
    if (this.ports === null) throw new Error('Canvas 工具不可用：NotesManager 未初始化');
    return this.ports;
  }

  private async run(call: AgentToolCall, args: Args, ctx: ExecutionContext): Promise<unknown> {
    const ports = this.requirePorts();
    const conn = ports.conn();
    const scope = resolveCanvasTurnScope(conn, ctx);
    const stripped = stripCanvasBuiltinPrefix(call.name);
    if (stripped === canvasToolNames.NOTE_REVIEW) {
      return this.review(ports, args, ctx, scope);
    }
    if (stripped === canvasToolNames.NOTE_LINKS) {
      return this.links(ports, args, ctx, scope);
    }
    const noNoteIdRequired = stripped === canvasToolNames.NOTE_LIST
      || stripped === canvasToolNames.NOTE_SEARCH
      || stripped === canvasToolNames.NOTE_CREATE;
    const explicitNoteId = stringArg(args, 'noteId') ?? stringArg(args, 'note_id');
    const cleanedExplicitId = explicitNoteId !== null ? rustTrim(explicitNoteId) : '';
    const requiresExplicitTarget = stripped === canvasToolNames.NOTE_SET
      || stripped === canvasToolNames.NOTE_REPLACE
      || stripped === canvasToolNames.NOTE_DELETE
      || stripped === canvasToolNames.NOTE_UPDATE_TAGS;
    if (requiresExplicitTarget && cleanedExplicitId.length === 0) {
      const inferred = companionCanvasNoteId(ctx);
      if (inferred.length > 0) {
        throw new Error(companionImplicitWriteDenied(stripped, inferred));
      }
    }
    const noteId = noNoteIdRequired ? '' : (cleanedExplicitId.length > 0
      ? cleanedExplicitId
      : companionCanvasNoteId(ctx));
    if (!noNoteIdRequired && noteId.length === 0) {
      throw new Error('Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
    }
    switch (stripped) {
      case canvasToolNames.NOTE_READ: return this.read(ports, noteId, args, ctx, scope);
      case canvasToolNames.NOTE_LIST: return this.list(ports, args, scope);
      case canvasToolNames.NOTE_SEARCH: return this.search(ports, args, scope);
      case canvasToolNames.NOTE_CREATE: return this.create(ports, args, ctx, scope);
      case canvasToolNames.NOTE_DELETE: return this.remove(ports, noteId, args, ctx, scope);
      case canvasToolNames.NOTE_UPDATE_TAGS: return this.updateTags(ports, noteId, args, ctx, scope);
      case canvasToolNames.NOTE_APPEND:
      case canvasToolNames.NOTE_REPLACE:
      case canvasToolNames.NOTE_SET:
        return this.writeWithAcr(ports, call, stripped, noteId, args, ctx, scope);
      default:
        throw new Error(`未知的 Canvas 工具: ${call.name}`);
    }
  }

  private review(
    ports: CanvasToolExecutorPorts,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const rawKind = stringArg(args, 'target_kind') ?? stringArg(args, 'targetKind');
    const explicitMindmapId = stringArg(args, 'mindmap_id') ?? stringArg(args, 'mindmapId');
    const targetKind: 'note' | 'mindmap' = rawKind === 'mindmap' || (rawKind === null && explicitMindmapId !== null)
      ? 'mindmap'
      : rawKind === 'note' || rawKind === null
        ? 'note'
        : (() => { throw new Error(`不支持的审阅目标类型: ${rawKind}`); })();

    const inferredNoteId = companionCanvasNoteId(ctx);
    const rawTargetId = stringArg(args, 'target_id')
      ?? stringArg(args, 'targetId')
      ?? (targetKind === 'mindmap'
        ? explicitMindmapId
        : (stringArg(args, 'note_id') ?? stringArg(args, 'noteId') ?? (inferredNoteId !== '' ? inferredNoteId : null)));
    const targetId = rawTargetId !== null ? rustTrim(rawTargetId) : '';
    if (targetId.length === 0) {
      throw new Error(targetKind === 'mindmap'
        ? '审阅思维导图缺少必需参数: target_id（或 mindmap_id）'
        : 'Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
    }

    const rawFindings = args.findings;
    if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
      throw new Error('缺少必需参数: findings（至少提供一条审阅意见）');
    }
    if (rawFindings.length > 50) {
      throw new Error('单次审阅最多包含 50 条 findings');
    }

    const parsedFindings = rawFindings.map((entry, index) => normalizeReviewFindingInput(entry, index, targetKind));
    const expectedRevision = expectedNoteRevision(args);
    const summaryRaw = stringArg(args, 'summary');
    const summary = summaryRaw !== null && rustTrim(summaryRaw).length > 0 ? rustTrim(summaryRaw) : null;
    const conn = ports.conn();

    if (targetKind === 'note') {
      const placement = getNoteScopePlacement(conn, targetId);
      if (!isNoteAllowedInCanvasScope(scope, targetId, placement, true)) {
        throw new Error('笔记不存在或已被删除');
      }
      const found = noteRepository.getNoteWithContent(targetId, conn);
      if (found === null) throw new Error('笔记不存在或已被删除');
      const [note, body] = found;
      if (isHiddenSystemTitle(note.title)) throw new Error('笔记不存在或已被删除');
      const baselineOutdated = expectedRevision !== null && expectedRevision !== note.updatedAt;
      let candidateMarkdown = body;
      let appliedSuggestionCount = 0;

      const resolvedFindings = parsedFindings.map((finding) => {
        const sectionOffsets = finding.section !== null
          ? resolveMarkdownSectionOffsets(body, finding.section)
          : null;
        const sectionMatched = finding.section === null || sectionOffsets !== null;
        let quoteOffset = -1;
        if (finding.quotedText !== null) {
          if (finding.section === null) {
            quoteOffset = body.indexOf(finding.quotedText);
          } else if (sectionOffsets !== null) {
            const bodySlice = body.slice(sectionOffsets.bodyStart, sectionOffsets.end);
            const bodyLocalIdx = bodySlice.indexOf(finding.quotedText);
            if (bodyLocalIdx >= 0) {
              quoteOffset = sectionOffsets.bodyStart + bodyLocalIdx;
            } else if (rustTrim(finding.quotedText).startsWith('#')) {
              const fullSlice = body.slice(sectionOffsets.headingStart, sectionOffsets.end);
              const fullLocalIdx = fullSlice.indexOf(finding.quotedText);
              if (fullLocalIdx >= 0) {
                quoteOffset = sectionOffsets.headingStart + fullLocalIdx;
              }
            }
          }
        }
        const anchorMatched = finding.quotedText !== null ? quoteOffset >= 0 : sectionMatched;
        if (
          !baselineOutdated
          && anchorMatched
          && finding.quotedText !== null
          && finding.suggestedReplacement !== null
        ) {
          const replacement = finding.suggestedReplacement;
          if (finding.section !== null) {
            const candOffsets = resolveMarkdownSectionOffsets(candidateMarkdown, finding.section);
            if (candOffsets !== null) {
              const candBodySlice = candidateMarkdown.slice(candOffsets.bodyStart, candOffsets.end);
              if (candBodySlice.includes(finding.quotedText)) {
                candidateMarkdown = candidateMarkdown.slice(0, candOffsets.bodyStart)
                  + candBodySlice.replace(finding.quotedText, () => replacement)
                  + candidateMarkdown.slice(candOffsets.end);
                appliedSuggestionCount += 1;
              } else if (rustTrim(finding.quotedText).startsWith('#')) {
                const candFullSlice = candidateMarkdown.slice(candOffsets.headingStart, candOffsets.end);
                if (candFullSlice.includes(finding.quotedText)) {
                  candidateMarkdown = candidateMarkdown.slice(0, candOffsets.headingStart)
                    + candFullSlice.replace(finding.quotedText, () => replacement)
                    + candidateMarkdown.slice(candOffsets.end);
                  appliedSuggestionCount += 1;
                }
              }
            }
          } else if (candidateMarkdown.includes(finding.quotedText)) {
            candidateMarkdown = candidateMarkdown.replace(finding.quotedText, () => replacement);
            appliedSuggestionCount += 1;
          }
        }
        return {
          id: finding.id,
          severity: finding.severity,
          ...(finding.blockId !== null ? { blockId: finding.blockId } : {}),
          ...(finding.section !== null ? { section: finding.section } : {}),
          ...(finding.quotedText !== null ? { quotedText: finding.quotedText } : {}),
          explanation: finding.explanation,
          ...(finding.suggestedReplacement !== null ? { suggestedReplacement: finding.suggestedReplacement } : {}),
          anchorMatched,
          ...(quoteOffset >= 0 ? { offset: quoteOffset } : {}),
          canApplySuggestion: !baselineOutdated && anchorMatched && finding.suggestedReplacement !== null,
        };
      });

      return {
        success: true,
        nonDestructive: true,
        sourcePreserved: true,
        targetKind: 'note',
        targetId: note.id,
        noteId: note.id,
        title: note.title,
        baselineRevision: expectedRevision ?? note.updatedAt,
        currentRevision: note.updatedAt,
        baselineOutdated,
        rereadRecommended: baselineOutdated,
        ...(baselineOutdated ? {
          rereadHint: '原笔记版本已更新，审阅意见与原句引用仍已完整保留；如需采纳修改建议，请先调用 note_read 重新读取最新内容。',
        } : {}),
        summary,
        findingCount: resolvedFindings.length,
        findings: resolvedFindings,
        ...(!baselineOutdated && appliedSuggestionCount > 0 ? { candidateMarkdown } : {}),
      };
    }

    // targetKind === 'mindmap'
    const mapPlacement = getMindmapScopePlacement(conn, targetId);
    if (mapPlacement.exists) {
      if (
        isHiddenSystemTitle(mapPlacement.title)
        || (mapPlacement.folderId !== null && scope.excludedFolderIds.has(mapPlacement.folderId))
      ) {
        throw new Error(`思维导图不存在或已被删除: ${targetId}`);
      }
      if (
        scope.allowedFolderIds !== null
        && !(
          (mapPlacement.folderId !== null && scope.allowedFolderIds.has(mapPlacement.folderId))
          || scope.mountedResourceIds.has(targetId)
          || (mapPlacement.resourceId !== null && scope.mountedResourceIds.has(mapPlacement.resourceId))
        )
      ) {
        throw new Error(`思维导图不存在或已被删除: ${targetId}`);
      }
    } else if (scope.allowedFolderIds !== null && !scope.mountedResourceIds.has(targetId)) {
      throw new Error(`思维导图不存在或已被删除: ${targetId}`);
    }

    const services = (ctx as ExecutionContext & { services?: Context }).services;
    const vfsMindmaps = services?.get('vfsRepo')?.mindmaps;
    let mapSnapshot: { id: string; title: string; updatedAt: string; content: string } | null = null;
    if (vfsMindmaps) {
      const meta = vfsMindmaps.getMindmap(conn, targetId);
      const raw = meta && meta.deletedAt === undefined ? vfsMindmaps.getMindmapContent(conn, targetId) : null;
      if (meta && meta.deletedAt === undefined && raw !== null) {
        mapSnapshot = { id: meta.id, title: meta.title, updatedAt: meta.updatedAt, content: raw };
      }
    } else {
      mapSnapshot = noteReviewRepository.readMindmapForReview(conn, targetId);
    }
    if (mapSnapshot === null || isHiddenSystemTitle(mapSnapshot.title)) {
      throw new Error(`思维导图不存在或已被删除: ${targetId}`);
    }

    const nodeIndex = indexMindmapNodesForReview(mapSnapshot.content);
    const baselineOutdated = expectedRevision !== null && expectedRevision !== mapSnapshot.updatedAt;
    const resolvedFindings = parsedFindings.map((finding) => {
      let matchedNode = finding.nodeId !== null ? (nodeIndex.get(finding.nodeId) ?? null) : null;
      if (matchedNode === null && finding.quotedText !== null) {
        const textMatches = [...nodeIndex.values()].filter(node => node.text === finding.quotedText);
        if (textMatches.length === 1) {
          matchedNode = textMatches[0]!;
        }
      }
      const effectiveNodeId = matchedNode?.id ?? finding.nodeId;
      const nodeFound = matchedNode !== null;
      return {
        id: finding.id,
        severity: finding.severity,
        ...(effectiveNodeId !== null ? { nodeId: effectiveNodeId } : {}),
        nodeFound,
        ...(matchedNode !== null ? {
          originalNodeText: matchedNode.text,
          ancestry: matchedNode.ancestry,
        } : {}),
        ...(finding.quotedText !== null ? { quotedText: finding.quotedText } : {}),
        explanation: finding.explanation,
        ...(finding.suggestedReplacement !== null ? { suggestedReplacement: finding.suggestedReplacement } : {}),
        canApplySuggestion: !baselineOutdated && nodeFound && finding.suggestedReplacement !== null,
      };
    });

    return {
      success: true,
      nonDestructive: true,
      sourcePreserved: true,
      targetKind: 'mindmap',
      targetId: mapSnapshot.id,
      mindmapId: mapSnapshot.id,
      title: mapSnapshot.title,
      baselineRevision: expectedRevision ?? mapSnapshot.updatedAt,
      currentRevision: mapSnapshot.updatedAt,
      baselineOutdated,
      rereadRecommended: baselineOutdated,
      ...(baselineOutdated ? {
        rereadHint: '思维导图在审阅期间已更新，审阅批注仍完整保留；在应用节点修改建议前请先重新读取最新导图版本。',
      } : {}),
      summary,
      findingCount: resolvedFindings.length,
      findings: resolvedFindings,
    };
  }

  private recordReadInterval(
    sessionId: string,
    noteId: string,
    updatedAt: string,
    start: number,
    end: number,
  ): void {
    const key = `${sessionId || '__default__'}::${noteId}::${updatedAt}`;
    const existing = this.fullReadIntervals.get(key) ?? [];
    const nextInterval: [number, number] = [Math.max(0, start), Math.max(0, end)];
    const merged: Array<[number, number]> = [...existing, nextInterval]
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const coalesced: Array<[number, number]> = [];
    for (const [s, e] of merged) {
      const prev = coalesced[coalesced.length - 1];
      if (prev !== undefined && s <= prev[1]) {
        prev[1] = Math.max(prev[1], e);
      } else {
        coalesced.push([s, e]);
      }
    }
    if (!this.fullReadIntervals.has(key) && this.fullReadIntervals.size >= MAX_READ_COVERAGE_ENTRIES) {
      const oldest = this.fullReadIntervals.keys().next().value;
      if (oldest !== undefined) this.fullReadIntervals.delete(oldest);
    }
    this.fullReadIntervals.set(key, coalesced);
  }

  private getContiguousReadPrefix(sessionId: string, noteId: string, updatedAt: string): number {
    const key = `${sessionId || '__default__'}::${noteId}::${updatedAt}`;
    const intervals = this.fullReadIntervals.get(key);
    if (!intervals || intervals.length === 0) return 0;
    const first = intervals[0]!;
    if (first[0] > 0) return 0;
    return first[1];
  }

  private queryScopedUnresolvedLinks(
    conn: SqlExecutor,
    scope: ResolvedCanvasTurnScope,
    limit: number,
  ): Array<Record<string, unknown>> {
    const raw = noteRepository.unresolvedLinks(Math.min(200, Math.max(limit, limit * 2)), conn);
    const needPlacements = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
    const placements = needPlacements ? getNotesPlacementMap(conn, raw.map((item) => item.sourceId)) : null;
    const out: Array<Record<string, unknown>> = [];
    for (const row of raw) {
      if (isHiddenSystemTitle(row.sourceTitle) || isHiddenSystemTitle(row.targetTitle)) continue;
      if (placements !== null) {
        const meta = placements.get(row.sourceId) ?? { resourceId: null, folderId: null };
        if (!isNoteAllowedInCanvasScope(scope, row.sourceId, { exists: true, title: row.sourceTitle, ...meta }, false)) {
          continue;
        }
      }
      out.push({
        sourceId: row.sourceId,
        sourceTitle: row.sourceTitle,
        targetTitle: row.targetTitle,
        heading: row.heading,
        alias: row.alias,
        linkType: row.linkType,
        ...this.notePath(conn, row.sourceId),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  private queryScopedLinks(
    conn: SqlExecutor,
    noteId: string,
    scope: ResolvedCanvasTurnScope,
    limit: number,
    includeUnresolved: boolean,
  ): {
    outgoingLinks: Array<Record<string, unknown>>;
    backlinks: Array<Record<string, unknown>>;
    unlinkedMentions: Array<Record<string, unknown>>;
    unresolvedLinks?: Array<Record<string, unknown>>;
  } {
    const needPlacements = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
    const rawOutgoing = noteRepository.outgoingLinksFor(noteId, conn);
    const outgoingTargetIds = rawOutgoing
      .map((item) => item.targetId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const outgoingPlacements = needPlacements && outgoingTargetIds.length > 0
      ? getNotesPlacementMap(conn, outgoingTargetIds)
      : null;
    const outgoingLinks = rawOutgoing
      .filter((item) => !isHiddenSystemTitle(item.targetTitle))
      .map((item) => {
        let targetId = item.targetId;
        let resolved = item.resolved;
        if (targetId !== null && outgoingPlacements !== null) {
          const meta = outgoingPlacements.get(targetId) ?? { resourceId: null, folderId: null };
          if (!isNoteAllowedInCanvasScope(scope, targetId, { exists: true, title: item.targetTitle, ...meta }, false)) {
            targetId = null;
            resolved = false;
          }
        }
        return {
          targetId,
          targetTitle: item.targetTitle,
          heading: item.heading,
          alias: item.alias,
          linkType: item.linkType,
          resolved,
        };
      });

    const rawBacklinks = noteRepository.backlinksFor(noteId, conn);
    const backlinkPlacements = needPlacements && rawBacklinks.length > 0
      ? getNotesPlacementMap(conn, rawBacklinks.map((item) => item.sourceId))
      : null;
    const backlinks = rawBacklinks
      .filter((item) => {
        if (isHiddenSystemTitle(item.sourceTitle)) return false;
        if (backlinkPlacements !== null) {
          const meta = backlinkPlacements.get(item.sourceId) ?? { resourceId: null, folderId: null };
          if (!isNoteAllowedInCanvasScope(scope, item.sourceId, { exists: true, title: item.sourceTitle, ...meta }, false)) {
            return false;
          }
        }
        return true;
      })
      .map((item) => ({
        sourceId: item.sourceId,
        sourceTitle: item.sourceTitle,
        heading: item.heading,
        alias: item.alias,
        sourceUpdatedAt: item.sourceUpdatedAt,
        ...this.notePath(conn, item.sourceId),
      }));

    const rawMentions = noteRepository.unlinkedMentionCandidates(noteId, Math.min(100, limit * 2), conn);
    const mentionPlacements = needPlacements && rawMentions.length > 0
      ? getNotesPlacementMap(conn, rawMentions.map(([candidate]) => candidate.id))
      : null;
    const unlinkedMentions: Array<Record<string, unknown>> = [];
    for (const [candidate, snippet] of rawMentions) {
      if (isHiddenSystemTitle(candidate.title)) continue;
      if (mentionPlacements !== null) {
        const meta = mentionPlacements.get(candidate.id) ?? { resourceId: candidate.resourceId ?? null, folderId: null };
        if (!isNoteAllowedInCanvasScope(scope, candidate.id, { exists: true, title: candidate.title, ...meta }, false)) {
          continue;
        }
      }
      const [boundedSnippet] = takeChars(snippet ?? '', 300);
      unlinkedMentions.push({
        id: candidate.id,
        title: candidate.title,
        snippet: boundedSnippet,
        ...this.notePath(conn, candidate.id),
      });
      if (unlinkedMentions.length >= limit) break;
    }

    return {
      outgoingLinks,
      backlinks,
      unlinkedMentions,
      ...(includeUnresolved ? { unresolvedLinks: this.queryScopedUnresolvedLinks(conn, scope, limit) } : {}),
    };
  }

  private links(
    ports: CanvasToolExecutorPorts,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const conn = ports.conn();
    const rawLimit = args.limit;
    const limit = typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 50)
      : 20;
    const includeUnresolved = (args.include_unresolved ?? args.includeUnresolved) === true;
    const explicitId = stringArg(args, 'note_id') ?? stringArg(args, 'noteId');
    const cleanedExplicitId = explicitId !== null ? rustTrim(explicitId) : '';
    const noteId = cleanedExplicitId.length > 0 ? cleanedExplicitId : companionCanvasNoteId(ctx);

    if (noteId.length === 0) {
      if (includeUnresolved) {
        return {
          success: true,
          noteId: null,
          outgoingLinks: [],
          backlinks: [],
          unlinkedMentions: [],
          unresolvedLinks: this.queryScopedUnresolvedLinks(conn, scope, limit),
        };
      }
      throw new Error('Canvas 工具缺少必需参数: noteId（请确保已选择笔记或在工具参数中指定）');
    }

    const placement = getNoteScopePlacement(conn, noteId);
    if (!isNoteAllowedInCanvasScope(scope, noteId, placement, true)) {
      throw new Error('笔记不存在或已被删除');
    }
    const note = noteRepository.getNote(noteId, conn);
    if (note === null || isHiddenSystemTitle(note.title)) {
      throw new Error('笔记不存在或已被删除');
    }

    const graph = this.queryScopedLinks(conn, noteId, scope, limit, includeUnresolved);
    return {
      success: true,
      noteId,
      title: note.title,
      ...graph,
    };
  }

  private read(
    ports: CanvasToolExecutorPorts,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const conn = ports.conn();
    const placement = getNoteScopePlacement(conn, noteId);
    if (!isNoteAllowedInCanvasScope(scope, noteId, placement, true)) {
      throw new Error('笔记不存在或已被删除');
    }
    const found = noteRepository.getNoteWithContent(noteId, conn);
    if (found === null) throw new Error('笔记不存在或已被删除');
    const [note, body] = found;
    if (isHiddenSystemTitle(note.title)) throw new Error('笔记不存在或已被删除');
    const section = optionalSection(args);
    let content: string;
    if (section !== null) {
      const extracted = readMarkdownSection(body, section);
      if (extracted === null) throw new Error(`章节 '${section}' 未找到`);
      content = extracted;
    } else {
      content = body;
    }

    const rawOffset = args.offset;
    if (rawOffset !== undefined && (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
      throw new Error('offset 必须是大于等于 0 的整数');
    }
    const rawMaxChars = args.max_chars ?? args.maxChars;
    if (rawMaxChars !== undefined && (typeof rawMaxChars !== 'number' || !Number.isSafeInteger(rawMaxChars) || rawMaxChars < 1)) {
      throw new Error('max_chars 必须是大于等于 1 的整数');
    }
    const maxChars = rawMaxChars !== undefined
      ? Math.min(rawMaxChars, MAX_READ_CHARS)
      : DEFAULT_READ_MAX_CHARS;

    const codepoints = Array.from(content);
    const totalChars = codepoints.length;
    const effectiveOffset = rawOffset !== undefined ? Math.min(rawOffset, totalChars) : 0;
    const slicedPoints = codepoints.slice(effectiveOffset, effectiveOffset + maxChars);
    const slicedContent = slicedPoints.join('');
    const returnedChars = slicedPoints.length;
    const hasMore = effectiveOffset + returnedChars < totalChars;
    const truncated = effectiveOffset > 0 || hasMore;
    const nextOffset = hasMore ? effectiveOffset + returnedChars : null;

    if (section === null) {
      this.recordReadInterval(
        contextSessionId(ctx),
        noteId,
        note.updatedAt,
        effectiveOffset,
        effectiveOffset + returnedChars,
      );
    }

    const headings = extractMarkdownHeadings(body);
    const includeLinks = (args.include_links ?? args.includeLinks) === true;
    const linkGraph = includeLinks ? this.queryScopedLinks(conn, noteId, scope, 20, false) : null;

    const trimmedTitle = (note.title ?? '').trim();
    const isUntitled =
      trimmedTitle.length === 0 ||
      trimmedTitle === '无标题笔记' ||
      trimmedTitle.toLowerCase() === 'untitled' ||
      trimmedTitle.toLowerCase() === 'untitled note';
    return {
      noteId,
      title: note.title,
      isUntitled,
      content: slicedContent,
      wordCount: totalChars,
      totalChars,
      offset: effectiveOffset,
      maxChars,
      returnedChars,
      hasMore,
      nextOffset,
      truncated,
      isSection: section !== null,
      headings,
      ...(linkGraph !== null ? linkGraph : {}),
      updatedAt: note.updatedAt,
      updated_at: note.updatedAt,
    };
  }

  private list(
    ports: CanvasToolExecutorPorts,
    args: Args,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const conn = ports.conn();
    const page = positiveInteger(args.page, 1);
    const pageSize = canvasPageSize(args, DEFAULT_PAGE_SIZE);
    const tags = stringArrayArg(args.tags);
    const favoritesOnly = (args.favoritesOnly ?? args.favorites_only) === true;
    const rawFolder = args.folderId ?? args.folder_id;
    const folderId = typeof rawFolder === 'string' && rustTrim(rawFolder).length > 0 ? rustTrim(rawFolder) : undefined;
    if (folderId !== undefined) {
      if (folderId !== 'root' && scope.excludedFolderIds.has(folderId)) {
        return { notes: [], total: 0, page, pageSize, hasMore: false };
      }
      if (scope.allowedFolderIds !== null && (folderId === 'root' || !scope.allowedFolderIds.has(folderId))) {
        return { notes: [], total: 0, page, pageSize, hasMore: false };
      }
    }
    const notes = folderId !== undefined
      ? noteRepository.listNotesByFolder(folderId === 'root' ? null : folderId, 0xFFFF_FFFF, 0, conn)
        .map((note) => ({
          id: note.id, title: note.title, tags: note.tags,
          isFavorite: note.isFavorite, updatedAt: note.updatedAt,
        }))
      : listNotesMeta(conn).map((note) => ({
        id: note.id, title: note.title, tags: note.tags,
        isFavorite: note.is_favorite, updatedAt: note.updated_at,
      }));
    const needPlacements = scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
    const placements = needPlacements ? getNotesPlacementMap(conn, notes.map((note) => note.id)) : null;
    const filtered = notes.filter((note) => {
      if (isHiddenSystemTitle(note.title)) return false;
      if (placements !== null) {
        const meta = placements.get(note.id) ?? { resourceId: null, folderId: null };
        if (!isNoteAllowedInCanvasScope(scope, note.id, { exists: true, title: note.title, ...meta }, false)) {
          return false;
        }
      }
      if (favoritesOnly && !note.isFavorite) return false;
      if (tags !== undefined && !tags.every((tag) => note.tags.includes(tag))) return false;
      return true;
    });
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const end = Math.min(start + pageSize, total);
    const pageItems = start < total ? filtered.slice(start, end) : [];
    const notesWithPaths = pageItems.map((note) => ({ ...note, ...this.notePath(conn, note.id) }));
    return { notes: notesWithPaths, total, page, pageSize, hasMore: end < total };
  }

  /**
   * Path enrichment for `note_list` / `note_search`: every summary carries a
   * DSTU path whose last segment is the note ID, so the Agent can pass it
   * straight to `dstu_rename` / `dstu_move`.
   */
  private notePath(conn: ReturnType<CanvasToolExecutorPorts['conn']>, noteId: string):
  { path: string; folderId: string | null } {
    let location: ReturnType<typeof noteRepository.getNoteLocation>;
    try { location = noteRepository.getNoteLocation(noteId, conn); }
    catch { location = null; }
    if (location === null) return { path: `/${noteId}`, folderId: null };
    const folderPath = location.folderPath === '' || location.folderPath === '/'
      ? '' : location.folderPath.replace(/^\/+|\/+$/g, '');
    return {
      path: folderPath === '' ? `/${noteId}` : `/${folderPath}/${noteId}`,
      folderId: location.folderId ?? null,
    };
  }

  /**
   * Rust `canvas_executor.rs::execute_search` calls `notes_manager.search_notes_lance`,
   * but in VFS mode that function short-circuits to `search_notes_vfs`
   * (`notes_manager.rs:618-632`), which delegates to
   * `VfsNoteRepo::search_notes_with_snippets` (`notes_manager.rs:717-737`):
   * FTS5 bm25 ranking first, LIKE fallback on an FTS error. The Host uses the
   * same repository method; it is not a Lance-to-FTS algorithm substitution.
   *
   * Preserved branches: `page`, `page_size`/`limit` clamp 1..20 (default 10),
   * `search_limit = page*page_size+1` capped at 201, `folder_id` filtering via
   * folder membership, snippet truncation to 2,000 chars, and repository
   * errors surfacing as "搜索笔记失败: …".
   */
  private search(
    ports: CanvasToolExecutorPorts,
    args: Args,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const rawQuery = args.query;
    if (typeof rawQuery !== 'string') throw new Error('缺少必需参数: query');
    if (rustTrim(rawQuery).length === 0) throw new Error('搜索关键词不能为空');
    const conn = ports.conn();
    const page = positiveInteger(args.page, 1);
    const pageSize = canvasPageSize(args, DEFAULT_SEARCH_PAGE_SIZE);
    const searchLimit = Math.min(page * pageSize + 1, MAX_SEARCH_FANOUT);
    const rawFolder = args.folder_id ?? args.folderId;
    const folderId = typeof rawFolder === 'string' && rustTrim(rawFolder).length > 0 ? rustTrim(rawFolder) : undefined;
    if (folderId !== undefined) {
      if (folderId !== 'root' && scope.excludedFolderIds.has(folderId)) {
        return { results: [], count: 0, page, pageSize, hasMore: false, total: 0, totalExact: true };
      }
      if (scope.allowedFolderIds !== null && (folderId === 'root' || !scope.allowedFolderIds.has(folderId))) {
        return { results: [], count: 0, page, pageSize, hasMore: false, total: 0, totalExact: true };
      }
    }
    const needExpandedFetch =
      folderId !== undefined || scope.excludedFolderIds.size > 0 || scope.allowedFolderIds !== null;
    const fetchLimit = needExpandedFetch ? MAX_SEARCH_FANOUT : searchLimit;
    let hits;
    try {
      hits = noteRepository.searchNotesWithSnippets(rawQuery, fetchLimit, conn);
    } catch (error) {
      throw new Error(`搜索笔记失败: ${toolErrorText(error)}`);
    }
    const placements = needExpandedFetch
      ? getNotesPlacementMap(conn, hits.map(([note]) => note.id))
      : null;
    const filteredAll = hits.filter(([note]) => {
      if (isHiddenSystemTitle(note.title)) return false;
      if (placements !== null) {
        const meta = placements.get(note.id) ?? { resourceId: note.resourceId ?? null, folderId: null };
        if (!isNoteAllowedInCanvasScope(scope, note.id, { exists: true, title: note.title, ...meta }, false)) {
          return false;
        }
        if (folderId !== undefined) {
          const expectedFolder = folderId === 'root' ? null : folderId;
          return meta.folderId === expectedFolder;
        }
        return true;
      }
      return true;
    });
    const filtered = filteredAll.slice(0, searchLimit);
    const items = filtered.map(([, snippet]) => {
      const text = snippet ?? '';
      const [bounded, truncated] = takeChars(text, SNIPPET_TRUNCATE_CHARS);
      return { id: '', title: '', snippet: bounded, truncated };
    });
    // Fill id/title from the paired note without re-reading the repository.
    for (let index = 0; index < items.length; index += 1) {
      const [note] = filtered[index] as [import('../api.ts').VfsNote, string | null];
      (items[index] as { id: string }).id = note.id;
      (items[index] as { title: string }).title = note.title;
    }
    const totalExact = items.length < searchLimit;
    const start = (page - 1) * pageSize;
    const end = Math.min(start + pageSize, items.length);
    const pageItems = start < items.length ? items.slice(start, end) : [];
    const resultsWithPaths = pageItems.map((item) => ({ ...item, ...this.notePath(conn, item.id) }));
    return {
      results: resultsWithPaths,
      count: resultsWithPaths.length,
      page,
      pageSize,
      hasMore: end < items.length,
      total: items.length,
      totalExact,
    };
  }

  private create(
    ports: CanvasToolExecutorPorts,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const rawTitle = args.title;
    if (typeof rawTitle !== 'string') throw new Error('缺少必需参数: title');
    if (rustTrim(rawTitle).length === 0) throw new Error('笔记标题不能为空');
    if (isHiddenSystemTitle(rawTitle)) {
      throw new Error('禁止通过 note_create 创建系统保留命名（__*__）的笔记');
    }
    const content = stringArg(args, 'content') ?? '';
    const tags = stringArrayArg(args.tags) ?? [];
    const rawFolder = args.folder_id ?? args.folderId;
    const explicitFolderArg = typeof rawFolder === 'string' && rustTrim(rawFolder).length > 0
      ? rustTrim(rawFolder)
      : null;

    let folderId: string | null;
    if (explicitFolderArg !== null) {
      folderId = explicitFolderArg === 'root' ? null : explicitFolderArg;
      if (folderId !== null && scope.excludedFolderIds.has(folderId)) {
        throw new Error('目标文件夹属于系统或记忆目录，禁止通过 note_create 写入');
      }
      if (scope.allowedFolderIds !== null && (folderId === null || !scope.allowedFolderIds.has(folderId))) {
        throw new Error('目标文件夹不在当前学习空间允许范围内，禁止跨空间创建笔记');
      }
    } else {
      folderId = scope.rootFolderId;
      if (folderId !== null && scope.excludedFolderIds.has(folderId)) {
        throw new Error('目标文件夹属于系统或记忆目录，禁止通过 note_create 写入');
      }
      if (scope.allowedFolderIds !== null && (folderId === null || !scope.allowedFolderIds.has(folderId))) {
        throw new Error('当前学习空间未绑定可用的根文件夹，请显式指定学习空间内的 folder_id');
      }
    }

    const origin = {
      kind: 'chat',
      sessionId: contextSessionId(ctx),
      messageId: contextMessageId(ctx),
    };
    const { payload, noteId } = createNoteInVfs(
      ports.conn(), rawTitle, content, tags, folderId, origin);
    emitNoteUpdatedWatch(ctx, noteId, ports.conn());
    return payload;
  }

  private remove(
    ports: CanvasToolExecutorPorts,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const conn = ports.conn();
    assertNoteWritableInCanvasScope(conn, noteId, scope);
    const expected = requireExpectedRevision(
      args, '软删除笔记前必须提供 note_read 返回的 expected_updated_at');
    const note = noteRepository.getNote(noteId, conn);
    if (note === null) throw new Error(`笔记不存在: ${noteId}`);
    noteRepository.deleteNoteIfVersion(noteId, expected, conn);
    emitNoteDeletedWatch(ctx, noteId);
    return {
      success: true,
      noteId,
      path: noteNodePath(noteId),
      softDeleted: true,
      reversible: true,
      restoreWith: 'builtin-dstu_restore',
    };
  }

  private updateTags(
    ports: CanvasToolExecutorPorts,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Record<string, unknown> {
    const conn = ports.conn();
    assertNoteWritableInCanvasScope(conn, noteId, scope);
    const expected = requireExpectedRevision(
      args, '更新笔记标签前必须提供 note_read 返回的 expected_updated_at');
    const rawTags = args.tags;
    if (!Array.isArray(rawTags) || !rawTags.every((tag) => typeof tag === 'string')) {
      throw new Error('tags 必须是字符串数组');
    }
    const tags = rawTags as string[];
    if (tags.some((tag) => rustTrim(tag).length === 0)) {
      throw new Error('tags 不允许包含空字符串');
    }
    const previous = noteRepository.getNote(noteId, conn);
    if (previous === null) throw new Error(`笔记不存在: ${noteId}`);
    const updated = noteRepository.updateNote(noteId, { tags, expectedUpdatedAt: expected }, conn);
    emitNoteUpdatedWatch(ctx, updated.id, conn);
    return {
      success: true,
      noteId: updated.id,
      tags: updated.tags,
      previousTags: previous.tags,
      updatedAt: updated.updatedAt,
      reversible: true,
    };
  }

  private async writeWithAcr(
    ports: CanvasToolExecutorPorts,
    call: AgentToolCall,
    stripped: string,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
    scope: ResolvedCanvasTurnScope,
  ): Promise<Record<string, unknown>> {
    const conn = ports.conn();
    assertNoteWritableInCanvasScope(conn, noteId, scope);
    if (stripped === canvasToolNames.NOTE_SET) {
      const expected = requireExpectedRevision(
        args, '笔记写入缺少 expected_updated_at');
      verifyNoteRevision(conn, noteId, expected);
      const current = noteRepository.getNoteWithContent(noteId, conn);
      if (current !== null) {
        const totalChars = charCount(current[1]);
        if (totalChars > DEFAULT_READ_MAX_CHARS && args.allow_partial_overwrite !== true) {
          const coveredChars = this.getContiguousReadPrefix(contextSessionId(ctx), noteId, expected);
          if (coveredChars < totalChars) {
            throw new Error(noteTruncatedReadGuard(noteId, totalChars, coveredChars));
          }
        }
      }
    }
    const receipt = await this.tryFrontendDelegate(ports, call, stripped, noteId, args, ctx);
    if (receipt !== null) return receipt;
    const output = await this.writeBackend(ports, stripped, noteId, args, ctx);
    return { ...output, message: BACKEND_FALLBACK_MESSAGE, mode: 'backend' };
  }

  private async writeBackend(
    ports: CanvasToolExecutorPorts,
    stripped: string,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
  ): Promise<Record<string, unknown>> {
    const expected = requireExpectedRevision(
      args, '笔记后端 read-modify-write 缺少 expected_updated_at');
    const conn = ports.conn();
    const before = noteRepository.getNoteWithContent(noteId, conn);
    if (before === null) throw new Error('读取笔记失败: 笔记不存在或已被删除');
    const [, beforeContent] = before;
    if (stripped === canvasToolNames.NOTE_APPEND) {
      const content = stringArg(args, 'content');
      if (content === null) throw new Error('缺少必需参数: content');
      const section = optionalSection(args);
      const position = parseAppendPosition(args);
      const after = appendMarkdownContent(beforeContent, content, section, position);
      let updated;
      try {
        updated = noteRepository.updateNote(noteId, { content: after, expectedUpdatedAt: expected }, conn);
      } catch (error) {
        throw new Error(noteCasError('追加内容 CAS 失败', toolErrorText(error), isRevisionConflict(error)));
      }
      emitNoteUpdatedWatch(ctx, noteId, conn);
      return {
        noteId,
        success: true,
        affectedCount: charCount(content),
        backendExecuted: true,
        beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
        afterPreview: takeChars(after, PREVIEW_CHARS),
        addedContent: takeChars(content, ADDED_CONTENT_CHARS),
        updatedAt: updated.updatedAt,
      };
    }
    if (stripped === canvasToolNames.NOTE_SET) {
      const content = stringArg(args, 'content');
      if (content === null) throw new Error('缺少必需参数: content');
      let updated;
      try {
        updated = noteRepository.updateNote(noteId, { content, expectedUpdatedAt: expected }, conn);
      } catch (error) {
        throw new Error(noteCasError('设置内容 CAS 失败', toolErrorText(error), isRevisionConflict(error)));
      }
      emitNoteUpdatedWatch(ctx, noteId, conn);
      return {
        noteId,
        success: true,
        wordCount: charCount(content),
        backendExecuted: true,
        beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
        afterPreview: takeChars(content, PREVIEW_CHARS),
        updatedAt: updated.updatedAt,
      };
    }
    if (stripped === canvasToolNames.NOTE_REPLACE) {
      const search = stringArg(args, 'search');
      if (search === null) throw new Error('缺少必需参数: search');
      if (search.length === 0) throw new Error('搜索模式不能为空');
      const replacement = stringArg(args, 'replace');
      if (replacement === null) throw new Error('缺少必需参数: replace');
      const flag = args.isRegex ?? args.is_regex;
      const isRegex = typeof flag === 'boolean' ? flag : false;
      const section = optionalSection(args);
      const replaceAll = parseReplaceAll(args) ?? true;
      let replaced;
      try {
        replaced = await replaceContent(
          beforeContent,
          search,
          replacement,
          isRegex,
          ports.nativeRegex?.(),
          { section, replaceAll },
        );
      } catch (error) {
        throw new Error(toolErrorText(error));
      }
      if (replaced.count === 0) throw new Error('未找到要替换的内容');
      let updated;
      try {
        updated = noteRepository.updateNote(
          noteId, { content: replaced.next, expectedUpdatedAt: expected }, conn);
      } catch (error) {
        throw new Error(noteCasError('替换内容 CAS 失败', toolErrorText(error), isRevisionConflict(error)));
      }
      emitNoteUpdatedWatch(ctx, noteId, conn);
      return {
        noteId,
        success: true,
        replaceCount: replaced.count,
        backendExecuted: true,
        newWordCount: charCount(replaced.next),
        searchPattern: search,
        replaceWith: replacement,
        ...(section !== null ? { section } : {}),
        beforePreview: takeChars(beforeContent, PREVIEW_CHARS),
        afterPreview: takeChars(replaced.next, PREVIEW_CHARS),
        updatedAt: updated.updatedAt,
      };
    }
    throw new Error(`未知的写入操作: ${stripped}`);
  }

  /** R1-03: probe → frontend apply_ops; null means the backend path may run. */
  private async tryFrontendDelegate(
    ports: CanvasToolExecutorPorts,
    call: AgentToolCall,
    stripped: string,
    noteId: string,
    args: Args,
    ctx: ExecutionContext,
  ): Promise<Record<string, unknown> | null> {
    const expected = requireExpectedRevision(args, '笔记写入缺少 expected_updated_at');
    const acr = ports.acr;
    if (acr === null || acr === undefined) return null;
    const conn = ports.conn();
    verifyNoteRevision(conn, noteId, expected);

    const gates = acr.gates();
    let enabled: boolean;
    try {
      enabled = notesAgentBridge().isWorkbenchAgentDelegationEnabled(gates);
    } catch (error) {
      throw new Error(destructiveProbeUnavailable(
        `ACR 闸门状态不可用: ${toolErrorText(error)}`));
    }
    if (!enabled) {
      notesLog.debug('[CanvasToolExecutor] ACR dual gate disabled; use OCC backend data plane');
      return null;
    }

    const events = acr.eventsForCall === undefined ? acr.events : acr.eventsForCall(ctx);
    if (events === null) {
      throw new Error(destructiveProbeUnavailable(
        'ACR 前端委托缺少发起工具调用的窗口（ExecutionContext.window_ref）'));
    }
    const bridgeCtx = {
      sessionId: contextSessionId(ctx),
      toolCallId: call.id,
      events,
      cancel: ctx.cancel,
      logger: acr.logger,
      ...(acr.uuid === undefined ? {} : { uuid: acr.uuid }),
      ...(acr.drainMs === undefined ? {} : { drainMs: acr.drainMs }),
    };
    const target = { typeId: 'note', resourceId: noteId };

    let probe;
    try {
      probe = await notesAgentBridge().acrBridgeCall(
        bridgeCtx, 'probe', { target }, notesAgentBridge().probeTimeoutMs);
    } catch (error) {
      const message = toolErrorText(error);
      if (notesAgentBridge().isBridgeCancelled(message)) {
        return cancelledReceipt(noteId, '用户取消；未写入。请根据 done/undone 继续，勿原样重试。');
      }
      throw new Error(destructiveProbeUnavailable(`笔记写入的 probe 失败: ${message}`));
    }
    if (!probe.ok) {
      throw new Error(destructiveProbeUnavailable(
        `笔记写入的 probe 被拒绝: ${probe.error ?? '未知错误'}`));
    }
    const probeData = (probe.data ?? null) as Record<string, unknown> | null;
    const probeState = extractProbeState(probeData);
    if (probeState === null) {
      throw new Error(destructiveProbeUnavailable('笔记写入的 probe 回执缺少有效 state'));
    }
    const rawWindowId = probeData?.windowId;
    const windowId = typeof rawWindowId === 'string' && rustTrim(rawWindowId).length > 0
      ? rawWindowId : null;
    if (!shouldDelegateFrontend(probeState)) {
      notesLog.info(`[CanvasToolExecutor] ACR probe state=${probeState}, fallback backend`);
      if (!isSafeBackendFallbackState(probeState)) {
        throw new Error(destructiveProbeUnavailable(
          `probe state=${probeState} 未证明编辑器可安全回落`));
      }
      return null;
    }
    if (windowId === null) {
      throw new Error(destructiveProbeUnavailable('probe 声称可前端委托，但未返回精确 windowId'));
    }
    if (typeof ctx.isCancelled === 'function' && ctx.isCancelled()) {
      return cancelledReceipt(
        noteId, '用户在提交写入前取消；未改动笔记，不可自动重试。', { retryable: false });
    }
    // Probe/feature-gate I/O may take long enough for another writer to advance the note.
    verifyNoteRevision(conn, noteId, expected);

    const { op, destructive } = buildNoteAgentOp(stripped, args);
    const opLabel = typeof op.label === 'string' ? op.label : 'note op';
    const ops = [op];
    const applyTimeout = notesAgentBridge().applyOpsTimeoutMs(1, 'normal');
    let applied;
    try {
      applied = await notesAgentBridge().acrBridgeCall(bridgeCtx, 'apply_ops', {
        target: { typeId: 'note', resourceId: noteId, windowId },
        ops,
        pacing: 'normal',
        destructive,
      }, applyTimeout);
    } catch (error) {
      const message = toolErrorText(error);
      notesLog.warn(`[CanvasToolExecutor] ACR apply_ops bridge error; no backend fallback: ${message}`);
      return notesAgentBridge().uncertainApplyReceipt([noteId], [opLabel], message);
    }
    if (!applied.ok) {
      const error = applied.error ?? 'ACR apply_ops returned ok=false';
      notesLog.warn(`[CanvasToolExecutor] ACR apply_ops ok=false; no backend fallback: ${error}`);
      try {
        const parsed = JSON.parse(error) as unknown;
        if (parsed !== null && typeof parsed === 'object'
          && (parsed as { code?: unknown }).code !== undefined) {
          throw new Error(error);
        }
      } catch (parseError) {
        if (parseError instanceof Error && parseError.message === error) throw parseError;
      }
      return notesAgentBridge().uncertainApplyReceipt([noteId], [opLabel], error);
    }
    const receipt = applied.data;
    if (receipt === null || receipt === undefined) {
      return notesAgentBridge().uncertainApplyReceipt([noteId], [opLabel], 'ACR apply_ops returned no receipt');
    }
    if (!notesAgentBridge().isValidApplyReceipt(receipt)) {
      return notesAgentBridge().uncertainApplyReceipt([noteId], [opLabel], 'ACR apply_ops returned malformed receipt');
    }
    const output = receipt as Record<string, unknown>;
    if (output.message === undefined) output.message = FRONTEND_DELEGATE_MESSAGE;
    if (output.mode === undefined) output.mode = 'frontend';
    output.noteId = noteId;
    output.frontendDelegated = true;
    output.probeState = probeState;
    notesLog.info(
      `[CanvasToolExecutor] ACR frontend apply_ops returned: note_id=${noteId}, probe=${probeState}, status=${String(output.status)}`,
    );
    return output;
  }
}

type Args = Record<string, unknown>;

function stringArg(args: Args, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' ? value : null;
}

function optionalSection(args: Args): string | null {
  const value = stringArg(args, 'section');
  return value !== null && rustTrim(value).length > 0 ? value : null;
}

/** Rust str::lines(): split on LF, strip one trailing CR, no trailing empty item. */
function rustLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function markdownHeadingLevel(line: string): number | null {
  const trimmed = rustTrim(line);
  let level = 0;
  while (level < trimmed.length && trimmed[level] === '#') level += 1;
  if (level === 0 || level > 6) return null;
  const rest = trimmed.slice(level);
  return rest.length === 0 || rest.startsWith(' ') ? level : null;
}

function parseAppendPosition(args: Args): 'section_end' | 'after_heading' | null {
  const raw = args.position;
  if (raw === undefined || raw === null) return null;
  if (raw === 'section_end' || raw === 'after_heading') return raw;
  throw new Error("无效的 position 参数: 仅支持 'section_end' 或 'after_heading'");
}

function parseReplaceAll(args: Args): boolean | undefined {
  const raw = args.replace_all ?? args.replaceAll;
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  throw new Error('replace_all 必须是布尔值');
}

function stripAtxClosing(text: string): string {
  const trimmed = rustTrimEnd(text);
  const stripped = trimmed.replace(/#+$/, '');
  if (stripped.length !== trimmed.length) {
    const beforeHashes = rustTrimEnd(stripped);
    if (beforeHashes.length < stripped.length && beforeHashes !== '') return beforeHashes;
  }
  return trimmed;
}

export interface MarkdownHeadingSummary {
  level: number;
  text: string;
  line: number;
  charOffset: number;
}

export function extractMarkdownHeadings(content: string): MarkdownHeadingSummary[] {
  if (content.length === 0) return [];
  const headings: MarkdownHeadingSummary[] = [];
  let fence: string | null = null;
  let pos = 0;
  let codepointOffset = 0;
  let lineNum = 1;

  while (pos <= content.length && headings.length < MAX_HEADING_OUTLINE_ITEMS) {
    const nl = content.indexOf('\n', pos);
    const lineSlice = nl === -1 ? content.slice(pos) : content.slice(pos, nl + 1);
    const rawLine = nl === -1
      ? lineSlice
      : (lineSlice.endsWith('\r\n') ? lineSlice.slice(0, -2) : lineSlice.slice(0, -1));
    const trimmedStart = rawLine.replace(/^[\t ]+/, '');
    const marker = trimmedStart.startsWith('```') ? '```' : trimmedStart.startsWith('~~~') ? '~~~' : null;
    if (marker !== null) {
      if (fence === marker) fence = null;
      else if (fence === null) fence = marker;
    } else if (fence === null) {
      const trimmed = rustTrim(rawLine);
      const level = markdownHeadingLevel(trimmed);
      if (level !== null) {
        const text = stripAtxClosing(rustTrim(trimmed.slice(level)));
        if (text.length > 0) {
          headings.push({ level, text, line: lineNum, charOffset: codepointOffset });
        }
      }
    }
    if (nl === -1) break;
    codepointOffset += charCount(lineSlice);
    lineNum += 1;
    pos = nl + 1;
  }
  return headings;
}

function markdownSectionBounds(content: string, sectionTitle: string): [number, number] | null {
  const lines = rustLines(content);
  const query = rustTrim(sectionTitle);
  if (query.length === 0) return null;
  const queryHashes = /^#+/.exec(query)?.[0].length ?? 0;
  const wantLevel = queryHashes > 0 && queryHashes <= 6 ? queryHashes : null;
  const wanted = (wantLevel === null ? query : rustTrim(query.slice(wantLevel))).toLowerCase();
  if (wanted.length === 0) return null;

  let fence: string | null = null;
  let start = -1;
  let level = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] as string;
    const prefix = rawLine.replace(/^[\t ]+/, '');
    const marker = prefix.startsWith('```') ? '```' : prefix.startsWith('~~~') ? '~~~' : null;
    if (marker !== null) {
      if (fence === marker) fence = null;
      else if (fence === null) fence = marker;
      continue;
    }
    if (fence !== null) continue;
    const trimmed = rustTrim(rawLine);
    const current = markdownHeadingLevel(trimmed);
    if (current === null) continue;
    if (start >= 0) {
      if (current <= level) {
        return [start, index];
      }
      continue;
    }
    if (wantLevel !== null && wantLevel !== current) continue;
    const title = stripAtxClosing(rustTrim(trimmed.slice(current))).toLowerCase();
    if (title === wanted || trimmed.toLowerCase() === query.toLowerCase()) {
      start = index;
      level = current;
    }
  }
  if (start < 0) return null;
  return [start, lines.length];
}

export function readMarkdownSection(content: string, sectionTitle: string): string | null {
  const lines = rustLines(content);
  const bounds = markdownSectionBounds(content, sectionTitle);
  if (bounds === null) return null;
  const [start, end] = bounds;
  return rustTrim(lines.slice(start + 1, end).join('\n'));
}

export function appendMarkdownContent(
  content: string,
  appendContent: string,
  section?: string | null,
  position?: 'section_end' | 'after_heading' | null,
): string {
  const sectionTitle = section !== undefined && section !== null && rustTrim(section).length > 0
    ? section : null;
  if (sectionTitle !== null) {
    const lines = rustLines(content);
    const bounds = markdownSectionBounds(content, sectionTitle);
    if (bounds === null) throw new Error(`章节 '${sectionTitle}' 未找到`);
    const [start, end] = bounds;
    if (position === 'after_heading') {
      return [
        ...lines.slice(0, start + 1),
        '',
        appendContent,
        ...lines.slice(start + 1),
      ].join('\n');
    }
    return [
      ...lines.slice(0, end),
      '',
      appendContent,
      ...lines.slice(end),
    ].join('\n');
  }
  return rustTrim(content).length === 0 ? appendContent : `${rustTrimEnd(content)}\n\n${appendContent}`;
}

export function noteTruncatedReadGuard(noteId: string, totalChars: number, readCoverageChars: number): string {
  return JSON.stringify({
    code: 'NOTE_TRUNCATED_READ_GUARD',
    noteId,
    totalChars,
    readCoverageChars,
    message: `目标笔记总长 ${totalChars} 字符（超过单次默认读取上限 ${DEFAULT_READ_MAX_CHARS}），当前会话仅连续读取了前 ${readCoverageChars} 字符，已拦截 note_set 全文覆写以防截断丢失后半部分内容`,
    hint: '请先调用 note_read 配合 offset 与 max_chars（最高 30000）分段读完全文后再执行 note_set，或优先改用 note_replace / note_append 进行局部修改',
    retryable: false,
  });
}

export function expectedNoteRevision(args: Args): string | null {
  const raw = args.expected_updated_at ?? args.expectedUpdatedAt;
  if (typeof raw !== 'string') return null;
  const trimmed = rustTrim(raw);
  return trimmed.length === 0 ? null : trimmed;
}

export function companionImplicitWriteDenied(toolName: string, inferredNoteId: string): string {
  return JSON.stringify({
    code: 'COMPANION_READ_ONLY',
    tool: toolName,
    inferredNoteId,
    message: '分屏伴随共视仅授予只读审阅权限，不能将当前可见笔记隐式作为破坏性写入的默认目标',
    hint: '点评或纠错请调用 note_review 生成非破坏性审阅意见；若用户明确要求修改正文，请先调用 note_read 并在参数中显式传入 note_id 与 expected_updated_at',
    retryable: false,
  });
}

interface NormalizedReviewFindingInput {
  readonly id: string;
  readonly severity: 'error' | 'warning' | 'suggestion';
  readonly blockId: string | null;
  readonly section: string | null;
  readonly quotedText: string | null;
  readonly nodeId: string | null;
  readonly explanation: string;
  readonly suggestedReplacement: string | null;
}

function normalizeReviewFindingInput(
  raw: unknown,
  index: number,
  targetKind: 'note' | 'mindmap',
): NormalizedReviewFindingInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`findings[${index}] 必须是对象`);
  }
  const obj = raw as Record<string, unknown>;
  const idRaw = typeof obj.id === 'string' ? rustTrim(obj.id) : '';
  const id = idRaw.length > 0 ? idRaw : `finding_${index + 1}`;
  const sevRaw = typeof obj.severity === 'string' ? rustTrim(obj.severity).toLowerCase() : 'error';
  const severity: 'error' | 'warning' | 'suggestion' = sevRaw === 'warning' || sevRaw === 'suggestion'
    ? sevRaw
    : 'error';
  const explanationRaw = typeof obj.explanation === 'string' ? rustTrim(obj.explanation) : '';
  if (explanationRaw.length === 0) {
    throw new Error(`findings[${index}] 缺少必需字段: explanation`);
  }
  const blockIdRaw = stringArg(obj, 'block_id') ?? stringArg(obj, 'blockId');
  const blockId = blockIdRaw !== null && rustTrim(blockIdRaw).length > 0 ? rustTrim(blockIdRaw) : null;
  const sectionRaw = stringArg(obj, 'section');
  const section = sectionRaw !== null && rustTrim(sectionRaw).length > 0 ? rustTrim(sectionRaw) : null;
  const quotedRaw = stringArg(obj, 'quoted_text') ?? stringArg(obj, 'quotedText');
  const quotedText = quotedRaw !== null && quotedRaw.length > 0 ? quotedRaw : null;
  const nodeIdRaw = stringArg(obj, 'node_id') ?? stringArg(obj, 'nodeId');
  const nodeId = nodeIdRaw !== null && rustTrim(nodeIdRaw).length > 0 ? rustTrim(nodeIdRaw) : null;
  const replacementRaw = stringArg(obj, 'suggested_replacement') ?? stringArg(obj, 'suggestedReplacement');
  const suggestedReplacement = replacementRaw !== null ? replacementRaw : null;

  if (targetKind === 'mindmap' && nodeId === null && quotedText === null) {
    throw new Error(`findings[${index}] 审阅思维导图时必须提供 node_id 或 quoted_text`);
  }
  if (targetKind === 'note' && quotedText === null && blockId === null && section === null) {
    throw new Error(`findings[${index}] 审阅笔记时必须提供 quoted_text、block_id 或 section 之一`);
  }
  return {
    id,
    severity,
    blockId,
    section,
    quotedText,
    nodeId,
    explanation: explanationRaw,
    suggestedReplacement,
  };
}

interface IndexedMindmapNode {
  readonly id: string;
  readonly text: string;
  readonly ancestry: readonly { readonly id: string; readonly text: string }[];
}

function indexMindmapNodesForReview(rawContent: string): Map<string, IndexedMindmapNode> {
  const index = new Map<string, IndexedMindmapNode>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (error) {
    notesLog.warn(`[CanvasToolExecutor] Failed to parse mindmap JSON during review: ${toolErrorText(error)}`);
    return index;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return index;
  }
  const root = (parsed as Record<string, unknown>).root;
  const walk = (
    node: unknown,
    depth: number,
    ancestry: readonly { readonly id: string; readonly text: string }[],
  ): void => {
    if (depth > 100 || index.size >= 10_000 || node === null || typeof node !== 'object' || Array.isArray(node)) {
      return;
    }
    const obj = node as Record<string, unknown>;
    const id = typeof obj.id === 'string' && rustTrim(obj.id).length > 0 ? rustTrim(obj.id) : '';
    const text = typeof obj.text === 'string' ? obj.text : '';
    const boundedAncestry = ancestry.length <= 8
      ? ancestry
      : [ancestry[0]!, ...ancestry.slice(-7)];
    if (id.length > 0 && !index.has(id)) {
      index.set(id, { id, text, ancestry: boundedAncestry });
    }
    const nextAncestry = id.length > 0 ? [...ancestry, { id, text }] : ancestry;
    const children = Array.isArray(obj.children) ? obj.children : [];
    for (const child of children) {
      walk(child, depth + 1, nextAncestry);
    }
  };
  walk(root, 0, []);
  return index;
}

export function noteOccRequired(reason: string): string {
  return JSON.stringify({
    code: 'NOTE_OCC_REQUIRED',
    message: reason,
    hint: '先读取笔记的 updated_at，再以 expected_updated_at 重新提交；不得无条件覆写',
    retryable: false,
  });
}

export function noteRevisionConflict(expected: string, actual: string): string {
  return JSON.stringify({
    code: 'NOTE_CONFLICT',
    message: '笔记版本与 expected_updated_at 不一致',
    expectedUpdatedAt: expected,
    actualUpdatedAt: actual,
    hint: '重新调用 note_read，基于最新内容与 updatedAt 重新规划',
    retryable: false,
  });
}

export function noteCasError(operation: string, error: string, conflictOverride?: boolean): string {
  const conflict = conflictOverride ?? error.toLowerCase().includes('conflict');
  return JSON.stringify({
    code: conflict ? 'NOTE_CONFLICT' : 'NOTE_WRITE_FAILED',
    message: `${operation}: ${error}`,
    hint: conflict
      ? '笔记已发生变化；重新读取内容与 updated_at，基于新版本重新规划'
      : '写入未完成；检查笔记存储状态后再决定是否重试',
    retryable: false,
  });
}

export function destructiveProbeUnavailable(reason: string): string {
  return JSON.stringify({
    code: 'WORKBENCH_UNAVAILABLE',
    message: reason,
    hint: '无法确认编辑器是否存在未保存内容；重新 probe，或在明确 closed/disabled 后携带 expected_updated_at 走后端 CAS',
    retryable: false,
  });
}

export function withLocalizedMessage(
  payload: Record<string, unknown>,
  messageKey: string,
  messageParams: Record<string, unknown>,
  zhCn: string,
  enUs: string,
): Record<string, unknown> {
  return {
    ...payload,
    messageKey,
    messageParams,
    messageFallback: { 'zh-CN': zhCn, 'en-US': enUs },
    message: `${zhCn} / ${enUs}`,
  };
}

export function noteCreateError(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof NoteDatabaseError && reason.startsWith('Folder not found: ')) {
    const folderId = reason.slice('Folder not found: '.length);
    return JSON.stringify(withLocalizedMessage(
      { code: 'NOTE_FOLDER_NOT_FOUND', retryable: false },
      'chat.tools.canvas.note_create.folder_not_found',
      { folderId },
      `目标文件夹不存在：${folderId}`,
      `Target folder does not exist: ${folderId}`,
    ));
  }
  return JSON.stringify(withLocalizedMessage(
    { code: 'NOTE_CREATE_FAILED', retryable: false },
    'chat.tools.canvas.note_create.failed',
    { reason },
    `创建笔记失败：${reason}`,
    `Failed to create note: ${reason}`,
  ));
}

export const NOTE_ORIGIN_PROP_KEY = '_origin';

/** `note_create` backend path: create in the requested folder, then record the origin. */
export function createNoteInVfs(
  conn: SqlExecutor,
  title: string,
  content: string,
  tags: readonly string[],
  folderId: string | null,
  origin: unknown | null,
): { payload: Record<string, unknown>; noteId: string } {
  let noteId: string;
  let noteTitle: string;
  try {
    const note = noteRepository.createNoteInFolder(
      { title, content, tags: [...tags] }, folderId, conn);
    noteId = note.id;
    noteTitle = note.title;
  } catch (error) {
    throw new Error(noteCreateError(error));
  }
  if (origin !== null && origin !== undefined) {
    // Origin recording must never fail note creation; the note already exists.
    try {
      noteRepository.updateNoteMetadata(noteId, {
        props: { [NOTE_ORIGIN_PROP_KEY]: JSON.stringify(origin) },
      }, conn);
    } catch (error) {
      notesLog.warnError(`[CanvasToolExecutor] Failed to record note origin for ${noteId}`, error);
    }
  }
  return {
    payload: {
      noteId,
      title: noteTitle,
      wordCount: charCount(content),
      folderId,
      success: true,
    },
    noteId,
  };
}

export interface NoteAgentOp {
  kind: 'note_insert' | 'note_replace' | 'note_set';
  anchor: { position: 'end' | 'sectionEnd' | 'afterHeading'; heading?: string };
  payload: Record<string, unknown>;
  destructive: boolean;
  label: string;
}

/** DESIGN §5.2: note_append sectionEnd/afterHeading/end; replace/set with optional section & replaceAll. */
export function buildNoteAgentOp(toolName: string, args: Args): { op: NoteAgentOp; destructive: boolean } {
  const section = optionalSection(args);
  const anchorFor = (position: 'end' | 'sectionEnd' | 'afterHeading'): NoteAgentOp['anchor'] => {
    const anchor: NoteAgentOp['anchor'] = { position };
    if (section !== null) anchor.heading = section;
    return anchor;
  };
  if (toolName === canvasToolNames.NOTE_APPEND) {
    const content = stringArg(args, 'content');
    if (content === null) throw new Error('缺少必需参数: content');
    if (content.length === 0) throw new Error('缺少必需参数: content（内容不能为空）');
    const appendPosition = parseAppendPosition(args);
    const label = section !== null
      ? `追加内容到章节「${section}」`
      : '追加内容到笔记末尾';
    const payload: Record<string, unknown> = { content };
    if (appendPosition !== null) payload.position = appendPosition;
    return {
      op: {
        kind: 'note_insert',
        anchor: section !== null && rustTrim(section).length > 0
          ? { position: 'afterHeading', heading: section }
          : { position: 'end' },
        payload,
        destructive: false,
        label,
      },
      destructive: false,
    };
  }
  if (toolName === canvasToolNames.NOTE_REPLACE) {
    const search = stringArg(args, 'search');
    if (search === null) throw new Error('缺少必需参数: search');
    if (search.length === 0) throw new Error('搜索模式不能为空');
    const replace = stringArg(args, 'replace');
    if (replace === null) throw new Error('缺少必需参数: replace');
    const flag = args.isRegex ?? args.is_regex;
    const isRegex = typeof flag === 'boolean' ? flag : false;
    const replaceAll = parseReplaceAll(args);
    const payload: Record<string, unknown> = { search, replace, isRegex };
    if (section !== null) payload.section = section;
    if (replaceAll !== undefined) payload.replaceAll = replaceAll;
    return {
      op: {
        kind: 'note_replace',
        anchor: anchorFor('end'),
        payload,
        destructive: true,
        label: `替换笔记内容（模式长度 ${charCount(search)}）`,
      },
      destructive: true,
    };
  }
  if (toolName === canvasToolNames.NOTE_SET) {
    const content = stringArg(args, 'content');
    if (content === null) throw new Error('缺少必需参数: content');
    return {
      op: {
        kind: 'note_set',
        anchor: anchorFor('end'),
        payload: { content },
        destructive: true,
        label: '设置笔记完整内容',
      },
      destructive: true,
    };
  }
  throw new Error(`未知的写入操作: ${toolName}`);
}

// Shared constants, tool metadata, argument parsing/validation, and structured
// OCC / error formatters for CanvasToolExecutor.
import type { ExecutionContext } from '../../../../kernel/agent-api.ts';
import type { WindowRef } from '../../../../kernel/api.ts';
import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { rustTrim } from '../../../../platform/util/index.ts';
import type {
  AcrBridgeLogger, BridgeEventBus, WorkbenchGateEnvironment,
} from '../../../agent-skills/api.ts';
import { NoteDatabaseError, NoteDocumentError } from '../../repository/errors.ts';
import type { CanvasNativeRegex } from '../canvas-commands.ts';

export type Args = Record<string, unknown>;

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

export const DEFAULT_READ_MAX_CHARS = 12_000;
export const MAX_READ_CHARS = 30_000;
export const SNIPPET_TRUNCATE_CHARS = 2_000;
export const MAX_READ_COVERAGE_ENTRIES = 512;
export const MAX_HEADING_OUTLINE_ITEMS = 200;
export const PREVIEW_CHARS = 200;
export const ADDED_CONTENT_CHARS = 300;
export const DEFAULT_PAGE_SIZE = 20;
export const DEFAULT_SEARCH_PAGE_SIZE = 10;
const MAX_CANVAS_PAGE_SIZE = 20;
export const MAX_SEARCH_FANOUT = 201;
export const BACKEND_FALLBACK_MESSAGE = '笔记未打开/桌面未就绪，已直接写入数据';
export const FRONTEND_DELEGATE_MESSAGE = '已在前端实时应用';
export const NOTE_ORIGIN_PROP_KEY = '_origin';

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

// ---------------------------------------------------------------- tool routing & predicates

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

// ---------------------------------------------------------------- argument parsing helpers

export function toolArgs(value: unknown): Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Args : {};
}

export function stringArg(args: Args, key: string): string | null {
  const value = args[key];
  return typeof value === 'string' ? value : null;
}

/** First non-blank trimmed string across alias keys (e.g. snake_case / camelCase). */
export function trimmedStringArg(args: Args, ...keys: readonly string[]): string | null {
  for (const key of keys) {
    const raw = stringArg(args, key);
    if (raw !== null) {
      const trimmed = rustTrim(raw);
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

/** First string value (preserving whitespace) across alias keys. */
export function firstStringArg(args: Args, ...keys: readonly string[]): string | null {
  for (const key of keys) {
    const raw = stringArg(args, key);
    if (raw !== null) return raw;
  }
  return null;
}

export function booleanFlagArg(args: Args, ...keys: readonly string[]): boolean {
  for (const key of keys) {
    const raw = args[key];
    if (raw !== undefined && raw !== null) return raw === true;
  }
  return false;
}

export function optionalSection(args: Args): string | null {
  const value = stringArg(args, 'section');
  return value !== null && rustTrim(value).length > 0 ? value : null;
}

export function optionalFolderId(args: Args, preferCamel = false): string | undefined {
  const keys = preferCamel ? ['folderId', 'folder_id'] : ['folder_id', 'folderId'];
  for (const key of keys) {
    const raw = args[key];
    if (raw !== undefined && raw !== null) {
      return typeof raw === 'string' && rustTrim(raw).length > 0 ? rustTrim(raw) : undefined;
    }
  }
  return undefined;
}

export function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value : fallback;
}

export function canvasPageSize(args: Args, fallback: number): number {
  const raw = args.page_size ?? args.limit;
  return typeof raw === 'number' && Number.isSafeInteger(raw)
    ? Math.min(Math.max(raw, 1), MAX_CANVAS_PAGE_SIZE) : fallback;
}

export function stringArrayArg(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value as string[] : undefined;
}

export function parseAppendPosition(args: Args): 'section_end' | 'after_heading' | null {
  const raw = args.position;
  if (raw === undefined || raw === null) return null;
  if (raw === 'section_end' || raw === 'after_heading') return raw;
  throw new Error("无效的 position 参数: 仅支持 'section_end' 或 'after_heading'");
}

export function parseReplaceAll(args: Args): boolean | undefined {
  const raw = args.replace_all ?? args.replaceAll;
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  throw new Error('replace_all 必须是布尔值');
}

export function expectedNoteRevision(args: Args): string | null {
  const raw = args.expected_updated_at ?? args.expectedUpdatedAt;
  if (typeof raw !== 'string') return null;
  const trimmed = rustTrim(raw);
  return trimmed.length === 0 ? null : trimmed;
}

export function requireExpectedRevision(args: Args, reason: string): string {
  const expected = expectedNoteRevision(args);
  if (expected === null) throw new Error(noteOccRequired(reason));
  return expected;
}

// ---------------------------------------------------------------- error & OCC formatters

export function isRevisionConflict(error: unknown): boolean {
  return error instanceof NoteDocumentError && error.kind === 'conflict';
}

export function toolErrorText(error: unknown): string {
  // CommandError wraps a structured IPC value; Rust returns its Display message.
  const value = (error as { value?: unknown } | null)?.value;
  if (value !== null && typeof value === 'object'
    && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function cancelledReceipt(
  noteId: string,
  message: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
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

export function noteTruncatedReadGuard(
  noteId: string,
  totalChars: number,
  readCoverageChars: number,
): string {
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

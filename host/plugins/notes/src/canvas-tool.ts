// chat_v2/tools/canvas_executor.rs: facade & dispatcher for `note_*` agent tools.
// Action implementations, ACR bridge, Markdown section helpers, scope guards,
// and argument/error utilities live in `./canvas/`. Frontend ACK/result callbacks
// live in `repository/canvas-edits.ts`; the chat registry is owned by L04.
import {
  executeAgentToolWithLifecycle,
  type AgentToolCall, type AgentToolResultInfo, type ExecutionContext,
} from '../../../kernel/agent-api.ts';
import { charCount, rustTrim } from '../../../platform/util/index.ts';
import { notesLog } from '../repository/log.ts';
import { noteRepository } from '../repository/notes.ts';
import {
  BACKEND_FALLBACK_MESSAGE,
  canvasSensitivityLevel,
  canvasToolNames,
  companionImplicitWriteDenied,
  DEFAULT_READ_MAX_CHARS,
  isCanvasTool,
  managesCanvasCancellation,
  noteTruncatedReadGuard,
  requireExpectedRevision,
  stringArg,
  stripCanvasBuiltinPrefix,
  toolArgs,
  toolErrorText,
  type Args,
  type CanvasToolExecutorPorts,
  type CanvasToolSensitivity,
} from './canvas/args.ts';
import { tryFrontendDelegate } from './canvas/acr-bridge.ts';
import {
  executeNoteLinks,
  executeNoteList,
  executeNoteRead,
  executeNoteSearch,
  ReadCoverageTracker,
} from './canvas/read-actions.ts';
import { executeNoteReview } from './canvas/review-action.ts';
import {
  assertNoteWritableInCanvasScope,
  companionCanvasNoteId,
  contextSessionId,
  resolveCanvasTurnScope,
  verifyNoteRevision,
  type ResolvedCanvasTurnScope,
} from './canvas/scope-and-watch.ts';
import {
  executeNoteCreate,
  executeNoteDelete,
  executeNoteUpdateTags,
  executeNoteWriteBackend,
} from './canvas/write-actions.ts';

export {
  canvasSensitivityLevel,
  canvasToolNames,
  companionImplicitWriteDenied,
  DEFAULT_READ_MAX_CHARS,
  destructiveProbeUnavailable,
  executionWindow,
  expectedNoteRevision,
  extractProbeState,
  isCanvasTool,
  isDestructiveNoteTool,
  isNoteWriteTool,
  isSafeBackendFallbackState,
  managesCanvasCancellation,
  MAX_READ_CHARS,
  NOTE_ORIGIN_PROP_KEY,
  noteCasError,
  noteCreateError,
  noteOccRequired,
  noteRevisionConflict,
  noteTruncatedReadGuard,
  shouldDelegateFrontend,
  stripCanvasBuiltinPrefix,
  stripToolNamespace,
  withLocalizedMessage,
  type CanvasAcrPort,
  type CanvasToolExecutorPorts,
  type CanvasToolSensitivity,
} from './canvas/args.ts';
export {
  buildCanvasAIEditRequest,
  buildNoteAgentOp,
  type CanvasAIEditRequestPayload,
  type NoteAgentOp,
} from './canvas/acr-bridge.ts';
export {
  appendMarkdownContent,
  extractMarkdownHeadings,
  readMarkdownSection,
  type MarkdownHeadingSummary,
} from './canvas/markdown-sections.ts';
export { createNoteInVfs } from './canvas/write-actions.ts';

/** Tool executor for `note_*` (chat_v2/tools/canvas_executor.rs). */
export class CanvasToolExecutor {
  private readonly ports: CanvasToolExecutorPorts | null;
  private readonly readCoverage = new ReadCoverageTracker();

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
      formatError: (error) => {
        const message = toolErrorText(error);
        notesLog.warn(`[CanvasToolExecutor] Tool ${call.name} failed: ${message}`);
        return message;
      },
      warn: (message) => notesLog.warn(`[CanvasToolExecutor] ${message}`),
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
      return executeNoteReview(conn, args, ctx, scope);
    }
    if (stripped === canvasToolNames.NOTE_LINKS) {
      return executeNoteLinks(conn, args, ctx, scope);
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
      case canvasToolNames.NOTE_READ:
        return executeNoteRead(conn, noteId, args, ctx, scope, this.readCoverage);
      case canvasToolNames.NOTE_LIST:
        return executeNoteList(conn, args, scope);
      case canvasToolNames.NOTE_SEARCH:
        return executeNoteSearch(conn, args, scope);
      case canvasToolNames.NOTE_CREATE:
        return executeNoteCreate(conn, args, ctx, scope);
      case canvasToolNames.NOTE_DELETE:
        return executeNoteDelete(conn, noteId, args, ctx, scope);
      case canvasToolNames.NOTE_UPDATE_TAGS:
        return executeNoteUpdateTags(conn, noteId, args, ctx, scope);
      case canvasToolNames.NOTE_APPEND:
      case canvasToolNames.NOTE_REPLACE:
      case canvasToolNames.NOTE_SET:
        return this.writeWithAcr(ports, call, stripped, noteId, args, ctx, scope);
      default:
        throw new Error(`未知的 Canvas 工具: ${call.name}`);
    }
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
      const expected = requireExpectedRevision(args, '笔记写入缺少 expected_updated_at');
      verifyNoteRevision(conn, noteId, expected);
      const current = noteRepository.getNoteWithContent(noteId, conn);
      if (current !== null) {
        const totalChars = charCount(current[1]);
        if (totalChars > DEFAULT_READ_MAX_CHARS && args.allow_partial_overwrite !== true) {
          const coveredChars = this.readCoverage.contiguousPrefix(contextSessionId(ctx), noteId, expected);
          if (coveredChars < totalChars) {
            throw new Error(noteTruncatedReadGuard(noteId, totalChars, coveredChars));
          }
        }
      }
    }
    const receipt = await tryFrontendDelegate(ports, call, stripped, noteId, args, ctx);
    if (receipt !== null) return receipt;
    const output = await executeNoteWriteBackend(ports, stripped, noteId, args, ctx);
    return { ...output, message: BACKEND_FALLBACK_MESSAGE, mode: 'backend' };
  }
}

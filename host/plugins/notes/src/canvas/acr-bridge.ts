// ACR collaborative frontend delegation bridge (`probe` -> `apply_ops`) and
// AgentOp / legacy CanvasAIEditRequest payload builders.
import type { AgentToolCall, ExecutionContext } from '../../../../kernel/agent-api.ts';
import { charCount, rustTrim } from '../../../../platform/util/index.ts';
import { notesLog } from '../../repository/log.ts';
import { notesAgentBridge } from '../agent-bridge.ts';
import {
  booleanFlagArg,
  cancelledReceipt,
  canvasToolNames,
  destructiveProbeUnavailable,
  extractProbeState,
  FRONTEND_DELEGATE_MESSAGE,
  isSafeBackendFallbackState,
  optionalSection,
  parseAppendPosition,
  parseReplaceAll,
  requireExpectedRevision,
  shouldDelegateFrontend,
  stringArg,
  stripCanvasBuiltinPrefix,
  toolErrorText,
  type Args,
  type CanvasToolExecutorPorts,
} from './args.ts';
import { contextSessionId, verifyNoteRevision } from './scope-and-watch.ts';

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
    const isRegex = booleanFlagArg(args, 'isRegex', 'is_regex');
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

/** R1-03: probe -> frontend apply_ops; returns null when the backend OCC path may run. */
export async function tryFrontendDelegate(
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

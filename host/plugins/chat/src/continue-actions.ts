/**
 * `chat_v2_continue_message` (Rust `chat_v2/handlers/send_message.rs:2010-2237`).
 * Resumes an interrupted turn from the persisted unfinished todo list. The todo
 * row read and the executor memory restore belong to L06 (todo_executor.rs:265-349)
 * and go through its published api; the L03 pipeline owns every write of the turn.
 */
import type { WindowRef } from '../../../kernel/api.ts';
import type { SendOptions } from '../../../../contracts/ipc/generated/_shared.ts';
import type { ChatMessage, ChatV2Database } from '../api.ts';
import {
  bindContinuedTodoVariant, clearTodoList, loadPersistedTodoListWithConn, setTodoList,
  todoCompletedCount, todoIsAllDone, todoTotalCount,
} from '../../agent-orchestration/portable.ts';
import type { PersistedTodoList } from '../../agent-orchestration/api.ts';
import { createBlock, getMessageBlocks, type StoredBlock } from '../repository/blocks.ts';
import { getMessage } from '../repository/messages.ts';
import { databaseOperation } from '../repository/errors.ts';
import { ChatV2Error } from './error.ts';
import { ensureSessionWritable } from './handlers.ts';
import { errorText, type ChatLogger } from './logger.ts';
import { KILL_SWITCH_BLOCKED_MESSAGE, StreamGuard, type ChatV2State } from './state.ts';
import { isModelMultimodal, type BackendSendRequest, type SendModelLookup, type SendPipelinePort } from './send-message.ts';
import {
  findPrecedingUserMessageWithAttachments, restoreContextRefsFromSnapshot,
  type ContextRefRestoreDeps,
} from './context-restore.ts';

export interface ContinueCommandDeps {
  database: ChatV2Database;
  state: ChatV2State;
  pipeline: SendPipelinePort;
  llm: SendModelLookup;
  contextRefs: ContextRefRestoreDeps;
  log: ChatLogger;
}

const debugOption = (value: string | null | undefined): string => value == null ? 'None' : `Some(${JSON.stringify(value)})`;

const RESUMABLE_VARIANT_STATUSES = new Set(['interrupted', 'cancelled', 'error', 'streaming']);
const LENGTH_FINISH_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);
const DANGLING_SUFFIX_RE = /(?:[：:，,、([（【+\-×÷=→⇒]|于是|因此|例如|包括|如下|建议写成|也就是说|换言之)$/;

export interface BrowserHandbackReceipt {
  handoffId: string | null;
  browserSessionId: string;
  blockId?: string | null;
  toolCallId?: string | null;
  tabId: string | null;
  origin: string | null;
  title: string | null;
  snapshot: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseBrowserHandbackReceipt(raw: unknown): BrowserHandbackReceipt | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.browserSessionId !== 'string' || raw.browserSessionId.trim() === '') return null;
  if (typeof raw.snapshot !== 'string' || raw.snapshot.trim() === '') return null;
  return {
    handoffId: typeof raw.handoffId === 'string' && raw.handoffId.trim() !== '' ? raw.handoffId.trim() : null,
    browserSessionId: raw.browserSessionId.trim(),
    blockId: typeof raw.blockId === 'string' && raw.blockId.trim() !== '' ? raw.blockId.trim() : null,
    toolCallId: typeof raw.toolCallId === 'string' && raw.toolCallId.trim() !== '' ? raw.toolCallId.trim() : null,
    tabId: typeof raw.tabId === 'string' && raw.tabId.trim() !== '' ? raw.tabId.trim() : null,
    origin: typeof raw.origin === 'string' && raw.origin.trim() !== '' ? raw.origin.trim() : null,
    title: typeof raw.title === 'string' ? raw.title : null,
    snapshot: raw.snapshot,
  };
}

function isPendingBrowserTakeoverBlock(block: StoredBlock): boolean {
  if (!isPlainRecord(block.toolOutput)) return false;
  if (block.toolOutput.handback_resumed === true) return false;
  const reason = block.toolOutput.waiting_user_reason;
  return isPlainRecord(reason) && reason.kind === 'browser_takeover';
}

function isAlreadyResumedBrowserTakeoverBlock(block: StoredBlock): boolean {
  return isPlainRecord(block.toolOutput) && block.toolOutput.handback_resumed === true;
}

function selectBlocksForVariant(
  message: ChatMessage,
  variantId: string | null,
  blocks: readonly StoredBlock[],
): StoredBlock[] {
  if (!message.variants?.length || variantId === null) return [...blocks];
  const variant = message.variants.find(item => item.id === variantId);
  if (variant === undefined || !variant.blockIds.length) return [...blocks];
  const ownedByVariant = new Set(variant.blockIds);
  return blocks.filter(block => ownedByVariant.has(block.id));
}

function isResumableAssistantMessage(message: ChatMessage, variantId: string | null, blocks: readonly StoredBlock[]): boolean {
  if (message.role !== 'assistant' || blocks.length === 0) return false;
  if (blocks.some(isPendingBrowserTakeoverBlock)) return true;
  if (message._meta?.stoppedByUser === true) return true;
  if (typeof message._meta?.terminalError === 'string' && message._meta.terminalError.trim() !== '') return true;

  const targetVariantId = variantId ?? message.activeVariantId ?? null;
  if (targetVariantId !== null) {
    const variant = message.variants?.find(v => v.id === targetVariantId);
    if (variant !== undefined && RESUMABLE_VARIANT_STATUSES.has(variant.status)) return true;
  }

  if (blocks.some(block => block.status !== 'success' || block.error != null)) return true;

  const meta = message._meta as Record<string, unknown> | undefined;
  if (meta?.truncated === true) return true;
  const finishReason = typeof meta?.finishReason === 'string'
    ? meta.finishReason
    : typeof meta?.finish_reason === 'string'
      ? meta.finish_reason
      : null;
  if (finishReason !== null && LENGTH_FINISH_REASONS.has(finishReason.trim().toLowerCase())) return true;

  const content = blocks
    .filter(block => block.type === 'content')
    .map(block => block.content ?? '')
    .join('\n')
    .trim();
  if (content.length >= 200) {
    const fenceCount = content.match(/^[ \t]*```/gm)?.length ?? 0;
    if (fenceCount % 2 === 1) return true;
    const mathCount = content.match(/\$\$/g)?.length ?? 0;
    if (mathCount % 2 === 1) return true;
    if (DANGLING_SUFFIX_RE.test(content)) return true;
  }

  return false;
}

/** `chat_v2_continue_message`; returns the persisted assistant message id. */
export async function continueMessageAction(deps: ContinueCommandDeps, sessionId: string, messageId: string,
  variantId: string | null, options: SendOptions | null, window: WindowRef, streamRequestId?: string): Promise<string> {
  const { database, state, log } = deps;
  log.info(`[ChatV2::handlers] chat_v2_continue_message: session_id=${sessionId}, message_id=${messageId}, variant_id=${debugOption(variantId)}`);
  const conn = databaseOperation(() => database.getConnSafe());
  ensureSessionWritable(conn, sessionId);
  const candidate = getMessage(conn, messageId);
  const original = candidate?.sessionId === sessionId ? candidate : null;
  const requestedVariant = variantId?.trim() || original?.activeVariantId?.trim() || undefined;

  // Extract optional trusted browser handback receipt while keeping `options` clean for downstream SendOptions.
  let handbackReceipt: BrowserHandbackReceipt | null = null;
  let cleanOptions: SendOptions | null = options;
  if (options !== null && typeof options === 'object' && Object.hasOwn(options, 'browserHandback')) {
    const rawOptions = options as Record<string, unknown>;
    if (rawOptions.browserHandback !== undefined && rawOptions.browserHandback !== null) {
      handbackReceipt = parseBrowserHandbackReceipt(rawOptions.browserHandback);
      if (handbackReceipt === null) {
        throw new ChatV2Error('Validation', 'Invalid browser handback receipt.');
      }
    }
    const { browserHandback: _omitted, ...rest } = rawOptions;
    cleanOptions = rest as SendOptions;
  }

  const allBlocks = original === null ? [] : getMessageBlocks(conn, messageId);

  // load_persisted_todo_list(&db, ..): `db.get_conn()` and the row read share one error wrapper.
  const todoLog = { info: (message: string) => log.info(message) };
  let todoInfo: PersistedTodoList | null;
  try { todoInfo = loadPersistedTodoListWithConn(database.getConn(), sessionId, todoLog, { messageId, variantId: requestedVariant }); }
  catch (error) { throw new ChatV2Error('Other', `Failed to load TodoList: ${errorText(error)}`); }
  const targetVariantId = requestedVariant ?? (todoInfo?.variantId?.trim() || null);
  // Legacy task lists may carry a variant id without a stored variant list.
  // With a list, never use another version's blocks to admit a removed target.
  if (targetVariantId && original?.variants?.length && !original.variants.some(v => v.id === targetVariantId)) {
    throw new ChatV2Error('VariantNotFound', targetVariantId);
  }
  const variantBlocks = original === null ? [] : selectBlocksForVariant(original, targetVariantId, allBlocks);
  const pendingTakeoverBlock = variantBlocks.find(isPendingBrowserTakeoverBlock) ?? null;

  if (handbackReceipt === null && pendingTakeoverBlock !== null) {
    throw new ChatV2Error(
      'Validation',
      'Browser takeover is still pending user completion. Finish in the browser window and click "Done, continue".',
    );
  }

  let matchedTakeoverBlock: StoredBlock | null = null;
  if (handbackReceipt !== null) {
    if (original === null) throw new ChatV2Error('MessageNotFound', messageId);
    const candidateBlock = (handbackReceipt.blockId !== null
      ? variantBlocks.find(block => block.id === handbackReceipt!.blockId)
      : undefined)
      ?? pendingTakeoverBlock
      ?? variantBlocks.find(isAlreadyResumedBrowserTakeoverBlock)
      ?? null;
    if (candidateBlock === null) {
      throw new ChatV2Error('Validation', 'No pending browser takeover block found for handback.');
    }
    if (isAlreadyResumedBrowserTakeoverBlock(candidateBlock)) {
      throw new ChatV2Error('Validation', 'Browser handback was already resumed for this message.');
    }
    const outputRecord = isPlainRecord(candidateBlock.toolOutput) ? candidateBlock.toolOutput : {};
    const persistedHandoffId = typeof outputRecord.handoff_id === 'string' && outputRecord.handoff_id !== ''
      ? outputRecord.handoff_id
      : null;
    if (
      persistedHandoffId !== null
      && handbackReceipt.handoffId !== null
      && persistedHandoffId !== handbackReceipt.handoffId
    ) {
      throw new ChatV2Error('Validation', 'Browser handback receipt does not match the pending handoff.');
    }
    matchedTakeoverBlock = candidateBlock;
  }

  const resumable = original !== null && isResumableAssistantMessage(original, targetVariantId, variantBlocks);
  if (todoInfo !== null) {
    const todoList = todoInfo.list;
    if (todoIsAllDone(todoList) && matchedTakeoverBlock === null && !resumable) {
      // boundary-allow todo-marker: Rust error text verbatim (send_message.rs:2063).
      throw new ChatV2Error('Validation', 'TODO list is already complete. No need to continue.');
    }
    log.info(`[ChatV2::handlers] Found incomplete TODO list: id=${todoList.id}, title=${todoList.title}, progress=${todoCompletedCount(todoList)}/${todoTotalCount(todoList)}`);
  } else if (matchedTakeoverBlock === null) {
    if (!resumable) {
      // boundary-allow todo-marker: Rust error text verbatim (send_message.rs:2044).
      throw new ChatV2Error('Validation', 'No incomplete TODO list found. Cannot continue execution.');
    }
    log.info(`[ChatV2::handlers] Continuing interrupted/truncated assistant message in-place without TODO list: session_id=${sessionId}, message_id=${messageId}`);
  } else {
    log.info(
      `[ChatV2::handlers] Resuming assistant turn after explicit browser handback: session_id=${sessionId}, `
      + `message_id=${messageId}, block_id=${matchedTakeoverBlock.id}`,
    );
  }

  // Admit and register the stream before restoring the persisted list.
  if (state.killSwitch.isTripped()) throw new ChatV2Error('Other', KILL_SWITCH_BLOCKED_MESSAGE);
  const registration = state.tryRegisterStreamOwned(sessionId, { streamRequestId, messageId, variantId: targetVariantId ?? undefined });
  if (registration === null) {
    throw new ChatV2Error('Other', state.killSwitch.isTripped() ? KILL_SWITCH_BLOCKED_MESSAGE
      : 'Session has an active stream. Please wait for completion or cancel first.');
  }
  const guard = new StreamGuard(state, sessionId, registration);
  let releaseTodoVariant: (() => void) | undefined;
  let spawned = false;
  try {
    if (original === null) throw new ChatV2Error('MessageNotFound', messageId);
    const target = { messageId, variantId: targetVariantId };
    if (todoInfo === null) clearTodoList(sessionId, target);
    else setTodoList(sessionId, target, todoInfo.list);
    releaseTodoVariant = bindContinuedTodoVariant(sessionId, target);

    if (targetVariantId !== null) {
      const variant = original.variants?.find(v => v.id === targetVariantId);
      if (variant !== undefined && variant.status !== 'interrupted') {
        log.warn(`[ChatV2::handlers] Variant status is '${variant.status}', not 'interrupted'. Allowing continue anyway.`);
      }
    }

    if (matchedTakeoverBlock !== null && handbackReceipt !== null) {
      const writeConn = databaseOperation(() => database.getConnSafe());
      const existingOutput = isPlainRecord(matchedTakeoverBlock.toolOutput)
        ? matchedTakeoverBlock.toolOutput
        : {};
      const resumedOutput: Record<string, unknown> = {
        ...existingOutput,
        ok: true,
        status: 'resumed_after_user_takeover',
        waiting_user: false,
        handback_resumed: true,
        handoff_id: handbackReceipt.handoffId,
        browser_session_id: handbackReceipt.browserSessionId,
        tab_id: handbackReceipt.tabId,
        origin: handbackReceipt.origin,
        title: handbackReceipt.title,
        snapshot: handbackReceipt.snapshot,
        blocked_action_not_executed: true,
        resume_instruction:
          '用户已在浏览器中手动完成登录或验证，并在当前标签页点击「我已完成，继续」交回控制权。'
          + '此前触发接管的受阻操作（如密码/验证码输入或受阻点击）并未执行，严禁重放刚才受阻的按键、点击或表单提交；'
          + '请直接基于下方已脱敏的当前页面最新快照继续完成原定任务。',
      };
      const { error: _clearedError, ...blockWithoutError } = matchedTakeoverBlock;
      createBlock(writeConn, {
        ...blockWithoutError,
        status: 'success',
        toolOutput: resumedOutput,
        endedAt: Date.now(),
      });
    }

    const user = findPrecedingUserMessageWithAttachments(databaseOperation(() => database.getConnSafe()), sessionId, original);
    const modelId = cleanOptions?.modelId ?? null;
    const multimodal = await isModelMultimodal(deps.llm, modelId, log);
    if (registration.token.signal.aborted) throw new ChatV2Error('Cancelled');
    log.info(`[ChatV2::handlers] Continue: model_id=${debugOption(modelId)}, is_multimodal=${multimodal}`);
    const restored = user.contextSnapshot === null ? null
      : await restoreContextRefsFromSnapshot(deps.contextRefs, user.contextSnapshot, multimodal, log);
    if (!state.registrationForToken(sessionId, registration.token)) throw new ChatV2Error('Cancelled');
    const restoredRefs = restored?.refs ?? null;
    const restoredPathMap = restored?.pathMap ?? null;

    const merged = {
      ...(cleanOptions ?? {}),
      isContinue: true,
      continueVariantId: targetVariantId,
      targetVariantId,
      skipUserMessageSave: true,
      skipAssistantMessageSave: true,
      parallelModelIds: null,
      streamGeneration: registration.generation,
    };
    const request: BackendSendRequest = {
      sessionId, content: user.content, assistantMessageId: messageId, userContextRefs: restoredRefs,
      options: merged as BackendSendRequest['options'], userMessageId: user.messageId, pathMap: restoredPathMap, workspaceId: null,
    };

    const { pipeline } = deps;
    state.spawnTracked((async () => {
      try {
        let result: string;
        try { result = await pipeline.execute(window, request, registration.token.signal, state); }
        finally { log.debug(`[ChatV2::handlers] Continue stream cleanup completed for session: ${sessionId}`); }
        log.info(`[ChatV2::handlers] Continue execution completed: session_id=${sessionId}, message_id=${result}`);
      } catch (error) {
        if (error instanceof ChatV2Error && error.kind === 'Cancelled') {
          log.info(`[ChatV2::handlers] Continue execution cancelled: session_id=${sessionId}`);
        } else {
          log.error(`[ChatV2::handlers] Continue execution error: session_id=${sessionId}, error=${errorText(error)}`);
        }
      } finally { releaseTodoVariant?.(); guard.dispose(); }
    })());
    spawned = true;
    return messageId;
  } finally { if (!spawned) { releaseTodoVariant?.(); guard.dispose(); } }
}

import {
  allowsLegacyComposerUndo, commitComposerUndo, invalidateComposerUndo, matchesComposerUndo, watchComposerEdits,
} from '@/shared/chat/composerEdits';
import type { ChatStore } from '@/features/chat/core/types';
import { appRegistry } from '../../core/appRegistry';
import type {
  ActivationContext,
  ActivationHandlerResult,
  AgentActionCall,
  AgentObservationPatch,
  AppAgentManifest,
} from '../../core/types';
import {
  NO_ARGS_SCHEMA,
  actionArgs,
  activationContext,
  normalizeActivationResult,
  objectSchema,
  rejectMismatchedTarget,
  stableAgentRef,
  stableRevision,
} from '../agentManifestUtils';

// 主窗、副窗与代理入口共用调用顺序。会话可能要等管理器加载后才能确定。
interface DraftRequest {
  order: number;
  edits: ReturnType<typeof watchComposerEdits>;
  writing?: { sessionId: string; waiters: Array<() => void> };
  retired?: boolean;
  signal?: AbortSignal;
  beforeWrite?: (sessionId: string, input: string) => boolean;
  afterWrite?: (sessionId: string, input: string, state: ChatStore) => void;
}
type DraftCommand = Pick<ActivationContext, 'action'>;
const pendingDrafts = new Map<DraftCommand, DraftRequest>();
const latestDraft = new Map<string, number>();
let nextDraft = 0;

export function reserveDraft(typeId: string, request: DraftCommand) {
  if (request.action !== 'setInput') return;
  const draft: DraftRequest = { order: ++nextDraft, edits: watchComposerEdits() };
  pendingDrafts.set(request, draft);
  // 重装可复用同一份定义，期间失去注册的请求必须永久失效。
  const owner = appRegistry.get(typeId);
  const unsubscribe = owner && appRegistry.subscribe(() => {
    if (appRegistry.get(typeId) !== owner) draft.retired = true;
  });
  return () => {
    unsubscribe?.();
    draft.edits.dispose();
    pendingDrafts.delete(request);
    // 较新的写入已结束时，较早的请求仍可能在解析会话。
    if (!pendingDrafts.size) latestDraft.clear();
  };
}

export async function withDraftOrder<T>(
  typeId: string,
  ctx: ActivationContext,
  run: (request: ActivationContext) => Promise<T>,
): Promise<T> {
  if (ctx.action !== 'setInput' || pendingDrafts.has(ctx)) return run(ctx);
  // 允许调用方复用同一个 ctx，内部转发则沿用这一次的顺序。
  const request = { ...ctx };
  const release = reserveDraft(typeId, request);
  try {
    return await run(request);
  } finally {
    release?.();
  }
}

// 同会话冷启动时先尝试较新的写入。只登记、尚未执行的批次动作不参与等待。
export function claimDraftWrite(ctx: ActivationContext, sessionId: string) {
  const draft = pendingDrafts.get(ctx);
  if (!draft) return;
  const isCurrent = () => !draft.retired && !draft.signal?.aborted
    && (latestDraft.get(sessionId) ?? 0) <= draft.order;
  if (!isCurrent()) return;
  const waiters: Array<() => void> = [];
  draft.writing = { sessionId, waiters };
  return {
    isCurrent,
    canFocus: () => isCurrent() && !draft.edits.has(sessionId),
    waitForNewer() {
      for (const other of pendingDrafts.values()) {
        const writing = other.writing;
        if (writing?.sessionId === sessionId && other.order > draft.order && !other.retired && !other.signal?.aborted) {
          return new Promise<void>(resolve => { writing.waiters.push(resolve); });
        }
      }
    },
    finish() {
      draft.writing = undefined;
      for (const resume of waiters) resume();
    },
    beforeWrite: (id: string, input: string) =>
      draft.beforeWrite?.(id, input) !== false && !draft.edits.has(id),
    notifyWrite(id: string, input: string, state: ChatStore) {
      if (draft.edits.has(id)) return;
      // 资格校验拒绝或 setter 抛错时，仍允许较早的请求完成。
      latestDraft.set(id, draft.order);
      // A direct activation replaces the draft outside the agent undo chain.
      if (draft.afterWrite) draft.afterWrite(id, input, state);
      else invalidateComposerUndo(id);
      draft.edits.notifyWrite(id);
    },
  };
}

async function resolveSession(sessionId: string | null) {
  const { sessionManager } = await import('@/features/chat/core/session/sessionManager');
  const resolvedId = sessionId ?? sessionManager.getCurrentSessionId();
  return {
    sessionId: resolvedId,
    store: resolvedId ? sessionManager.get(resolvedId) : undefined,
  };
}

function projectSession(state: ChatStore): AgentObservationPatch {
  const messageIds = state.messageOrder.slice(-50);
  const draftRevision = stableRevision(state.inputValue);
  return {
    revision: stableRevision(state.sessionId, state.sessionStatus, state.messageOrder, state.currentStreamingMessageId, draftRevision, Boolean(state.pendingBlockingInteraction)),
    route: `chat/${state.sessionId}`,
    mode: state.mode,
    busy: Boolean(state.currentStreamingMessageId),
    selection: state.currentStreamingMessageId ? [stableAgentRef('chat', 'message', state.currentStreamingMessageId)] : [],
    availableActions: ['setInput', 'focusInput', 'scrollToMessage'],
    entities: messageIds.map((id) => {
      const message = state.messageMap.get(id);
      return {
        ref: stableAgentRef('chat', 'message', id),
        kind: 'chat-message',
        label: message ? `${message.role} · ${new Date(message.timestamp).toLocaleString()}` : id,
        actions: ['scrollToMessage'],
        state: { role: message?.role ?? 'unknown', timestamp: message?.timestamp ?? null },
      };
    }),
    affordances: messageIds.map((id) => ({
      ref: stableAgentRef('chat', 'message', id),
      kind: 'chat-message',
      label: state.messageMap.get(id)?.role ?? id,
      actions: ['scrollToMessage'],
      selected: id === state.currentStreamingMessageId,
      value: { sessionId: state.sessionId, messageId: id },
    })),
    ...(state.pendingBlockingInteraction ? {
      pendingDialog: {
        ref: stableAgentRef('chat', 'blocking', state.sessionId),
        kind: 'chat-blocking-interaction',
        title: 'Chat 等待用户操作',
        actions: [],
      },
    } : {}),
    state: {
      sessionId: state.sessionId,
      title: state.title,
      sessionStatus: state.sessionStatus,
      messageCount: state.messageOrder.length,
      messagesTruncated: state.messageOrder.length > messageIds.length,
      streamingMessageId: state.currentStreamingMessageId,
      hasDraft: state.inputValue.length > 0,
      draftLength: state.inputValue.length,
      inputValueRevision: draftRevision,
      attachmentCount: state.attachments.length,
      queuedMessageCount: state.queuedMessages.length,
      pendingApproval: Boolean(state.pendingApprovalRequest),
      agentCanSend: false,
    },
  };
}

export function createChatAgentManifest(
  activation: (ctx: ActivationContext) => ActivationHandlerResult | Promise<ActivationHandlerResult>,
  isRegistered?: () => boolean,
): AppAgentManifest {
  const reservations = new WeakMap<AgentActionCall, ActivationContext>();
  return {
    version: 2,
    description: '观察 Chat 会话、消息锚点和输入草稿状态；仅支持定位与设置草稿，不会自动发送。',
    capabilities: [
      {
        name: 'setInput', description: '设置指定会话的输入草稿；不会发送消息。',
        inputSchema: objectSchema({
          sessionId: { type: 'string', minLength: 1 },
          content: { type: 'string', maxLength: 100000 },
          focus: { type: 'boolean' },
        }, ['content']),
        risk: 'medium', mutates: true, reversible: true, idempotent: true,
      },
      { name: 'focusInput', description: '聚焦 Chat 输入框。', inputSchema: objectSchema({ sessionId: { type: 'string' } }), risk: 'read', mutates: true, reversible: false, idempotent: true },
      {
        // A45-5：定位走 MessageList 程序化滚动 handle，虚拟化长会话（>80 条）同样可达
        name: 'scrollToMessage',
        description: '滚动到指定消息并短暂高亮；支持虚拟化长会话。消息不属于该会话时返回 MESSAGE_NOT_FOUND。',
        inputSchema: objectSchema({ sessionId: { type: 'string' }, messageId: { type: 'string', minLength: 1 } }, ['messageId']),
        risk: 'read', mutates: true, reversible: false, idempotent: true,
        targetKinds: ['chat-message'],
      },
    ],
    async observe(ctx) {
      // Reserve intent before resolving the session. A later edit always wins,
      // including one delivered while the first observation is still pending.
      for (const action of ctx.batch?.actions ?? []) {
        if (action.name !== 'setInput') continue;
        const request = activationContext(ctx, action);
        const release = reserveDraft(ctx.typeId, request);
        if (release) {
          reservations.set(action, request);
          ctx.batch?.onFinish(() => {
            reservations.delete(action);
            release();
          });
        }
      }
      const priorSession = ctx.observation?.state?.sessionId;
      const resolved = await resolveSession(typeof priorSession === 'string' ? priorSession : ctx.instanceKey);
      const state = resolved.store?.getState();
      if (!state || !resolved.sessionId) {
        return { revision: stableRevision('chat', 'not-ready'), busy: true, availableActions: [], state: { sessionId: null, ready: false } };
      }
      return projectSession(state);
    },
    async execute(ctx, action) {
      // 预检可跨过卸载。注册恢复前先拒绝旧请求，独立命令不要求桌面注册。
      if (action.name === 'setInput' && isRegistered?.() === false) {
        return { handled: false, changed: false, code: 'ACTION_UNAVAILABLE', hint: 'Chat 应用注册已失效' };
      }
      const args = actionArgs(action);
      if (action.name === 'scrollToMessage' && typeof args.messageId === 'string') {
        const mismatch = rejectMismatchedTarget(
          action,
          stableAgentRef('chat', 'message', args.messageId),
        );
        if (mismatch) return mismatch;
      }
      const requestedContent = typeof action.args === 'string' ? action.args : args.content;
      const requestedSession = typeof args.sessionId === 'string' ? args.sessionId : ctx.instanceKey;
      const reservation = reservations.get(action);
      const observedSession = ctx.observation?.state?.sessionId;
      // Never resolve an observed message or focus target against a different
      // tab if a previous action changed the active session.
      let target = reservation ?? activationContext(ctx, action);
      if (action.name !== 'setInput' && typeof observedSession === 'string') {
        if (requestedSession && requestedSession !== observedSession) {
          return { handled: false, changed: false, code: 'STALE_OBSERVATION', hint: '请先观察目标会话' };
        }
        target = { ...target, payload: { ...args, sessionId: observedSession } };
      }
      // A replay or batch must be verifiable against the same session. A
      // refreshed observation cannot tell us which implicit target was lost.
      if (action.name === 'setInput' && (reservation || ctx.reverting) &&
          ((!args.sessionId && ctx.rebasedFromRevision) ||
            (requestedSession && ctx.observation?.state?.sessionId !== requestedSession))) {
        return {
          handled: false, changed: false, code: 'STALE_OBSERVATION',
          hint: '请先定位目标会话并重新观察草稿',
        };
      }
      const { previousInput, appliedSession, undoChain, committed, result } = await withDraftOrder(ctx.typeId, target, async (request) => {
        const beforeResolved = await resolveSession(requestedSession);
        let previousInput = beforeResolved.store?.getState()?.inputValue ?? '';
        let appliedSession = requestedSession;
        let undoChain: ReturnType<typeof commitComposerUndo> | undefined;
        const draft = pendingDrafts.get(request);
        if (draft) draft.signal = ctx.signal;
        let committed: ChatStore | undefined;
        let stale = false;
        // 等待 store 期间可能又有用户输入。旧撤销记录只有运行时的同会话观察值。
        if (draft) draft.beforeWrite = (id, input) => {
          const observed = ctx.observation?.state;
          const revision = stableRevision(input);
          if (('expectedInputRevision' in action && action.expectedInputRevision !== revision)
            || ('expectedComposerChain' in action && !matchesComposerUndo(id, action.expectedComposerChain))
            || (ctx.reverting && !('expectedComposerChain' in action) && !allowsLegacyComposerUndo(id))
            || (!args.sessionId && typeof observed?.sessionId === 'string' && observed.sessionId !== id)
            || (observed?.sessionId === id && typeof observed.inputValueRevision === 'string'
              && observed.inputValueRevision !== revision)) {
            stale = true;
            return false;
          }
          appliedSession = id;
          previousInput = input;
          return true;
        };
        if (draft) draft.afterWrite = (id, input, state) => {
          if (previousInput === input || input !== requestedContent) return;
          const restore = 'expectedComposerChain' in action && 'restoreComposerChain' in action
            ? action.restoreComposerChain : undefined;
          undoChain = commitComposerUndo(id, restore);
          committed = state;
        };
        const result = normalizeActivationResult(await activation(request));
        if (draft?.signal?.aborted && result.code === 'DELIVERY_FAILED') {
          result.code = 'CANCELLED';
          result.hint = '草稿写入已取消';
        } else if (stale) {
          result.code = 'STALE_OBSERVATION';
          result.hint = 'Chat 会话或草稿已变化，请重新观察后再操作';
        }
        return { previousInput, appliedSession, undoChain, committed: committed as ChatStore | undefined, result };
      });
      const beforeRevision = stableRevision(previousInput);
      // Focus is attempted after the draft is committed. Report partial
      // delivery and preserve the inverse for the confirmed write only.
      const focusFailed = !result.handled && args.focus === true && !!undoChain
        && (result.code === 'DELIVERY_FAILED' || result.code === 'CANCELLED');
      if (!result.handled && !focusFailed) return result;
      const afterResolved = await resolveSession(appliedSession);
      const live = afterResolved.store?.getState();
      const after = committed?.getSendSignal?.().aborted ? committed : live ?? committed;
      const afterInput = after?.inputValue ?? '';
      result.changed = action.name === 'focusInput' || action.name === 'scrollToMessage'
        ? result.acknowledged === true
        : action.name === 'setInput' && !!after && afterInput === requestedContent && previousInput !== afterInput
          && !!undoChain && matchesComposerUndo(after.sessionId, undoChain.current);
      if (focusFailed && result.changed) {
        result.handled = true;
        result.acknowledged = false;
        result.hint = result.code === 'CANCELLED' ? '草稿已写入，聚焦操作已取消' : '草稿已写入，但输入框未能获得焦点';
      } else if (!result.changed || result.acknowledged !== true) {
        return {
          handled: false,
          changed: false,
          code: 'ACTION_UNAVAILABLE',
          hint: `${action.name} 未改变 Chat 表面状态`,
        };
      }
      if (action.name === 'setInput' && after && undoChain) {
        const writtenRevision = stableRevision(afterInput);
        result.postconditions = [{
          kind: 'state_equals',
          path: 'sessionId',
          value: after.sessionId,
        }, {
          kind: 'state_equals',
          path: 'inputValueRevision',
          value: writtenRevision,
        }];
        // Persist the write precondition with the inverse, outside the public setInput arguments.
        const inverse: AgentActionCall & {
          expectedInputRevision: string;
          expectedComposerChain: string;
          restoreComposerChain: string;
        } = {
          name: 'setInput',
          args: { sessionId: after.sessionId, content: previousInput },
          expectedInputRevision: writtenRevision,
          expectedComposerChain: undoChain.current,
          restoreComposerChain: undoChain.previous,
          expect: [{ kind: 'state_equals', path: 'inputValueRevision', value: beforeRevision }],
        };
        result.undo = { inverse, label: '恢复 Chat 输入草稿' };
        // The session may be torn down by a synchronous write subscriber.
        // Keep the confirmed document just until the receipt is assembled.
        if (committed) result.committed = () => projectSession(committed);
      } else if (action.name === 'scrollToMessage' && typeof args.messageId === 'string') {
        result.entityRefs = [stableAgentRef('chat', 'message', args.messageId)];
      }
      return result;
    },
  };
}

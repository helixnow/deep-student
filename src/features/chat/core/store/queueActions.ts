/**
 * Chat V2 - 队列变更动作（A3/A4/A5）
 *
 * 实现输入消息队列的所有 mutation：入队、移除、清空、提升、重试、回拢、交换。
 * 入队接管附件预览，取回时交还给输入框，送达或移除后释放。
 */

import type { StoreApi } from 'zustand';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import type { ChatStore } from '../types/store';
import type { GetState, SetState, ChatStoreState } from './types';
import type { QueuedMessage } from '../types/queue';
import { QUEUE_HARD_CAP, QUEUE_DEQUEUE_BREATHER_MS, readBlockingInteraction, RetiredDraftError } from '../types/queue';
import type { AttachmentMeta } from '../types/common';
import type { ContextRef } from '../../context/types';
import { revokeAttachmentBlobUrls, submittedRefs } from './attachmentBlobUtils';

// ============================================================================
// 类型定义
// ============================================================================

export interface QueueActions {
  /** 在队尾追加一条 pending 消息；超过硬上限则 no-op */
  enqueueMessage: (
    content: string,
    attachments: AttachmentMeta[],
    contextRefs: ContextRef[],
  ) => void;

  retainUnsentDraft: (content: string, attachments: AttachmentMeta[], contextRefs: ContextRef[]) => void;

  /** 按 id 移除队列项；找不到则 no-op */
  removeQueued: (id: string) => void;

  /** 清空待发与失败项。已交给外部线程的引导须等回执。 */
  clearQueue: () => void;

  /** 将匹配项移动到队首；已是队首或不存在则 no-op */
  promoteQueued: (id: string) => void;

  /** 将 failed 项重置为 pending 并清理 error；找不到则 no-op */
  retryFailed: (id: string) => void;

  /** 取回队列项到草稿，并从队列移除；找不到则 no-op */
  recallToDraft: (id: string) => void;

  /**
   * 草稿与队列项的净零交换：
   * - 若当前草稿为空（trim 后为空且无附件），等同 recallToDraft
   * - 否则：移除目标项 → 将当前草稿作为新 pending 追加到队尾 → 草稿填入目标项内容
   */
  swapQueueWithDraft: (id: string) => void;

  /**
   * 将队列项标记为「已引导」。出队成功后该标志会传播到对应 user message 的
   * `_meta.steered`，从而在聊天页渲染「已引导对话」徽章。
   * 找不到则 no-op；已是 steered 也 no-op（幂等）。
   */
  markSteered: (id: string) => void;

  /**
   * 自动出队下一项：当 sessionStatus 为 idle、队列非空、未在出队、无阻塞交互、
   * 且无 failed 项时，将队首项移除并通过 store.sendMessage 发送。
   * 失败时将该项以 status='failed' + error 消息重新插回队首。
   * 若该项 steered=true，发送成功后会更新 user message 的 _meta.steered。
   */
  maybeDequeue: (resumeHead?: QueuedMessage) => Promise<void>;
  stopAndPauseQueue: (interruptExternal?: () => Promise<boolean>) => Promise<void>;
  getResumableQueueHead: () => QueuedMessage | undefined;

  setSessionClosing: (closing: boolean) => void;
  getSendSignal: () => AbortSignal;
  getTurnSignal: () => AbortSignal;
  getQueueStopGeneration: () => number;

  /**
   * 🔧 P0 定时器竞态修复（内部清理接口）：
   * 取消 maybeDequeue 出队后的 300ms breather setTimeout。
   * Store 销毁 / LRU 淘汰路径必须调用，否则 timer 在 destroy 后仍会 fire：
   * set({ dequeuing: false }) 写入已摘除的 store，并可能级联触发
   * maybeDequeue → sendMessage 把队首消息发到已清空回调的僵尸会话上（静默丢消息）。
   * 由 createChatStore 组合进 disposeRuntimeTimers，一般不应被 UI 直接调用。
   */
  cancelDequeueBreather: () => void;
}

// ============================================================================
// 唯一 id 生成
// ============================================================================

let _counter = 0;
/**
 * 生成 q_ 前缀的 client-side 队列项 id。
 * 同步连续调用也保证唯一（计数器递增 + 时间戳）。
 */
function genQueuedId(): string {
  _counter += 1;
  return `q_${Date.now().toString(36)}_${_counter.toString(36)}`;
}

/** A temporary restriction interrupted preparation. The queue still owns the draft. */
export class PausedPreparationError extends DOMException {
  constructor(message: string) {
    super(message, 'AbortError');
  }
}

// A restriction can begin and end within one render. Observe the store directly
// until the next owner takes over, even if the composer never hides its button.
export function watchSendPreparation(
  store: StoreApi<ChatStore> | null,
  initial: ChatStore,
  stillValid?: (current: ChatStore) => boolean,
) {
  const signal = initial.getSendSignal?.();
  const generation = initial.getQueueStopGeneration?.();
  const wasStopped = () => initial.getQueueStopGeneration?.() !== generation;
  const maintenance = useSystemStatusStore.getState().maintenanceGeneration;
  let cancelled = false;
  let watching = true;
  const unsubscribe = store?.subscribe?.(current => {
    if (current.sessionId !== initial.sessionId || current.permissionPresetSyncing ||
        (stillValid && !stillValid(current))) cancel();
  });
  signal?.addEventListener('abort', cancel, { once: true });
  function handOff() {
    if (!watching) return;
    watching = false;
    unsubscribe?.();
    signal?.removeEventListener('abort', cancel);
  }
  function cancel() {
    cancelled = true;
    handOff();
  }
  function isCurrent() {
    if (cancelled || signal?.aborted || wasStopped()) return false;
    if (!watching) return true;
    const system = useSystemStatusStore.getState();
    return !system.maintenanceMode && system.maintenanceGeneration === maintenance &&
      !(store?.getState() ?? initial).permissionPresetSyncing;
  }
  return { signal, wasStopped, isCurrent, handOff, cancel };
}

function pendingRetry(item: QueuedMessage): QueuedMessage {
  const { error: _err, failedSteerThreadId: _thread, ...rest } = item;
  return { ...rest, status: 'pending' };
}

function recalledDraft(item: QueuedMessage, refs: ContextRef[]) {
  const sticky = refs.filter(ref => ref.isSticky);
  return {
    inputValue: item.content,
    inputValueDirty: true,
    attachments: item.attachments,
    pendingContextRefs: [
      ...sticky,
      ...item.contextRefs.filter(ref => !sticky.some(current => current.resourceId === ref.resourceId)),
    ],
    pendingContextRefsDirty: true,
  };
}

// ============================================================================
// 工厂函数
// ============================================================================

export function createQueueActions(set: SetState, getState: GetState): QueueActions {
  // 🔧 P0 定时器竞态修复：跟踪出队 breather timer（每 store 实例一份闭包）。
  // destroy/淘汰路径通过 cancelDequeueBreather 取消，避免 timer 在 store
  // 摘除后仍写状态或触发新一轮出队。
  let dequeueBreatherTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let sends = new AbortController();
  let turn: AbortController | undefined;
  const retireTurn = () => {
    const previous = turn;
    turn = undefined;
    previous?.abort();
  };
  let pausedAfterError: string | undefined;
  let stopRequest: { replyId: string | null } | undefined;
  let deliveryPaused = false;
  let stopGeneration = 0;

  const getResumableQueueHead = () => {
    const s = getState();
    const head = s.queuedMessages[0];
    if (!head || sends.signal.aborted || !s._sendCallback || !s.canSend() ||
        s.dequeuing || s.preparingQueuedMessage || s.messageOperationLock || s.compactionInProgress ||
        s.permissionPresetSyncing || readBlockingInteraction(s) !== null ||
        s.inputValue || s.attachments.length || s.pendingContextRefs.some(ref => !ref.isSticky)) return;
    if (s.queuedMessages.some(item => item.failedSteerThreadId ||
        (item.status !== 'pending' && !(item === head && item.status === 'failed')))) return;
    return head;
  };

  // A committed turn is retried from history. Preserve the dependent messages
  // for explicit recall, without interrupting a separate external correction.
  const keepForRecall = (reason: 'error' | 'closing' | 'disposed' = 'error') => {
    const { queuedMessages, unsentDrafts, preparingQueuedMessage } = getState();
    const held = queuedMessages.filter(item => reason === 'disposed' || item.status === 'pending');
    const preparing = reason !== 'error' && preparingQueuedMessage;
    if (preparing) held.unshift(preparing);
    if (!held.length) return;
    set({
      ...(preparing && { preparingQueuedMessage: null, dequeuing: false }),
      queuedMessages: queuedMessages.filter(item => !held.includes(item)),
      unsentDrafts: [...unsentDrafts, ...held.map(item => ({ ...item, status: 'draft' as const }))],
    });
  };

  return {
    getSendSignal: () => sends.signal,
    getTurnSignal: () => disposed ? sends.signal : (turn ??= new AbortController()).signal,
    getQueueStopGeneration: () => stopGeneration,
    getResumableQueueHead,

    stopAndPauseQueue: async (interruptExternal) => {
      const state = getState();
      if (!interruptExternal && !state.canAbort()) return;
      const replyId = state.currentStreamingMessageId;
      if (replyId && stopRequest?.replyId === replyId) return;
      // The mirror can settle synchronously. Native timelines, conversely,
      // can deliver cancellation only after the host acknowledges the stop.
      const request = { replyId };
      stopRequest = request;
      let accepted = false;
      try {
        if (interruptExternal) accepted = await interruptExternal();
        else await state.abortStream();
      } finally {
        if (stopRequest === request && !accepted) stopRequest = undefined;
      }
    },
    setSessionClosing: closing => {
      if (closing) {
        sends.abort();
        keepForRecall('closing');
      } else if (!disposed && sends.signal.aborted) {
        sends = new AbortController();
      }
    },

    enqueueMessage: (content, attachments, refs) => {
      if (disposed) return;
      const state = getState() as ChatStoreState;
      if (state.queuedMessages.length >= QUEUE_HARD_CAP) return;
      // A retry can reuse the same assistant message ID.
      if (state.sessionStatus === 'streaming') pausedAfterError = undefined;
      // A new composer submission resumes delivery, even during regeneration.
      deliveryPaused = false;
      const contextRefs = submittedRefs(state.attachments, attachments, refs);
      const item: QueuedMessage = {
        id: genQueuedId(),
        content,
        attachments,
        contextRefs,
        createdAt: Date.now(),
        status: 'pending',
      };
      // Move only the submitted items. clearAttachments would revoke the previews
      // needed by recall, and would leave non-file references on the next draft.
      set((s) => ({
        queuedMessages: [...s.queuedMessages, item],
        attachments: s.attachments.filter(a => !attachments.includes(a)),
        pendingContextRefs: s.pendingContextRefs.filter(ref => ref.isSticky || !contextRefs.includes(ref)),
        pendingContextRefsDirty: s.pendingContextRefsDirty || contextRefs.length > 0,
      }));
    },

    retainUnsentDraft: (content, attachments, refs) => {
      if (disposed) return;
      const contextRefs = submittedRefs(getState().attachments, attachments, refs);
      const draft: QueuedMessage = {
        id: genQueuedId(), content, attachments, contextRefs, createdAt: Date.now(), status: 'draft',
      };
      set((s) => ({
        unsentDrafts: [...s.unsentDrafts, draft],
        attachments: s.attachments.filter(a => !attachments.includes(a)),
        pendingContextRefs: s.pendingContextRefs.filter(ref => ref.isSticky || !contextRefs.includes(ref)),
        pendingContextRefsDirty: s.pendingContextRefsDirty || contextRefs.length > 0,
      }));
    },

    removeQueued: (id) => {
      const item = getState().queuedMessages.find(q => q.id === id) ?? getState().unsentDrafts?.find(q => q.id === id);
      if (!item) return;
      revokeAttachmentBlobUrls(item.attachments);
      set((s) => ({
        queuedMessages: s.queuedMessages.filter((q) => q.id !== id),
        unsentDrafts: s.unsentDrafts?.filter((q) => q.id !== id) ?? [],
      }));
    },

    clearQueue: () => {
      deliveryPaused = false;
      const queuedMessages = getState().queuedMessages.filter(item => {
        if (item.status === 'steering') return true;
        revokeAttachmentBlobUrls(item.attachments);
        return false;
      });
      set({ queuedMessages });
    },

    promoteQueued: (id) => {
      set((s) => {
        const queue = (s as ChatStoreState).queuedMessages;
        const idx = queue.findIndex((q) => q.id === id);
        if (idx <= 0) return {};
        const item = queue[idx];
        return {
          queuedMessages: [item, ...queue.slice(0, idx), ...queue.slice(idx + 1)],
        };
      });
    },

    retryFailed: (id) => {
      if (getState().queuedMessages.some(q => q.id === id && q.status === 'failed')) deliveryPaused = false;
      set((s) => ({
        queuedMessages: (s as ChatStoreState).queuedMessages.map((q) => {
          if (q.id !== id || q.status !== 'failed') return q;
          // Only explicit ordinary retries re-enter automatic delivery.
          return pendingRetry(q);
        }),
      }));
    },

    recallToDraft: (id) => {
      set((s) => {
        const state = s as ChatStoreState;
        const item = state.queuedMessages.find((q) => q.id === id) ?? state.unsentDrafts?.find(q => q.id === id);
        if (!item || item.status === 'steering') return {};
        return {
          queuedMessages: state.queuedMessages.filter((q) => q.id !== id),
          unsentDrafts: state.unsentDrafts?.filter(q => q.id !== id) ?? [],
          ...recalledDraft(item, state.pendingContextRefs),
        };
      });
    },

    swapQueueWithDraft: (id) => {
      set((s) => {
        const state = s as ChatStoreState;
        const item = state.queuedMessages.find((q) => q.id === id);
        if (!item || item.status === 'steering') return {};
        const draftRefs = state.pendingContextRefs.filter(ref => !ref.isSticky);
        const draftEmpty = !state.inputValue.trim() && !state.attachments.length && !draftRefs.length;
        const without = state.queuedMessages.filter((q) => q.id !== id);
        const nextQueue: QueuedMessage[] = draftEmpty
          ? without
          : [
              ...without,
              {
                id: genQueuedId(),
                content: state.inputValue,
                attachments: state.attachments,
                contextRefs: draftRefs,
                createdAt: Date.now(),
                status: 'pending',
              },
            ];
        return {
          queuedMessages: nextQueue,
          ...recalledDraft(item, state.pendingContextRefs),
        };
      });
    },

    markSteered: (id) => {
      if (getState().queuedMessages.some(q => q.id === id && q.status === 'pending')) deliveryPaused = false;
      set((s) => ({
        queuedMessages: (s as ChatStoreState).queuedMessages.map((q) =>
          q.id === id && !q.steered ? { ...q, steered: true } : q,
        ),
      }));
    },

    maybeDequeue: async (resumeHead) => {
      // Read state at entry; sendMessage is wired onto the store by createChatStore.
      const s0 = getState();

      if (s0.sessionStatus !== 'idle') return;
      // Only the stopped turn decides whether to pause. Later history retries
      // and background turns also reach idle, sometimes with the same reply ID.
      if (stopRequest && s0.lastStreamOutcome === 'cancelled') {
        deliveryPaused = true;
        // A draft check started before Stop must stay retired even after a new
        // submission releases the pause, or when there was no queue to pause.
        stopGeneration += 1;
      }
      stopRequest = undefined;
      retireTurn();
      if (sends.signal.aborted) return;
      // The IPC can succeed before the stream fails. The idle subscription
      // observes that failure even if the delivery timer has not expired yet.
      // Handle it once so a later explicit submission isn't paused as well.
      const failedTurn = s0.lastStreamOutcome === 'error' ? s0.messageOrder.at(-1) : undefined;
      if (failedTurn && failedTurn !== pausedAfterError) {
        pausedAfterError = failedTurn;
        keepForRecall();
        return;
      }
      if (resumeHead && resumeHead !== getResumableQueueHead()) return;
      if (deliveryPaused && !resumeHead && s0.queuedMessages.length) return;
      deliveryPaused = false;
      if (s0.queuedMessages.length === 0) return;
      if (s0.dequeuing || s0.preparingQueuedMessage) return;
      if (readBlockingInteraction(s0) !== null) return;
      if (!resumeHead && (s0.queuedMessages[0].status !== 'pending' ||
          s0.queuedMessages.some(q => q.status === 'failed' || q.status === 'steering'))) return;

      // A read-only store silently ignores sendMessage. A loaded session whose
      // adapter has detached would commit a local-only turn and lose its draft.
      if (typeof s0.sendMessage !== 'function' || s0.canSend?.() === false) return;
      if (s0.isDataLoaded && !s0._sendCallback) return;

      // Reserve a failed retry in the same update, without exposing an
      // intermediate pending item to another subscriber.
      const [first, ...rest] = s0.queuedMessages;
      const head = first.status === 'failed' ? pendingRetry(first) : first;
      const deliveryGeneration = stopGeneration;
      set({ queuedMessages: rest, preparingQueuedMessage: head, dequeuing: true });
      // A store subscriber may synchronously close the session.
      if (getState().preparingQueuedMessage !== head) return;

      // 队列提交只读取本轮快照和会话固定引用，异步准备期间也不占用输入框。
      const queuedRefs = head.contextRefs.filter((ref) => !ref.isSticky);
      const stickyRefs = s0.pendingContextRefs.filter(ref =>
        ref.isSticky && !queuedRefs.some(queued => queued.resourceId === ref.resourceId));
      // Another submission can commit before this delivery's receipt arrives.
      const submittedUserId = (after: ChatStoreState) => after.messageOrder.find(id => {
        if (s0.messageMap.has(id)) return false;
        const message = after.messageMap.get(id);
        return message?.role === 'user' && (message.attachments === head.attachments ||
          message.blockIds.some(blockId => after.blocks.get(blockId)?.content === head.content));
      });
      let skipBreather = false;
      try {
        await s0.sendMessage(head.content, head.attachments, [...stickyRefs, ...queuedRefs]);
        revokeAttachmentBlobUrls(head.attachments);
        if (disposed) return;
        // An alternate send callback may not use sendMessageWithIds.
        if (getState().preparingQueuedMessage === head) set({ preparingQueuedMessage: null });
        if (head.steered && typeof s0.updateMessageMeta === 'function') {
          const id = submittedUserId(getState());
          if (id) s0.updateMessageMeta(id, { steered: true });
        }
      } catch (err) {
        if (err instanceof RetiredDraftError) {
          // Close transferred this item to the draft list, including its preview.
          skipBreather = true;
          return;
        }
        if (disposed) {
          revokeAttachmentBlobUrls(head.attachments);
          return;
        }
        const current = getState();
        if (err instanceof PausedPreparationError && stopGeneration === deliveryGeneration) {
          // Before local commit the reservation still owns the draft. After it,
          // history owns the cancelled message. Neither case should send the tail.
          deliveryPaused = true;
          skipBreather = true;
          if (current.preparingQueuedMessage === head) {
            set({ dequeuing: false, preparingQueuedMessage: null, queuedMessages: [head, ...current.queuedMessages] });
          } else {
            revokeAttachmentBlobUrls(head.attachments);
            set({ dequeuing: false });
          }
          return;
        }
        if (current.preparingQueuedMessage !== head) {
          // The local turn committed. Its idle transition handles terminal
          // errors. A late failure must not roll back a newer preparation.
          revokeAttachmentBlobUrls(head.attachments);
          // A retry or continuation can reuse both message IDs after Stop.
          if (stopGeneration !== deliveryGeneration) return;
          const id = current.sessionStatus !== 'idle' && submittedUserId(current);
          if (id && current.messageOrder.at(-2) === id) keepForRecall();
          return;
        }
        // Only a retry, skip or new submission should resume a failed queue.
        // A timer here could send the next item while the user edits this one.
        skipBreather = true;
        const errorMsg = err instanceof Error ? err.message : String(err);
        set((cur) => ({
          dequeuing: false,
          preparingQueuedMessage: null,
          queuedMessages: [
            { ...head, status: 'failed' as const, error: errorMsg },
            ...(cur as ChatStoreState).queuedMessages,
          ],
        }));
      } finally {
        // The visual gap starts only after preparation settles. An earlier idle
        // transition may have been ignored while this item owned the queue.
        if (!disposed && !skipBreather) {
          dequeueBreatherTimer = setTimeout(() => {
            dequeueBreatherTimer = null;
            if (disposed) return;
            set({ dequeuing: false });
            void getState().maybeDequeue?.();
          }, QUEUE_DEQUEUE_BREATHER_MS);
        }
      }
    },

    cancelDequeueBreather: () => {
      if (disposed) return;
      disposed = true;
      sends.abort();
      retireTurn();
      const { queuedMessages, unsentDrafts, preparingQueuedMessage } = getState();
      queuedMessages.forEach(item => revokeAttachmentBlobUrls(item.attachments));
      unsentDrafts?.forEach(item => revokeAttachmentBlobUrls(item.attachments));
      // Retire live reservations before another store can own this session's
      // draft key. A late bridge receipt must not rewrite the new store's data.
      if (preparingQueuedMessage || queuedMessages.some(item => item.status === 'steering')) {
        keepForRecall('disposed');
      }
      if (dequeueBreatherTimer !== null) {
        clearTimeout(dequeueBreatherTimer);
        dequeueBreatherTimer = null;
      }
    },
  };
}

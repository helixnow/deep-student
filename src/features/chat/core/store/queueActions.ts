/**
 * Chat V2 - 队列变更动作（A3/A4/A5）
 *
 * 实现输入消息队列的所有 mutation：入队、移除、清空、提升、重试、回拢、交换。
 * 入队接管附件预览，取回时交还给输入框，送达或移除后释放。
 */

import type { GetState, SetState, ChatStoreState } from './types';
import type { QueuedMessage } from '../types/queue';
import { QUEUE_HARD_CAP, QUEUE_DEQUEUE_BREATHER_MS, readBlockingInteraction } from '../types/queue';
import type { AttachmentMeta } from '../types/common';
import type { ContextRef } from '../../context/types';
import { revokeAttachmentBlobUrls } from './attachmentBlobUtils';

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

  /** 清空整个队列（包括 failed 项） */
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
  maybeDequeue: () => Promise<void>;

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

// ============================================================================
// 工厂函数
// ============================================================================

export function createQueueActions(set: SetState, getState: GetState): QueueActions {
  // 🔧 P0 定时器竞态修复：跟踪出队 breather timer（每 store 实例一份闭包）。
  // destroy/淘汰路径通过 cancelDequeueBreather 取消，避免 timer 在 store
  // 摘除后仍写状态或触发新一轮出队。
  let dequeueBreatherTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  return {
    enqueueMessage: (content, attachments, contextRefs) => {
      const state = getState() as ChatStoreState;
      if (state.queuedMessages.length >= QUEUE_HARD_CAP) return;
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

    retainUnsentDraft: (content, attachments, contextRefs) => {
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
      getState().queuedMessages.forEach(item => revokeAttachmentBlobUrls(item.attachments));
      set({ queuedMessages: [] });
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
      set((s) => ({
        queuedMessages: (s as ChatStoreState).queuedMessages.map((q) => {
          if (q.id !== id) return q;
          // Only explicit ordinary retries re-enter automatic delivery.
          const { error: _err, failedSteerThreadId: _thread, ...rest } = q;
          return { ...rest, status: 'pending' as const };
        }),
      }));
    },

    recallToDraft: (id) => {
      set((s) => {
        const state = s as ChatStoreState;
        const item = state.queuedMessages.find((q) => q.id === id) ?? state.unsentDrafts?.find(q => q.id === id);
        if (!item) return {};
        const sticky = state.pendingContextRefs.filter(ref => ref.isSticky);
        return {
          queuedMessages: state.queuedMessages.filter((q) => q.id !== id),
          unsentDrafts: state.unsentDrafts?.filter(q => q.id !== id) ?? [],
          inputValue: item.content,
          inputValueDirty: true,
          attachments: item.attachments,
          pendingContextRefs: [
            ...sticky,
            ...item.contextRefs.filter(ref => !sticky.some(current => current.resourceId === ref.resourceId)),
          ],
          pendingContextRefsDirty: true,
        };
      });
    },

    swapQueueWithDraft: (id) => {
      set((s) => {
        const state = s as ChatStoreState;
        const item = state.queuedMessages.find((q) => q.id === id);
        if (!item) return {};
        const draftEmpty = !state.inputValue.trim() && !state.attachments.length && !state.pendingContextRefs.length;
        const without = state.queuedMessages.filter((q) => q.id !== id);
        const nextQueue: QueuedMessage[] = draftEmpty
          ? without
          : [
              ...without,
              {
                id: genQueuedId(),
                content: state.inputValue,
                attachments: state.attachments,
                contextRefs: state.pendingContextRefs,
                createdAt: Date.now(),
                status: 'pending',
              },
            ];
        return {
          queuedMessages: nextQueue,
          inputValue: item.content,
          attachments: item.attachments,
          pendingContextRefs: item.contextRefs,
        };
      });
    },

    markSteered: (id) => {
      set((s) => ({
        queuedMessages: (s as ChatStoreState).queuedMessages.map((q) =>
          q.id === id && !q.steered ? { ...q, steered: true } : q,
        ),
      }));
    },

    maybeDequeue: async () => {
      // Read state at entry; sendMessage is wired onto the store by createChatStore.
      const s0 = getState() as ChatStoreState & {
        sendMessage?: (content: string, attachments: AttachmentMeta[], queuedRefs: ContextRef[]) => Promise<void>;
        updateMessageMeta?: (messageId: string, meta: { steered?: boolean }) => void;
      };

      // 🔧 P0：store 已进入销毁清理阶段时不再出队（防止销毁窗口内丢消息）
      if (disposed) return;
      if (s0.sessionStatus !== 'idle') return;
      if (s0.queuedMessages.length === 0) return;
      if (s0.dequeuing || s0.preparingQueuedMessage) return;
      if (readBlockingInteraction(s0) !== null) return;
      if (s0.queuedMessages.some((q) => q.status === 'failed')) return;
      if (s0.queuedMessages[0].status !== 'pending') return;

      // Defensive: if sendMessage is not wired yet (mid-init / teardown), bail
      // BEFORE removing the head item — otherwise we'd silently drop messages.
      if (typeof s0.sendMessage !== 'function') return;

      const [head, ...rest] = s0.queuedMessages;
      set({ queuedMessages: rest, preparingQueuedMessage: head, dequeuing: true });

      // 队列提交只读取本轮快照和会话固定引用，异步准备期间也不占用输入框。
      const queuedRefs = head.contextRefs.filter((ref) => !ref.isSticky);
      const stickyRefs = s0.pendingContextRefs.filter(ref =>
        ref.isSticky && !queuedRefs.some(queued => queued.resourceId === ref.resourceId));
      try {
        await s0.sendMessage(head.content, head.attachments, [...stickyRefs, ...queuedRefs]);
        revokeAttachmentBlobUrls(head.attachments);
        if (disposed) return;
        // An alternate send callback may not use sendMessageWithIds.
        if (getState().preparingQueuedMessage === head) set({ preparingQueuedMessage: null });
        // Propagate the steered flag to the freshly-created user message so the
        // chat UI can render the「已引导对话」badge above it.
        // We locate the user message by scanning the message order tail —
        // sendMessage just appended it, and `dequeuing=true` blocks further
        // enqueue/dequeue, so the latest user message is unambiguous.
        if (head.steered && typeof s0.updateMessageMeta === 'function') {
          const after = getState() as ChatStoreState;
          for (let i = after.messageOrder.length - 1; i >= 0; i -= 1) {
            const msg = after.messageMap.get(after.messageOrder[i]);
            if (msg?.role === 'user') {
              s0.updateMessageMeta(msg.id, { steered: true });
              break;
            }
          }
        }
      } catch (err) {
        if (disposed) {
          revokeAttachmentBlobUrls(head.attachments);
          return;
        }
        if (!getState().preparingQueuedMessage) {
          // The local turn already exists. Retrying belongs to that message;
          // keep later items manual instead of sending through the failure.
          revokeAttachmentBlobUrls(head.attachments);
          set(cur => ({
            unsentDrafts: [
              ...cur.unsentDrafts,
              ...cur.queuedMessages.map(item => ({ ...item, status: 'draft' as const })),
            ],
            queuedMessages: [],
          }));
          return;
        }
        const errorMsg = err instanceof Error ? err.message : String(err);
        set((cur) => ({
          preparingQueuedMessage: null,
          queuedMessages: [
            { ...head, status: 'failed' as const, error: errorMsg },
            ...(cur as ChatStoreState).queuedMessages,
          ],
        }));
      } finally {
        // The visual gap starts only after preparation settles. An earlier idle
        // transition may have been ignored while this item owned the queue.
        if (!disposed) {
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
      getState().queuedMessages.forEach(item => revokeAttachmentBlobUrls(item.attachments));
      getState().unsentDrafts?.forEach(item => revokeAttachmentBlobUrls(item.attachments));
      if (dequeueBreatherTimer !== null) {
        clearTimeout(dequeueBreatherTimer);
        dequeueBreatherTimer = null;
      }
    },
  };
}

import React, { useCallback } from 'react';
import i18n from 'i18next';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { StoreApi } from 'zustand';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import type { ChatStore } from '../../core/types/store';
import { globalSessionDraftLru } from './composerDraftAndPaste';
import { QueuedMessageBubble } from './QueuedMessageBubble';
import { QueueErrorBar } from './QueueErrorBar';
import type { QueuedMessage } from '../../core/types/queue';
import {
  selectActiveExternalThreadForSession,
  steerTurn,
  useAgentMeshStore,
} from '@/features/agent-mesh';

// Stable empty-array reference. We need this so that older mock stores in
// existing tests (which don't declare `queuedMessages`) don't get a fresh
// `[]` literal on every selector run, which would break `useShallow` equality
// and infinite-loop renders. `Object.freeze` makes accidental mutation throw
// in dev (sloppy mode it's silent, but tests run in strict mode).
const EMPTY_QUEUE: readonly QueuedMessage[] = Object.freeze([]);

// Scope lookup to this dock. The short-screen dialog has its own focus trap
// and must not focus a hidden composer or a different split pane.
function composerFor(stack: HTMLElement | null) {
  return stack?.closest('.chat-queue-slot')?.nextElementSibling
    ?.querySelector<HTMLTextAreaElement>('[data-slot="composer-text-viewport"] textarea');
}

function focusAdjacent(stack: HTMLElement | null, state: ChatStore) {
  const active = stack?.ownerDocument.activeElement;
  if (!stack || !active || !stack.contains(active)) return;
  // A skip may immediately dispatch the following item as well. The DOM
  // still contains both rows until React commits the event's updates.
  const remaining = new Set([...state.queuedMessages, ...(state.unsentDrafts ?? [])]
    .filter(item => item.status !== 'steering').map(item => item.id));
  const rows = Array.from(stack.querySelectorAll<HTMLElement>('[data-queue-id]'));
  const index = rows.findIndex(row => row.contains(active));
  const adjacent = [...rows.slice(index + 1), ...rows.slice(0, Math.max(0, index)).reverse()]
    .filter(row => remaining.has(row.dataset.queueId ?? ''))
    .map(row => row.querySelector('button'))
    .find(button => button && !button.disabled);
  (adjacent ?? composerFor(stack))?.focus();
}

interface Props {
  store: StoreApi<ChatStore>;
  allowSteer: boolean;
}

/**
 * 队列堆叠容器。
 * - 队首在顶部（最先发送），队尾紧贴 InputBar（最新加入）。
 * - 失败时在堆叠最顶部显示 QueueErrorBar。
 * - 自身只订阅 queue 相关状态，避免与 InputBar 主体的 selector 冲突。
 */
export const QueuedMessageStack: React.FC<Props> = React.memo(({ store, allowSteer }) => {
  const stackRef = React.useRef<HTMLDivElement>(null);
  // 仅订阅 queuedMessages：inputValue / attachments / sessionStatus 只在点击时才需要，
  // 通过 store.getState() 即时读取，避免每次按键都重渲染整个队列堆叠
  const {
    sessionId,
    queuedMessages,
    unsentDrafts,
    queueDraftSaveFailed,
    removeQueued,
    recallToDraft,
    promoteQueued,
    markSteered,
    retryFailed,
    clearQueue,
    abortStream,
    maybeDequeue,
  } = useStore(
    store,
    useShallow((s) => ({
      sessionId: s.sessionId,
      queuedMessages: s.queuedMessages ?? EMPTY_QUEUE,
      unsentDrafts: s.unsentDrafts ?? EMPTY_QUEUE,
      queueDraftSaveFailed: s.queueDraftSaveFailed,
      removeQueued: s.removeQueued,
      recallToDraft: s.recallToDraft,
      promoteQueued: s.promoteQueued,
      markSteered: s.markSteered,
      retryFailed: s.retryFailed,
      clearQueue: s.clearQueue,
      abortStream: s.abortStream,
      maybeDequeue: s.maybeDequeue,
    })),
  );

  const activeExternalThread = useAgentMeshStore((meshState) =>
    selectActiveExternalThreadForSession(meshState, sessionId),
  );
  const effectiveAllowSteer = allowSteer || Boolean(activeExternalThread);

  // Two actions can run before React has removed the old controls. A retry
  // replaces the item with a new reservation, even though the ID is the same.
  const isCurrent = useCallback((item: QueuedMessage) => {
    const state = store.getState();
    return (item.status === 'draft' ? state.unsentDrafts : state.queuedMessages)?.includes(item);
  }, [store]);

  const handleClick = useCallback((item: QueuedMessage) => {
    if (!isCurrent(item)) return;
    const state = store.getState();
    const field = composerFor(stackRef.current);
    const pills = state.sessionId ? globalSessionDraftLru.getDraft(state.sessionId)?.pastedPills : undefined;
    // Mobile IMEs can have a live composition not yet committed to the store.
    if (state.inputValue || field?.value || state.attachments.length ||
        state.pendingContextRefs?.some(ref => !ref.isSticky) || pills?.length) {
      showGlobalNotification('info', i18n.t('chatV2:queue.bubble.draftOccupied'));
      return;
    }
    recallToDraft(item.id);
    if (field) field.focus({ preventScroll: true });
    else focusAdjacent(stackRef.current, store.getState());
  }, [store, recallToDraft, isCurrent]);

  const handleSteer = useCallback(async (queuedItem: QueuedMessage) => {
    if (!isCurrent(queuedItem) || queuedItem.status === 'steering') return;
    const { id } = queuedItem;
    const currentSessionId = store.getState().sessionId;
    const currentExternalThread = selectActiveExternalThreadForSession(
      useAgentMeshStore.getState(),
      currentSessionId,
    );
    // Never reinterpret a click rendered for another thread as a local abort
    // (or as permission to send the correction to a replacement thread).
    if (currentSessionId !== sessionId || currentExternalThread?.threadId !== activeExternalThread?.threadId) return;
    if (queuedItem.status === 'failed' && (!queuedItem.failedSteerThreadId ||
        queuedItem.failedSteerThreadId !== currentExternalThread?.threadId)) return;
    if (currentExternalThread) {
      if (queuedItem.attachments.length || queuedItem.contextRefs.length) {
        showGlobalNotification('info', i18n.t('chatV2:queue.bubble.textOnlySteer'));
        return;
      }
      // Reserve the item before invoking the bridge. A second click or an idle
      // transition during the await must not deliver the same message again.
      const reservation: QueuedMessage = {
        ...queuedItem,
        status: 'steering',
        error: undefined,
        failedSteerThreadId: currentExternalThread.threadId,
      };
      store.setState(state => ({
        queuedMessages: state.queuedMessages.map(item => item === queuedItem ? reservation : item),
      }));
      focusAdjacent(stackRef.current, store.getState());
      const fail = (error: string) => {
        if (!store.getState().queuedMessages.includes(reservation)) return;
        store.setState((state) => ({
          queuedMessages: state.queuedMessages.map(item =>
            item === reservation ? { ...item, status: 'failed', error } : item),
        }));
      };
      try {
        const ok = await steerTurn({
          threadId: currentExternalThread.threadId,
          chatSessionId: currentSessionId || currentExternalThread.chatSessionId,
          text: queuedItem.content,
          priority: 'correction',
        });
        if (ok === true) {
          if (!store.getState().queuedMessages.includes(reservation)) return;
          removeQueued(id);
          if (store.getState().sessionStatus === 'idle') void maybeDequeue?.();
        } else {
          fail(i18n.t('chatV2:queue.error.guidanceNotSent'));
        }
      } catch (err) {
        fail(getErrorMessage(err) || i18n.t('chatV2:queue.error.guidanceNotSent'));
      }
      return;
    }

    // Mark as steered first so the flag survives the promote → dequeue chain
    // and propagates to the resulting user message's _meta.steered.
    markSteered?.(id);
    promoteQueued(id);
    if (store.getState().sessionStatus === 'streaming') {
      try {
        await abortStream();
        // Idle-transition subscription will fire maybeDequeue.
      } catch (err) {
        console.error('[QueuedMessageStack] abort during steer failed:', err);
      }
    } else {
      // Already idle: no transition will fire, so trigger dequeue explicitly.
      void maybeDequeue?.();
    }
  }, [sessionId, activeExternalThread?.threadId, isCurrent, markSteered, promoteQueued, removeQueued, abortStream, store, maybeDequeue]);

  const handleRemove = (item: QueuedMessage) => {
    if (!isCurrent(item) || item.status === 'steering') return;
    removeQueued(item.id);
    if (item.status === 'failed' && store.getState().sessionStatus === 'idle') {
      void maybeDequeue?.();
    }
    focusAdjacent(stackRef.current, store.getState());
  };

  if (!queuedMessages.length && !unsentDrafts.length) return null;

  const failed = queuedMessages.find((q) => q.status === 'failed');

  return (
    <div ref={stackRef} className="chat-queued-messages mb-2 flex flex-col gap-1.5" data-testid="queued-message-stack">
      {queueDraftSaveFailed && (
        <p role="alert" className="text-xs text-danger">{i18n.t('chatV2:queue.bubble.saveFailed')}</p>
      )}
      {failed && (
        <QueueErrorBar
          failedItem={failed}
          onRetrySteer={failed.failedSteerThreadId && failed.failedSteerThreadId === activeExternalThread?.threadId
            ? () => void handleSteer(failed)
            : undefined}
          onRetry={() => {
            if (!isCurrent(failed)) return;
            retryFailed(failed.id);
            if (store.getState().sessionStatus === 'idle') {
              void maybeDequeue?.();
            }
            focusAdjacent(stackRef.current, store.getState());
          }}
          onSkip={() => handleRemove(failed)}
          onClearAll={() => {
            if (!isCurrent(failed)) return;
            clearQueue();
            focusAdjacent(stackRef.current, store.getState());
          }}
        />
      )}
      {[...queuedMessages, ...unsentDrafts].map((item) => (
        <QueuedMessageBubble
          key={item.id}
          item={item}
          allowSteer={effectiveAllowSteer && item.status === 'pending'}
          textOnly={Boolean(activeExternalThread && (item.attachments.length || item.contextRefs.length))}
          onClick={() => handleClick(item)}
          onSteer={() => void handleSteer(item)}
          onDelete={() => handleRemove(item)}
        />
      ))}
    </div>
  );
});

QueuedMessageStack.displayName = 'QueuedMessageStack';

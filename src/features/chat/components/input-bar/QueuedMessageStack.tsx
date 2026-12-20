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

  const handleClick = useCallback((id: string) => {
    const state = store.getState();
    const pills = state.sessionId ? globalSessionDraftLru.getDraft(state.sessionId)?.pastedPills : undefined;
    if (state.inputValue || state.attachments.length || state.pendingContextRefs?.some(ref => !ref.isSticky) || pills?.length) {
      showGlobalNotification('info', i18n.t('chatV2:queue.bubble.draftOccupied'));
      return;
    }
    recallToDraft(id);
  }, [store, recallToDraft]);

  const handleSteer = useCallback(async (id: string) => {
    const currentSessionId = store.getState().sessionId;
    const currentExternalThread = selectActiveExternalThreadForSession(
      useAgentMeshStore.getState(),
      currentSessionId,
    );
    const queuedItem = store.getState().queuedMessages.find((q) => q.id === id);
    if (!queuedItem || queuedItem.status === 'steering') return;
    if (queuedItem.status === 'failed' && (!queuedItem.failedSteerThreadId ||
        queuedItem.failedSteerThreadId !== currentExternalThread?.threadId)) return;
    if (currentExternalThread) {
      if (queuedItem.attachments.length || queuedItem.contextRefs.length) {
        showGlobalNotification('info', i18n.t('chatV2:queue.bubble.textOnlySteer'));
        return;
      }
      // Reserve the item before invoking the bridge. A second click or an idle
      // transition during the await must not deliver the same message again.
      const setSteering = (error?: string) => {
        store.setState((state) => ({
          queuedMessages: state.queuedMessages.map((item) => item.id !== id ? item : {
            ...item,
            status: error === undefined ? 'steering' : 'failed',
            error,
            failedSteerThreadId: currentExternalThread.threadId,
          }),
        }));
      };
      setSteering();
      try {
        const ok = await steerTurn({
          threadId: currentExternalThread.threadId,
          chatSessionId: currentSessionId || currentExternalThread.chatSessionId,
          text: queuedItem.content,
          priority: 'correction',
        });
        if (ok === true) {
          removeQueued(id);
          if (store.getState().sessionStatus === 'idle') void maybeDequeue?.();
        } else {
          setSteering(i18n.t('chatV2:queue.error.guidanceNotSent'));
        }
      } catch (err) {
        setSteering(getErrorMessage(err) || i18n.t('chatV2:queue.error.guidanceNotSent'));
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
  }, [markSteered, promoteQueued, removeQueued, abortStream, store, maybeDequeue]);

  if (!queuedMessages.length && !unsentDrafts.length) return null;

  const failed = queuedMessages.find((q) => q.status === 'failed');

  return (
    <div className="chat-queued-messages mb-2 flex flex-col gap-1.5" data-testid="queued-message-stack">
      {queueDraftSaveFailed && (
        <p role="alert" className="text-xs text-danger">{i18n.t('chatV2:queue.bubble.saveFailed')}</p>
      )}
      {failed && (
        <QueueErrorBar
          failedItem={failed}
          onRetrySteer={failed.failedSteerThreadId && failed.failedSteerThreadId === activeExternalThread?.threadId
            ? () => void handleSteer(failed.id)
            : undefined}
          onRetry={() => {
            retryFailed(failed.id);
            if (store.getState().sessionStatus === 'idle') {
              void maybeDequeue?.();
            }
          }}
          onSkip={() => {
            removeQueued(failed.id);
            if (store.getState().sessionStatus === 'idle') {
              void maybeDequeue?.();
            }
          }}
          onClearAll={() => clearQueue()}
        />
      )}
      {[...queuedMessages, ...unsentDrafts].map((item) => (
        <QueuedMessageBubble
          key={item.id}
          item={item}
          allowSteer={effectiveAllowSteer && item.status === 'pending'}
          textOnly={Boolean(activeExternalThread && (item.attachments.length || item.contextRefs.length))}
          onClick={() => handleClick(item.id)}
          onSteer={() => void handleSteer(item.id)}
          onDelete={() => {
            removeQueued(item.id);
            if (item.status === 'failed' && store.getState().sessionStatus === 'idle') {
              void maybeDequeue?.();
            }
          }}
        />
      ))}
    </div>
  );
});

QueuedMessageStack.displayName = 'QueuedMessageStack';

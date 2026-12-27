import React, { useCallback } from 'react';
import i18n from 'i18next';
import { useTranslation } from 'react-i18next';
import { CircleNotch, Warning } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog, DsDialogBody, DsDialogHeader, DsDialogTitle } from '@/components/ui/DsDialog';
import { cn } from '@/lib/utils';
import { ThreadContentShell } from '../ui/ThreadContentShell';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { StoreApi } from 'zustand';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { recordComposerEdit } from '@/shared/chat/composerEdits';
import { getErrorMessage } from '@/utils/errorUtils';
import type { ChatStore } from '../../core/types/store';
import { globalSessionDraftLru } from './composerDraftAndPaste';
import { QueuedMessageBubble } from './QueuedMessageBubble';
import { QueueErrorBar } from './QueueErrorBar';
import type { QueuedMessage } from '../../core/types/queue';
import { steerTurn, useAgentMeshStore } from '@/features/agent-mesh';
import { selectComposerThread } from './resolveComposerRoute';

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
  // The only correction may be waiting for the bridge. Keep subsequent Tab
  // events in the focus trap even when every remaining row is disabled.
  (adjacent ?? composerFor(stack) ?? stack.closest<HTMLElement>('[role="dialog"][tabindex="-1"]'))?.focus();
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
  // Re-evaluate thread ownership on turn transitions, without subscribing to draft keystrokes.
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
      sessionStatus: s.sessionStatus,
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
    selectComposerThread(store, meshState),
  );
  const effectiveAllowSteer = allowSteer || Boolean(activeExternalThread);

  // Recalling a row can slide another row's Steer or Delete under the pointer.
  // Keep the second press from taking focus or activating the replacement.
  const press = React.useRef<{
    sessionId: string; x: number; y: number; time: number; recalled: boolean;
  } | null>(null);
  const guardRepeat = (event: React.MouseEvent) => {
    const last = press.current;
    if (event.detail > 0 && last?.recalled && last.sessionId === sessionId &&
        event.timeStamp - last.time < 275 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 16) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.type === 'click') {
      press.current = event.detail > 0
        ? { sessionId, x: event.clientX, y: event.clientY, time: event.timeStamp, recalled: false }
        : null;
    }
  };

  // Two actions can run before React has removed the old controls. A retry
  // replaces the item with a new reservation, even though the ID is the same.
  const isCurrent = useCallback((item: QueuedMessage) => {
    const state = store.getState();
    return (item.status === 'draft' ? state.unsentDrafts : state.queuedMessages)?.includes(item);
  }, [store]);

  const handleClick = useCallback((item: QueuedMessage) => {
    if (item.status === 'steering' || !isCurrent(item)) return;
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
    // Recall synchronously moves the item and its attachments into this draft.
    // A rejected or stale click must not invalidate a write or move focus.
    const draft = store.getState();
    if (isCurrent(item) || draft.sessionId !== state.sessionId ||
        draft.inputValue !== item.content || draft.attachments !== item.attachments) return;
    if (press.current) press.current.recalled = true;
    recordComposerEdit(state.sessionId);
    if (field) field.focus({ preventScroll: true });
    else focusAdjacent(stackRef.current, draft);
  }, [store, recallToDraft, isCurrent]);

  const handleSteer = useCallback(async (queuedItem: QueuedMessage) => {
    if (!isCurrent(queuedItem) || queuedItem.status === 'steering') return;
    const { id } = queuedItem;
    const currentSessionId = store.getState().sessionId;
    const currentExternalThread = selectComposerThread(store);
    // Never reinterpret a click rendered for another thread as a local abort
    // (or as permission to send the correction to a replacement thread).
    if (currentSessionId !== sessionId || currentExternalThread?.threadId !== activeExternalThread?.threadId ||
        currentExternalThread?.assistantMessageId !== activeExternalThread?.assistantMessageId) return;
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
  }, [sessionId, activeExternalThread?.threadId, activeExternalThread?.assistantMessageId, isCurrent, markSteered, promoteQueued, removeQueued, abortStream, store, maybeDequeue]);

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
    <div
      ref={stackRef}
      onMouseDownCapture={guardRepeat}
      onClickCapture={guardRepeat}
      className={cn(
        'chat-queued-messages mb-2 flex flex-col gap-1.5 @container/queue [--m-press-scale:1]',
        // Leave room for the filename and size before wrapping actions in narrow panes.
        '[&>[data-queue-id]]:justify-end [&>[data-queue-id]>button:first-of-type]:basis-52',
        '@max-md/queue:[&>[data-queue-id]:has(>button:nth-of-type(3))>button:first-of-type]:basis-full',
      )}
      data-testid="queued-message-stack"
    >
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

function queueNotice(state: ChatStore) {
  const failure = state.queuedMessages?.find(item => item.status === 'failed');
  if (failure) return failure.failedSteerThreadId ? 'guidance' : 'failed';
  if (state.queueDraftSaveFailed) return 'unsaved';
  if (state.queuedMessages?.some(item => item.status === 'steering')) return 'steering';
  return null;
}

function useQueueFocus(
  store: StoreApi<ChatStore>,
  collapsed: boolean,
  open: boolean,
  itemCount: number,
) {
  const slot = React.useRef<HTMLDivElement>(null);
  const trigger = React.useRef<HTMLButtonElement | null>(null);
  const focused = React.useRef<typeof store | null>(null);
  const openDialog = React.useRef<typeof store | null>(null);
  const bindTrigger = useCallback((button: HTMLButtonElement | null) => {
    trigger.current = button;
    // The floating action row can remount a focused disclosure.
    if (button && focused.current === store && button.ownerDocument.activeElement === button.ownerDocument.body) {
      button.focus({ preventScroll: true });
    }
  }, [store]);
  const focusEvents = {
    onFocus: () => { focused.current = store; },
    onBlur: (event: React.FocusEvent<HTMLElement>) => {
      // CSS can hide the inline stack before ResizeObserver runs.
      const node = event.currentTarget;
      if (event.relatedTarget || node === trigger.current || (!node.inert && node.clientHeight > 0)) {
        focused.current = null;
      }
    },
  };

  React.useEffect(() => {
    const dock = slot.current;
    const closing = openDialog.current === store && !open;
    openDialog.current = open ? store : null;
    if (focused.current !== store) focused.current = null;
    if (open || (!closing && !focused.current)) return;
    // DsDialog already handles a surviving opener. Only recover lost focus
    // after a resize or removal, never over a control in another pane.
    if (!dock || dock.ownerDocument.activeElement !== dock.ownerDocument.body) return;
    focused.current = null;
    const next = collapsed
      ? trigger.current
      : dock.querySelector<HTMLButtonElement>('[data-queue-id] button:not(:disabled)');
    (next ?? composerFor(dock))?.focus({ preventScroll: true });
  }, [collapsed, itemCount, open, store]);

  return { slot, bindTrigger, focusEvents };
}

// Keep the measured inline slot and the short-screen disclosure in sync.
// They occupy different positions in the composer and share one queue.
export function useComposerQueue({ store, allowSteer, isCompactingContext }: Props & { isCompactingContext: boolean }) {
  const { t } = useTranslation(['chatV2', 'common']);
  const itemCount = useStore(store, s => (s.queuedMessages?.length ?? 0) + (s.unsentDrafts?.length ?? 0));
  const [collapsedFor, setCollapsedFor] = React.useState<typeof store | null>(null);
  const [dialogOwner, setDialogOwner] = React.useState<typeof store | null>(null);
  const collapsed = collapsedFor === store && itemCount > 0;
  const open = collapsed && dialogOwner === store;
  const { slot, bindTrigger, focusEvents } = useQueueFocus(store, collapsed, open, itemCount);

  React.useLayoutEffect(() => {
    const dock = slot.current;
    if (!dock) return;
    if (!open) setDialogOwner(null);
    // Keep the inline stack inert while a resized dialog is still open.
    const measure = () => {
      const hidden = open || (itemCount > 0 && dock.clientHeight < (dock.querySelector('button')?.offsetHeight || 1));
      dock.inert = hidden;
      setCollapsedFor(hidden ? store : null);
    };
    measure();
    if (!itemCount || open || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [itemCount, open, slot, store]);

  const title = t('chatV2:queue.viewPending', { count: itemCount });
  const stack = <QueuedMessageStack store={store} allowSteer={allowSteer} />;
  const compacting = isCompactingContext ? t('chatV2:inputBar.plusMenu.compactingContext') : '';
  const notice = useStore(store, state => collapsed && !open ? queueNotice(state) : null);
  const failed = notice === 'guidance' || notice === 'failed';
  const failureLabel = failed ? t('common:status.failed') : '';
  let progress = compacting;
  if (notice === 'guidance') progress = `${failureLabel} · ${t('chatV2:queue.error.guidanceNotSent')}`;
  else if (notice === 'failed') progress = failureLabel;
  else if (notice === 'unsaved') progress = t('chatV2:queue.bubble.saveFailed');
  else if (notice === 'steering') progress = t('chatV2:queue.bubble.steering');
  const label = progress && !open ? `${title} · ${progress}` : title;

  const queue = (
    <>
      <div ref={slot} {...focusEvents} className={cn('chat-queue-slot w-full px-4 md:px-8', collapsed && 'invisible')}>
        <ThreadContentShell>
          {stack}
          {compacting && (
            <div
              role="status"
              aria-live="polite"
              className="flex min-w-0 items-center gap-2 py-2 text-xs text-muted-foreground"
              data-testid="context-compaction-progress"
            >
              <CircleNotch className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span className="min-w-0 break-words">{compacting}</span>
            </div>
          )}
        </ThreadContentShell>
      </div>
      {open && (
        <DsDialog open onOpenChange={() => setDialogOwner(null)} aria-label={title}>
          <DsDialogHeader><DsDialogTitle>{title}</DsDialogTitle></DsDialogHeader>
          <DsDialogBody>{stack}</DsDialogBody>
        </DsDialog>
      )}
    </>
  );

  const collapsedQueueControl = collapsed && (
    <>
      <DsButton
        variant="ghost" size="sm" aria-haspopup="dialog" data-testid="open-message-queue"
        aria-expanded={open}
        aria-label={label}
        className="min-w-0 max-w-full !px-1 !text-xs [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
        ref={bindTrigger}
        {...focusEvents}
        onClick={() => setDialogOwner(store)}
      >
        {failed || notice === 'unsaved' ? (
          <Warning size={16} weight="fill" className="shrink-0 text-danger" aria-hidden="true" />
        ) : progress && !open ? (
          <CircleNotch size={16} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : null}
        <span className="truncate">{title}</span>
        {failed && <span className="shrink-0 text-danger">{failureLabel}</span>}
      </DsButton>
      <span className="sr-only" role="status" aria-atomic="true">
        {!open && progress ? label : ''}
      </span>
    </>
  );
  return { queue, collapsedQueueControl };
}

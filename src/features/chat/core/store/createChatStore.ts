/**
 * Chat V2 - Store 工厂函数（SSOT 单一数据源）
 *
 * 每个会话创建一个独立 ChatStore 实例，具体领域逻辑按 `slices/` 组合装配。
 */

import { createStore, type StoreApi } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { ChatStore } from '../types';
import { createGuards } from './guards';
import { autoSave } from '../middleware/autoSave';
import { resetTransientRuntimes } from './transientRuntimeRegistry';
import {
  createInitialState,
  type ChatStoreState,
  type SetState,
} from './types';
import { createSkillActions } from './skillActions';
import { createMessageActions } from './messageActions';
import { createBlockActions } from './blockActions';
import { createSessionActions } from './sessionActions';
import { createRestoreActions } from './restoreActions';
import { createVariantStoreActions } from './variantStoreActions';
import { createQueueActions } from './queueActions';
import { readUnsentDrafts, saveUnsentDrafts } from './queueDraftStorage';
import { readBlockingInteraction } from '../types/queue';
import { createContextRefSlice } from './slices/contextRefSlice';
import { createStreamSlice } from './slices/streamSlice';

export {
  IS_VITEST,
  OPERATION_LOCK_TIMEOUT_MS,
  createBlockInternal,
  generateId,
  showOperationLockNotification,
} from './slices/storeHelpers';

export function createChatStore(
  sessionId: string,
  isAttachmentSourceShared?: (sourceId: string) => boolean,
): StoreApi<ChatStore> {
  const store = createStore<ChatStore>()(
    subscribeWithSelector((set, get) => {
      const getState = () => get() as ChatStoreState & ChatStore;

      const scheduleAutoSaveIfReady = () => {
        try {
          const state = getState();
          if (state.sessionId) {
            autoSave.scheduleAutoSave(state as ChatStore);
          }
        } catch {
          // Ignore before sessionId hydration
        }
      };

      const guards = createGuards(getState);
      const contextActions = createContextRefSlice(
        set as Parameters<typeof createContextRefSlice>[0],
        getState,
        scheduleAutoSaveIfReady,
      );
      const skillActions = createSkillActions(
        set as Parameters<typeof createSkillActions>[0],
        getState,
      );
      const queueActions = createQueueActions(
        set as Parameters<typeof createQueueActions>[0],
        getState,
      );
      const messageActions = createMessageActions(set as SetState, getState);

      return {
        ...createInitialState(sessionId),
        unsentDrafts: readUnsentDrafts(sessionId),
        ...guards,
        ...contextActions,
        ...skillActions,
        ...messageActions,
        ...createBlockActions(set as SetState, getState),
        ...createStreamSlice(set as SetState, getState),
        ...createSessionActions(set as SetState, getState, scheduleAutoSaveIfReady, isAttachmentSourceShared),
        ...createRestoreActions(set as SetState, getState),
        ...queueActions,

        disposeRuntimeTimers: () => {
          queueActions.cancelDequeueBreather();
          messageActions.cancelLockWatchdog();
          resetTransientRuntimes(getState().setPendingApproval);
        },

        getMessage: (messageId: string) => {
          return getState().messageMap.get(messageId);
        },

        getMessageBlocks: (messageId: string) => {
          const state = getState();
          const message = state.messageMap.get(messageId);
          if (!message) return [];
          return message.blockIds
            .map((id) => state.blocks.get(id))
            .filter((b): b is NonNullable<typeof b> => b !== undefined);
        },

        getOrderedMessages: () => {
          const state = getState();
          return state.messageOrder
            .map((id) => state.messageMap.get(id))
            .filter((m): m is NonNullable<typeof m> => m !== undefined);
        },

        ...createVariantStoreActions(set as SetState, getState),
      };
    }),
  );

  store.subscribe((state, previous) => {
    if (state.queuedMessages === previous.queuedMessages && state.unsentDrafts === previous.unsentDrafts
        && state.preparingQueuedMessage === previous.preparingQueuedMessage) return;
    const pending = state.preparingQueuedMessage
      ? [state.preparingQueuedMessage, ...state.queuedMessages]
      : state.queuedMessages;
    const failed = !saveUnsentDrafts(sessionId, state.unsentDrafts, pending);
    if (state.queueDraftSaveFailed !== failed) store.setState({ queueDraftSaveFailed: failed });
  });

  store.subscribe(
    (state) => state.sessionStatus,
    (status, prevStatus) => {
      if (prevStatus !== 'idle' && status === 'idle') {
        // A full reload can replace the stream without a terminal event.
        // Drop its routing state before the queue starts another message.
        if (store.getState().continuation) store.setState({ continuation: undefined });
        void store.getState().maybeDequeue();
      }
    },
  );
  store.subscribe(
    (state) => readBlockingInteraction(state),
    (blocking, prevBlocking) => {
      if (prevBlocking !== null && blocking === null) {
        void store.getState().maybeDequeue();
      }
    },
  );

  return store;
}

export const createStore_ = createChatStore;

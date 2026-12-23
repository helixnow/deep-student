import i18n from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { BlockStatus, BlockType } from '../../types/block';
import { blockStartSequences } from '../../middleware/eventBridge';
import type { ChatStoreState, GetState, SetState } from '../types';
import {
  addToSet,
  updateMultipleBlocks,
  updateSingleMessage,
} from '../immerHelpers';

export const IS_VITEST = typeof process !== 'undefined' && Boolean(process.env?.VITEST);
const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

export const OPERATION_LOCK_TIMEOUT_MS = 30_000;

let idCounter = 0;
const ID_COUNTER_RESET_THRESHOLD = 1_000_000;

export function generateId(prefix: string): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  const counter = (idCounter++).toString(36);
  if (idCounter >= ID_COUNTER_RESET_THRESHOLD) {
    idCounter = 0;
  }
  return `${prefix}_${timestamp}_${random}_${counter}`;
}

const lastOperationLockNotificationTimes = new Map<string, number>();
const OPERATION_LOCK_NOTIFICATION_THROTTLE_MS = 3000;

export function showOperationLockNotification(sessionId = ''): void {
  const now = Date.now();
  const last = lastOperationLockNotificationTimes.get(sessionId) ?? 0;
  if (now - last >= OPERATION_LOCK_NOTIFICATION_THROTTLE_MS) {
    lastOperationLockNotificationTimes.set(sessionId, now);
    showGlobalNotification('info', i18n.t('chatV2:chat.operation_in_progress'));
  }
}

export function deepCloneForSnapshot<T>(value: T): T {
  if (value === null || value === undefined) return value;
  try {
    if (typeof structuredClone === 'function') {
      return structuredClone(value);
    }
  } catch {
    // Fallback to JSON roundtrip below
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

/** Keep history and other variants in place when a sibling start arrived first. */
export function insertBlockOrdered(
  state: ChatStoreState, messageId: string, ids: string[], id: string, startedAt: number,
): void {
  if (ids.includes(id)) return;
  const starts = blockStartSequences(state.sessionId, messageId);
  const sequence = starts?.get(id);
  if (starts && sequence !== undefined) {
    const at = ids.findIndex(other => (starts.get(other) ?? -1) > sequence);
    if (at < 0) ids.push(id);
    else ids.splice(at, 0, id);
    return;
  }
  const last = ids.at(-1);
  if (!last || (state.blocks.get(last)?.startedAt ?? 0) <= startedAt) {
    ids.push(id);
    return;
  }
  const at = ids.findIndex(other => (state.blocks.get(other)?.startedAt ?? 0) > startedAt);
  ids.splice(at, 0, id);
}

export function createBlockInternal(
  messageId: string,
  type: BlockType,
  blockId: string,
  set: SetState,
  _getState: GetState,
): string {
  const block = {
    id: blockId,
    type,
    status: 'pending' as BlockStatus,
    messageId,
    startedAt: Date.now(),
  };

  set((s) => {
    const message = s.messageMap.get(messageId);
    // Keep receiving the tail, but Stop owns the activity indicators until
    // its callback settles. A refusal restores unfinished blocks.
    const activeBlockIds = s.sessionStatus === 'aborting' ? s.activeBlockIds : addToSet(s.activeBlockIds, blockId);
    const blocksUpdate = updateMultipleBlocks((draft) => {
      draft.set(blockId, block);
    })(s);

    if (!message) {
      console.warn(
        '[ChatStore] createBlockInternal: Message not found, creating placeholder:',
        messageId,
        'for block:',
        blockId,
        'type:',
        type,
      );
      const placeholderMessage = {
        id: messageId,
        role: 'assistant' as const,
        blockIds: [blockId],
        timestamp: Date.now(),
      };
      const newMessageMap = new Map(s.messageMap);
      newMessageMap.set(messageId, placeholderMessage);
      const newMessageOrder = s.messageOrder.includes(messageId)
        ? s.messageOrder
        : [...s.messageOrder, messageId];

      return {
        blocks: blocksUpdate.blocks,
        messageMap: newMessageMap,
        messageOrder: newMessageOrder,
        activeBlockIds,
        sessionStatus: s.sessionStatus === 'aborting' ? 'aborting' as const : 'streaming' as const,
        currentStreamingMessageId: messageId,
      };
    }

    const insert = (ids: string[]) => insertBlockOrdered(s, messageId, ids, blockId, block.startedAt);

    const messageUpdate = updateSingleMessage(messageId, (draft) => {
      insert(draft.blockIds);
      const attempt = s.continuation;
      if (attempt?.messageId === messageId && attempt.variantId) {
        const target = draft.variants?.find(v => v.id === attempt.variantId);
        if (target) insert(target.blockIds);
      } else if (draft.variants) {
        const activeVariant = draft.activeVariantId
          ? draft.variants.find((v) => v.id === draft.activeVariantId)
          : undefined;
        const targetVersionedVariant =
          activeVariant
          && activeVariant.meta?.versioned === true
          && (activeVariant.status === 'streaming' || activeVariant.status === 'pending')
            ? activeVariant
            : draft.variants.find(
                (v) => v.meta?.versioned === true && (v.status === 'streaming' || v.status === 'pending'),
              );
        if (targetVersionedVariant) {
          insert(targetVersionedVariant.blockIds);
        }
      }
    })(s);

    return {
      blocks: blocksUpdate.blocks,
      messageMap: messageUpdate.messageMap,
      activeBlockIds,
    };
  });

  return blockId;
}

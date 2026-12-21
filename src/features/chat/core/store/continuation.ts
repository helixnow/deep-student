import i18n from 'i18next';
import type { Block, BlockingInteraction, ChatStore, Message, Variant } from '../types';
import { sharedBlockIds } from './sharedContext';
import { resolveDisplayVariant } from './variantActions';

/** The continue command uses the single-stream protocol, even for a parallel answer.
 * Keep the choice and the optimistic edits local to this store until its terminal event. */
export interface Continuation {
  messageId: string;
  variantId?: string;
  streamRequestId?: string;
  streamGeneration?: number;
  acknowledged?: boolean;
  phase: 'requested' | 'preparing' | 'sent' | 'started';
  original: {
    message?: Message;
    blockIds: Set<string>;
    optimisticVariant?: Variant;
    handbackBlockId?: string;
    blocks: Map<string, { before: Block; after: Block }>;
    approval?: Extract<BlockingInteraction, { kind: 'tool_approval' }>;
    limit?: Extract<BlockingInteraction, { kind: 'tool_limit' }>;
  };
}

type State = Pick<ChatStore, 'sessionStatus' | 'currentStreamingMessageId' | 'messageMap' | 'blocks'
  | 'messageOperationLock' | 'pendingBlockingInteraction' | 'continuation'>;

export function displaysContinuation(message: Message, variantId?: string): boolean {
  return !variantId || resolveDisplayVariant(message.variants ?? [], message.activeVariantId)?.id === variantId;
}

export function continuationBlockIds(message: Message, target?: Variant) {
  // Old records can have just one version with only a message-level list.
  const ids = new Set(target?.blockIds ?? ((message.variants?.length ?? 0) <= 1 ? message.blockIds : []));
  for (const id of sharedBlockIds(message.sharedContext)) ids.delete(id);
  for (const sibling of message.variants ?? []) {
    if (sibling !== target) for (const id of sibling.blockIds ?? []) ids.delete(id);
  }
  return ids;
}

export function beginContinuation(
  state: State, messageId: string, requestedId?: string,
  handback?: { blockId: string | null; handoffId: string | null },
) {
  if ((state.sessionStatus && state.sessionStatus !== 'idle') || state.messageOperationLock) {
    throw new Error(i18n.t('chatV2:chat.operation_in_progress'));
  }
  const message = state.messageMap.get(messageId);
  const variants = message?.variants ?? [];
  const target = requestedId === undefined
    ? resolveDisplayVariant(variants, message?.activeVariantId)
    : variants.find(v => v.id === requestedId);
  if ((message?.role && message.role !== 'assistant') || (message && requestedId !== undefined && !target)) {
    throw new Error(i18n.t('chatV2:store.messageNotFound'));
  }
  const variantId = target?.id ?? requestedId;
  const blockIds = new Set(message?.blockIds);
  for (const v of variants) for (const id of v.blockIds ?? []) blockIds.add(id);
  for (const id of sharedBlockIds(message?.sharedContext)) blockIds.add(id);
  const original: Continuation['original'] = { message, blockIds, blocks: new Map() };
  const continuation: Continuation = { messageId, variantId, phase: 'requested', original };
  const ids = message ? continuationBlockIds(message, target) : new Set<string>();
  const pending = state.pendingBlockingInteraction;
  if (pending?.kind === 'tool_approval') original.approval = pending;
  if (pending?.kind === 'tool_limit') {
    const owner = state.blocks.get(pending.blockId)?.messageId;
    if ((!message || ids.has(pending.blockId)) && (!owner || owner === messageId)) original.limit = pending;
  }

  let messageMap = state.messageMap;
  if (message) {
    const selected = displaysContinuation(message, variantId);
    let next = message;
    if (selected && message._meta && ('stoppedByUser' in message._meta || 'terminalError' in message._meta)) {
      const meta = { ...message._meta };
      delete meta.stoppedByUser;
      delete meta.terminalError;
      next = { ...next, _meta: meta };
    }
    if (target && ['error', 'interrupted', 'cancelled'].includes(target.status)) {
      const optimistic: Variant = { ...target, status: 'success' };
      delete optimistic.error;
      original.optimisticVariant = optimistic;
      next = { ...next, variants: variants.map(v => v === target ? optimistic : v) };
    }
    if (next !== message) messageMap = new Map(messageMap).set(messageId, next);
  }

  let blocks = state.blocks;
  for (const id of ids) {
    const before = state.blocks.get(id);
    if (!before || (before.messageId && before.messageId !== messageId)) continue;
    const output = before.toolOutput as Record<string, unknown> | undefined;
    const resumeTool = handback && output && typeof output === 'object' && !Array.isArray(output)
      && (handback.blockId ? handback.blockId === id : handback.handoffId && handback.handoffId === output.handoff_id);
    if (before.type !== 'content' && before.type !== 'thinking' && !resumeTool) continue;
    const clearError = before.status === 'error';
    if (!before.aborted && !clearError && !resumeTool) continue;
    const after = { ...before };
    if (before.aborted) after.aborted = false;
    if (clearError || resumeTool) {
      after.status = 'success';
      delete after.error;
    }
    if (resumeTool) {
      original.handbackBlockId = id;
      after.toolOutput = { ...output, waiting_user: false, handback_resumed: true };
    }
    original.blocks.set(id, { before, after });
    if (blocks === state.blocks) blocks = new Map(blocks);
    blocks.set(id, after);
  }
  return {
    continuation, messageMap, blocks, sessionStatus: 'streaming' as const, currentStreamingMessageId: messageId,
    ...(original.limit ? { pendingBlockingInteraction: null } : {}),
  };
}

/** Do not reinsert a deleted message, restore a stale selection, or overwrite
 * blocks another action has replaced while the IPC was outstanding. */
export function restorePrefix(state: State, attempt: Continuation, rejected: boolean): Partial<State> {
  const { messageId, variantId, original } = attempt;
  const message = state.messageMap.get(messageId);
  const target = message?.variants?.find(v => v.id === variantId);
  if (!message || (variantId && !target)) return {};
  const ids = continuationBlockIds(message, target);
  let blocks = state.blocks;
  for (const [id, { before, after }] of original.blocks) {
    // The host persists a browser handback before it starts the model.
    // A later provider error cannot make that handoff available a second time.
    if (!rejected && id === original.handbackBlockId) continue;
    if (!ids.has(id) || state.blocks.get(id) !== after) continue;
    if (blocks === state.blocks) blocks = new Map(blocks);
    blocks.set(id, before);
  }
  let next = message;
  const previous = original.message;
  if (rejected && previous) {
    if (target && target === original.optimisticVariant) {
      const prior = previous.variants?.find(v => v.id === variantId);
      if (prior) next = { ...next, variants: message.variants?.map(v => v === target ? prior : v) };
    }
    if (previous._meta && displaysContinuation(previous, variantId)) {
      const meta = { ...message._meta };
      if (!('stoppedByUser' in meta) && 'stoppedByUser' in previous._meta) meta.stoppedByUser = previous._meta.stoppedByUser;
      if (!('terminalError' in meta) && 'terminalError' in previous._meta) meta.terminalError = previous._meta.terminalError;
      next = { ...next, _meta: meta };
    }
  }
  return {
    blocks,
    ...(next !== message ? { messageMap: new Map(state.messageMap).set(messageId, next) } : {}),
    ...(rejected && original.limit && !state.pendingBlockingInteraction && ids.has(original.limit.blockId)
      ? { pendingBlockingInteraction: original.limit } : {}),
  };
}

export function rejectContinuation(state: State, attempt: Continuation, reason: 'error' | 'cancelled') {
  return {
    ...restorePrefix(state, attempt, true),
    continuation: undefined, currentStreamingMessageId: null, sessionStatus: 'idle' as const, lastStreamOutcome: reason,
  };
}

export function acceptContinuation(state: ChatStore, attempt: Continuation) {
  const { messageId, variantId } = attempt;
  const message = state.messageMap.get(messageId);
  const continuation: Continuation = { ...attempt, phase: 'started' };
  if (!message || !variantId) return { continuation };
  const variants = message.variants?.map(v => v.id === variantId ? { ...v, status: 'streaming' as const } : v);
  return {
    continuation,
    messageMap: new Map(state.messageMap).set(messageId, { ...message, variants }),
    streamingVariantIds: new Set(state.streamingVariantIds).add(variantId),
  };
}

import type { Block, BlockType, ChatStore } from '../../core/types';

interface ToolBlockStart {
  type: BlockType;
  backendBlockId?: string;
  variantId?: string;
  toolCallId?: unknown;
  preparing?: boolean;
  fields?: Pick<Block, 'toolName' | 'toolInput' | 'toolOutput' | 'toolCallId'>;
}

// Providers may reuse call ids across messages, variants and continuations.
// Only this answer's ordered block list can supply a placeholder to promote.
function preparingIds(store: ChatStore, messageId: string, callId: string, variantId?: string): string[] {
  const attempt = store.continuation;
  if (attempt && attempt.messageId !== messageId) return [];
  const message = store.messageMap?.get(messageId);
  const owner = variantId ?? attempt?.variantId;
  const ids = owner ? message?.variants?.find(v => v.id === owner)?.blockIds : message?.blockIds;
  return (ids ?? []).filter(id => {
    const block = store.blocks.get(id);
    return block?.isPreparing && block.messageId === messageId && block.toolCallId === callId
      && !attempt?.original.blockIds.has(id);
  });
}

/** Keep the timeline slot on promotion. Duplicate preparations retain their argument preview. */
export function startToolBlock(store: ChatStore, messageId: string, start: ToolBlockStart): string {
  const { type, backendBlockId, variantId, preparing, fields } = start;
  const callId = typeof start.toolCallId === 'string' && start.toolCallId ? start.toolCallId : undefined;
  const [first, ...duplicates] = callId ? preparingIds(store, messageId, callId, variantId) : [];
  for (const id of duplicates) {
    if (id !== backendBlockId) store.deleteBlock?.(id);
  }

  let id = first;
  if (backendBlockId && backendBlockId !== first) {
    if (store.blocks?.has(backendBlockId)) {
      if (first) store.deleteBlock?.(first);
      id = backendBlockId;
    } else if (first && store.replaceBlockId) {
      store.replaceBlockId(first, backendBlockId);
      id = backendBlockId;
    } else {
      if (first) store.deleteBlock?.(first);
      id = store.createBlockWithId(messageId, type, backendBlockId);
    }
  }
  id ??= store.createBlock(messageId, type);

  if (preparing) {
    if (!first) store.updateBlock(id, { toolCallId: callId, isPreparing: true, ...fields });
    return id;
  }
  store.updateBlock(id, {
    type, isPreparing: false, content: '', error: undefined, endedAt: undefined,
    ...(callId ? { toolCallId: callId } : {}),
    ...fields,
  });
  return id;
}

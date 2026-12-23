/**
 * 停止生成后按存档对齐消息内容。
 *
 * 用户点停止后，前端先把会话置为 aborting/idle，此后到达的块事件不再进入 store；
 * 而 Host 在真正处理取消之前仍可能落盘一个片段（取消本身在 Host 侧是同步的，
 * stream_cancelled 发出时存档已是终态）。因此收到 stream_cancelled 后读回该消息的存档，
 * 补上界面缺失的块、补全被截断的块内容。只增不删：存档没有而界面有的内容保持原样。
 */
import { invoke } from '@tauri-apps/api/core';
import { mergeExistingMessageReferences, restoreArchivedReply } from '../../core/store/restoreActions';
import { reportAdapterError } from '../errors/adapterErrorChannel';
import type { LoadSessionResponseType } from '../../core/types';
import type { LoadMessagesPageResponseType, TauriAdapterHost } from './adapterHost';

export type CancelAlignmentHost = Pick<
  TauriAdapterHost,
  'sessionId' | 'store' | 'storeApi' | 'getCurrentState' | 'setupGeneration' | 'historyWindowStartOffset' | 'isSessionRuntimeOwner'
>;

/** 目标消息前后各留一条余量，避免窗口起点与 store 顺序有细微偏差时漏取。 */
const PAGE_MARGIN = 1;

async function loadArchivedMessage(host: CancelAlignmentHost, messageId: string) {
  const index = host.store.getOrderedMessages().findIndex((m) => m.id === messageId);
  if (index >= 0) {
    const offset = Math.max(0, host.historyWindowStartOffset + index - PAGE_MARGIN);
    const page = await invoke<LoadMessagesPageResponseType>('chat_v2_load_messages_page', {
      sessionId: host.sessionId,
      offset,
      limit: PAGE_MARGIN * 2 + 1,
    });
    const message = page?.messages?.find((m) => m.id === messageId);
    if (message) return { message, blocks: page.blocks ?? [] };
  }
  const full = await invoke<LoadSessionResponseType>('chat_v2_load_session', { sessionId: host.sessionId });
  const message = full?.messages?.find((m) => m.id === messageId);
  return message ? { message, blocks: full?.blocks ?? [] } : null;
}

/** The listener was absent for part or all of this turn. Re-read just that
 * reply and settle it before the idle subscription can dequeue another turn. */
export async function recoverDetachedStream(
  host: TauriAdapterHost,
  messageId: string,
  outcome?: 'success' | 'cancelled' | 'error',
): Promise<void> {
  const { setupGeneration, streamTerminalRevision, streamExpectation, storeApi } = host;
  const before = host.getCurrentState();
  const settled = before.sessionStatus === 'idle';
  const original = before.messageMap.get(messageId);
  const targetId = before.continuation?.variantId
    ?? (typeof host.awaitingDetachedTerminal === 'object' ? host.awaitingDetachedTerminal.variantId : undefined);
  const ownsTurn = () => {
    const current = host.getCurrentState();
    return setupGeneration === host.setupGeneration && host.isSessionRuntimeOwner()
      && streamTerminalRevision === host.streamTerminalRevision
      && streamExpectation === host.streamExpectation
      && current.currentStreamingMessageId === before.currentStreamingMessageId
      && current.continuation?.original === before.continuation?.original
      && (current.sessionStatus === 'idle') === settled;
  };
  try {
    const archived = await loadArchivedMessage(host, messageId);
    if (!ownsTurn()) return;
    const state = host.getCurrentState();
    if (!archived || archived.message.role !== 'assistant' || archived.message.sessionId !== host.sessionId
      || state.messageMap.get(messageId) !== original || !storeApi) return;
    const { message, blocks: saved } = restoreArchivedReply(archived.message, archived.blocks);
    const target = message.variants?.find(v => v.id === (targetId ?? message.activeVariantId));
    if (targetId && !target) return;
    if (!outcome) {
      if (target) outcome = target.status === 'cancelled' ? 'cancelled' : target.status === 'success' ? 'success' : 'error';
      else if (message._meta?.stoppedByUser) outcome = 'cancelled';
      else if (message._meta?.terminalError || saved.get(message.blockIds.at(-1) ?? '')?.status === 'error') outcome = 'error';
      else outcome = 'success';
    }
    const blocks = new Map(state.blocks);
    for (const [id, block] of saved) {
      const live = blocks.get(id);
      if (live && (live.messageId !== messageId || live !== before.blocks.get(id))) return;
      if (live?.content && live.content.length > (block.content?.length ?? 0)) continue;
      blocks.set(id, block);
    }
    if (original?.activeVariantId && message.variants?.some(v => v.id === original.activeVariantId)) {
      message.activeVariantId = original.activeVariantId;
    }
    if (original?._meta) {
      const { stoppedByUser, terminalError, streamReconnect, preparingToolCall, ...rest } = original._meta;
      message._meta = { ...rest, ...message._meta };
    }
    storeApi.setState({
      blocks,
      messageMap: new Map(state.messageMap).set(messageId, message),
      // The saved reply is authoritative. A missed stream_start must not
      // cause completeStream to roll back an admitted error as a rejection.
      ...(state.continuation?.phase === 'sent' && state.continuation.acknowledged
        ? { continuation: { ...state.continuation, phase: 'started' as const } } : {}),
      ...(!original ? { messageOrder: [...state.messageOrder, messageId] } : {}),
    });
  } catch (error) {
    reportAdapterError({
      code: 'stream_cleanup_failed', level: 'dev', sessionId: host.sessionId,
      message: 'Failed to read a missed stream result', cause: error,
    });
  } finally {
    if (!settled && ownsTurn()) {
      host.awaitingDetachedTerminal = false;
      host.clearStreamExpectation(messageId);
      host.store.completeStream(outcome ?? 'error');
    }
  }
}

/** A skipped packet can leave disjoint visible spans. Require every visible
 * character in order, so filling holes never replaces or drops live text. */
function containsVisibleText(archived: string, visible: string): boolean {
  let next = 0;
  for (let i = 0; i < archived.length && next < visible.length; i++) {
    if (archived[i] === visible[next]) next++;
  }
  return next === visible.length;
}

/** @returns 新增或补全的块数 */
export async function alignCancelledMessageWithArchive(
  host: CancelAlignmentHost, messageId: string, options?: { skippedGap: boolean; missingVariantEnds?: ReadonlySet<string> },
): Promise<number> {
  const generation = host.setupGeneration;
  const original = host.getCurrentState().messageMap?.get(messageId);
  if (!original) return 0;
  const archived = await loadArchivedMessage(host, messageId);
  if (!archived || generation !== host.setupGeneration || !host.isSessionRuntimeOwner()) return 0;
  const { message } = archived;
  if (message.role !== 'assistant' || (message.sessionId && message.sessionId !== host.sessionId)) return 0;

  const state = host.getCurrentState();
  // A later continuation may already have finished by the time the page arrives.
  if (state.currentStreamingMessageId === messageId || state.messageMap?.get(messageId) !== original) return 0;

  const stopped = message._meta?.stoppedByUser === true;
  const cancelled = message.variants?.filter(v => v.status === 'cancelled') ?? [];
  const variantIds = new Set(message.variants?.flatMap(v => v.blockIds));
  // Parallel replies persist the union of all block IDs on the message. In
  // the live store only shared blocks belong there. Keep variant blocks local.
  const row = variantIds.size ? { ...message, blockIds: message.blockIds.filter(id => !variantIds.has(id)) } : message;
  const { blocks: saved, message: restored } = restoreArchivedReply(
    cancelled.length && !stopped ? { ...row, _meta: { ...row._meta, stoppedByUser: true } } : row,
    archived.blocks,
  );
  const ids = new Set([...row.blockIds, ...variantIds]);
  // A successful session may include failed or cancelled peers. The session
  // result only stood in for variants whose own end event never arrived.
  const terminals = new Map(restored.variants?.filter(v =>
    message.sessionId === host.sessionId && options?.missingVariantEnds?.has(v.id)
    && v.status !== 'pending' && v.status !== 'streaming',
  ).map(v => [v.id, v]));
  const terminalBlocks = new Set([...terminals.values()].flatMap(v => v.blockIds));
  let blocks = state.blocks;
  let changed = 0;
  for (const id of ids) {
    const blk = saved.get(id);
    if (!blk) continue;
    const live = blocks.get(id);
    if (live && (live.messageId !== messageId || live.type !== blk.type)) continue;
    if (live) {
      const visible = live.content ?? '';
      const recoverGap = options?.skippedGap && message.sessionId === host.sessionId
        && (stopped || variantIds.has(id))
        && (blk.type === 'content' || blk.type === 'thinking');
      const longer = blk.content && blk.content.length > visible.length
        && (blk.content.startsWith(visible) || (recoverGap && containsVisibleText(blk.content, visible)));
      const settle = terminalBlocks.has(id) && (blk.type === 'content' || blk.type === 'thinking')
        && (longer || blk.content === live.content)
        && (blk.status !== live.status || !!blk.aborted !== !!live.aborted || blk.error !== live.error);
      if (!longer && !settle) continue;
      const patch = {
        content: blk.content,
        ...(settle ? { status: blk.status, error: blk.error, aborted: blk.aborted } : blk.aborted ? { aborted: true } : {}),
      };
      if (blocks === state.blocks) blocks = new Map(state.blocks);
      blocks.set(id, { ...live, ...patch });
      if (!host.storeApi) host.store.updateBlock(id, patch);
    } else {
      // Adapters without a writable store cannot attach a missing variant.
      if (!host.storeApi) {
        if (variantIds.has(id)) continue;
        host.store.createBlockWithId(messageId, blk.type, id);
        host.store.updateBlockStatus?.(id, blk.status);
        host.store.updateBlock(id, blk);
      }
      if (blocks === state.blocks) blocks = new Map(state.blocks);
      blocks.set(id, blk);
    }
    changed++;
  }

  const markStopped = stopped && !original._meta?.stoppedByUser;
  if (host.storeApi && (changed || markStopped || terminals.size)) {
    // Publish the restored blocks and their anchored order together. Creating
    // live blocks here would re-add finished work to activeBlockIds.
    const next = mergeExistingMessageReferences(original, row, blocks);
    const aligned = {
      ...next,
      ...(markStopped ? { _meta: { ...next._meta, stoppedByUser: true } } : {}),
      ...(terminals.size ? { variants: next.variants?.map(v => {
        const end = terminals.get(v.id);
        return end ? { ...v, status: end.status, error: end.error, usage: end.usage ?? v.usage } : v;
      }) } : {}),
    };
    host.storeApi.setState({ blocks, messageMap: new Map(state.messageMap).set(messageId, aligned) });
  } else if (markStopped) {
    host.store.updateMessageMeta(messageId, { stoppedByUser: true });
  }
  return changed;
}

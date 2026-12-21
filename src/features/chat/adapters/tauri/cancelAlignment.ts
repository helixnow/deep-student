/**
 * 停止生成后按存档对齐消息内容。
 *
 * 用户点停止后，前端先把会话置为 aborting/idle，此后到达的块事件不再进入 store；
 * 而 Host 在真正处理取消之前仍可能落盘一个片段（取消本身在 Host 侧是同步的，
 * stream_cancelled 发出时存档已是终态）。因此收到 stream_cancelled 后读回该消息的存档，
 * 补上界面缺失的块、补全被截断的块内容。只增不删：存档没有而界面有的内容保持原样。
 */
import { invoke } from '@tauri-apps/api/core';
import { restoreArchivedReply } from '../../core/store/restoreActions';
import { reportAdapterError } from '../errors/adapterErrorChannel';
import type { BlockStatus, BlockType, LoadSessionResponseType } from '../../core/types';
import type { LoadMessagesPageResponseType, TauriAdapterHost } from './adapterHost';

export type CancelAlignmentHost = Pick<
  TauriAdapterHost,
  'sessionId' | 'store' | 'getCurrentState' | 'setupGeneration' | 'historyWindowStartOffset' | 'isSessionRuntimeOwner'
>;

type ArchivedBlock = LoadSessionResponseType['blocks'][number];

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

/** @returns 新增或补全的块数 */
export async function alignCancelledMessageWithArchive(host: CancelAlignmentHost, messageId: string): Promise<number> {
  const generation = host.setupGeneration;
  const original = host.getCurrentState().messageMap?.get(messageId);
  if (!original) return 0;
  const archived = await loadArchivedMessage(host, messageId);
  if (!archived || generation !== host.setupGeneration || !host.isSessionRuntimeOwner()) return 0;
  // 多变体消息的块挂在变体上，按消息追加会放错位置；交给下次加载会话恢复。
  if ((archived.message.variants?.length ?? 0) > 1) return 0;

  const state = host.getCurrentState();
  // A later continuation may already have finished by the time the page arrives.
  if (state.currentStreamingMessageId === messageId || state.messageMap?.get(messageId) !== original) return 0;

  const order = new Map(archived.message.blockIds.map((id, i) => [id, i]));
  const blocks = archived.blocks
    .filter((b) => b.messageId === messageId && order.has(b.id))
    .sort((a, b) => order.get(a.id)! - order.get(b.id)!);

  const stoppedByUser = (archived.message._meta as { stoppedByUser?: boolean } | undefined)?.stoppedByUser === true;
  if (stoppedByUser && !state.messageMap.get(messageId)?._meta?.stoppedByUser) {
    host.store.updateMessageMeta(messageId, { stoppedByUser: true });
  }
  const lastContentId = [...blocks].reverse().find((b) => b.type === 'content')?.id ?? null;

  let changed = 0;
  for (let i = 0; i < blocks.length; i++) {
    const blk = blocks[i]!;
    const hasSubsequentContent = blocks.slice(i + 1).some(
      (later) => later.type === 'content' && typeof later.content === 'string' && later.content.trim().length > 0,
    );
    const shouldMarkAborted =
      stoppedByUser
      && (
        (blk.type === 'content' && blk.id === lastContentId)
        || (blk.type === 'thinking' && (!hasSubsequentContent || !blk.endedAt || blk.status !== 'success'))
      );
    const live = state.blocks.get(blk.id);
    if (live && live.messageId !== messageId) continue;
    if (!live) {
      host.store.createBlockWithId(messageId, blk.type as BlockType, blk.id);
      host.store.updateBlock(blk.id, {
        ...archivedFields(blk),
        ...(shouldMarkAborted ? { aborted: true } : {}),
      });
      changed += 1;
      continue;
    }
    const visible = live.content ?? '';
    if (typeof blk.content === 'string' && blk.content.length > visible.length && blk.content.startsWith(visible)) {
      host.store.updateBlock(blk.id, {
        content: blk.content,
        ...(shouldMarkAborted ? { aborted: true } : {}),
      });
      changed += 1;
    }
  }
  return changed;
}

function archivedFields(blk: ArchivedBlock) {
  return {
    status: blk.status as BlockStatus,
    content: blk.content,
    toolName: blk.toolName,
    toolInput: blk.toolInput as Record<string, unknown> | undefined,
    toolOutput: blk.toolOutput,
    citations: blk.citations,
    error: blk.error,
    startedAt: blk.startedAt,
    endedAt: blk.endedAt,
    firstChunkAt: blk.firstChunkAt,
  };
}

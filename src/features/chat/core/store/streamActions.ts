import type { ChatStoreState, SetState, GetState } from './types';
import type { Block } from '../types/block';
import type { Message } from '../types/message';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { blockRegistry } from '../../registry';
import { chunkBuffer } from '../middleware/chunkBuffer';
import { blockStartSequences } from '../middleware/eventBridge';
import { displaysContinuation, continuationBlockIds, rejectContinuation, restorePrefix } from './continuation';
import { resetTransientRuntimes } from './transientRuntimeRegistry';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

function collectMessageAndVariantBlockIds(message: Message | null | undefined): string[] {
  if (!message) return [];
  const seen = new Set<string>(message.blockIds);
  if (message.variants) {
    for (const variant of message.variants) {
      for (const id of variant.blockIds) {
        seen.add(id);
      }
    }
  }
  return Array.from(seen);
}

function findLatestAssistantMessageId(state: ChatStoreState): string | null {
  const order = state.messageOrder;
  if (!order) return null;
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const msg = state.messageMap.get(id);
    if (msg?.role === 'assistant') return id;
  }
  return null;
}

function hasResidualLiveBlocks(
  blocks: Map<string, Block>,
  activeBlockIds: Set<string>,
  messageBlockIds: string[],
  message: Message | null | undefined,
): boolean {
  for (const id of activeBlockIds) {
    const b = blocks.get(id);
    if (b && (b.isPreparing || b.status === 'running' || b.status === 'pending')) {
      return true;
    }
  }
  for (const id of messageBlockIds) {
    const b = blocks.get(id);
    if (b && (b.isPreparing || b.status === 'running')) {
      return true;
    }
  }
  for (const b of blocks.values()) {
    if (b.isPreparing || b.status === 'running') {
      return true;
    }
  }
  return Boolean(message?._meta?.preparingToolCall);
}

function shouldKeepContentOnCancel(block: Block): boolean {
  const plugin = blockRegistry.get(block.type);
  const onAbort =
    plugin?.onAbort ??
    (block.type === 'thinking' || block.type === 'content' ? 'keep-content' : 'mark-error');
  return onAbort === 'keep-content';
}

export function createStreamActions(
  set: SetState,
  getState: GetState,
) {
  return {
        completeStream: (
          reason: 'success' | 'error' | 'cancelled' = 'success',
          terminalError?: string,
        ): void => {
          const state = getState();
          // Flush and discard any buffered token batches before transitioning
          // to idle. This covers terminal events that race with abort/error
          // state updates and prevents stale chunks leaking into the next run.
          if (state.sessionId) {
            chunkBuffer.flushAndCleanupSession(state.sessionId);
          }

          const targetMessageId =
            state.currentStreamingMessageId ??
            (state.sessionStatus === 'idle' ? findLatestAssistantMessageId(state) : null);
          const targetMessage = targetMessageId ? state.messageMap.get(targetMessageId) : null;
          const attempt = state.continuation?.messageId === targetMessageId ? state.continuation : undefined;
          if (attempt && attempt.phase !== 'started' && reason !== 'success') {
            set(rejectContinuation(getState(), attempt, reason));
            return;
          }
          const scope = attempt && targetMessage
            ? continuationBlockIds(targetMessage, targetMessage.variants?.find(v => v.id === attempt.variantId))
            : undefined;
          const allMessageBlockIds = scope
            ? [...scope].filter(id => state.blocks.get(id)?.messageId === targetMessageId)
            : collectMessageAndVariantBlockIds(targetMessage);

          // 🔧 P0修复：支持 streaming 和 aborting 状态
          // aborting 状态时，后端可能仍然发送 stream_complete/stream_error
          // 需要正确处理以重置状态
          if (state.sessionStatus !== 'streaming' && state.sessionStatus !== 'aborting') {
            // 🔧 Bug修复：即使状态已经是 idle，只要仍有活跃块、流式消息 ID、或残留的
            // isPreparing/running 块（含 variants 分支内），仍走收口清理而不是早退跳过。
            if (state.sessionStatus === 'idle') {
              const hasStaleState =
                state.activeBlockIds.size > 0 ||
                (state.streamingVariantIds?.size ?? 0) > 0 ||
                state.currentStreamingMessageId !== null ||
                hasResidualLiveBlocks(state.blocks, state.activeBlockIds, allMessageBlockIds, targetMessage);
              if (!hasStaleState) {
                return;
              }
              console.warn(
                '[ChatStore] completeStream: Found stale stream state while idle, cleaning up:',
                {
                  activeBlockIds: Array.from(state.activeBlockIds),
                  currentStreamingMessageId: state.currentStreamingMessageId,
                  targetMessageId,
                }
              );
            } else {
              console.warn(
                '[ChatStore] completeStream called but sessionStatus is unexpected:',
                state.sessionStatus
              );
              return;
            }
          }

          // 🔧 2026-01-11 修复：不仅更新 activeBlockIds 中的块，还要更新当前流式消息（含 variants）的所有 running/preparing 块
          // 解决 Gemini 思维链一直显示"思考中"或工具块停在"正在准备"的问题
          const currentMessageId = targetMessageId;
          const messageBlockIds = allMessageBlockIds;

          // 流终止（成功/错误/取消）时收掉未决审批栏：pipeline 等待审批期间不可能
          // 发出 stream_complete，pending 审批与流终止并存即意味着审批已随流死亡；
          // 其终止事件（无 messageId 的虚拟块）在流结束后会被事件桥静默丢弃，
          // 本地直接清理，避免审批栏永久占位。审批队列运行时一并重置。
          const hasPendingToolApproval = state.pendingBlockingInteraction?.kind === 'tool_approval'
            && state.pendingBlockingInteraction !== attempt?.original.approval;
          if (hasPendingToolApproval) {
            resetTransientRuntimes(state.setPendingApproval);
          }

          // 根据 reason 将所有活跃块标记为对应状态
          set((s) => {
            // A failed or stopped continuation keeps its interrupted prefix. The
            // host normalizes old content/thinking errors only on final success.
            const prefix = attempt && reason !== 'success' ? restorePrefix(s, attempt, false) : undefined;
            const newBlocks = new Map(prefix?.blocks ?? s.blocks);
            const inScope = (id: string) => !scope || (scope.has(id) && newBlocks.get(id)?.messageId === currentMessageId);
            const now = Date.now();
            let updatedCount = 0;

            // 1. 更新 activeBlockIds 中的块
            s.activeBlockIds.forEach((blockId) => {
              if (!inScope(blockId)) return;
              const block = newBlocks.get(blockId);
              // preparing 占位块也在 activeBlockIds 里（status=pending），交给下面第 3 步按
              // 「未执行」语义处理；在这里标 success 会留下 success+isPreparing 的矛盾块，
              // 子代理卡片据 isPreparing 永久显示“执行中”。
              if (block && block.isPreparing) return;
              if (block && block.status !== 'success' && block.status !== 'error') {
                if (reason === 'success') {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'success',
                    endedAt: now,
                  });
                } else if (reason === 'cancelled' && shouldKeepContentOnCancel(block)) {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'success',
                    error: undefined,
                    aborted: true,
                    endedAt: now,
                  });
                } else {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'error',
                    error: reason === 'error' ? 'Stream ended with error' : 'Stream cancelled',
                    ...(reason === 'cancelled' ? { aborted: true } : {}),
                    endedAt: now,
                  });
                }
                updatedCount++;
              }
            });

            // 2. 🔧 额外安全措施：遍历当前流式消息的所有块（含 variants 分支），以及剩余残留的 running 块
            const settledIds = new Set<string>(messageBlockIds);
            if (!scope) {
              newBlocks.forEach((b, id) => {
                if (!b.isPreparing && b.status === 'running') settledIds.add(id);
              });
            }
            for (const blockId of settledIds) {
              const block = newBlocks.get(blockId);
              if (block && !block.isPreparing && block.status === 'running') {
                console.warn(
                  '[ChatStore] completeStream: Found running block not in activeBlockIds, fixing:',
                  blockId,
                  'type=', block.type
                );
                if (reason === 'success') {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'success',
                    endedAt: now,
                  });
                } else if (reason === 'cancelled' && shouldKeepContentOnCancel(block)) {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'success',
                    error: undefined,
                    aborted: true,
                    endedAt: now,
                  });
                } else {
                  newBlocks.set(blockId, {
                    ...block,
                    status: 'error',
                    error: reason === 'error' ? 'Stream ended with error' : 'Stream cancelled',
                    ...(reason === 'cancelled' ? { aborted: true } : {}),
                    endedAt: now,
                  });
                }
                updatedCount++;
              }
            }

            // 3. 清理仍停留在 preparing 的孤儿块（pending，不会被上面的 running 检查捕获）。
            // 文案必须跟 reason 一致：success 路径绝不能写 "cancelled"，否则会出现
            // 「加载技能组执行失败 / Stream cancelled…」闪红后再成功的误报。
            // error 路径优先展示调用方传入的归一化终态错误，通用兜底文案会掩盖后端真实原因。
            const normalizedTerminalError = terminalError?.trim();
            const preparingErrorText =
              reason === 'error'
                ? normalizedTerminalError || 'Stream ended with error before tool execution'
                : 'Stream cancelled before tool execution';
            const removedPreparingIds: string[] = [];
            // 候选：当前消息及 variants 的 blockIds ∪ 活跃集合中属于当前消息的块（占位块可能尚未登记进
            // message.blockIds，例如后端换了 block_id），避免漏网的 preparing 块残留。
            const preparingCandidates = new Set<string>(messageBlockIds);
            s.activeBlockIds.forEach((blockId) => {
              if (!inScope(blockId)) return;
              const block = newBlocks.get(blockId);
              if (block?.isPreparing && (!currentMessageId || block.messageId === currentMessageId || s.activeBlockIds.has(blockId))) {
                preparingCandidates.add(blockId);
              }
            });
            for (const blockId of preparingCandidates) {
              const block = newBlocks.get(blockId);
              if (block && block.isPreparing) {
                console.warn(
                  '[ChatStore] completeStream: Found orphan preparing block, cleaning:',
                  blockId,
                  'toolName=', block.toolName,
                  'reason=', reason,
                );
                if (reason === 'success') {
                  // 成功收尾：未执行的 preparing 预览块直接移除，避免空「执行完成」卡。
                  newBlocks.delete(blockId);
                  removedPreparingIds.push(blockId);
                } else {
                  newBlocks.set(blockId, {
                    ...block,
                    isPreparing: false,
                    status: 'error',
                    error: preparingErrorText,
                    endedAt: now,
                  });
                }
                updatedCount++;
              }
            }

            if (updatedCount > 0) {
              console.log('[ChatStore] completeStream: Updated', updatedCount, 'blocks to', reason);
            }

            // 清除 preparingToolCall；若 success 移除了孤儿 preparing，同步修剪 message.blockIds 及 variants[].blockIds
            let newMessageMap = s.messageMap;
            if (currentMessageId) {
              const msg = s.messageMap.get(currentMessageId);
              if (msg) {
                const removedSet = removedPreparingIds.length > 0 ? new Set(removedPreparingIds) : null;
                const dropPreparingMeta = Boolean(msg._meta?.preparingToolCall);
                const selected = !attempt || displaysContinuation(msg, attempt.variantId);
                const markStoppedByUser = selected && reason === 'cancelled' && !msg._meta?.stoppedByUser;
                const hasLiveVariants = Boolean(
                  msg.variants?.some((v) => v.status === 'streaming' || v.status === 'pending')
                );
                const dropBlockIds =
                  removedSet && msg.blockIds.some((id) => removedSet.has(id))
                    ? msg.blockIds.filter((id) => !removedSet.has(id))
                    : null;
                const dropVariantBlockIds =
                  removedSet && msg.variants?.some((v) => v.blockIds.some((id) => removedSet.has(id)))
                    ? msg.variants.map((v) =>
                        v.blockIds.some((id) => removedSet.has(id))
                          ? { ...v, blockIds: v.blockIds.filter((id) => !removedSet.has(id)) }
                          : v
                      )
                    : null;
                const settledVariants = hasLiveVariants
                  ? (dropVariantBlockIds ?? msg.variants)?.map((v) =>
                      (!attempt || v.id === attempt.variantId) && (v.status === 'streaming' || v.status === 'pending')
                        ? {
                            ...v,
                            ...(attempt && reason === 'error' ? { error: normalizedTerminalError } : {}),
                            status:
                              reason === 'cancelled'
                                ? ('cancelled' as const)
                                : reason === 'error'
                                  ? ('error' as const)
                                  : ('success' as const),
                          }
                        : v
                    )
                  : dropVariantBlockIds;
                if (dropPreparingMeta || markStoppedByUser || dropBlockIds || settledVariants) {
                  newMessageMap = new Map(s.messageMap);
                  const newMeta = { ...msg._meta };
                  delete newMeta.preparingToolCall;
                  if (markStoppedByUser) {
                    newMeta.stoppedByUser = true;
                  }
                  newMessageMap.set(currentMessageId, {
                    ...msg,
                    ...(dropBlockIds ? { blockIds: dropBlockIds } : {}),
                    ...(settledVariants ? { variants: settledVariants } : {}),
                    _meta: newMeta,
                  });
                }
              }
            }

            // 🔧 终态归一化：按 firstChunkAt/startedAt 稳定重排 blockIds。
            // 晚到/重放块（startedAt 早于末尾块）可能在流式期间被追加到消息
            // 末尾（EventBridge 对 start 无重放防护时会克隆块），流结束后归位，
            // 避免工具块/思维链始终渲染在消息底部。仅乱序时排序，正常消息
            // 保持原引用（零拷贝）。
            if (currentMessageId) {
              const msg = newMessageMap.get(currentMessageId);
              if (msg) {
                const starts = blockStartSequences(s.sessionId, currentMessageId);
                const keyOf = (id: string): number => {
                  const b = newBlocks.get(id);
                  return (b?.firstChunkAt ?? b?.startedAt ?? 0) || 0;
                };
                const normalize = (ids: string[]): string[] | null => {
                  // A late start was already inserted by sequence; local receipt
                  // timestamps would undo the wire order at settlement.
                  if (starts && ids.some(id => starts.has(id))) return null;
                  let disordered = false;
                  for (let i = 1; i < ids.length; i++) {
                    if (keyOf(ids[i]) < keyOf(ids[i - 1])) {
                      disordered = true;
                      break;
                    }
                  }
                  // Array.prototype.sort 稳定：相同时间戳保持原顺序
                  return disordered
                    ? [...ids].sort((aId, bId) => keyOf(aId) - keyOf(bId))
                    : null;
                };
                const sortedMain = attempt ? null : normalize(msg.blockIds);
                const sortedVariants = msg.variants?.map((v) => !attempt || v.id === attempt.variantId ? normalize(v.blockIds) : null) ?? [];
                if (sortedMain || sortedVariants.some((x) => x !== null)) {
                  newMessageMap = new Map(newMessageMap);
                  newMessageMap.set(currentMessageId, {
                    ...msg,
                    ...(sortedMain ? { blockIds: sortedMain } : {}),
                    ...(msg.variants
                      ? {
                          variants: msg.variants.map((v, i) =>
                            sortedVariants[i] ? { ...v, blockIds: sortedVariants[i]! } : v
                          ),
                        }
                      : {}),
                  });
                }
              }
            }

            return {
              sessionStatus: 'idle',
              lastStreamOutcome: reason,
              currentStreamingMessageId: null,
              continuation: undefined,
              activeBlockIds: new Set(),
              streamingVariantIds: new Set(),
              blocks: newBlocks,
              messageMap: newMessageMap,
              ...(hasPendingToolApproval
                ? { pendingBlockingInteraction: null, pendingApprovalRequest: null }
                : {}),
            };
          });

          console.log('[ChatStore] Stream completed (reason:', reason + '), status reset to idle');
        },
  };
}

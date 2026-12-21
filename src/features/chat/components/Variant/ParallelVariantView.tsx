/**
 * Chat V2 - ParallelVariantView 并行变体双卡片视图
 *
 * 当消息有多个变体时，以并排卡片方式展示所有变体的完整内容
 * 类似于双栏对比视图，每个变体独立渲染，包含完整的消息内容和操作工具栏
 * 
 * 每个变体卡片内部渲染与单变体完全一致（使用 BlockRenderer 统一渲染所有块）
 */

import React, { useCallback, useState, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import i18n from 'i18next';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import './ParallelVariantView.css';
import {
  ArrowCounterClockwise,
  Trash,
  Square,
  DotsThree,
  CaretLeft,
  CaretRight,
  GitBranch,
  CircleNotch,
} from '@phosphor-icons/react';
import { ProviderIcon } from '@/components/ui/ProviderIcon';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
} from '@/components/ui/app-menu/AppMenu';
import { BlockRendererWithStore } from '../BlockRenderer';
import { TokenUsageDisplay } from '../TokenUsageDisplay';
import { SourcePanelV2, hasSourcesInBlocks } from '../panels';
import { ActivityTimelineWithStore, isTimelineBlockType } from '../ActivityTimeline';
import { extractMessageContentFromBlocks, isStandaloneToolBlock } from '../message/messageItemUtils';
import { MessageCopyButton } from '../message/MessageCopyButton';
import type { StoreApi } from 'zustand';
import type { ChatStore } from '../../core/types/store';
import { isUnfinishedVariant } from '../../core/store/variantActions';
import type { Variant } from '../../core/types/message';
import type { Block } from '../../core/types/block';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { resolveDistinctModelDisplayLabel } from '@/utils/modelDisplayLabel';
import { getCachedModels } from '../../hooks/useAvailableModels';
import { VariantStatusIcon } from './VariantStatusIcon';
import { useDeleteConfirmation } from '../../hooks/useDeleteConfirmation';

// ============================================================================
// Props 定义
// ============================================================================

export interface ParallelVariantViewProps {
  /** Store 实例（用于来源面板和块订阅） */
  store: StoreApi<ChatStore>;
  /** 消息 ID（用于来源面板） */
  messageId: string;
  /** 变体列表（包含 blockIds） */
  variants: Variant[];
  /** 🚀 P0修复：移除 getVariantBlocks，改用 variant.blockIds + BlockRendererWithStore */
  /** 获取模型显示名称 */
  getModelDisplayName?: (modelId: string) => string;
  /** 获取模型图标 URL（可选） */
  getModelIcon?: (modelId: string) => string | undefined;
  /** 当前活跃的变体 ID */
  activeVariantId?: string;
  /** 切换变体 */
  onSwitchVariant?: (variantId: string) => void;
  /** 取消变体 */
  onCancelVariant?: (variantId: string) => Promise<void>;
  /** 重试变体 */
  onRetryVariant?: (variantId: string) => Promise<void>;
  /** 删除变体 */
  onDeleteVariant?: (variantId: string) => Promise<void>;
  /** 🆕 重试所有变体 */
  onRetryAllVariants?: () => Promise<void>;
  /** 🆕 删除整个消息 */
  onDeleteMessage?: () => Promise<void>;
  /** 🆕 复制消息内容 */
  onCopy?: () => Promise<void>;
  /** 🆕 消息是否锁定（流式中不允许操作） */
  isLocked?: boolean;
  /** 🔧 继续执行回调（工具限制节点使用） */
  onContinue?: (variantId: string) => Promise<void> | void;
  /** 🆕 会话分支回调 */
  onBranchSession?: () => Promise<void>;
  /** ★ 中-8：存为笔记（移动端消息级操作栏溢出菜单） */
  onSaveAsNote?: () => Promise<void> | void;
  /** ★ 中-8：导出 Markdown（移动端消息级操作栏溢出菜单） */
  onExportMarkdown?: () => Promise<void> | void;
  /** ★ 中-8：消息时间戳（操作栏尾部展示） */
  messageTimestamp?: number;
  /** ★ 中-8：多变体聚合 Token 用量（操作栏尾部展示） */
  aggregatedUsage?: Variant['usage'];
  /** 是否隐藏底部消息级操作栏（由父级自行渲染） */
  hideMessageLevelActions?: boolean;
  /** 🚀 P0修复：移除 isBlockStreaming，块状态由 BlockRendererWithStore 内部订阅 */
  /** 自定义类名 */
  className?: string;
}

// ============================================================================
// 辅助函数
// ============================================================================

/**
 * hasSources 选择器复用的单元素数组：hasSourcesInBlocks 只接受数组，
 * 逐块判断时复用同一容器避免每 flush 每卡片分配中间数组（同步使用，用后清引用）
 */
const singleBlockScratch: Block[] = [undefined as unknown as Block];

/**
 * 默认的模型名称显示函数
 * 从 modelId 提取具体的模型名称，而不仅仅是供应商名称
 * 例如："Qwen/Qwen3-8B" -> "Qwen3-8B"
 */
function defaultGetModelDisplayName(modelId: string): string {
  if (!modelId) return i18n.t('chatV2:variant.unknownModel');
  
  // 从 modelId 提取具体模型名称
  // 例如："Qwen/Qwen3-8B" -> "Qwen3-8B"
  // 例如："openai/gpt-4o" -> "gpt-4o"
  const parts = modelId.split('/');
  const modelName = parts[parts.length - 1] || modelId;
  
  // 返回原始模型名称，保持其可读性
  return modelName;
}

function resolveVariantModelDisplayName(
  variant: Variant,
  fallbackFormatter: (modelId: string) => string,
): string {
  const cached = getCachedModels();
  if (cached && cached.length > 0) {
    const execConfigId = (variant.meta?.executionSnapshot as { configId?: string } | undefined)?.configId;
    const matched =
      (execConfigId ? cached.find((m) => m.id === execConfigId) : undefined) ??
      cached.find((m) => m.id === variant.modelId);
    if (matched) {
      const distinct = resolveDistinctModelDisplayLabel(matched, cached);
      if (distinct) return distinct;
    }
  }
  return fallbackFormatter(variant.modelId);
}

/**
 * 格式化时间戳
 */
function formatTimestamp(timestamp?: number): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hours}:${minutes}`;
}


// ============================================================================
// 子组件：单个变体卡片
// ============================================================================

interface VariantCardProps {
  store: StoreApi<ChatStore>;
  messageId: string;
  variant: Variant;
  /** 🚀 P0修复：改为传递 blockIds，每个块独立订阅 Store */
  blockIds: string[];
  modelName: string;
  modelId: string;
  modelIcon?: string;
  isActive: boolean;
  isLocked: boolean;
  /** 是否为移动端布局 */
  isMobile?: boolean;
  /** 变体索引（用于移动端滚动定位） */
  variantIndex?: number;
  /** 🚀 性能：以下回调按 variantId 调用且引用稳定，配合 React.memo 避免并行流式时互相拖累重渲染 */
  onSwitch?: (variantId: string) => void;
  onCancel?: (variantId: string) => Promise<void>;
  onRetry?: (variantId: string) => Promise<void>;
  onDelete?: (variantId: string) => Promise<void>;
  /** 滚动到指定索引的卡片（引用稳定） */
  scrollToVariant?: (index: number) => void;
  isBlockStreaming?: (blockId: string) => boolean;
  /** 🔧 继续执行回调（工具限制节点使用） */
  onContinue?: ParallelVariantViewProps['onContinue'];
}

const VariantCardImpl: React.FC<VariantCardProps> = ({
  store,
  messageId,
  variant,
  blockIds,
  modelName,
  modelId,
  modelIcon,
  isActive,
  isLocked,
  isMobile = false,
  variantIndex,
  onSwitch,
  onCancel,
  onRetry,
  onDelete,
  scrollToVariant,
  onContinue,
}) => {
  const { t } = useTranslation('chatV2');
  const [isOperating, setIsOperating] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const { pendingDeleteSessionId, requestDeleteConfirmation, resetDeleteConfirmation } = useDeleteConfirmation();
  const confirmingDelete = pendingDeleteSessionId === variant.id;
  const [iconLoadFailed, setIconLoadFailed] = useState(false);

  // A synced snapshot may belong to another window or device. Only this
  // window's stream can be stopped here or emit a local completion event.
  const local = useStore(store, s => s.currentStreamingMessageId === messageId && s.streamingVariantIds.has(variant.id));
  const unconfirmed = isUnfinishedVariant(variant) && !local;
  const isStreaming = local && variant.status === 'streaming';
  const canCancel = local && isUnfinishedVariant(variant);
  const canRetry = variant.status === 'error' || variant.status === 'cancelled';
  const canDelete = !isLocked && !canCancel;
  const actionLabel = (action: string) => `${action} · ${modelName} (${(variantIndex ?? 0) + 1})`;
  const deleteLabel = t(confirmingDelete ? 'messageItem.actions.deleteConfirmTitle' : 'variant.delete');
  const hasText = useStore(store, s => blockIds.some(id => {
    const block = s.blocks.get(id);
    return block?.messageId === messageId && block.type === 'content' && !!block.content?.trim();
  }));

  // 图标地址变化时重置加载失败状态
  useEffect(() => {
    setIconLoadFailed(false);
  }, [modelIcon]);

  // 🚀 P0修复：即时获取 blocks 用于操作回调（不订阅，避免不必要的重渲染）
  const getBlocks = useCallback((ids = blockIds): Block[] => {
    const blocksMap = store.getState().blocks;
    return ids
      .map((id) => blocksMap.get(id))
      .filter((b): b is Block => b !== undefined);
  }, [store, blockIds]);

  // 检查是否有来源（与单变体一致）
  // 订阅 Store 计算布尔值：流式过程中 citations 到达时也能及时显示来源面板
  // （选择器只返回 boolean，Object.is 相等时不会触发重渲染）
  // 🚀 选择器在流式期间每次 flush 都重跑：改为 for-of 免分配逐块扫描，
  // 并在判定为 true 后用 ref 短路后续扫描——来源只增不减；即便极端情况下
  // 检索块从 pending 落空，SourcePanelV2 自身也会渲染为 null，不会误显示。
  // blockIds 换引用（如变体块列表变化）时重置短路缓存，保守重扫。
  const hasSourcesLatchRef = useRef<{ ids: string[]; value: boolean }>({ ids: blockIds, value: false });
  if (hasSourcesLatchRef.current.ids !== blockIds) {
    hasSourcesLatchRef.current = { ids: blockIds, value: false };
  }
  const hasSources = useStore(store, (s) => {
    const latch = hasSourcesLatchRef.current;
    if (latch.value) return true;
    let found = false;
    for (const id of latch.ids) {
      const block = s.blocks.get(id);
      if (!block) continue;
      singleBlockScratch[0] = block;
      if (hasSourcesInBlocks(singleBlockScratch)) {
        found = true;
        break;
      }
    }
    singleBlockScratch[0] = undefined as unknown as Block;
    if (found) latch.value = true;
    return found;
  });

  // 🚀 P0修复：复制内容时即时获取 blocks
  const handleCopy = useCallback(async () => {
    // A terminal event may have just reordered this card, including an inactive one.
    const latest = store.getState().getVariants(messageId).find(v => v.id === variant.id);
    const text = extractMessageContentFromBlocks(
      getBlocks(latest?.blockIds ?? []).filter(block => block.messageId === messageId)
    );
    if (!text) throw new Error(t('messageItem.actions.emptyContent'));
    await copyTextToClipboard(text);
  }, [getBlocks, messageId, store, variant.id, t]);

  // 切换（仅非激活卡片可切换）
  const handleSwitch = useCallback(() => {
    if (!onSwitch || variant.status === 'error') return;
    if (typeof variantIndex === 'number') {
      scrollToVariant?.(variantIndex);
    }
    if (!isActive) onSwitch(variant.id);
  }, [onSwitch, isActive, scrollToVariant, variantIndex, variant.id, variant.status]);
  const canSwitch = !!onSwitch && variant.status !== 'error';

  // 取消
  const handleCancel = useCallback(async () => {
    if (!onCancel || isCancelling) return;
    setIsCancelling(true);
    try {
      await onCancel(variant.id);
    } catch (error: unknown) {
      console.error('[VariantCard] Cancel failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('variant.cancelFailed'));
    } finally {
      setIsCancelling(false);
    }
  }, [onCancel, isCancelling, variant.id, t]);

  // 重试
  const handleRetry = useCallback(async () => {
    if (!onRetry || isOperating || isLocked) return;
    setIsOperating(true);
    try {
      await onRetry(variant.id);
    } catch (error: unknown) {
      console.error('[VariantCard] Retry failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('variant.retryFailed'));
    } finally {
      setIsOperating(false);
    }
  }, [onRetry, isOperating, isLocked, variant.id, t]);

  // 删除
  const handleDelete = useCallback(async () => {
    if (!onDelete || isOperating || !canDelete || !requestDeleteConfirmation(variant.id)) return;
    resetDeleteConfirmation();
    setIsOperating(true);
    try {
      await onDelete(variant.id);
    } catch (error: unknown) {
      console.error('[VariantCard] Delete failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('variant.deleteFailed'));
    } finally {
      setIsOperating(false);
    }
  }, [onDelete, isOperating, canDelete, requestDeleteConfirmation, resetDeleteConfirmation, variant.id, t]);

  return (
    <div
      className={cn(
        'flex flex-col rounded-xl border transition-colors motion-reduce:transition-none',
        'bg-card dark:bg-card/80',
        isActive
          ? 'border-primary/50 shadow-sm'
          : 'border-border hover:border-border/80',
        !isActive && isStreaming && 'border-primary/30',
        // 移动端：按面板宽度 + snap 对齐 + 高度上限（长内容由内部 CustomScrollArea 滚动，
        // 避免卡片撑满整页把横向 snap 滚动淹没）；桌面端：flex-1 自适应填满容器
        isMobile
          ? 'w-[92%] min-w-0 max-w-[320px] max-h-[max(13rem,60dvh)] shrink-0 snap-start'
          : 'flex-1 min-w-[200px] [@media(max-height:500px)]:max-h-[max(13rem,60dvh)]'
      )}
      data-variant-index={variantIndex}
      role="group"
      aria-label={`${(variantIndex ?? 0) + 1} · ${modelName}`}
      onClick={
        canSwitch && !isActive
          ? (e) => {
              const target = e.target instanceof Element ? e.target : null;
              if (!target || !e.currentTarget.contains(target) || e.defaultPrevented) return;
              const action = target.closest('.variant-card-actions, button, a, input, textarea, select, summary, label, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [contenteditable]:not([contenteditable="false"])');
              if (action && e.currentTarget.contains(action)) return;
              const selection = window.getSelection();
              if (selection && !selection.isCollapsed && (e.currentTarget.contains(selection.anchorNode) || e.currentTarget.contains(selection.focusNode))) return;
              handleSwitch();
            }
          : undefined
      }
    >
      <CustomScrollArea fullHeight={false} className="min-h-0 flex-auto" viewportClassName="[overflow-wrap:anywhere]">
        <div className="flex min-w-0 items-center gap-2.5 px-4 py-3 border-b border-border/50">
          {/* 模型图标 - 使用 ProviderIcon 自动识别供应商并显示对应图标；自定义图标加载失败时降级 */}
          {modelIcon && !iconLoadFailed ? (
            <img
              src={modelIcon}
              alt=""
              className="w-7 h-7 shrink-0 rounded-full object-cover"
              onError={() => setIconLoadFailed(true)}
            />
          ) : (
            <ProviderIcon
              modelId={modelId}
              size={28}
              showTooltip={true}
            />
          )}
          {/* 模型名称 */}
          <div className="flex flex-col min-w-0 flex-1">
            {canSwitch ? (
              <DsButton
                variant="ghost"
                size="sm"
                aria-pressed={isActive}
                aria-label={t('variant.switchTo', { model: modelName })}
                onClick={handleSwitch}
                className="!h-auto !min-w-0 !justify-start !whitespace-normal !p-0 text-left !leading-snug [overflow-wrap:anywhere]"
              >
                {modelName}
              </DsButton>
            ) : (
              <span className="text-sm font-medium text-foreground">{modelName}</span>
            )}
            <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
              {variant.createdAt ? formatTimestamp(variant.createdAt) : null}
              <span role="status" className="inline-flex min-w-0 items-center gap-1">
                {!unconfirmed && <VariantStatusIcon status={variant.status} size="sm" />}
                {unconfirmed ? t('variant.unconfirmed') : variant.status === 'interrupted'
                  ? t('messageItem.truncation.interruptedBanner')
                  : t(`variant.${variant.status}`)}
              </span>
            </span>
          </div>
        </div>

        <div className="min-w-0 px-4 py-3" aria-busy={canCancel}>
        {blockIds.length > 0 ? (
          <div className="space-y-2">
            {(() => {
              // 🔧 与 MessageItem 保持一致的分组渲染逻辑
              const blocks = getBlocks();

              // 收集分组信息：记录 blockId 和是否为时间线类型
              type RenderSegment = {
                type: 'timeline' | 'content';
                blockIds: string[];
                key: string;
              };

              const segments: RenderSegment[] = [];
              let currentTimelineBlockIds: string[] = [];

              for (const block of blocks) {
                if (isTimelineBlockType(block.type) && !isStandaloneToolBlock(block)) {
                  // 时间线类型块，累积
                  currentTimelineBlockIds.push(block.id);
                } else {
                  // 非时间线类型块
                  // 1. 先把累积的时间线块作为一个段落
                  if (currentTimelineBlockIds.length > 0) {
                    segments.push({
                      type: 'timeline',
                      blockIds: currentTimelineBlockIds,
                      key: `timeline-${currentTimelineBlockIds[0]}`,
                    });
                    currentTimelineBlockIds = [];
                  }
                  // 2. 当前块作为单独段落
                  segments.push({
                    type: 'content',
                    blockIds: [block.id],
                    key: `content-${block.id}`,
                  });
                }
              }
              // 处理末尾可能残留的时间线块
              if (currentTimelineBlockIds.length > 0) {
                segments.push({
                  type: 'timeline',
                  blockIds: currentTimelineBlockIds,
                  key: `timeline-${currentTimelineBlockIds[0]}`,
                });
              }

              // 渲染所有段落
              return segments.map((segment, index) => {
                if (segment.type === 'timeline') {
                  // A limit before a later answer segment has already been handled.
                  return (
                    <ActivityTimelineWithStore
                      key={segment.key}
                      store={store}
                      blockIds={segment.blockIds}
                      onContinue={!isLocked && onContinue && index === segments.length - 1
                        ? () => onContinue(variant.id) : undefined}
                    />
                  );
                } else {
                  // 普通块使用 BlockRendererWithStore 独立订阅
                  return segment.blockIds.map((blockId) => (
                    <BlockRendererWithStore
                      key={blockId}
                      store={store}
                      blockId={blockId}
                    />
                  ));
                }
              });
            })()}
          </div>
        ) : variant.status === 'success' ? (
          <p className="text-sm text-muted-foreground">{t('queue.bubble.empty')}</p>
        ) : null}
        {variant.status === 'error' && variant.error && (
          <p className="text-sm text-destructive whitespace-pre-wrap [overflow-wrap:anywhere]">
            {variant.error}
          </p>
        )}
        </div>
        {hasSources && (
          <div className="px-4 pb-3">
            <SourcePanelV2 store={store} messageId={messageId} blockIds={blockIds} className="text-left" />
          </div>
        )}
      </CustomScrollArea>

      {/* 底部工具栏 */}
      <div className="isolate flex shrink-0 flex-wrap items-center justify-between gap-1 px-3 py-2 border-t border-border/50 bg-muted/20">
        {/* 操作按钮 */}
        <div className="variant-card-actions relative z-10 flex min-w-0 max-w-full flex-wrap items-center gap-0.5">
          {/* 复制 */}
          <MessageCopyButton
            onCopy={handleCopy}
            disabled={!hasText}
            label={actionLabel(t('messageItem.actions.copy'))}
            source={{ store, variant }}
          />

          {/* 重试（可重试状态） */}
          {canRetry && onRetry && (
            <DsButton
              variant="ghost"
              size="icon"
              onClick={() => void handleRetry()}
              disabled={isOperating || isLocked}
              aria-label={actionLabel(t('variant.retry'))}
              title={t('variant.retry')}
            >
              <ArrowCounterClockwise size={16} className={cn(isOperating && 'animate-spin motion-reduce:animate-none')} />
            </DsButton>
          )}

          {/* 取消（流式中） */}
          {canCancel && onCancel && (
            <DsButton
              variant="ghost"
              size="icon"
              onClick={() => void handleCancel()}
              disabled={isCancelling || variant.status === 'pending' || variant.id.startsWith('var_pending_')}
              aria-label={actionLabel(t('variant.cancel'))}
              title={t('variant.cancel')}
            >
              <Square size={16} />
            </DsButton>
          )}

          {/* 删除（非最后一个） */}
          {canDelete && onDelete && (
            <DsButton
              variant="ghost"
              size={confirmingDelete ? 'sm' : 'icon'}
              onClick={() => void handleDelete()}
              onBlur={resetDeleteConfirmation}
              onKeyDown={e => { if (e.key === 'Escape') resetDeleteConfirmation(); }}
              disabled={isOperating}
              className={confirmingDelete
                ? 'max-w-full !h-auto min-h-[var(--button-height-sm)] !whitespace-normal !leading-snug [overflow-wrap:anywhere] text-destructive'
                : 'hover:text-destructive'}
              aria-label={actionLabel(deleteLabel)}
              aria-live="polite"
              title={deleteLabel}
            >
              {confirmingDelete ? deleteLabel : <Trash size={16} />}
            </DsButton>
          )}
        </div>

        {/* Token 统计 */}
        {variant.usage && (
          <TokenUsageDisplay usage={variant.usage} isVariant compact />
        )}
      </div>
    </div>
  );
};

/**
 * 🚀 性能：memo 边界——并行流式时，某个变体的更新只重渲染它自己的卡片。
 * Store 对变体做不可变更新（未变更的 variant 对象保持引用），
 * 配合上方引用稳定的按 id 回调，其余卡片全部命中 memo。
 */
const VariantCard = React.memo(VariantCardImpl);

// ============================================================================
// 子组件：消息级操作栏
// ============================================================================

/** The desktop footer lives outside the cards. Confirm the scope before deleting all answers. */
export function ParallelMessageDeleteButton({ onDelete, disabled, pending, className }: {
  onDelete: () => Promise<void>;
  disabled: boolean;
  pending: boolean;
  className?: string;
}) {
  const { t } = useTranslation('chatV2');
  return (
    <AppMenu>
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          disabled={disabled || pending}
          className={cn(className, !disabled && !pending && 'hover:text-destructive')}
          aria-label={t('messageItem.actions.delete')}
          title={t('variant.deleteMessage')}
        >
          {pending ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" /> : <Trash size={16} />}
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="start" width="max-content" className="[&_.app-menu-item-content]:!whitespace-normal">
        <AppMenuItem onClick={onDelete} disabled={disabled || pending} destructive icon={<Trash size={16} />}>
          {t('variant.deleteMessage')}
        </AppMenuItem>
      </AppMenuContent>
    </AppMenu>
  );
}

interface MessageLevelActionsProps {
  store: StoreApi<ChatStore>;
  activeVariant: Variant;
  messageId: string;
  compact: boolean;
  variants: Variant[];
  isLocked: boolean;
  onRetryAll?: () => Promise<void>;
  onDeleteMessage?: () => Promise<void>;
  onCopy?: () => Promise<void>;
  onBranchSession?: () => Promise<void>;
  /** ★ 中-8：次要动作（溢出菜单）与元信息展示 */
  onSaveAsNote?: () => Promise<void> | void;
  onExportMarkdown?: () => Promise<void> | void;
  timestamp?: number;
  usage?: Variant['usage'];
}

const MessageLevelActions: React.FC<MessageLevelActionsProps> = ({
  store,
  activeVariant,
  messageId,
  compact,
  variants,
  isLocked,
  onRetryAll,
  onDeleteMessage,
  onCopy,
  onBranchSession,
  onSaveAsNote,
  onExportMarkdown,
  timestamp,
  usage,
}) => {
  const { t, i18n } = useTranslation('chatV2');
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [isRetryingAll, setIsRetryingAll] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const { pendingDeleteSessionId, requestDeleteConfirmation, resetDeleteConfirmation } = useDeleteConfirmation();

  // 检查是否有正在流式的变体
  const hasStreamingVariant = variants.some(isUnfinishedVariant);

  // 检查是否可以重试（有失败或已取消的变体，或全部完成）
  const canRetryAll = !isLocked && !hasStreamingVariant;

  // 检查是否可以删除（非锁定且非流式中）
  const canDelete = !isLocked && !hasStreamingVariant;

  const handleRetryAll = useCallback(async () => {
    if (!onRetryAll || isRetryingAll || !canRetryAll) return;
    setIsRetryingAll(true);
    try {
      await onRetryAll();
    } catch (error: unknown) {
      console.error('[MessageLevelActions] Retry all failed:', error);
    } finally {
      setIsRetryingAll(false);
    }
  }, [onRetryAll, isRetryingAll, canRetryAll]);

  const handleDelete = useCallback(async () => {
    if (!onDeleteMessage || isDeleting || !canDelete) return;
    setIsDeleting(true);
    try {
      await onDeleteMessage();
    } catch (error: unknown) {
      console.error('[MessageLevelActions] Delete message failed:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setIsDeleting(false);
    }
  }, [onDeleteMessage, isDeleting, canDelete]);

  const [isBranching, setIsBranching] = useState(false);
  const handleBranch = useCallback(async () => {
    if (!onBranchSession || isBranching || isLocked) return;
    setIsBranching(true);
    try {
      await onBranchSession();
    } catch (error: unknown) {
      console.error('[MessageLevelActions] Branch failed:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      setIsBranching(false);
    }
  }, [onBranchSession, isBranching, isLocked]);

  const [isSavingNote, setIsSavingNote] = useState(false);
  const savingNoteRef = useRef(false);
  const handleSaveAsNote = useCallback(async () => {
    if (!onSaveAsNote || savingNoteRef.current) return;
    savingNoteRef.current = true;
    setIsSavingNote(true);
    try {
      await onSaveAsNote();
    } catch (error: unknown) {
      console.error('[MessageLevelActions] Save as note failed:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      savingNoteRef.current = false;
      setIsSavingNote(false);
    }
  }, [onSaveAsNote]);

  const [isExportingMarkdown, setIsExportingMarkdown] = useState(false);
  const exportingMarkdownRef = useRef(false);
  const handleExportMarkdown = useCallback(async () => {
    if (!onExportMarkdown || exportingMarkdownRef.current) return;
    exportingMarkdownRef.current = true;
    setIsExportingMarkdown(true);
    try {
      await onExportMarkdown();
    } catch (error: unknown) {
      console.error('[MessageLevelActions] Export markdown failed:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      exportingMarkdownRef.current = false;
      setIsExportingMarkdown(false);
    }
  }, [onExportMarkdown]);

  // ≥768 触屏平板无 hover：coarse 指针下操作栏常显，否则消息级操作不可达
  // （与 MessageItem footer 的 coarse 指针契约一致）
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');

  // 如果没有任何操作可用，不显示操作栏
  if (!onRetryAll && !onDeleteMessage && !onCopy && !onBranchSession && !onSaveAsNote && !onExportMarkdown) {
    return null;
  }

  const hasOverflowActions = Boolean(onSaveAsNote || onExportMarkdown || (compact && (onBranchSession || onDeleteMessage)));

  return (
    <div className={isCoarsePointer
      ? 'mt-3 max-w-thread mx-auto'
      : 'mt-3 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity max-w-thread mx-auto'}>
      <div className="isolate flex flex-wrap items-center gap-1">
        <div className="variant-card-actions relative z-10 flex shrink-0 items-center gap-1">
          {/* 复制按钮 */}
          <MessageCopyButton onCopy={onCopy} source={{ store, variant: activeVariant }} />

        {/* 会话分支按钮 */}
        {!compact && onBranchSession && (
          <DsButton variant="ghost" size="icon" iconOnly onClick={handleBranch} disabled={isLocked || isBranching} aria-label={t('messageItem.actions.branch')} title={t('messageItem.actions.branch')}>
            {isBranching ? <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" /> : <GitBranch size={16} />}
          </DsButton>
        )}

        {/* 全部重试按钮 */}
        {onRetryAll && (
          <DsButton variant="ghost" size="icon" iconOnly onClick={handleRetryAll} disabled={!canRetryAll || isRetryingAll} aria-label={t('variant.retryAll')} title={t('variant.retryAll')}>
            <ArrowCounterClockwise size={16} className={cn(isRetryingAll && 'animate-spin motion-reduce:animate-none')} />
          </DsButton>
        )}

        {/* 删除消息按钮（带确认） */}
        {!compact && onDeleteMessage && (
          <ParallelMessageDeleteButton onDelete={handleDelete} disabled={!canDelete} pending={isDeleting} />
        )}

        {/* ★ 中-8：次要动作溢出菜单（存为笔记 / 导出 Markdown），
            移动端多变体消息不再缺失这些消息级动作 */}
        {hasOverflowActions && (
          <AppMenu onOpenChange={resetDeleteConfirmation}>
            <AppMenuTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('common:more')}
                title={t('common:more')}
              >
                <DotsThree size={16} />
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent
              align="start"
              width="max-content"
              className={cn(
                '[&_.app-menu-item-content]:!whitespace-normal',
                compact && '[&_.app-menu-item]:!min-h-[var(--touch-target-size)]',
              )}
            >
              {compact && onBranchSession && (
                <AppMenuItem onClick={handleBranch} disabled={isLocked || isBranching} icon={<GitBranch size={16} />}>
                  {t('messageItem.actions.branch')}
                </AppMenuItem>
              )}
              {onSaveAsNote && (
                <AppMenuItem onClick={() => void handleSaveAsNote()} disabled={isSavingNote}>
                  {t('messageItem.actions.saveAsNote')}
                </AppMenuItem>
              )}
              {onExportMarkdown && (
                <AppMenuItem onClick={() => void handleExportMarkdown()} disabled={isExportingMarkdown}>
                  {t('messageItem.actions.exportMarkdown')}
                </AppMenuItem>
              )}
              {compact && onDeleteMessage && (
                <AppMenuItem
                  disabled={!canDelete || isDeleting}
                  destructive
                  icon={<Trash size={16} />}
                  aria-live="polite"
                  onClick={(event) => {
                    if (!requestDeleteConfirmation(messageId)) {
                      event.preventDefault();
                      return;
                    }
                    void handleDelete();
                  }}
                >
                  {t(pendingDeleteSessionId === messageId ? 'messageItem.actions.deleteConfirmTitle' : 'variant.deleteMessage')}
                </AppMenuItem>
              )}
            </AppMenuContent>
          </AppMenu>
        )}
        </div>

        {/* ★ 中-8：时间戳 + 聚合 Token 用量（对齐单变体消息 footer 的元信息） */}
        {timestamp && (
          <span
            className="ml-1 select-none text-caption text-muted-foreground/70"
            title={new Date(timestamp).toLocaleString(locale)}
          >
            {new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        {usage && <TokenUsageDisplay usage={usage} compact />}
      </div>
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

/**
 * ParallelVariantView 并行变体双卡片视图
 *
 * 以并排卡片方式展示多个变体的完整内容
 *
 * 移动端优化：
 * - 使用横向滚动代替垂直堆叠
 * - 支持 snap 滚动，提升滑动体验
 */
export const ParallelVariantView: React.FC<ParallelVariantViewProps> = ({
  store,
  messageId,
  variants,
  getModelDisplayName = defaultGetModelDisplayName,
  getModelIcon,
  activeVariantId,
  onSwitchVariant,
  onCancelVariant,
  onRetryVariant,
  onDeleteVariant,
  onRetryAllVariants,
  onDeleteMessage,
  onCopy,
  isLocked = false,
  onContinue,
  onBranchSession,
  onSaveAsNote,
  onExportMarkdown,
  messageTimestamp,
  aggregatedUsage,
  hideMessageLevelActions = false,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  // 检测移动端（< 768px）
  const { isSmallScreen } = useBreakpoint();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [previewId, setPreviewId] = useState<string>();

  // 滚动到指定变体卡片
  const scrollToVariant = useCallback((index: number, smooth: boolean = true) => {
    setPreviewId(undefined);
    if (!scrollContainerRef.current) return;

    const container = scrollContainerRef.current;
    const card = container.querySelector(
      `[data-variant-index="${index}"]`
    ) as HTMLElement | null;

    if (card) {
      // 使用 getBoundingClientRect 获取准确位置
      const containerRect = container.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();

      // 计算卡片相对于容器可视区域的偏移
      const cardOffsetFromContainer = cardRect.left - containerRect.left;

      // 目标位置：使卡片居中
      const scrollTarget = container.scrollLeft + cardOffsetFromContainer - (containerRect.width - cardRect.width) / 2;

      container.scrollTo?.({
        left: Math.max(0, scrollTarget),
        behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
      });
    }
  }, []);

  // Failed answers and read-only conversations can be browsed without changing
  // the persisted answer. Keep navigation anchored to the card being read.
  const activeIndex = Math.max(0, variants.findIndex(v => v.id === activeVariantId));
  const previewIndex = variants.findIndex(v => v.id === previewId);
  const currentIndex = previewIndex < 0 ? activeIndex : previewIndex;
  const hasCards = variants.length > 1;
  useEffect(() => {
    if (!hasCards) return;
    const frame = requestAnimationFrame(() => scrollToVariant(activeIndex, false));
    return () => cancelAnimationFrame(frame);
  }, [messageId, activeVariantId, activeIndex, isSmallScreen, hasCards, scrollToVariant]);

  const browse = (index: number) => {
    const target = variants[index];
    if (!target) return;
    scrollToVariant(index);
    if (target.status === 'error' || !onSwitchVariant) {
      setPreviewId(target.id);
    } else if (target.id !== activeVariantId) {
      onSwitchVariant(target.id);
    }
  };

  if (!hasCards) return null;
  const locked = isLocked || variants.some(isUnfinishedVariant);

  return (
    <div className={cn('w-full min-w-0', className)}>
      <div role="group" aria-label={t('variant.switcher')} className="variant-navigation flex min-w-0 items-center justify-center mb-2">
        <DsButton
          variant="ghost"
          size="icon"
          onClick={() => browse(currentIndex - 1)}
          disabled={currentIndex === 0}
          aria-label={t('variant.prevVariant')}
          title={t('variant.prevVariant')}
        >
          <CaretLeft size={16} />
        </DsButton>
        <div className="flex min-w-0 overflow-x-auto">
          {variants.map((variant, index) => {
            const name = resolveVariantModelDisplayName(variant, getModelDisplayName);
            return (
              <DsButton
                key={variant.id}
                variant="ghost"
                size="icon"
                onClick={() => browse(index)}
                className="!p-0"
                aria-current={index === currentIndex ? 'true' : undefined}
                aria-label={`${t('variant.switchToVariant', { index: index + 1 })} · ${name}`}
                title={name}
              >
                <span className={cn(
                  'h-2.5 rounded-full',
                  index === currentIndex ? 'w-6 bg-primary' : 'w-2.5 bg-muted-foreground/40',
                )} />
              </DsButton>
            );
          })}
        </div>
        <DsButton
          variant="ghost"
          size="icon"
          onClick={() => browse(currentIndex + 1)}
          disabled={currentIndex === variants.length - 1}
          aria-label={t('variant.nextVariant')}
          title={t('variant.nextVariant')}
        >
          <CaretRight size={16} />
        </DsButton>
      </div>

      {/* 变体卡片容器 */}
      <CustomScrollArea
        viewportRef={scrollContainerRef}
        orientation="horizontal"
        fullHeight={false}
        className="w-full min-w-0"
        viewportClassName={cn(
          'flex gap-4 pb-2',
          // 移动端保留 snap 对齐；桌面端变体较多时由同一横向 viewport 承载。
          isSmallScreen && 'snap-x snap-mandatory'
        )}
      >
        {/* 🚀 P0修复：传递 blockIds 而非 blocks；按 id 回调直接透传，保持引用稳定以命中 VariantCard 的 memo */}
        {variants.map((variant, index) => {
          const isActive = variant.id === activeVariantId;

          return (
            <VariantCard
              key={`${messageId}:${variant.id}`}
              store={store}
              messageId={messageId}
              variant={variant}
              blockIds={variant.blockIds}
              modelName={resolveVariantModelDisplayName(variant, getModelDisplayName)}
              modelId={variant.modelId}
              modelIcon={getModelIcon?.(variant.modelId)}
              isActive={isActive}
              isLocked={locked}
              isMobile={isSmallScreen}
              variantIndex={index}
              onSwitch={onSwitchVariant}
              onCancel={onCancelVariant}
              onRetry={onRetryVariant}
              onDelete={onDeleteVariant}
              scrollToVariant={scrollToVariant}
              onContinue={onContinue}
            />
          );
        })}
      </CustomScrollArea>

      {/* 🆕 消息级操作栏：全部重试 + 删除消息 */}
      {!hideMessageLevelActions && (
        <MessageLevelActions
          store={store}
          activeVariant={variants[activeIndex]}
          messageId={messageId}
          compact={isSmallScreen}
          variants={variants}
          isLocked={isLocked}
          onRetryAll={onRetryAllVariants}
          onDeleteMessage={onDeleteMessage}
          onCopy={onCopy}
          onBranchSession={onBranchSession}
          onSaveAsNote={onSaveAsNote}
          onExportMarkdown={onExportMarkdown}
          timestamp={messageTimestamp}
          usage={aggregatedUsage}
        />
      )}
    </div>
  );
};

export default ParallelVariantView;

/**
 * Chat V2 - MessageItem 单条消息组件
 *
 * 职责：订阅单条消息，渲染块列表
 */

import React, { useMemo, useCallback, useState, useRef, useEffect, useLayoutEffect } from 'react';
import { ArrowCounterClockwise, GitBranch, ArrowBendDownRight, CaretLeft, CaretRight } from '@phosphor-icons/react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { useMessageReading } from './message/useMessageReading';
import type { StoreApi } from 'zustand';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor24 } from '@/components/ui/coarseHit';
import { BlockRendererWithStore } from './BlockRenderer';
import { ContextRefsDisplay, hasContextRefs, CONTEXT_REFS_VISIBLE_COUNT } from './ContextRefsDisplay';
import type { ContextRef } from '../context/types';
import { useVariantUI } from '../hooks/useVariantUI';
import { useBlocksSegmentMeta, type BlockSegmentMeta } from '../hooks/useChatStore';
import { useImagePreviewsFromRefs } from '../hooks/useImagePreviewsFromRefs';
import { useFilePreviewsFromRefs } from '../hooks/useFilePreviewsFromRefs';
import { ParallelVariantView } from './Variant';
import { ParallelMessageDeleteButton } from './Variant/ParallelVariantView';
import { MemoryKernelAttributionPill, MessageActions, MessageInlineEdit, MessageTouchActionBar, UserMessageBubble } from './message';
import { MessageCopyButton } from './message/MessageCopyButton';
import { resolveSingleVariantDisplayMeta } from './message/variantMetaResolver';
import { TokenUsageDisplay } from './TokenUsageDisplay';
// 🔧 移除 ModelRetryDialog，改用底部面板模型选择重试
import { SourcePanelV2, hasSourcesInBlocks } from './panels';
import { aggregateVariantUsage, sameMessageIds, extractMessageContentFromBlocks, extractNoteTitle as extractNoteTitleFromContent, suggestChatNoteTitle, isStandaloneToolBlock } from './message/messageItemUtils';
import { ActivityTimelineWithStore, isTimelineBlockType } from './ActivityTimeline';

import type { ChatStore, Block } from '../core/types';
import { sharedBlockIds } from '../core/store/sharedContext';
import { sessionSwitchPerf } from '../debug/sessionSwitchPerf';
import { isStoreSubagentSession } from '../core/subagentSession';
import { getModelDisplayName, formatMessageTime } from '@/utils/formatUtils';
import { resolveDistinctModelDisplayLabel } from '@/utils/modelDisplayLabel';
import { getCachedModels } from '../hooks/useAvailableModels';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { suppressTouchRelease, useLongPress } from '@/hooks/mobile/useLongPress';
// 🔧 编辑/重试调试日志
import { logChatV2 } from '../debug/chatV2Logger';
// 🆕 开发者选项：显示请求体 + 过滤配置
import { useDevShowRawRequest, useCopyFilterConfig } from '../hooks/useDevShowRawRequest';
import { RawRequestPreview, type RawRequestPreviewProps, type RawRequest } from './message/RawRequestPreview';
import { ThreadContentShell } from './ui/ThreadContentShell';
import { isLikelyTruncatedAssistantMessage } from '../utils/detectTruncatedMessage';
import { TextShimmer } from './ui/TextShimmer';
import { ThinkingIndicator } from './ThinkingIndicator';
import { dispatchContextRefPreview } from '../utils/contextRefPreview';
import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import { branchSessionFromMessage } from './message/branchFromMessage';
import { useSessionBranchTargets } from '../core/session/sessionBranchIndex';
import { requestChatSessionNavigation } from '../navigation/pendingChatNavigation';
import { setPendingBranchContinuation } from '../navigation/pendingBranchContinuation';
import { deriveNoteTitle, useSaveAsNoteFlow, SaveAsNoteFolderPicker } from '@/shared/notes';
import { fileManager } from '@/utils/fileManager';
import { isWebUiShell } from '@/utils/platform';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { useTextSelection } from '../hooks/useTextSelection';
import { SelectionToolbar } from './SelectionToolbar';
import { TranslationPopover } from './TranslationPopover';
import { ExplainPopover } from './ExplainPopover';
import { generateCardsFromSelection } from '../services/selectionCardGeneration';
import { selectionToChat } from '../context/selectionRef';
import { appendToChatDraft } from '../utils/appendToChatDraft';
import { getMessageSelections, selectionLinksForNote } from '../context/messageSelections';
import { MessageSearchProvider } from './messageSearchContext';
import { useMessageSearchVisibility } from '../hooks/useMessageSearchVisibility';
import { SuperInboxEventMessage } from '../superSession/SuperInboxEventCard';
import { isInboundUserMessage } from '../superSession/inboundOrigin';

// ============================================================================
// 辅助函数
// ============================================================================

const EMPTY_IDS: string[] = [];

/** Preserve the original Markdown, but do not use paths, control codes or device names as its file name. */
function markdownFileName(title: string): string {
  const clean = title.replace(/[<>:"/\\|?*\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, '_')
    .trim().replace(/^[. ]+/, '');
  const encoder = new TextEncoder();
  let base = '';
  let bytes = 0;
  for (const char of Array.from(clean).slice(0, 80)) {
    bytes += encoder.encode(char).length;
    if (bytes > 250) break;
    base += char;
  }
  base = base.replace(/[. ]+$/, '') || 'message';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) base = '_' + base;
  return `${base}.md`;
}

function getMessageViewport(container: HTMLElement) {
  const list = container.closest<HTMLElement>('[data-slot="message-list"]');
  if (!list) return;
  const { top, bottom } = list.getBoundingClientRect();
  if (bottom <= top) return;
  const overlap = Number.parseFloat(list.style.getPropertyValue('--chat-input-overlap')) || 0;
  return { element: list, top, bottom: bottom - overlap };
}

const isMessageControl = (target: EventTarget) => target instanceof Element && (
  // Native scrollbar presses target the scroll container itself. Keep text
  // selection and long presses on the table cells and code inside it intact.
  target.matches('[data-native-scrollbars="true"][data-orientation="horizontal"], .code-block-scroll-area, .ft-code-content') ||
  // Code and tool renderers can put the scrollbar on an inner pre. Check
  // only the direct scroll target, leaving the nested code text selectable.
  (target.matches('.ft-code-content > pre, .overflow-x-auto, .overflow-x-scroll') && target.scrollWidth > target.clientWidth) ||
  target.closest('button, a, input, textarea, select, summary, [role="button"], [role="menuitem"], [role="scrollbar"], .os-scrollbar, [contenteditable="true"]')
);

/**
 * 检查消息是否有共享上下文来源（多变体使用）
 * @param message 消息对象
 * @returns 是否有来源
 */
function hasSharedContextSources(message: { sharedContext?: {
  ragSources?: unknown[];
  memorySources?: unknown[];
  graphSources?: unknown[];
  webSearchSources?: unknown[];
  multimodalSources?: unknown[];
} }): boolean {
  const ctx = message.sharedContext;
  if (!ctx) return false;
  return !!(
    (ctx.ragSources && ctx.ragSources.length > 0) ||
    (ctx.memorySources && ctx.memorySources.length > 0) ||
    (ctx.graphSources && ctx.graphSources.length > 0) ||
    (ctx.webSearchSources && ctx.webSearchSources.length > 0) ||
    (ctx.multimodalSources && ctx.multimodalSources.length > 0)
  );
}

// ============================================================================
// 请求体预览：已抽为独立组件 ./message/RawRequestPreview
//（★ 中-7 修复：删除本文件内嵌的重复旧副本，统一引用独立实现）
// ============================================================================

// ============================================================================
// Props 定义
// ============================================================================

interface QuestionEdit {
  original: string;
  value: string;
  confirmed: string[] | null;
}

export interface MessageItemProps {
  /** 消息 ID */
  messageId: string;
  /** Store 实例 */
  store: StoreApi<ChatStore>;
  /** 自定义类名 */
  className?: string;
  /** 是否显示操作按钮 */
  showActions?: boolean;
  /** 是否是第一条消息（用于添加顶部间距） */
  isFirst?: boolean;
  /** 是否是最新一条消息（用于默认展开操作区） */
  isLatest?: boolean;
  /** 当前会话内搜索词，用于消息正文的具体文本高亮 */
  searchQuery?: string;
  /** Prepare the navigation target's marks before scrolling it into view. */
  isActiveSearchMatch?: boolean;
}

// ============================================================================
// 组件实现
// ============================================================================

/**
 * MessageItem 单条消息组件
 *
 * 功能：
 * 1. 根据角色渲染不同样式
 * 2. 渲染消息包含的所有块
 * 3. 操作按钮（复制、重试、编辑、删除）
 */
const MessageItemInner: React.FC<MessageItemProps> = ({
  messageId,
  store,
  className,
  showActions = true,
  isFirst = false,
  isLatest = false,
  searchQuery = '',
  isActiveSearchMatch = false,
}) => {
  // 📊 细粒度打点：MessageItem render
  sessionSwitchPerf.mark('mi_render', { messageId });
  
  const { t, i18n } = useTranslation('chatV2');
  const locale = i18n.resolvedLanguage ?? i18n.language;

  // 🆕 开发者选项：是否显示请求体 + 过滤级别
  const showRawRequest = useDevShowRawRequest();
  const copyFilterConfig = useCopyFilterConfig();

  // 使用变体 UI Hook 获取变体状态和操作
  // 注意：useVariantUI 内部已订阅 message，无需额外调用 useMessage
  const {
    message,
    variants: messageVariants,
    activeVariant,
    isMultiVariant,
    hasUnfinishedVariant,
    isVersioned,
    versionCount,
    activeVersionIndex,
    canPrevVersion,
    canNextVersion,
    switchToPrevVersion,
    switchToNextVersion,
    displayBlockIds: selectedIds,
    switchVariant,
    cancelVariant,
    retryVariant,
    deleteVariant,
    retryAllVariants,
  } = useVariantUI({ store, messageId });

  // Legacy histories can reference another message's block. Exclude it from the
  // bubble, parallel cards and actions without subscribing to streamed text.
  const referencedIds = useMemo(() => isMultiVariant
    ? messageVariants.flatMap(variant => variant.blockIds)
    : selectedIds, [isMultiVariant, messageVariants, selectedIds]);
  const foreignIds = useStore(store, useShallow((state: ChatStore) => {
    const isForeign = (id: string) => {
      const block = state.blocks.get(id);
      return block !== undefined && block.messageId !== messageId;
    };
    return referencedIds.some(isForeign) ? referencedIds.filter(isForeign) : EMPTY_IDS;
  }));
  const displayBlockIds = useMemo(() => foreignIds.length
    ? selectedIds.filter(id => !foreignIds.includes(id))
    : selectedIds, [selectedIds, foreignIds]);
  const variants = useMemo(() => isMultiVariant && foreignIds.length
    ? messageVariants.map(variant => ({
        ...variant, blockIds: variant.blockIds.filter(id => !foreignIds.includes(id)),
      }))
    : messageVariants, [messageVariants, foreignIds, isMultiVariant]);

  // 🚀 流式性能（2026-09-24）：订阅「分段结构指纹」而非块对象身份。
  // 流式块每 flush 换对象身份（content 增长），按身份订阅会让整条
  // MessageItem 每 120ms 全量重渲染（分段归组 + 十余个派生）。指纹
  // 只含决定分段结构/布尔派生的标量字段，正文增长被完全屏蔽；
  // 可见正文由 BlockRendererWithStore 的单块订阅负责。
  const segmentMetas = useBlocksSegmentMeta(store, displayBlockIds);

  // 正文只在事件回调/派生布尔里按需读取，不经订阅（避免流式噪声）。
  // getDisplayBlocks 每次调用从 getState() 取当前块，语义与之前一致
  // （原实现依赖 displayBlocks 已是最新），只是读取时机从 render
  // 推迟到回调执行——对这些回调而言结果相同。
  const getDisplayBlocks = useCallback((): Block[] => {
    const state = store.getState();
    // A parallel selection or its persistence rollback can precede React's next commit.
    const ids = isMultiVariant ? state.getDisplayBlockIds(messageId) : displayBlockIds;
    return ids
      .map((id) => state.blocks.get(id))
      .filter((block): block is Block => block?.messageId === messageId);
  }, [store, messageId, displayBlockIds, isMultiVariant]);

  // hasSources 复用原 hasSourcesInBlocks 判定（防规则漂移），但用
  // 指纹元信息组装最小 Block 适配——其判定只读 type/status/citations/
  // toolOutput，这些在指纹里均有忠实对应（正文/来源内容不参与判定）。
  const inheritedSourceBundle = message?._meta?.inheritedSourceBundle as
    | import('./panels/sourceTypes').UnifiedSourceBundle
    | undefined;
  const hasSources = useMemo(() => {
    const adapted = segmentMetas.map((meta) =>
      ({
        id: meta.id,
        type: meta.type,
        status: meta.status,
        content: '',
        citations: meta.hasCitations ? [{}] : undefined,
        toolOutput: meta.hasToolOutput ? {} : undefined,
      }) as unknown as Block
    );
    return hasSourcesInBlocks(adapted) || Boolean(inheritedSourceBundle && inheritedSourceBundle.total > 0);
  }, [segmentMetas, inheritedSourceBundle]);


  // 🔧 P1修复：使用响应式订阅替代直接调用 getState()
  // 订阅会话状态来判断操作可用性
  const sessionStatus = useStore(store, (s) => s.sessionStatus);
  
  // 🔧 P0修复：精确布尔选择器，避免 Set 引用变化导致全量重渲染
  // 选择器返回 boolean，Zustand 的 Object.is() 比较只在真正变化时触发更新
  const hasActiveBlockSelector = useCallback(
    (s: ChatStore) => displayBlockIds.some(blockId => s.activeBlockIds.has(blockId)),
    [displayBlockIds]
  );
  const hasActiveBlock = useStore(store, hasActiveBlockSelector);
  
  // 派生状态：消息是否锁定
  // 🔧 P1修复：同时检查 sending/streaming/aborting 状态，与 Store 守卫保持一致
  // Deleting one card takes the session's operation lock without starting a stream.
  const parallelOperationPending = useStore(store, s => isMultiVariant && !!s.messageOperationLock);
  const isLocked = sessionStatus === 'sending' || sessionStatus === 'streaming' || sessionStatus === 'aborting'
    || hasActiveBlock || parallelOperationPending;

  // 子代理会话只读：触发指令等消息可看不可改（编辑/重发会绕过 workspace 运行时）
  const storeSessionId = useStore(store, (s) => s.sessionId);
  // 「已从此处分支」角标：其他会话 metadata.branchedFrom 指向本消息时展示
  const branchTargets = useSessionBranchTargets(storeSessionId, messageId);
  const storeMode = useStore(store, (s) => s.mode);
  const storeSessionMetadata = useStore(store, (s) => s.sessionMetadata);
  const storeActiveSkillIds = useStore(store, (s) => s.activeSkillIds ?? EMPTY_IDS);
  const storeSkillStateJson = useStore(store, (s) => s.skillStateJson ?? null);
  const isReadOnlySession = isStoreSubagentSession({
    sessionId: storeSessionId,
    mode: storeMode,
    sessionMetadata: storeSessionMetadata,
  });

  // 派生状态：是否可以编辑/删除
  // 注意：这里使用本地派生状态而非调用 store.canEdit/canDelete
  // 因为需要额外检查 message.role === 'user'，且 Hook 规则不允许条件调用
  const hasEditableText = message?.role === 'user' && !isReadOnlySession &&
    segmentMetas.some(block => block.type === 'content');
  const editLocked = useStore(store, state => hasEditableText && !!state.messageOperationLock);
  const canEdit = hasEditableText && !isLocked && !editLocked;

  const canDelete = useMemo(() => {
    if (!message) return false;
    if (isLocked || isReadOnlySession || (isMultiVariant && hasUnfinishedVariant)) return false;
    return true; // 非锁定状态下可删除
  }, [message, isLocked, isReadOnlySession, isMultiVariant, hasUnfinishedVariant]);

  // 判断是否是用户消息
  const isUser = message?.role === 'user';
  const isFirstAssistantTurnSelector = useCallback(
    (s: ChatStore) => {
      if (isUser) return false;
      const order = Array.isArray(s.messageOrder) ? s.messageOrder : [];
      for (const id of order) {
        const msg = s.messageMap?.get(id);
        if (msg && msg.role !== 'user') {
          return id === messageId;
        }
      }
      return true;
    },
    [isUser, messageId],
  );
  const isFirstAssistantTurn = useStore(store, isFirstAssistantTurnSelector);
  const isStreamTarget = useStore(store, (s) => s.currentStreamingMessageId
    ? s.currentStreamingMessageId === messageId
    : isLatest);
  const isStreamingThisMessage = !isUser && isStreamTarget
    && (sessionStatus === 'streaming' || sessionStatus === 'aborting');
  const streamReconnectState = isStreamingThisMessage ? message?._meta?.streamReconnect : undefined;
  const reconnectInlineText = streamReconnectState
    ? t('messageItem.reconnect.inline', {
        attempt: streamReconnectState.retryAttempt,
        max: streamReconnectState.retryMax,
      })
    : '';

  // 🆕 判断是否正在等待首次响应（助手消息 + 流式中 + 无内容块）
  const isWaitingForContent = isStreamingThisMessage && displayBlockIds.length === 0;
  const shouldShowReconnectInline = !isUser && Boolean(streamReconnectState);

  // 📱 移动端适配：检测是否为小屏幕
  const { isSmallScreen } = useBreakpoint();
  // 📱 触屏平板（≥768 但无 hover）：历史消息 footer 的 hover 显隐对触屏不可达，coarse 指针下保持常显
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');

  // 📱 移动端多变体：需要使用不同布局（头像和内容分行显示）
  const isMobileMultiVariant = isSmallScreen && isMultiVariant && !isUser;

  // 🆕 文本选择浮动工具栏
  const messageContentRef = useRef<HTMLDivElement>(null);
  const textSelection = useTextSelection(messageContentRef);
  // P0-3: 选区工具栏的定位容器 = 消息根元素（position: relative），
  // SelectionToolbar 在其内部 absolute 定位、随消息一起滚动
  const messageRootRef = useRef<HTMLDivElement>(null);
  const searchHighlightVisible = useMessageSearchVisibility(messageRootRef, Boolean(searchQuery));

  // 长按仅作用于可操作的单条消息。多变体有独立的卡片工具栏。
  const [touchBarOpen, setTouchBarOpen] = useState(false);
  const [edit, setEdit] = useState<QuestionEdit | null>(null);
  const pendingEdit = useRef<QuestionEdit | null>(null);
  const focusAfterCancel = useRef(false);
  const isInlineEditing = edit !== null;
  // The virtual list may reuse an item for a different store or message.
  useLayoutEffect(() => {
    setEdit(null);
    return () => {
      pendingEdit.current = null;
      focusAfterCancel.current = false;
    };
  }, [store, storeSessionId, messageId, isUser]);

  useLayoutEffect(() => {
    if (edit || !focusAfterCancel.current) return;
    focusAfterCancel.current = false;
    const root = messageRootRef.current;
    if (!root) return;
    const trigger = Array.from(root.querySelectorAll('button')).find(button =>
      button.getAttribute('aria-label') === t('messageItem.actions.edit'));
    (trigger ?? root.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]'))?.focus();
  }, [edit, t]);
  const longPressEnabled = isSmallScreen && showActions && !isMultiVariant && !isInlineEditing;
  const handleMessageLongPress = useCallback(() => {
    // ★ P0 修复：长按已经拉起文字选区时让位系统选择（否则 SelectionToolbar
    // 的复制片段/AI解释/翻译在触屏永远不可达），仅"空长按"呼出消息操作条
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && String(selection).trim().length > 0) {
      return;
    }
    // 长按误起的折叠选区一并清掉，避免操作条与系统选区手柄叠加
    selection?.removeAllRanges();
    textSelection.clear();
    if (messageRootRef.current) suppressTouchRelease(messageRootRef.current);
    setTouchBarOpen(true);
  }, [textSelection]);
  const { bind: pressHandlers, cancel: cancelLongPress } = useLongPress({
    onLongPress: handleMessageLongPress,
    disabled: !longPressEnabled,
    // ★ P0 修复：延时 450→600ms 让系统文本选择（~500ms）先行；
    // 不再抑制原生 contextmenu / 选择菜单，与系统选区共存
    delay: 600,
    preventContextMenu: false,
  });
  // 交互元素（按钮/链接/输入框）上按住不算长按；桌面路径不挂任何监听
  const longPressBind = useMemo(() => {
    if (!longPressEnabled) return {};
    return {
      ...pressHandlers,
      onScrollCapture: cancelLongPress,
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse' || e.isPrimary === false || isMessageControl(e.target)) return cancelLongPress();
        pressHandlers.onPointerDown(e);
      },
      onTouchStart: (e: React.TouchEvent) => {
        if (e.touches.length !== 1 || isMessageControl(e.target)) return cancelLongPress();
        pressHandlers.onTouchStart(e);
      },
      onClickCapture: (e: React.MouseEvent) => {
        // 原生选字可能吞掉松手 click，不能随之吞掉下一次按钮点击。
        if (e.detail > 0 && !isMessageControl(e.target)) pressHandlers.onClickCapture(e);
      },
    };
  }, [longPressEnabled, pressHandlers, cancelLongPress]);
  const closeTouchBar = useCallback(() => setTouchBarOpen(false), []);

  // Sticky positioning can't move above the containing block. When only a
  // sliver of a row is visible, lift the bar by the remaining shortfall.
  useLayoutEffect(() => {
    const row = messageRootRef.current;
    if (!touchBarOpen || !row) return;
    const bar = row.querySelector<HTMLElement>('[data-slot="message-touch-action-bar"][data-open="true"]');
    const parent = bar?.parentElement;
    const viewport = row.closest<HTMLElement>('[role="region"]');
    const list = row.closest<HTMLElement>('[data-slot="message-list"]');
    if (!bar || !parent || !viewport || !list) return;
    const update = () => {
      const pane = getMessageViewport(row);
      if (!pane) return;
      const bounds = parent.getBoundingClientRect();
      // Wheel and keyboard scrolling have no outside pointerdown. An offscreen
      // virtual row must not keep the jump button hidden.
      if (bounds.top >= pane.bottom || bounds.bottom <= pane.top) {
        closeTouchBar();
        return;
      }
      bar.style.setProperty('--chat-action-space', `${pane.bottom - bounds.top}px`);
    };
    update();
    viewport.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined;
    observer?.observe(viewport);
    const overlapObserver = new MutationObserver(update);
    overlapObserver.observe(list, { attributes: true, attributeFilter: ['style'] });
    return () => {
      viewport.removeEventListener('scroll', update);
      observer?.disconnect();
      overlapObserver.disconnect();
    };
  }, [touchBarOpen, closeTouchBar]);

  // 🆕 翻译 Popover 状态（P0-3：内联卡片挂在消息 DOM 流内，不再需要选区 rect）
  const [translationPopoverState, setTranslationPopoverState] = useState<{
    isVisible: boolean;
    sourceText: string;
    contextBefore: string;
    contextAfter: string;
  }>({ isVisible: false, sourceText: '', contextBefore: '', contextAfter: '' });

  // 🆕 解释 Popover 状态
  const [explainPopoverState, setExplainPopoverState] = useState<{
    isVisible: boolean;
    sourceText: string;
  }>({ isVisible: false, sourceText: '' });

  // 选中文本后的操作回调：发送消息
  const handleSelectionSendMessage = useCallback((content: string) => {
    if (isReadOnlySession) return;
    store.getState().sendMessage(content);
  }, [isReadOnlySession, store]);

  // 选中文本后的操作回调：解释（打开 popover）
  const handleSelectionExplain = useCallback((text: string) => {
    setExplainPopoverState({
      isVisible: true,
      sourceText: text,
    });
  }, []);

  // 关闭解释 popover
  const handleExplainPopoverClose = useCallback(() => {
    setExplainPopoverState({ isVisible: false, sourceText: '' });
  }, []);

  // 选中文本后的操作回调：翻译（打开 popover）
  const handleSelectionTranslate = useCallback((text: string) => {
    setTranslationPopoverState({
      isVisible: true,
      sourceText: text,
      contextBefore: textSelection.contextBefore,
      contextAfter: textSelection.contextAfter,
    });
  }, [textSelection.contextBefore, textSelection.contextAfter]);

  // 关闭翻译 popover
  const handleTranslationPopoverClose = useCallback(() => {
    setTranslationPopoverState({ isVisible: false, sourceText: '', contextBefore: '', contextAfter: '' });
  }, []);

  // An independent chat window can be showing a different session from the main page.
  const handleSelectionAddToChat = useCallback((text: string) => {
    appendToChatDraft(store.getState(), text);
  }, [store]);

  // P0 选区即上下文：划选消息文本 → 结构化 contextRef（替换 SelectionToolbar 的旧预填入口）
  const handleSelectionAddAsContext = useCallback((text: string) => {
    if (!message) return;
    const state = store.getState();
    void selectionToChat({
      text,
      targetSessionId: state.sessionId,
      source: {
        kind: 'message',
        messageId: message.id,
        title: state.title || undefined,
      },
    });
  }, [message, store]);

  // 选中文本后的操作回调：划词制卡
  const handleSelectionMakeCards = useCallback((text: string) => {
    if (!message) return;
    const state = store.getState();
    void generateCardsFromSelection({
      selectedText: text,
      sessionId: state.sessionId,
      selections: getMessageSelections(state, message.id),
      contextBefore: textSelection.contextBefore,
      contextAfter: textSelection.contextAfter,
      t,
    });
  }, [message, store, textSelection.contextBefore, textSelection.contextAfter, t]);
  
  // 🧮 Token 汇总：多变体判断不依赖并行视图开关（但重新生成版本序列按当前激活版本统计）
  const hasMultipleVariants = variants.length > 1 && !isVersioned;
  // 🔧 性能：memo 聚合结果，保持 usage 对象引用稳定，让 TokenUsageDisplay 的 memo 生效
  const aggregatedUsage = useMemo(
    () => (hasMultipleVariants ? aggregateVariantUsage(variants) : undefined),
    [hasMultipleVariants, variants]
  );
  const singleVariantDisplay = useMemo(
    () => resolveSingleVariantDisplayMeta(message, variants),
    [message, variants]
  );
  const singleVariantUsage = singleVariantDisplay.resolvedUsage;
  const singleVariantModelId = singleVariantDisplay.resolvedModelId;

  // Keep Markdown whitespace and never substitute reasoning or raw tool data.
  const extractMessageContent = useCallback(
    () => extractMessageContentFromBlocks(getDisplayBlocks()),
    [getDisplayBlocks],
  );

  const assistantBlocks = useMemo(() => {
    if (isUser) return [] as BlockSegmentMeta[];
    return segmentMetas;
  }, [segmentMetas, isUser]);

  const hasBody = segmentMetas.some(block => block.type === 'content' && !block.isEmpty);
  const hasConsumableAssistantContent = !isUser && hasBody;

  const assistantFailureDetails = useMemo(() => {
    if (isUser) return null;

    const metaError = message?._meta?.terminalError?.trim();
    if (metaError) return metaError;

    const variantError = activeVariant?.error?.trim();
    if (variantError) return variantError;

    const blockError = assistantBlocks.find((block) => block.error)?.error;
    return blockError || null;
  }, [activeVariant?.error, assistantBlocks, isUser, message?._meta?.terminalError]);

  const hasAbortedBlockSelector = useCallback(
    (s: ChatStore) =>
      !isUser &&
      displayBlockIds.some((blockId) => s.blocks.get(blockId)?.aborted === true),
    [displayBlockIds, isUser]
  );
  const hasAbortedBlock = useStore(store, hasAbortedBlockSelector);

  const isManuallyStoppedTurn = useMemo(() => {
    if (isUser || isStreamingThisMessage || hasActiveBlock) return false;
    if (isVersioned && activeVariant) {
      if (activeVariant.status === 'cancelled') return true;
      if (hasAbortedBlock) return true;
      return assistantBlocks.some(
        (block) =>
          block.error === 'aborted' ||
          block.error === 'Stream cancelled before tool execution' ||
          block.error === 'Stream cancelled'
      );
    }
    if (message?._meta?.stoppedByUser) return true;
    if (activeVariant?.status === 'cancelled') return true;
    if (hasAbortedBlock) return true;
    return assistantBlocks.some(
      (block) =>
        block.error === 'aborted' ||
        block.error === 'Stream cancelled before tool execution' ||
        block.error === 'Stream cancelled'
    );
  }, [
    activeVariant,
    assistantBlocks,
    hasAbortedBlock,
    hasActiveBlock,
    isUser,
    isVersioned,
    message?._meta?.stoppedByUser,
    isStreamingThisMessage,
  ]);

  const hasAssistantFailure = useMemo(() => {
    if (isUser || isMultiVariant) return false;
    if (message?._meta?.terminalError) return true;
    if (isManuallyStoppedTurn) return false;
    return assistantBlocks.some((block) => block.status === 'error');
  }, [assistantBlocks, isManuallyStoppedTurn, isMultiVariant, isUser, message?._meta?.terminalError]);

  const hasZeroOutputFailure = useMemo(() => {
    if (isUser || isMultiVariant) return false;
    return hasAssistantFailure && !hasConsumableAssistantContent;
  }, [hasAssistantFailure, hasConsumableAssistantContent, isMultiVariant, isUser]);

  const isFailedOrEmptyAssistantTurn = useMemo(() => {
    if (isUser || isMultiVariant) return false;
    if (hasZeroOutputFailure || hasAssistantFailure) return true;
    const isSettled = !isStreamingThisMessage && !hasActiveBlock;
    return isSettled && !isManuallyStoppedTurn && !hasConsumableAssistantContent;
  }, [
    hasAssistantFailure,
    hasActiveBlock,
    hasConsumableAssistantContent,
    hasZeroOutputFailure,
    isManuallyStoppedTurn,
    isMultiVariant,
    isUser,
    isStreamingThisMessage,
  ]);

  const shouldHideLatestAssistantFooter = !isUser && (
    isStreamingThisMessage || hasActiveBlock || (!isMultiVariant && activeVariant?.status === 'streaming')
  );
  const showAssistantFooterAlways = !isUser && isLatest && !shouldHideLatestAssistantFooter;
  const isTruncatedResponse = useMemo(() => {
    if (isUser || isMultiVariant || isReadOnlySession || isLocked || isWaitingForContent || hasZeroOutputFailure || !hasConsumableAssistantContent) {
      return false;
    }
    const meta = message?._meta as Record<string, unknown> | undefined;
    const finishReason = typeof meta?.finishReason === 'string'
      ? meta.finishReason
      : typeof meta?.finish_reason === 'string'
        ? meta.finish_reason
        : undefined;
    const contentText = getDisplayBlocks()
      .filter((block) => block.type === 'content')
      .map((block) => block.content || '')
      .join('\n');
    return isLikelyTruncatedAssistantMessage({
      status: activeVariant?.status,
      finishReason,
      truncated: meta?.truncated === true,
      content: contentText,
      hasStreamingBlocks: hasActiveBlock,
    });
  }, [
    isUser,
    isMultiVariant,
    isReadOnlySession,
    isLocked,
    isWaitingForContent,
    hasZeroOutputFailure,
    hasConsumableAssistantContent,
    message,
    activeVariant?.status,
    getDisplayBlocks,
    hasActiveBlock,
  ]);
  const hasPartialStreamInterruption = useMemo(() => {
    if (isUser || isMultiVariant || isManuallyStoppedTurn || !hasConsumableAssistantContent) {
      return false;
    }
    if (activeVariant?.status === 'error' || activeVariant?.status === 'interrupted') {
      return true;
    }
    if (
      assistantBlocks.some(
        (block) =>
          (block.type === 'content' || block.type === 'thinking') &&
          block.status === 'error'
      )
    ) {
      return true;
    }
    if (isVersioned && activeVariant) {
      return false;
    }
    return Boolean(message?._meta?.terminalError?.trim());
  }, [
    activeVariant,
    assistantBlocks,
    hasConsumableAssistantContent,
    isManuallyStoppedTurn,
    isMultiVariant,
    isUser,
    isVersioned,
    message?._meta?.terminalError,
  ]);

  const isStoppedResumable =
    !isUser &&
    !isMultiVariant &&
    !isReadOnlySession &&
    !isLocked &&
    !isWaitingForContent &&
    !hasActiveBlock &&
    isManuallyStoppedTurn &&
    hasConsumableAssistantContent;
  const isInterruptedResumable =
    !isUser &&
    !isMultiVariant &&
    !isReadOnlySession &&
    !isLocked &&
    !isWaitingForContent &&
    !hasActiveBlock &&
    hasPartialStreamInterruption;
  const showContinueGenerationBanner =
    isTruncatedResponse || isStoppedResumable || isInterruptedResumable;
  // ≥768 触屏平板无 hover：coarse 指针下与小屏一样常显，避免历史消息操作（复制/重试/编辑/删除）不可达
  // 注：|| 优先级高于 ?:，等价于 (showAssistantFooterAlways || isCoarsePointer) ? ...，且保留桌面端 fine 指针的 hover 显隐契约
  const assistantFooterClassName = showAssistantFooterAlways || isCoarsePointer
    ? 'mt-3'
    : 'mt-3 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 transition-opacity';

  // 🆕 从内容中提取笔记标题（复用 messageItemUtils，剥离所有级别 # 前缀与 XML 标签）
  const extractNoteTitle = useCallback(
    (content: string): string => extractNoteTitleFromContent(content, locale),
    [locale],
  );

  const canUseBody = showActions && hasBody && !shouldHideLatestAssistantFooter;
  const canUseAnswer = !isUser && canUseBody;
  const handleCopy = useCallback(async () => {
    const text = extractMessageContent();
    if (!text) throw new Error(t('messageItem.actions.emptyContent'));
    await copyTextToClipboard(text);
  }, [extractMessageContent, t]);

  const { reading, toggleReading } = useMessageReading(
    canUseAnswer && !isMultiVariant ? extractMessageContent : undefined,
    activeVariant?.id,
  );

  const [isRetryingAllVariants, setIsRetryingAllVariants] = useState(false);
  const [isDeletingMultiMessage, setIsDeletingMultiMessage] = useState(false);
  const [isRetryingFailure, setIsRetryingFailure] = useState(false);

  const handleRetryAllVariantsInline = useCallback(async () => {
    if (!retryAllVariants || isReadOnlySession || isLocked || hasUnfinishedVariant || isRetryingAllVariants) return;
    setIsRetryingAllVariants(true);
    try {
      await retryAllVariants();
    } catch (error: unknown) {
      console.error('[MessageItem] Retry all variants failed:', error);
    } finally {
      setIsRetryingAllVariants(false);
    }
  }, [retryAllVariants, isReadOnlySession, isLocked, hasUnfinishedVariant, isRetryingAllVariants]);

  const handleDeleteMultiMessage = useCallback(async () => {
    if (!canDelete || isDeletingMultiMessage || store.getState().messageOperationLock) return;
    setIsDeletingMultiMessage(true);
    try {
      await store.getState().deleteMessage(messageId);
      if (!store.getState().messageMap.has(messageId)) {
        showGlobalNotification('success', t('messageItem.actions.deleteSuccess'));
      }
    } catch (error: unknown) {
      // The store already reports the failed backend write.
      console.error('[MessageItem] Delete multi-variant message failed:', error);
    } finally {
      setIsDeletingMultiMessage(false);
    }
  }, [canDelete, isDeletingMultiMessage, store, messageId, t]);

  // 🔧 P1-4: 重试破坏性确认改为内联确认条（替代 window.confirm，禁模态）
  // 确认的是这组消息本身。同样的条数不代表影响范围未变。
  const [retryConfirmIds, setRetryConfirmIds] = useState<string[] | null>(null);
  const retryConfirmCount = retryConfirmIds?.length ?? null;

  const [retryWithModel, setRetryWithModel] = useState(false);
  const openRetryPicker = useCallback((confirmed = false) => {
    const state = store.getState();
    const index = state.messageOrder.indexOf(messageId);
    if (index < 0 || isReadOnlySession || isLocked) return;
    const followingIds = state.messageOrder.slice(index + 1);
    if (followingIds.length && (!confirmed || !sameMessageIds(followingIds, retryConfirmIds))) {
      setRetryWithModel(true);
      setRetryConfirmIds(followingIds);
      return;
    }
    setRetryConfirmIds(null);
    state.setModelRetryTarget(messageId, followingIds);
    state.setPanelState('model', true);
  }, [store, messageId, isReadOnlySession, isLocked, retryConfirmIds]);

  // 真正执行重试（确认后 / 无后续消息时直接调用）
  const performRetry = useCallback(async () => {
    if (isReadOnlySession || isLocked) return;
    const { messageOrder } = store.getState();
    const index = messageOrder.indexOf(messageId);
    if (index < 0) return;
    const followingIds = messageOrder.slice(index + 1);
    if (followingIds.length && !sameMessageIds(followingIds, retryConfirmIds)) {
      setRetryConfirmIds(followingIds);
      return;
    }
    setRetryConfirmIds(null);
    try {
      await store.getState().retryMessage(messageId);
      logChatV2('message', 'ui', 'handleRetry_completed', {
        messageId,
      }, 'success', { messageId });
    } catch (error: unknown) {
      logChatV2('message', 'ui', 'handleRetry_error', {
        messageId,
        error: getErrorMessage(error),
      }, 'error', { messageId });
      console.error('[MessageItem] Retry failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.retryFailed'));
    }
  }, [isReadOnlySession, isLocked, messageId, retryConfirmIds, store, t]);

  // 重试入口：有后续消息将被删除时先展开内联确认条，否则直接重试
  const handleRetry = useCallback(async () => {
    if (!message || isReadOnlySession || isLocked) {
      logChatV2('message', 'ui', 'handleRetry_blocked', {
        messageId,
        reason: !message ? 'message=null' : isReadOnlySession ? 'readOnlySession=true' : 'isLocked=true',
        isLocked,
      }, 'warning', { messageId });
      return;
    }

    // 🔧 L-015: 重试会删除后续消息，需用户确认（内联确认条，非阻塞）
    const currentState = store.getState();
    const msgIndex = currentState.messageOrder.indexOf(messageId);
    const subsequentCount = msgIndex >= 0 ? currentState.messageOrder.length - msgIndex - 1 : 0;

    if (subsequentCount > 0) {
      setRetryWithModel(false);
      setRetryConfirmIds(currentState.messageOrder.slice(msgIndex + 1));
      return;
    }

    await performRetry();
  }, [message, messageId, isReadOnlySession, isLocked, store, performRetry]);

  const handleRetryConfirmCancel = useCallback(() => {
    logChatV2('message', 'ui', 'handleRetry_cancelled_by_user', {
      messageId,
      subsequentCount: retryConfirmCount,
    }, 'info', { messageId });
    setRetryConfirmIds(null);
  }, [messageId, retryConfirmCount]);

  // 会话进入锁定态（如另一条消息开始流式）时自动收起确认条，避免过期确认
  useEffect(() => {
    if (isLocked) setRetryConfirmIds(null);
  }, [isLocked]);

  const handleRetryFromFailureBar = useCallback(async () => {
    if (isReadOnlySession || isRetryingFailure || isLocked) return;
    setIsRetryingFailure(true);
    try {
      await handleRetry();
    } finally {
      setIsRetryingFailure(false);
    }
  }, [handleRetry, isReadOnlySession, isLocked, isRetryingFailure]);

  useEffect(() => {
    if (!longPressEnabled) {
      cancelLongPress();
      setTouchBarOpen(false);
    }
  }, [longPressEnabled, cancelLongPress]);
  
  // 🔧 上下文引用预览回调
  // 发射事件让上层组件（ChatContainer/ChatV2Page）处理跳转到 Learning Hub
  const handleContextRefPreview = useCallback((ref: ContextRef) => {
    // 发射自定义事件，携带 ContextRef 信息
    // 事件将被 ChatContainer 或 App 层监听并处理跳转
    dispatchContextRefPreview(ref, message?._meta?.contextSnapshot?.pathMap, {
      ...resolveChatPreviewSource(messageRootRef.current),
      sourceSessionId: storeSessionId,
      sourceMessageId: messageId,
    });
  }, [message, messageId, storeSessionId]);
  
  // 🆕 从上下文引用获取图片预览（新架构：消息只存引用，图片从 VFS 动态获取）
  const [imagePreviewLimit, setImagePreviewLimit] = useState(CONTEXT_REFS_VISIBLE_COUNT);
  const requestAllImagePreviews = useCallback(() => setImagePreviewLimit(Infinity), []);
  const { imagePreviews, isLoading: isLoadingImages, unloadedImageCount } = useImagePreviewsFromRefs(
    isUser ? message?._meta?.contextSnapshot : undefined,
    imagePreviewLimit,
    message?.attachments,
  );
  
  // 🆕 从上下文引用获取文件预览（新架构：消息只存引用，文件从 VFS 动态获取）
  const { filePreviews, isLoading: isLoadingFiles } = useFilePreviewsFromRefs(
    isUser ? message?._meta?.contextSnapshot : undefined,
    message?.attachments,
  );
  
  // ★ 统一使用 VFS 引用模式（直接使用完整的 ImagePreview 对象）
  // 不再需要映射，因为 ContextRefsDisplay 现在接收完整的 ImagePreview 类型

  // Legacy content blocks are consecutive pieces of the same question. Keep
  // their exact whitespace and order without including tools or reasoning.
  const readQuestion = useCallback(() => store.getState().getMessageBlocks(messageId)
    .filter(block => block.type === 'content' && block.messageId === messageId)
    .map(block => block.content ?? '').join(''), [store, messageId]);

  const handleEdit = useCallback(() => {
    if (!canEdit || pendingEdit.current) return;
    const original = readQuestion();
    setEdit({ original, value: original, confirmed: null });
    logChatV2('message', 'ui', 'handleEdit_started', {
      messageId, originalTextLength: original.length,
    }, 'success', { messageId });
  }, [canEdit, messageId, readQuestion]);

  const submitEdit = useCallback(async (draft: QuestionEdit, action: 'edit' | 'resend' | 'branch') => {
    const state = store.getState();
    const index = state.messageOrder.indexOf(messageId);
    if (!canEdit || pendingEdit.current || index < 0 || state.messageOperationLock ||
        state.sessionId !== storeSessionId || state.sessionStatus !== 'idle' ||
        state.getSendSignal?.().aborted || !state.canEdit(messageId)) return;
    if (!draft.value.trim()) {
      showGlobalNotification('error', t('messageItem.actions.emptyContent'));
      return;
    }
    if (readQuestion() !== draft.original) {
      showGlobalNotification('error', t('compaction.reason.staleLineage'));
      return;
    }

    // Only the exact ordered suffix shown in the prompt has been confirmed.
    const following = state.messageOrder.slice(index + 1);
    if (action !== 'branch' && (following.length || draft.confirmed) &&
        !sameMessageIds(following, draft.confirmed)) {
      setEdit({ ...draft, confirmed: following.length ? following : null });
      return;
    }

    pendingEdit.current = draft;
    setEdit(null);
    const restoreDraft = () => {
      if (pendingEdit.current === draft && store.getState().messageMap.get(messageId) === message) {
        setEdit({ ...draft, confirmed: null });
      }
    };
    try {
      if (action === 'branch') {
        const branch = await branchSessionFromMessage(store, messageId);
        setPendingBranchContinuation(branch.id, { type: 'resend_last_edited', content: draft.value });
        showGlobalNotification('success', t('messageItem.actions.branchSuccess'));
      } else {
        const original = state.getMessageBlocks(messageId).find(block => block.type === 'content');
        logChatV2('message', 'ui', 'handleConfirmEdit_submitted', {
          messageId, newContentLength: draft.value.length, originalContentLength: draft.original.length,
        }, 'info', { messageId });
        await state.editAndResend(messageId, draft.value);
        // Stop before admission restores the original block. A successful
        // resend replaces it even if the submitted text is identical.
        if (action === 'edit' && original && store.getState().blocks.get(original.id) === original) {
          restoreDraft();
        }
      }
    } catch (error) {
      if (pendingEdit.current !== draft) return;
      // The edit adapter reports admission failures, including automatic branch replays.
      if (action === 'branch') {
        showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.branchFailed'));
      }
      if (action !== 'resend') restoreDraft();
    } finally {
      if (pendingEdit.current === draft) pendingEdit.current = null;
    }
  }, [canEdit, message, messageId, readQuestion, store, storeSessionId, t]);

  const handleResend = useCallback(async () => {
    const original = readQuestion();
    await submitEdit({ original, value: original, confirmed: null }, 'resend');
  }, [readQuestion, submitEdit]);

  // 删除消息
  const handleDelete = useCallback(async () => {
    if (!canDelete) return;
    try {
      await store.getState().deleteMessage(messageId);
      showGlobalNotification('success', t('messageItem.actions.deleteSuccess'));
    } catch (error: unknown) {
      console.error('[MessageItem] Delete failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.deleteFailed'));
    }
  }, [canDelete, messageId, store, t]);

  // 🔧 P0 修复：继续执行——优先调用后端 continue_message（同消息内继续），失败时 fallback 到 sendMessage
  const handleContinue = useCallback(async (variantId?: string) => {
    if (isReadOnlySession || isLocked) {
      // 使用 getState() 获取实时状态用于日志，避免将 sessionStatus/hasActiveBlock 加入依赖数组
      const s = store.getState();
      console.warn('[MessageItem] handleContinue blocked: isLocked=true', {
        sessionStatus: s.sessionStatus,
        activeBlockIds: Array.from(s.activeBlockIds).slice(0, 5),
        messageId,
      });
      return;
    }
    try {
      await store.getState().continueMessage(messageId, variantId ?? activeVariant?.id);
    } catch (error: unknown) {
      console.error('[MessageItem] Continue failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.continueFailed'));
      // A card's tool-limit button retires only after a successful continuation.
      if (variantId) throw error;
    }
  }, [isReadOnlySession, isLocked, store, messageId, activeVariant?.id, t]);

  // 🆕 保存为 VFS 笔记：先让用户选目录（复用 Finder 的 FolderPickerDialog），
  // 写入成功后 toast 带「打开笔记」动作，不再是只给个 toast 的无落点保存
  const saveAsNoteFlow = useSaveAsNoteFlow({ openSource: 'chat-message' });
  const startSaveAsNote = saveAsNoteFlow.start;
  const handleSaveAsNote = useCallback(async () => {
    if (!message) return;
    const text = extractMessageContent();
    if (!text) {
      showGlobalNotification('error', t('messageItem.actions.noContentToExport'));
      return;
    }
    const state = store.getState();
    const [
      { chatCitationsToNoteMarkdown },
      { buildPdfRefHref },
      { createCitationPattern, resolveCitationTypeAlias },
      { extractSourcesFromMessageBlocks, resolveCitationSource },
      selectionLinks,
    ] = await Promise.all([
      import('@/features/notes/noteOrigin'),
      import('@/components/crepe/plugins/pdfRef/protocol'),
      import('../utils/citationParser'),
      import('./panels/sourceAdapter'),
      selectionLinksForNote(getMessageSelections(state, messageId)),
    ]);
    const displayBlocks = getDisplayBlocks();
    const extractedBundle = extractSourcesFromMessageBlocks(displayBlocks);
    const sourceBundle =
      extractedBundle && extractedBundle.total > 0
        ? extractedBundle
        : (inheritedSourceBundle && inheritedSourceBundle.total > 0 ? inheritedSourceBundle : null);
    const resolveNoteCitation = (typeText: string, index: number) => {
      if (!sourceBundle) return null;
      const mappedType = typeText ? resolveCitationTypeAlias(typeText) : undefined;
      const item =
        (mappedType ? resolveCitationSource(sourceBundle, mappedType, index) : null)
        ?? resolveCitationSource(sourceBundle, 'rag', index)
        ?? resolveCitationSource(sourceBundle, 'web_search', index)
        ?? resolveCitationSource(sourceBundle, 'multimodal', index)
        ?? resolveCitationSource(sourceBundle, 'memory', index);
      if (!item) return null;
      return {
        title: item.title,
        url: item.link || item.raw?.url,
        resourceId: item.resourceId,
        pageIndex: item.pageIndex ?? item.multimodal?.pageIndex,
        resourceType: item.resourceType,
      };
    };
    const title = extractNoteTitle(text);
    // 保留原始小标题，确认新笔记标题后才能判断正文首行是否重复。
    const content = chatCitationsToNoteMarkdown(
      text,
      (page) => t('messageItem.actions.notePageRef', { defaultValue: '第 {{page}} 页', page }),
      {
        buildPdfRefHref,
        createCitationPattern,
        resolveCitation: sourceBundle ? resolveNoteCitation : undefined,
        referencesHeading: t('messageItem.actions.noteSourcesHeading', { defaultValue: '参考来源' }),
      },
    );
    const pdfRefs = [...text.matchAll(/\[PDF@([a-zA-Z0-9_-]+):\s*(\d+)(?:[-,]\d+)*\]/gi)];
    const existingRefs = new Set([...content.matchAll(/pdfref:\/\/[^)]+/g)].map(([href]) => href));
    const backlinks = [...new Map(pdfRefs.map(([, id, page]) => [`${id}:${page}`, { id: id!, page: Number(page) }])).values()]
      .filter(({ id, page }) => !existingRefs.has(buildPdfRefHref(id, page)))
      .map(({ id, page }) => {
        const link = `[${t('messageItem.actions.notePageRef', { defaultValue: '第 {{page}} 页', page })}](${buildPdfRefHref(id, page)})`;
        return `> ${t('messageItem.actions.noteSourceBacklink', { defaultValue: '原文溯源：{{link}}', link, interpolation: { escapeValue: false } })}`;
      });
    const linkedContent = backlinks.length ? `${content.trimEnd()}\n\n${backlinks.join('\n')}` : content;
    const noteContent = selectionLinks.length
      ? `${linkedContent.trimEnd()}\n\n### ${t('studyScope.selectionSources')}\n\n${selectionLinks.join('\n')}`
      : linkedContent;
    // 来源：这条消息所在的对话——笔记属性面板可一键回到这条消息
    startSaveAsNote({
      content: noteContent,
      title,
      suggestedTitle: suggestChatNoteTitle(title, state.title),
      origin: { kind: 'chat', sessionId: state.sessionId, messageId, title: state.title || undefined },
    });
  }, [message, extractMessageContent, extractNoteTitle, getDisplayBlocks, inheritedSourceBundle, startSaveAsNote, t, store, messageId]);

  // 划词「保存为笔记」：走同一套目录选择 + 打开笔记
  const handleSelectionSaveAsNote = useCallback((text: string) => {
    const state = store.getState();
    startSaveAsNote({
      content: text,
      suggestedTitle: suggestChatNoteTitle(deriveNoteTitle(text), state.title),
      origin: { kind: 'chat', sessionId: state.sessionId, messageId, title: state.title || undefined },
    });
  }, [startSaveAsNote, store, messageId]);

  // 🆕 整条 AI 回复快捷沉淀：存为闪卡（复用 selectionCardGeneration / CardForge 管线）
  const handleMakeCards = useCallback(async () => {
    if (!message) return;
    const text = extractMessageContent();
    if (!text) {
      showGlobalNotification('error', t('messageItem.actions.noContentToExport'));
      return;
    }
    const state = store.getState();
    await generateCardsFromSelection({
      selectedText: text,
      sessionId: state.sessionId,
      selections: getMessageSelections(state, message.id),
      t,
    });
  }, [message, extractMessageContent, store, t]);

  // 🆕 整条 AI 回复快捷沉淀：创建待办（写入默认收件箱并支持跳转查看）
  const handleCreateTodo = useCallback(async () => {
    if (!message) return;
    const text = extractMessageContent();
    if (!text) {
      showGlobalNotification('error', t('messageItem.actions.noContentToExport'));
      return;
    }
    const title = extractNoteTitle(text);
    const description = text.length > 1200 ? `${text.slice(0, 1200)}…` : text;
    try {
      const { useTodoStore, ensureInbox, openTodoItem } = await import('@/features/todo');
      const todoState = useTodoStore.getState();
      let targetListId =
        todoState.lists.find((list) => list.isDefault)?.id ?? todoState.lists[0]?.id;
      if (!targetListId) {
        const inbox = await ensureInbox(t('todo:views.inbox', { defaultValue: '收集箱' }));
        targetListId = inbox.id;
      }
      const created = await todoState.createItem({
        todoListId: targetListId,
        title,
        description,
      });
      showGlobalNotification(
        'success',
        t('messageItem.actions.createTodoSuccess', { defaultValue: '已添加到待办' }),
        undefined,
        {
          action: {
            label: t('messageItem.actions.openTodo', { defaultValue: '查看待办' }),
            onClick: () => {
              void openTodoItem(created.id);
            },
          },
          borderTone: 'neutral',
        },
      );
    } catch (error: unknown) {
      console.error('[MessageItem] Create todo failed:', error);
      showGlobalNotification(
        'error',
        getErrorMessage(error),
        t('messageItem.actions.createTodoFailed', { defaultValue: '创建待办失败' }),
      );
    }
  }, [message, extractMessageContent, extractNoteTitle, t]);

  // 🆕 会话分支：从此消息处创建新会话（统一走 store.branchSession，见 branchFromMessage）
  const isBranchingRef = useRef(false);
  const handleBranch = useCallback(async () => {
    if (isBranchingRef.current || isReadOnlySession || isLocked || !message) return;
    isBranchingRef.current = true;
    try {
      await branchSessionFromMessage(store, messageId);
      showGlobalNotification('success', t('messageItem.actions.branchSuccess'));
    } catch (error: unknown) {
      console.error('[MessageItem] Branch session failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.branchFailed'));
    } finally {
      isBranchingRef.current = false;
    }
  }, [isReadOnlySession, isLocked, message, store, messageId, t]);

  // 🆕 导出为 Markdown 文件（入口：MessageActions 更多菜单）
  const handleExportMarkdown = useCallback(async () => {
    if (!message) return;
    const text = extractMessageContent();
    if (!text) {
      showGlobalNotification('error', t('messageItem.actions.noContentToExport'));
      return;
    }
    const defaultFileName = markdownFileName(extractNoteTitle(text));
    try {
      const result = await fileManager.saveTextFile({
        content: text,
        title: t('messageItem.actions.exportMarkdown'),
        defaultFileName,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (result.canceled) return;
      if (!result.path?.trim()) throw new Error(t('browser.exportNoPath'));
      const shell = readShellPlatform();
      if (isWebUiShell() || (shell?.kind === 'mobile' && shell.os !== 'android')) {
        showGlobalNotification('info', t('browser.exportDownload', { path: result.path }));
        return;
      }
      showGlobalNotification('success', t('messageItem.actions.exportMarkdownSuccess'));
    } catch (error: unknown) {
      console.error('[MessageItem] Export markdown failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.exportMarkdownFailed'));
    }
  }, [message, extractMessageContent, extractNoteTitle, t]);

  // 🆕 打开笔记（笔记工具预览点击时触发，在右侧 DSTU 面板中打开）
  const handleOpenNote = useCallback((noteId: string) => {
    // 发送 DSTU 导航事件，在学习资源侧边栏中打开笔记
    window.dispatchEvent(new CustomEvent('DSTU_OPEN_NOTE', { 
      detail: { noteId, source: 'note_tool_preview' } 
    }));
  }, []);

  const performBranchRetry = useCallback(async () => {
    if (isReadOnlySession || isLocked || !message || isBranchingRef.current) return;
    isBranchingRef.current = true;
    setRetryConfirmIds(null);
    try {
      const branchedSession = await branchSessionFromMessage(store, messageId);
      setPendingBranchContinuation(branchedSession.id, { type: 'regenerate_last' });
      showGlobalNotification('success', t('messageItem.actions.branchSuccess'));
    } catch (error: unknown) {
      console.error('[MessageItem] Branch retry failed:', error);
      showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.branchFailed'));
    } finally {
      isBranchingRef.current = false;
    }
  }, [isReadOnlySession, isLocked, message, store, messageId, t]);

  // 消息不存在
  if (!message) {
    return null;
  }

  // Super 会话收件箱投递消息（_meta.inboundOrigin）：渲染为系统事件卡片而非用户气泡，
  // 不提供编辑/重发（guards.canEdit 同样拒绝）
  if (isInboundUserMessage(message)) {
    return (
      <div className={cn('group relative px-4 py-2 md:px-8', isFirst && 'pt-6', className)}>
        <ThreadContentShell width="thread">
          <SuperInboxEventMessage store={store} messageId={messageId} />
        </ThreadContentShell>
      </div>
    );
  }

  // 共享检索属于整条回答。移动端走独立布局，删至一版后仍需保留来源入口。
  const sharedSources = !isUser && (hasSharedContextSources(message) || sharedBlockIds(message.sharedContext).length > 0) && (
    <SourcePanelV2
      store={store}
      messageId={messageId}
      sharedContext={message.sharedContext}
      className="mt-3 text-left"
    />
  );

  return (
    <MessageSearchProvider query={searchHighlightVisible || isActiveSearchMatch ? searchQuery : ''}>
      <div
      ref={messageRootRef}
      // P0-2: 移动端长按呼出内联操作条（桌面路径 longPressBind 为空对象，零监听）
      {...longPressBind}
      className={cn(
        // 与 InputBar/MessageList 空态/scroll 按钮共享 px-4 md:px-8，避免左右不对齐
        // P0-3: relative = SelectionToolbar 的 absolute 定位容器
        'group relative px-4 py-4 md:px-8',
        // 🔧 P0-B1: 接通 chat.css / chat-beautify.css 的
        // `.message.assistant .message-content` 排版选择器（此前 DOM 缺类名导致
        // Streamdown-inspired Typography 整段失效）
        'message',
        isUser ? 'user' : 'assistant',
        !isUser && 'bg-background',
        // 操作条展开期间抑制文字选择，避免误触拖选；关闭/进入编辑态自动复位
        touchBarOpen && 'select-none',
        // 第一条消息添加顶部间距
        isFirst && 'pt-6',
        className
      )}
    >
      {/* 📱 移动端多变体：使用垂直布局，不显示外层头像（卡片内已有） */}
      {isMobileMultiVariant ? (
        <ThreadContentShell className="group">
          {/* P0-2: 多变体内容同样包进 message-selectable-area 并挂载共享 ref，
              使选区工具栏（翻译/解释/复制）在移动端多变体下可用 */}
          <div className="min-w-0 message-content message-selectable-area" ref={messageContentRef}>
          {/* 多变体内容：居中显示，使用全宽 */}
          <ParallelVariantView
            store={store}
            messageId={messageId}
            variants={variants}
            activeVariantId={activeVariant?.id}
            onSwitchVariant={isReadOnlySession ? undefined : switchVariant}
            onCancelVariant={isReadOnlySession ? undefined : cancelVariant}
            onRetryVariant={isReadOnlySession ? undefined : retryVariant}
            onDeleteVariant={isReadOnlySession ? undefined : deleteVariant}
            onRetryAllVariants={isReadOnlySession ? undefined : retryAllVariants}
            onDeleteMessage={isReadOnlySession ? undefined : handleDeleteMultiMessage}
            onCopy={canUseBody ? handleCopy : undefined}
            isLocked={isLocked}
            onContinue={isReadOnlySession ? undefined : handleContinue}
            onBranchSession={isReadOnlySession ? undefined : handleBranch}
            onSaveAsNote={canUseAnswer ? handleSaveAsNote : undefined}
            onExportMarkdown={canUseAnswer ? handleExportMarkdown : undefined}
            messageTimestamp={message?.timestamp}
            aggregatedUsage={aggregatedUsage}
            hideMessageLevelActions={!showActions || !isSmallScreen}
          />
          {sharedSources}
          </div>
        </ThreadContentShell>
      ) : (
        /* 💻 桌面端/非多变体：消息内容布局 */
        <ThreadContentShell
          // 与输入栏 (InputBarUI: max-w-thread) 严格对齐
          width={isMultiVariant ? 'full' : 'thread'}
        >
          {/* 消息内容（message-content: 接通 assistant 阅读排版选择器） */}
          <div className="min-w-0 message-content message-selectable-area" ref={messageContentRef}>
            {/* 内联编辑模式 */}
            {isUser && edit ? (
              <MessageInlineEdit
                value={edit.value}
                onChange={value => setEdit({ ...edit, value, confirmed: null })}
                onConfirm={() => void submitEdit(edit, 'edit')}
                onCancel={() => {
                  focusAfterCancel.current = true;
                  setEdit(null);
                }}
                canSubmit={canEdit}
                confirmPrompt={edit.confirmed ? {
                  count: edit.confirmed.length,
                  onConfirm: () => void submitEdit(edit, 'edit'),
                  onBranchAndConfirm: store.getState().branchSession
                    ? () => void submitEdit(edit, 'branch') : undefined,
                  onCancel: () => setEdit({ ...edit, confirmed: null }),
                } : null}
              />
            ) : (
              <>
                {/* 多变体并行卡片视图 - 🚀 P0修复：由 BlockRendererWithStore 内部订阅 */}
                {!isUser && isMultiVariant ? (
                  <ParallelVariantView
                    store={store}
                    messageId={messageId}
                    variants={variants}
                    activeVariantId={activeVariant?.id}
                    onSwitchVariant={isReadOnlySession ? undefined : switchVariant}
                    onCancelVariant={isReadOnlySession ? undefined : cancelVariant}
                    onRetryVariant={isReadOnlySession ? undefined : retryVariant}
                    onDeleteVariant={isReadOnlySession ? undefined : deleteVariant}
                    onRetryAllVariants={isReadOnlySession ? undefined : retryAllVariants}
                    onDeleteMessage={isReadOnlySession ? undefined : handleDeleteMultiMessage}
                    onCopy={canUseBody ? handleCopy : undefined}
                    isLocked={isLocked}
                    onContinue={isReadOnlySession ? undefined : handleContinue}
                    onBranchSession={isReadOnlySession ? undefined : handleBranch}
                    onSaveAsNote={canUseAnswer ? handleSaveAsNote : undefined}
                    onExportMarkdown={canUseAnswer ? handleExportMarkdown : undefined}
                    messageTimestamp={message?.timestamp}
                    aggregatedUsage={aggregatedUsage}
                    hideMessageLevelActions={!showActions || !isSmallScreen}
                  />
                ) : (
                /* 单变体：正常块列表渲染 */
                <div className={cn(
                  'space-y-2',
                  isUser && 'flex flex-col items-end',
                  isUser && 'chat-message-user'
                )}>
                  {/* 🚀 P1 性能优化：分组渲染使用 BlockRendererWithStore 独立订阅 */}
                  {(() => {
                    if (isUser) {
                      // 🚀 用户消息：气泡容器 + 截断
                      const isSteered = message?._meta?.steered === true;
                      return (
                        <>
                          {isSteered && (
                            <div
                              className="flex items-center justify-end gap-1 mb-1.5 text-xs text-muted-foreground/70 select-none"
                              aria-label={t('queue.steeredBadge')}
                            >
                              <ArrowBendDownRight size={12} weight="regular" aria-hidden="true" />
                              <span>{t('queue.steeredBadge')}</span>
                            </div>
                          )}
                          <UserMessageBubble>
                            {displayBlockIds.map((blockId) => (
                              <BlockRendererWithStore
                                key={blockId}
                                store={store}
                                blockId={blockId}
                              />
                            ))}
                          </UserMessageBubble>
                        </>
                      );
                    }

                    // 助手消息：需要分组渲染（时间线块 vs 普通块）
                    // 🚀 用分段结构指纹做归组（流式性能：正文增长不重跑归组）
                    const blocks = segmentMetas;

                    // 🆕 等待首次响应：displayBlockIds 为空且正在流式生成
                    if (blocks.length === 0 && isStreamingThisMessage) {
                      // 🔧 重连中：显示重连文本（正文样式），而非"正在思考"
                      if (shouldShowReconnectInline && streamReconnectState) {
                        return (
                          <div className="chat-message-status">
                            <p className="m-0 chat-message-status__text">
                              <TextShimmer className="chat-message-status__text" duration={1.6} spread={3}>
                                {reconnectInlineText}
                              </TextShimmer>
                            </p>
                          </div>
                        );
                      }
                      // 首 token 前只显示轻量状态文案，避免用未知正文结构做骨架占位
                      return (
                        <div className="chat-fade-in">
                          <ThinkingIndicator />
                        </div>
                      );
                    }

                    // 中途停止生成且尚无内容块时，显示明确「已手动停止」提示，避免只剩空壳气泡
                    if (
                      blocks.length === 0 &&
                      !isStreamingThisMessage &&
                      !hasActiveBlock &&
                      !hasZeroOutputFailure &&
                      isManuallyStoppedTurn
                    ) {
                      return (
                        <div
                          className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-muted/40 px-2.5 py-0.5 text-xs text-muted-foreground"
                          role="status"
                          data-testid="chat-message-stopped"
                        >
                          {t('messageItem.stoppedByUser')}
                        </div>
                      );
                    }

                    // 收集分组信息：记录 blockId 和是否为时间线类型
                    type RenderSegment = {
                      type: 'timeline' | 'content';
                      blockIds: string[];  // 🚀 改为存储 blockIds
                      key: string;
                      // 🔧 P4修复：附加的流式空 content 块，需要单独渲染但不分割时间线
                      streamingEmptyBlockIds?: string[];
                    };

                    const segments: RenderSegment[] = [];
                    let currentTimelineBlockIds: string[] = [];
                    // 🔧 P4修复：收集流式空 content 块，附加到当前时间线 segment
                    let currentStreamingEmptyBlockIds: string[] = [];

                    for (const block of blocks) {
                      if (isTimelineBlockType(block.type) && !isStandaloneToolBlock(block)) {
                        // 时间线类型块，累积
                        currentTimelineBlockIds.push(block.id);
                      } else {
                        // 非时间线类型块
                        // 🔧 P2修复：如果是 content 块且内容为空或只有空白，视为时间线块的一部分
                        // 避免 LLM 在工具调用之间返回的空内容分隔时间线
                        // 🚀 流式性能：用指纹 isEmpty（标量）判定，正文内容不参与
                        const isEmptyContent = block.type === 'content' && block.isEmpty;
                        
                        // 🔧 P3修复：流式进行中的块（pending/running）即使内容为空也必须渲染
                        // 否则 BlockRenderer 不会挂载，无法订阅后续 chunk 更新
                        const isStreamingBlock = block.status === 'pending' || block.status === 'running';

                        if (isEmptyContent) {
                          if (isStreamingBlock) {
                            // 🔧 P4修复：流式空 content 块附加到时间线，不分割
                            currentStreamingEmptyBlockIds.push(block.id);
                          }
                          // 空 content 块不分隔时间线
                          continue;
                        }
                        // 1. 先把累积的时间线块作为一个段落
                        if (currentTimelineBlockIds.length > 0) {
                          segments.push({
                            type: 'timeline',
                            blockIds: currentTimelineBlockIds,
                            key: `timeline-${currentTimelineBlockIds[0]}`,
                            streamingEmptyBlockIds: currentStreamingEmptyBlockIds.length > 0 ? currentStreamingEmptyBlockIds : undefined,
                          });
                          currentTimelineBlockIds = [];
                          currentStreamingEmptyBlockIds = [];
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
                        streamingEmptyBlockIds: currentStreamingEmptyBlockIds.length > 0 ? currentStreamingEmptyBlockIds : undefined,
                      });
                    } else if (currentStreamingEmptyBlockIds.length > 0) {
                      // 🔧 P5修复：没有时间线块但有流式空 content 块时，直接作为 content segment 渲染
                      // 确保 BlockRendererWithStore 挂载，订阅后续 chunk 更新
                      for (const blockId of currentStreamingEmptyBlockIds) {
                        segments.push({
                          type: 'content',
                          blockIds: [blockId],
                          key: `streaming-content-${blockId}`,
                        });
                      }
                    }

                    // 渲染所有段落
                    return segments.map((segment, segmentIndex) => {
                      if (segment.type === 'timeline') {
                        const isLastSegmentInMessage = segmentIndex === segments.length - 1;
                        // 仅当该时间线是本消息最后一段且非只读会话时才允许展示内联「继续执行」，
                        // 防止继续生成产出后续内容后历史 tool_limit 块仍残留「继续执行」按钮。
                        const timelineOnContinue =
                          !isReadOnlySession && isLastSegmentInMessage ? handleContinue : undefined;
                        // 🔧 P0修复：使用 ActivityTimelineWithStore 响应式订阅块状态变化
                        return (
                          <React.Fragment key={segment.key}>
                            <ActivityTimelineWithStore
                              store={store}
                              blockIds={segment.blockIds}
                              onContinue={timelineOnContinue}
                              onOpenNote={handleOpenNote}
                            />
                            {/* 🔧 P4修复：渲染流式空 content 块（正常显示），BlockRenderer 内部订阅 chunk 更新 */}
                            {segment.streamingEmptyBlockIds?.map((blockId) => (
                              <BlockRendererWithStore
                                key={blockId}
                                store={store}
                                blockId={blockId}
                              />
                            ))}
                          </React.Fragment>
                        );
                      } else {
                        // 🚀 普通块使用 BlockRendererWithStore 独立订阅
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
                  {!isUser && !isMultiVariant && assistantBlocks.length > 0 && isManuallyStoppedTurn && !isStoppedResumable && (
                    <div
                      className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-muted/40 px-2.5 py-0.5 text-xs text-muted-foreground"
                      role="status"
                      data-testid="chat-message-stopped"
                    >
                      {t('messageItem.stoppedByUser')}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {/* 来源面板（仅助手消息且有来源时显示） */}
          {/* 🚀 P1 优化：不传 blocks，让 SourcePanelV2 自己订阅 */}
          {/* 单变体：使用 blocks 中的 citations */}
          {!isUser && !isMultiVariant && hasSources && (
            <div className="mt-3">
              <SourcePanelV2
                store={store}
                messageId={messageId}
                className="text-left"
              />
            </div>
          )}
          {sharedSources}

          {/* Assistant attachments are outputs. Never repeat the user's input snapshot below an answer. */}
          {((isUser && hasContextRefs(message._meta?.contextSnapshot)) || imagePreviews.length > 0 || filePreviews.length > 0 || isLoadingImages || isLoadingFiles) && (
            <div className={cn('mt-2 flex', isUser ? 'justify-end' : 'justify-start')}>
              <ContextRefsDisplay
                contextSnapshot={isUser ? message._meta?.contextSnapshot : undefined}
                mediaOwner={message._meta?.contextSnapshot?.userRefs ?? message.attachments}
                align={isUser ? 'end' : 'start'}
                onPreview={handleContextRefPreview}
                className="justify-end"
                compact
                imagePreviews={imagePreviews}
                filePreviews={filePreviews}
                isLoadingImages={isLoadingImages}
                isLoadingFiles={isLoadingFiles}
                unloadedImageCount={unloadedImageCount}
                onRequestAllImages={requestAllImagePreviews}
              />
            </div>
          )}

          {!isInlineEditing && !isWaitingForContent && shouldShowReconnectInline && streamReconnectState && (
            <div className="chat-message-status mt-2">
              <p className="m-0 chat-message-status__text">
                <TextShimmer className="chat-message-status__text" duration={1.6} spread={3}>
                  {reconnectInlineText}
                </TextShimmer>
              </p>
            </div>
          )}

          {showActions && !isReadOnlySession && !isInlineEditing && !isWaitingForContent && hasZeroOutputFailure && (
            <div className="mt-2">
              <div className="chat-message-failure">
                <p className="m-0 whitespace-pre-wrap break-words">
                  {assistantFailureDetails || t('messageItem.failure.genericError')}
                </p>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={handleRetryFromFailureBar}
                  disabled={isReadOnlySession || isLocked || isRetryingFailure}
                  className="text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                >
                  <ArrowCounterClockwise className={cn('w-4 h-4', isRetryingFailure && 'animate-spin motion-reduce:animate-none')} />
                  {t('messageItem.failure.retry')}
                </DsButton>
              </div>
            </div>
          )}

          {/* 🔧 P1-4: 重试破坏性操作的内联确认条（替代 window.confirm；无模态） */}
          {!isUser && retryConfirmCount !== null && (
            <div
              className={cn(
                'chat-fade-in mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5',
                'rounded-[var(--chat-radius-md,12px)] border border-border/60 bg-muted/40 px-3 py-2'
              )}
              role="alert"
              data-slot="message-retry-inline-confirm"
            >
              <span className="min-w-0 text-ui leading-relaxed text-foreground/85 [overflow-wrap:anywhere]">
                {t('messageItem.actions.retryDeleteConfirm', { count: retryConfirmCount })}
              </span>
              <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1 [&>button]:!h-auto [&>button]:min-h-8 [&>button]:max-w-full [&>button]:!whitespace-normal [&>button]:[overflow-wrap:anywhere] [@media(pointer:coarse)]:[&>button]:min-h-11">
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={handleRetryConfirmCancel}
                >
                  {t('common:actions.cancel')}
                </DsButton>
                {store.getState().branchSession && (
                  <DsButton
                    variant="secondary"
                    size="sm"
                    onClick={performBranchRetry}
                    disabled={isReadOnlySession || isLocked}
                    data-testid="retry-downstream-branch-button"
                  >
                    <GitBranch className="w-3.5 h-3.5" />
                    {t('messageItem.actions.branchAndRetry')}
                  </DsButton>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={retryWithModel ? () => openRetryPicker(true) : performRetry}
                  disabled={isReadOnlySession || isLocked}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  <ArrowCounterClockwise className="w-3.5 h-3.5" />
                  {t(retryWithModel ? 'messageItem.modelRetry.clickToRetry' : 'messageItem.actions.retryConfirmAction')}
                </DsButton>
              </div>
            </div>
          )}

          {!isUser && !isMultiVariant && !isReadOnlySession && !isLocked && showContinueGenerationBanner && (
            <div
              role={isInterruptedResumable ? 'alert' : 'status'}
              data-testid="chat-truncated-banner"
              className={cn(
                'mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs text-foreground',
                isInterruptedResumable
                  ? 'border-destructive/35 bg-destructive/10'
                  : 'border-warning/35 bg-warning/10'
              )}
            >
              <span
                data-testid={isStoppedResumable ? 'chat-message-stopped' : undefined}
                className="min-w-0 text-muted-foreground break-words"
                title={isInterruptedResumable && assistantFailureDetails ? assistantFailureDetails : undefined}
              >
                {isInterruptedResumable
                  ? t('messageItem.truncation.interruptedBanner')
                  : isStoppedResumable && !isTruncatedResponse
                    ? t('messageItem.truncation.stoppedBanner', {
                        defaultValue: '已手动停止',
                      })
                    : t('messageItem.truncation.banner')}
              </span>
              <DsButton
                variant="outline"
                size="sm"
                data-testid="chat-continue-generation"
                onClick={() => {
                  void handleContinue();
                }}
                className="shrink-0"
              >
                {t('messageItem.truncation.continue')}
              </DsButton>
            </div>
          )}

          {/* 首轮流式期间提前挂载无视觉预取器，确保流结束切回 idle 首帧即有记忆归因快照并触发流后强制刷新 */}
          {showActions && !isUser && !isReadOnlySession && (isWaitingForContent || shouldHideLatestAssistantFooter || isLocked) && (
            <MemoryKernelAttributionPill
              prefetchOnly
              messageId={messageId}
              sessionId={storeSessionId}
              variantId={activeVariant?.id}
              messageMeta={message?._meta as Record<string, unknown> | undefined}
              sessionMetadata={storeSessionMetadata}
              isFirstAssistantTurn={isFirstAssistantTurn}
            />
          )}

          {/* Token 统计 + 操作按钮（等待状态时隐藏） */}
          {/* 🔧 统一：多变体也在底部显示汇总 Token 统计 */}
          {/* Keep the version selector reachable even when the selected retry produced no text. */}
          {showActions && !isInlineEditing && !isWaitingForContent && (!hasZeroOutputFailure || isVersioned) && !shouldHideLatestAssistantFooter && (
            <div className={cn(
              isUser ? 'mt-3' : assistantFooterClassName,
              isMultiVariant && 'max-w-thread mx-auto',
            )}>
              {/* 第一行：移动端 = 时间(左) + 精简操作(右)；桌面端 = 模型名+操作按钮+时间(左) + Token(右) */}
              <div
                className={cn(
                  'flex flex-wrap items-center gap-x-1.5 gap-y-1',
                  isUser ? 'justify-end' : 'justify-between'
                )}
              >
                {/* 📱 移动端左侧：弱化元信息，只保留必要状态 */}
                {isSmallScreen && !isUser && (
                  <div className="flex flex-wrap items-center gap-1 min-w-0">
                    {message.timestamp && (
                      <span
                        className="flex h-7 items-center whitespace-nowrap text-caption leading-none text-muted-foreground/45"
                        title={new Date(message.timestamp).toLocaleString(locale)}
                      >
                        {formatMessageTime(message.timestamp)}
                      </span>
                    )}
                    {!isReadOnlySession && !isLocked && (
                      <MemoryKernelAttributionPill
                        compact
                        messageId={messageId}
                        sessionId={storeSessionId}
                        variantId={activeVariant?.id}
                        messageMeta={message?._meta as Record<string, unknown> | undefined}
                        sessionMetadata={storeSessionMetadata}
                        isFirstAssistantTurn={isFirstAssistantTurn}
                        skillAttribution={{
                          variantMeta: activeVariant?.meta as Record<string, unknown> | undefined,
                          sessionActiveSkillIds: storeActiveSkillIds,
                          sessionSkillStateJson: storeSkillStateJson,
                        }}
                      />
                    )}
                  </div>
                )}

                {/* 💻 桌面端左侧：首操作按钮 -ml-1.5 对齐正文左轴 + 模型名 + 合并归因胶囊 + 版本切换 + 时间（统一 28px 高与 >=12px 字号） */}
                {!isSmallScreen && (
                  <div className="flex min-h-7 flex-wrap items-center gap-x-1 gap-y-1 min-w-0">
                    {!isMultiVariant && !hasZeroOutputFailure && (
                      <MessageActions
                        className={!isUser ? '-ml-1.5' : undefined}
                        messageId={messageId}
                        sessionId={storeSessionId}
                        getMessageContent={extractMessageContent}
                        isUser={isUser}
                        isLocked={isLocked}
                        canEdit={canEdit}
                        canDelete={canDelete}
                        alwaysExpanded={showAssistantFooterAlways}
                        anchorCopyToEnd={isUser}
                        onCopy={canUseBody ? handleCopy : undefined}
                        onRetry={!isUser && !isMultiVariant && !isReadOnlySession ? handleRetry : undefined}
                        onResend={hasEditableText && hasBody && !editLocked ? handleResend : undefined}
                        onEdit={hasEditableText ? handleEdit : undefined}
                        onDelete={handleDelete}
                        onSaveAsNote={canUseAnswer ? handleSaveAsNote : undefined}
                        onMakeCards={canUseAnswer ? handleMakeCards : undefined}
                        onCreateTodo={canUseAnswer ? handleCreateTodo : undefined}
                        onExportMarkdown={canUseAnswer ? handleExportMarkdown : undefined}
                        onToggleReading={canUseAnswer ? toggleReading : undefined}
                        reading={reading}
                        onBranchSession={isReadOnlySession ? undefined : handleBranch}
                      />
                    )}
                    {!isUser && isMultiVariant && (
                      <div className="-ml-1.5 flex h-7 items-center gap-0.5">
                        <MessageCopyButton
                          className="h-7 w-7"
                          onCopy={canUseBody ? handleCopy : undefined}
                          source={activeVariant && { store, variant: activeVariant }}
                        />
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          className="h-7 w-7"
                          onClick={handleBranch}
                          disabled={isReadOnlySession || isLocked}
                          aria-label={t('messageItem.actions.branch')}
                          title={t('messageItem.actions.branch')}
                        >
                          <GitBranch className="w-4 h-4" />
                        </DsButton>
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          className="h-7 w-7"
                          onClick={handleRetryAllVariantsInline}
                          disabled={isReadOnlySession || isLocked || hasUnfinishedVariant || isRetryingAllVariants}
                          aria-label={t('variant.retryAll')}
                          title={t('variant.retryAll')}
                        >
                          <ArrowCounterClockwise className={cn('w-4 h-4', isRetryingAllVariants && 'animate-spin motion-reduce:animate-none')} />
                        </DsButton>
                        <ParallelMessageDeleteButton
                          className="h-7 w-7"
                          onDelete={handleDeleteMultiMessage}
                          disabled={!canDelete}
                          pending={isDeletingMultiMessage}
                        />
                      </div>
                    )}
                    {!isUser && !isMultiVariant && !hasZeroOutputFailure && singleVariantModelId && (() => {
                      const cachedModels = getCachedModels();
                      const execConfigId = (activeVariant?.meta?.executionSnapshot as { configId?: string } | undefined)?.configId;
                      const matchedModel =
                        !message._meta?.modelDisplayName && cachedModels
                          ? (execConfigId ? cachedModels.find((m) => m.id === execConfigId) : undefined) ??
                            cachedModels.find((m) => m.id === singleVariantModelId)
                          : undefined;
                      const resolvedSingleModelLabel =
                        message._meta?.modelDisplayName
                          ? getModelDisplayName(message._meta.modelDisplayName)
                          : (matchedModel ? resolveDistinctModelDisplayLabel(matchedModel, cachedModels) : undefined) ??
                            getModelDisplayName(singleVariantModelId);
                      return isFailedOrEmptyAssistantTurn ? (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          onClick={() => openRetryPicker()}
                          disabled={isReadOnlySession || isLocked}
                          className={cn(
                            'h-7 px-2 font-normal text-xs text-muted-foreground/70 hover:text-foreground',
                            coarseHitClassFor24,
                          )}
                          title={t('messageItem.modelRetry.clickToRetry')}
                        >
                          {resolvedSingleModelLabel}
                        </DsButton>
                      ) : (
                        <span
                          data-testid="chat-message-model-label"
                          className="inline-flex h-7 items-center px-1.5 text-xs text-muted-foreground/70 select-none"
                        >
                          {resolvedSingleModelLabel}
                        </span>
                      );
                    })()}
                    {!isUser && !isReadOnlySession && !isLocked && (
                      <MemoryKernelAttributionPill
                        messageId={messageId}
                        sessionId={storeSessionId}
                        variantId={activeVariant?.id}
                        messageMeta={message?._meta as Record<string, unknown> | undefined}
                        sessionMetadata={storeSessionMetadata}
                        isFirstAssistantTurn={isFirstAssistantTurn}
                        skillAttribution={{
                          variantMeta: activeVariant?.meta as Record<string, unknown> | undefined,
                          sessionActiveSkillIds: storeActiveSkillIds,
                          sessionSkillStateJson: storeSkillStateJson,
                        }}
                      />
                    )}
                    {!isUser && !isMultiVariant && isVersioned && (
                      <div
                        className="inline-flex h-7 items-center gap-0.5 text-xs text-muted-foreground/70 select-none"
                        data-testid="message-version-switcher"
                        aria-label={t('variant.versionSwitcher', { defaultValue: 'Response version switcher' })}
                      >
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          type="button"
                          data-testid="message-version-prev"
                          onClick={switchToPrevVersion}
                          disabled={!canPrevVersion || shouldHideLatestAssistantFooter}
                          aria-label={t('variant.prevVersion', { defaultValue: 'Previous version' })}
                          className="h-7 w-7 rounded text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        >
                          <CaretLeft size={12} />
                        </DsButton>
                        <span data-testid="message-version-indicator" className="px-0.5 tabular-nums">
                          {activeVersionIndex + 1} / {versionCount}
                        </span>
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          type="button"
                          data-testid="message-version-next"
                          onClick={switchToNextVersion}
                          disabled={!canNextVersion || shouldHideLatestAssistantFooter}
                          aria-label={t('variant.nextVersion', { defaultValue: 'Next version' })}
                          className="h-7 w-7 rounded text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        >
                          <CaretRight size={12} />
                        </DsButton>
                      </div>
                    )}
                    {message.timestamp && (
                      <span
                        className="flex h-7 items-center whitespace-nowrap px-1 text-xs text-muted-foreground/50 shrink-0"
                        title={new Date(message.timestamp).toLocaleString(locale)}
                      >
                        {formatMessageTime(message.timestamp)}
                      </span>
                    )}
                  </div>
                )}

                {/* 📱 移动端右侧：操作按钮 + 用户消息时间 */}
                {isSmallScreen && (
                  <div className="flex items-center gap-0.5">
                    {!isUser && !isMultiVariant && isVersioned && (
                      <div
                        className="mr-1 inline-flex h-7 items-center gap-0.5 text-xs text-muted-foreground/70 select-none"
                        data-testid="message-version-switcher"
                        aria-label={t('variant.versionSwitcher', { defaultValue: 'Response version switcher' })}
                      >
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          type="button"
                          data-testid="message-version-prev"
                          onClick={switchToPrevVersion}
                          disabled={!canPrevVersion || shouldHideLatestAssistantFooter}
                          aria-label={t('variant.prevVersion', { defaultValue: 'Previous version' })}
                          className="h-7 w-7 rounded text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        >
                          <CaretLeft size={13} />
                        </DsButton>
                        <span data-testid="message-version-indicator" className="px-0.5 tabular-nums">
                          {activeVersionIndex + 1} / {versionCount}
                        </span>
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          type="button"
                          data-testid="message-version-next"
                          onClick={switchToNextVersion}
                          disabled={!canNextVersion || shouldHideLatestAssistantFooter}
                          aria-label={t('variant.nextVersion', { defaultValue: 'Next version' })}
                          className="h-7 w-7 rounded text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        >
                          <CaretRight size={13} />
                        </DsButton>
                      </div>
                    )}
                    {!isMultiVariant && !hasZeroOutputFailure && (
                      <MessageActions
                        messageId={messageId}
                        sessionId={storeSessionId}
                        getMessageContent={extractMessageContent}
                        isUser={isUser}
                        isLocked={isLocked}
                        canEdit={canEdit}
                        canDelete={canDelete}
                        alwaysExpanded={showAssistantFooterAlways}
                        onCopy={canUseBody ? handleCopy : undefined}
                        onRetry={!isUser && !isMultiVariant && !isReadOnlySession ? handleRetry : undefined}
                        onResend={hasEditableText && hasBody && !editLocked ? handleResend : undefined}
                        onEdit={hasEditableText ? handleEdit : undefined}
                        onDelete={handleDelete}
                        onSaveAsNote={canUseAnswer ? handleSaveAsNote : undefined}
                        onMakeCards={canUseAnswer ? handleMakeCards : undefined}
                        onCreateTodo={canUseAnswer ? handleCreateTodo : undefined}
                        onExportMarkdown={canUseAnswer ? handleExportMarkdown : undefined}
                        onToggleReading={canUseAnswer ? toggleReading : undefined}
                        reading={reading}
                        onBranchSession={isReadOnlySession ? undefined : handleBranch}
                        compactMobile
                        primaryInTouchBar={touchBarOpen}
                        tokenUsage={!isUser ? (hasMultipleVariants ? aggregatedUsage : singleVariantUsage) : undefined}
                      />
                    )}
                    {/* 移动端用户消息的时间显示 */}
                    {isUser && message.timestamp && (
                      <span
                        className="flex h-7 items-center text-caption leading-none text-muted-foreground/45"
                        title={new Date(message.timestamp).toLocaleString(locale)}
                      >
                        {formatMessageTime(message.timestamp)}
                      </span>
                    )}
                  </div>
                )}

                {/* 💻 桌面端右侧：Token 统计 */}
                {!isSmallScreen && (
                  <div className="flex h-7 items-center gap-2 flex-shrink-0">
                    {!isUser && !hasMultipleVariants && singleVariantUsage && (
                      <TokenUsageDisplay usage={singleVariantUsage} compact />
                    )}
                    {!isUser && hasMultipleVariants && aggregatedUsage && (
                      <TokenUsageDisplay usage={aggregatedUsage} compact />
                    )}
                  </div>
                )}
              </div>

            </div>
          )}

          {/* 「已从此处分支」可导航角标：点击切换到分支会话 */}
          {branchTargets.length > 0 && !isInlineEditing && (
            <div
              className={cn('mt-1.5 flex flex-wrap items-center gap-1.5', isUser && 'justify-end')}
              data-slot="message-branch-badges"
            >
              {branchTargets.map((target) => (
                <DsButton
                  key={target.sessionId}
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => requestChatSessionNavigation(target.sessionId)}
                  className={cn(
                    'h-7 gap-1 rounded-full border border-border/60 bg-muted/40 px-2.5 text-xs font-normal leading-none text-muted-foreground',
                    '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:px-3',
                    'hover:border-border hover:bg-muted/70 hover:text-foreground'
                  )}
                  title={target.title || t('messageItem.branchedFromHere')}
                  aria-label={
                    target.title
                      ? `${t('messageItem.branchedFromHere')} · ${target.title}`
                      : t('messageItem.branchedFromHere')
                  }
                >
                  <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="max-w-[180px] truncate">
                    {t('messageItem.branchedFromHere')}
                    {target.title ? ` · ${target.title}` : ''}
                  </span>
                </DsButton>
              ))}
            </div>
          )}

          {/* 开发者调试：显示请求体（仅助手消息且设置开启时显示） */}
          {showRawRequest && !isUser && (message._meta?.rawRequests?.length || message._meta?.rawRequest) && (
            <RawRequestPreview
              rawRequests={message._meta.rawRequests as RawRequestPreviewProps['rawRequests']}
              rawRequest={message._meta.rawRequest as RawRequest}
              copyFilterConfig={copyFilterConfig}
            />
          )}

          {/* P0-2: 长按呼出的内联操作条（DOM 流内展开，非 Sheet/Portal） */}
          {longPressEnabled && (
            <MessageTouchActionBar
              open={touchBarOpen}
              isUser={isUser}
              isLocked={isLocked}
              canEdit={canEdit}
              canDelete={canDelete}
              onCopy={canUseBody ? handleCopy : undefined}
              onEdit={hasEditableText ? handleEdit : undefined}
              onRetry={!isUser && !isReadOnlySession ? handleRetry : undefined}
              onSaveAsNote={canUseAnswer ? handleSaveAsNote : undefined}
              onDelete={handleDelete}
              onClose={closeTouchBar}
            />
          )}
        </div>
      </ThreadContentShell>
      )}

      {/* 🔧 移除模态框，改用底部面板 */}

      {/* 🆕 文本选中工具栏（P0-3: absolute 定位在消息根元素内，随消息滚动） */}
      <SelectionToolbar
        selectedText={textSelection.selectedText}
        selectionRect={textSelection.selectionRect}
        isVisible={textSelection.isVisible && !translationPopoverState.isVisible && !explainPopoverState.isVisible}
        containerRef={messageRootRef}
        onClear={textSelection.clear}
        onSendMessage={isReadOnlySession ? undefined : handleSelectionSendMessage}
        onExplain={handleSelectionExplain}
        onTranslate={handleSelectionTranslate}
        onAddAsContext={isReadOnlySession ? undefined : handleSelectionAddAsContext}
        onMakeCards={handleSelectionMakeCards}
        onSaveAsNote={handleSelectionSaveAsNote}
        getViewportBounds={getMessageViewport}
        // 列表外的消息没有实际输入栏遮挡读数。
        viewportBottomInset={isSmallScreen ? 110 : 0}
        // P0 复审修复：旧「添加到聊天」纯文本预填已由「引用到聊天」（onAddAsContext）
        // 取代，onAddToChat 不再传入——隐藏未接线动作，避免永久 disabled 的死按钮
        hideUnavailableActions
      />

      {/* 保存为笔记的目录选择器（窄屏走全屏子屏，Android 返回键先关它） */}
      <SaveAsNoteFolderPicker {...saveAsNoteFlow.pickerProps} />

      {/* 🆕 翻译/解释内联卡片（P0-3: DOM 流内展开在消息下方，与消息列对齐） */}
      {(translationPopoverState.isVisible || explainPopoverState.isVisible) && (
        <ThreadContentShell width={isMultiVariant ? 'full' : 'thread'}>
          <TranslationPopover
            sourceText={translationPopoverState.sourceText}
            isVisible={translationPopoverState.isVisible}
            contextBefore={translationPopoverState.contextBefore}
            contextAfter={translationPopoverState.contextAfter}
            onClose={handleTranslationPopoverClose}
            onAddToInput={isReadOnlySession ? undefined : handleSelectionAddToChat}
          />
          <ExplainPopover
            sourceText={explainPopoverState.sourceText}
            isVisible={explainPopoverState.isVisible}
            onClose={handleExplainPopoverClose}
            onAddToInput={isReadOnlySession ? undefined : handleSelectionAddToChat}
          />
        </ThreadContentShell>
      )}
      </div>
    </MessageSearchProvider>
  );
};

// 🚀 性能优化：使用 React.memo 避免不必要的重渲染
// 只有当 messageId 或 store 引用变化时才重渲染
// ⚠️ 重要：必须使用此 memoized 版本（MessageItem），而非内部的 MessageItemInner
// 在 MessageList 直接渲染模式下（useDirectRender = true），memo 是防止列表级
// 重渲染扩散到每条消息的关键性能屏障。
export const MessageItem = React.memo(MessageItemInner, (prevProps, nextProps) => {
  return (
    prevProps.messageId === nextProps.messageId &&
    prevProps.store === nextProps.store &&
    prevProps.showActions === nextProps.showActions &&
    prevProps.className === nextProps.className &&
    prevProps.isFirst === nextProps.isFirst &&
    prevProps.isLatest === nextProps.isLatest &&
    prevProps.searchQuery === nextProps.searchQuery &&
    prevProps.isActiveSearchMatch === nextProps.isActiveSearchMatch
  );
});

export default MessageItem;

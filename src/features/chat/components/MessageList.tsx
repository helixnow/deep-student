/**
 * Chat V2 - MessageList 消息列表组件
 *
 * 职责：虚拟滚动，订阅 messageOrder，渲染 MessageItem
 * 
 * 🚀 P1 优化（冷启动与虚拟化）：
 * 1. 首帧只渲染尾部窗口（INITIAL_RENDER_COUNT 条），绘制后在空闲期补齐
 * 2. 虚拟化延迟初始化（requestIdleCallback）；等待期间同样渲染尾部窗口，无空白帧
 * 3. 会话打开即底部锚定（layout effect，绘制前执行）
 * 4. 滚动逻辑简化：rAF + 条件触发
 * 5. 移除 flushSync，异步状态更新
 */

import React, { useRef, useEffect, useLayoutEffect, useCallback, memo, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { useStore, type StoreApi } from 'zustand';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { appendToChatDraft } from '../utils/appendToChatDraft';
import { newMessageVariants } from '@/styles/motion-variants';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { MessageItem } from './MessageItem';
import { clearPdfPageCache } from './renderers/MarkdownRenderer';
import type { ChatSearchTarget } from '@/features/chat/navigation/pendingChatNavigation';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useMessageOrder, useSessionStatus, useIsDataLoaded, createBlocksContentLengthSelector } from '../hooks/useChatStore';
import type { Block, ChatStore } from '../core/types';
import { sessionSwitchPerf } from '../debug/sessionSwitchPerf';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import Z_INDEX from '@/config/zIndex';
import { useSmoothWheel } from '../hooks/useSmoothWheel';
import { useMessageListPagination } from '../hooks/useMessageListPagination';
import {
  registerChatMessageListScrollHandle,
  type ChatMessageScrollResult,
} from './messageListScrollRegistry';
import { ArrowDown, FolderSimple, MagnifyingGlass } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { useDesktopHeader } from '@/components/layout/DesktopHeaderContext';
import { TITLEBAR_ICON_CONTROL_CLASS } from '@/components/layout/desktopTitlebarTokens';
import { ThreadEmptyStateShell } from './ui/ThreadEmptyStateShell';
import { MobileNoteActions } from './ui/MobileNoteActions';
import { MobileEmptyStateToggle } from './ui/MobileEmptyStateToggle';
import { DeepStudentMark } from './ui/DeepStudentMark';
import { ThreadContentShell } from './ui/ThreadContentShell';
import { MessageSearchBar, CHAT_OPEN_MESSAGE_SEARCH_EVENT } from './MessageSearchBar';
import { useMessageSearch } from '../hooks/useMessageSearch';
import { useStreamPreferences } from './renderers/StreamPreferencesContext';
import { BlockRenderSkipContext } from './renderers/blockRenderSkip';
import { useDesktopShellChatHeaderPortal } from '@/app/shell/DesktopShellHeaderPortal';
import { useViewStore } from '@/stores/viewStore';
import { isWorkbenchHostEnabled } from '@/shared/workbenchHost';
import {
  LazySessionMeshStreamSection,
  selectHasSessionMeshActivity,
  useAgentMeshStore,
} from '@/features/agent-mesh';

// ============================================================================
// 常量定义
// ============================================================================

/** 首帧直接渲染的尾部消息数量（渐进渲染窗口；虚拟化就绪前也用它兜底） */
const INITIAL_RENDER_COUNT = 10;

/** 虚拟化初始化：下一帧即启用，避免固定延迟空白 */
const VIRTUALIZER_INIT_DELAY = 0;

/** 默认估算消息高度（设置为合理值，测量会覆盖）*/
const DEFAULT_ESTIMATED_ITEM_SIZE = 120;
/**
 * 超过该数量后启用虚拟滚动（🚀 2026-09-25 由 80 收紧到 16，2026-10-02 回退到 50）：
 * 配合已完成块 content-visibility，长会话渲染开销已被 content-visibility 吃掉，
 * 直渲染不再需要靠"更早切虚拟化"来兜底；16 这个值对含代码块的短会话反而有害——
 * 估算高度 120px 与真实高度（代码块常差 3 倍）不符，进入虚拟化后要经历一轮
 * 测量修正抖动。回退到 50 让真正需要虚拟化的大会话才付这笔成本。
 * 块数/字节数准入不受影响：它们各自封住"消息少但块多/单条巨长"的形状。
 */
const VIRTUALIZATION_THRESHOLD = 50;
/**
 * 直渲染准入同时受总块数约束（🚀 长会话性能）：agent 任务会话消息数不多
 * 但每条消息带大量工具块，仅按消息数阈值会整会话直渲染，每次流式冲刷的
 * 强制 layout/选择器成本都随总块数线性上升。Map.size 为 O(1)。
 */
const DIRECT_RENDER_MAX_BLOCKS = 600;
/**
 * 直渲染准入的内容总量上限（正文字节，含 thinking）：约束"消息不多但
 * 单条巨长"的会话形状——这类会话按消息数/块数都会漏进直渲染，而每冲刷
 * 的排版成本实际由总正文体量决定。超限自动落入虚拟化路径。
 */
const DIRECT_RENDER_MAX_CONTENT_LENGTH = 200_000;

/**
 * 直渲染准入判定（纯函数，便于单测）：三项全部满足才整会话直渲染。
 */
export function shouldDirectRender(
  messageCount: number,
  blocksCount: number,
  contentLength: number,
): boolean {
  return (
    messageCount <= VIRTUALIZATION_THRESHOLD &&
    blocksCount <= DIRECT_RENDER_MAX_BLOCKS &&
    contentLength <= DIRECT_RENDER_MAX_CONTENT_LENGTH
  );
}

/**
 * 计算「回到底部」悬浮按钮外围进度环比例（0~1）：
 * - 流式输出期间：按 `1 - Math.exp(-Math.max(0, streamedCharCount) / 900)` 阻尼渐近趋向 0.92（最小 0.08）；
 * - 非流式期间：限制在 [0, 1] 的阅读滚动比例 scrollRatio。
 */
export function computeStreamingScrollRingProgress(
  isStreaming: boolean,
  streamedCharCount: number,
  scrollRatio = 0,
): number {
  if (isStreaming) {
    const safeChars = Number.isFinite(streamedCharCount) ? Math.max(0, streamedCharCount) : 0;
    const damped = 1 - Math.exp(-safeChars / 900);
    return Math.min(0.92, Math.max(0.08, damped));
  }
  const safeRatio = Number.isFinite(scrollRatio) ? scrollRatio : 0;
  return Math.min(1, Math.max(0, safeRatio));
}

/** 距底 ≤ 该值视为"在底部"（滚回底部时恢复吸底跟随的灵敏度，主流聊天产品同级） */
const BOTTOM_THRESHOLD_PX = 50;

const EMPTY_BLOCK_MAP = new Map<string, Block>();

/** 空态主动作候选数；中英文资源保持同样长度，避免切换语言时索引失效。 */
const EMPTY_STATE_VARIANT_COUNT = 30;

function getLocalizedEmptyStateVariant(value: unknown, index: number): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const candidate = value[index];
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : undefined;
}

/**
 * returnObjects 的数组插值依赖 i18next 版本；这里再补一次分组名插值，
 * 确保自定义语言包或延迟加载期间也不会把 {{groupName}} 直接展示给用户。
 */
function interpolateEmptyStateGroupName(template: string, groupName: string): string {
  return template.replace(/\{\{\s*groupName\s*\}\}/g, () => groupName);
}

/**
 * 助手消息轻量入场：复用 motion.css 共享类 .chat-msg-enter（fade + 4px 上移，
 * 150ms 标准出口曲线，自带 prefers-reduced-motion 降级）。
 * 用户消息保持 newMessageVariants 的气泡弹出感；仅挂载后新追加的消息播放。
 */
const ASSISTANT_ENTER_CLASS = 'chat-msg-enter';

/** 消息正文里可以嵌套另一套 ChatContainer，不能观察它的输入栏。 */
function findInputBar(viewport: HTMLElement): HTMLElement | undefined {
  const root = viewport.closest('.chat-v2');
  return Array.from(root?.querySelectorAll<HTMLElement>('.unified-input-docked') ?? [])
    .find((input) => input.closest('.chat-v2') === root);
}

/**
 * P0-4: 计算输入栏对消息视口的实际遮挡像素。
 *
 * 当前布局中输入栏（.unified-input-docked）是消息列表的流内 flex 兄弟，
 * 矩形不重叠时返回 0（消息区不增加额外 padding）。当键盘 inset /
 * 浮动式输入栏使其矩形盖到视口上时，以重叠像素动态抬高底部 padding，
 * 并用输入栏写入的 CSS 变量 --unified-input-docked-height 作为上限
 * （变量缺失时以视口高度 60% 兜底），避免动画中间态的异常矩形放大 padding。
 */
function measureInputBarOverlapPx(viewport: HTMLElement): number {
  const inputBar = findInputBar(viewport);
  if (!inputBar) return 0;

  const viewportRect = viewport.getBoundingClientRect();
  const inputRect = inputBar.getBoundingClientRect();
  // 未布局/隐藏（display:none 的矩形全 0）视为不遮挡
  if (viewportRect.height === 0 || (inputRect.width === 0 && inputRect.height === 0)) {
    return 0;
  }

  const overlap = Math.max(0, Math.round(viewportRect.bottom - inputRect.top));
  if (overlap === 0) return 0;

  const dockedHeightRaw = getComputedStyle(inputBar).getPropertyValue('--unified-input-docked-height');
  const dockedHeight = Number.parseFloat(dockedHeightRaw);
  const cap = Number.isFinite(dockedHeight) && dockedHeight > 0
    ? dockedHeight
    : viewportRect.height * 0.6;
  return Math.min(overlap, Math.round(cap));
}

interface PendingScrollCompensation {
  scrollHeight: number;
  scrollTop: number;
  anchorMessageId?: string;
  anchorViewportOffset?: number;
  virtualStart?: number;
}

function countInsertedBeforeExisting(
  previousOrder: readonly string[],
  nextOrder: readonly string[],
): number {
  if (nextOrder.length <= previousOrder.length) return 0;
  let previousIndex = 0;
  let insertedBeforeExisting = 0;
  for (const id of nextOrder) {
    if (previousIndex < previousOrder.length && id === previousOrder[previousIndex]) {
      previousIndex += 1;
    } else if (previousIndex < previousOrder.length) {
      insertedBeforeExisting += 1;
    }
  }
  return previousIndex === previousOrder.length ? insertedBeforeExisting : 0;
}

function captureScrollCompensation(
  viewport: HTMLDivElement,
): PendingScrollCompensation {
  const viewportRect = viewport.getBoundingClientRect();
  const messageElements = viewport.querySelector('[role="log"]')
    ?.querySelectorAll<HTMLElement>(':scope > [data-chat-message-id]') ?? [];
  for (const element of messageElements) {
    const rect = element.getBoundingClientRect();
    if (rect.bottom > viewportRect.top && rect.top < viewportRect.bottom) {
      return {
        scrollHeight: viewport.scrollHeight,
        scrollTop: viewport.scrollTop,
        anchorMessageId: element.dataset.chatMessageId,
        anchorViewportOffset: rect.top - viewportRect.top,
      };
    }
  }
  return {
    scrollHeight: viewport.scrollHeight,
    scrollTop: viewport.scrollTop,
  };
}

// ============================================================================
// Props 定义
// ============================================================================

export interface MessageListProps {
  searchTarget?: ChatSearchTarget;
  /** Store 实例 */
  store: StoreApi<ChatStore>;
  /** 自定义类名 */
  className?: string;
  /** 空态中显示的当前分组名；未分组时不显示 */
  emptyStateGroupName?: string | null;
  /** 预估消息高度 */
  estimatedItemSize?: number;
  /** 虚拟滚动可视区外预渲染的行数 */
  overscan?: number;
  /** 🆕 强制显示空态（用于空态预览） */
  forceEmptyPreview?: boolean;
  /** 移动端空态：存在可展开的今日冲刺/复习卡片时启用点击 Logo 切换 */
  emptyStateCardAvailable?: boolean;
  /** 移动端空态：是否存在今日到期任务（控制角标轻主色强调） */
  emptyStateCardAccent?: boolean;
  /** 移动端空态：切换会话时自动收起卡片的重置键 */
  emptyStateCardResetKey?: string | null;
  /** 移动端空态：点击居中 Logo 后替换欢迎语展示的卡片渲染器 */
  renderEmptyStateCard?: () => React.ReactNode;
}

// ============================================================================
// 组件实现
// ============================================================================

/**
 * MessageList 消息列表组件
 *
 * 功能：
 * 1. 虚拟滚动优化性能
 * 2. 自动滚动到底部（流式生成时）
 * 3. 空状态展示
 */
const MessageListInner: React.FC<MessageListProps> = ({
  store,
  searchTarget,
  className,
  emptyStateGroupName = null,
  estimatedItemSize = DEFAULT_ESTIMATED_ITEM_SIZE,
  overscan = 5,
  forceEmptyPreview = false,
  emptyStateCardAvailable = false,
  emptyStateCardAccent = false,
  emptyStateCardResetKey = null,
  renderEmptyStateCard,
}) => {
  // 📊 细粒度打点：组件函数开始执行
  const instanceIdRef = useRef(Math.random().toString(36).slice(2, 8));
  const renderCountRef = useRef(0);
  renderCountRef.current++;

  sessionSwitchPerf.mark('ml_mount', {
    instanceId: instanceIdRef.current,
    renderCount: renderCountRef.current,
  });

  const { t } = useTranslation('chatV2');
  const scrollToBottomLabel = t('messageList.scrollToBottom');

  // 空态文案只在本次挂载时抽取一次，避免组件因滚动/流式状态重渲染而不断换话术。
  const [emptyStateVariantIndex] = useState(() =>
    Math.floor(Math.random() * EMPTY_STATE_VARIANT_COUNT),
  );

  // 用户偏好减少动效时跳过消息入场动画（framer variants 无法被 CSS 媒体查询覆盖）
  const prefersReducedMotion = useReducedMotion();

  // 📱 移动端适配：检测屏幕尺寸
  const { isSmallScreen } = useBreakpoint();
  const desktopChatHeaderTarget = useDesktopShellChatHeaderPortal();

  // 容器 ref - CustomScrollArea 的外层容器
  const containerRef = useRef<HTMLDivElement>(null);

  // 🚀 P1优化：viewport 状态管理
  // 使用 useState 替代 useReducer + flushSync，避免强制同步刷新
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null);

  // 🚀 虚拟滚动状态管理
  const [virtualizerReady, setVirtualizerReady] = useState(false);

  // viewport callback ref - 异步更新状态，不使用 flushSync
  // 卸载（如切到空态）时也要同步置空：否则 scroll/wheel 监听会继续挂在
  // 已脱离文档的旧节点上，泄漏内存且状态失真
  const viewportCallbackRef = useCallback((node: HTMLDivElement | null) => {
    setViewportElement(node);
  }, []);

  // 订阅消息顺序（已通过 useMessageOrder 内部的引用缓存优化）
  const messageOrder = useMessageOrder(store);
  const chatSessionId = useStore(store, (s) => s.sessionId);
  const addMeshPrompt = useCallback((prompt: string) => {
    appendToChatDraft(store.getState(), prompt);
  }, [store]);
  const hasSessionMeshActivity = useAgentMeshStore((meshState) =>
    selectHasSessionMeshActivity(meshState, chatSessionId),
  );
  const { suspended = false } = useStreamPreferences();
  const currentView = useViewStore((s) => s.currentView);
  const isDataLoaded = useIsDataLoaded(store);
  const listActive = isDataLoaded && !forceEmptyPreview && !suspended
    && (isWorkbenchHostEnabled() || currentView === 'chat-v2');

  // 历史分页状态（顶部横幅 + 滚动自动触发）
  const { hasMoreHistory, isLoadingEarlier, historyFailed, earlierHistoryExhausted, loadEarlier } =
    useMessageListPagination(store, viewportElement, listActive, messageOrder);
  const historyBannerRef = useRef<HTMLDivElement>(null);

  // 搜索自身订阅 store，将变化块送入专用 Worker；消息列表只消费命中结果。
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const floatingSearchPanelRef = useRef<HTMLDivElement>(null);
  const [searchOverlapsJump, setSearchOverlapsJump] = useState(false);

  // 经典壳桌面端右侧顶栏统一折叠搜索入口（点击原地展开 MessageSearchBar）
  const canShowChatHeaderSearchTrigger =
    !isSmallScreen
    && Boolean(desktopChatHeaderTarget)
    && !isSearchOpen
    && !forceEmptyPreview
    && messageOrder.length > 0;
  const trimmedSpaceBadgeName = emptyStateGroupName?.trim() || null;
  useDesktopHeader(
    'chat-v2',
    {
      meta: trimmedSpaceBadgeName ? (
        <span
          data-testid="chat-header-space-badge"
          title={trimmedSpaceBadgeName}
          className="inline-flex max-w-[140px] shrink-0 items-center gap-1 rounded-full border border-border/50 bg-muted/65 px-2 py-0.5 text-2xs font-medium text-muted-foreground"
        >
          <FolderSimple size={11} className="shrink-0" aria-hidden="true" />
          <span className="truncate">{trimmedSpaceBadgeName}</span>
        </span>
      ) : undefined,
      actions: canShowChatHeaderSearchTrigger ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              aria-label={t('messageList.search.open')}
              aria-expanded={false}
              data-desktop-header-search-trigger="true"
              className={cn(TITLEBAR_ICON_CONTROL_CLASS, 'text-muted-foreground hover:text-foreground')}
              onClick={() => setIsSearchOpen(true)}
            >
              <MagnifyingGlass size={15} />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('messageList.search.open')}</TooltipContent>
        </Tooltip>
      ) : undefined,
    },
    [canShowChatHeaderSearchTrigger, trimmedSpaceBadgeName, t],
    !isSmallScreen && Boolean(desktopChatHeaderTarget),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const searchMatches = useMessageSearch(store, isSearchOpen, searchQuery, suspended);
  const resolvedActiveSearchIndex = searchMatches.length > 0
    ? Math.min(activeSearchIndex, searchMatches.length - 1)
    : 0;
  const activeSearchMatch = searchMatches[resolvedActiveSearchIndex] ?? null;
  const linkedHit = isSearchOpen ? undefined : searchTarget;
  const activeSearchMessageId = linkedHit?.messageId ?? activeSearchMatch?.messageId ?? null;
  const searchMatchSet = useMemo(
    () => new Set(searchMatches.map((match) => match.messageId)),
    [searchMatches],
  );

  // 切换会话时不把上一个会话的搜索词带到新会话。
  useEffect(() => {
    setIsSearchOpen(false);
    setSearchQuery('');
    setActiveSearchIndex(0);
  }, [store]);

  // 同一 window 下的分屏和嵌入会话都监听全局快捷键。只让当前窗口、
  // 焦点所在的列表响应，避免多个 portal 一起打开并争抢输入焦点。
  const canHandleSearch = useCallback(() => {
    const host = containerRef.current;
    if (!listActive || messageOrder.length === 0 || !host || host.closest('[inert], [hidden]')) return false;
    const shell = host.closest<HTMLElement>('[data-wb-window-id]');
    if (shell && shell.dataset.focused !== 'true') return false;
    const focusedList = document.activeElement?.closest('[data-slot="message-list"]');
    if (focusedList) return focusedList === host.closest('[data-slot="message-list"]');
    return !host.closest('[data-chat-message-id]');
  }, [listActive, messageOrder.length]);

  const handleWindowKeyDown = useCallback((event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingKeyEvent(event)) return;
    const isFindShortcut = (event.metaKey || event.ctrlKey)
      && !event.altKey
      && !event.shiftKey
      && event.key.toLowerCase() === 'f';

    if (isFindShortcut) {
      if (!canHandleSearch()) return;
      event.preventDefault();
      setIsSearchOpen(true);
      return;
    }

    if (event.key === 'Escape' && isSearchOpen) {
      event.preventDefault();
      setIsSearchOpen(false);
      setSearchQuery('');
      setActiveSearchIndex(0);
    }
  }, [canHandleSearch, isSearchOpen]);

  const handleOpenSearchEvent = useCallback(() => {
    if (!canHandleSearch()) return;
    setIsSearchOpen(true);
  }, [canHandleSearch]);

  useEventRegistry([
    {
      target: 'window',
      type: 'keydown',
      listener: handleWindowKeyDown as EventListener,
    },
    {
      target: 'window',
      type: CHAT_OPEN_MESSAGE_SEARCH_EVENT,
      listener: handleOpenSearchEvent as EventListener,
    },
  ], [handleWindowKeyDown, handleOpenSearchEvent]);

  useEffect(() => {
    setActiveSearchIndex(0);
  }, [searchQuery]);

  useEffect(() => {
    if (activeSearchIndex < searchMatches.length) return;
    setActiveSearchIndex(Math.max(0, searchMatches.length - 1));
  }, [activeSearchIndex, searchMatches.length]);

  const closeSearch = useCallback(() => {
    setIsSearchOpen(false);
    setSearchQuery('');
    setActiveSearchIndex(0);
  }, []);

  // 全局视图切走 chat-v2 时强制关闭搜索：搜索条两种形态都 portal 在宿主视图
  // 之外（body / 桌面壳顶栏），ViewLayer 保活（visibility:hidden）不会连带
  // 隐藏它。状态驱动兜底，覆盖不派发 app:view-switched 的切换路径
  // （对照 InlineImageViewer 在 currentView !== 'chat-v2' 时关闭预览）。
  useEffect(() => {
    if (isSearchOpen && (!listActive || messageOrder.length === 0)) {
      closeSearch();
    }
  }, [isSearchOpen, listActive, messageOrder.length, closeSearch]);

  const moveToSearchMatch = useCallback((direction: 1 | -1) => {
    if (searchMatches.length === 0) return;
    setActiveSearchIndex((current) => (
      (current + direction + searchMatches.length) % searchMatches.length
    ));
  }, [searchMatches.length]);

  // 订阅会话状态
  const sessionStatus = useSessionStatus(store);

  // Announce only one status per transition. Loading older messages does not
  // append an answer, and a finished stream need not change the list length.
  const [srAnnouncement, setSrAnnouncement] = useState('');
  const sessionKey = chatSessionId;
  const previousSr = useRef({ sessionKey, messageOrder, sessionStatus, isDataLoaded, hasMoreHistory, isLoadingEarlier, historyFailed });
  useEffect(() => {
    const previous = previousSr.current;
    previousSr.current = { sessionKey, messageOrder, sessionStatus, isDataLoaded, hasMoreHistory, isLoadingEarlier, historyFailed };
    if (previous.sessionKey !== sessionKey || !previous.isDataLoaded || !isDataLoaded) {
      setSrAnnouncement('');
      return;
    }
    const last = messageOrder.at(-1);
    const priorTail = previous.messageOrder.at(-1);
    if (sessionStatus === 'idle' && (previous.sessionStatus === 'streaming' || previous.sessionStatus === 'aborting')) {
      const state = store.getState();
      const reply = last ? state.getMessage(last) : undefined;
      const interrupted = previous.sessionStatus === 'aborting' || state.lastStreamOutcome === 'cancelled'
        || (!state.lastStreamOutcome && reply?._meta?.stoppedByUser);
      const failed = state.lastStreamOutcome === 'error' || (!state.lastStreamOutcome && reply?._meta?.terminalError);
      setSrAnnouncement(t(interrupted ? 'messageList.srStopped' : failed ? 'messageList.srFailed' : 'messageList.srComplete'));
    } else if (messageOrder.length > previous.messageOrder.length
      && (priorTail ? last === priorTail : previous.hasMoreHistory)) {
      // Consecutive pages can add the same number. Include the new total so
      // every prepend changes the live region without announcing message text.
      setSrAnnouncement(t('messageList.srHistory', {
        count: messageOrder.length - previous.messageOrder.length,
        total: messageOrder.length,
      }));
    } else if (sessionStatus === 'streaming' && previous.sessionStatus !== 'streaming') {
      setSrAnnouncement(t('messageList.waitingLabel'));
    } else if (messageOrder.length > previous.messageOrder.length && priorTail !== last && sessionStatus === 'idle') {
      setSrAnnouncement(t('messageList.srNewMessages', { count: messageOrder.length }));
    } else if (isLoadingEarlier && !previous.isLoadingEarlier) {
      setSrAnnouncement(t('history.loading'));
    } else if (!isLoadingEarlier && historyFailed && (!previous.historyFailed || previous.isLoadingEarlier)) {
      setSrAnnouncement(t('history.loadFailedRetry'));
    } else if (previous.hasMoreHistory && !hasMoreHistory && previous.messageOrder === messageOrder) {
      // store 先合并页，再单独结束 loading。只在空末页切换状态，
      // 不要在 finally 的第二次提交中覆盖刚播报的历史新增条数。
      setSrAnnouncement(t('history.exhausted'));
    }
  }, [sessionKey, messageOrder, sessionStatus, isDataLoaded, hasMoreHistory, isLoadingEarlier, historyFailed, store, t]);

  // 📊 细粒度打点：hooks 执行完成
  sessionSwitchPerf.mark('ml_hooks_done', {
    messageCount: messageOrder.length,
    isDataLoaded
  });

  // 📊 性能打点：追踪首次渲染完成
  const hasMarkedFirstRenderRef = useRef(false);
  const hasMarkedFirstRenderScheduledRef = useRef(false);
  // 虚拟化初始化耗时记录（会话切换时重置，避免打点只在首个会话生效）
  const hasLoggedVirtualizerRef = useRef(false);
  const lastStoreRef = useRef<StoreApi<ChatStore> | null>(null);

  // 🚀 渐进渲染：会话打开首帧只同步渲染尾部 INITIAL_RENDER_COUNT 条，
  // 绘制完成后在空闲期补齐其余消息（直渲模式），避免长会话切换时一次
  // commit 内同步渲染全部 markdown/KaTeX 造成数百 ms 阻塞。
  const [tailWindowExpanded, setTailWindowExpanded] = useState(false);
  // 补齐前记录的滚动基准（补齐会在上方"插入"旧消息，需要锚定补偿）
  const pendingScrollCompensationRef = useRef<PendingScrollCompensation | null>(null);
  // 会话打开时的底部锚定只执行一次
  const hasAnchoredRef = useRef(false);
  // 挂载/数据加载完成时已存在的消息数：仅之后追加的消息播放入场动画
  const initialMessageCountRef = useRef(messageOrder.length);

  // 上一次消息顺序：用于识别头部或视口上方的中部历史插入。
  const prevMessageOrderRef = useRef(messageOrder);
  // 本次 render 检测到的"既有消息之前插入"条数（幂等赋值，StrictMode 安全）；
  // 供提交后的布局效应区分追加 vs 插入（锚定补偿也在布局效应执行）
  const lastInsertedCountRef = useRef(0);

  // ===== 吸底跟随 v2：observedTop 账本（参考 deepseek-harness ChatView）=====
  // 所有程序化 scrollTop 写入必须经 writeScroll 记账；scroll 事件里
  // |scrollTop - min(observedTop, floor)| > 0.5 才算用户滚动——设备无关
  //（滚轮/触控板/滚动条拖拽/键盘/触摸全覆盖），且浏览器收缩 clamp 恰好
  // 落在 min(observedTop, floor) 上，天然不会被误判为用户上滚。
  const observedTopRef = useRef(0);
  // 用户接管、另一次定位或视口换主后，旧的补页结果只更新数据，不再滚动。
  const navigationRef = useRef(0);
  useLayoutEffect(() => () => {
    navigationRef.current += 1;
  }, [store, viewportElement, listActive]);
  // 是否处于吸底跟随状态（即滚动所有权在不在程序手里）
  const atBottomRef = useRef(true);
  const [shouldShowScrollToBottom, setShowScrollToBottom] = useState(false);
  const showScrollToBottom = shouldShowScrollToBottom && !(isSearchOpen && activeSearchMatch && searchOverlapsJump);
  const scrollToBottomBtnRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    // 键盘焦点停在回底按钮时也可能用滚轮回底，不要让焦点留在 aria-hidden 内。
    if (!showScrollToBottom && scrollToBottomBtnRef.current === document.activeElement) {
      viewportElement?.focus({ preventScroll: true });
    }
  }, [showScrollToBottom, viewportElement]);
  // P1-8: 用户滚离底部期间有新消息追加时，回到底部按钮上显示小圆点提示
  const [hasUnseenNewMessages, setHasUnseenNewMessages] = useState(false);
  // 🔧 优化：使用 ref 追踪上一次消息数量（追加 vs 插入检测）
  const prevMessageCountRef = useRef(messageOrder.length);

  // 列表纪元：按会话递增，作为消息容器的 key。切换会话时旧列表子树整体卸载，
  // AnimatePresence 不再对旧会话消息播放退场动画（避免新旧内容短暂混排）；
  // 外层 CustomScrollArea / viewport / 虚拟化器保持存活
  const listEpochRef = useRef(0);

  // 当 store 变化时（切换会话），重置标记和状态
  const storeChanged = lastStoreRef.current !== store;
  if (storeChanged) {
    hasMarkedFirstRenderRef.current = false;
    hasMarkedFirstRenderScheduledRef.current = false;
    hasLoggedVirtualizerRef.current = false;
    lastStoreRef.current = store;
    hasAnchoredRef.current = false;
    pendingScrollCompensationRef.current = null;
    initialMessageCountRef.current = messageOrder.length;
    prevMessageOrderRef.current = messageOrder;
    lastInsertedCountRef.current = 0;
    // 会话切换：从底部锚定的吸底状态重新开始（render 阶段重置，保证提交后
    // 的布局效应/scroll 分类器读到的已是新会话状态）
    atBottomRef.current = true;
    observedTopRef.current = 0;
    listEpochRef.current += 1;
    if (tailWindowExpanded) {
      // render 阶段的条件 setState（React 官方 adjust-state-during-render 模式）
      setTailWindowExpanded(false);
    }
    if (virtualizerReady) {
      // 重置虚拟化就绪态：首帧走尾部窗口直渲，避免旧会话的测量缓存造成重叠；
      // 下方 viewport effect 会在下一帧重新启用
      setVirtualizerReady(false);
    }
  } else {
    // Full-history merge may insert at the head or between two backend anchors.
    // Detect any pure insertion before an existing item, then preserve the
    // first visible message's pixel offset across the commit. An insertion
    // below the viewport yields a zero anchor delta and therefore no jump.
    const previousOrder = prevMessageOrderRef.current;
    if (previousOrder !== messageOrder) {
      const insertedBeforeExisting = countInsertedBeforeExisting(previousOrder, messageOrder);
      // 幂等赋值（StrictMode 双调用安全）；供提交后的布局效应区分追加 vs 插入
      lastInsertedCountRef.current = insertedBeforeExisting;
      if (insertedBeforeExisting > 0) {
        // 入场动画门槛（isNewlyAppended）在 render 中消费 initialMessageCount，
        // 必须在这里同步累加（移到布局效应会让本次 render 读到旧值，导致插入时
        // 末条消息被误判为新增而播放入场动画）。安全性：本块由
        // previousOrder !== messageOrder + prevMessageOrderRef 写回保护，
        // StrictMode 双调用/并发重放的后续调用整体跳过，每次 order 迁移恰好累加一次
        initialMessageCountRef.current += insertedBeforeExisting;
        // render 阶段读取的是提交前 DOM（与被丢弃的并发 render 看到的一致，
        // 几何是确定性的）；此处仅记录快照，补偿在布局效应中执行
        if (viewportElement && !pendingScrollCompensationRef.current) {
          pendingScrollCompensationRef.current = captureScrollCompensation(viewportElement);
        }
      }
    }
    prevMessageOrderRef.current = messageOrder;
  }

  // 挂载时数据未就绪（如适配器已缓存但会话重载中）：加载完成后修正入场基准，
  // 避免历史消息被误判为"新消息"而整屏播放弹出动画
  const wasDataLoadedRef = useRef(isDataLoaded);
  if (!wasDataLoadedRef.current && isDataLoaded) {
    initialMessageCountRef.current = messageOrder.length;
  }
  wasDataLoadedRef.current = isDataLoaded;

  // 是否正在流式生成
  const isStreaming = sessionStatus === 'streaming';
  // 超长会话启用虚拟滚动，短会话保持直接渲染以降低复杂度。
  // 🚀 直渲染准入三条件：消息数 / 总块数 / 总正文字节（见 shouldDirectRender），
  // "一次对话消息就很长"的会话按内容总量落入虚拟化路径
  const blocksCount = useStore(store, (s) => s.blocks?.size ?? 0);
  // 超限后 selector 会锁定虚拟模式，不能把锁定和旧块引用带到下一会话。
  const contentSource = useMemo(() => ({
    store,
    select: createBlocksContentLengthSelector(DIRECT_RENDER_MAX_CONTENT_LENGTH),
  }), [store]);
  const contentLength = useStore(contentSource.store, contentSource.select);
  const useDirectRender = shouldDirectRender(
    messageOrder.length,
    blocksCount,
    contentLength,
  );
  // 直渲与虚拟化使用不同的 DOM/定位模型。读者已滚离底部时，跨过任一
  // 准入阈值会整棵替换消息容器；提交前复用历史插入的锚点快照，提交后的
  // 统一 layout effect 再恢复同一消息的像素偏移。吸底状态不需要补偿，仍由
  // followBottom 维持原语义。
  const previousDirectRenderRef = useRef(useDirectRender);
  if (previousDirectRenderRef.current !== useDirectRender) {
    if (
      !storeChanged
      && !atBottomRef.current
      && viewportElement
      && !pendingScrollCompensationRef.current
    ) {
      pendingScrollCompensationRef.current = captureScrollCompensation(viewportElement);
    }
    previousDirectRenderRef.current = useDirectRender;
  }

  const virtualRowCount = messageOrder.length;

  // 虚拟化：viewport 就绪后下一帧启用（VIRTUALIZER_INIT_DELAY=0 时等同 rAF）。
  // 依赖 virtualizerReady：会话切换时它在渲染期被重置为 false，本 effect 重新调度启用
  useEffect(() => {
    if (!viewportElement || virtualizerReady) return;

    const scheduleReady = () => {
      setVirtualizerReady(true);
      sessionSwitchPerf.mark('ml_virtualizer_ready', { delayed: VIRTUALIZER_INIT_DELAY > 0 });
    };

    if (VIRTUALIZER_INIT_DELAY <= 0) {
      const frameId = requestAnimationFrame(scheduleReady);
      return () => cancelAnimationFrame(frameId);
    }

    const timeoutId = setTimeout(scheduleReady, VIRTUALIZER_INIT_DELAY);
    return () => clearTimeout(timeoutId);
  }, [viewportElement, virtualizerReady]);

  // 虚拟化初始化耗时记录
  const virtualizerInitStart = performance.now();

  // 虚拟滚动配置
  const getItemKey = useCallback((index: number) => messageOrder[index] ?? index, [messageOrder]);
  const virtualizer = useVirtualizer({
    count: virtualizerReady && !useDirectRender ? virtualRowCount : 0,
    getScrollElement: () => viewportElement,
    // History completion can insert rows at the head or between anchors.
    // Index keys would reuse a previous message's measured height for the new
    // occupant and cause a second jump after our scroll-anchor compensation.
    getItemKey,
    estimateSize: () => estimatedItemSize,
    overscan,
    // 🔧 修复消息重叠：始终启用测量，不再延迟
    // 延迟测量会导致虚拟化器使用估算高度定位消息，造成重叠
    // 用 offsetHeight 而非 getBoundingClientRect().height：新消息入场的 scale
    // 动画期间后者会把 0.95x 的中间态高度写入测量缓存，而 transform 结束不会
    // 触发 ResizeObserver 重测，错误高度会一直保留导致行距异常/跳动
    measureElement: (element) =>
      (element instanceof HTMLElement
        ? element.offsetHeight
        : element?.getBoundingClientRect().height) ?? estimatedItemSize,
  });

  // 吸底跟随中禁止虚拟化器的尺寸变化补偿，阅读时只补偿视口上方的行。
  // 注意：shouldAdjustScrollPositionOnItemSizeChange 是 virtual-core 的
  // Virtualizer 实例属性而非构造选项（scrollAdjustments 私有，默认判定中的
  // 瞬态修正项无法复刻，省略不影响主场景）
  useEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
      if (atBottomRef.current) return false;
      // 当前行可能是一整篇长回答。仅行首在上方时，下半段的图片展开或流式
      // 追加不应把正在读的内容推走。只补偿先前完全位于视口之上的行。
      const logOffset = historyBannerRef.current?.offsetHeight ?? 0;
      return item.end + logOffset <= (instance.scrollOffset ?? 0) && instance.scrollDirection !== 'backward';
    };
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined;
    };
  }, [virtualizer]);

  if (!hasLoggedVirtualizerRef.current && virtualizerReady) {
    const virtualizerInitMs = performance.now() - virtualizerInitStart;
    sessionSwitchPerf.mark('ml_virtualizer_done', {
      ms: virtualizerInitMs,
      messageCount: messageOrder.length,
    });
    hasLoggedVirtualizerRef.current = true;
  }

  // 🚀 直渲模式：首帧绘制后在空闲期补齐尾部窗口之外的历史消息
  useEffect(() => {
    if (!useDirectRender || tailWindowExpanded) return;
    if (messageOrder.length <= INITIAL_RENDER_COUNT) return;

    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const schedule = win.requestIdleCallback?.bind(win)
      ?? ((cb: () => void) => window.setTimeout(cb, 32));
    const cancel = win.cancelIdleCallback?.bind(win) ?? window.clearTimeout;

    const id = schedule(() => {
      // 记录补齐前的滚动基准；补齐后在 layout effect 中做锚定补偿
      if (viewportElement) {
        pendingScrollCompensationRef.current = captureScrollCompensation(viewportElement);
      }
      setTailWindowExpanded(true);
    }, { timeout: 300 });

    return () => cancel(id);
  }, [useDirectRender, tailWindowExpanded, messageOrder.length, viewportElement]);

  // ===== 吸底跟随 v2：程序化写入唯一入口（写入即记账）=====
  const writeScroll = useCallback((top: number) => {
    const el = viewportElement;
    if (!el) return;
    el.scrollTop = top;
    // 写后回读：浏览器可能把越界值 clamp 到 [0, floor]，账本记真实落点
    observedTopRef.current = el.scrollTop;
  }, [viewportElement]);

  // 跟随写入：仅在拥有滚动所有权（atBottom）时生效。
  // 🚀 吸底跟随去重：同一份内容增长会多次触发本函数（同一提交里
  // useLayoutEffect 与 ResizeObserver 先后调用、滚动事件的账本补偿紧跟其后）。
  // scrollHeight 与 scrollTop 均未变化说明视口已钉底，重写只会白写并再触发
  // 一轮滚动事件；内容真实增长（scrollHeight 变化）或浏览器 clamp（scrollTop
  // 偏离账本）仍会正常跟随。
  // 视口自身变矮（软键盘弹出 / 输入栏长高挤压列表）时 scrollHeight 与 scrollTop
  // 都不变，但底部若干行已被裁出可视区——去重键必须包含 clientHeight。
  const lastFollowStateRef = useRef<{ top: number; height: number; client: number } | null>(null);
  useLayoutEffect(() => {
    // 清空再恢复同一会话时 store 不会变化，但旧滚动视口已经卸载。
    if (viewportElement) return;
    atBottomRef.current = true;
    hasAnchoredRef.current = false;
    observedTopRef.current = 0;
    lastFollowStateRef.current = null;
    setShowScrollToBottom(false);
    setHasUnseenNewMessages(false);
  }, [viewportElement]);

  const followBottom = useCallback(() => {
    const el = viewportElement;
    if (!el || !atBottomRef.current) return;
    const height = el.scrollHeight;
    const client = el.clientHeight;
    // 浏览器已移动视口、scroll 事件仍在队列时，先到的媒体尺寸通知不能抹掉
    // 读者上滚。内容收缩自动 clamp 到新底部仍正常跟随。
    if (el.scrollTop < Math.min(observedTopRef.current, Math.max(0, height - client)) - 0.5) return;
    const last = lastFollowStateRef.current;
    if (
      last
      && last.height === height
      && last.client === client
      && Math.abs(el.scrollTop - last.top) <= 0.5
    ) {
      return;
    }
    writeScroll(height);
    lastFollowStateRef.current = { top: observedTopRef.current, height, client };
  }, [viewportElement, writeScroll]);

  // 🆕 追踪 streaming 状态变化，用于检测"用户刚发送了新消息"
  const prevIsStreamingRef = useRef(isStreaming);

  // 统一的提交后结算（布局效应，绘制前完成）：
  // 1) 历史插入/尾部窗口补齐的锚定补偿（优先首可见行像素偏移，兜底 scrollHeight 差值）
  // 2) 流式开始的所有权转移（发送即回底）
  // 3) 追加/流式边沿/会话切换时的吸底跟随
  // 4) 滚离期间尾部追加 → 未读圆点
  useLayoutEffect(() => {
    // --- 插入补偿 ---
    const insertedCount = lastInsertedCountRef.current;
    lastInsertedCountRef.current = 0;
    const pending = pendingScrollCompensationRef.current;
    pendingScrollCompensationRef.current = null;
    if (pending && viewportElement) {
      let delta: number | null = null;
      if (pending.anchorMessageId && pending.anchorViewportOffset !== undefined) {
        const viewportRect = viewportElement.getBoundingClientRect();
        const log = viewportElement.querySelector<HTMLElement>('[role="log"]');
        const anchor = Array.from(log?.children ?? [])
          .find((element) => element.getAttribute('data-chat-message-id') === pending.anchorMessageId);
        if (anchor) {
          delta = anchor.getBoundingClientRect().top
            - viewportRect.top
            - pending.anchorViewportOffset;
        } else if (log && pending.virtualStart !== undefined) {
          // 补页后原行可能已被虚拟器回收。按同一 ID 在新布局中的起点恢复，
          // 不把视口下方同时追加的回答或媒体高度算进补偿。
          delta = log.getBoundingClientRect().top + pending.virtualStart
            - viewportRect.top - pending.anchorViewportOffset;
        }
        if (delta !== null) {
          // DOM 锚点相对提交后的实际位置，包含浏览器已经做过的 clamp / 锚定。
          delta += viewportElement.scrollTop - pending.scrollTop;
        }
      }
      if (delta === null) {
        delta = viewportElement.scrollHeight - pending.scrollHeight;
      }
      if (Math.abs(delta) > 0.5) {
        writeScroll(pending.scrollTop + delta);
      }
    }

    // --- 流式开始：发送即回底（所有权转移）---
    const wasStreaming = prevIsStreamingRef.current;
    prevIsStreamingRef.current = isStreaming;
    const retrying = store.getState().messageOperationLock?.operation === 'retry';
    if (isStreaming && !wasStreaming && retrying && !atBottomRef.current) {
      setShowScrollToBottom(true);
    } else if (isStreaming && !wasStreaming) {
      navigationRef.current += 1;
      observedTopRef.current = viewportElement?.scrollTop ?? 0;
      atBottomRef.current = true;
      setShowScrollToBottom(false);
      setHasUnseenNewMessages(false);
    }

    // --- 跟随 / 未读圆点 ---
    const prevCount = prevMessageCountRef.current;
    prevMessageCountRef.current = messageOrder.length;
    const appended = messageOrder.length > prevCount + insertedCount;
    if (atBottomRef.current) {
      followBottom();
    } else if (appended) {
      // P1-8: 用户滚离底部期间尾部有新消息追加 → 回到底部按钮显示未读圆点
      setHasUnseenNewMessages(true);
    }
  }, [messageOrder, tailWindowExpanded, useDirectRender, isStreaming, store, viewportElement, followBottom, writeScroll]);

  // 🚀 会话打开即底部锚定：在绘制前执行，避免"先见顶部再跳底部"的闪动
  useLayoutEffect(() => {
    if (hasAnchoredRef.current) return;
    if (!viewportElement || messageOrder.length === 0) return;
    writeScroll(viewportElement.scrollHeight);
    hasAnchoredRef.current = true;
  }, [store, viewportElement, messageOrder.length, writeScroll]);

  // 直渲兜底 → 虚拟模式交接时按帧重测，清掉旧会话/估算值的测量缓存避免重叠。
  // 注意不依赖消息数/流式状态：virtualizer.measure() 会清空全部行高缓存，
  // 若每条新消息都全量重测，视口外的行会退回估算高度，流式期间滚动条/内容跳动；
  // 行内动态内容（公式/图片）的高度变化由虚拟化器自带的 ResizeObserver 跟踪
  useEffect(() => {
    if (useDirectRender || !virtualizerReady) return;
    const rafId = requestAnimationFrame(() => {
      virtualizer.measure();
    });
    return () => cancelAnimationFrame(rafId);
  }, [useDirectRender, virtualizerReady, virtualizer]);

  // P0-4: 输入栏（键盘 inset / 浮动态）盖到消息视口上的像素数，动态抬高底部安全区
  const [inputOverlapPx, setInputOverlapPx] = useState(0);
  // 直渲时仅 padding 变化不会触发 content-box 的 ResizeObserver。
  useLayoutEffect(() => { followBottom(); }, [inputOverlapPx, followBottom]);

  // 查找条通过 portal 浮在列表上方。短屏或大字号时，原来的 1/3 位置
  // 可能落在查找条里。只在剩余空间不足时临时让回底按钮给匹配内容让位。
  const placeSearchMatch = useCallback((viewport: HTMLElement, mark: HTMLElement) => {
    const bounds = viewport.getBoundingClientRect();
    const panel = floatingSearchPanelRef.current?.getBoundingClientRect();
    const top = Math.max(bounds.top, panel?.bottom ?? bounds.top);
    const bottom = bounds.bottom - measureInputBarOverlapPx(viewport);
    const match = mark.getBoundingClientRect();
    const preferred = bounds.top + (bottom - bounds.top - match.height) / 3;
    const target = preferred >= top ? preferred : top + Math.max(0, bottom - top - match.height) / 3;
    const jump = scrollToBottomBtnRef.current?.closest('[data-slot="thread-content-shell"]');
    setSearchOverlapsJump(!!jump && target + match.height > jump.getBoundingClientRect().top);
    viewport.scrollTop = Math.max(0, Math.min(
      viewport.scrollTop + match.top - target, viewport.scrollHeight - viewport.clientHeight,
    ));
  }, []);

  // 切换会话（不 remount）：清理上一会话的按钮/未读点 UI 状态
  //（atBottomRef 等 ref 已在 render 阶段的 storeChanged 块重置）
  useEffect(() => {
    setShowScrollToBottom(false);
    setHasUnseenNewMessages(false);
  }, [store]);

  // P0-4: 观察输入栏矩形对消息视口的实际遮挡（键盘 inset / 输入栏长高 / 浮动态），
  // 动态抬高消息区底部 padding。输入栏与列表是流内兄弟，常态下 overlap 为 0，无额外开销
  useEffect(() => {
    if (!viewportElement) return;
    const inputBar = findInputBar(viewportElement);

    let rafId: number | null = null;
    const sync = () => {
      rafId = null;
      setInputOverlapPx((prev) => {
        const next = measureInputBarOverlapPx(viewportElement);
        return next === prev ? prev : next;
      });
    };
    const schedule = () => {
      if (rafId === null) rafId = requestAnimationFrame(sync);
    };

    // 视口变矮（软键盘弹出 / 输入栏长高）不改变内容高度，内容 ResizeObserver 与
    // scroll 事件都不会触发；贴底时在此同帧重新钉底，否则最后几行被裁出可视区。
    // followBottom 自带 atBottom 守卫：读者已滚离底部时不写，不与手动滚动抢所有权
    const onViewportResize = () => {
      followBottom();
      if (floatingSearchPanelRef.current?.contains(document.activeElement)) {
        const mark = viewportElement.querySelector<HTMLElement>('[data-chat-search-match][data-search-active="true"]');
        if (mark) placeSearchMatch(viewportElement, mark);
      }
      schedule();
    };

    schedule();
    const resizeObserver = new ResizeObserver(onViewportResize);
    resizeObserver.observe(viewportElement);
    if (floatingSearchPanelRef.current) resizeObserver.observe(floatingSearchPanelRef.current);
    // 键盘 inset 走 inline style（padding/CSS 变量），高度不变时也要重测
    const mutationObserver = new MutationObserver(onViewportResize);
    if (inputBar) {
      resizeObserver.observe(inputBar);
      mutationObserver.observe(inputBar, { attributes: true, attributeFilter: ['style', 'class', 'data-keyboard-active'] });
    }
    window.visualViewport?.addEventListener('resize', onViewportResize);

    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.visualViewport?.removeEventListener('resize', onViewportResize);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [store, viewportElement, followBottom, isSearchOpen, placeSearchMatch]);

  // 🔧 P0：会话切换时清空 PDF 页图模块缓存，释放跨会话滞留的 dataUrl 堆内存
  useEffect(() => {
    return () => {
      clearPdfPageCache();
    };
  }, [store]);

  // 滚动到底部（"回到底部"按钮）：瞬时定位并收回滚动所有权。
  // 与 deepseek/opencode 一致使用瞬时滚动：smooth 动画途中若内容继续增长，
  // 落点会短缺且跟随状态难以结算；瞬时写入即记账，后续增长由 ResizeObserver 跟随
  const scrollToBottom = useCallback(() => {
    navigationRef.current += 1;
    observedTopRef.current = viewportElement?.scrollTop ?? 0;
    atBottomRef.current = true;
    setShowScrollToBottom(false);
    setHasUnseenNewMessages(false);
    followBottom();
  }, [followBottom, viewportElement]);

  // 🚀 虚拟化就绪交接：从直渲兜底切到虚拟定位时，若仍在吸底则重新钉底
  useEffect(() => {
    if (!virtualizerReady || useDirectRender) return;
    const rafId = requestAnimationFrame(() => { followBottom(); });
    return () => cancelAnimationFrame(rafId);
  }, [virtualizerReady, useDirectRender, followBottom]);

  /** 点击"回到底部"按钮 */
  const handleScrollToBottomClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail === 0 && viewportElement) {
      viewportElement.focus({ preventScroll: true });
    } else {
      event.currentTarget.blur();
    }
    scrollToBottom();
  }, [scrollToBottom, viewportElement]);

  const scrollRingMetaRef = useRef({ isStreaming, contentLength });
  scrollRingMetaRef.current = { isStreaming, contentLength };

  // ===== 账本分类器：scroll 事件里区分用户滚动与程序化写入 =====
  // 偏离账本（|scrollTop - min(observedTop, floor)| > 0.5）才算用户滚动；
  // 浏览器收缩 clamp 恰好落在 min(observedTop, floor) 上，天然免疫误判。
  // 设备无关：滚轮/触控板/滚动条拖拽/键盘/触摸/辅助技术全覆盖。
  useEffect(() => {
    const el = viewportElement;
    if (!el) return;

    const onScroll = () => {
      const floor = Math.max(0, el.scrollHeight - el.clientHeight);
      const currentScrollRatio = floor > 0 ? el.scrollTop / floor : 1;
      const nextProgress = computeStreamingScrollRingProgress(
        scrollRingMetaRef.current.isStreaming,
        scrollRingMetaRef.current.contentLength,
        currentScrollRatio,
      );
      scrollToBottomBtnRef.current?.style.setProperty(
        '--scroll-ring-progress',
        String(nextProgress),
      );
      const movedByReader =
        Math.abs(el.scrollTop - Math.min(observedTopRef.current, floor)) > 0.5;
      if (movedByReader) navigationRef.current += 1;
      // 阈值只用于向下滚回。读者主动向上移动一行，也应立即暂停追随。
      const movingUp = el.scrollTop < Math.min(observedTopRef.current, floor) - 0.5;
      const isAtBottom = movedByReader
        ? !movingUp && floor - el.scrollTop <= BOTTOM_THRESHOLD_PX
        : atBottomRef.current || floor - el.scrollTop <= 0.5;
      if (!movedByReader && atBottomRef.current) {
        // 账本内事件且贴底：异步内容增长可能落在两次记账之间，补钉到底
        followBottom();
        return;
      }
      atBottomRef.current = isAtBottom;
      setShowScrollToBottom(!isAtBottom);
      // P1-8: 回到底部即视为"已读"，清除新消息圆点
      if (isAtBottom) setHasUnseenNewMessages(false);
      observedTopRef.current = el.scrollTop;
    };

    observedTopRef.current = el.scrollTop;
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [viewportElement, followBottom]);

  // 内容原地增长（流式 token / 图片加载 / 块展开 / 输入栏遮挡抬 padding）→ 贴底时同帧跟随。
  // ResizeObserver 回调运行于布局后、绘制前，无可见跳动；不吸底时不写。
  // 常驻（不限流式）：非流式期间底部内容增长同样保持贴底。
  // log 节点随会话/模式切换 remount（key=listEpoch），用 state 跟踪保证重新观察。
  const [logElement, setLogElement] = useState<HTMLElement | null>(null);
  const [meshStreamElement, setMeshStreamElement] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if ((!logElement && !meshStreamElement) || typeof ResizeObserver !== 'function') return;
    const resizeObserver = new ResizeObserver(() => { followBottom(); });
    if (logElement) resizeObserver.observe(logElement);
    if (meshStreamElement) resizeObserver.observe(meshStreamElement);
    return () => resizeObserver.disconnect();
  }, [logElement, meshStreamElement, followBottom]);

  // 🖱️ 滚轮 delta 归一化。滚动完全走浏览器原生：监听器 passive、不 preventDefault、
  // 无 JS 缓动循环。吸底解除不靠这里的意图上报——账本分类器在 scroll 事件里
  // 判定读者滚动（见下方 onScroll），任何设备都覆盖，也无需与嵌套滚动容器抢事件。
  useSmoothWheel(containerRef.current);

  // ==========================================================================
  // A45-5（docs/dev/acr/ACR-4.5.md）：agent 程序化滚动到指定消息
  // 旧路径（workbench chat/register.ts 直接 querySelector role="log" 子节点）
  // 在虚拟化长会话（>80 条）下目标行未渲染必然失败；这里暴露按 messageId
  // 的滚动 handle：虚拟化按当前消息 ID 对应的位置定位，直渲先补齐尾部窗口，
  // 滚动后等目标行真实挂载才报成功。
  // ==========================================================================

  // handle 闭包读取的最新渲染态快照（避免依赖变化时反复注册/注销 handle）
  const agentScrollStateRef = useRef({
    useDirectRender,
    virtualizerReady,
    tailWindowExpanded,
    messageOrder,
  });
  agentScrollStateRef.current = {
    useDirectRender,
    virtualizerReady,
    tailWindowExpanded,
    messageOrder,
  };

  const scrollToMessageForAgent = useCallback(
    async (
      messageId: string,
      searchOccurrenceIndex?: number,
      signal?: AbortSignal,
    ): Promise<ChatMessageScrollResult> => {
      if (signal?.aborted || !listActive) return { status: 'view_not_ready' };
      const navigation = ++navigationRef.current;
      const cancelled = () => signal?.aborted || navigation !== navigationRef.current;
      let state = store.getState();
      const sessionId = state.sessionId;
      let order = state.messageOrder;
      let index = order.indexOf(messageId);
      // 尾窗未包含目标时，顺序向前补页。每次只在 messageOrder 或 hasMoreHistory
      // 确有进展时继续；这样既能穿透任意深度的窗口历史，也不会在后端返回空页
      // 或重复页时死循环。
      while (index < 0 && state.hasMoreHistory) {
        const previousOrder = order;
        const previousHasMoreHistory = state.hasMoreHistory;
        try {
          await state.loadEarlierMessages({ waitForPending: true });
        } catch {
          return { status: 'view_not_ready' };
        }
        if (cancelled()) return { status: 'view_not_ready' };
        state = store.getState();
        if (state.sessionId !== sessionId) return { status: 'message_not_found' };
        order = state.messageOrder;
        index = order.indexOf(messageId);
        if (index >= 0) break;
        if (state.loadEarlierError) return { status: 'view_not_ready' };
        const orderProgressed = order.length !== previousOrder.length
          || order.some((id, orderIndex) => id !== previousOrder[orderIndex]);
        const paginationProgressed = state.hasMoreHistory !== previousHasMoreHistory;
        if (!orderProgressed && !paginationProgressed) return { status: 'view_not_ready' };
      }
      if (index < 0) return { status: 'message_not_found' };
      const viewport = viewportElement;
      if (!viewport) return { status: 'view_not_ready' };
      const nextFrame = () =>
        new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => resolve());
          } else {
            setTimeout(resolve, 16);
          }
        });

      // 上限约 30 帧（≈0.5s）：覆盖虚拟化测量收敛与直渲窗口补齐的提交时序
      for (let frame = 0; frame < 30; frame += 1) {
        if (cancelled() || !viewport.isConnected) return { status: 'view_not_ready' };
        const mode = agentScrollStateRef.current;
        if (mode.useDirectRender && !mode.tailWindowExpanded && mode.messageOrder.length > INITIAL_RENDER_COUNT) {
          setTailWindowExpanded(true);
          await nextFrame();
          continue;
        }
        if (!mode.useDirectRender && !mode.virtualizerReady) {
          await nextFrame();
          continue;
        }
        const log = viewport.querySelector<HTMLElement>('[role="log"]');
        const el = Array.from(log?.children ?? []).find(
          (row): row is HTMLElement => row instanceof HTMLElement && row.dataset.chatMessageId === messageId,
        );
        if (!el && !mode.useDirectRender) {
          // 等 store 的新顺序提交；其间仍可能有后台补页改变 index。按最新
          // 偏移记账写入，避免 scrollToIndex 的延迟纠偏覆盖新请求或行内精确落点。
          index = mode.messageOrder.indexOf(messageId);
          const offset = index >= 0 ? virtualizer.getOffsetForIndex(index, 'start') : undefined;
          if (offset && Math.abs(offset[0] - viewport.scrollTop) > 0.5) {
            atBottomRef.current = false;
            writeScroll(offset[0]);
            setShowScrollToBottom(true);
          }
        }
        if (el) {
          // 与既有消息定位一致：滚动只发生在消息视口内，不用 scrollIntoView
          //（scrollIntoView 会连带滚动 OS/workbench 宿主窗口）
          const viewportRect = viewport.getBoundingClientRect();
          const rowRect = el.getBoundingClientRect();
          const target = viewport.scrollTop + rowRect.top - viewportRect.top;
          writeScroll(Math.max(
            0,
            Math.min(target, viewport.scrollHeight - viewport.clientHeight),
          ));

          if (searchOccurrenceIndex !== undefined) {
            viewport.querySelectorAll<HTMLElement>(
              '[data-chat-search-match="true"][data-search-active="true"]',
            ).forEach((mark) => {
              delete mark.dataset.searchActive;
            });
            const searchMatchesInRow = el.querySelectorAll<HTMLElement>(
              '[data-chat-search-match="true"]',
            );
            const activeMark = searchMatchesInRow[searchOccurrenceIndex];
            if (activeMark) {
              activeMark.dataset.searchActive = 'true';
              placeSearchMatch(viewport, activeMark);
            }
          }
          // 定位本身不一定产生 scroll（如目标已在底部），直接结算真实落点。
          observedTopRef.current = viewport.scrollTop;
          const atBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 0.5;
          atBottomRef.current = atBottom;
          setShowScrollToBottom(!atBottom);
          if (atBottom) setHasUnseenNewMessages(false);
          return { status: 'scrolled', element: el };
        }
        await nextFrame();
      }
      return { status: 'view_not_ready' };
    },
    [store, listActive, viewportElement, virtualizer, writeScroll, placeSearchMatch],
  );

  // 先让会话加载与首次吸底完成，再复用会话内查找的分页、虚拟列表和命中定位。
  // 目标变更或卸载时取消旧请求，避免补页结束后又把学生拉回上一处。
  const settledSearchTarget = useRef<ChatSearchTarget | undefined>(undefined);
  const unavailableMessage = t('search.messageUnavailable');
  const emptyHistory = messageOrder.length === 0 && !hasMoreHistory && !isLoadingEarlier && !historyFailed;
  useEffect(() => {
    if (!searchTarget) {
      settledSearchTarget.current = undefined;
      return;
    }
    if (!listActive || searchTarget === settledSearchTarget.current) return;
    if (!emptyHistory && (!viewportElement || !virtualizerReady)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const lookup = scrollToMessageForAgent(searchTarget.messageId, 0, signal);
    const navigation = navigationRef.current;
    const settle = (ok: boolean) => {
      if (signal.aborted) return;
      settledSearchTarget.current = searchTarget;
      if (!ok && navigation === navigationRef.current) showGlobalNotification('warning', unavailableMessage);
    };
    // loadEarlierMessages({ waitForPending: true }) 会复用在途页，无需另挂订阅。
    void lookup.then((result) => settle(result.status === 'scrolled'), () => settle(false));
    return () => controller.abort();
  }, [searchTarget, listActive, emptyHistory, viewportElement, virtualizerReady, scrollToMessageForAgent, unavailableMessage]);

  // 恢复数据与滚动视口分别提交。冷启动定位只消费一次 ready 事件，
  // 需等两者都就绪，避免直渲短会话先返回 view_not_ready。
  // 空会话没有消息视口，仍要及时返回 message_not_found。
  const waitingForViewport = !emptyHistory && !viewportElement;
  useEffect(() => {
    if (!chatSessionId || !listActive || waitingForViewport) return undefined;
    const shell = containerRef.current?.closest<HTMLElement>('[data-wb-window-id]');
    let disposed = false;
    const unregister = registerChatMessageListScrollHandle(chatSessionId, {
      windowId: shell?.dataset.wbWindowId,
      isFocused: () => shell?.dataset.focused === 'true',
      scrollToMessage: (id, signal) => disposed
        ? Promise.resolve({ status: 'view_not_ready' })
        : scrollToMessageForAgent(id, undefined, signal),
      openSearch: (query) => {
        if (disposed || !store.getState().messageOrder.length) return;
        setSearchQuery(query);
        setIsSearchOpen(true);
      },
    });
    return () => {
      disposed = true;
      unregister();
    };
  }, [chatSessionId, store, listActive, waitingForViewport, scrollToMessageForAgent]);

  // 📊 性能打点：首次渲染完成
  // 只有当 isDataLoaded 为 true 时才触发 first_render，避免 race condition
  useEffect(() => {
    // 📊 细粒度打点：useEffect 触发
    sessionSwitchPerf.mark('ml_effect_trigger', { isDataLoaded });

    if (hasMarkedFirstRenderRef.current) return;
    if (!isDataLoaded) return; // 等待数据加载完成

    // 使用 requestAnimationFrame 确保 DOM 已经渲染；卸载时取消，避免向已卸载实例的 ref 写入
    const rafId = requestAnimationFrame(() => {
      if (hasMarkedFirstRenderRef.current) return; // 双重检查

      sessionSwitchPerf.mark('first_render', {
        messageCount: messageOrder.length,
        isEmpty: messageOrder.length === 0,
      });
      sessionSwitchPerf.endTrace(); // 结束追踪
      hasMarkedFirstRenderRef.current = true;
    });
    return () => cancelAnimationFrame(rafId);
  }, [isDataLoaded, messageOrder.length]);

  // 📊 细粒度打点：render 开始
  const getVirtualItemsStart = performance.now();
  const virtualItems = virtualizerReady ? virtualizer.getVirtualItems() : [];
  // getVirtualItems 已按新顺序构建行位置，在提交前将原锚点的新坐标存入快照。
  const pendingAnchor = pendingScrollCompensationRef.current;
  if (!useDirectRender && virtualizerReady && pendingAnchor?.anchorMessageId) {
    const index = messageOrder.indexOf(pendingAnchor.anchorMessageId);
    const row = index >= 0 ? virtualizer.measurementsCache[index] : undefined;
    pendingAnchor.virtualStart = row?.key === pendingAnchor.anchorMessageId ? row.start : undefined;
  }
  const getVirtualItemsMs = performance.now() - getVirtualItemsStart;
  sessionSwitchPerf.mark('ml_get_virtual_items', { ms: getVirtualItemsMs, count: virtualItems.length });
  const hasViewport = !!viewportElement;

  // 说明：短会话直渲避免虚拟化成本，长会话启用虚拟滚动以控制 DOM 规模。
  // 虚拟化就绪前用直渲尾部窗口兜底，消除切换长会话时的空白帧。
  const showDirectFlow = useDirectRender || !virtualizerReady;
  // 直渲窗口起点：窗口已补齐（且真直渲模式）时从头渲染；否则只渲染尾部 INITIAL_RENDER_COUNT 条
  const directRenderStart = useDirectRender && tailWindowExpanded
    ? 0
    : Math.max(0, messageOrder.length - INITIAL_RENDER_COUNT);

  sessionSwitchPerf.mark('ml_render_start', {
    messageCount: messageOrder.length,
    virtualItemCount: virtualItems.length,
    hasViewport,
    useDirectRender,
    virtualizerReady,
  });

  // 📊 细粒度打点：首帧在 render 路径上被调度（避免仅依赖 effect/rAF）
  if (!hasMarkedFirstRenderScheduledRef.current && isDataLoaded) {
    sessionSwitchPerf.mark('first_render_scheduled', {
      messageCount: messageOrder.length,
      hasViewport,
      useDirectRender,
    });
    hasMarkedFirstRenderScheduledRef.current = true;
  }

  // 空状态（当存在活跃或历史外部 CLI 回合 / 智能体交流折页时展示内联对话流而非空白欢迎页）
  if (forceEmptyPreview || (emptyHistory && !hasSessionMeshActivity)) {
    const variantKey = emptyStateGroupName
      ? 'messageList.empty.primaryActionInGroupVariants'
      : 'messageList.empty.primaryActionVariants';
    const interpolationOptions = emptyStateGroupName
      ? { groupName: emptyStateGroupName }
      : undefined;
    const fallback = emptyStateGroupName
      ? t('messageList.empty.primaryActionInGroup', {
          groupName: emptyStateGroupName,
        })
      : t('messageList.empty.primaryAction');
    const localizedVariants = t(variantKey, {
      ...interpolationOptions,
      returnObjects: true,
      defaultValue: [],
    });
    const localizedVariant = getLocalizedEmptyStateVariant(
      localizedVariants,
      emptyStateVariantIndex,
    );
    const emptyStatePrimaryAction = localizedVariant
      ? emptyStateGroupName
        ? interpolateEmptyStateGroupName(localizedVariant, emptyStateGroupName)
        : localizedVariant
      : fallback;

    const emptyStateBrandIcon = (
      <DeepStudentMark className="h-9 w-9 text-muted-foreground/80 transition-colors duration-200 hover:text-foreground/80" />
    );

    return (
      <div
        className={cn(
          'flex h-full w-full flex-col',
          className
        )}
      >
        <CustomScrollArea
          ref={containerRef}
          className="min-h-0 flex-1"
          viewportClassName="px-4 py-4 overscroll-contain md:px-8 md:pb-8 md:pt-4"
          hideTrackWhenIdle
        >
          {emptyStateCardAvailable && renderEmptyStateCard ? (
            <MobileEmptyStateToggle
              actions={isSmallScreen ? <MobileNoteActions /> : undefined}
              title={emptyStatePrimaryAction}
              brandIcon={emptyStateBrandIcon}
              renderCard={renderEmptyStateCard}
              hasAccent={emptyStateCardAccent}
              resetKey={emptyStateCardResetKey}
              contentClassName={isSmallScreen ? 'py-4' : 'py-16'}
            />
          ) : (
            <ThreadEmptyStateShell
              actions={isSmallScreen ? <MobileNoteActions /> : undefined}
              title={emptyStatePrimaryAction}
              brandIcon={emptyStateBrandIcon}
              brandIconClassName="border-0 bg-transparent shadow-none"
              contentClassName={isSmallScreen ? 'py-4' : 'py-16'}
            />
          )}
        </CustomScrollArea>
      </div>
    );
  }

  const searchBar = isSearchOpen ? (
    <MessageSearchBar
      floatingPanelRef={floatingSearchPanelRef}
      placement={desktopChatHeaderTarget && !isSmallScreen ? 'header' : 'floating'}
      query={searchQuery}
      matchCount={searchMatches.length}
      activeMatchIndex={resolvedActiveSearchIndex}
      activeMessageId={activeSearchMessageId}
      activeOccurrenceIndex={activeSearchMatch?.occurrenceIndex ?? 0}
      hasUnloadedHistory={hasMoreHistory}
      onQueryChange={setSearchQuery}
      onPrevious={() => moveToSearchMatch(-1)}
      onNext={() => moveToSearchMatch(1)}
      onClose={closeSearch}
      onNavigate={scrollToMessageForAgent}
    />
  ) : null;
  // header 形态 portal 到桌面壳顶栏插槽；floating 形态（小屏 / 无顶栏插槽）由
  // MessageSearchBar 自身 portal 到 document.body——小屏下本组件位于
  // MobileSlidingLayout 的 track 内（常驻 transform），in-tree fixed 会错位。
  const searchBarPortal = searchBar && desktopChatHeaderTarget && !isSmallScreen
    ? createPortal(searchBar, desktopChatHeaderTarget)
    : searchBar;

  const scrollFloor = viewportElement
    ? Math.max(0, viewportElement.scrollHeight - viewportElement.clientHeight)
    : 0;
  const currentScrollRatio = scrollFloor > 0 && viewportElement
    ? viewportElement.scrollTop / scrollFloor
    : 1;
  const scrollRingProgress = computeStreamingScrollRingProgress(
    isStreaming,
    contentLength,
    currentScrollRatio,
  );

  return (
    <div
      className="relative h-full"
      data-slot="message-list"
      style={{ '--chat-input-overlap': `${inputOverlapPx}px` } as React.CSSProperties}
      data-active-chat-search={isSearchOpen && activeSearchMatch && (!desktopChatHeaderTarget || isSmallScreen) ? 'true' : undefined}
      data-chat-jump-visible={showScrollToBottom ? 'true' : undefined}
    >
    {searchBarPortal}
    {/* WCAG 4.1.3: 屏幕阅读器通知区域（虚拟化模式下不能在容器上用 aria-live） */}
    <div
      role="status"
      aria-live={listActive ? 'polite' : 'off'}
      aria-atomic="true"
      className="sr-only"
    >
      {srAnnouncement}
    </div>
    <CustomScrollArea
      ref={containerRef}
      viewportRef={viewportCallbackRef}
      viewportProps={{ tabIndex: 0, role: 'region', 'aria-label': t('common:searchFeedback.messages') }}
      className={cn('h-full', className)}
      viewportClassName={cn('overscroll-contain', !showScrollToBottom && '[overflow-anchor:none]')}
      hideTrackWhenIdle
    >
      {/* 历史分页横幅：加载中 / 失败重试 / 加载更早 / 已到最早。
          常驻占位避免 exhausted 时内容跳动；滚动补偿由既有锚定逻辑承担 */}
      {(hasMoreHistory || isLoadingEarlier || historyFailed || earlierHistoryExhausted) && (
        <div
          ref={historyBannerRef}
          className="flex min-h-11 items-center justify-center px-4 text-xs text-muted-foreground"
          data-testid="history-pagination-banner"
        >
          {isLoadingEarlier || hasMoreHistory || historyFailed ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto min-h-11 min-w-0 whitespace-normal px-3 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere] lg:h-auto"
              aria-disabled={isLoadingEarlier || undefined}
              aria-busy={isLoadingEarlier}
              onClick={(event) => { void loadEarlier(event.currentTarget); }}
            >
              {t(isLoadingEarlier ? 'history.loading' : historyFailed ? 'history.loadFailedRetry' : 'history.loadEarlier')}
            </DsButton>
          ) : (
            <span>{t('history.exhausted')}</span>
          )}
        </div>
      )}
      {showDirectFlow ? (
        // 直接渲染模式（禁用虚拟化）+ 虚拟化就绪前的尾部窗口兜底（不再渲染空白）
        // P0-4: 底部安全区随输入栏遮挡（键盘 inset 等）动态抬高
        <div
          key={`direct-${listEpochRef.current}`}
          ref={setLogElement}
          role="log"
          aria-live="off"
          aria-busy={isStreaming}
          aria-relevant="additions"
          style={{ width: '100%', paddingBottom: inputOverlapPx, contain: 'layout style' }}
        >
          <AnimatePresence>
            {messageOrder.slice(directRenderStart).map((messageId, sliceIndex) => {
              const messageIndex = directRenderStart + sliceIndex;
              const isUserMessage = store.getState().getMessage(messageId)?.role === 'user';
              const isSearchMatch = linkedHit?.messageId === messageId || searchMatchSet.has(messageId);
              const isActiveSearchMatch = activeSearchMessageId === messageId;
              const searchHighlightClass = isActiveSearchMatch
                ? 'rounded-[var(--chat-radius-md)] bg-primary/5 ring-2 ring-primary/45'
                : isSearchMatch
                  ? 'rounded-[var(--chat-radius-md)] ring-1 ring-primary/20'
                  : undefined;
              // 只有挂载后追加的消息播放入场动画；历史消息（含窗口补齐插入的）静态呈现
              const isNewlyAppended = messageIndex >= initialMessageCountRef.current;
              const content = (
                <MessageItem
                  messageId={messageId}
                  store={store}
                  searchQuery={isSearchMatch ? linkedHit?.query ?? searchQuery : ''}
                  isActiveSearchMatch={isActiveSearchMatch}
                  isFirst={messageIndex === 0}
                  isLatest={messageIndex === messageOrder.length - 1}
                />
              );
              if (isUserMessage) {
                return (
                  <motion.div
                    key={messageId}
                    data-chat-message-id={messageId}
                    data-search-match={isSearchMatch ? 'true' : undefined}
                    data-search-active={isActiveSearchMatch ? 'true' : undefined}
                    // A45-5：ACR 实体锚点（agentFlash 定位演出用）
                    data-agent-entity={`chat:${messageId}`}
                    className={searchHighlightClass}
                    variants={newMessageVariants}
                    initial={isNewlyAppended && !prefersReducedMotion ? 'initial' : false}
                    animate="animate"
                    exit="exit"
                  >
                    {content}
                  </motion.div>
                );
              }
              // P1-7: 新追加的助手消息轻量入场——复用 motion.css 共享类
              // .chat-msg-enter（fade + 4px 上移，150ms，自带 reduced-motion 降级）；
              // 一次性 CSS 动画，流式内容更新不重播，历史消息保持静态
              return (
                <div
                  key={messageId}
                  data-chat-message-id={messageId}
                  data-search-match={isSearchMatch ? 'true' : undefined}
                  data-search-active={isActiveSearchMatch ? 'true' : undefined}
                  // A45-5：ACR 实体锚点（agentFlash 定位演出用）
                  data-agent-entity={`chat:${messageId}`}
                  className={cn(isNewlyAppended && ASSISTANT_ENTER_CLASS, searchHighlightClass)}
                >
                  {content}
                </div>
              );
            })}
          </AnimatePresence>
        </div>
      ) : (
        // 虚拟滚动模式
        // aria-live 显式关闭：虚拟化会随滚动挂载/卸载旧消息，若保持 polite
        // 屏幕阅读器会把回收复用的历史消息当作"新增"重复播报；
        // 新消息通知统一由顶部 sr-only status 区域承担
        <div
          key={`virtual-${listEpochRef.current}`}
          ref={setLogElement}
          role="log"
          aria-live="off"
          aria-busy={isStreaming}
          style={{
            height: `${virtualizer.getTotalSize() + inputOverlapPx}px`,
            width: '100%',
            position: 'relative',
          }}
        >
          {/* #470：虚拟行内关闭块级 content-visibility——行高由虚拟器实测定位，
              离屏块的占位高度会让同一行反复被测成不同高度（上滚回弹） */}
          <BlockRenderSkipContext.Provider value={false}>
          {virtualItems.map((virtualRow) => {
            const messageId = messageOrder[virtualRow.index];
            if (!messageId) return null;

            const isUserMessage = store.getState().getMessage(messageId)?.role === 'user';
            const isSearchMatch = linkedHit?.messageId === messageId || searchMatchSet.has(messageId);
            const isActiveSearchMatch = activeSearchMessageId === messageId;
            const searchHighlightClass = isActiveSearchMatch
              ? 'rounded-[var(--chat-radius-md)] bg-primary/5 ring-2 ring-primary/45'
              : isSearchMatch
                ? 'rounded-[var(--chat-radius-md)] ring-1 ring-primary/20'
                : undefined;
            const isNewlyAppended = virtualRow.index >= initialMessageCountRef.current;

            return (
              <div
                key={messageId}
                data-index={virtualRow.index}
                data-chat-message-id={messageId}
                data-search-match={isSearchMatch ? 'true' : undefined}
                data-search-active={isActiveSearchMatch ? 'true' : undefined}
                // A45-5：ACR 实体锚点（agentFlash 定位演出用）
                data-agent-entity={`chat:${messageId}`}
                className={searchHighlightClass}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  // Sticky controls use the row's layout position. A translateY
                  // offset would move them below the viewport in long threads.
                  top: virtualRow.start,
                  left: 0,
                  width: '100%',
                }}
              >
                {isUserMessage ? (
                  <motion.div
                    variants={newMessageVariants}
                    initial={isNewlyAppended && !prefersReducedMotion ? 'initial' : false}
                    animate="animate"
                  >
                    <MessageItem
                      messageId={messageId}
                      store={store}
                      searchQuery={isSearchMatch ? linkedHit?.query ?? searchQuery : ''}
                      isActiveSearchMatch={isActiveSearchMatch}
                      isFirst={virtualRow.index === 0}
                      isLatest={virtualRow.index === messageOrder.length - 1}
                    />
                  </motion.div>
                ) : (
                  // P1-7: 新追加的助手消息轻量入场（与直渲模式一致，复用 chat-msg-enter）；
                  // keyframes 只碰 opacity + 独立 translate，不改变虚拟行布局。
                  <div className={cn(isNewlyAppended && ASSISTANT_ENTER_CLASS)}>
                    <MessageItem
                      messageId={messageId}
                      store={store}
                      searchQuery={isSearchMatch ? linkedHit?.query ?? searchQuery : ''}
                      isActiveSearchMatch={isActiveSearchMatch}
                      isFirst={virtualRow.index === 0}
                      isLatest={virtualRow.index === messageOrder.length - 1}
                    />
                  </div>
                )}
              </div>
            );
          })}
          </BlockRenderSkipContext.Provider>
        </div>
      )}
      <div ref={setMeshStreamElement}>
        {hasSessionMeshActivity && (
          <React.Suspense fallback={null}>
            <LazySessionMeshStreamSection sessionId={chatSessionId} onAddToInput={addMeshPrompt} />
          </React.Suspense>
        )}
      </div>
      {/* 底部安全留白：确保消息流末行（如工具完成徽章）滚动到底后不被悬浮「回到底部」圆钮压住 */}
      <div aria-hidden="true" data-testid="message-list-bottom-clearance" className="chat-message-list-bottom-clearance pointer-events-none h-14 shrink-0" />
    </CustomScrollArea>
    {/* 回到底部浮动按钮（P0-4: 键盘/输入栏遮挡时整体上抬，始终锚定在输入栏上沿） */}
    <div
      className="pointer-events-none absolute inset-x-0 bottom-2 px-4 md:bottom-3 md:px-8"
      style={{
        zIndex: Z_INDEX.inputBar - 10,
        transform: inputOverlapPx > 0 ? `translateY(-${inputOverlapPx}px)` : undefined,
      }}
    >
      <ThreadContentShell className="pointer-events-none overflow-visible">
        <div
          className="t-panel-slide ml-auto w-fit"
          data-open={showScrollToBottom ? 'true' : 'false'}
          aria-hidden={!showScrollToBottom}
          style={{
            ['--panel-translate-y' as string]: '12px',
            ['--panel-open-dur' as string]: '300ms',
            ['--panel-close-dur' as string]: '220ms',
          }}
        >
          {/* P1-8: 视觉 40px、透明伪元素扩大命中区到 ≥44px 触控目标 */}
          <button
            ref={scrollToBottomBtnRef}
            type="button"
            onClick={handleScrollToBottomClick}
            title={scrollToBottomLabel}
            data-slot="message-list-scroll-to-bottom"
            data-streaming={isStreaming ? 'true' : undefined}
            tabIndex={showScrollToBottom ? 0 : -1}
            style={{
              ['--scroll-ring-progress' as string]: String(scrollRingProgress),
            }}
            className={cn(
              'chat-scroll-bottom-ring',
              showScrollToBottom ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none',
              'ml-auto flex h-10 w-10 items-center justify-center rounded-full',
              'relative after:absolute after:-inset-1 after:rounded-full after:content-[\'\']',
              'border border-[color:var(--button-utility-border)] bg-[color:var(--button-utility-surface)]',
              'text-[color:var(--button-utility-foreground)] transition-colors duration-150',
              'hover:border-[color:var(--button-utility-border)] hover:bg-[color:var(--button-utility-hover)] hover:text-[color:var(--button-utility-foreground)]',
              'active:bg-[color:var(--button-utility-active)]',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/30',
            )}
            aria-label={scrollToBottomLabel}
          >
            <ArrowDown size={16} weight="bold" />
            {/* P1-8: 滚离底部期间到达新消息的未读圆点 */}
            {hasUnseenNewMessages && (
              <span
                aria-hidden="true"
                data-slot="message-list-unseen-dot"
                className="absolute -right-px -top-px h-2.5 w-2.5 rounded-full border-2 border-[color:var(--button-utility-surface)] bg-primary"
              />
            )}
          </button>
        </div>
      </ThreadContentShell>
    </div>
    </div>
  );
};

// 🚀 性能优化：使用 React.memo 防止父组件重渲染导致的不必要重渲染
// 自定义比较函数：只有当 store 引用或其他 props 真正变化时才重渲染
export const MessageList = memo(MessageListInner, (prevProps, nextProps) => {
  // 如果 store 引用相同，认为 props 没有变化
  // store 内部状态变化通过订阅机制处理，不需要组件重渲染
  return (
    prevProps.store === nextProps.store &&
    prevProps.searchTarget === nextProps.searchTarget &&
    prevProps.className === nextProps.className &&
    prevProps.emptyStateGroupName === nextProps.emptyStateGroupName &&
    prevProps.estimatedItemSize === nextProps.estimatedItemSize &&
    prevProps.overscan === nextProps.overscan &&
    prevProps.forceEmptyPreview === nextProps.forceEmptyPreview &&
    prevProps.emptyStateCardAvailable === nextProps.emptyStateCardAvailable &&
    prevProps.emptyStateCardAccent === nextProps.emptyStateCardAccent &&
    prevProps.emptyStateCardResetKey === nextProps.emptyStateCardResetKey &&
    prevProps.renderEmptyStateCard === nextProps.renderEmptyStateCard
  );
});

export default MessageList;

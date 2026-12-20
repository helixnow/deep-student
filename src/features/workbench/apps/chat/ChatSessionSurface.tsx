/**
 * ChatSessionSurface — 单会话完整渲染面（P7，O16 打磨）
 *
 * 给定 sessionId，渲染一个完整的 ChatV2 会话（消息流 + 输入栏 + 审批栏 + blocks）。
 * 只做 UI 层组合复用：核心渲染完全复用 `ChatContainer`
 * （其内部已组合 useConnectedSession / MessageList / InputBarV2(含阻塞审批栏) /
 * AgentTaskPanel / ChatErrorBoundary），不触碰 chat 管线 / store / adapter。
 *
 * 多窗并存安全性：
 * - store 按 sessionId 隔离（sessionManager），两个 surface 不同 sessionId 互不干扰；
 * - TauriAdapter 由 AdapterManager 按 sessionId 引用计数管理，卸载只减引用不销毁；
 * - StreamPreferencesProvider 为 React Context，逐窗独立。
 *
 * O16 窗口内体验（全部在适配层，零 legacy 改动）：
 * - 隐藏窗口暂停纯视觉流式提交，store 保留全部内容，恢复可见后立即补齐；
 * - 缩放稳定锚点：useResizeScrollAnchor 在窗口几何变化时保持消息流距底距离，
 *   吸底不被顶飞、翻阅位置不漂移；
 * - 窄窗紧凑布局 + 焦点/输入隔离视觉：wb-chat-surface 容器查询与
 *   data-wb-chat-active 状态见 ChatSessionSurface.css。
 */
import React, { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SidebarSimple } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { ContainerSizeContext } from '@/hooks/useBreakpoint';
import {
  activatePdfPageRefSession,
  ChatContainer,
  ChatReadingResizeHandle,
  ChatRightPanelControls,
  getChatSecondaryWidth,
  MIN_CHAT_SPLIT_WIDTH,
  StreamPreferencesProvider,
} from '@/features/chat';
import { SandboxWorkbenchSurface, type CanvasScrollPosition } from '@/features/sandbox/components/SandboxWorkbenchSurface';
import {
  createChatSandboxOwnerKey,
  selectSandboxWorkbenchOwnerState,
  useSandboxWorkbenchStore,
} from '@/features/sandbox/store/useSandboxWorkbenchStore';
import { useDeferredStreamPreset } from './useDeferredStreamPreset';
import { useResizeScrollAnchor } from './useResizeScrollAnchor';
import { useDragRenderPause } from '../../hooks/useDragRenderPause';
import './ChatSessionSurface.css';

export interface ChatSessionSurfaceProps {
  /** 会话 ID（sess_xxx） */
  sessionId: string;
  titlebarTarget?: HTMLElement | null;
  /** 窗口是否为焦点（lifecycle === 'focused'）；驱动输入区焦点确认视觉 */
  isActive?: boolean;
  /** 窗口是否可见（focused | visible）；用于 preset 展示状态 */
  isVisible?: boolean;
  /** background 窗口暂停流式视觉提交；不暂停 store / adapter */
  isSuspended?: boolean;
  /** scheduler 节流建议；用于拖缩暂停及 preset 展示状态 */
  renderThrottleMs?: number;
  className?: string;
}

/**
 * data-wb-chat-session 属性用于窗口级 DOM 定位（onActivation 的 scrollToMessage
 * 需要把查询范围限定在本窗口内，避免多窗同 DOM 结构互相误中）。
 */
export const ChatSessionSurface: React.FC<ChatSessionSurfaceProps> = ({
  sessionId,
  titlebarTarget,
  isActive = false,
  isVisible = true,
  isSuspended = false,
  renderThrottleMs = 0,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const rootRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const windowWidth = useContext(ContainerSizeContext)?.width ?? 0;
  const canvasScroll = useRef<CanvasScrollPosition | null>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [preferredWidth, setPreferredWidth] = useState<number>();
  const [fullView, setFullView] = useState(false);
  const sandboxOwnerKey = createChatSandboxOwnerKey(sessionId);
  const sandboxActiveSession = useSandboxWorkbenchStore(
    (state) => selectSandboxWorkbenchOwnerState(state, sandboxOwnerKey).activeSession,
  );
  const sandboxWorkbenchOpen = useSandboxWorkbenchStore(
    (state) => selectSandboxWorkbenchOwnerState(state, sandboxOwnerKey).isOpen,
  );
  const activateSandboxOwner = useSandboxWorkbenchStore((state) => state.activateOwner);
  const openSandboxWorkbench = useSandboxWorkbenchStore((state) => state.openWorkbench);
  const closeSandboxWorkbench = useSandboxWorkbenchStore((state) => state.closeWorkbench);
  const panelOpen = Boolean(sandboxWorkbenchOpen && sandboxActiveSession);
  const canSplit = Boolean(titlebarTarget) && windowWidth >= MIN_CHAT_SPLIT_WIDTH;
  const panelWidth = canSplit ? getChatSecondaryWidth(windowWidth, preferredWidth) : 0;
  const split = panelOpen && canSplit && !fullView;
  useLayoutEffect(() => {
    if (chatRef.current) chatRef.current.inert = panelOpen && !split;
    if (!panelOpen) setFullView(false);
  }, [panelOpen, split]);
  const handleWindowInteraction = useCallback(() => {
    activatePdfPageRefSession(sessionId);
    activateSandboxOwner(sandboxOwnerKey);
  }, [activateSandboxOwner, sandboxOwnerKey, sessionId]);

  useEffect(() => {
    if (isActive) activatePdfPageRefSession(sessionId);
  }, [isActive, sessionId]);

  // preset 保留给调试 / profiler 展示；真正的隐藏流式暂停由 suspended 驱动。
  const preset = useDeferredStreamPreset(isVisible, renderThrottleMs);

  // 壳层拖/缩：同步挂 data-wb-render-paused（CSS 停动画）；流式另走 imperative 检查
  useDragRenderPause(rootRef, renderThrottleMs);

  // 窗口缩放/平铺落位时保持消息流的距底距离（稳定滚动锚点）
  useResizeScrollAnchor(chatRef);

  return (
    <StreamPreferencesProvider preset={preset} mode="blocked" suspended={isSuspended}>
      <div
        ref={rootRef}
        data-wb-chat-session={sessionId}
        data-wb-chat-active={isActive ? 'true' : 'false'}
        data-sandbox-owner-key={sandboxOwnerKey}
        onPointerDownCapture={handleWindowInteraction}
        onFocusCapture={handleWindowInteraction}
        className={cn('wb-chat-surface relative flex h-full min-h-0 w-full overflow-hidden', className)}
      >
        <div
          ref={chatRef}
          className="h-full min-w-0 flex-1"
          style={panelOpen && fullView ? { marginInlineEnd: panelWidth } : undefined}
        >
          <ChatContainer sessionId={sessionId} className="h-full" />
        </div>
        {titlebarTarget && sandboxActiveSession && (
          <ChatRightPanelControls
            target={titlebarTarget}
            expanded={panelOpen}
            onToggle={() => (panelOpen ? closeSandboxWorkbench : openSandboxWorkbench)(sandboxOwnerKey)}
            width={split ? panelWidth : 0}
            setToolbarHost={setToolbarHost}
          />
        )}
        {split && windowWidth > MIN_CHAT_SPLIT_WIDTH && (
          <ChatReadingResizeHandle
            label={t('page.resizeCanvasLayout')}
            totalWidth={windowWidth}
            layout="canvas"
            rightWidth={panelWidth}
            onResize={setPreferredWidth}
          />
        )}
        {/* Keep the preview inside this window's DOM and owner scope. */}
        {panelOpen ? (
          <div
            data-wb-chat-sandbox-owner={sandboxOwnerKey}
            className={cn(
              'wb-chat-sandbox-panel overflow-hidden',
              split ? 'shrink-0 border-l border-[color:var(--shell-inspector-border)]' : 'wb-chat-sandbox-overlay absolute inset-0',
            )}
            style={split ? { width: panelWidth } : undefined}
          >
            <SandboxWorkbenchSurface
              embedded
              toolbarHost={titlebarTarget ? toolbarHost : undefined}
              scrollPosition={canvasScroll}
              fullView={!split}
              onToggleFullView={canSplit ? () => setFullView((current) => !current) : undefined}
              ownerKey={sandboxOwnerKey}
              className="h-full"
            />
          </div>
        ) : sandboxActiveSession && !titlebarTarget ? (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="wb-chat-sandbox-expand absolute right-2 top-2"
            onClick={() => openSandboxWorkbench(sandboxOwnerKey)}
            aria-label={t('page.expandSandboxWorkbench')}
            title={t('page.expandSandboxWorkbench')}
          >
            <SidebarSimple size={18} />
          </DsButton>
        ) : null}
      </div>
    </StreamPreferencesProvider>
  );
};

export default ChatSessionSurface;

/**
 * 内置浏览器 chrome 窗（BROWSER · B2b）
 *
 * Browser chrome + native page slot. Rust hosts the actual page as either a
 * child WebView (macOS/Windows) or a detached WebviewWindow fallback.
 * 状态消费 `@/features/browser`（B2a sessionStore / useBrowserSession）。
 */
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ArrowLeft,
  ArrowRight,
  ArrowSquareOut,
  BookmarkSimple,
  Camera,
  CaretDown,
  Crosshair,
  DotsThree,
  DownloadSimple,
  EyeSlash,
  FileText,
  Globe,
  LinkBreak,
  LinkSimple,
  LockSimple,
  LockOpen,
  Plus,
  Prohibit,
  Robot,
  ShareNetwork,
  WarningCircle,
  WifiSlash,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  createBrowserChatHandoffId,
  enqueueBrowserChatHandoff,
  markBrowserChatHandoffConsumed,
  tryDeliverBrowserChatHandoffNow,
} from '@/shared/browserChatHandoff';
import { isWorkbenchHostEnabled, launchWorkbenchApp } from '@/shared/workbenchHost';
import { useViewStore } from '@/stores/viewStore';
import { cn } from '@/utils/cn';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import {
  activateBrowserCoVision,
  BROWSER_CONTENT_USER_INPUT_EVENT,
  BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
  browserApi,
  browserSurfaceBoundsFromRect,
  browserSurfaceOcclusionsFromRects,
  localizeBrowserGateMessage,
  resolveBrowserLaunchability,
  resolveEffectiveBrowserCapability,
  shouldShowBrowserSurface,
  shouldSuspendBrowserSurfaceForShellMotion,
  useBrowserSession,
  useBrowserSessionStore,
  type BrowserContextMenuLearningAction,
  type BrowserContextMenuLearningPayload,
  type BrowserControlMode,
  type BrowserLocalAccessScope,
  type BrowserRemoteInputEvent,
  type BrowserScreencastFrame,
  type BrowserSurfaceHostMode,
  type BrowserSurfaceOcclusion,
  type BrowserTabInfo,
} from '@/features/browser';
import type { AppWindowProps } from '../../core/types';
import { hubListenKeyed } from '../../core/eventHub';
import { useWorkbenchOverlay } from '../../core/shortcuts';
import { useWindowStore, useWindowTransientPhase } from '../../core/windowStore';
import {
  addNativeSurfaceLayoutListener,
  type NativeSurfaceLayoutEventDetail,
} from '../../core/nativeSurfaceEvents';
import { useAppsPanelOpen } from '../../components/appsPanelStore';
import { useWbSysSize } from '../system/useWbSysSize';
import {
  BROWSER_FOCUS_ADDRESS_EVENT,
  type BrowserFocusAddressEventDetail,
} from './browserChromeEvents';
import {
  BROWSER_POINT_PROMPT_SELECTED_EVENT,
  BrowserRegionPickerOverlay,
  type BrowserPointPromptPayload,
  type BrowserPointPromptRect,
} from './BrowserRegionPickerOverlay';
import { sourcePage } from './browserSource';
import { RemoteExcerptMenu } from './RemoteExcerptMenu';
import { LocalhostOriginGrantDialog } from './LocalhostOriginGrantDialog';
import {
  BROWSER_ANCHOR_NAMESPACE,
  captureCourseVideoNoteMoment,
  createBrowserFlashcardAndEnqueue,
  deriveVideoLessonKey,
  ensureBrowserFallbackAnchorHandler,
  executeBrowserAnchorReveal,
  formatVideoTimestamp,
  isSameVideoLessonUrl,
  saveBrowserExcerptAsNote,
} from './browserStudyActions';
import './BrowserAppWindow.css';
import { getAppKernel } from '@/ui-kernel/bootstrap';

ensureBrowserFallbackAnchorHandler();

export const BROWSER_LEARNING_ASK_AI_EVENT = 'browser:context-menu-ask-ai';
const VIDEO_PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
const IME_TRAILING_ENTER_GUARD_MS = 80;
const VIDEO_SEEK_RETRY_INTERVAL_MS = 250;
const VIDEO_SEEK_RETRY_BUDGET_MS = 5_000;
const MAX_VIDEO_SEEK_ATTEMPTS = 20;

function ensureChatSurfaceOpenForHandoff(): void {
  const workbenchEnabled =
    typeof isWorkbenchHostEnabled === 'function' ? isWorkbenchHostEnabled() : true;
  if (workbenchEnabled) {
    launchWorkbenchApp({ typeId: 'chat', reason: 'api' });
    return;
  }
  try {
    useViewStore.getState().setCurrentView('chat-v2');
  } catch {
    // noop
  }
}

function parseContextMenuLearningPayload(raw: unknown): BrowserContextMenuLearningPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const actionRaw = obj.action;
  if (
    actionRaw !== 'explain' &&
    actionRaw !== 'translate' &&
    actionRaw !== 'ask_ai' &&
    actionRaw !== 'save_to_note' &&
    actionRaw !== 'create_flashcard'
  ) {
    return null;
  }
  const selectionText =
    typeof obj.selectionText === 'string'
      ? obj.selectionText.trim()
      : typeof obj.selection_text === 'string'
        ? obj.selection_text.trim()
        : typeof obj.text === 'string'
          ? obj.text.trim()
          : '';
  const semanticMarkdown =
    typeof obj.semanticMarkdown === 'string' && obj.semanticMarkdown.trim() !== ''
      ? obj.semanticMarkdown.trim()
      : typeof obj.semantic_markdown === 'string' && obj.semantic_markdown.trim() !== ''
        ? obj.semantic_markdown.trim()
        : typeof obj.selectionMarkdown === 'string' && obj.selectionMarkdown.trim() !== ''
          ? obj.selectionMarkdown.trim()
          : typeof obj.selection_markdown === 'string' && obj.selection_markdown.trim() !== ''
            ? obj.selection_markdown.trim()
            : undefined;
  const rawTexList = Array.isArray(obj.rawTexList ?? obj.raw_tex_list)
    ? ((obj.rawTexList ?? obj.raw_tex_list) as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : undefined;
  const codeBlocks = Array.isArray(obj.codeBlocks ?? obj.code_blocks)
    ? ((obj.codeBlocks ?? obj.code_blocks) as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : undefined;
  const nodeSummary =
    typeof (obj.nodeSummary ?? obj.node_summary) === 'string'
      ? ((obj.nodeSummary ?? obj.node_summary) as string)
      : (obj.nodeSummary ?? obj.node_summary) === null
        ? null
        : undefined;
  const pageUrl =
    typeof obj.pageUrl === 'string' && obj.pageUrl.trim() !== ''
      ? obj.pageUrl.trim()
      : typeof obj.page_url === 'string' && obj.page_url.trim() !== ''
        ? obj.page_url.trim()
        : typeof obj.url === 'string'
          ? obj.url.trim()
          : '';
  const pageTitle =
    typeof obj.pageTitle === 'string' && obj.pageTitle.trim() !== ''
      ? obj.pageTitle.trim()
      : typeof obj.page_title === 'string' && obj.page_title.trim() !== ''
        ? obj.page_title.trim()
        : typeof obj.title === 'string'
          ? obj.title.trim()
          : '';
  const sessionId =
    typeof obj.sessionId === 'string'
      ? obj.sessionId
      : typeof obj.session_id === 'string'
        ? obj.session_id
        : typeof obj.browserSessionId === 'string' ? obj.browserSessionId : null;
  return {
    action: actionRaw as BrowserContextMenuLearningAction,
    selectionText,
    ...(semanticMarkdown ? { semanticMarkdown } : {}),
    ...(typeof obj.highlightUrl === 'string' ? { highlightUrl: obj.highlightUrl } : {}),
    ...(rawTexList ? { rawTexList } : {}),
    ...(codeBlocks ? { codeBlocks } : {}),
    ...(nodeSummary !== undefined ? { nodeSummary } : {}),
    pageUrl,
    pageTitle,
    sessionId,
  };
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

const NavControls: React.FC<{
  canGoBack: boolean;
  canGoForward: boolean;
  canReload: boolean;
  loading: boolean;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
}> = ({
  canGoBack,
  canGoForward,
  canReload,
  loading,
  onBack,
  onForward,
  onReload,
  onStop,
}) => {
  const { t } = useTranslation('workbench');
  return (
    <div className="wb-browser-nav" role="group" aria-label={t('browser.nav')}>
      {/* loading 期不锁后退/前进：点击会先停止当前加载再导航（对齐常规浏览器） */}
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        disabled={!canGoBack}
        onClick={onBack}
        aria-label={t('browser.back')}
        title={t('browser.back')}
      >
        <ArrowLeft size={16} weight="bold" aria-hidden />
      </DsButton>
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        disabled={!canGoForward}
        onClick={onForward}
        aria-label={t('browser.forward')}
        title={t('browser.forward')}
      >
        <ArrowRight size={16} weight="bold" aria-hidden />
      </DsButton>
      {loading ? (
        <DsButton
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onStop}
          aria-label={t('browser.stop')}
          title={t('browser.stop')}
        >
          <X size={16} weight="bold" aria-hidden />
        </DsButton>
      ) : canReload ? (
        <DsButton
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onReload}
          aria-label={t('browser.reload')}
          title={t('browser.reload')}
        >
          <ArrowClockwise size={16} weight="bold" aria-hidden />
        </DsButton>
      ) : null}
    </div>
  );
};

const AddressBar: React.FC<{
  draft: string;
  loading: boolean;
  disabled?: boolean;
  security: 'secure' | 'insecure' | 'neutral';
  inputRef: React.RefObject<HTMLInputElement | null>;
  onDraftChange: (value: string) => void;
  onSubmit: (value: string) => void;
}> = ({ draft, loading, disabled = false, security, inputRef, onDraftChange, onSubmit }) => {
  const { t } = useTranslation('workbench');
  const isComposingRef = useRef(false);
  const compositionEndAtRef = useRef(0);
  const securityLabel =
    security === 'secure'
      ? t('browser.secureConnection')
      : security === 'insecure'
        ? t('browser.insecureConnection')
        : t('browser.connectionUnknown');

  const isWithinImeGuardWindow = () =>
    isComposingRef.current ||
    (compositionEndAtRef.current > 0 &&
      Date.now() - compositionEndAtRef.current < IME_TRAILING_ENTER_GUARD_MS);

  return (
    <form
      className="wb-browser-address"
      data-loading={loading ? 'true' : 'false'}
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled || isWithinImeGuardWindow()) return;
        const next = draft.trim();
        if (next) onSubmit(next);
      }}
    >
      <span
        className={`wb-browser-lock${security === 'insecure' ? ' is-insecure' : ''}`}
        role="img"
        aria-label={securityLabel}
        title={securityLabel}
      >
        {security === 'secure' ? (
          <LockSimple size={14} weight="fill" />
        ) : security === 'insecure' ? (
          <LockOpen size={14} weight="bold" />
        ) : (
          <Globe size={14} weight="bold" />
        )}
      </span>
      <input
        ref={inputRef}
        className="wb-browser-address-input ds-search-input"
        type="text"
        value={draft}
        disabled={disabled}
        onChange={(e) => onDraftChange(e.target.value)}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
          compositionEndAtRef.current = Date.now();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          if (
            isWithinImeGuardWindow() ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        placeholder={t('browser.addressPlaceholder')}
        aria-label={t('browser.addressPlaceholder')}
        /* 长 URL 被省略号截断时，悬停仍可读到完整地址 */
        title={draft || undefined}
        spellCheck={false}
        autoComplete="off"
        inputMode="url"
        onFocus={(event) => event.currentTarget.select()}
        data-wb-browser-address
      />
      {loading ? (
        <span
          className="wb-browser-spinner"
          role="status"
          aria-label={t('window.loading')}
        />
      ) : null}
      {/* 底缘加载跑马：native 页面无自带 chrome，可见加载反馈全靠壳层（transform/opacity） */}
      <span className="wb-browser-address-progress" aria-hidden>
        <span className="wb-browser-address-progress-runner" />
      </span>
    </form>
  );
};

const ToolbarControlStatus: React.FC<{
  controlMode: BrowserControlMode;
  onTakeOver: () => void;
}> = ({ controlMode, onTakeOver }) => {
  const { t } = useTranslation('workbench');
  if (controlMode !== 'agent') {
    return (
      <span className="sr-only" role="status" data-control-mode="user">
        {t('browser.userControl')}
      </span>
    );
  }

  return (
    <div
      className="wb-browser-control is-agent"
      role="status"
      data-control-mode="agent"
    >
      <span className="wb-browser-control-label">
        <Robot size={14} weight="fill" aria-hidden />
        <span className="min-w-0 truncate">{t('browser.agentActive')}</span>
      </span>
      <DsButton
        variant="ghost"
        size="sm"
        className="wb-browser-takeover"
        onClick={onTakeOver}
      >
        {t('browser.takeOver')}
      </DsButton>
    </div>
  );
};

const DetachedPageHint: React.FC<{ onShowContent: () => void }> = ({ onShowContent }) => {
  const { t } = useTranslation('workbench');
  return (
    <div className="wb-browser-detached" data-wb-browser-detached>
      <p className="wb-browser-hint-text">
        {t('browser.detachedHint')}
      </p>
      <DsButton
        variant="ghost"
        size="sm"
        className="wb-browser-hint-action"
        onClick={onShowContent}
      >
        <ArrowSquareOut size={14} weight="bold" aria-hidden />
        {t('browser.showContent')}
      </DsButton>
    </div>
  );
};

const HeadlessPageHint: React.FC<{ onShowContent: () => void }> = ({ onShowContent }) => {
  const { t } = useTranslation('workbench');
  return (
    <div className="wb-browser-state-view" data-wb-browser-headless>
      <EyeSlash size={28} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
      <p className="wb-browser-state-text">
        {t('browser.headlessHint')}
      </p>
      <DsButton
        variant="ghost"
        size="sm"
        className="wb-browser-hint-action"
        onClick={onShowContent}
      >
        <ArrowSquareOut size={14} weight="bold" aria-hidden />
        {t('browser.promoteForeground')}
      </DsButton>
    </div>
  );
};

const UnsupportedPageHint: React.FC = () => {
  const { t } = useTranslation('workbench');
  return (
    <div className="wb-browser-state-view" data-wb-browser-unsupported>
      <Prohibit size={28} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
      <p className="wb-browser-state-text">
        {t('browser.unsupportedHint')}
      </p>
    </div>
  );
};

const TabFavicon: React.FC<{ url?: string | null; loading?: boolean }> = ({ url, loading }) => {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [url]);

  if (loading) {
    return <span className="wb-browser-tab-spinner" aria-hidden />;
  }
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        aria-hidden
        className="wb-browser-tab-favicon"
        onError={() => setFailed(true)}
      />
    );
  }
  return <Globe size={12} weight="regular" aria-hidden className="wb-browser-tab-favicon-fallback" />;
};

const TabStrip: React.FC<{
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  sharedTabId?: string | null;
  inTitlebar?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
}> = ({
  tabs,
  activeTabId,
  sharedTabId = null,
  inTitlebar = false,
  onSelectTab,
  onCloseTab,
  onNewTab,
}) => {
  const { t } = useTranslation('workbench');
  const listRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const allTabsRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver !== 'function') return;
    const measure = () => {
      const available = list.clientWidth + (allTabsRef.current?.offsetWidth ?? 0);
      const minWidth = tabs.length * 112 + Math.max(0, tabs.length - 1) * 4;
      setOverflow(available > 0 && minWidth > available);
      list.querySelector('[aria-selected="true"]')?.parentElement
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    return () => observer.disconnect();
  }, [tabs.length]);
  const getTitle = (tab: BrowserTabInfo) => tab.url === 'about:blank'
    ? t('browser.tabs.untitled')
    : tab.title.trim() || tab.url.trim() || t('browser.tabs.untitled');
  const prefixes = new Map<string, number>();
  const occurrences = new Map<string, number>();
  const parts = (label: string) => label.split(/\s+[·|–—-]\s+/);
  const order = tabs.map(tab => tab.tabId).join('|');
  for (const tab of tabs) {
    const key = getTitle(tab).slice(0, 5);
    for (const part of new Set(parts(getTitle(tab)))) {
      occurrences.set(part, (occurrences.get(part) ?? 0) + 1);
    }
    prefixes.set(key, (prefixes.get(key) ?? 0) + 1);
  }
  useLayoutEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.parentElement
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId, order, overflow]);
  if (tabs.length === 0) return null;

  return (
    <div
      className={cn('wb-browser-tab-strip', inTitlebar && 'is-titlebar')}
      role="tablist"
      aria-label={t('browser.tabs.list')}
      data-wb-browser-tab-strip
    >
      <div className="wb-browser-tab-list" ref={listRef} data-overflow={overflow}>
        {tabs.map((tab, index) => {
          const isActiveTab = activeTabId ? tab.tabId === activeTabId : tab.active;
          const isSharedTab = Boolean(sharedTabId && tab.tabId === sharedTabId);
          const label = getTitle(tab);
          const sameStart = (prefixes.get(label.slice(0, 5)) ?? 0) > 1;
          const caption = sameStart
            ? parts(label).reverse().find(part => part.length <= 12 && occurrences.get(part) === 1) ?? label
            : label;
          const closeLabel = `${t('browser.closeTab')} · ${label}`;
          return (
            <div
              key={tab.tabId}
              className={cn('wb-browser-tab', isActiveTab && 'is-active')}
              data-active={isActiveTab ? 'true' : 'false'}
              data-shared={isSharedTab ? 'true' : 'false'}
              onPointerDown={inTitlebar ? (e) => e.stopPropagation() : undefined}
              onDoubleClick={inTitlebar ? (e) => e.stopPropagation() : undefined}
            >
              <DsButton
                variant="ghost"
                size="sm"
                role="tab"
                aria-selected={isActiveTab}
                title={label}
                aria-label={label}
                tabIndex={isActiveTab ? 0 : -1}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
                  const next = {
                    ArrowLeft: (index + tabs.length - 1) % tabs.length,
                    ArrowRight: (index + 1) % tabs.length,
                    Home: 0,
                    End: tabs.length - 1,
                  }[event.key];
                  if (next == null && event.key !== 'Delete') return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (next == null) {
                    onCloseTab(tab.tabId);
                    return;
                  }
                  listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
                  if (next !== index) onSelectTab(tabs[next]!.tabId);
                }}
                className="wb-browser-tab-trigger"
                onClick={() => onSelectTab(tab.tabId)}
              >
                <TabFavicon url={tab.faviconUrl} loading={tab.loading} />
                <span className="min-w-0 truncate" dir={sameStart && caption === label ? "rtl" : "auto"}><bdi>{caption}</bdi></span>
                {isSharedTab ? (
                  <LinkSimple
                    size={12}
                    weight="bold"
                    aria-hidden
                    className="wb-browser-tab-shared"
                    data-testid="wb-browser-tab-shared-badge"
                  />
                ) : null}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={closeLabel}
                title={closeLabel}
                tabIndex={isActiveTab ? 0 : -1}
                className="wb-browser-tab-close"
                onClick={() => onCloseTab(tab.tabId)}
              >
                <X size={12} weight="bold" aria-hidden />
              </DsButton>
            </div>
          );
        })}
      </div>
      {overflow && (
        <AppMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <AppMenuTrigger asChild>
            <DsButton ref={allTabsRef} size="sm" variant="ghost" className="wb-browser-all-tabs"
              data-testid="wb-browser-all-tabs" aria-label={t('browser.allTabs')}
              onPointerDown={inTitlebar ? event => event.stopPropagation() : undefined}>
              {tabs.length}<CaretDown size={12} aria-hidden />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end">
            {tabs.map(tab => {
              let site = '';
              try { site = new URL(tab.url).host; } catch { /* empty tab */ }
              return <AppMenuItem key={tab.tabId} checked={tab.tabId === activeTabId}
                onClick={() => onSelectTab(tab.tabId)}>
                <span className="wb-browser-tab-summary">{getTitle(tab)}
                  <small>{site}{tab.tabId === sharedTabId ? ' · ' + t('browser.sharedTabMarker') : ''}</small>
                </span>
              </AppMenuItem>;
            })}
          </AppMenuContent>
        </AppMenu>
      )}
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={t('browser.newTab')}
        title={t('browser.newTab')}
        className="wb-browser-tab-add"
        onPointerDown={inTitlebar ? (e) => e.stopPropagation() : undefined}
        onDoubleClick={inTitlebar ? (e) => e.stopPropagation() : undefined}
        onClick={onNewTab}
      >
        <Plus size={14} weight="bold" aria-hidden />
      </DsButton>
    </div>
  );
};

function pointerButtonName(button: number): 'left' | 'middle' | 'right' {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

function eventModifiers(event: {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): string[] {
  const mods: string[] = [];
  if (event.altKey) mods.push('Alt');
  if (event.ctrlKey) mods.push('Control');
  if (event.metaKey) mods.push('Meta');
  if (event.shiftKey) mods.push('Shift');
  return mods;
}

const REMOTE_POINTER_MOVE_THROTTLE_MS = 60;

const RemoteScreencastViewport: React.FC<{
  frame: BrowserScreencastFrame | null;
  controlMode: BrowserControlMode;
  onRemoteInput: (event: BrowserRemoteInputEvent) => void;
  onFrameAck?: (frame: BrowserScreencastFrame) => void;
  onViewportResize?: (width: number, height: number) => void;
  onAutoTakeOver?: () => void;
}> = ({
  frame,
  controlMode,
  onRemoteInput,
  onFrameAck,
  onViewportResize,
  onAutoTakeOver,
}) => {
  const { t } = useTranslation('workbench');
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef(false);
  const lastMoveAtRef = useRef(0);
  const lastCompositionRef = useRef<{ text: string; at: number } | null>(null);
  const pendingFrameRef = useRef<BrowserScreencastFrame | null>(null);
  const paintRafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const lastReportedSizeRef = useRef('');
  const [imeAnchor, setImeAnchor] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !onViewportResize || typeof ResizeObserver !== 'function') return;
    const notifySize = () => {
      const rect = viewport.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width <= 0 || height <= 0) return;
      const key = `${width}x${height}`;
      if (key === lastReportedSizeRef.current) return;
      lastReportedSizeRef.current = key;
      onViewportResize(width, height);
    };
    const observer = new ResizeObserver(() => {
      if (resizeRafRef.current != null) return;
      resizeRafRef.current = requestAnimationFrame(() => {
        resizeRafRef.current = null;
        notifySize();
      });
    });
    observer.observe(viewport);
    notifySize();
    return () => {
      observer.disconnect();
      if (resizeRafRef.current != null) cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    };
  }, [onViewportResize]);

  useEffect(() => {
    if (!frame) return;
    pendingFrameRef.current = frame;
    let cancelled = false;
    const decodeAndPaint = () => {
      const targetFrame = pendingFrameRef.current;
      if (!targetFrame || cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        if (paintRafRef.current != null) cancelAnimationFrame(paintRafRef.current);
        paintRafRef.current = requestAnimationFrame(() => {
          paintRafRef.current = null;
          if (cancelled || !canvasRef.current) return;
          const targetCanvas = canvasRef.current;
          if (targetCanvas.width !== targetFrame.width || targetCanvas.height !== targetFrame.height) {
            targetCanvas.width = targetFrame.width;
            targetCanvas.height = targetFrame.height;
          }
          const ctx = targetCanvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, targetFrame.width, targetFrame.height);
          }
          onFrameAck?.(targetFrame);
        });
      };
      img.src = `data:${targetFrame.mimeType};base64,${targetFrame.data}`;
    };
    decodeAndPaint();
    return () => {
      cancelled = true;
      if (paintRafRef.current != null) cancelAnimationFrame(paintRafRef.current);
      paintRafRef.current = null;
    };
  }, [frame, onFrameAck]);

  const mapPointerCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      if (!frame || !canvasRef.current) return null;
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
      if (frame.width <= 0 || frame.height <= 0) return null;
      const rect = canvasRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const scale = Math.min(rect.width / frame.width, rect.height / frame.height);
      if (!Number.isFinite(scale) || scale <= 0) return null;
      const renderedW = frame.width * scale;
      const renderedH = frame.height * scale;
      const offsetX = rect.left + (rect.width - renderedW) / 2;
      const offsetY = rect.top + (rect.height - renderedH) / 2;
      if (
        clientX < offsetX ||
        clientX > offsetX + renderedW ||
        clientY < offsetY ||
        clientY > offsetY + renderedH
      ) {
        return null;
      }
      const x = Math.round(((clientX - offsetX) / renderedW) * frame.width);
      const y = Math.round(((clientY - offsetY) / renderedH) * frame.height);
      return {
        x: Math.max(0, Math.min(frame.width, x)),
        y: Math.max(0, Math.min(frame.height, y)),
      };
    },
    [frame],
  );

  const handleViewportFocus = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget && imeInputRef.current) {
        imeInputRef.current.focus({ preventScroll: true });
      }
    },
    [],
  );

  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (viewportRef.current) {
        const vpRect = viewportRef.current.getBoundingClientRect();
        if (vpRect.width > 0 && vpRect.height > 0) {
          setImeAnchor({
            left: Math.max(0, Math.min(vpRect.width - 2, Math.round(event.clientX - vpRect.left))),
            top: Math.max(0, Math.min(vpRect.height - 2, Math.round(event.clientY - vpRect.top))),
          });
        }
      }
      if (imeInputRef.current) {
        imeInputRef.current.focus({ preventScroll: true });
      } else {
        event.currentTarget.focus();
      }
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      if (controlMode === 'agent') {
        onAutoTakeOver?.();
      }
      dragStart.current = event.button === 0 ? coords : null;
      onRemoteInput({
        type: 'mousePressed',
        x: coords.x,
        y: coords.y,
        button: pointerButtonName(event.button),
        buttons: event.buttons,
        clickCount: Math.max(1, event.detail || 1),
        modifiers: eventModifiers(event),
      });
    },
    [controlMode, mapPointerCoords, onAutoTakeOver, onRemoteInput],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const now = Date.now();
      if (now - lastMoveAtRef.current < REMOTE_POINTER_MOVE_THROTTLE_MS) return;
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      lastMoveAtRef.current = now;
      onRemoteInput({
        type: 'mouseMoved',
        x: coords.x,
        y: coords.y,
        ...(event.buttons ? { buttons: event.buttons } : {}),
        ...(dragStart.current && (event.buttons & 1) ? { button: 'left' as const } : {}),
        modifiers: eventModifiers(event),
      });
    },
    [mapPointerCoords, onRemoteInput],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const coords = mapPointerCoords(event.clientX, event.clientY);
      const origin = dragStart.current;
      dragStart.current = null;
      if (!coords) return;
      // A short or slow-network drag can end between throttled move frames.
      if (event.button === 0 && origin && Math.hypot(coords.x - origin.x, coords.y - origin.y) > 3) {
        onRemoteInput({ type: 'mouseMoved', ...coords, button: 'left', buttons: 1, modifiers: eventModifiers(event) });
      }
      onRemoteInput({
        type: 'mouseReleased',
        x: coords.x,
        y: coords.y,
        button: pointerButtonName(event.button),
        clickCount: Math.max(1, event.detail || 1),
        modifiers: eventModifiers(event),
      });
    },
    [mapPointerCoords, onRemoteInput],
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onNativeWheel = (event: WheelEvent) => {
      const coords = mapPointerCoords(event.clientX, event.clientY);
      if (!coords) return;
      event.preventDefault();
      onRemoteInput({
        type: 'mouseWheel',
        x: coords.x,
        y: coords.y,
        deltaX: Math.round(event.deltaX),
        deltaY: Math.round(event.deltaY),
        modifiers: eventModifiers(event),
      });
    };
    viewport.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', onNativeWheel);
    };
  }, [mapPointerCoords, onRemoteInput]);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (event: React.CompositionEvent<HTMLDivElement>) => {
      isComposingRef.current = false;
      const input = imeInputRef.current;
      const text = event.data || input?.value || '';
      if (input) input.value = '';
      lastCompositionRef.current = { text, at: Date.now() };
      if (!text) return;
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const handleImeChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const nativeEvent = event.nativeEvent as InputEvent;
      if (isComposingRef.current || nativeEvent.isComposing) return;
      const text = event.currentTarget.value;
      event.currentTarget.value = '';
      if (!text) return;
      const recent = lastCompositionRef.current;
      if (recent && recent.text === text && Date.now() - recent.at < IME_TRAILING_ENTER_GUARD_MS) {
        return;
      }
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      onRemoteInput({ type: 'insertText', text });
    },
    [onRemoteInput],
  );

  const isTrailingCompositionEnter = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter') return false;
    const recent = lastCompositionRef.current;
    return recent !== null && Date.now() - recent.at < IME_TRAILING_ENTER_GUARD_MS;
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229 ||
        event.key === 'Unidentified'
      ) {
        return;
      }
      if (isTrailingCompositionEnter(event)) {
        event.preventDefault();
        return;
      }
      // 允许本机 Cmd/Ctrl+V 触发浏览器原生 paste 事件，由 handlePaste 转发剪贴板文本
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
        return;
      }
      const modifiers = eventModifiers(event);
      const isPrintable =
        event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      event.preventDefault();
      if (isPrintable) {
        onRemoteInput({ type: 'insertText', text: event.key });
        return;
      }
      onRemoteInput({ type: 'keyDown', key: event.key, modifiers });
    },
    [isTrailingCompositionEnter, onRemoteInput],
  );

  const handleKeyUp = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229 ||
        event.key === 'Unidentified'
      ) {
        return;
      }
      if (isTrailingCompositionEnter(event)) {
        event.preventDefault();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
        return;
      }
      const isPrintable =
        event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (isPrintable) return;
      event.preventDefault();
      onRemoteInput({ type: 'keyUp', key: event.key, modifiers: eventModifiers(event) });
    },
    [isTrailingCompositionEnter, onRemoteInput],
  );

  return (
    <div
      ref={viewportRef}
      className="wb-browser-remote-viewport"
      role="application"
      tabIndex={0}
      aria-label={t('browser.remoteViewportHint')}
      data-wb-browser-remote-viewport
      onFocus={handleViewportFocus}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPaste={handlePaste}
      onContextMenu={(event) => event.preventDefault()}
    >
      <input
        ref={imeInputRef}
        type="text"
        className="wb-browser-ime-input"
        style={{ left: `${imeAnchor.left}px`, top: `${imeAnchor.top}px` }}
        aria-label={t('browser.remoteViewportHint')}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        tabIndex={-1}
        onChange={handleImeChange}
        onPaste={handlePaste}
      />
      {frame ? (
        <canvas
          ref={canvasRef}
          width={frame.width}
          height={frame.height}
          className="wb-browser-remote-canvas wb-browser-remote-image"
          aria-label={t('browser.remoteViewportHint')}
          data-wb-browser-remote-canvas
        />
      ) : (
        <div className="wb-browser-remote-placeholder" role="status">
          <Globe size={24} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
          <span className="wb-browser-empty-title">{t('browser.remoteConnecting')}</span>
        </div>
      )}
    </div>
  );
};

let surfaceSequence = Date.now() * 1000;

function nextSurfaceSequence(): number {
  surfaceSequence += 1;
  return surfaceSequence;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

function isWorkbenchShellMotionActive(slot: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  return shouldSuspendBrowserSurfaceForShellMotion({
    globalDragging: root.hasAttribute('data-wb-dragging'),
    globalSettling: root.hasAttribute('data-wb-settling'),
    ownWindowDragging: Boolean(slot?.closest('.wb-window.wb-shell-dragging')),
  });
}

function isOwnWorkbenchWindowDragging(slot: HTMLElement | null): boolean {
  return Boolean(slot?.closest('.wb-window.wb-shell-dragging'));
}

function elementIsRendered(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  const opacity = Number.parseFloat(style.opacity);
  return (
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    (!Number.isFinite(opacity) || opacity > 0.01)
  );
}

function stackingIndex(element: HTMLElement): number {
  const value = Number.parseFloat(window.getComputedStyle(element).zIndex);
  return Number.isFinite(value) ? value : 0;
}

const DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR = [
  '[data-browser-surface-occluder]',
  '[data-overlay-container="true"]',
  '[role="menu"]',
  '[data-testid="wb-dock-context-menu"]',
  '[data-testid="wb-dock-window-list"]',
  '[data-wb-tile-menu]',
  '[data-testid="workbench-dev-panel"]',
  '[data-wb-menubar]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[data-wb-switcher-root]',
  '[data-wb-desk-menu]',
  '.wb-switcher-bar',
  '[data-testid="wb-snap-preview"]',
  '.wb-dock-mag',
  '.wb-dock-tip',
].join(',');

const DOM_SURFACE_INPUT_SHIELD_SELECTOR = [
  '[data-browser-surface-input-shield]',
  '[data-overlay-container="true"]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[role="menu"]',
  '[data-testid="wb-dock-context-menu"]',
  '[data-testid="wb-dock-window-list"]',
  '[data-wb-tile-menu]',
  '[data-wb-desk-menu-backdrop]',
  '[data-testid="wb-menubar-flyout-backdrop"]',
].join(',');

// A modal's backdrop needs the entire browser slot, not only the dialog
// panel. The native child cannot be dimmed by a DOM backdrop, so yield the
// full slot while any app-modal dialog is active.
const MODAL_SURFACE_BLOCKER_SELECTOR = [
  '[data-overlay-container="true"]',
  '.wb-apps-root',
  '.wb-wpm-overlay',
  '[data-wb-expose-root]',
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
].join(',');

interface BrowserSurfaceOcclusionLayers {
  occlusions: BrowserSurfaceOcclusion[];
  inputOcclusions: BrowserSurfaceOcclusion[];
  blocksBrowserInput: boolean;
}

function hasVisibleElement(selector: string): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).some((element) => {
    if (!elementIsRendered(element)) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
}

/**
 * Native child WebViews do not participate in the DOM stacking context. Mirror
 * every DOM surface above the browser page slot into the clip host. Menus have
 * a separate full-page input shield so their DOM outside-click handlers still
 * close them while the page remains visible outside the menu itself.
 */
function browserSurfaceOcclusions(
  slot: HTMLElement,
  slotRect: DOMRectReadOnly,
): BrowserSurfaceOcclusionLayers {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  if (hasVisibleElement(MODAL_SURFACE_BLOCKER_SELECTOR)) {
    const fullSlot = browserSurfaceOcclusionsFromRects(slotRect, viewport, [slotRect]);
    return {
      occlusions: fullSlot,
      inputOcclusions: fullSlot,
      blocksBrowserInput: true,
    };
  }

  const ownWindow = slot.closest<HTMLElement>('[data-wb-window]');
  const ownZIndex = ownWindow ? stackingIndex(ownWindow) : 0;
  const candidates: DOMRectReadOnly[] = [];

  for (const windowElement of document.querySelectorAll<HTMLElement>('[data-wb-window]')) {
    if (windowElement === ownWindow || !elementIsRendered(windowElement)) continue;
    if (stackingIndex(windowElement) <= ownZIndex) continue;
    candidates.push(windowElement.getBoundingClientRect());
  }

  const dock = document.querySelector<HTMLElement>('[data-testid="wb-dock"]');
  if (dock && elementIsRendered(dock)) {
    candidates.push(dock.getBoundingClientRect());
  }
  // Keep the auto-hide activation strip reachable even while the Dock itself
  // is hidden behind the native browser child surface.
  const dockHotzone = document.querySelector<HTMLElement>('[data-testid="wb-dock-hotzone"]');
  if (dockHotzone && elementIsRendered(dockHotzone)) {
    candidates.push(dockHotzone.getBoundingClientRect());
  }

  for (const element of document.querySelectorAll<HTMLElement>(
    DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR,
  )) {
    if (!elementIsRendered(element)) continue;
    candidates.push(element.getBoundingClientRect());
  }

  const occlusions = browserSurfaceOcclusionsFromRects(
    slotRect,
    viewport,
    candidates,
  );
  const blocksBrowserInput = hasVisibleElement(DOM_SURFACE_INPUT_SHIELD_SELECTOR);
  const inputOcclusions = blocksBrowserInput
    ? browserSurfaceOcclusionsFromRects(slotRect, viewport, [slotRect])
    : occlusions;

  return { occlusions, inputOcclusions, blocksBrowserInput };
}

function browserConnectionSecurity(
  currentUrl: string,
  hasSession: boolean,
): 'secure' | 'insecure' | 'neutral' {
  if (!hasSession || !currentUrl) return 'neutral';
  try {
    const protocol = new URL(currentUrl).protocol.toLowerCase();
    if (protocol === 'https:') return 'secure';
    if (protocol === 'http:') return 'insecure';
  } catch {
    // Runtime navigation policy remains authoritative for malformed URLs.
  }
  return 'neutral';
}

interface NativeBrowserSurfaceOptions {
  windowId: string;
  slotRef: React.RefObject<HTMLDivElement | null>;
  sessionId: string | null;
  isVisible: boolean;
  overlayOpen: boolean;
}

interface NativeBrowserSurfaceHandle {
  hostMode: BrowserSurfaceHostMode | null;
  domOccluded: boolean;
  recordHostMode: (mode: BrowserSurfaceHostMode) => void;
  refreshHostMode: () => Promise<BrowserSurfaceHostMode | null>;
}

function useNativeBrowserSurface({
  windowId,
  slotRef,
  sessionId,
  isVisible,
  overlayOpen,
}: NativeBrowserSurfaceOptions): NativeBrowserSurfaceHandle {
  const [suspended, setSuspended] = useState(false);
  const [domOccluded, setDomOccluded] = useState(false);
  const [shellMotion, setShellMotion] = useState(() => ({
    suspended: isWorkbenchShellMotionActive(slotRef.current),
    ownWindowDragging: isOwnWorkbenchWindowDragging(slotRef.current),
  }));
  const [hostMode, setHostMode] = useState<BrowserSurfaceHostMode | null>(null);
  // 后台与投屏会话由用户操作显式切换。普通布局回调不能提前显示原生窗口。
  const hostModeRef = useRef<BrowserSurfaceHostMode | null>(null);
  const canLayoutNativeSurface = useCallback(() => (
    hostModeRef.current === 'embedded' || hostModeRef.current === 'detached'
  ), []);
  const mountedRef = useRef(true);
  const frameRef = useRef<number | null>(null);
  const hideDeferRafRef = useRef<number | null>(null);
  const scheduleMeasureRef = useRef<() => void>(() => {});
  const lastBoundsKeyRef = useRef('');
  const latestBoundsKeyRef = useRef('');
  const boundsInFlightRef = useRef(false);
  const boundsPendingRef = useRef(false);
  const lastVisibilityRef = useRef<{ sessionId: string; visible: boolean } | null>(null);
  const visibilityQueueRef = useRef<Promise<void>>(Promise.resolve());
  const reportedErrorRef = useRef(false);
  const previousSessionRef = useRef<string | null>(null);
  const layoutSuspensionsRef = useRef(new Set<string>());
  const inputShieldActiveRef = useRef(false);

  const desiredVisible = shouldShowBrowserSurface({
    isVisible,
    hasSession: Boolean(sessionId),
    overlayOpen,
    suspended: suspended || shellMotion.suspended,
  });
  const stateRef = useRef({ sessionId, desiredVisible });
  stateRef.current = { sessionId, desiredVisible };

  const recordMode = useCallback((mode: BrowserSurfaceHostMode) => {
    const changed = hostModeRef.current !== mode;
    hostModeRef.current = mode;
    if (mountedRef.current) {
      setHostMode(mode);
      if (changed) {
        lastBoundsKeyRef.current = '';
        lastVisibilityRef.current = null;
        scheduleMeasureRef.current();
      }
    }
    reportedErrorRef.current = false;
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void browserApi
      .getSurfaceHostMode()
      .then((mode) => {
        if (!cancelled && stateRef.current.sessionId === sessionId) recordMode(mode);
      })
      .catch(() => {
        // 旧后端没有模式查询时，仍由首次原生布局回执确定模式。
        if (!cancelled && stateRef.current.sessionId === sessionId && hostModeRef.current === null) recordMode('embedded');
      });
    return () => {
      cancelled = true;
    };
  }, [recordMode, sessionId]);

  const reportSurfaceError = useCallback((operation: string, error: unknown) => {
    if (reportedErrorRef.current) return;
    reportedErrorRef.current = true;
    console.warn(`[BrowserSurface] ${operation} failed:`, error);
  }, []);

  const requestVisibility = useCallback(
    (targetSessionId: string, visible: boolean, focus = false) => {
      if (!canLayoutNativeSurface()) return;
      const last = lastVisibilityRef.current;
      if (!focus && last?.sessionId === targetSessionId && last.visible === visible) return;
      lastVisibilityRef.current = { sessionId: targetSessionId, visible };

      visibilityQueueRef.current = visibilityQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          // A pending show must still belong to the visible native session.
          // A hide already queued for the previous session must still reach it.
          const latest = stateRef.current;
          if (visible && (targetSessionId !== latest.sessionId || !latest.desiredVisible || !mountedRef.current)) return;
          if (targetSessionId === latest.sessionId && !canLayoutNativeSurface()) return;
          try {
            const mode = await browserApi.setSurfaceVisibility(
              targetSessionId,
              visible,
              focus,
            );
            if (stateRef.current.sessionId === targetSessionId && canLayoutNativeSurface()) recordMode(mode);
          } catch (error) {
            if (stateRef.current.sessionId !== targetSessionId) return;
            const current = lastVisibilityRef.current;
            if (
              current?.sessionId === targetSessionId &&
              current.visible === visible
            ) {
              lastVisibilityRef.current = null;
            }
            reportSurfaceError('visibility update', error);
          }
        });
    },
    [canLayoutNativeSurface, recordMode, reportSurfaceError],
  );

  const measureAndReveal = useCallback(() => {
    if (!canLayoutNativeSurface()) return;
    const current = stateRef.current;
    if (!current.sessionId || !current.desiredVisible) return;
    const slot = slotRef.current;
    if (!slot) return;

    const slotRect = slot.getBoundingClientRect();
    const baseBounds = browserSurfaceBoundsFromRect(
      slotRect,
      {
        width: window.innerWidth,
        height: window.innerHeight,
      },
    );
    if (!baseBounds) {
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      requestVisibility(current.sessionId, false);
      return;
    }
    const { blocksBrowserInput, ...surfaceLayers } = browserSurfaceOcclusions(slot, slotRect);
    const hasVisualOcclusion = blocksBrowserInput || surfaceLayers.occlusions.length > 0;
    setDomOccluded((prev) => (prev === hasVisualOcclusion ? prev : hasVisualOcclusion));
    if (blocksBrowserInput !== inputShieldActiveRef.current) {
      inputShieldActiveRef.current = blocksBrowserInput;
      if (blocksBrowserInput) {
        void browserApi.releaseSurfaceFocus(current.sessionId).catch((error: unknown) => {
          reportSurfaceError('keyboard focus handoff', error);
        });
      }
    }
    const bounds = {
      ...baseBounds,
      ...surfaceLayers,
    };

    const occlusionKey = bounds.occlusions
      .map(({ x, y, width, height }) => `${x},${y},${width},${height}`)
      .join(';');
    const inputOcclusionKey = bounds.inputOcclusions
      .map(({ x, y, width, height }) => `${x},${y},${width},${height}`)
      .join(';');
    const boundsKey = `${current.sessionId}:${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}:${bounds.viewportWidth}:${bounds.viewportHeight}:${occlusionKey}:${inputOcclusionKey}`;
    latestBoundsKeyRef.current = boundsKey;
    if (boundsInFlightRef.current) {
      boundsPendingRef.current = true;
      return;
    }
    if (boundsKey === lastBoundsKeyRef.current) {
      requestVisibility(current.sessionId, true);
      return;
    }
    lastBoundsKeyRef.current = boundsKey;
    boundsInFlightRef.current = true;

    void browserApi.setSurfaceBounds(
      current.sessionId,
      bounds,
      nextSurfaceSequence(),
    ).then((mode) => {
      const latest = stateRef.current;
      if (latest.sessionId !== current.sessionId || !canLayoutNativeSurface()) return;
      recordMode(mode);
      if (latest.desiredVisible && latestBoundsKeyRef.current === boundsKey) {
        requestVisibility(current.sessionId, true);
      }
    }).catch((error: unknown) => {
      if (stateRef.current.sessionId !== current.sessionId || !canLayoutNativeSurface()) return;
      if (lastBoundsKeyRef.current === boundsKey) {
        lastBoundsKeyRef.current = '';
      }
      if (latestBoundsKeyRef.current === boundsKey) {
        latestBoundsKeyRef.current = '';
      }
      requestVisibility(current.sessionId, false);
      reportSurfaceError('bounds update', error);
    }).finally(() => {
      if (stateRef.current.sessionId !== current.sessionId) return;
      boundsInFlightRef.current = false;
      if (!boundsPendingRef.current) return;
      boundsPendingRef.current = false;
      scheduleMeasureRef.current();
    });
  }, [canLayoutNativeSurface, recordMode, reportSurfaceError, requestVisibility, slotRef]);

  useLayoutEffect(() => {
    if (!isTauriRuntime()) return;
    const slot = slotRef.current;
    if (!slot) return;

    const scheduleMeasure = () => {
      if (frameRef.current != null) return;
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        measureAndReveal();
      });
    };
    scheduleMeasureRef.current = scheduleMeasure;

    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(scheduleMeasure)
      : null;
    observer?.observe(slot);
    const dock = document.querySelector<HTMLElement>('[data-testid="wb-dock"]');
    if (dock) observer?.observe(dock);
    const dockObserver = dock && typeof MutationObserver === 'function'
      ? new MutationObserver(scheduleMeasure)
      : null;
    if (dock && dockObserver) {
      dockObserver.observe(dock, {
        attributes: true,
        attributeFilter: ['class', 'data-autohide', 'data-hidden'],
      });
    }
    const isSurfaceOccluder = (node: Node | null): boolean => {
      if (!(node instanceof Element)) return false;
      return node.matches(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR)
        || node.closest(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR) != null;
    };
    const occluderObserver = typeof MutationObserver === 'function'
      ? new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === 'attributes' && isSurfaceOccluder(mutation.target)) {
            scheduleMeasure();
            return;
          }
          if (mutation.type !== 'childList') continue;
          if (isSurfaceOccluder(mutation.target)) {
            scheduleMeasure();
            return;
          }
          for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
            if (isSurfaceOccluder(node)) {
              scheduleMeasure();
              return;
            }
          }
        }
      })
      : null;
    occluderObserver?.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'data-state'],
    });
    let dockTransitionRaf: number | null = null;
    let dockTransitionCount = 0;
    const measureDockDuringTransition = () => {
      scheduleMeasure();
      if (dockTransitionCount > 0) {
        dockTransitionRaf = requestAnimationFrame(measureDockDuringTransition);
      } else {
        dockTransitionRaf = null;
      }
    };
    const isDockTransition = (event: TransitionEvent) =>
      Boolean(
        dock &&
          event.target instanceof Element &&
          dock.contains(event.target) &&
          (event.propertyName === 'transform' || event.propertyName === 'opacity'),
      );
    const onDockTransitionRun = (event: TransitionEvent) => {
      if (!isDockTransition(event)) return;
      dockTransitionCount += 1;
      if (dockTransitionRaf == null) {
        dockTransitionRaf = requestAnimationFrame(measureDockDuringTransition);
      }
    };
    const onDockTransitionDone = (event: TransitionEvent) => {
      if (!isDockTransition(event)) return;
      dockTransitionCount = Math.max(0, dockTransitionCount - 1);
      scheduleMeasure();
    };
    dock?.addEventListener('transitionrun', onDockTransitionRun);
    dock?.addEventListener('transitionend', onDockTransitionDone);
    dock?.addEventListener('transitioncancel', onDockTransitionDone);
    const onDockPointerChange = () => scheduleMeasure();
    dock?.addEventListener('pointerenter', onDockPointerChange);
    dock?.addEventListener('pointerleave', onDockPointerChange);
    dock?.addEventListener('focusin', onDockPointerChange);
    dock?.addEventListener('focusout', onDockPointerChange);
    let snapTransitionRaf: number | null = null;
    let snapTransitionCount = 0;
    const measureSnapDuringTransition = () => {
      scheduleMeasure();
      if (snapTransitionCount > 0) {
        snapTransitionRaf = requestAnimationFrame(measureSnapDuringTransition);
      } else {
        snapTransitionRaf = null;
      }
    };
    const isSnapTransition = (event: TransitionEvent) =>
      event.target instanceof Element &&
      Boolean(event.target.closest('[data-testid="wb-snap-preview"]'));
    const onSnapTransitionRun = (event: TransitionEvent) => {
      if (!isSnapTransition(event)) return;
      snapTransitionCount += 1;
      if (snapTransitionRaf == null) {
        snapTransitionRaf = requestAnimationFrame(measureSnapDuringTransition);
      }
    };
    const onSnapTransitionDone = (event: TransitionEvent) => {
      if (!isSnapTransition(event)) return;
      snapTransitionCount = Math.max(0, snapTransitionCount - 1);
      scheduleMeasure();
    };
    document.addEventListener('transitionrun', onSnapTransitionRun, true);
    document.addEventListener('transitionend', onSnapTransitionDone, true);
    document.addEventListener('transitioncancel', onSnapTransitionDone, true);
    const onOccluderTransition = (event: TransitionEvent | AnimationEvent) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest(DOM_SURFACE_VISUAL_OCCLUDER_SELECTOR)) return;
      scheduleMeasure();
    };
    document.addEventListener('transitionrun', onOccluderTransition, true);
    document.addEventListener('transitionend', onOccluderTransition, true);
    document.addEventListener('transitioncancel', onOccluderTransition, true);
    document.addEventListener('animationstart', onOccluderTransition, true);
    document.addEventListener('animationend', onOccluderTransition, true);
    document.addEventListener('animationcancel', onOccluderTransition, true);
    window.addEventListener('resize', scheduleMeasure);
    scheduleMeasure();

    return () => {
      observer?.disconnect();
      dockObserver?.disconnect();
      occluderObserver?.disconnect();
      dock?.removeEventListener('transitionrun', onDockTransitionRun);
      dock?.removeEventListener('transitionend', onDockTransitionDone);
      dock?.removeEventListener('transitioncancel', onDockTransitionDone);
      dock?.removeEventListener('pointerenter', onDockPointerChange);
      dock?.removeEventListener('pointerleave', onDockPointerChange);
      dock?.removeEventListener('focusin', onDockPointerChange);
      dock?.removeEventListener('focusout', onDockPointerChange);
      if (dockTransitionRaf != null) cancelAnimationFrame(dockTransitionRaf);
      document.removeEventListener('transitionrun', onSnapTransitionRun, true);
      document.removeEventListener('transitionend', onSnapTransitionDone, true);
      document.removeEventListener('transitioncancel', onSnapTransitionDone, true);
      document.removeEventListener('transitionrun', onOccluderTransition, true);
      document.removeEventListener('transitionend', onOccluderTransition, true);
      document.removeEventListener('transitioncancel', onOccluderTransition, true);
      document.removeEventListener('animationstart', onOccluderTransition, true);
      document.removeEventListener('animationend', onOccluderTransition, true);
      document.removeEventListener('animationcancel', onOccluderTransition, true);
      if (snapTransitionRaf != null) cancelAnimationFrame(snapTransitionRaf);
      window.removeEventListener('resize', scheduleMeasure);
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      scheduleMeasureRef.current = () => {};
    };
  }, [measureAndReveal, slotRef]);

  useLayoutEffect(() => {
    if (!isTauriRuntime()) return;
    if (hideDeferRafRef.current != null) {
      cancelAnimationFrame(hideDeferRafRef.current);
      hideDeferRafRef.current = null;
    }
    const previousSession = previousSessionRef.current;
    if (previousSession !== sessionId) {
      if (previousSession) requestVisibility(previousSession, false);
      hostModeRef.current = null;
      setHostMode(null);
      setDomOccluded(false);
      lastVisibilityRef.current = null;
      boundsInFlightRef.current = false;
      lastBoundsKeyRef.current = '';
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      inputShieldActiveRef.current = false;
    }
    previousSessionRef.current = sessionId;

    if (!sessionId || !canLayoutNativeSurface()) return;
    if (!desiredVisible) {
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      // 跨平台零闪烁遮挡：先让 pageSlotRef 渲染缓存静帧替身完成 1 帧提交，再隐藏原生视图并释放焦点。
      if (typeof requestAnimationFrame === 'function') {
        const targetSession = sessionId;
        hideDeferRafRef.current = requestAnimationFrame(() => {
          hideDeferRafRef.current = null;
          if (!mountedRef.current || stateRef.current.desiredVisible) return;
          requestVisibility(targetSession, false);
          void browserApi.releaseSurfaceFocus(targetSession).catch(() => {});
        });
      } else {
        requestVisibility(sessionId, false);
        void browserApi.releaseSurfaceFocus(sessionId).catch(() => {});
      }
      return;
    }
    scheduleMeasureRef.current();
  }, [canLayoutNativeSurface, desiredVisible, hostMode, requestVisibility, sessionId]);

  useEffect(() => {
    if (!isTauriRuntime() || typeof MutationObserver !== 'function') return;
    const root = document.documentElement;
    const syncMotionState = () => {
      setShellMotion({
        suspended: isWorkbenchShellMotionActive(slotRef.current),
        ownWindowDragging: isOwnWorkbenchWindowDragging(slotRef.current),
      });
    };
    const observer = new MutationObserver(syncMotionState);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-wb-dragging', 'data-wb-settling'],
    });
    syncMotionState();
    return () => observer.disconnect();
  }, [slotRef]);

  useEffect(() => {
    if (!isTauriRuntime() || typeof MutationObserver !== 'function') return;
    const observer = new MutationObserver(() => scheduleMeasureRef.current());
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'class',
        'style',
        'data-hidden',
        'data-open',
        'data-state',
        'data-wb-snap-visible',
        'aria-hidden',
        'aria-modal',
      ],
    });
    scheduleMeasureRef.current();
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime() || !sessionId) return;
    return hubListenKeyed<{ kind?: unknown }>(
      BROWSER_CONTENT_USER_INPUT_EVENT,
      sessionId,
      ({ kind }) => {
        if (kind !== 'pointerdown' && kind !== 'keydown' && kind !== 'compositionstart') return;
        const state = useWindowStore.getState();
        const browserWindow = state.windows[windowId];
        if (!browserWindow || browserWindow.minimized) return;
        if (state.focusStack.at(-1) !== windowId) state.focusWindow(windowId);
      },
    );
  }, [sessionId, windowId]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const onLayout = (detail: NativeSurfaceLayoutEventDetail) => {
      const scope = detail.scope ?? 'window';
      const appliesToSurface = scope === 'all' || detail.windowId === windowId;
      if (!appliesToSurface && detail.phase !== 'sync') {
        scheduleMeasureRef.current();
        return;
      }
      const suspensionKey = `${scope}:${detail.windowId}`;
      if (detail.phase === 'suspend') {
        layoutSuspensionsRef.current.add(suspensionKey);
        stateRef.current = { ...stateRef.current, desiredVisible: false };
        latestBoundsKeyRef.current = '';
        boundsPendingRef.current = false;
        setSuspended(true);
        const currentSessionId = stateRef.current.sessionId;
        if (currentSessionId) requestVisibility(currentSessionId, false);
        return;
      }
      if (detail.phase === 'resume') {
        layoutSuspensionsRef.current.delete(suspensionKey);
        setSuspended(layoutSuspensionsRef.current.size > 0);
      }
      scheduleMeasureRef.current();
    };
    // 注册式监听：维护消费者计数，使无 browser 窗时拖拽每帧的 sync 直接短路
    return addNativeSurfaceLayoutListener(onLayout);
  }, [requestVisibility, windowId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const currentSessionId = stateRef.current.sessionId;
      stateRef.current = { ...stateRef.current, desiredVisible: false };
      if (hideDeferRafRef.current != null) {
        cancelAnimationFrame(hideDeferRafRef.current);
        hideDeferRafRef.current = null;
      }
      if (currentSessionId && isTauriRuntime()) {
        requestVisibility(currentSessionId, false);
      }
    };
  }, [requestVisibility]);

  const recordHostMode = useCallback((mode: BrowserSurfaceHostMode) => {
    if (stateRef.current.sessionId === sessionId) recordMode(mode);
  }, [recordMode, sessionId]);

  const refreshHostMode = useCallback(async (): Promise<BrowserSurfaceHostMode | null> => {
    if (!isTauriRuntime() || stateRef.current.sessionId !== sessionId) return null;
    try {
      const mode = await browserApi.getSurfaceHostMode();
      recordHostMode(mode);
      return mode;
    } catch {
      return hostModeRef.current;
    }
  }, [recordHostMode, sessionId]);

  return {
    hostMode: previousSessionRef.current === sessionId ? hostMode : null,
    domOccluded,
    recordHostMode,
    refreshHostMode,
  };
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const BrowserAppWindow: React.FC<AppWindowProps> = ({
  windowId,
  launchPayload,
  onTitleChange,
  isActive,
  isVisible,
}) => {
  const { t } = useTranslation('workbench');
  // 窗口内容区尺寸分级（data-wb-sys-size），供 CSS 收紧窄窗 chrome 留白
  const { ref: sizeRef } = useWbSysSize();
  const session = useBrowserSession({ launchPayload, hydrateOnMount: true });
  const pendingDownloadNotice = useBrowserSessionStore((s) => s.pendingDownloadNotice);
  const dismissDownloadNotice = useBrowserSessionStore((s) => s.dismissDownloadNotice);
  const pendingLocalOriginPrompt = useBrowserSessionStore((s) => s.pendingLocalOriginPrompt);
  const dismissLocalOriginPrompt = useBrowserSessionStore((s) => s.dismissLocalOriginPrompt);
  const activeVideo = useBrowserSessionStore((s) => s.activeVideo);
  const setActiveVideo = useBrowserSessionStore((s) => s.setActiveVideo);
  const documentRevision = useBrowserSessionStore(s => s.documentRevision);
  const pendingAnchorReveal = useBrowserSessionStore((s) => s.pendingAnchorReveal);
  const setPendingAnchorReveal = useBrowserSessionStore((s) => s.setPendingAnchorReveal);
  const cachedSurfaceSnapshotUrl = useBrowserSessionStore((s) => s.cachedSurfaceSnapshotUrl);
  const setCachedSurfaceSnapshotUrl = useBrowserSessionStore((s) => s.setCachedSurfaceSnapshotUrl);
  const closeSession = session.closeSession;
  const hydrateFromRust = session.hydrateFromRust;
  const [gatesDisabled, setGatesDisabled] = useState(false);
  const [gatesDisabledMessage, setGatesDisabledMessage] = useState<string | null>(null);
  const launchabilityMountedRef = useRef(true);
  const launchabilitySeqRef = useRef(0);
  const prevGatesDisabledRef = useRef<boolean | null>(null);

  const refreshLaunchability = useCallback(() => {
    const seq = ++launchabilitySeqRef.current;
    void resolveBrowserLaunchability()
      .then((snap) => {
        if (!launchabilityMountedRef.current || seq !== launchabilitySeqRef.current) return;
        const nextDisabled = !snap.open;
        const becameEnabled = prevGatesDisabledRef.current === true && !nextDisabled;
        prevGatesDisabledRef.current = nextDisabled;
        setGatesDisabled(nextDisabled);
        setGatesDisabledMessage(snap.closeMessage);
        if (becameEnabled) {
          void hydrateFromRust().catch(() => {
            // Store records lastError.
          });
        }
      })
      .catch(() => {
        // Keep current gate state if launchability check fails transiently.
      });
  }, [hydrateFromRust]);

  useEffect(() => {
    launchabilityMountedRef.current = true;
    refreshLaunchability();
    return () => {
      launchabilityMountedRef.current = false;
    };
  }, [refreshLaunchability]);

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'workbench:settings-changed',
        listener: refreshLaunchability,
      },
      {
        target: 'window',
        type: 'workbench:mode-changed',
        listener: refreshLaunchability,
      },
    ],
    [refreshLaunchability],
  );
  const addressRef = useRef<HTMLInputElement | null>(null);
  const activeWindowRef = useRef(isActive && isVisible);
  activeWindowRef.current = isActive && isVisible;
  const pageSlotRef = useRef<HTMLDivElement | null>(null);
  const [titlebarTarget, setTitlebarTarget] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const escapedWindowId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(windowId) : windowId;
    const shell = document.querySelector<HTMLElement>(`[data-wb-window-id="${escapedWindowId}"]`);
    const queryRoot: ParentNode = shell ?? document;
    let observer: MutationObserver | null = null;
    const findTarget = (): HTMLElement | null => {
      const target = Array.from(queryRoot.querySelectorAll<HTMLElement>('[data-wb-titlebar-slot]'))
        .find((element) => element.dataset.windowId === windowId) ?? null;
      setTitlebarTarget((current) => (current === target ? current : target));
      if (target) observer?.disconnect();
      return target;
    };
    if (!findTarget()) {
      observer = new MutationObserver(findTarget);
      observer.observe(shell ?? document.body, { childList: true, subtree: true });
    }
    return () => observer?.disconnect();
  }, [windowId]);
  const workbenchOverlayOpen = useWorkbenchOverlay(
    (state) => state.exposeOpen || state.cheatsheetOpen,
  );
  const appsPanelOpen = useAppsPanelOpen();
  const transientPhase = useWindowTransientPhase(windowId);
  const [regionPickerState, setRegionPickerState] = useState<{
    open: boolean;
    imageDataUrl: string | null;
    width: number;
    height: number;
  }>({ open: false, imageDataUrl: null, width: 1280, height: 720 });
  const [capturingRegion, setCapturingRegion] = useState(false);
  const pageGeneration = useRef(0);
  useLayoutEffect(() => {
    // Frozen pixels and live region metadata must come from the same page.
    // The URL alone is insufficient when two tabs show the same lesson.
    if (pageGeneration.current > 0) {
      setRegionPickerState((prev) => prev.open ? { ...prev, open: false, imageDataUrl: null } : prev);
      setCapturingRegion(false);
      setCachedSurfaceSnapshotUrl(null);
      setActiveVideo(null);
    }
    return () => { pageGeneration.current += 1; };
  }, [session.activeTabId, session.currentUrl, session.sessionId, setActiveVideo, setCachedSurfaceSnapshotUrl]);
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const [isWideToolbar, setIsWideToolbar] = useState(true);
  const setCombinedRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (typeof sizeRef === 'function') {
        (sizeRef as (el: HTMLDivElement | null) => void)(node);
      } else if (sizeRef && 'current' in sizeRef) {
        (sizeRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
      setRootEl(node);
    },
    [sizeRef],
  );

  useEffect(() => {
    if (!rootEl || typeof ResizeObserver !== 'function') return;
    const syncWidth = () => {
      const width = rootEl.getBoundingClientRect().width;
      // 在无真实布局测量的测试环境中（width === 0）维持宽栏默认态，真实视口严格以 760px 分界。
      if (width > 0) setIsWideToolbar(width >= 760);
    };
    const observer = new ResizeObserver(syncWidth);
    observer.observe(rootEl);
    syncWidth();
    return () => observer.disconnect();
  }, [rootEl]);

  const browserOverlayOpen =
    workbenchOverlayOpen ||
    appsPanelOpen ||
    transientPhase != null ||
    regionPickerState.open ||
    pendingLocalOriginPrompt !== null;

  const { hostMode, domOccluded, recordHostMode, refreshHostMode } = useNativeBrowserSurface({
    windowId,
    slotRef: pageSlotRef,
    sessionId: session.sessionId,
    isVisible: isVisible && session.contentVisible,
    overlayOpen: browserOverlayOpen,
  });

  useEffect(() => {
    return () => {
      queueMicrotask(() => {
        const windows = useWindowStore.getState().windows;
        if (windows[windowId] || Object.values(windows).some((entry) => entry.typeId === 'browser')) return;
        void closeSession().catch((error) => {
          console.warn('[BrowserSurface] close cleanup failed:', error);
        });
      });
    };
  }, [closeSession, windowId]);

  useEffect(() => {
    const pageTitle = session.title?.trim();
    onTitleChange(pageTitle || t('workbench:apps.browser'));
  }, [onTitleChange, t, session.title]);

  useEffect(() => {
    const onFocusAddress = (event: Event) => {
      const detail = (event as CustomEvent<BrowserFocusAddressEventDetail>).detail;
      if (!detail || detail.windowId !== windowId) return;
      if (!isActive || !isVisible) {
        detail.acknowledge(false);
        return;
      }
      addressRef.current?.focus();
      addressRef.current?.select();
      detail.acknowledge(document.activeElement === addressRef.current);
    };
    window.addEventListener(BROWSER_FOCUS_ADDRESS_EVENT, onFocusAddress);
    return () => window.removeEventListener(BROWSER_FOCUS_ADDRESS_EVENT, onFocusAddress);
  }, [isActive, isVisible, windowId]);

  useEffect(() => {
    if (!launchPayload || typeof launchPayload !== 'object') return undefined;
    if ((launchPayload as { focusAddress?: unknown }).focusAddress !== true) return undefined;
    const emit = () => {
      if (!activeWindowRef.current) return;
      addressRef.current?.focus();
      addressRef.current?.select();
    };
    emit();
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(emit);
      return () => cancelAnimationFrame(rafId);
    }
    return undefined;
  }, [launchPayload]);

  const pendingNavigateUrlRef = useRef<string | null>(null);

  const handleNavigate = useCallback(
    (url: string) => {
      if (gatesDisabled) {
        // Queue navigation submitted during activation so it replays once unlocked.
        pendingNavigateUrlRef.current = url;
        return;
      }
      pendingNavigateUrlRef.current = null;
      // loading 期允许直接改道：先停止在途导航，再发起新导航（Chrome 语义）
      if (session.loading) session.stopLoading();
      void session.navigate(url).catch(() => {
        // Store 已记录 lastError；用户路径无需制造 unhandled rejection。
      });
    },
    [session, gatesDisabled],
  );

  useEffect(() => {
    if (gatesDisabled) return;
    const queuedUrl = pendingNavigateUrlRef.current;
    if (!queuedUrl) return;
    pendingNavigateUrlRef.current = null;
    void session.navigate(queuedUrl).catch(() => {
      // Store 已记录 lastError。
    });
  }, [gatesDisabled, session]);

  const handleBack = useCallback(() => {
    if (session.loading) session.stopLoading();
    void session.back().catch(() => {});
  }, [session]);

  const handleForward = useCallback(() => {
    if (session.loading) session.stopLoading();
    void session.forward().catch(() => {});
  }, [session]);

  const handleReload = useCallback(() => {
    if (gatesDisabled || !session.sessionId) return;
    void session.reload().catch(() => {});
  }, [gatesDisabled, session]);

  const handleStop = useCallback(() => {
    session.stopLoading();
  }, [session]);

  const [extracting, setExtracting] = useState(false);
  const [savingPage, setSavingPage] = useState(false);
  const [activatingBrowser, setActivatingBrowser] = useState(false);
  const [reconnectingRemote, setReconnectingRemote] = useState(false);
  const [sharingBusy, setSharingBusy] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const resolveActiveChatSessionId = useCallback(async (): Promise<string | null> => {
    const winState = useWindowStore.getState();
    for (let idx = winState.focusStack.length - 1; idx >= 0; idx -= 1) {
      const candidateId = winState.focusStack[idx];
      const win = candidateId ? winState.windows[candidateId] : undefined;
      if (
        win &&
        (win.typeId === 'chat' || win.typeId === 'chat-session') &&
        typeof win.instanceKey === 'string' &&
        win.instanceKey.trim() !== ''
      ) {
        return win.instanceKey.trim();
      }
    }
    try {
      const { sessionManager } = await import('@/features/chat');
      const current = sessionManager.getCurrentSessionId();
      return typeof current === 'string' && current.trim() !== '' ? current.trim() : null;
    } catch {
      return null;
    }
  }, []);

  const handleToggleShareTab = useCallback(() => {
    if (gatesDisabled || !session.sessionId || sharingBusy) return;
    setSharingBusy(true);
    void (async () => {
      try {
        if (session.sharedTab?.kind === 'user_tab') {
          await session.shareTab(session.sharedTab.chatSessionId, true);
          showGlobalNotification('success', t('browser.shareTabRevoked'));
          return;
        }
        const chatSessionId = await resolveActiveChatSessionId();
        if (!chatSessionId) {
          showGlobalNotification('error', t('browser.shareRequiresActiveChat'));
          return;
        }
        let capability = await resolveEffectiveBrowserCapability();
        if (capability.status === 'needs_activation') {
          const activation = await activateBrowserCoVision();
          capability = activation.capability;
        }
        if (capability.status !== 'available') {
          showGlobalNotification(
            'error',
            capability.closeMessage ?? t('browser.needBrowserEnabled'),
          );
          return;
        }
        await session.shareTab(chatSessionId, false);
        showGlobalNotification('success', t('browser.shareTabSuccess'));
      } catch (err: unknown) {
        showGlobalNotification('error', getErrorMessage(err));
      } finally {
        setSharingBusy(false);
      }
    })();
  }, [
    gatesDisabled,
    resolveActiveChatSessionId,
    session,
    sharingBusy,
    t,
  ]);

  const handleResumeAgentControl = useCallback(() => {
    if (gatesDisabled || !session.sessionId || session.handbackBusy) return;
    void session
      .resumeAgentControl()
      .then((result) => {
        if (result.resumed) {
          showGlobalNotification('success', t('browser.handbackResumed'));
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      });
  }, [gatesDisabled, session, t]);

  const handleCancelHandback = useCallback(() => {
    if (gatesDisabled || !session.sessionId || session.handbackBusy) return;
    void session
      .cancelHandback()
      .then((result) => {
        if (result.cancelled) {
          showGlobalNotification('info', t('browser.handbackCancelled'));
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      });
  }, [gatesDisabled, session, t]);

  const handleExtractContent = useCallback(() => {
    if (gatesDisabled || session.loading || !session.sessionId || extracting) return;
    const page = pageGeneration.current;
    setExtracting(true);
    void browserApi
      .extractContent(session.sessionId)
      .then(async (result) => {
        if (page !== pageGeneration.current) return;
        if (!result.markdown.trim()) throw new Error(t('common:empty'));
        const copied = await copyTextToClipboard(result.markdown);
        if (!copied) {
          throw new Error('Clipboard copy failed');
        }
        showGlobalNotification(
          'success',
          result.truncated
            ? t('browser.extractSuccessTruncated', {
                defaultValue: '已复制网页正文（内容较长已节选）',
              })
            : t('browser.extractSuccess'),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.extractFailed', { error: getErrorMessage(err) }),
        );
      })
      .finally(() => {
        setExtracting(false);
      });
  }, [extracting, gatesDisabled, session.loading, session.sessionId, t]);

  const [importingDownload, setImportingDownload] = useState(false);
  const [grantingLocalAccess, setGrantingLocalAccess] = useState(false);
  const lastContextActionSigRef = useRef<{ sig: string; at: number } | null>(null);

  const [capturingVideoMoment, setCapturingVideoMoment] = useState(false);
  const capturingVideoLockRef = useRef(false);
  const courseNoteByLessonRef = useRef<Map<string, string>>(new Map());
  const autoImportPdfPendingRef = useRef<{
    sessionId: string;
    tabId: string | null;
    url: string;
    previousId?: string;
  } | null>(null);

  const handleSavePage = useCallback(() => {
    if (gatesDisabled || session.loading || !session.sessionId || savingPage) return;
    const sessionId = session.sessionId;
    const page = pageGeneration.current;
    setSavingPage(true);
    void browserApi
      .savePageToVfs(sessionId, undefined, () => page === pageGeneration.current)
      .then((result) => {
        if (!result.ok) {
          throw new Error(
            result.error ||
              t('browser.savePageFailedGeneric', { defaultValue: '未能保存当前网页' }),
          );
        }
        const message = result.path
          ? t('browser.savePageSuccessWithPath', {
              path: result.path,
              defaultValue: '已存入学习空间：{{path}}',
            })
          : t('browser.savePageSuccess', { defaultValue: '已存入学习空间' });
        const pdfUrl = result.pdfUrl?.trim();
        const bibtex = result.bibtex?.trim();
        if (pdfUrl && /^https?:\/\//i.test(pdfUrl)) {
          const downloadTriggerUrl = pdfUrl.includes('#')
            ? `${pdfUrl}&__ds_download=1`
            : `${pdfUrl}#__ds_download=1`;
          showGlobalNotification('success', message, undefined, {
            action: {
              label: t('browser.fetchPaperPdf', { defaultValue: '拉取论文 PDF' }),
              onClick: () => {
                if (page !== pageGeneration.current) {
                  showGlobalNotification('warning', t('common:cancelled'));
                  return;
                }
                const request = {
                  sessionId,
                  tabId: session.activeTabId,
                  url: pdfUrl.split('#')[0]!,
                  previousId: useBrowserSessionStore.getState().pendingDownloadNotice?.downloadId,
                };
                autoImportPdfPendingRef.current = request;
                showGlobalNotification(
                  'info',
                  t('browser.fetchingPaperPdf', { defaultValue: '正在拉取论文 PDF…' }),
                );
                void session.navigate(downloadTriggerUrl, { forceUserControl: true }).catch((err: unknown) => {
                  if (autoImportPdfPendingRef.current === request) autoImportPdfPendingRef.current = null;
                  showGlobalNotification('error', getErrorMessage(err));
                });
              },
            },
          });
          if (bibtex) {
            showGlobalNotification(
              'info',
              t('browser.bibtexReadyHint', { defaultValue: '已同时提取论文引用信息' }),
              undefined,
              {
                action: {
                  label: t('browser.copyBibtex', { defaultValue: '复制 BibTeX' }),
                  onClick: () => {
                    void copyTextToClipboard(bibtex).then((copied) => {
                      showGlobalNotification(
                        copied ? 'success' : 'error',
                        copied
                          ? t('browser.copyBibtexSuccess', { defaultValue: '已复制 BibTeX 引用' })
                          : t('browser.copyBibtexFailed', { defaultValue: '复制 BibTeX 失败' }),
                      );
                    });
                  },
                },
              },
            );
          }
        } else if (bibtex) {
          showGlobalNotification('success', message, undefined, {
            action: {
              label: t('browser.copyBibtex', { defaultValue: '复制 BibTeX' }),
              onClick: () => {
                void copyTextToClipboard(bibtex).then((copied) => {
                  showGlobalNotification(
                    copied ? 'success' : 'error',
                    copied
                      ? t('browser.copyBibtexSuccess', { defaultValue: '已复制 BibTeX 引用' })
                      : t('browser.copyBibtexFailed', { defaultValue: '复制 BibTeX 失败' }),
                  );
                });
              },
            },
          });
        } else {
          showGlobalNotification('success', message);
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.savePageFailed', {
            error: getErrorMessage(err),
            defaultValue: '存入学习空间失败：{{error}}',
          }),
        );
      })
      .finally(() => {
        setSavingPage(false);
      });
  }, [gatesDisabled, savingPage, session, t]);

  const handleImportDownload = useCallback(() => {
    const notice = pendingDownloadNotice;
    if (gatesDisabled || !notice || importingDownload) return;
    setImportingDownload(true);
    void browserApi
      .importDownloadToVfs(notice.downloadId)
      .then((result) => {
        if (!result.ok) {
          throw new Error(
            result.error ||
              t('browser.importDownloadFailedGeneric', { defaultValue: '未能导入已下载文档' }),
          );
        }
        if (useBrowserSessionStore.getState().pendingDownloadNotice === notice) dismissDownloadNotice();
        showGlobalNotification(
          'success',
          result.path
            ? t('browser.importDownloadSuccessWithPath', {
                filename: notice.filename,
                path: result.path,
                defaultValue: '已导入学习空间：{{path}}',
              })
            : t('browser.importDownloadSuccess', {
                filename: notice.filename,
                defaultValue: '已将 {{filename}} 存入学习空间',
              }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification(
          'error',
          t('browser.importDownloadFailed', {
            error: getErrorMessage(err),
            defaultValue: '导入学习空间失败：{{error}}',
          }),
        );
      })
      .finally(() => {
        setImportingDownload(false);
      });
  }, [dismissDownloadNotice, gatesDisabled, importingDownload, pendingDownloadNotice, t]);

  const handleGrantLocalOrigin = useCallback(
    (scope: BrowserLocalAccessScope) => {
      const prompt = pendingLocalOriginPrompt;
      if (!prompt || grantingLocalAccess) return;
      setGrantingLocalAccess(true);
      void browserApi
        .grantLocalAccess(prompt.origin, scope)
        .then(async (result) => {
          if (!result.ok) {
            throw new Error(
              result.error ||
                t('browser.localAccess.grantFailedGeneric', { defaultValue: '本地访问授权失败' }),
            );
          }
          if (useBrowserSessionStore.getState().pendingLocalOriginPrompt !== prompt) return;
          dismissLocalOriginPrompt();
          session.clearError();
          showGlobalNotification(
            'success',
            scope === 'session'
              ? t('browser.localAccess.grantedSession', {
                  origin: prompt.origin,
                  defaultValue: '已在本次会话允许访问 {{origin}}',
                })
              : t('browser.localAccess.grantedOnce', {
                  origin: prompt.origin,
                  defaultValue: '已允许本次访问 {{origin}}',
                }),
          );
          if (prompt.url) {
            await session.navigate(prompt.url, { forceUserControl: true }).catch(() => {});
          } else {
            await session.reload().catch(() => {});
          }
        })
        .catch((err: unknown) => {
          showGlobalNotification(
            'error',
            t('browser.localAccess.grantFailed', {
              error: getErrorMessage(err),
              defaultValue: '授权失败：{{error}}',
            }),
          );
        })
        .finally(() => {
          setGrantingLocalAccess(false);
        });
    },
    [dismissLocalOriginPrompt, grantingLocalAccess, pendingLocalOriginPrompt, session, t],
  );

  const handleActivateBrowser = useCallback(() => {
    if (activatingBrowser) return;
    setActivatingBrowser(true);
    void activateBrowserCoVision()
      .then(async ({ ok, capability }) => {
        if (!ok) {
          showGlobalNotification(
            'error',
            capability.closeMessage ?? t('browser.needBrowserEnabled'),
          );
          return;
        }
        try {
          window.dispatchEvent(
            new CustomEvent('workbench:settings-changed', {
              detail: { key: 'desktop.workbenchBrowserEnabled', value: true },
            }),
          );
        } catch {
          // noop
        }
        refreshLaunchability();
        await hydrateFromRust().catch(() => {});
        showGlobalNotification(
          'success',
          t('browser.activateSuccess', { defaultValue: '已开启内置学习浏览器' }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      })
      .finally(() => {
        setActivatingBrowser(false);
      });
  }, [activatingBrowser, hydrateFromRust, refreshLaunchability, t]);

  const handleStartRegionPicker = useCallback(() => {
    if (gatesDisabled || !session.sessionId || capturingRegion || regionPickerState.open) return;
    if (hostMode === 'remote' && session.screencastFrame) {
      const f = session.screencastFrame;
      setRegionPickerState({
        open: true,
        imageDataUrl: `data:${f.mimeType};base64,${f.data}`,
        width: f.width,
        height: f.height,
      });
      return;
    }
    const generation = pageGeneration.current;
    setCapturingRegion(true);
    void browserApi
      .captureViewportSnapshot(session.sessionId)
      .then((shot) => {
        if (generation !== pageGeneration.current) return;
        if (!shot.ok || !shot.dataUrl) {
          throw new Error(
            t('browser.regionPicker.captureUnavailable', {
              defaultValue: '当前页面暂无法截取静帧',
            }),
          );
        }
        setCachedSurfaceSnapshotUrl(shot.dataUrl);
        setRegionPickerState({
          open: true,
          imageDataUrl: shot.dataUrl,
          width: shot.width,
          height: shot.height,
        });
      })
      .catch((err: unknown) => {
        if (generation === pageGeneration.current) showGlobalNotification('error', getErrorMessage(err));
      })
      .finally(() => {
        if (generation === pageGeneration.current) setCapturingRegion(false);
      });
  }, [
    capturingRegion,
    gatesDisabled,
    hostMode,
    regionPickerState.open,
    session.screencastFrame,
    session.sessionId,
    setCachedSurfaceSnapshotUrl,
    t,
  ]);

  const handleResolveRegionCapture = useCallback(
    async (rect: BrowserPointPromptRect) => {
      if (!session.sessionId) return null;
      return browserApi.captureRegion(session.sessionId, rect);
    },
    [session.sessionId],
  );

  const handleRegionSaveToNote = useCallback(
    async (payload: BrowserPointPromptPayload): Promise<boolean> => {
      const res = await saveBrowserExcerptAsNote({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || session.currentUrl,
        pageTitle: payload.pageTitle || session.title,
      });
      return res.ok;
    },
    [session.currentUrl, session.title],
  );

  const handleRegionCreateFlashcard = useCallback(
    async (payload: BrowserPointPromptPayload): Promise<boolean> => {
      const res = await createBrowserFlashcardAndEnqueue({
        semanticMarkdown: payload.semanticMarkdown,
        rawTexList: payload.rawTexList,
        imageDataUrl: payload.imageDataUrl,
        pageUrl: payload.pageUrl || session.currentUrl,
        pageTitle: payload.pageTitle || session.title,
      });
      return res.ok;
    },
    [session.currentUrl, session.title],
  );

  const handleCancelRegionPicker = useCallback(() => {
    setRegionPickerState((prev) => ({ ...prev, open: false }));
  }, []);

  const handleConfirmRegionPicker = useCallback(
    (payload: BrowserPointPromptPayload, alreadyAcknowledged: boolean) => {
      setRegionPickerState((prev) => ({ ...prev, open: false }));
      if (alreadyAcknowledged) {
        showGlobalNotification(
          'success',
          t('browser.regionPicker.sentSuccess', { defaultValue: '已将选区发送到对话' }),
        );
        return;
      }

      // 对话输入栏尚未挂载（冷启动/懒加载）时写入持久化待消费队列并唤起对话界面，
      // 由 useBrowserInputBridge 挂载后幂等排空并回执通知，彻底清零盲猜挂载延时重试。
      enqueueBrowserChatHandoff({
        handoffId: payload.handoffId,
        kind: 'point_prompt',
        browserSessionId: session.sessionId,
        selectionKind: payload.kind,
        pageUrl: payload.pageUrl,
        pageTitle: payload.pageTitle,
        rect: payload.rect,
        imageDataUrl: payload.imageDataUrl,
        viewportWidth: payload.viewportWidth,
        viewportHeight: payload.viewportHeight,
        capturedAt: payload.capturedAt,
        ...(payload.semanticMarkdown ? { semanticMarkdown: payload.semanticMarkdown } : {}),
        ...(payload.rawTexList ? { rawTexList: payload.rawTexList } : {}),
        ...(payload.codeBlocks ? { codeBlocks: payload.codeBlocks } : {}),
        ...(payload.nodeSummary !== undefined ? { nodeSummary: payload.nodeSummary } : {}),
        onConsumed: () => {
          showGlobalNotification(
            'success',
            t('browser.regionPicker.sentSuccess', { defaultValue: '已将选区发送到对话' }),
          );
        },
      });
      ensureChatSurfaceOpenForHandoff();
    },
    [session.sessionId, t],
  );

  const dispatchContextMenuLearningAction = useCallback(
    (rawPayload: unknown) => {
      const parsed = parseContextMenuLearningPayload(rawPayload);
      if (!parsed) return;
      if (parsed.sessionId && session.sessionId && parsed.sessionId !== session.sessionId) {
        return;
      }
      const sig = `${parsed.action}|${parsed.pageUrl}|${parsed.selectionText.slice(0, 64)}`;
      const now = Date.now();
      if (
        lastContextActionSigRef.current &&
        lastContextActionSigRef.current.sig === sig &&
        now - lastContextActionSigRef.current.at < 80
      ) {
        return;
      }
      lastContextActionSigRef.current = { sig, at: now };

      const pageUrl = parsed.pageUrl || session.currentUrl;
      const pageTitle = parsed.pageTitle || session.title;

      if (parsed.action === 'save_to_note') {
        void saveBrowserExcerptAsNote({
          selectionText: parsed.selectionText,
          highlightUrl: parsed.highlightUrl,
          semanticMarkdown: parsed.semanticMarkdown,
          rawTexList: parsed.rawTexList,
          pageUrl,
          pageTitle,
        });
        return;
      }

      if (parsed.action === 'create_flashcard') {
        void createBrowserFlashcardAndEnqueue({
          selectionText: parsed.selectionText,
          highlightUrl: parsed.highlightUrl,
          semanticMarkdown: parsed.semanticMarkdown,
          rawTexList: parsed.rawTexList,
          pageUrl,
          pageTitle,
        });
        return;
      }

      const { sessionId: rawBrowserSessionId, ...restParsed } = parsed;
      const resolvedBrowserSessionId = rawBrowserSessionId ?? session.sessionId ?? null;
      const handoffId = createBrowserChatHandoffId();
      const handoffInput = {
        handoffId,
        kind: 'context_menu' as const,
        action: parsed.action,
        browserSessionId: resolvedBrowserSessionId,
        selectionText: parsed.selectionText,
        ...(parsed.semanticMarkdown
          ? {
              selectionMarkdown: parsed.semanticMarkdown,
              semanticMarkdown: parsed.semanticMarkdown,
            }
          : {}),
        ...(parsed.rawTexList ? { rawTexList: parsed.rawTexList } : {}),
        ...(parsed.codeBlocks ? { codeBlocks: parsed.codeBlocks } : {}),
        ...(parsed.nodeSummary !== undefined ? { nodeSummary: parsed.nodeSummary } : {}),
        pageUrl,
        pageTitle,
      };

      const immediate = tryDeliverBrowserChatHandoffNow(handoffInput);
      if (immediate.consumed) {
        return;
      }

      let acknowledged = false;
      const acknowledge = (accepted: boolean) => {
        if (accepted) {
          acknowledged = true;
          markBrowserChatHandoffConsumed(handoffId);
        }
      };
      const detail = {
        ...restParsed,
        handoffId,
        ...(resolvedBrowserSessionId ? { browserSessionId: resolvedBrowserSessionId } : {}),
        ...(parsed.semanticMarkdown ? { selectionMarkdown: parsed.semanticMarkdown } : {}),
        pageUrl,
        pageTitle,
        url: pageUrl,
        title: pageTitle,
        acknowledge,
      };
      try {
        window.dispatchEvent(new CustomEvent(BROWSER_LEARNING_ASK_AI_EVENT, { detail }));
      } catch {
        // noop
      }
      if (!acknowledged) {
        enqueueBrowserChatHandoff(handoffInput);
        ensureChatSurfaceOpenForHandoff();
      }
    },
    [session.currentUrl, session.sessionId, session.title],
  );

  // 当「拉取论文 PDF」触发 PDF 下载完成时，自动导入学习空间
  useEffect(() => {
    const request = autoImportPdfPendingRef.current;
    if (!request) return;
    if (session.sessionId !== request.sessionId || session.activeTabId !== request.tabId) {
      autoImportPdfPendingRef.current = null;
      return;
    }
    if (importingDownload || !pendingDownloadNotice || pendingDownloadNotice.downloadId === request.previousId) return;
    if (pendingDownloadNotice.extension === '.pdf' && pendingDownloadNotice.url?.split('#')[0] === request.url) {
      autoImportPdfPendingRef.current = null;
      handleImportDownload();
    }
  }, [handleImportDownload, importingDownload, pendingDownloadNotice, session.activeTabId, session.sessionId]);

  // 页面稳定后在浏览器空闲期缓存视口静帧，供模态框/浮层遮挡时零闪烁替身显示
  useEffect(() => {
    if (
      gatesDisabled ||
      !session.sessionId ||
      session.loading ||
      hostMode !== 'embedded' ||
      browserOverlayOpen ||
      domOccluded ||
      typeof window === 'undefined' ||
      typeof window.requestIdleCallback !== 'function'
    ) {
      return undefined;
    }
    const targetSessionId = session.sessionId;
    let cancelled = false;
    const idleId = window.requestIdleCallback(
      () => {
        void browserApi
          .captureViewportSnapshot(targetSessionId)
          .then((shot) => {
            if (!cancelled && shot.ok && shot.dataUrl) {
              setCachedSurfaceSnapshotUrl(shot.dataUrl);
            }
          })
          .catch(() => {});
      },
      { timeout: 800 },
    );
    return () => {
      cancelled = true;
      if (typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    browserOverlayOpen,
    domOccluded,
    gatesDisabled,
    hostMode,
    session.activeTabId,
    session.currentUrl,
    session.loading,
    session.sessionId,
    setCachedSurfaceSnapshotUrl,
  ]);

  // 探测当前页 HTML5 <video> 状态（无视频页最多探测 2 次即静默，有视频页轻量同步当前秒数）
  useEffect(() => {
    if (gatesDisabled || !session.sessionId || !isVisible) return;
    let cancelled = false;
    let missCount = 0;
    const targetSessionId = session.sessionId;

    const inspectOnce = async () => {
      if (cancelled || typeof browserApi.videoControl !== 'function') return;
      try {
        const state = await browserApi.videoControl(targetSessionId, { action: 'inspect' });
        if (cancelled) return;
        if (state.hasVideo) {
          missCount = 0;
          setActiveVideo(state);
        } else {
          missCount += 1;
          setActiveVideo(null);
        }
      } catch {
        missCount += 2;
      }
    };

    void inspectOnce();
    const interval = window.setInterval(() => {
      if (missCount >= 8) return;
      void inspectOnce();
    }, 1500);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [gatesDisabled, isVisible, session.activeTabId, session.currentUrl, session.loading, session.sessionId, setActiveVideo]);

  const handleCaptureVideoMoment = useCallback(() => {
    if (gatesDisabled || !session.sessionId || capturingVideoMoment || capturingVideoLockRef.current) {
      return;
    }
    capturingVideoLockRef.current = true;
    setCapturingVideoMoment(true);
    const lessonKey = deriveVideoLessonKey(session.currentUrl) || session.currentUrl;
    const existingNoteId = lessonKey ? (courseNoteByLessonRef.current.get(lessonKey) ?? null) : null;
    void captureCourseVideoNoteMoment({
      sessionId: session.sessionId,
      fallbackUrl: session.currentUrl,
      fallbackTitle: session.title,
      existingNoteId,
    })
      .then((res) => {
        if (res.ok && res.noteId && lessonKey) {
          courseNoteByLessonRef.current.set(lessonKey, res.noteId);
        }
        if (res.ok && res.drmProtected && res.timestampLabel) {
          showGlobalNotification(
            'info',
            t('browser.videoCompanion.drmFallbackHint', {
              time: res.timestampLabel,
              defaultValue: '受保护视频流仅记录 {{time}} 时间戳与字幕',
            }),
          );
        }
      })
      .finally(() => {
        capturingVideoLockRef.current = false;
        setCapturingVideoMoment(false);
      });
  }, [capturingVideoMoment, gatesDisabled, session.currentUrl, session.sessionId, session.title, t]);

  const handleSetVideoPlaybackRate = useCallback(
    (rate: number) => {
      if (!session.sessionId || typeof browserApi.videoControl !== 'function') return;
      const page = pageGeneration.current;
      void browserApi
        .videoControl(session.sessionId, { action: 'set_rate', playbackRate: rate })
        .then((nextState) => {
          if (page === pageGeneration.current && nextState.hasVideo) setActiveVideo(nextState);
        })
        .catch((err: unknown) => {
          showGlobalNotification('error', getErrorMessage(err));
        });
    },
    [session.sessionId, setActiveVideo],
  );

  // 注册 `'browser'` 语义锚点处理器，实现笔记 / FSRS 闪卡双向秒级回跳
  // The kernel aborts in-flight reveals when a handler is unregistered.
  // Keep it mounted across URL, tab and focus updates caused by the reveal.
  useEffect(() => {
    try {
      const kernel = getAppKernel();
      if (!kernel?.anchors) return;
      return kernel.anchors.registerAnchorRevealHandler('custom', {
        canHandle: (anchor) => {
          if (anchor.namespace !== BROWSER_ANCHOR_NAMESPACE) return false;
          return activeWindowRef.current ? 'exact-focused' : 'exact-mounted';
        },
        reveal: (anchor, { signal }) => executeBrowserAnchorReveal(anchor, { signal }),
      });
    } catch {
      return undefined;
    }
  }, []);

  const tRef = useRef(t);
  tRef.current = t;

  const sourceHint = pendingAnchorReveal?.mode === 'webpage' ? pendingAnchorReveal : null;
  const onSourcePage = sourceHint && sourcePage(session.currentUrl) === sourcePage(sourceHint.url);
  useEffect(() => {
    if (sourceHint && !onSourcePage && !session.loading) setPendingAnchorReveal(null);
  }, [sourceHint, onSourcePage, session.loading, setPendingAnchorReveal]);

  // 冷启动或新开课页完成加载后，受控探测重试网课秒级 seek（成功后才清锚点，超时无视频如实提示）
  useEffect(() => {
    if (
      !pendingAnchorReveal || pendingAnchorReveal.mode !== 'video' ||
      !session.sessionId ||
      session.loading ||
      typeof browserApi.videoControl !== 'function'
    ) {
      return undefined;
    }
    if (Date.now() - pendingAnchorReveal.createdAt > 20_000) {
      setPendingAnchorReveal(null);
      if (pendingAnchorReveal.mode === 'video') {
        showGlobalNotification(
          'warning',
          tRef.current('browser.videoCompanion.seekVideoNotFound', {
            defaultValue: '当前页面未检测到可定位的视频播放器，已打开原网页',
          }),
        );
      }
      return undefined;
    }
    if (pendingAnchorReveal.timeSec === undefined) {
      setPendingAnchorReveal(null);
      return undefined;
    }
    if (!isSameVideoLessonUrl(session.currentUrl, pendingAnchorReveal.url)) {
      return undefined;
    }

    const targetTime = pendingAnchorReveal.timeSec;
    const targetSessionId = session.sessionId;
    const startedAt = Date.now();
    let cancelled = false;
    let inFlight = false;
    let attempts = 0;
    let intervalId: number | null = null;

    const stopLoop = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const failWithNotice = () => {
      if (cancelled) return;
      cancelled = true;
      stopLoop();
      setPendingAnchorReveal(null);
      showGlobalNotification(
        'warning',
        tRef.current('browser.videoCompanion.seekVideoNotFound', {
          defaultValue: '当前页面未检测到可定位的视频播放器，已打开原网页',
        }),
      );
    };

    const attemptSeek = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      attempts += 1;
      try {
        const nextState = await browserApi.videoControl(targetSessionId, {
          action: 'seek',
          timeSec: targetTime,
        });
        if (cancelled) return;
        if (nextState.hasVideo) {
          cancelled = true;
          stopLoop();
          setActiveVideo(nextState);
          setPendingAnchorReveal(null);
          return;
        }
      } catch {
        // SPA 播放器异步初始化期允许继续在超时预算内重试
      } finally {
        inFlight = false;
      }
      if (
        !cancelled &&
        (attempts >= MAX_VIDEO_SEEK_ATTEMPTS ||
          Date.now() - startedAt >= VIDEO_SEEK_RETRY_BUDGET_MS)
      ) {
        failWithNotice();
      }
    };

    void attemptSeek();
    intervalId = window.setInterval(() => {
      void attemptSeek();
    }, VIDEO_SEEK_RETRY_INTERVAL_MS);

    return () => {
      cancelled = true;
      stopLoop();
    };
  }, [
    pendingAnchorReveal,
    session.activeTabId,
    session.currentUrl,
    session.loading,
    session.sessionId,
    setActiveVideo,
    setPendingAnchorReveal,
  ]);

  useEffect(() => {
    if (gatesDisabled) return;
    const disposeNative = hubListenKeyed(
      BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
      `wb-browser-ctx-native-${windowId}`,
      dispatchContextMenuLearningAction,
    );
    const disposeForwarded = hubListenKeyed(
      BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
      `wb-browser-ctx-fwd-${windowId}`,
      dispatchContextMenuLearningAction,
    );
    return () => {
      disposeNative();
      disposeForwarded();
    };
  }, [dispatchContextMenuLearningAction, gatesDisabled, windowId]);

  useEventRegistry(
    !gatesDisabled
      ? [
          {
            target: 'window',
            type: BROWSER_NATIVE_CONTEXT_MENU_LEARNING_ACTION_EVENT,
            listener: (event) => {
              dispatchContextMenuLearningAction((event as CustomEvent<unknown>).detail);
            },
          },
          {
            target: 'window',
            type: BROWSER_CONTEXT_MENU_LEARNING_ACTION_EVENT,
            listener: (event) => {
              dispatchContextMenuLearningAction((event as CustomEvent<unknown>).detail);
            },
          },
        ]
      : [],
    [dispatchContextMenuLearningAction, gatesDisabled],
  );

  useEventRegistry(
    isActive && !gatesDisabled && Boolean(session.sessionId)
      ? [
          {
            target: 'window',
            type: 'keydown',
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.isComposing || event.keyCode === 229) return;
              if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'c') {
                event.preventDefault();
                handleStartRegionPicker();
              }
            },
          },
        ]
      : [],
    [gatesDisabled, handleStartRegionPicker, isActive, session.sessionId],
  );

  const handleTakeOver = useCallback(() => {
    void session.takeOver().catch(() => {
      // Store 已记录 lastError。
    });
  }, [session]);

  const handleShowContent = useCallback(() => {
    void session.showContent();
  }, [session]);

  const handlePromoteToInteractive = useCallback(() => {
    void session
      .promoteToInteractive()
      .then((mode) => {
        if (mode) recordHostMode(mode);
        return refreshHostMode();
      })
      .catch(() => {
        // Store records lastError.
      });
  }, [recordHostMode, refreshHostMode, session]);

  useEffect(() => {
    if (!session.sessionId || !session.userTakeover || hostMode !== 'headless') return;
    handlePromoteToInteractive();
  }, [handlePromoteToInteractive, hostMode, session.sessionId, session.userTakeover]);

  const handleSelectTab = useCallback(
    (tabId: string) => {
      void session.switchTab(tabId).catch(() => {
        // Store records lastError.
      });
    },
    [session],
  );

  const pendingTabFocus = useRef<{
    closing?: string;
    previousTabId: string | null;
    trigger: Element | null;
  } | null>(null);
  useLayoutEffect(() => {
    const request = pendingTabFocus.current;
    if (!request) return;
    if (request.closing ? session.tabs.some((tab) => tab.tabId === request.closing)
      : session.activeTabId === request.previousTabId && session.sessionId) return;
    pendingTabFocus.current = null;
    if (!isActive || !isVisible ||
        (document.activeElement !== document.body && document.activeElement !== request.trigger)) return;
    if (request.closing && session.tabs.length) {
      (titlebarTarget ?? rootEl)?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    } else if (!session.sessionId || session.currentUrl === 'about:blank') {
      addressRef.current?.focus();
    }
  }, [isActive, isVisible, rootEl, session.activeTabId, session.currentUrl, session.sessionId, session.tabs, titlebarTarget]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const request = { closing: tabId, previousTabId: session.activeTabId, trigger: document.activeElement };
      pendingTabFocus.current = request;
      void session.closeTab(tabId).catch(() => {
        if (pendingTabFocus.current === request) pendingTabFocus.current = null;
      });
    },
    [session],
  );

  const handleNewTab = useCallback(() => {
    const request = { previousTabId: session.activeTabId, trigger: document.activeElement };
    pendingTabFocus.current = request;
    if (!session.sessionId) addressRef.current?.focus();
    void session.createTab().catch(() => {
      if (pendingTabFocus.current === request) pendingTabFocus.current = null;
    });
  }, [session]);

  // The host verifies a press before dispatch. Keep drag moves and release
  // behind that check, discard rejected gestures and never replay on a new tab.
  const pointerSequence = useRef<{
    pending: Promise<boolean>;
    isCurrent: () => boolean;
  } | null>(null);
  const handleRemoteInput = useCallback(
    (event: BrowserRemoteInputEvent) => {
      if (event.type === 'mousePressed') {
        const { sessionId, activeTabId, currentUrl } = session;
        const generation = pageGeneration.current;
        pointerSequence.current = {
          pending: session.sendRemoteInput(event).then(() => true, () => false),
          isCurrent: () => {
            const live = useBrowserSessionStore.getState();
            return generation === pageGeneration.current && live.sessionId === sessionId &&
              live.activeTabId === activeTabId && live.currentUrl === currentUrl &&
              live.documentRevision === documentRevision;
          },
        };
        return;
      }
      const gesture = pointerSequence.current;
      if (gesture && (event.type === 'mouseMoved' || event.type === 'mouseReleased')) {
        gesture.pending = gesture.pending.then(async allowed => {
          if (!allowed || !gesture.isCurrent()) return false;
          return session.sendRemoteInput(event).then(() => true, () => false);
        });
        if (event.type === 'mouseReleased') pointerSequence.current = null;
        return;
      }
      void session.sendRemoteInput(event).catch(() => {
        // Remote input errors are non-fatal; session state remains authoritative.
      });
    },
    [session, documentRevision],
  );

  const handleRemoteFrameAck = useCallback(
    (frame: BrowserScreencastFrame) => {
      if (!session.sessionId) return;
      void browserApi.ackScreencastFrame(
        session.sessionId,
        frame.timestamp,
        frame.sessionId,
        frame.frameSeq,
      );
    },
    [session.sessionId],
  );

  const handleRemoteViewportResize = useCallback(
    (width: number, height: number) => {
      if (!session.sessionId || hostMode !== 'remote') return;
      void browserApi
        .setSurfaceBounds(
          session.sessionId,
          {
            x: 0,
            y: 0,
            width,
            height,
            viewportWidth: width,
            viewportHeight: height,
          },
          nextSurfaceSequence(),
        )
        .catch(() => {
          // Non-fatal in remote mode when backend ignores dynamic bounds.
        });
    },
    [hostMode, session.sessionId],
  );

  const handleReconnectRemote = useCallback(() => {
    if (reconnectingRemote || !session.sessionId) return;
    setReconnectingRemote(true);
    void session
      .reconnectRemote()
      .then(() => {
        showGlobalNotification(
          'success',
          t('browser.remoteReconnected', { defaultValue: '已重新连接远程浏览器' }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      })
      .finally(() => {
        setReconnectingRemote(false);
      });
  }, [reconnectingRemote, session, t]);

  const refreshTabs = session.refreshTabs;
  useEffect(() => {
    if (!session.sessionId) return;
    void refreshTabs();
  }, [refreshTabs, session.sessionId, session.currentUrl, session.title]);

  // Chromium can publish a provisional URL as the tab title before the
  // document's title reaches the target list. Recheck that metadata once.
  const provisionalTitle = hostMode === 'remote' && !session.loading && session.tabs.some(tab =>
    tab.tabId === session.activeTabId && Boolean(sourcePage(tab.url)) &&
    (!tab.title.trim() || tab.title.trim() === tab.url || tab.title.trim() === tab.url.replace(/^https?:\/\//i, '')),
  );
  useEffect(() => {
    if (!provisionalTitle || !session.sessionId || !isVisible || gatesDisabled) return;
    const timer = setTimeout(() => void refreshTabs(), 600);
    return () => clearTimeout(timer);
  }, [provisionalTitle, session.sessionId, session.activeTabId, session.currentUrl, isVisible, gatesDisabled, refreshTabs]);

  const visibleTabs = !gatesDisabled && session.sessionId ? session.tabs : [];
  const sharedTabId = session.sharedTab?.kind === 'user_tab' ? session.sharedTab.tabId : null;

  return (
    <>
      {titlebarTarget ? createPortal(
        <TabStrip
          tabs={visibleTabs}
          activeTabId={session.activeTabId}
          sharedTabId={sharedTabId}
          inTitlebar
          onSelectTab={handleSelectTab}
          onCloseTab={handleCloseTab}
          onNewTab={handleNewTab}
        />,
        titlebarTarget,
      ) : null}
      <div
        ref={setCombinedRootRef}
        className="wb-browser-root"
        data-wb-browser-app
        data-wb-browser-chrome
        data-active={isActive ? 'true' : 'false'}
        data-loading={session.loading ? 'true' : 'false'}
        data-toolbar-layout={isWideToolbar ? 'wide' : 'compact'}
      >
        {!titlebarTarget ? (
          <TabStrip
            tabs={visibleTabs}
            activeTabId={session.activeTabId}
            sharedTabId={sharedTabId}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onNewTab={handleNewTab}
          />
        ) : null}
      <div className="wb-browser-toolbar">
        <NavControls
          canGoBack={!gatesDisabled && session.canGoBack}
          canGoForward={!gatesDisabled && session.canGoForward}
          canReload={isWideToolbar && !gatesDisabled && Boolean(session.sessionId)}
          loading={session.loading}
          onBack={handleBack}
          onForward={handleForward}
          onReload={handleReload}
          onStop={handleStop}
        />
        <AddressBar
          draft={session.addressDraft}
          loading={session.loading}
          disabled={gatesDisabled}
          security={browserConnectionSecurity(session.currentUrl, Boolean(session.sessionId))}
          inputRef={addressRef}
          onDraftChange={gatesDisabled ? () => {} : session.setAddressDraft}
          onSubmit={handleNavigate}
        />
        <div className="wb-browser-toolbar-actions">
          {!gatesDisabled ? (
            <>
              {hostMode === 'remote' && session.sessionId && session.controlMode === 'user' &&
                !session.loading && Boolean(sourcePage(session.currentUrl)) && (
                  <RemoteExcerptMenu key={session.sessionId + ':' + session.activeTabId + ':' + session.currentUrl + ':' + documentRevision}
                    sessionId={session.sessionId} pageUrl={session.currentUrl} />
                )}
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly={!isWideToolbar || session.sharedTab?.kind !== 'user_tab'}
                disabled={!session.sessionId || sharingBusy}
                aria-pressed={session.sharedTab?.kind === 'user_tab'}
                className={cn(
                  session.sharedTab?.kind === 'user_tab' && 'wb-browser-share-active',
                  isWideToolbar && session.sharedTab?.kind === 'user_tab' && 'wb-browser-share-pill',
                )}
                onClick={handleToggleShareTab}
                aria-label={
                  session.sharedTab?.kind === 'user_tab'
                    ? t('browser.stopSharingTab')
                    : t('browser.shareCurrentTab')
                }
                title={
                  session.sharedTab?.kind === 'user_tab'
                    ? t('browser.sharedWithAssistant', { origin: session.sharedTab.origin })
                    : t('browser.shareCurrentTab')
                }
              >
                {session.sharedTab?.kind === 'user_tab' ? (
                  <LinkBreak size={16} weight="bold" aria-hidden />
                ) : (
                  <ShareNetwork size={16} weight="bold" aria-hidden />
                )}
                {isWideToolbar && session.sharedTab?.kind === 'user_tab' ? (
                  <span className="wb-browser-share-pill-text min-w-0 truncate">
                    {session.sharedTab.origin}
                  </span>
                ) : null}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                disabled={!session.sessionId || session.loading || savingPage}
                aria-busy={savingPage || undefined}
                onClick={handleSavePage}
                aria-label={t('browser.saveToLearningSpace', { defaultValue: '存入学习空间' })}
                title={t('browser.saveToLearningSpace', { defaultValue: '存入学习空间' })}
              >
                <BookmarkSimple size={16} weight="bold" aria-hidden />
              </DsButton>
              {isWideToolbar ? (
                <DsButton
                  variant="ghost"
                  size="sm"
                  iconOnly
                  disabled={!session.sessionId || capturingRegion}
                  onClick={handleStartRegionPicker}
                  aria-label={t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
                  title={t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
                >
                  <Crosshair size={16} weight="bold" aria-hidden />
                </DsButton>
              ) : null}
              <AppMenu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
                <AppMenuTrigger asChild>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label={t('browser.moreActions', { defaultValue: '更多浏览器操作' })}
                    title={t('browser.moreActions', { defaultValue: '更多浏览器操作' })}
                    data-testid="wb-browser-more-menu"
                  >
                    <DotsThree size={16} weight="bold" aria-hidden />
                  </DsButton>
                </AppMenuTrigger>
                <AppMenuContent align="end">
                  {!isWideToolbar && session.sessionId ? (
                    <>
                      <AppMenuItem
                        icon={<ArrowClockwise size={14} />}
                        disabled={session.loading}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          handleReload();
                        }}
                      >
                        {t('browser.reload')}
                      </AppMenuItem>
                      <AppMenuItem
                        icon={<Crosshair size={14} />}
                        disabled={capturingRegion}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          handleStartRegionPicker();
                        }}
                      >
                        {t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
                      </AppMenuItem>
                    </>
                  ) : null}
                  {session.sessionId ? (
                    <AppMenuItem
                      icon={<FileText size={14} />}
                      disabled={extracting || session.loading}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        handleExtractContent();
                      }}
                    >
                      {t('browser.copyMarkdown', { defaultValue: '复制网页正文' })}
                    </AppMenuItem>
                  ) : null}
                  {visibleTabs.length === 0 ? (
                    <AppMenuItem
                      icon={<Plus size={14} />}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        handleNewTab();
                      }}
                    >
                      {t('browser.newTab')}
                    </AppMenuItem>
                  ) : null}
                </AppMenuContent>
              </AppMenu>
            </>
          ) : null}
          <ToolbarControlStatus controlMode={session.controlMode} onTakeOver={handleTakeOver} />
        </div>
      </div>
      {sourceHint && onSourcePage && !gatesDisabled && (
        <div className="wb-browser-source-hint" role="status" data-testid="wb-browser-source-hint">
          <div className="min-w-0">
            <strong>{sourceHint.highlightUrl ? t('browser.locateHint') : t('browser.pageOnlyHint')}</strong>
            {sourceHint.quote && <div title={sourceHint.quote}>{sourceHint.quote}</div>}
          </div>
          <DsButton size="sm" variant="ghost" iconOnly aria-label={t('browser.dismissError')}
            onClick={() => setPendingAnchorReveal(null)}>
            <X size={14} aria-hidden />
          </DsButton>
        </div>
      )}
      {!gatesDisabled && session.sessionId && activeVideo?.hasVideo ? (
        <div
          className="wb-browser-video-bar"
          role="toolbar"
          aria-label={t('browser.videoCompanion.ariaLabel', { defaultValue: '网课时间轴伴读栏' })}
          data-testid="wb-browser-video-bar"
        >
          <div className="wb-browser-video-bar-left">
            <DsButton
              variant="ghost"
              size="sm"
              disabled={capturingVideoMoment}
              onClick={handleCaptureVideoMoment}
              className="wb-browser-handback-resume"
              data-testid="wb-browser-video-capture-btn"
            >
              <Camera size={14} weight="bold" aria-hidden />
              {capturingVideoMoment
                ? t('browser.videoCompanion.capturingMoment', { defaultValue: '正在截帧…' })
                : t('browser.videoCompanion.captureMoment', {
                    time: formatVideoTimestamp(activeVideo.currentTime),
                    defaultValue: '截帧记笔记 {{time}}',
                  })}
            </DsButton>
          </div>
          <div className="wb-browser-video-bar-rates">
            {VIDEO_PLAYBACK_RATES.map((rate) => {
              const isRateActive = Math.abs(activeVideo.playbackRate - rate) < 0.05;
              return (
                <DsButton
                  key={rate}
                  variant="ghost"
                  size="sm"
                  aria-pressed={isRateActive}
                  className={cn(isRateActive && 'wb-browser-video-rate-active')}
                  onClick={() => handleSetVideoPlaybackRate(rate)}
                  aria-label={t('browser.videoCompanion.rateLabel', {
                    rate: String(rate),
                    defaultValue: '倍速 {{rate}}x',
                  })}
                  data-testid={`wb-browser-video-rate-${rate}`}
                >
                  {`${rate}x`}
                </DsButton>
              );
            })}
          </div>
        </div>
      ) : null}
      {!gatesDisabled && session.lastError ? (
        <div className="wb-browser-error" role="alert" data-testid="wb-browser-error">
          <WarningCircle size={14} weight="fill" aria-hidden />
          <span className="wb-browser-error-text">
            {localizeBrowserGateMessage(session.lastError ?? '')}
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className="wb-browser-error-dismiss"
            onClick={session.clearError}
            aria-label={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
            title={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
          >
            <X size={12} weight="bold" aria-hidden />
          </DsButton>
        </div>
      ) : !gatesDisabled &&
        hostMode === 'remote' &&
        session.sessionId &&
        session.remoteDisconnected ? (
        <div
          className="wb-browser-reconnect"
          role="status"
          data-testid="wb-browser-remote-reconnect"
        >
          <span className="wb-browser-reconnect-copy">
            <WifiSlash size={14} weight="bold" aria-hidden />
            <span className="min-w-0 truncate">
              {session.remoteDisconnectReason ??
                t('browser.remoteDisconnected', {
                  defaultValue: '远程浏览器连接已断开，请重新连接以继续浏览',
                })}
            </span>
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={reconnectingRemote}
            onClick={handleReconnectRemote}
            className="wb-browser-handback-resume"
          >
            {t('browser.remoteReconnectAction', { defaultValue: '重新连接' })}
          </DsButton>
        </div>
      ) : !gatesDisabled &&
        session.sessionId &&
        session.pendingHandoff !== null &&
        (session.pendingHandoff.chatSessionId || session.pendingHandoff.toolCallId ||
          session.pendingHandoff.reason === 'password_blocked') ? (
        <div
          className="wb-browser-handback"
          role="region"
          aria-label={t('browser.takeoverPendingBanner')}
          data-testid="wb-browser-handback"
        >
          <div className="wb-browser-handback-copy">
            <p className="wb-browser-handback-text">{t('browser.takeoverPendingBanner')}</p>
            {session.takeoverReason === 'password_blocked' ? (
              <p className="wb-browser-handback-sub">{t('browser.takeoverPasswordHint')}</p>
            ) : null}
          </div>
          <div className="wb-browser-handback-actions">
            <DsButton
              variant="ghost"
              size="sm"
              className="wb-browser-handback-resume"
              disabled={session.handbackBusy}
              onClick={handleResumeAgentControl}
            >
              {t('browser.resumeAgentControl')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              disabled={session.handbackBusy}
              onClick={handleCancelHandback}
            >
              {t('browser.cancelHandback')}
            </DsButton>
          </div>
        </div>
      ) : !gatesDisabled && !session.sessionId && session.endedHandoffNotice ? (
        <div
          className="wb-browser-handback"
          role="status"
          data-testid="wb-browser-session-ended-notice"
        >
          <div className="wb-browser-handback-copy">
            <p className="wb-browser-handback-text">{t('browser.sessionEndedBanner')}</p>
          </div>
          <div className="wb-browser-handback-actions">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={session.dismissEndedHandoffNotice}
            >
              {t('browser.dismissEndedBanner')}
            </DsButton>
          </div>
        </div>
      ) : !gatesDisabled && pendingDownloadNotice ? (
        <div
          className="wb-browser-reconnect"
          role="status"
          data-testid="wb-browser-download-notice"
        >
          <span className="wb-browser-reconnect-copy">
            <DownloadSimple size={14} weight="bold" aria-hidden />
            <span className="min-w-0 truncate">
              {t('browser.downloadCompletedNotice', {
                filename: pendingDownloadNotice.filename,
                defaultValue: '已下载 {{filename}}',
              })}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              disabled={importingDownload}
              onClick={handleImportDownload}
              className="wb-browser-handback-resume"
              data-testid="wb-browser-import-download-btn"
            >
              {importingDownload
                ? t('browser.importingDownload', { defaultValue: '正在存入…' })
                : t('browser.saveToLearningSpace', { defaultValue: '存入学习空间' })}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={importingDownload}
              onClick={dismissDownloadNotice}
              aria-label={t('browser.dismissDownloadNotice', { defaultValue: '关闭下载提示' })}
              title={t('browser.dismissDownloadNotice', { defaultValue: '关闭下载提示' })}
              data-testid="wb-browser-dismiss-download-btn"
            >
              <X size={12} weight="bold" aria-hidden />
            </DsButton>
          </div>
        </div>
      ) : null}
      <div
        className="wb-browser-page-frame"
        data-wb-browser-page-frame
        data-host-mode={hostMode ?? 'pending'}
        aria-busy={session.loading || undefined}
      >
        <div ref={pageSlotRef} className="wb-browser-page-slot" data-wb-browser-page-slot>
          {session.sessionId &&
          hostMode === 'embedded' &&
          (browserOverlayOpen || domOccluded) &&
          !regionPickerState.open &&
          cachedSurfaceSnapshotUrl ? (
            <img
              src={cachedSurfaceSnapshotUrl}
              alt=""
              aria-hidden="true"
              className="wb-browser-occlusion-standin"
              data-testid="wb-browser-occlusion-standin"
            />
          ) : null}
          {session.sessionId && hostMode === 'remote' ? (
            <RemoteScreencastViewport
              frame={session.screencastFrame}
              controlMode={session.controlMode}
              onRemoteInput={handleRemoteInput}
              onFrameAck={handleRemoteFrameAck}
              onViewportResize={handleRemoteViewportResize}
              onAutoTakeOver={handleTakeOver}
            />
          ) : null}
        </div>
        <BrowserRegionPickerOverlay
          open={regionPickerState.open}
          imageDataUrl={regionPickerState.imageDataUrl}
          viewportWidth={regionPickerState.width}
          viewportHeight={regionPickerState.height}
          pageUrl={session.currentUrl}
          pageTitle={session.title}
          onCancel={handleCancelRegionPicker}
          onConfirm={handleConfirmRegionPicker}
          onSaveToNote={handleRegionSaveToNote}
          onCreateFlashcard={handleRegionCreateFlashcard}
          onResolveRegionCapture={handleResolveRegionCapture}
        />
        {!session.sessionId ? (
          <div className="wb-browser-empty" data-wb-browser-empty data-wb-browser-disabled={gatesDisabled ? 'true' : undefined}>
            <Globe size={28} weight="regular" aria-hidden className="wb-browser-empty-icon" />
            <span className="wb-browser-empty-title">
              {gatesDisabled
                ? t('browser.activateEmptyTitle')
                : t('browser.emptyHint')}
            </span>
            {gatesDisabled ? (
              <>
                <span className="wb-browser-empty-sub">
                  {t('browser.activateEmptySubtitle')}
                </span>
                <DsButton
                  variant="ghost"
                  size="sm"
                  disabled={activatingBrowser}
                  className="wb-browser-hint-action"
                  onClick={handleActivateBrowser}
                  data-testid="wb-browser-activate-btn"
                >
                  {activatingBrowser
                    ? t('browser.activatingButton', { defaultValue: '正在开启…' })
                    : t('browser.activateButton', { defaultValue: '开启内置学习浏览器' })}
                </DsButton>
              </>
            ) : null}
          </div>
        ) : null}
        {session.sessionId && hostMode === 'detached' ? (
          <DetachedPageHint onShowContent={handleShowContent} />
        ) : null}
        {session.sessionId && hostMode === 'headless' ? (
          <HeadlessPageHint onShowContent={handlePromoteToInteractive} />
        ) : null}
        {session.sessionId && hostMode === 'unsupported' ? (
          <UnsupportedPageHint />
        ) : null}
      </div>
    </div>
    <LocalhostOriginGrantDialog
      open={!gatesDisabled && pendingLocalOriginPrompt !== null}
      origin={pendingLocalOriginPrompt?.origin ?? ''}
      url={pendingLocalOriginPrompt?.url ?? ''}
      reason={pendingLocalOriginPrompt?.reason ?? null}
      submitting={grantingLocalAccess}
      onGrant={handleGrantLocalOrigin}
      onCancel={dismissLocalOriginPrompt}
    />
    </>
  );
};

export default BrowserAppWindow;

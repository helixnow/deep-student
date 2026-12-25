/**
 * BrowserToolbar — navigation buttons, IME-safe address bar, study/share actions,
 * overflow menu, and inline agent control indicator.
 */
import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  ArrowLeft,
  ArrowRight,
  BookmarkSimple,
  Crosshair,
  DotsThree,
  FileText,
  Globe,
  LinkBreak,
  LockOpen,
  LockSimple,
  Plus,
  Robot,
  ShareNetwork,
  X,
} from '@phosphor-icons/react';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu';
import { DsButton } from '@/components/ui/DsButton';
import {
  useBrowserSessionStore,
  type BrowserControlMode,
  type BrowserSharedTabInfo,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import { cn } from '@/utils/cn';
import { sourcePage } from './browserSource';
import { RemoteExcerptMenu } from './RemoteExcerptMenu';
import { IME_TRAILING_ENTER_GUARD_MS } from './RemoteScreencastViewport';

export type BrowserConnectionSecurity = 'secure' | 'insecure' | 'neutral';

export function browserConnectionSecurity(
  currentUrl: string,
  hasSession: boolean,
): BrowserConnectionSecurity {
  if (!hasSession || !currentUrl) return 'neutral';
  try {
    const protocol = new URL(currentUrl).protocol.toLowerCase();
    if (protocol === 'https:') return 'secure';
    if (protocol === 'http:') return 'insecure';
  } catch {
    return 'neutral';
  }
  return 'neutral';
}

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
  security: BrowserConnectionSecurity;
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
        <span className="wb-browser-spinner" role="status" aria-label={t('window.loading')} />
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
    <div className="wb-browser-control is-agent" role="status" data-control-mode="agent">
      <span className="wb-browser-control-label">
        <Robot size={14} weight="fill" aria-hidden />
        <span className="min-w-0 truncate">{t('browser.agentActive')}</span>
      </span>
      <DsButton variant="ghost" size="sm" className="wb-browser-takeover" onClick={onTakeOver}>
        {t('browser.takeOver')}
      </DsButton>
    </div>
  );
};

export interface BrowserToolbarSessionSlice {
  sessionId: string | null;
  activeTabId: string | null;
  currentUrl: string;
  loading: boolean;
  controlMode: BrowserControlMode;
  sharedTab: BrowserSharedTabInfo | null;
}

export interface BrowserToolbarNavSlice {
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
}

export interface BrowserToolbarAddressSlice {
  draft: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onDraftChange: (value: string) => void;
  onSubmit: (value: string) => void;
}

export interface BrowserToolbarActionsSlice {
  sharingBusy: boolean;
  savingPage: boolean;
  capturingRegion: boolean;
  extracting: boolean;
  onToggleShareTab: () => void;
  onSavePage: () => void;
  onStartRegionPicker: () => void;
  onExtractContent: () => void;
  onNewTab: () => void;
  onTakeOver: () => void;
}

export interface BrowserToolbarProps {
  gatesDisabled: boolean;
  isWideToolbar: boolean;
  hasVisibleTabs: boolean;
  hostMode: BrowserSurfaceHostMode | null;
  session: BrowserToolbarSessionSlice;
  nav: BrowserToolbarNavSlice;
  address: BrowserToolbarAddressSlice;
  actions: BrowserToolbarActionsSlice;
}

export const BrowserToolbar: React.FC<BrowserToolbarProps> = ({
  gatesDisabled,
  isWideToolbar,
  hasVisibleTabs,
  hostMode,
  session,
  nav,
  address,
  actions,
}) => {
  const { t } = useTranslation('workbench');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const documentRevision = useBrowserSessionStore((s) => s.documentRevision);
  const isUserSharedTab = session.sharedTab?.kind === 'user_tab';

  return (
    <div className="wb-browser-toolbar">
      <NavControls
        canGoBack={!gatesDisabled && nav.canGoBack}
        canGoForward={!gatesDisabled && nav.canGoForward}
        canReload={isWideToolbar && !gatesDisabled && Boolean(session.sessionId)}
        loading={session.loading}
        onBack={nav.onBack}
        onForward={nav.onForward}
        onReload={nav.onReload}
        onStop={nav.onStop}
      />
      <AddressBar
        draft={address.draft}
        loading={session.loading}
        disabled={gatesDisabled}
        security={browserConnectionSecurity(session.currentUrl, Boolean(session.sessionId))}
        inputRef={address.inputRef}
        onDraftChange={gatesDisabled ? () => undefined : address.onDraftChange}
        onSubmit={address.onSubmit}
      />
      <div className="wb-browser-toolbar-actions">
        {!gatesDisabled ? (
          <>
            {hostMode === 'remote' &&
              session.sessionId &&
              session.controlMode === 'user' &&
              !session.loading &&
              Boolean(sourcePage(session.currentUrl)) && (
                <RemoteExcerptMenu
                  key={`${session.sessionId}:${session.activeTabId}:${session.currentUrl}:${documentRevision}`}
                  sessionId={session.sessionId}
                  pageUrl={session.currentUrl}
                />
              )}
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly={!isWideToolbar || !isUserSharedTab}
              disabled={!session.sessionId || actions.sharingBusy}
              aria-pressed={isUserSharedTab}
              className={cn(
                isUserSharedTab && 'wb-browser-share-active',
                isWideToolbar && isUserSharedTab && 'wb-browser-share-pill',
              )}
              onClick={actions.onToggleShareTab}
              aria-label={
                isUserSharedTab ? t('browser.stopSharingTab') : t('browser.shareCurrentTab')
              }
              title={
                isUserSharedTab && session.sharedTab
                  ? t('browser.sharedWithAssistant', { origin: session.sharedTab.origin })
                  : t('browser.shareCurrentTab')
              }
            >
              {isUserSharedTab ? (
                <LinkBreak size={16} weight="bold" aria-hidden />
              ) : (
                <ShareNetwork size={16} weight="bold" aria-hidden />
              )}
              {isWideToolbar && isUserSharedTab && session.sharedTab ? (
                <span className="wb-browser-share-pill-text min-w-0 truncate">
                  {session.sharedTab.origin}
                </span>
              ) : null}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={!session.sessionId || session.loading || actions.savingPage}
              aria-busy={actions.savingPage || undefined}
              onClick={actions.onSavePage}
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
                disabled={!session.sessionId || actions.capturingRegion}
                onClick={actions.onStartRegionPicker}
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
                        nav.onReload();
                      }}
                    >
                      {t('browser.reload')}
                    </AppMenuItem>
                    <AppMenuItem
                      icon={<Crosshair size={14} />}
                      disabled={actions.capturingRegion}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        actions.onStartRegionPicker();
                      }}
                    >
                      {t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
                    </AppMenuItem>
                  </>
                ) : null}
                {session.sessionId ? (
                  <AppMenuItem
                    icon={<FileText size={14} />}
                    disabled={actions.extracting || session.loading}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      actions.onExtractContent();
                    }}
                  >
                    {t('browser.copyMarkdown', { defaultValue: '复制网页正文' })}
                  </AppMenuItem>
                ) : null}
                {!hasVisibleTabs ? (
                  <AppMenuItem
                    icon={<Plus size={14} />}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      actions.onNewTab();
                    }}
                  >
                    {t('browser.newTab')}
                  </AppMenuItem>
                ) : null}
              </AppMenuContent>
            </AppMenu>
          </>
        ) : null}
        <ToolbarControlStatus controlMode={session.controlMode} onTakeOver={actions.onTakeOver} />
      </div>
    </div>
  );
};

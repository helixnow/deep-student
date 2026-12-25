/**
 * BrowserToolbar — slot-composed toolbar container and flat-prop chrome
 * subcomponents (navigation controls, IME-safe address bar, share-tab control,
 * study capture triggers, overflow menu, and inline agent control indicator).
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
import type { BrowserControlMode, BrowserSharedTabInfo } from '@/features/browser';
import { cn } from '@/utils/cn';
import { IME_TRAILING_ENTER_GUARD_MS } from './browserChromeEvents';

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

export interface BrowserToolbarProps {
  children: React.ReactNode;
}

export const BrowserToolbar: React.FC<BrowserToolbarProps> = ({ children }) => (
  <div className="wb-browser-toolbar">{children}</div>
);

export interface BrowserNavControlsProps {
  canGoBack: boolean;
  canGoForward: boolean;
  canReload: boolean;
  loading: boolean;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
}

export const BrowserNavControls: React.FC<BrowserNavControlsProps> = ({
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

export interface BrowserAddressBarProps {
  draft: string;
  loading: boolean;
  disabled?: boolean;
  security: BrowserConnectionSecurity;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onDraftChange: (value: string) => void;
  onSubmit: (value: string) => void;
}

export const BrowserAddressBar: React.FC<BrowserAddressBarProps> = ({
  draft,
  loading,
  disabled = false,
  security,
  inputRef,
  onDraftChange,
  onSubmit,
}) => {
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
        onChange={(e) => {
          if (!disabled) onDraftChange(e.target.value);
        }}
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

export interface BrowserToolbarActionsProps {
  children: React.ReactNode;
}

export const BrowserToolbarActions: React.FC<BrowserToolbarActionsProps> = ({ children }) => (
  <div className="wb-browser-toolbar-actions">{children}</div>
);

export interface BrowserShareTabButtonProps {
  hasSession: boolean;
  sharedTab: BrowserSharedTabInfo | null;
  sharingBusy: boolean;
  isWideToolbar: boolean;
  onToggleShareTab: () => void;
}

export const BrowserShareTabButton: React.FC<BrowserShareTabButtonProps> = ({
  hasSession,
  sharedTab,
  sharingBusy,
  isWideToolbar,
  onToggleShareTab,
}) => {
  const { t } = useTranslation('workbench');
  const isUserSharedTab = sharedTab?.kind === 'user_tab';

  return (
    <DsButton
      variant="ghost"
      size="sm"
      iconOnly={!isWideToolbar || !isUserSharedTab}
      disabled={!hasSession || sharingBusy}
      aria-pressed={isUserSharedTab}
      className={cn(
        isUserSharedTab && 'wb-browser-share-active',
        isWideToolbar && isUserSharedTab && 'wb-browser-share-pill',
      )}
      onClick={onToggleShareTab}
      aria-label={isUserSharedTab ? t('browser.stopSharingTab') : t('browser.shareCurrentTab')}
      title={
        isUserSharedTab && sharedTab
          ? t('browser.sharedWithAssistant', { origin: sharedTab.origin })
          : t('browser.shareCurrentTab')
      }
    >
      {isUserSharedTab ? (
        <LinkBreak size={16} weight="bold" aria-hidden />
      ) : (
        <ShareNetwork size={16} weight="bold" aria-hidden />
      )}
      {isWideToolbar && isUserSharedTab && sharedTab ? (
        <span className="wb-browser-share-pill-text min-w-0 truncate">{sharedTab.origin}</span>
      ) : null}
    </DsButton>
  );
};

export interface BrowserStudyActionButtonsProps {
  hasSession: boolean;
  loading: boolean;
  savingPage: boolean;
  capturingRegion: boolean;
  isWideToolbar: boolean;
  onSavePage: () => void;
  onStartRegionPicker: () => void;
}

export const BrowserStudyActionButtons: React.FC<BrowserStudyActionButtonsProps> = ({
  hasSession,
  loading,
  savingPage,
  capturingRegion,
  isWideToolbar,
  onSavePage,
  onStartRegionPicker,
}) => {
  const { t } = useTranslation('workbench');

  return (
    <>
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        disabled={!hasSession || loading || savingPage}
        aria-busy={savingPage || undefined}
        onClick={onSavePage}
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
          disabled={!hasSession || capturingRegion}
          onClick={onStartRegionPicker}
          aria-label={t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
          title={t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
        >
          <Crosshair size={16} weight="bold" aria-hidden />
        </DsButton>
      ) : null}
    </>
  );
};

export interface BrowserMoreMenuProps {
  hasSession: boolean;
  loading: boolean;
  isWideToolbar: boolean;
  hasVisibleTabs: boolean;
  capturingRegion: boolean;
  extracting: boolean;
  onReload: () => void;
  onStartRegionPicker: () => void;
  onExtractContent: () => void;
  onNewTab: () => void;
}

export const BrowserMoreMenu: React.FC<BrowserMoreMenuProps> = ({
  hasSession,
  loading,
  isWideToolbar,
  hasVisibleTabs,
  capturingRegion,
  extracting,
  onReload,
  onStartRegionPicker,
  onExtractContent,
  onNewTab,
}) => {
  const { t } = useTranslation('workbench');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  return (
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
        {!isWideToolbar && hasSession ? (
          <>
            <AppMenuItem
              icon={<ArrowClockwise size={14} />}
              disabled={loading}
              onClick={() => {
                setMoreMenuOpen(false);
                onReload();
              }}
            >
              {t('browser.reload')}
            </AppMenuItem>
            <AppMenuItem
              icon={<Crosshair size={14} />}
              disabled={capturingRegion}
              onClick={() => {
                setMoreMenuOpen(false);
                onStartRegionPicker();
              }}
            >
              {t('browser.regionPicker.trigger', { defaultValue: '框选提问' })}
            </AppMenuItem>
          </>
        ) : null}
        {hasSession ? (
          <AppMenuItem
            icon={<FileText size={14} />}
            disabled={extracting || loading}
            onClick={() => {
              setMoreMenuOpen(false);
              onExtractContent();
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
              onNewTab();
            }}
          >
            {t('browser.newTab')}
          </AppMenuItem>
        ) : null}
      </AppMenuContent>
    </AppMenu>
  );
};

export interface BrowserControlStatusProps {
  controlMode: BrowserControlMode;
  onTakeOver: () => void;
}

export const BrowserControlStatus: React.FC<BrowserControlStatusProps> = ({
  controlMode,
  onTakeOver,
}) => {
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

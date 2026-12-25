/**
 * BrowserSurfacePlaceholders — empty/gated, detached, headless, and unsupported
 * page-slot overlays shown when the browser page is not directly embedded.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, EyeSlash, Globe, Prohibit } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { BrowserSurfaceHostMode } from '@/features/browser';

export interface BrowserPageStateOverlayProps {
  sessionId: string | null;
  hostMode: BrowserSurfaceHostMode | null;
  gatesDisabled: boolean;
  activatingBrowser: boolean;
  onActivateBrowser: () => void;
  onShowContent: () => void;
  onPromoteToInteractive: () => void;
}

export const BrowserPageStateOverlay: React.FC<BrowserPageStateOverlayProps> = ({
  sessionId,
  hostMode,
  gatesDisabled,
  activatingBrowser,
  onActivateBrowser,
  onShowContent,
  onPromoteToInteractive,
}) => {
  const { t } = useTranslation('workbench');

  if (!sessionId) {
    return (
      <div
        className="wb-browser-empty"
        data-wb-browser-empty
        data-wb-browser-disabled={gatesDisabled ? 'true' : undefined}
      >
        <Globe size={28} weight="regular" aria-hidden className="wb-browser-empty-icon" />
        <span className="wb-browser-empty-title">
          {gatesDisabled ? t('browser.activateEmptyTitle') : t('browser.emptyHint')}
        </span>
        {gatesDisabled ? (
          <>
            <span className="wb-browser-empty-sub">{t('browser.activateEmptySubtitle')}</span>
            <DsButton
              variant="ghost"
              size="sm"
              disabled={activatingBrowser}
              className="wb-browser-hint-action"
              onClick={onActivateBrowser}
              data-testid="wb-browser-activate-btn"
            >
              {activatingBrowser
                ? t('browser.activatingButton', { defaultValue: '正在开启…' })
                : t('browser.activateButton', { defaultValue: '开启内置学习浏览器' })}
            </DsButton>
          </>
        ) : null}
      </div>
    );
  }

  if (hostMode === 'detached') {
    return (
      <div className="wb-browser-detached" data-wb-browser-detached>
        <p className="wb-browser-hint-text">{t('browser.detachedHint')}</p>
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
  }

  if (hostMode === 'headless') {
    return (
      <div className="wb-browser-state-view" data-wb-browser-headless>
        <EyeSlash size={28} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
        <p className="wb-browser-state-text">{t('browser.headlessHint')}</p>
        <DsButton
          variant="ghost"
          size="sm"
          className="wb-browser-hint-action"
          onClick={onPromoteToInteractive}
        >
          <ArrowSquareOut size={14} weight="bold" aria-hidden />
          {t('browser.promoteForeground')}
        </DsButton>
      </div>
    );
  }

  if (hostMode === 'unsupported') {
    return (
      <div className="wb-browser-state-view" data-wb-browser-unsupported>
        <Prohibit size={28} weight="duotone" aria-hidden className="wb-browser-empty-icon" />
        <p className="wb-browser-state-text">{t('browser.unsupportedHint')}</p>
      </div>
    );
  }

  return null;
};

/**
 * BrowserStatusBanners — webpage anchor hint, course video companion bar, and
 * single-slot priority status banner arbitration (error > reconnect > handback >
 * ended-session notice > download notice).
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, DownloadSimple, WarningCircle, WifiSlash, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  localizeBrowserGateMessage,
  useBrowserSessionStore,
  type BrowserPendingHandoffInfo,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import { cn } from '@/utils/cn';
import { sourcePage } from './browserSource';
import { formatVideoTimestamp } from './browserStudyActions';

const VIDEO_PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

export interface BrowserBannerSessionSlice {
  sessionId: string | null;
  currentUrl: string;
  lastError: string | null;
  remoteDisconnected: boolean;
  remoteDisconnectReason: string | null;
  pendingHandoff: BrowserPendingHandoffInfo | null;
  takeoverReason: string | null;
  handbackBusy: boolean;
  endedHandoffNotice: boolean;
}

export interface BrowserVideoBarActions {
  capturing: boolean;
  onCaptureMoment: () => void;
  onSetPlaybackRate: (rate: number) => void;
}

export interface BrowserPriorityBannerActions {
  reconnectingRemote: boolean;
  importingDownload: boolean;
  onClearError: () => void;
  onReconnectRemote: () => void;
  onResumeAgentControl: () => void;
  onCancelHandback: () => void;
  onDismissEndedHandoff: () => void;
  onImportDownload: () => void;
}

export interface BrowserStatusBannersProps {
  gatesDisabled: boolean;
  hostMode: BrowserSurfaceHostMode | null;
  session: BrowserBannerSessionSlice;
  videoActions: BrowserVideoBarActions;
  bannerActions: BrowserPriorityBannerActions;
}

export const BrowserStatusBanners: React.FC<BrowserStatusBannersProps> = ({
  gatesDisabled,
  hostMode,
  session,
  videoActions,
  bannerActions,
}) => {
  const { t } = useTranslation('workbench');
  const pendingDownloadNotice = useBrowserSessionStore((s) => s.pendingDownloadNotice);
  const dismissDownloadNotice = useBrowserSessionStore((s) => s.dismissDownloadNotice);
  const activeVideo = useBrowserSessionStore((s) => s.activeVideo);
  const pendingAnchorReveal = useBrowserSessionStore((s) => s.pendingAnchorReveal);
  const setPendingAnchorReveal = useBrowserSessionStore((s) => s.setPendingAnchorReveal);

  if (gatesDisabled) return null;

  const sourceHint = pendingAnchorReveal?.mode === 'webpage' ? pendingAnchorReveal : null;
  const onSourcePage =
    sourceHint !== null && sourcePage(session.currentUrl) === sourcePage(sourceHint.url);

  const showHandbackBanner =
    Boolean(session.sessionId) &&
    session.pendingHandoff !== null &&
    Boolean(
      session.pendingHandoff.chatSessionId ||
        session.pendingHandoff.toolCallId ||
        session.pendingHandoff.reason === 'password_blocked',
    );

  return (
    <>
      {sourceHint && onSourcePage ? (
        <div className="wb-browser-source-hint" role="status" data-testid="wb-browser-source-hint">
          <div className="min-w-0">
            <strong>
              {sourceHint.highlightUrl ? t('browser.locateHint') : t('browser.pageOnlyHint')}
            </strong>
            {sourceHint.quote ? <div title={sourceHint.quote}>{sourceHint.quote}</div> : null}
          </div>
          <DsButton
            size="sm"
            variant="ghost"
            iconOnly
            aria-label={t('browser.dismissError')}
            onClick={() => setPendingAnchorReveal(null)}
          >
            <X size={14} aria-hidden />
          </DsButton>
        </div>
      ) : null}

      {session.sessionId && activeVideo?.hasVideo ? (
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
              disabled={videoActions.capturing}
              onClick={videoActions.onCaptureMoment}
              className="wb-browser-handback-resume"
              data-testid="wb-browser-video-capture-btn"
            >
              <Camera size={14} weight="bold" aria-hidden />
              {videoActions.capturing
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
                  onClick={() => videoActions.onSetPlaybackRate(rate)}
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

      {session.lastError ? (
        <div className="wb-browser-error" role="alert" data-testid="wb-browser-error">
          <WarningCircle size={14} weight="fill" aria-hidden />
          <span className="wb-browser-error-text">
            {localizeBrowserGateMessage(session.lastError)}
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className="wb-browser-error-dismiss"
            onClick={bannerActions.onClearError}
            aria-label={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
            title={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
          >
            <X size={12} weight="bold" aria-hidden />
          </DsButton>
        </div>
      ) : hostMode === 'remote' && session.sessionId && session.remoteDisconnected ? (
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
            disabled={bannerActions.reconnectingRemote}
            onClick={bannerActions.onReconnectRemote}
            className="wb-browser-handback-resume"
          >
            {t('browser.remoteReconnectAction', { defaultValue: '重新连接' })}
          </DsButton>
        </div>
      ) : showHandbackBanner ? (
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
              onClick={bannerActions.onResumeAgentControl}
            >
              {t('browser.resumeAgentControl')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              disabled={session.handbackBusy}
              onClick={bannerActions.onCancelHandback}
            >
              {t('browser.cancelHandback')}
            </DsButton>
          </div>
        </div>
      ) : !session.sessionId && session.endedHandoffNotice ? (
        <div
          className="wb-browser-handback"
          role="status"
          data-testid="wb-browser-session-ended-notice"
        >
          <div className="wb-browser-handback-copy">
            <p className="wb-browser-handback-text">{t('browser.sessionEndedBanner')}</p>
          </div>
          <div className="wb-browser-handback-actions">
            <DsButton variant="ghost" size="sm" onClick={bannerActions.onDismissEndedHandoff}>
              {t('browser.dismissEndedBanner')}
            </DsButton>
          </div>
        </div>
      ) : pendingDownloadNotice ? (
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
              disabled={bannerActions.importingDownload}
              onClick={bannerActions.onImportDownload}
              className="wb-browser-handback-resume"
              data-testid="wb-browser-import-download-btn"
            >
              {bannerActions.importingDownload
                ? t('browser.importingDownload', { defaultValue: '正在存入…' })
                : t('browser.saveToLearningSpace', { defaultValue: '存入学习空间' })}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={bannerActions.importingDownload}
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
    </>
  );
};

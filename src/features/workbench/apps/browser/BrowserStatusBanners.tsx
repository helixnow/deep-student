/**
 * BrowserStatusBanners — cohesive flat-prop banner components:
 * - `BrowserSourceHintBanner`: webpage anchor reveal hint
 * - `BrowserVideoCompanionBar`: course video timestamp capture & speed bar
 * - `resolvePriorityBanner` + `BrowserPriorityBanner`: single-slot priority
 *   arbitration (`error` > `remote_disconnected` > `handback` > `session_ended` > `download`)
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

export interface BrowserSourceHintBannerProps {
  currentUrl: string;
}

export const BrowserSourceHintBanner: React.FC<BrowserSourceHintBannerProps> = ({
  currentUrl,
}) => {
  const { t } = useTranslation('workbench');
  const pendingAnchorReveal = useBrowserSessionStore((s) => s.pendingAnchorReveal);
  const setPendingAnchorReveal = useBrowserSessionStore((s) => s.setPendingAnchorReveal);

  const sourceHint = pendingAnchorReveal?.mode === 'webpage' ? pendingAnchorReveal : null;
  const onSourcePage =
    sourceHint !== null && sourcePage(currentUrl) === sourcePage(sourceHint.url);

  if (!sourceHint || !onSourcePage) return null;

  return (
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
  );
};

export interface BrowserVideoCompanionBarProps {
  sessionId: string | null;
  capturing: boolean;
  onCaptureMoment: () => void;
  onSetPlaybackRate: (rate: number) => void;
}

export const BrowserVideoCompanionBar: React.FC<BrowserVideoCompanionBarProps> = ({
  sessionId,
  capturing,
  onCaptureMoment,
  onSetPlaybackRate,
}) => {
  const { t } = useTranslation('workbench');
  const activeVideo = useBrowserSessionStore((s) => s.activeVideo);

  if (!sessionId || !activeVideo?.hasVideo) return null;

  return (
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
          disabled={capturing}
          onClick={onCaptureMoment}
          className="wb-browser-handback-resume"
          data-testid="wb-browser-video-capture-btn"
        >
          <Camera size={14} weight="bold" aria-hidden />
          {capturing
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
              onClick={() => onSetPlaybackRate(rate)}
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
  );
};

export type BrowserPriorityBannerModel =
  | { kind: 'error'; message: string }
  | { kind: 'remote_disconnected'; reason: string | null; reconnecting: boolean }
  | { kind: 'handback'; takeoverReason: string | null; busy: boolean }
  | { kind: 'session_ended' }
  | { kind: 'download'; filename: string; importing: boolean };

export interface ResolvePriorityBannerInput {
  hostMode: BrowserSurfaceHostMode | null;
  sessionId: string | null;
  lastError: string | null;
  remoteDisconnected: boolean;
  remoteDisconnectReason: string | null;
  pendingHandoff: BrowserPendingHandoffInfo | null;
  takeoverReason: string | null;
  handbackBusy: boolean;
  endedHandoffNotice: boolean;
  pendingDownloadNotice: { filename: string } | null;
  reconnectingRemote?: boolean;
  importingDownload?: boolean;
}

/**
 * Pure single-slot priority arbitration for browser status banners.
 * Priority order: error > remote_disconnected > handback > session_ended > download.
 */
export function resolvePriorityBanner(
  input: ResolvePriorityBannerInput,
): BrowserPriorityBannerModel | null {
  if (input.lastError) {
    return { kind: 'error', message: input.lastError };
  }

  if (input.hostMode === 'remote' && input.sessionId && input.remoteDisconnected) {
    return {
      kind: 'remote_disconnected',
      reason: input.remoteDisconnectReason,
      reconnecting: Boolean(input.reconnectingRemote),
    };
  }

  const showHandbackBanner =
    Boolean(input.sessionId) &&
    input.pendingHandoff !== null &&
    Boolean(
      input.pendingHandoff.chatSessionId ||
        input.pendingHandoff.toolCallId ||
        input.pendingHandoff.reason === 'password_blocked',
    );
  if (showHandbackBanner) {
    return {
      kind: 'handback',
      takeoverReason: input.takeoverReason,
      busy: input.handbackBusy,
    };
  }

  if (!input.sessionId && input.endedHandoffNotice) {
    return { kind: 'session_ended' };
  }

  if (input.pendingDownloadNotice) {
    return {
      kind: 'download',
      filename: input.pendingDownloadNotice.filename,
      importing: Boolean(input.importingDownload),
    };
  }

  return null;
}

export interface BrowserPriorityBannerProps {
  banner: BrowserPriorityBannerModel | null;
  onClearError: () => void;
  onReconnectRemote: () => void;
  onResumeAgentControl: () => void;
  onCancelHandback: () => void;
  onDismissEndedHandoff: () => void;
  onImportDownload: () => void;
  onDismissDownload: () => void;
}

export const BrowserPriorityBanner: React.FC<BrowserPriorityBannerProps> = ({
  banner,
  onClearError,
  onReconnectRemote,
  onResumeAgentControl,
  onCancelHandback,
  onDismissEndedHandoff,
  onImportDownload,
  onDismissDownload,
}) => {
  const { t } = useTranslation('workbench');
  if (!banner) return null;

  switch (banner.kind) {
    case 'error':
      return (
        <div className="wb-browser-error" role="alert" data-testid="wb-browser-error">
          <WarningCircle size={14} weight="fill" aria-hidden />
          <span className="wb-browser-error-text">
            {localizeBrowserGateMessage(banner.message)}
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            className="wb-browser-error-dismiss"
            onClick={onClearError}
            aria-label={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
            title={t('browser.dismissError', { defaultValue: '关闭错误提示' })}
          >
            <X size={12} weight="bold" aria-hidden />
          </DsButton>
        </div>
      );

    case 'remote_disconnected':
      return (
        <div
          className="wb-browser-reconnect"
          role="status"
          data-testid="wb-browser-remote-reconnect"
        >
          <span className="wb-browser-reconnect-copy">
            <WifiSlash size={14} weight="bold" aria-hidden />
            <span className="min-w-0 truncate">
              {banner.reason ??
                t('browser.remoteDisconnected', {
                  defaultValue: '远程浏览器连接已断开，请重新连接以继续浏览',
                })}
            </span>
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={banner.reconnecting}
            onClick={onReconnectRemote}
            className="wb-browser-handback-resume"
          >
            {t('browser.remoteReconnectAction', { defaultValue: '重新连接' })}
          </DsButton>
        </div>
      );

    case 'handback':
      return (
        <div
          className="wb-browser-handback"
          role="region"
          aria-label={t('browser.takeoverPendingBanner')}
          data-testid="wb-browser-handback"
        >
          <div className="wb-browser-handback-copy">
            <p className="wb-browser-handback-text">{t('browser.takeoverPendingBanner')}</p>
            {banner.takeoverReason === 'password_blocked' ? (
              <p className="wb-browser-handback-sub">{t('browser.takeoverPasswordHint')}</p>
            ) : null}
          </div>
          <div className="wb-browser-handback-actions">
            <DsButton
              variant="ghost"
              size="sm"
              className="wb-browser-handback-resume"
              disabled={banner.busy}
              onClick={onResumeAgentControl}
            >
              {t('browser.resumeAgentControl')}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              disabled={banner.busy}
              onClick={onCancelHandback}
            >
              {t('browser.cancelHandback')}
            </DsButton>
          </div>
        </div>
      );

    case 'session_ended':
      return (
        <div
          className="wb-browser-handback"
          role="status"
          data-testid="wb-browser-session-ended-notice"
        >
          <div className="wb-browser-handback-copy">
            <p className="wb-browser-handback-text">{t('browser.sessionEndedBanner')}</p>
          </div>
          <div className="wb-browser-handback-actions">
            <DsButton variant="ghost" size="sm" onClick={onDismissEndedHandoff}>
              {t('browser.dismissEndedBanner')}
            </DsButton>
          </div>
        </div>
      );

    case 'download':
      return (
        <div
          className="wb-browser-reconnect"
          role="status"
          data-testid="wb-browser-download-notice"
        >
          <span className="wb-browser-reconnect-copy">
            <DownloadSimple size={14} weight="bold" aria-hidden />
            <span className="min-w-0 truncate">
              {t('browser.downloadCompletedNotice', {
                filename: banner.filename,
                defaultValue: '已下载 {{filename}}',
              })}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              disabled={banner.importing}
              onClick={onImportDownload}
              className="wb-browser-handback-resume"
              data-testid="wb-browser-import-download-btn"
            >
              {banner.importing
                ? t('browser.importingDownload', { defaultValue: '正在存入…' })
                : t('browser.saveToLearningSpace', { defaultValue: '存入学习空间' })}
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={banner.importing}
              onClick={onDismissDownload}
              aria-label={t('browser.dismissDownloadNotice', { defaultValue: '关闭下载提示' })}
              title={t('browser.dismissDownloadNotice', { defaultValue: '关闭下载提示' })}
              data-testid="wb-browser-dismiss-download-btn"
            >
              <X size={12} weight="bold" aria-hidden />
            </DsButton>
          </div>
        </div>
      );
  }
};

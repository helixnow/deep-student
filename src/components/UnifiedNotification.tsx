import React, { useEffect, useRef, useState, useCallback, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, CheckCircle, Copy, Info, Warning, WarningCircle, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { IconSwap } from '@/components/ui/IconSwap';
import './UnifiedNotification.css';

const normalizeNotificationMessage = (input: unknown): string => {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  if (input instanceof Error) return input.message || input.toString();
  if (typeof input === 'object') {
    const r = input as Record<string, unknown>;
    if (typeof r.message === 'string' && r.message.trim()) return r.message;
    if (typeof r.error === 'string' && r.error.trim()) return r.error;
    if (typeof r.details === 'string' && r.details.trim()) return r.details;
    try { return JSON.stringify(r, null, 2); } catch { return '[object Object]'; }
  }
  if (typeof input === 'number' || typeof input === 'boolean') return String(input);
  return '';
};

export interface NotificationProps {
  notification: {
    type: 'success' | 'error' | 'info' | 'warning';
    message: string;
    visible: boolean;
    title?: string;
    action?: GlobalNotificationAction;
    borderTone?: GlobalNotificationBorderTone;
    icon?: GlobalNotificationIconMode;
    progress?: GlobalNotificationProgressMode;
    count?: number;
    updatedAt?: number;
  };
  onClose: () => void;
}

export interface GlobalNotificationAction {
  label: string;
  onClick: () => unknown;
}

export type GlobalNotificationIconMode = boolean | 'auto';
export type GlobalNotificationProgressMode = boolean | 'auto';

const shouldShowIcon = (
  type: GlobalNotificationType,
  icon: GlobalNotificationIconMode | undefined
): boolean => {
  if (icon === true) return true;
  if (icon === false) return false;
  return type === 'warning' || type === 'error';
};

const shouldShowProgress = (progress: GlobalNotificationProgressMode | undefined): boolean => progress === true;

export const UnifiedNotification: React.FC<NotificationProps> = ({ notification, onClose }) => {
  const { t } = useTranslation('common');
  const baseDuration = Math.min(6000 + (notification.message?.length ?? 0) * 20, 15000);
  const passive = notification.type === 'success' && !notification.action && !notification.progress && !notification.title;
  const DURATION = notification.action ? Math.max(12000, baseDuration)
    : passive ? Math.min(3000 + notification.message.length * 35, baseDuration) : baseDuration;
  const [isClosing, setIsClosing] = useState(false);
  const [isActionPending, setIsActionPending] = useState(false);
  const [isHoverExpanded, setIsHoverExpanded] = useState(false);
  const [isTimerPaused, setIsTimerPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef(0);
  const remainingRef = useRef(DURATION);
  const isClosingRef = useRef(false);
  const actionPendingRef = useRef(false);
  const isMountedRef = useRef(true);
  const hoverRef = useRef(false);
  const focusRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const expandRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collapseRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  const clear = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
  }, []);

  const pauseTimer = useCallback(() => {
    setIsTimerPaused(true);
    if (!timerRef.current) return;
    clear();
    remainingRef.current = Math.max(remainingRef.current - (Date.now() - startRef.current), 1000);
  }, [clear]);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsClosing(true);
    clear();
    const noMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const delay = noMotion ? 0 : 180;
    if (delay === 0) { onCloseRef.current(); return; }
    setTimeout(() => onCloseRef.current(), delay);
  }, [clear]);

  const handleCopy = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    const text = [notification.title, notification.message]
      .filter((p) => typeof p === 'string' && p.trim())
      .join(': ');
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }, [notification.title, notification.message]);

  const startTimer = useCallback((time: number) => {
    startRef.current = Date.now();
    clear();
    setIsTimerPaused(false);
    timerRef.current = setTimeout(handleClose, time);
  }, [clear, handleClose]);

  const maybeResume = useCallback(() => {
    if (isClosingRef.current || hoverRef.current || focusRef.current || actionPendingRef.current) return;
    startTimer(remainingRef.current);
  }, [startTimer]);

  const handleActionClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (actionPendingRef.current || isClosingRef.current) return;
    const actionFn = notification.action?.onClick;
    if (!actionFn) {
      handleClose();
      return;
    }

    actionPendingRef.current = true;
    pauseTimer();

    let result: unknown;
    try {
      result = actionFn();
    } catch (error) {
      actionPendingRef.current = false;
      console.error('[UnifiedNotification] Action handler threw:', error);
      handleClose();
      return;
    }

    if (
      result != null
      && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      setIsActionPending(true);
      void Promise.resolve(result)
        .catch((error) => {
          console.error('[UnifiedNotification] Async action handler failed:', error);
        })
        .finally(() => {
          actionPendingRef.current = false;
          if (isMountedRef.current) {
            setIsActionPending(false);
            handleClose();
          }
        });
      return;
    }

    actionPendingRef.current = false;
    handleClose();
  }, [handleClose, notification.action, pauseTimer]);

  // Auto-dismiss timer
  useEffect(() => {
    if (notification.visible) {
      setIsClosing(false);
      isClosingRef.current = false;
      remainingRef.current = DURATION;
      startTimer(DURATION);
    } else {
      setIsClosing(false);
      isClosingRef.current = false;
      setIsTimerPaused(false);
      clear();
    }
    return clear;
  }, [notification.visible, notification.updatedAt, startTimer, clear, DURATION]);

  // Reset on content change
  useEffect(() => {
    setIsHoverExpanded(false);
    actionPendingRef.current = false;
    setIsActionPending(false);
    if (expandRef.current) { clearTimeout(expandRef.current); expandRef.current = null; }
    if (collapseRef.current) { clearTimeout(collapseRef.current); collapseRef.current = null; }
  }, [notification.message, notification.title, notification.type, notification.updatedAt]);

  // Cleanup on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (expandRef.current) clearTimeout(expandRef.current);
      if (collapseRef.current) clearTimeout(collapseRef.current);
    };
  }, []);

  const handleMouseEnter = () => {
    // Taps also synthesize mouseenter, often without a matching mouseleave.
    if (window.matchMedia?.('(hover: none)').matches) return;
    hoverRef.current = true;
    pauseTimer();
    if (collapseRef.current) { clearTimeout(collapseRef.current); collapseRef.current = null; }
    expandRef.current = setTimeout(() => setIsHoverExpanded(true), 200);
  };

  const handleMouseLeave = () => {
    hoverRef.current = false;
    maybeResume();
    if (expandRef.current) { clearTimeout(expandRef.current); expandRef.current = null; }
    collapseRef.current = setTimeout(() => setIsHoverExpanded(false), 300);
  };

  // ★ 2026-07（移动端审计 L-6）：触屏横滑关闭。只在 touchend 判定
  // （横向位移 >56px 且明显大于纵向），不做拖拽跟随，避免与
  // .unified-notification 自身的 transform 过渡打架。
  const swipeRef = useRef<{ x: number; y: number } | null>(null);
  const handleTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    swipeRef.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = swipeRef.current;
    swipeRef.current = null;
    if (!start) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      handleClose();
    }
  };

  // ★ 2026-07-08（移动端审计 D-8）：展开长文本原来只有 hover 一条路，
  // 触屏设备点按切换展开/收起；桌面（细指针）不改变行为。
  const handleTapToggleExpand = (e: React.MouseEvent) => {
    if (typeof window === 'undefined' || !window.matchMedia?.('(pointer: coarse)').matches) return;
    if ((e.target as HTMLElement | null)?.closest('button')) return;
    if (expandRef.current) { clearTimeout(expandRef.current); expandRef.current = null; }
    if (collapseRef.current) { clearTimeout(collapseRef.current); collapseRef.current = null; }
    setIsHoverExpanded((prev) => !prev);
  };

  if (!notification.visible) return null;

  const isAssertive = notification.type === 'error' || notification.type === 'warning';
  const typeClass = {
    success: 'unified-notification-success',
    error: 'unified-notification-error',
    info: 'unified-notification-neutral',
    warning: 'unified-notification-warning',
  }[notification.type];
  const borderClass = '';
  const displayText = [notification.title, notification.message]
    .filter((p) => typeof p === 'string' && p.trim())
    .join(' ');
  const Icon = {
    success: CheckCircle,
    error: WarningCircle,
    info: Info,
    warning: Warning,
  }[notification.type];
  const showIcon = shouldShowIcon(notification.type, notification.icon);
  const showProgress = shouldShowProgress(notification.progress);
  const progressKey = `${notification.updatedAt ?? ''}-${notification.count ?? 1}-${displayText}`;
  const progressStyle = {
    '--notif-progress-duration': `${DURATION}ms`,
    '--notif-progress-play-state': isTimerPaused ? 'paused' : 'running',
  } as CSSProperties;

  return (
    <div
      className={`unified-notification ${typeClass} ${borderClass} ${isClosing ? 'hide' : 'show'} ${isHoverExpanded ? 'expanded' : ''}`}
      style={progressStyle}
      data-passive={passive || undefined}
      onClick={handleTapToggleExpand}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocusCapture={() => { focusRef.current = true; pauseTimer(); }}
      onBlurCapture={(e) => {
        if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return;
        focusRef.current = false;
        maybeResume();
      }}
      role={isAssertive ? 'alert' : 'status'}
      aria-live={isAssertive ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <div className="unified-notification-content">
        {showIcon && (
          <span className={`unified-notification-icon unified-notification-icon-${notification.type}`} aria-hidden="true">
            <Icon className="unified-notification-status-icon" weight="regular" />
          </span>
        )}
        <div className={`unified-notification-text${isHoverExpanded ? ' expanded' : ''}`}>
          {displayText}
        </div>
        {(notification.count ?? 1) > 1 && (
          <span className="unified-notification-count" aria-label={t('notifications.repeated', { count: notification.count })}>
            x{notification.count}
          </span>
        )}
        {notification.action && (
          <DsButton
            variant="ghost"
            size="sm"
            disabled={isActionPending || isClosing}
            aria-busy={isActionPending || undefined}
            className="unified-notification-action [@media(pointer:coarse)]:!min-h-11"
            onClick={handleActionClick}
          >
            {notification.action.label}
          </DsButton>
        )}
        {notification.type === 'error' && (
          <button
            className="unified-notification-copy"
            aria-label={t('notifications.copy_error')}
            onClick={handleCopy}
            type="button"
          >
            <IconSwap
              active={copied}
              a={<Copy className="unified-notification-copy-icon" weight="regular" />}
              b={<Check className="unified-notification-copy-icon" weight="regular" />}
            />
          </button>
        )}
        <DsButton variant="ghost" size="icon" iconOnly className="unified-notification-close" aria-label={t('close_notification')} onClick={handleClose}>
          <X className="unified-notification-close-icon" weight="regular" aria-hidden="true" />
        </DsButton>
      </div>
      {showProgress && (
        <span key={progressKey} className="unified-notification-progress" aria-hidden="true" />
      )}
    </div>
  );
};

export type GlobalNotificationType = 'success' | 'error' | 'info' | 'warning';
export type GlobalNotificationBorderTone = 'status' | 'neutral';

export interface GlobalNotificationPayload {
  type: GlobalNotificationType;
  message: string;
  title?: string;
  action?: GlobalNotificationAction;
  borderTone?: GlobalNotificationBorderTone;
  icon?: GlobalNotificationIconMode;
  progress?: GlobalNotificationProgressMode;
  /** Optional key to atomically replace any active notification sharing the same key. */
  replaceKey?: string;
}

export const showGlobalNotification = (
  type: GlobalNotificationType,
  message: unknown,
  title?: string,
  options?: {
    action?: GlobalNotificationAction;
    borderTone?: GlobalNotificationBorderTone;
    icon?: GlobalNotificationIconMode;
    progress?: GlobalNotificationProgressMode;
    replaceKey?: string;
  }
): void => {
  const normalized = normalizeNotificationMessage(message);

  try {
    window.dispatchEvent(new CustomEvent<GlobalNotificationPayload>('showGlobalNotification', {
      detail: {
        type,
        message: normalized,
        title,
        action: options?.action,
        borderTone: options?.borderTone,
        icon: options?.icon,
        progress: options?.progress,
        replaceKey: options?.replaceKey,
      },
    }));
  } catch {
    // Notification dispatch is best-effort; callers should not fail if the window event is unavailable.
  }
};

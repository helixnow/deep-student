import React, { useId, useLayoutEffect, useRef, useState, useCallback, type CSSProperties } from 'react';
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

export const UnifiedNotification: React.FC<NotificationProps> = (props) =>
  props.notification.visible ? <NotificationCard {...props} /> : null;

const NotificationCard: React.FC<NotificationProps> = ({ notification, onClose }) => {
  const { t } = useTranslation('common');
  const { action, message, title, type, count, updatedAt } = notification;
  const textLength = (message?.length ?? 0) + (title?.length ?? 0);
  const baseDuration = Math.min(6000 + textLength * 20, 15000);
  const passive = type === 'success' && !action && !notification.progress && !title;
  const duration = action ? Math.max(12000, baseDuration)
    : passive ? Math.min(3000 + textLength * 35, baseDuration) : baseDuration;
  const [isClosing, setIsClosing] = useState(false);
  const [isActionPending, setIsActionPending] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isTimerPaused, setIsTimerPaused] = useState(false);
  const [clipped, setClipped] = useState(false);
  const textRef = useRef<HTMLDivElement>(null);
  const textId = useId();
  const focusOriginRef = useRef<HTMLElement | null>(null);
  const touchingRef = useRef(false);
  const [copyState, setCopyState] = useState<'copied' | 'failed' | null>(null);
  const copyAttempt = useRef<symbol | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef(0);
  const remainingRef = useRef(duration);
  const isClosingRef = useRef(false);
  const pendingRef = useRef<{ refreshed: boolean } | null>(null);
  const hoverRef = useRef(false);
  const focusRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const expandRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collapseRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useLayoutEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  // The countdown and the exit transition never run together. Both belong to this delivery.
  const clear = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const pauseTimer = useCallback(() => {
    if (isClosingRef.current || timerRef.current === null) return;
    clear();
    setIsTimerPaused(true);
    remainingRef.current = Math.max(remainingRef.current - (Date.now() - startRef.current), 0);
  }, [clear]);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsClosing(true);
    clear();
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onCloseRef.current();
    } else {
      timerRef.current = setTimeout(() => onCloseRef.current(), 180);
    }
  }, [clear]);

  const maybeResume = useCallback(() => {
    if (isClosingRef.current || timerRef.current !== null) return;
    const paused = hoverRef.current || focusRef.current || touchingRef.current || !!pendingRef.current;
    setIsTimerPaused(paused);
    if (paused) return;
    startRef.current = Date.now();
    timerRef.current = setTimeout(handleClose, remainingRef.current);
  }, [handleClose]);

  useLayoutEffect(() => {
    setCopyState(null);
    return () => {
      copyAttempt.current = null;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, [title, message, type]);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isClosingRef.current) return;
    const attempt = Symbol();
    copyAttempt.current = attempt;
    const text = [title, message].filter(p => p?.trim()).join(': ');
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // The Clipboard API is unavailable on some WebViews and insecure origins.
    }
    if (copyAttempt.current !== attempt || isClosingRef.current) return;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    setCopyState(copied ? 'copied' : 'failed');
    copyTimerRef.current = setTimeout(() => setCopyState(null), 1500);
  };

  const handleActionClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!action || pendingRef.current || isClosingRef.current) return;
    const attempt = { refreshed: false };
    pendingRef.current = attempt;
    pauseTimer();

    let asyncAction = false;
    try {
      const result = action.onClick();
      if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
        asyncAction = true;
        if (pendingRef.current === attempt) setIsActionPending(true);
        await result;
      }
    } catch (error) {
      console.error(asyncAction
        ? '[UnifiedNotification] Async action handler failed:'
        : '[UnifiedNotification] Action handler threw:', error);
      if (pendingRef.current === attempt && !attempt.refreshed && !isClosingRef.current) {
        showGlobalNotification('error', t('vfsErrors.operationFailed'), action.label);
      }
    } finally {
      if (pendingRef.current === attempt) {
        pendingRef.current = null;
        setIsActionPending(false);
        if (attempt.refreshed) maybeResume();
        else handleClose();
      }
    }
  };

  useLayoutEffect(() => {
    setIsActionPending(false);
    return () => { pendingRef.current = null; };
  }, [action?.onClick]);

  useLayoutEffect(() => {
    // Identical failures may be emitted again by the retry itself, even within one millisecond.
    // Keep that same callback locked until it settles, then leave the new retry available.
    if (pendingRef.current) pendingRef.current.refreshed = true;
    setIsClosing(false);
    isClosingRef.current = false;
    remainingRef.current = duration;
    maybeResume();
    return clear;
  }, [count, updatedAt, type, title, message, action?.label, action?.onClick, duration, maybeResume, clear]);

  useLayoutEffect(() => () => {
    if (expandRef.current) clearTimeout(expandRef.current);
    if (collapseRef.current) clearTimeout(collapseRef.current);
  }, []);

  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    // A short mobile success remains tap-through. Clamped text needs a way to read and scroll it.
    const measure = () => {
      if (!isExpanded && !focusRef.current) setClipped(text.scrollHeight > text.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [message, title, isExpanded]);

  const handleMouseEnter = (e: React.MouseEvent) => {
    // Hybrid devices can synthesize mouseenter from a tap even when a mouse is attached.
    const nativeEvent = e.nativeEvent as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } };
    if (window.matchMedia?.('(hover: none)').matches || nativeEvent.sourceCapabilities?.firesTouchEvents) return;
    hoverRef.current = true;
    pauseTimer();
    if (collapseRef.current) { clearTimeout(collapseRef.current); collapseRef.current = null; }
  };

  // Keep the pressed button in place even when the press outlasts the hover delay.
  const scheduleExpansion = () => {
    if (!hoverRef.current || expandRef.current !== null) return;
    expandRef.current = setTimeout(() => {
      expandRef.current = null;
      setIsExpanded(true);
    }, 200);
  };

  const cancelExpansion = () => {
    if (expandRef.current !== null) clearTimeout(expandRef.current);
    expandRef.current = null;
  };

  const handleMouseLeave = () => {
    if (!hoverRef.current) return;
    hoverRef.current = false;
    maybeResume();
    cancelExpansion();
    collapseRef.current = setTimeout(() => setIsExpanded(false), 300);
  };

  const swipeRef = useRef<{ x: number; y: number; id: number } | null>(null);
  const handleTouchStart = (e: React.TouchEvent) => {
    touchingRef.current = true;
    pauseTimer();
    const touch = e.touches.length === 1 ? e.touches[0] : null;
    swipeRef.current = touch ? { x: touch.clientX, y: touch.clientY, id: touch.identifier } : null;
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = swipeRef.current;
    swipeRef.current = null;
    touchingRef.current = e.touches.length > 0;
    const touch = e.changedTouches[0];
    if (e.type === 'touchend' && start && touch && touch.identifier === start.id) {
      const dx = Math.abs(touch.clientX - start.x);
      const dy = Math.abs(touch.clientY - start.y);
      if (dx > 56 && dx > dy * 1.5) handleClose();
    }
    maybeResume();
  };

  const handleTapToggleExpand = (e: React.MouseEvent) => {
    if (!clipped || (e.target as HTMLElement).closest('button')) return;
    if (!window.matchMedia?.('(pointer: coarse)').matches && (e.nativeEvent as PointerEvent).pointerType !== 'touch') return;
    if (isExpanded) textRef.current?.blur();
    else textRef.current?.focus({ preventScroll: true });
    setIsExpanded(!isExpanded);
  };

  const dismiss = () => {
    handleClose();
    const origin = focusOriginRef.current;
    if (focusRef.current && origin?.isConnected && !origin.closest('[inert], [aria-hidden="true"]')) {
      origin.focus({ preventScroll: true });
    }
  };

  const isAssertive = notification.type === 'error' || notification.type === 'warning';
  const typeClass = {
    success: 'unified-notification-success',
    error: 'unified-notification-error',
    info: 'unified-notification-neutral',
    warning: 'unified-notification-warning',
  }[notification.type];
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
    '--notif-progress-duration': `${duration}ms`,
    '--notif-progress-play-state': isTimerPaused ? 'paused' : 'running',
  } as CSSProperties;

  return (
    <div
      className={`unified-notification ${typeClass} ${isClosing ? 'hide' : 'show'} ${isExpanded ? 'expanded' : ''}`}
      style={progressStyle}
      data-passive={(passive && !clipped) || undefined}
      onClick={handleTapToggleExpand}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }}
      onFocusCapture={(e) => {
        if (!focusRef.current) {
          focusOriginRef.current = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null;
        }
        focusRef.current = true;
        pauseTimer();
      }}
      onBlurCapture={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        focusRef.current = false;
        if (!hoverRef.current) setIsExpanded(false);
        maybeResume();
      }}
      role={isAssertive ? 'alert' : 'status'}
      aria-atomic="true"
    >
      <div className="unified-notification-content">
        <div
          className="unified-notification-body"
          onMouseEnter={scheduleExpansion}
          onMouseLeave={cancelExpansion}
        >
          {showIcon && (
            <span className={`unified-notification-icon unified-notification-icon-${type}`} aria-hidden="true">
              <Icon className="unified-notification-status-icon" weight="regular" />
            </span>
          )}
          <div
            ref={textRef}
            id={textId}
            tabIndex={clipped ? 0 : undefined}
            className={`unified-notification-text${isExpanded ? ' expanded' : ''}`}
          >
            {displayText}
          </div>
          {(count ?? 1) > 1 && (
            <span className="unified-notification-count" role="img" aria-label={t('notifications.repeated', { count })}>
              x{count}
            </span>
          )}
        </div>
        <div className="unified-notification-controls">
          {notification.action && (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={isActionPending || isClosing}
              aria-busy={isActionPending || undefined}
              aria-describedby={textId}
              className="unified-notification-action"
              onClick={handleActionClick}
            >
              {notification.action.label}
            </DsButton>
          )}
          {notification.type === 'error' && (
            <DsButton
              variant="ghost"
              size="icon"
              className="unified-notification-copy"
              aria-label={t('notifications.copy_error')}
              aria-describedby={textId}
              disabled={isClosing}
              onClick={handleCopy}
              type="button"
            >
              <IconSwap
                active={copyState === 'copied'}
                a={<Copy aria-hidden="true" className="unified-notification-copy-icon" weight="regular" />}
                b={<Check aria-hidden="true" className="unified-notification-copy-icon" weight="regular" />}
              />
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="icon"
            className="unified-notification-close"
            aria-label={t('close_notification')}
            disabled={isClosing}
            onClick={dismiss}
          >
            <X className="unified-notification-close-icon" weight="regular" aria-hidden="true" />
          </DsButton>
        </div>
        {copyState && (
          <span className={copyState === 'copied' ? 'sr-only' : 'unified-notification-copy-failed'}>
            {t(copyState === 'copied' ? 'copied' : 'copy_failed')}
          </span>
        )}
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

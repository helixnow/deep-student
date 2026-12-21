import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { CircleNotch, Microphone, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';

import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/lib/utils';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { formatShortcut } from '@/command-palette/registry/shortcutUtils';

import type { VoiceInputState } from './types';

const HOLD_THRESHOLD_MS = 200;

/** 触屏设备判定（能力，不是布局断点）：隐藏桌面热键提示 + 长按录音为主交互 */
function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

export interface VoiceInputControlProps {
  state: VoiceInputState;
  disabled?: boolean;
  onToggleRecording: () => void;
  onStartHoldRecording: () => void;
  onStopHoldRecording: () => void;
  onCancelRecording: () => void;
}

function formatElapsedMs(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function VoiceInputControl({
  state,
  disabled = false,
  onToggleRecording,
  onStartHoldRecording,
  onStopHoldRecording,
  onCancelRecording,
}: VoiceInputControlProps) {
  const { t } = useTranslation('chatV2');
  const finishPressRef = useRef<((cancel: boolean) => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const recordButtonRef = useRef<HTMLButtonElement>(null);

  const isRecording = state.phase === 'recording';
  const isTranscribing = state.phase === 'transcribing';
  const canCancel = isRecording || !!state.awaitingMicrophone || isTranscribing;
  const isDisabled = isTranscribing || (disabled && !canCancel);
  const hotkeyLabel = useMemo(() => formatShortcut(state.hotkey), [state.hotkey]);
  // P2-3: 触屏设备没有物理键盘，title 里不再拼桌面热键文案
  const coarsePointer = useMemo(() => isCoarsePointer(), []);
  const buttonLabel = t('inputBar.voiceInput.button');
  const tooltipLabel = state.awaitingMicrophone
    ? t('inputBar.voiceInput.awaitingMicrophone')
    : isTranscribing
    ? t('inputBar.voiceInput.transcribing')
    : isRecording
    ? t('inputBar.voiceInput.stop')
    : t('inputBar.voiceInput.start');
  const titleLabel = coarsePointer ? tooltipLabel : `${tooltipLabel} · ${hotkeyLabel}`;

  const handleCancel = useCallback(() => {
    if (finishPressRef.current) {
      finishPressRef.current(true);
    } else {
      onCancelRecording();
    }
  }, [onCancelRecording]);

  const handleEscapeKeyDown = useCallback((event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape' || (!canCancel && !finishPressRef.current)) return;
    event.preventDefault();
    event.stopPropagation();
    handleCancel();
  }, [canCancel, handleCancel]);

  useEventRegistry(
    [{ target: 'window', type: 'keydown', listener: handleEscapeKeyDown, options: true }],
    [handleEscapeKeyDown],
  );

  useEffect(() => () => finishPressRef.current?.(true), []);

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (isDisabled || event.button > 0 || event.isPrimary === false || finishPressRef.current) return;
    suppressNextClickRef.current = false;
    if (state.awaitingMicrophone) return;

    const { pointerId, currentTarget } = event;
    try {
      currentTarget.setPointerCapture?.(pointerId);
    } catch {
      // 部分 WebView 不支持捕获，仍由窗口接收同一指针的结束事件。
    }

    let held = false;
    const timer = window.setTimeout(() => {
      held = true;
      suppressNextClickRef.current = true;
      onStartHoldRecording();
    }, HOLD_THRESHOLD_MS);

    const finish = (cancel: boolean) => {
      finishPressRef.current = null;
      window.clearTimeout(timer);
      unregister();
      if (cancel) {
        suppressNextClickRef.current = true;
        if (held || isRecording) onCancelRecording();
      } else if (held) {
        onStopHoldRecording();
      }
    };
    const handleEnd = (e: Event) => {
      if ((e as PointerEvent).pointerId === pointerId) finish(e.type !== 'pointerup');
    };
    const unregister = registerEventEntries([
      { target: 'window', type: 'pointerup', listener: handleEnd, options: true },
      { target: 'window', type: 'pointercancel', listener: handleEnd, options: true },
      { target: currentTarget, type: 'lostpointercapture', listener: handleEnd },
      { target: 'window', type: 'blur', listener: () => finish(true) },
      { target: 'window', type: 'pagehide', listener: () => finish(true) },
      { target: 'document', type: 'visibilitychange', listener: () => {
        if (document.hidden) finish(true);
      } },
    ]);
    finishPressRef.current = finish;
  };

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 长按可能没有合成 click。下一次真实点击由 pointerdown 重置，键盘激活不受影响。
    if (suppressNextClickRef.current && event.detail !== 0) {
      suppressNextClickRef.current = false;
      return;
    }
    if (isDisabled) return;
    if (state.awaitingMicrophone) {
      onCancelRecording();
    } else {
      onToggleRecording();
    }
  };

  const recordButton = (
    <DsButton
      variant="ghost"
      size="icon"
      type="button"
      data-phase={state.phase}
      data-error={state.errorCode ?? undefined}
      aria-label={canCancel || isTranscribing ? `${buttonLabel} · ${tooltipLabel}` : buttonLabel}
      aria-busy={!!state.awaitingMicrophone || isTranscribing}
      aria-pressed={isRecording}
      title={titleLabel}
      ref={recordButtonRef}
      disabled={disabled && !canCancel}
      aria-disabled={isDisabled}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onTouchEnd={(event) => {
        // 长按后阻止浏览器按松手位置补发点击，避免误触相邻的发送按钮。
        if (suppressNextClickRef.current && event.cancelable) event.preventDefault();
      }}
      onContextMenu={(event) => {
        if (coarsePointer) event.preventDefault();
      }}
      className={cn(
        'native-touch-target touch-none select-none [-webkit-touch-callout:none] [&_*]:pointer-events-none flex-col !gap-0 rounded-full',
        // 长按期间保持按钮的落点。计时所需宽度在按下前就随界面字号预留。
        '[--m-press-scale:1] !h-8 !w-[38px] min-w-[calc(var(--font-size-xs)*3.4)] max-sm:!h-[44px] max-sm:!w-[44px]',
        '[@media(pointer:coarse)]:!min-w-[max(var(--touch-target-size),calc(var(--m-text-caption)*3.4))]',
        'max-lg:[&_svg]:!h-[14px] max-lg:[&_svg]:!w-[14px]',
        isRecording
          ? 'border-destructive/40 !bg-destructive/10 !text-destructive shadow-[0_0_0_3px_hsl(var(--destructive)/0.08)]'
          : 'text-[color:var(--button-utility-foreground)] hover:text-[color:var(--text-primary)]',
        'disabled:opacity-60'
      )}
    >
      {isTranscribing || state.awaitingMicrophone ? (
        <CircleNotch size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
      ) : (
        <Microphone
          size={14}
          aria-hidden="true"
          weight={isRecording ? 'fill' : 'regular'}
          className={isRecording ? 'hidden max-sm:block [@media(pointer:coarse)]:block' : undefined}
        />
      )}
      {isRecording && (
        <>
          <span className="text-xs font-medium tabular-nums leading-none [@media(pointer:coarse)]:text-caption">
            {formatElapsedMs(state.elapsedMs)}
          </span>
          {/* Keep the meter below the timer and inside the curved edge on compact controls. */}
          <span aria-hidden="true" className="mt-[2px] h-[2px] w-1/2 shrink-0 rounded-full bg-current/15">
            <span
              className="block h-full rounded-full bg-current transition-[width] duration-150 motion-reduce:transition-none"
              style={{ width: `${Math.max(20, Math.round(state.level * 100))}%` }}
            />
          </span>
        </>
      )}
    </DsButton>
  );

  const cancelLabel = isTranscribing
    ? t('common:actions.cancel', { defaultValue: '取消' })
    : t('inputBar.voiceInput.cancel', { defaultValue: '取消录音' });

  // 录音前后保留同一按钮节点和右侧锚点，避免捕获丢失或松手误触取消。
  return (
    <span data-gesture-ignore className="inline-flex shrink-0 items-center gap-[4px]">
      <span className="sr-only" role="status" aria-atomic="true">
        {canCancel ? tooltipLabel : ''}
      </span>
      {canCancel && (
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          data-testid="voice-input-cancel-btn"
          aria-label={cancelLabel}
          title={cancelLabel}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (event.currentTarget === document.activeElement) {
              recordButtonRef.current?.focus({ preventScroll: true });
            }
            handleCancel();
          }}
          className={cn(
            'native-touch-target h-8 rounded-full border px-2 text-xs font-medium max-sm:h-[44px] max-sm:w-[44px] max-sm:px-0',
            '[@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-w-[var(--touch-target-size)]',
            'border-[color:var(--button-plain-border)] bg-[var(--button-plain-bg)] text-muted-foreground hover:bg-[var(--button-plain-hover-bg)] hover:text-foreground',
          )}
        >
          <X size={14} aria-hidden="true" />
          <span className="max-sm:hidden">{t('common:actions.cancel', { defaultValue: '取消' })}</span>
        </DsButton>
      )}
      {recordButton}
    </span>
  );
}

export default VoiceInputControl;

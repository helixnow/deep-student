import type { TFunction } from 'i18next';
import type { PomodoroMode, PomodoroStatus } from '../types';

/** 计时面板、窗口标题和读屏使用同一种阶段描述，区分暂停的专注与休息。 */
export function formatPomodoroPhase(mode: PomodoroMode, status: PomodoroStatus, t: TFunction<any>): string {
  if (mode === 'idle') return t('pomodoro.modes.idle');
  if (mode === 'work') {
    return t(status === 'paused' ? 'pomodoro.modes.focusPaused' : 'pomodoro.modes.focusing');
  }
  const phase = t(mode === 'short_break' ? 'pomodoro.modes.shortBreak' : 'pomodoro.modes.longBreak');
  return status === 'paused' ? t('pomodoro.modes.breakPaused', { phase }) : phase;
}

/** 手动提前结束的预览仍保留实际专注时间，但不推进番茄计数和休息周期。 */
export const MIN_FOCUS_SECONDS_FOR_CREDIT = 60;

export interface FocusDurationParts {
  totalSeconds: number;
  minutes: number;
  remSeconds: number;
  roundedMinutes: number;
}

type FocusLocalePrefix = 'pomodoro.stats' | 'pomodoro.today';

/**
 * Derive deterministic minute & exact second components from a raw focus duration in seconds.
 */
export function getFocusDurationParts(seconds: number): FocusDurationParts {
  const totalSeconds = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  return {
    totalSeconds,
    minutes: Math.floor(totalSeconds / 60),
    remSeconds: totalSeconds % 60,
    roundedMinutes: Math.round(totalSeconds / 60),
  };
}

/**
 * Format focus duration concisely for UI badges while preserving sub-minute seconds accuracy.
 */
export function formatFocusDisplay(
  seconds: number,
  t: TFunction<any>,
  prefix: FocusLocalePrefix = 'pomodoro.stats',
): string {
  const { totalSeconds, roundedMinutes } = getFocusDurationParts(seconds);
  if (totalSeconds === 0) {
    return t(`${prefix}.minutes`, { value: 0 });
  }
  if (totalSeconds < 60) {
    return t(`${prefix}.seconds`, { value: totalSeconds, defaultValue: `${totalSeconds} 秒` });
  }
  if (roundedMinutes < 60) {
    return t(`${prefix}.minutes`, { value: roundedMinutes });
  }
  return t(`${prefix}.hours`, { value: (roundedMinutes / 60).toFixed(1) });
}

/**
 * Format exact minutes + seconds breakdown for hover tooltips so rounded labels remain verifiable.
 */
export function formatFocusTooltip(
  seconds: number,
  t: TFunction<any>,
  prefix: FocusLocalePrefix = 'pomodoro.stats',
): string {
  const { minutes, remSeconds } = getFocusDurationParts(seconds);
  if (minutes === 0) {
    return t(`${prefix}.exactSeconds`, {
      seconds: remSeconds,
      defaultValue: `累计专注 ${remSeconds} 秒`,
    });
  }
  return t(`${prefix}.exactMinutesSeconds`, {
    minutes,
    seconds: remSeconds,
    defaultValue: `累计专注 ${minutes} 分 ${remSeconds} 秒`,
  });
}

export function formatClock(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

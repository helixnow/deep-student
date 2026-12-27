import React, { useEffect, useCallback, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { Play, Pause, Square, X, Coffee, Brain, SpeakerHigh, SpeakerSlash, SkipForward, CheckCircle, Flame, LockSimple } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { isAndroidMobileShell } from '@/utils/platform';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { formatPomodoroPhase, MIN_FOCUS_SECONDS_FOR_CREDIT } from '../utils/focusDuration';
import { motionSafe } from '@/styles/motion-springs';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { usePomodoroStore } from '../stores/usePomodoroStore';
import { useLocalDateKey } from '../utils/localDate';
import { noiseEngine, NOISE_TYPES } from '../noiseEngine';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useFocusInterruption } from './useFocusInterruption';
import { RollingTime } from './RollingTime';

/**
 * 沉浸式专注模式 —— 全屏覆盖视图
 *
 * 设计理念：
 * - 背景随主题（语义 token），保持纯净无干扰专注画布
 * - 大号圆形进度 + 数字倒计时居中，进度环颜色随阶段语义色
 * - 进入/退出由父级 AnimatePresence 驱动（根节点 motion.dialog 淡入淡出，
 *   中央内容微缩放上浮入场）；prefers-reduced-motion 下全部退化
 * - 影院模式：鼠标静止 3s 后控制栏淡出，移动唤醒
 * - ESC / 右上角关闭回到正常界面；Space 暂停/恢复（严格模式专注中 no-op + shake）；不打开统计、不退出沉浸
 * - 完成一个番茄时的一次性全屏庆祝微动效
 * - 环境音状态收敛进 store（noiseEnabled / setNoiseEnabled），与面板共享
 */

// 局部动效 keyframes：只动 opacity / translate / scale，与 ui-motion 约定一致；
// reduced-motion 下全部退化（JS 侧同时用 useMediaQuery 二重保险）
const IMMERSIVE_MOTION_CSS = `
@keyframes pomodoro-kf-strict-shake {
  0%, 100% { translate: 0 0; }
  20% { translate: -5px 0; }
  40% { translate: 4px 0; }
  60% { translate: -3px 0; }
  80% { translate: 2px 0; }
}
@keyframes pomodoro-kf-celebrate-ring {
  from { opacity: 0.45; scale: 0.75; }
  to { opacity: 0; scale: 1.4; }
}
@keyframes pomodoro-kf-celebrate-pop {
  0% { opacity: 0; translate: 0 10px; }
  15% { opacity: 1; translate: 0 0; }
  82% { opacity: 1; translate: 0 0; }
  100% { opacity: 0; translate: 0 -4px; }
}
@keyframes pomodoro-kf-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes pomodoro-kf-center-enter {
  from { opacity: 0; translate: 0 12px; scale: 0.97; }
  to { opacity: 1; translate: 0 0; scale: 1; }
}
.pomodoro-center-enter { animation: pomodoro-kf-center-enter 450ms var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)) both; }
.pomodoro-strict-shake { animation: pomodoro-kf-strict-shake 400ms var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)) both; }
.pomodoro-celebrate-ring { animation: pomodoro-kf-celebrate-ring 1200ms var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)) both; }
.pomodoro-celebrate-pop { animation: pomodoro-kf-celebrate-pop 1600ms var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)) both; }
/* 顶部操作和底部提示独占空间，极矮窗口仅滚动中间内容。 */
.pomodoro-immersive {
  --focus-top: var(--mobile-safe-area-top, 0px);
  --focus-bottom: var(--mobile-safe-area-bottom, 0px);
  --focus-dial: min(280px, 70vw, 46dvh);
}
.pomodoro-immersive::backdrop { background: transparent; }
.pomodoro-focus-header { padding-top: calc(1rem + var(--focus-top)); }
.pomodoro-focus-hint { padding-bottom: calc(1.5rem + var(--focus-bottom)); }
.pomodoro-immersive [role=timer][data-slots="6"] { font-size: min(3.75rem, calc(var(--focus-dial) * .212)); position: relative; right: .25ch; }
.pomodoro-immersive [role=timer][data-slots="7"] { font-size: min(3.75rem, calc(var(--focus-dial) * .175)); position: relative; right: .5ch; }
.pomodoro-immersive [role=timer] { font-size: min(3.75rem, calc(var(--focus-dial) * .25)); }
@media (max-height: 520px) and (orientation: landscape) {
  .pomodoro-immersive {
    --focus-dial: min(250px, 37vw, max(110px, calc(100dvh - var(--focus-top) - var(--focus-bottom) - 100px)));
  }
  .pomodoro-immersive .pomodoro-focus-header {
    padding: calc(var(--focus-top) + 4px) 16px 4px;
  }
  .pomodoro-focus-header button, .pomodoro-focus-header input {
    min-height: 44px;
    height: 44px;
    padding-block: 0;
  }
  .pomodoro-focus-header button { min-width: 44px; padding-inline: 8px; }
  .pomodoro-focus-header input { width: min(20vw, 112px); }
  .pomodoro-immersive .pomodoro-center-enter {
    display: grid;
    grid-template-columns: var(--focus-dial) minmax(0, 1fr);
    grid-template-rows: auto auto;
    justify-items: center;
    gap: 8px;
    padding-inline: 16px;
  }
  .pomodoro-center-enter [role=progressbar] { grid-column: 1; grid-row: 1 / -1; }
  .pomodoro-center-enter .pomodoro-focus-task { align-self: end; }
  .pomodoro-focus-task + div { align-self: start; }
  .pomodoro-focus-actions { gap: 8px; margin-top: 0; }
  .pomodoro-focus-actions > button { min-width: 44px; height: 46px; max-width: 100%; }
  .pomodoro-focus-actions > button:not(.inline-flex) { width: 46px; }
  .pomodoro-focus-actions > button.inline-flex { padding-inline: 10px; }
  .pomodoro-focus-actions + [aria-live]:empty { display: none; }
  .pomodoro-focus-hint { padding-bottom: calc(4px + var(--focus-bottom)); }
}
@media (prefers-reduced-motion: reduce) {
  .pomodoro-center-enter, .pomodoro-strict-shake, .pomodoro-celebrate-ring { animation: none; }
  .pomodoro-celebrate-pop { animation: pomodoro-kf-fade-in 250ms var(--ease-standard, cubic-bezier(0.22, 1, 0.36, 1)) both; }
}
`;

// ============================================================================
// 圆形进度环组件（语义色随阶段，由父级 --focus-accent 注入）
// ============================================================================

const CircularProgress: React.FC<{
  progress: number; // 0–1
  size?: number;
  strokeWidth?: number;
  className?: string;
  /** 响应式渲染尺寸（CSS 长度，如 'min(280px, 70vw)'）；坐标系仍按 size 计算 */
  cssSize?: string;
}> = ({ progress, size = 280, strokeWidth = 4, className, cssSize }) => {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - Math.min(1, Math.max(0, progress)));

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      style={cssSize ? { width: cssSize, height: cssSize } : { width: size, height: size }}
      className={cn('transform -rotate-90', className)}
      aria-hidden="true"
    >
      {/* 背景圆 */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        className="text-border"
      />
      {/* 进度弧（阶段切换时描边色 500ms 平滑过渡） */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--focus-accent)"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        className="[transition:stroke-dashoffset_1000ms_linear,stroke_500ms_cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
      />
    </svg>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const ImmersiveFocusMode: React.FC<{
  onClose: () => void;
}> = ({ onClose }) => {
  const { t } = useTranslation('todo');
  const {
    mode,
    status,
    timeLeft,
    currentTaskTitle,
    settings,
    completedPomodorosToday,
    streakDays,
    sessionCountUp,
    sessionDuration,
    phaseExtraSeconds,
    noiseEnabled,
    setNoiseEnabled,
    pause,
    resume,
    start,
    skipBreak,
    extendPhase,
    completeCurrentSession,
    syncCalendarDay,
    updateSettings,
  } = usePomodoroStore();

  const todayKey = useLocalDateKey();
  useEffect(() => {
    syncCalendarDay();
  }, [todayKey, syncCalendarDay]);

  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const isTouchPrimary = coarsePointer || isAndroidMobileShell();
  const containerRef = useFocusTrap<HTMLDialogElement>(true, { initialFocus: false });

  // ⚠️ tick interval 由父组件 GlobalPomodoroWidget 统一驱动，此处不再重复注册

  // 会话锁定的计时模式优先；旧持久化会话无该字段时回退设置
  //（与 PomodoroPanel / PomodoroAppWindow 同口径，否则旧数据下
  //  正计时会话会被当成倒计时：进度环反向、误显 +5 加时按钮）
  const isCountUpWork = mode === 'work' && (sessionCountUp ?? settings.countUp);
  const countUpReadout = mode === 'idle' ? settings.countUp : isCountUpWork;
  const pauseLocked = settings.strictMode && mode === 'work' && status === 'running';

  const elapsedWorkSeconds =
    mode === 'work'
      ? isCountUpWork
        ? timeLeft
        : Math.max(
            0,
            (sessionDuration ?? settings.workDuration) + Math.max(0, phaseExtraSeconds) - timeLeft,
          )
      : 0;

  const isPreview = isCountUpWork && elapsedWorkSeconds < MIN_FOCUS_SECONDS_FOR_CREDIT;
  const { pending, finishGuard, begin, confirm, cancel } = useFocusInterruption(elapsedWorkSeconds, () => {
    showGlobalNotification('info', t('pomodoro.notifications.stopped', { defaultValue: '已停止当前番茄钟' }));
  });
  const confirmingStop = !!pending;
  const stopButton = useRef<HTMLButtonElement>(null);
  const wasConfirmingStop = useRef(false);
  React.useLayoutEffect(() => {
    // 确认区卸载后只补回丢失的焦点，不打断用户操作音量等常驻控件。
    if (wasConfirmingStop.current && !confirmingStop && mode === 'work' && document.activeElement === document.body) {
      stopButton.current?.focus({ preventScroll: true });
    }
    wasConfirmingStop.current = confirmingStop;
  }, [confirmingStop, mode]);

  // Android 系统返回键 = 退出沉浸模式（与 ESC 同语义；桌面端无 Android 桥接，零影响）
  const onCloseRef = useRef(onClose);
  onCloseRef.current = confirmingStop ? cancel : onClose;
  useEffect(() => {
    return registerBackHandler(() => {
      onCloseRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, []);

  // 严格模式下 Space no-op 的轻反馈：badge shake + 短暂提示文案
  const [strictNudge, setStrictNudge] = useState(0);
  const [strictHintVisible, setStrictHintVisible] = useState(false);
  const strictTimerRef = useRef<number | null>(null);
  const triggerStrictNudge = useCallback(() => {
    setStrictNudge((n) => n + 1);
    setStrictHintVisible(true);
    if (strictTimerRef.current) window.clearTimeout(strictTimerRef.current);
    strictTimerRef.current = window.setTimeout(() => setStrictHintVisible(false), 1800);
  }, []);
  useEffect(() => {
    return () => {
      if (strictTimerRef.current) window.clearTimeout(strictTimerRef.current);
    };
  }, []);

  // 原生模态层隔离工作台和快捷键。退出动画结束后再释出背景、还焦到入口。
  React.useLayoutEffect(() => {
    const dialog = containerRef.current;
    if (!dialog) return;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    dialog.focus({ preventScroll: true });
    return () => dialog.close?.();
  }, [containerRef]);

  // ESC 退出 / Space 暂停恢复（严格模式专注中 no-op + shake 反馈）
  // 保留层内按钮和滑杆的原生键盘操作，避免聚焦环境音时按空格误恢复计时。
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.repeat) return;
        if (isEditableTarget(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      const button = e.target instanceof Element ? e.target.closest('button') : null;
      if (button && containerRef.current?.contains(button)) {
        if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
        return;
      }
      if (e.key !== ' ' || e.repeat) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      // 背景快捷键由沉浸层消费，避免激活底层入口。
      e.preventDefault();
      e.stopPropagation();
      if (mode === 'idle') return;
      if (pauseLocked) {
        triggerStrictNudge();
        return;
      }
      if (status === 'running') {
        pause();
      } else {
        resume();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [containerRef, onClose, mode, status, pause, resume, pauseLocked, triggerStrictNudge]);

  // 影院模式：运行中鼠标静止 3s 后控制栏淡出，任何指针/按键活动唤醒
  // （触屏无 hover 语义，不自动隐藏）
  const [chromeVisible, setChromeVisible] = useState(true);
  const hideTimerRef = useRef<number | null>(null);
  const wakeChrome = useCallback(() => {
    setChromeVisible(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (!containerRef.current?.querySelector('button:focus-visible, input:focus-visible')) {
        setChromeVisible(false);
      }
    }, 3000);
  }, [containerRef]);
  useEffect(() => {
    if (isTouchPrimary || status !== 'running') {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      setChromeVisible(true);
      return;
    }
    wakeChrome();
    const onActivity = () => wakeChrome();
    window.addEventListener('pointermove', onActivity);
    window.addEventListener('pointerdown', onActivity);
    window.addEventListener('keydown', onActivity);
    return () => {
      window.removeEventListener('pointermove', onActivity);
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
  }, [isTouchPrimary, status, wakeChrome]);

  // 完成一个番茄时的一次性庆祝微动效（今日计数增长即触发；跨午夜重置不会误触发）
  const prevCompletedRef = useRef(completedPomodorosToday);
  const [celebrating, setCelebrating] = useState(false);
  useEffect(() => {
    const prev = prevCompletedRef.current;
    prevCompletedRef.current = completedPomodorosToday;
    if (completedPomodorosToday > prev) {
      setCelebrating(true);
      const id = window.setTimeout(() => setCelebrating(false), prefersReducedMotion ? 1200 : 1700);
      return () => window.clearTimeout(id);
    }
  }, [completedPomodorosToday, prefersReducedMotion]);

  // 退出沉浸模式不再强停环境音（面板与沉浸共享引擎，由用户显式控制）

  const toggleNoise = useCallback(() => {
    setNoiseEnabled(!noiseEnabled);
  }, [noiseEnabled, setNoiseEnabled]);

  const cycleNoiseType = useCallback(() => {
    const idx = NOISE_TYPES.indexOf(settings.noiseType);
    const next = NOISE_TYPES[(idx + 1) % NOISE_TYPES.length];
    updateSettings({ noiseType: next });
    noiseEngine.setType(next);
  }, [settings.noiseType, updateSettings]);

  const handleTogglePlay = useCallback(() => {
    if (mode === 'idle') {
      start();
    } else if (status === 'running') {
      pause();
    } else {
      resume();
    }
  }, [mode, status, start, pause, resume]);

  // 触屏：轻触屏幕空白处暂停/恢复（按钮/滑杆等交互元素除外；严格模式给 shake 反馈）
  const handleBackdropTap = useCallback(
    (e: React.MouseEvent) => {
      if (!isTouchPrimary || mode === 'idle') return;
      const target = e.target as Element | null;
      if (e.defaultPrevented || target?.closest(
        'button, input, a, [role="slider"], [role="progressbar"], .pomodoro-focus-header, .pomodoro-focus-task, .pomodoro-focus-controls',
      )) return;
      if (pauseLocked) {
        triggerStrictNudge();
        return;
      }
      if (status === 'running') {
        pause();
      } else {
        resume();
      }
    },
    [isTouchPrimary, mode, pauseLocked, status, pause, resume, triggerStrictNudge],
  );

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  // 计算进度（正计时：相对设定工作时长封顶；倒计时分母含 extendPhase 累计加时）
  const baseDuration = (() => {
    switch (mode) {
      case 'work': return sessionDuration ?? settings.workDuration;
      case 'short_break': return sessionDuration ?? settings.shortBreak;
      case 'long_break': return sessionDuration ?? settings.longBreak;
      default: return settings.workDuration;
    }
  })();
  const totalDuration = isCountUpWork ? baseDuration : baseDuration + Math.max(0, phaseExtraSeconds);
  const progress =
    mode === 'idle' || totalDuration <= 0
      ? 0
      : isCountUpWork
        ? Math.min(1, timeLeft / totalDuration)
        : 1 - timeLeft / totalDuration;

  // 阶段语义色：work = primary，short_break = success，long_break = info
  const focusAccent = (() => {
    switch (mode) {
      case 'work': return 'hsl(var(--primary))';
      case 'short_break': return 'hsl(var(--success))';
      case 'long_break': return 'hsl(var(--info))';
      default: return 'hsl(var(--muted-foreground))';
    }
  })();

  const modeInfo = {
    label: mode === 'idle' ? t('pomodoro.modes.ready') : formatPomodoroPhase(mode, status, t),
    icon: mode === 'short_break' || mode === 'long_break' ? <Coffee size={20} /> : <Brain size={20} />,
  };

  // 控制栏淡出（影院模式）：只动 opacity；淡出后禁止误点
  const chromeClass = cn(
    'transition-opacity duration-[400ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
    !chromeVisible && !confirmingStop && 'opacity-0 pointer-events-none'
  );

  // 统一控制按钮语言：次级 = 描边卡片圆钮，主级 = 语义实心圆钮（带按压阻尼反馈）
  const secondaryControlClass =
    'flex items-center justify-center w-12 h-12 rounded-full border border-border bg-card text-muted-foreground transition-[transform,background-color,border-color,color] duration-150 hover:text-foreground hover:bg-[var(--interactive-hover)] active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100';

  return (
    <motion.dialog
      ref={containerRef}
      aria-modal="true"
      aria-label={t('pomodoro.controls.immersive')}
      onCancel={(event) => {
        event.preventDefault();
        onCloseRef.current();
      }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={motionSafe({ type: 'tween', duration: 0.3, ease: [0.22, 1, 0.36, 1] })}
      className={cn(
        'pomodoro-immersive fixed inset-0 z-modal m-0 flex h-[100dvh] max-h-none w-full max-w-none flex-col items-center overflow-hidden border-0 bg-background p-0 text-foreground select-none outline-none',
        !chromeVisible && !confirmingStop && 'cursor-none'
      )}
      style={{ '--focus-accent': focusAccent } as React.CSSProperties}
      onClick={handleBackdropTap}
    >
      <style>{IMMERSIVE_MOTION_CSS}</style>

      {/* 一次性完成庆祝（reduced-motion 退化为纯淡入淡出徽章） */}
      {celebrating && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center pointer-events-none" aria-hidden="true">
          {!prefersReducedMotion && (
            <div
              className="pomodoro-celebrate-ring absolute w-[320px] h-[320px] rounded-full border-2"
              style={{ borderColor: 'hsl(var(--success))' }}
            />
          )}
          <div className="pomodoro-celebrate-pop flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 shadow-lg">
            <CheckCircle size={18} weight="fill" className="text-success" />
            <span className="text-sm font-medium text-foreground">
              {t('pomodoro.notifications.workCompleteTitle')}
            </span>
          </div>
        </div>
      )}

      {/* 顶部栏（预留移动端安全区，避免刘海/状态栏遮挡） */}
      <div
        className={cn('pomodoro-focus-header relative z-10 flex w-full shrink-0 items-center justify-between gap-2 px-3 pb-4 sm:px-6', chromeClass)}
      >
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <span
            className="flex min-w-0 items-center gap-2 text-sm font-medium"
            style={{ color: mode === 'idle' ? undefined : 'var(--focus-accent)' }}
          >
            {modeInfo.icon}
            <span className="truncate">{modeInfo.label}</span>
          </span>
          {completedPomodorosToday > 0 && (
            <span
              className={cn(
                'inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-xs tabular-nums transition-colors duration-200 motion-reduce:transition-none',
                settings.dailyGoal > 0 && completedPomodorosToday >= settings.dailyGoal
                  ? 'border-[color:hsl(var(--success))]/30 bg-[color:hsl(var(--success))]/10 text-[color:hsl(var(--success))]'
                  : 'border-border/60 bg-muted text-muted-foreground',
              )}
            >
              {settings.dailyGoal > 0
                ? t('pomodoro.stats.todayGoalBadge', {
                    done: completedPomodorosToday,
                    goal: settings.dailyGoal,
                  })
                : t('pomodoro.stats.todayCount', { value: completedPomodorosToday })}
            </span>
          )}
          {streakDays > 1 && (
            <span className="hidden items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground sm:flex">
              <Flame size={12} weight="fill" className="text-warning" />
              {t('pomodoro.stats.streakDays', { value: streakDays })}
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          {/* 噪音类型（开启时显示，点击循环切换音色） */}
          {noiseEnabled && (
            <button
              onClick={cycleNoiseType}
              // 触屏放大到 ≥44px 触控目标
              className="hidden rounded-lg bg-muted px-2 py-1 text-xs text-muted-foreground transition-colors duration-150 hover:bg-[var(--interactive-hover)] hover:text-foreground min-[400px]:block motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3"
              title={t('pomodoro.controls.noiseCycle')}
              aria-label={t('pomodoro.controls.noiseCycle')}
            >
              {t(`pomodoro.noise.${settings.noiseType}`)}
            </button>
          )}
          {/* 音量滑杆（开启时显示） */}
          {noiseEnabled && (
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(settings.noiseVolume * 100)}
              onChange={(e) => {
                const volume = Number(e.target.value) / 100;
                updateSettings({ noiseVolume: volume });
                noiseEngine.setVolume(volume);
              }}
              // 触屏加高命中区（视觉轨道由原生渲染居中，盒高不影响观感）并加宽便于精调
              className="hidden h-1 w-20 cursor-pointer accent-primary min-[480px]:block [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-28"
              aria-label={t('pomodoro.settings.noiseVolume')}
            />
          )}
          {/* 音量条在开关左侧展开，开关与退出按钮不随开关状态移位。 */}
          <DsButton
            variant="ghost"
            size="icon"
            onClick={toggleNoise}
            className={cn(
              'rounded-lg transition-colors duration-150 motion-reduce:transition-none',
              noiseEnabled
                ? 'bg-muted text-foreground hover:bg-[var(--interactive-hover)]'
                : 'text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]'
            )}
            title={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
            aria-label={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
            aria-pressed={noiseEnabled}
          >
            {noiseEnabled ? <SpeakerHigh size={16} /> : <SpeakerSlash size={16} />}
          </DsButton>
          {/* 关闭按钮（触屏放大到 44px 触控目标） */}
          <DsButton
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="rounded-lg text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)] transition-colors duration-150 motion-reduce:transition-none"
            title={t('pomodoro.controls.exitImmersive')}
            aria-label={t('pomodoro.controls.exitImmersive')}
          >
            <X size={20} />
          </DsButton>
        </div>
      </div>

      {/* 中央计时器区域（入场微缩放上浮） */}
      <div className="pomodoro-center-enter relative my-auto flex min-h-0 w-full flex-col items-center gap-4 overflow-y-auto overscroll-contain sm:gap-8">
        {/* 圆形进度 + 时间 */}
        <div
          className="relative shrink-0"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.min(1, Math.max(0, progress)) * 100)}
          aria-label={modeInfo.label}
        >
          <CircularProgress progress={progress} size={280} strokeWidth={4} cssSize="var(--focus-dial)" />
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            {/* 逐位滚动：与 PomodoroPanel 同款 RollingTime，秒位变化不再生硬跳变 */}
            <RollingTime
              text={formatTime(timeLeft)} plannedSeconds={totalDuration} countUp={countUpReadout}
              className={cn(
                'font-mono font-light tabular-nums tracking-tight transition-colors duration-500 motion-reduce:transition-none',
                mode === 'idle'
                  ? 'text-5xl text-muted-foreground'
                  : status === 'running'
                    ? 'text-6xl text-foreground'
                    : 'text-6xl text-foreground/60'
              )}
            />
          </div>
        </div>

        {/* 当前任务 */}
        {currentTaskTitle && (
          <div className="pomodoro-focus-task min-w-0 max-w-full shrink-0 px-4 text-center sm:max-w-md">
            <p className="text-muted-foreground/70 text-xs uppercase tracking-widest mb-1">{t('pomodoro.immersive.currentTask')}</p>
            <p className="min-w-0 max-w-full truncate sm:whitespace-normal sm:line-clamp-2 break-words text-lg font-medium text-foreground/90" title={currentTaskTitle}>
              {currentTaskTitle}
            </p>
          </div>
        )}

        {/* 控制按钮 */}
        <div className={cn('pomodoro-focus-controls flex min-w-0 max-w-full flex-col items-center px-3', chromeClass)}>
          <div className="pomodoro-focus-actions mt-4 flex min-w-0 max-w-full flex-wrap items-center justify-center gap-3 sm:gap-5">
            {confirmingStop ? (
              <div className="flex min-h-16 items-center justify-center gap-12">
                <DsButton type="button" variant="utility" autoFocus onClick={cancel}
                  className="h-11 rounded-full px-4 text-sm">
                  {t('common:actions.cancel')}
                </DsButton>
                <DsButton type="button" variant="danger" data-testid="immersive-pomodoro-stop-btn"
                  onClick={confirm} className="h-11 rounded-full px-4 text-sm">
                  {t('pomodoro.controls.abandon', '放弃')}
                </DsButton>
              </div>
            ) : (
              <>
                {mode !== 'idle' && (
                  <DsButton variant="ghost"
                    type="button"
                    ref={stopButton}
                    data-testid="immersive-pomodoro-stop-btn"
                    onClick={() => begin()}
                    className="inline-flex h-11 lg:h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-4 text-xs font-medium text-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                    title={t('pomodoro.controls.stop')}
                    aria-label={t('pomodoro.controls.stop')}
                  >
                    <Square size={15} weight="fill" aria-hidden="true" className="shrink-0" />
                    <span>{t('pomodoro.controls.stop')}</span>
                  </DsButton>
                )}

                {/* 正计时专注中：完成按钮 */}
                {isCountUpWork && status === 'running' && (
                  <DsButton variant="ghost" iconOnly
                    {...finishGuard}
                    onClick={() => isPreview ? begin() : completeCurrentSession()}
                    className="flex items-center justify-center w-16 h-16 lg:w-16 lg:h-16 rounded-full bg-success text-success-foreground shadow-lg hover:bg-success/90 transition-[transform,background-color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100 disabled:opacity-50"
                    title={isPreview ? t('pomodoro.controls.finishEarlyShortHint') : t('pomodoro.controls.finish')}
                    aria-label={isPreview ? t('pomodoro.controls.finishEarlyShort') : t('pomodoro.controls.finish')}
                  >
                    <CheckCircle size={26} />
                  </DsButton>
                )}

                {/* 播放/暂停（严格模式专注中隐藏暂停） */}
                {!pauseLocked && (
                  <DsButton variant="ghost" iconOnly
                    onClick={handleTogglePlay}
                    className={cn(
                      'flex items-center justify-center w-16 h-16 lg:w-16 lg:h-16 rounded-full transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100',
                      status === 'running'
                        ? 'border border-border bg-card text-foreground hover:bg-[var(--interactive-hover)]'
                        : 'bg-primary text-primary-foreground shadow-lg hover:bg-primary/90'
                    )}
                    title={status === 'running' ? t('pomodoro.controls.pauseSpace') : t('pomodoro.controls.startSpace')}
                    aria-label={mode === 'idle' ? t('pomodoro.controls.startFocus') : status === 'running' ? t('pomodoro.controls.pause') : t('pomodoro.controls.resume')}
                  >
                    {status === 'running' ? (
                      <Pause size={24} />
                    ) : (
                      <Play size={24} className="ml-1" />
                    )}
                  </DsButton>
                )}
                {pauseLocked && !isCountUpWork && (
                  <span
                    key={strictNudge}
                    className={cn(
                      'flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-border bg-muted text-muted-foreground text-xs',
                      strictNudge > 0 && !prefersReducedMotion && 'pomodoro-strict-shake'
                    )}
                    title={t('pomodoro.strictHint')}
                  >
                    <LockSimple size={12} />
                    {t('pomodoro.strictBadge')}
                  </span>
                )}

                {/* 加时 +5 分钟（倒计时阶段可用；正计时无目标时长，不显示） */}
                {mode !== 'idle' && !isCountUpWork && (
                  <DsButton variant="ghost"
                    onClick={() => extendPhase(5 * 60)}
                    className={cn(secondaryControlClass, 'font-mono text-sm font-medium tabular-nums')}
                    title={t('pomodoro.controls.extendTitle', { count: 5 })}
                    aria-label={t('pomodoro.controls.extendTitle', { count: 5 })}
                  >
                    +5
                  </DsButton>
                )}

                {/* 跳过（休息阶段可用） */}
                {(mode === 'short_break' || mode === 'long_break') && (
                  <DsButton variant="ghost"
                    type="button"
                    data-testid="immersive-pomodoro-skip-break-btn"
                    onClick={() => skipBreak()}
                    className="inline-flex h-11 lg:h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-card px-4 text-xs font-medium text-foreground transition-[transform,background-color,border-color,color] duration-150 hover:bg-[var(--interactive-hover)] active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                    title={t('pomodoro.controls.skipBreak')}
                    aria-label={t('pomodoro.controls.skipBreak')}
                  >
                    <SkipForward size={16} weight="fill" aria-hidden="true" className="shrink-0" />
                    <span>{t('pomodoro.controls.skipBreak')}</span>
                  </DsButton>
                )}
              </>
            )}
          </div>

          {/* 严格模式 Space no-op 提示（固定高度避免布局跳动） */}
          <div className="mt-3 min-h-5 px-4 text-center" aria-live="polite">
            {confirmingStop ? (
              <p className="ui-rise-in text-xs text-foreground">
                {t('pomodoro.controls.stopProgress', { time: formatTime(elapsedWorkSeconds) })}
              </p>
            ) : strictHintVisible && (
              <p className="text-xs text-muted-foreground ui-rise-in">{t('pomodoro.strictHint')}</p>
            )}
          </div>
        </div>
      </div>

      {/* 底部提示（预留手势条安全区）：
          触屏无键盘，换成「轻触屏幕暂停」；桌面保留 ESC/Space 快捷键提示 */}
      <div
        className={cn('pomodoro-focus-hint w-full shrink-0 px-3 text-center', chromeClass)}
      >
        {isTouchPrimary ? (
          mode !== 'idle' && !pauseLocked && (
            <p className="text-muted-foreground/60 text-xs">
              {t('pomodoro.immersive.tapToPause', '轻触屏幕暂停 / 恢复')}
            </p>
          )
        ) : (
          <p className="text-muted-foreground/60 text-xs">
            {t('pomodoro.immersive.hintEscPrefix')}
            <kbd className="px-1.5 py-0.5 bg-muted rounded text-muted-foreground text-2xs font-mono">ESC</kbd>
            {t('pomodoro.immersive.hintEscSuffix')}
            {!pauseLocked && (
              <>
                {' '}·{' '}
                {t('pomodoro.immersive.hintSpacePrefix')}
                <kbd className="px-1.5 py-0.5 bg-muted rounded text-muted-foreground text-2xs font-mono">Space</kbd>
                {t('pomodoro.immersive.hintSpaceSuffix')}
              </>
            )}
          </p>
        )}
      </div>
    </motion.dialog>
  );
};

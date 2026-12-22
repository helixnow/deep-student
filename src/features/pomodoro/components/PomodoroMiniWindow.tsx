/**
 * ★ 3.2 番茄钟置顶小窗（独立 webview 渲染入口）
 *
 * 由 main.tsx 在 ?window=pomodoro-mini 时挂载。
 * 不运行计时逻辑——状态完全来自主窗口广播（pomodoro-mini:state），
 * 操作通过 pomodoro-mini:command 事件回传主窗口执行。
 *
 * 交互（对标系统级悬浮计时器）：
 * - 主操作位固定。更多与中断确认复用窗口内部空间，不把浮层放到屏幕外
 * - 置顶开关：临时取消 always-on-top（如需要被其他窗口盖住时）
 * - 暂停态：倒计时数字降低透明度 + 进度条转中性色
 * - 挂载后若迟迟收不到状态广播，每 1.5s 重发 ready 请求（覆盖主窗口
 *   刚重载 / 事件竞态导致的首帧丢失）
 *
 * 协议兼容：progress / countUp 为可选扩展字段，旧版主窗口不发送时
 * 进度条隐藏、完成按钮不显示，其余功能不受影响。
 */
import '@/styles/tailwind.css';
import '@/styles/shadcn-variables.css';
import '../styles/mini-window.css';
import { clockLayout } from '../utils/clockLayout';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pause, Play, Square, Coffee, Brain, X, CheckCircle, PushPin, PushPinSlash, DotsThree, CaretLeft, LockSimple } from '@phosphor-icons/react';
import { listen, emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { formatClock, formatPomodoroPhase, MIN_FOCUS_SECONDS_FOR_CREDIT } from '../utils/focusDuration';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/lib/utils';
import useTheme from '@/hooks/useTheme';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import {
  EVT_MINI_STATE,
  EVT_MINI_COMMAND,
  EVT_MINI_READY,
  type PomodoroMiniState,
  type PomodoroMiniCommand,
} from '../miniWindow';

export const PomodoroMiniWindow: React.FC = () => {
  const { t } = useTranslation('todo');
  useTheme(); // 应用主题 class / 变量（与主窗口共享 localStorage）
  const [state, setState] = useState<PomodoroMiniState | null>(null);
  // 置顶开关（窗口创建即 always-on-top，故初值 true）
  const [pinned, setPinned] = useState(true);
  const [sheet, setSheet] = useState<'main' | 'more' | 'confirm'>('main');
  const panel = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const switchSheet = useCallback((next: typeof sheet) => {
    restoreFocus.current = true;
    setSheet(next);
  }, []);
  // Confirmation belongs to this task and phase only. Even an old main window can change task.
  useEffect(() => {
    setSheet('main');
  }, [state?.phaseKey, state?.mode, state?.taskTitle, state?.status]);

  useEffect(() => {
    if (restoreFocus.current) {
      restoreFocus.current = false;
      panel.current?.querySelector<HTMLButtonElement>('[data-mini-focus]')?.focus({ preventScroll: true });
    }
    if (sheet === 'main') return;
    const timer = sheet === 'confirm' ? window.setTimeout(() => switchSheet('main'), 15000) : undefined;
    return () => window.clearTimeout(timer);
  }, [sheet, switchSheet]);

  useEventRegistry(sheet === 'main' ? [] : [
    { target: 'window', type: 'blur', listener: () => setSheet('main') },
  ], [sheet]);

  // 透明窗口：根元素背景透明，让圆角药丸外露
  useEffect(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
  }, []);

  useEffect(() => {
    let unlistenState: (() => void) | null = null;
    let disposed = false;

    listen<PomodoroMiniState>(EVT_MINI_STATE, (event) => {
      const next = event.payload;
      setState(next);
      // 主窗口已停止番茄 → 小窗自我关闭
      if (next.mode === 'idle') {
        void getCurrentWindow().close();
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlistenState = fn;
    });

    // 请求主窗口立即广播一次状态
    void emit(EVT_MINI_READY, {});

    return () => {
      disposed = true;
      unlistenState?.();
    };
  }, []);

  // 首帧兜底：未收到状态前每 1.5s 重发 ready（主窗口重载/事件竞态时自动恢复）
  useEffect(() => {
    if (state) return;
    const id = window.setInterval(() => {
      void emit(EVT_MINI_READY, {});
    }, 1500);
    return () => window.clearInterval(id);
  }, [state]);

  const sendCommand = (action: PomodoroMiniCommand['action']) => {
    void emit(EVT_MINI_COMMAND, { action, phaseKey: state?.phaseKey });
  };

  const handleClose = () => {
    void getCurrentWindow().close();
  };

  const handleTogglePin = () => {
    const next = !pinned;
    setPinned(next);
    getCurrentWindow()
      .setAlwaysOnTop(next)
      .catch(() => setPinned(!next));
  };

  const isPaused = state?.status === 'paused';

  // 阶段语义色（与主窗口一致：work = primary，short_break = success，long_break = info）
  const modeColorClass =
    state?.mode === 'work' ? 'text-primary'
      : state?.mode === 'long_break' ? 'text-info'
        : 'text-success';
  const modeBarClass =
    state?.mode === 'work' ? 'bg-primary'
      : state?.mode === 'long_break' ? 'bg-info'
        : 'bg-success';

  const modeIcon = state?.mode === 'work'
    ? <Brain size={15} className={modeColorClass} weight="fill" />
    : <Coffee size={15} className={modeColorClass} weight="fill" />;

  const modeLabel = state ? formatPomodoroPhase(state.mode, state.status, t) : '';

  const hidePause = Boolean(state?.strictMode && state.mode === 'work' && state.status === 'running');
  // 小窗已有停止键。未满一分钟的正计时只保留停止，避免误计完整番茄。
  const stopwatch = !!state?.countUp && state.mode === 'work';
  const showFinish = stopwatch && !isPaused && state.timeLeft >= MIN_FOCUS_SECONDS_FOR_CREDIT;
  const pauseLabel = hidePause ? t('pomodoro.strictHint') : isPaused ? t('pomodoro.controls.resume') : t('pomodoro.controls.pause');
  const pinLabel = pinned ? t('pomodoro.miniWindow.unpin') : t('pomodoro.miniWindow.pin');
  const cancel = t('common:actions.cancel');
  const elapsed = state ? (stopwatch ? state.timeLeft : Math.max(0, (state.plannedSeconds ?? state.timeLeft) - state.timeLeft)) : 0;
  const progress = state?.progress != null ? Math.min(1, Math.max(0, state.progress)) : null;

  return (
    <div
      data-tauri-drag-region
      ref={panel}
      data-sheet={sheet}
      onClickCapture={(event) => {
        // 同一连击不能在换页后再执行一次新位置下的命令，键盘点击的 detail 为 0。
        if (event.detail > 1) event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && sheet !== 'main') switchSheet('main');
        if (event.repeat && (event.key === ' ' || event.key === 'Enter')) event.preventDefault();
      }}
      className="pomodoro-mini relative flex h-screen w-screen select-none items-center overflow-hidden rounded-full border border-border/60 bg-background shadow-md"
    >
      {state ? (
        <>
          {sheet === 'confirm' ? (
            <>
              <span className="mini-message min-w-0 flex-1 text-center font-medium tabular-nums" data-tauri-drag-region>
                {state.plannedSeconds != null || stopwatch
                  ? t('pomodoro.miniWindow.stopProgress', { time: formatClock(elapsed) })
                  : t('pomodoro.controls.abandonConfirm')}
              </span>
              <DsButton type="button" variant="danger" className="mini-confirm"
                onClick={() => { sendCommand('stop'); switchSheet('main'); }}>
                {t('pomodoro.controls.abandon')}
              </DsButton>
              <DsButton type="button" variant="ghost" data-mini-focus="" className="mini-confirm"
                onClick={() => switchSheet('main')}>{cancel}</DsButton>
            </>
          ) : (
            <>
              {sheet === 'main' && <span data-tauri-drag-region className="shrink-0">{modeIcon}</span>}
              <span data-tauri-drag-region role="timer" aria-label={modeLabel + ' ' + formatClock(state.timeLeft)}
                className={cn('mini-time shrink-0 font-mono font-semibold transition-colors motion-reduce:transition-none',
                  isPaused ? 'text-muted-foreground' : 'text-foreground')}
                style={clockLayout(state.plannedSeconds ?? 6000, stopwatch)} title={modeLabel}>
                {formatClock(state.timeLeft)}
              </span>
              <span data-tauri-drag-region className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                title={state.taskTitle ?? undefined}>{sheet === 'main' && state.taskTitle}</span>
              {sheet === 'main' ? (
                <>
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool mini-main"
                    onClick={() => sendCommand(isPaused ? 'resume' : 'pause')} title={pauseLabel}
                    aria-label={pauseLabel} disabled={hidePause}>
                    {hidePause ? <LockSimple /> : isPaused ? <Play weight="fill" /> : <Pause weight="fill" />}
                  </DsButton>
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool" data-mini-focus=""
                    title={t('pomodoro.controls.more')} aria-label={t('pomodoro.controls.more')}
                    onClick={() => switchSheet('more')}><DotsThree weight="bold" /></DsButton>
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool"
                    onClick={handleClose} title={t('pomodoro.miniWindow.close')} aria-label={t('pomodoro.miniWindow.close')}>
                    <X />
                  </DsButton>
                </>
              ) : (
                <>
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool"
                    onClick={handleTogglePin} aria-pressed={pinned} title={pinLabel} aria-label={pinLabel}>
                    {pinned ? <PushPin weight="fill" /> : <PushPinSlash />}
                  </DsButton>
                  {stopwatch && <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool text-success"
                    disabled={!showFinish} title={t('pomodoro.controls.finish')} aria-label={t('pomodoro.controls.finish')}
                    onClick={() => sendCommand('finish')}><CheckCircle weight="fill" /></DsButton>}
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool" data-mini-focus=""
                    title={t('common:back')} aria-label={t('common:back')} onClick={() => switchSheet('main')}>
                    <CaretLeft />
                  </DsButton>
                  <DsButton type="button" variant="ghost" size="icon" iconOnly className="mini-tool text-destructive"
                    onClick={() => state.mode === 'work' ? switchSheet('confirm') : sendCommand('stop')}
                    title={t('pomodoro.controls.stop')} aria-label={t('pomodoro.controls.stop')}>
                    <Square weight="fill" />
                  </DsButton>
                </>
              )}
            </>
          )}

          {/* 细进度条（旧版主窗口不发送 progress 时隐藏）；暂停态转中性色 */}
          {progress != null && (
            <div
              className="pointer-events-none absolute inset-x-4 bottom-[3px] h-[2px] overflow-hidden rounded-full bg-border/60"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress * 100)}
              aria-label={modeLabel}
            >
              <div
                className={cn(
                  'h-full rounded-full transition-[width,background-color] duration-1000 ease-linear motion-reduce:transition-none',
                  isPaused ? 'bg-muted-foreground/50' : modeBarClass,
                )}
                style={{ width: `${progress * 100}%` }}
              />
            </div>
          )}
        </>
      ) : (
        <span data-tauri-drag-region className="flex-1 text-center text-sm text-muted-foreground">
          …
        </span>
      )}
    </div>
  );
};

export default PomodoroMiniWindow;

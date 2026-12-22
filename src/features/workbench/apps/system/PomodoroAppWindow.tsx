/**
 * 番茄钟应用窗口（P9 薄包装 → O18 投射窗打磨 → 控制坞自绘改版 → 视图内联化）
 *
 * 投射目标：专注开始 → 投射源自动开窗，结束 → 关闭；也可从 Dock 手动打开。
 *
 * 布局（自上而下）：
 * - Hero 计时盘：SVG 进度环（模式语义色：专注=primary、短休=success、
 *   长休=info，与沉浸模式/全局药丸同映射）+ 大字等宽计时 + 模式/暂停/严格徽章 +
 *   任务徽章 + 长休息周期圆点 + 运行呼吸光晕（opacity/transform，
 *   reduced-motion / minimal 档静态化，isVisible=false 或拖窗降频时挂起动画）+
 *   完成瞬间的一次性环闪光；
 * - 今日条：数字展示区（不可点）+ 独立「统计」按钮 → 统计视图；含 streak 展示；
 * - 控制坞：自绘传输控制（开始/暂停/继续/停止/完成/跳过休息）+
 *   环境音/沉浸模式/设置入口，环境音与跳过休息全部收敛到 store action；
 * - 设置/统计：窗内同层视图切换（非模态——主视图与子视图同为窗体子层，
 *   transform/opacity 过渡，Esc/返回键退回主视图，焦点进出管理保留）。
 *
 * 计时数据全部来自 usePomodoroStore（tick 由全局 GlobalPomodoroWidget 驱动）；
 * 进度环的 stroke-dashoffset 以 1s linear 过渡衔接秒级更新（与 legacy
 * 进度条 width 过渡同策略，属状态过渡而非装饰动画——报 O20 备案）。
 *
 * 窗口标题带模式语义（「专注中 · 写论文」），Dock 弹层/切换器一眼可读；
 * 仅在模式/任务变化时更新，不做每秒标题刷新（避免 store 高频写）。
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowsOut,
  Brain,
  Cards,
  CaretDown,
  CaretLeft,
  ChartLineUp,
  CheckCircle,
  Coffee,
  Flame,
  GearSix,
  Pause,
  Play,
  ShieldCheck,
  SkipForward,
  SpeakerHigh,
  SpeakerSlash,
  Square,
  Timer,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  clockLayout,
  clockSlots,
  formatClock,
  formatFocusDisplay,
  formatFocusTooltip,
  formatPomodoroPhase,
  useFocusInterruption,
  usePomodoroTodayStats,
  MIN_FOCUS_SECONDS_FOR_CREDIT,
  PomodoroStatsContent,
  usePomodoroStore,
  usePomodoroTaskSwitch,
} from '@/features/pomodoro';
import { listAllPendingItems } from '@/features/todo/api';
import type { TodoItem } from '@/features/todo/types';
import type { AppWindowProps } from '../../core/types';
import { workbenchBus } from '../../core/workbenchBus';
import {
  getFlashcardsDueCount,
  subscribeFlashcardsDueCount,
} from './flashcardsDueSource';
import { useWbSysSize } from './useWbSysSize';
import { PomodoroWindowSettings } from './PomodoroWindowSettings';
import './PomodoroAppWindow.css';

/** 进度环几何（viewBox 220 固定，显示尺寸由 CSS 缩放） */
const DIAL_SIZE = 220;
const DIAL_RADIUS = 100;
const DIAL_CIRCUMFERENCE = 2 * Math.PI * DIAL_RADIUS;

/** 子视图退场过渡时长（与 CSS 的 320ms 过渡对齐，留 40ms 余量再卸载） */
const VIEW_EXIT_MS = 360;

/** 完成闪光动画时长（与 CSS keyframes 对齐） */
const FLASH_MS = 720;

/** 休息期跳转闪卡复习（与菜单栏 StatusBarItems 的到期入口同一 activate 契约） */
const FLASHCARDS_DUE_PAYLOAD = { screen: 'session', mode: 'due' } as const;

function launchFlashcardsDueReview(): void {
  void workbenchBus.activate({
    typeId: 'flashcards',
    instanceKey: '',
    action: 'startReview',
    payload: FLASHCARDS_DUE_PAYLOAD,
    fallbackLaunch: {
      typeId: 'flashcards',
      reason: 'api',
      payload: FLASHCARDS_DUE_PAYLOAD,
    },
  });
}

// ============================================================================
// 窗内子视图（设置 / 统计共用壳）——同层视图切换，非模态
// ============================================================================

const PomoSubView: React.FC<{
  title: string;
  /** 是否处于前台；false 时保持挂载走退场过渡，由父级延迟卸载 */
  active: boolean;
  focused: boolean;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, active, focused, onClose, children }) => {
  const { t } = useTranslation('common');
  const panelRef = useRef<HTMLDivElement>(null);

  // 切入即聚焦面板；退回主视图时焦点由父级还给触发钮
  useEffect(() => {
    const panel = panelRef.current;
    if (active && focused && panel && !panel.contains(document.activeElement)) panel.focus();
  }, [active, focused]);

  // Esc 退回主视图（capture：先于 workbench 全局快捷键消费）
  useEventRegistry(
    active && focused
      ? [
          {
            target: 'document',
            type: 'keydown',
            options: { capture: true },
            listener: (event: Event) => {
              const e = event as KeyboardEvent;
              if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
              const target = e.target instanceof Element ? e.target : null;
              if (target && target !== document.body && !panelRef.current?.contains(target)) return;
              if (target?.closest('dialog, [role="menu"], [role="listbox"], [role="alertdialog"], [role="dialog"]:not([data-wb-window])')) return;
              e.preventDefault();
              e.stopPropagation();
              onClose();
            },
          },
        ]
      : [],
    [active, focused, onClose],
  );

  return (
    <div
      ref={panelRef}
      className="wb-sys-pomo-view-sub"
      role="region"
      aria-label={title}
      {...(!active ? { inert: '' } : {})}
      aria-hidden={active ? undefined : true}
      tabIndex={-1}
      data-active={active ? 'true' : 'false'}
    >
      <div className="wb-sys-pomo-view-head">
        <DsButton
          type="button"
          variant="ghost"
          size="icon"
          iconOnly
          className="wb-sys-pomo-view-back lg:h-6 lg:w-6"
          onClick={onClose}
          aria-label={t('back')}
          title={t('back')}
        >
          <CaretLeft size={14} weight="bold" aria-hidden />
        </DsButton>
        <span className="wb-sys-pomo-view-title">{title}</span>
      </div>
      <div className="wb-sys-pomo-view-body overflow-y-auto overscroll-contain">
        <div className="wb-sys-pomo-view-body-content">{children}</div>
      </div>
    </div>
  );
};

type SubViewKind = 'settings' | 'stats';
type PomoView = 'main' | SubViewKind;

// ============================================================================
// 窗口主体
// ============================================================================

const PomodoroAppWindow: React.FC<AppWindowProps> = ({
  onTitleChange,
  isActive,
  isVisible,
  renderThrottleMs = 0,
}) => {
  // 窗口 chrome 文案全部走 workbench 命名空间（与 todo ns 的对应键保持镜像），
  // 避免窗口层依赖 legacy Todo 页的翻译资源
  const { t } = useTranslation('workbench');
  const { ref } = useWbSysSize();

  const mode = usePomodoroStore((s) => s.mode);
  const status = usePomodoroStore((s) => s.status);
  const timeLeft = usePomodoroStore((s) => s.timeLeft);
  const sessionCountUp = usePomodoroStore((s) => s.sessionCountUp);
  const sessionDuration = usePomodoroStore((s) => s.sessionDuration);
  const phaseExtraSeconds = usePomodoroStore((s) => s.phaseExtraSeconds);
  const settings = usePomodoroStore((s) => s.settings);
  const currentTaskId = usePomodoroStore((s) => s.currentTaskId);
  const currentTaskTitle = usePomodoroStore((s) => s.currentTaskTitle);
  const completedPomodorosToday = usePomodoroStore((s) => s.completedPomodorosToday);
  const streakDays = usePomodoroStore((s) => s.streakDays);
  const noiseEnabled = usePomodoroStore((s) => s.noiseEnabled);
  const setNoiseEnabled = usePomodoroStore((s) => s.setNoiseEnabled);
  const start = usePomodoroStore((s) => s.start);
  const { chooseTask, taskDialog } = usePomodoroTaskSwitch();
  const pause = usePomodoroStore((s) => s.pause);
  const resume = usePomodoroStore((s) => s.resume);
  const skipBreak = usePomodoroStore((s) => s.skipBreak);
  const extendPhase = usePomodoroStore((s) => s.extendPhase);
  const completeCurrentSession = usePomodoroStore((s) => s.completeCurrentSession);
  const finishWorkEarly = usePomodoroStore((s) => s.finishWorkEarly);
  const setImmersive = usePomodoroStore((s) => s.setImmersive);
  const [pendingTodos, setPendingTodos] = useState<TodoItem[]>([]);

  // 视图切换：view 为目标视图；renderedSub 让子视图在退场过渡期间保持挂载
  const [view, setView] = useState<PomoView>('main');
  const [renderedSub, setRenderedSub] = useState<SubViewKind | null>(null);
  const todayStats = usePomodoroTodayStats(isVisible);
  // 休息期联动：有到期闪卡时给「去复习 N 张」入口（与菜单栏共用同一 watcher）
  const dueCount = useSyncExternalStore(
    subscribeFlashcardsDueCount,
    getFlashcardsDueCount,
    () => 0,
  );
  const [flash, setFlash] = useState(false);
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  const statsBtnRef = useRef<HTMLButtonElement>(null);
  const lastViewRef = useRef<PomoView>('main');
  const prevCompletedRef = useRef(completedPomodorosToday);

  const openSubView = useCallback((kind: SubViewKind) => {
    setRenderedSub(kind);
    setView(kind);
  }, []);

  const closeSubView = useCallback(() => {
    setView('main');
  }, []);

  // 子视图退场过渡结束后卸载（reduced-motion 下过渡为 0ms，延迟卸载无副作用）
  useEffect(() => {
    if (view !== 'main' || !renderedSub) return;
    const timer = setTimeout(() => setRenderedSub(null), VIEW_EXIT_MS);
    return () => clearTimeout(timer);
  }, [view, renderedSub]);

  // 退回主视图后把焦点还给触发入口
  useEffect(() => {
    const last = lastViewRef.current;
    lastViewRef.current = view;
    if (view !== 'main' || !isActive || !isVisible) return;
    if (last === 'main') return;
    // 等主视图重新可见后再归还焦点，切回时不抢走用户已移到别处的焦点。
    const trigger = last === 'settings' ? settingsBtnRef.current : statsBtnRef.current;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === document.body || active?.closest('.wb-sys-pomo-view-sub')) {
        trigger?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [view, isActive, isVisible]);

  useEffect(() => {
    let cancelled = false;
    listAllPendingItems()
      .then((items) => {
        if (!cancelled && Array.isArray(items)) {
          setPendingTodos(items.filter((item) => !item.parentId));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mode, isVisible]);

  // 完成瞬间：进度环一次性闪光（仅计数上升时触发，日切归零不闪）
  useEffect(() => {
    const prev = prevCompletedRef.current;
    prevCompletedRef.current = completedPomodorosToday;
    if (completedPomodorosToday <= prev) return;
    setFlash(true);
    const timer = setTimeout(() => setFlash(false), FLASH_MS);
    return () => clearTimeout(timer);
  }, [completedPomodorosToday]);

  const isPaused = mode !== 'idle' && status === 'paused';
  const modeLabel = formatPomodoroPhase(mode, status, t);

  // 窗口标题、阶段徽标和读屏共用同一状态，避免暂停时仍显示「专注中」。
  useEffect(() => {
    const appName = t('apps.pomodoro');
    if (mode === 'idle') {
      onTitleChange(appName);
    } else {
      onTitleChange(`${modeLabel} · ${currentTaskTitle || appName}`);
    }
  }, [onTitleChange, t, mode, modeLabel, currentTaskTitle]);

  // 正计时专注：以会话锁定的 sessionCountUp 为准（null = 无进行中的会话，回退设置）
  const isCountUpWork = mode === 'work' && (sessionCountUp ?? settings.countUp);
  const countUpReadout = mode === 'idle' ? settings.countUp : isCountUpWork;

  const totalDuration = (() => {
    const base = (() => {
      switch (mode) {
        case 'short_break':
          return sessionDuration ?? settings.shortBreak;
        case 'long_break':
          return sessionDuration ?? settings.longBreak;
        case 'work':
          return sessionDuration ?? settings.workDuration;
        default:
          return settings.workDuration;
      }
    })();
    // 倒计时阶段的计划总时长含 extendPhase 加时（进度环分母同步伸长）
    return mode !== 'idle' && !isCountUpWork ? base + phaseExtraSeconds : base;
  })();

  const progress =
    mode === 'idle'
      ? 0
      : isCountUpWork
        ? Math.min(1, timeLeft / totalDuration)
        : Math.max(0, Math.min(1, 1 - timeLeft / totalDuration));

  const dashOffset = DIAL_CIRCUMFERENCE * (1 - progress);

  const isRunning = mode !== 'idle' && status === 'running';
  const strictLocked = settings.strictMode && mode === 'work' && isRunning;
  const elapsedWorkSeconds = isCountUpWork ? timeLeft : Math.max(0, totalDuration - timeLeft);
  const isShortFocusPreview = mode === 'work' && elapsedWorkSeconds < MIN_FOCUS_SECONDS_FOR_CREDIT;

  // ---- 控制行为（与 legacy PomodoroPanel 一致） ----

  const handleTogglePlay = useCallback(() => {
    if (mode === 'idle') {
      start(currentTaskId ?? undefined, currentTaskTitle ?? undefined);
    } else if (status === 'running') {
      pause();
    } else {
      resume();
    }
  }, [mode, status, start, pause, resume, currentTaskId, currentTaskTitle]);

  // 环境音开关收敛到 store（noiseEnabled/setNoiseEnabled 内部驱动 noiseEngine）
  const toggleNoise = useCallback(() => {
    setNoiseEnabled(!noiseEnabled);
  }, [noiseEnabled, setNoiseEnabled]);

  const { pending, finishGuard, begin, cancel, confirm } = useFocusInterruption(elapsedWorkSeconds, () => {
    showGlobalNotification('info', t('pomodoro.controls.stopped', { defaultValue: '已停止当前番茄钟' }));
  }, view === 'main' && isVisible && isActive);
  const controlsRef = useRef<HTMLDivElement>(null);
  const origin = useRef<'stop' | 'preview' | 'rest' | null>(null);
  const openDecision = (source: NonNullable<typeof origin.current>) => {
    origin.current = source;
    begin(source === 'rest' ? 'rest' : 'stop');
  };
  // 取消、Esc 或超时后恢复原操作位。切换窗口或焦点已移到其他内容时不抢焦点。
  useLayoutEffect(() => {
    const button = origin.current;
    if (pending || !button) return;
    origin.current = null;
    if (mode !== 'work' || view !== 'main' || !isVisible || !isActive || document.activeElement !== document.body) return;
    controlsRef.current?.querySelector<HTMLButtonElement>(`[data-pomo-origin="${button}"]`)?.focus({ preventScroll: true });
  }, [pending, mode, view, isVisible, isActive]);

  useEventRegistry(pending ? [{
    target: 'document', type: 'keydown', options: { capture: true },
    listener: (event: Event) => {
      const e = event as KeyboardEvent;
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.repeat) return;
      if (e.target !== document.body && !controlsRef.current?.contains(e.target as Node)) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    },
  }] : [], [pending, cancel]);

  const allowExtend = !pending && !isCountUpWork && timeLeft > 0 && timeLeft <= 120;
  const extensionButtons = (available: boolean) => (
    <div className="wb-sys-pomo-extensions" aria-hidden={!available}>
      {[1, 5].map((minutes) => (
        <DsButton key={minutes} variant="utility" size="sm" disabled={!available}
          onClick={() => extendPhase(minutes * 60)}
          title={t('pomodoro.controls.extendTitle', { ns: 'todo', count: minutes })}
          aria-label={t('pomodoro.controls.extendTitle', { ns: 'todo', count: minutes })}
          className="lg:h-7 gap-0 px-2 text-xs font-medium tabular-nums transition-colors duration-150 ease-standard">
          {t('pomodoro.controls.extendMinutes', { ns: 'todo', count: minutes })}
        </DsButton>
      ))}
    </div>
  );
  const exitLabel = pending === 'rest'
    ? t('pomodoro.controls.interruptForBreak', { ns: 'todo', defaultValue: '中断并休息' })
    : t('pomodoro.controls.abandon', { ns: 'todo', defaultValue: '放弃' });
  const playLabel = isRunning ? t('pomodoro.controls.pause')
    : mode === 'idle' ? t('pomodoro.controls.startFocus')
      : (mode === 'short_break' || mode === 'long_break') && timeLeft === totalDuration
        ? t('pomodoro.controls.startBreak', { ns: 'todo', defaultValue: '开始休息' })
        : t('pomodoro.controls.resume');

  // ---- 今日条数据（后端统计优先，store 计数兜底） ----

  const todayCount = todayStats?.completedCount ?? completedPomodorosToday;
  const goalReached = settings.dailyGoal > 0 && todayCount >= settings.dailyGoal;
  const focusSeconds = todayStats?.totalFocusSeconds ?? 0;
  const interruptedCount = todayStats?.interruptedCount ?? 0;
  const focusLabel = formatFocusDisplay(focusSeconds, t, 'pomodoro.today');
  const focusTooltip = formatFocusTooltip(focusSeconds, t, 'pomodoro.today');

  // ---- 长休息周期圆点 ----
  //
  // 周期位置以 store 的 completedPomodorosToday 推导——store 用同一计数决定
  // 长休触发（newCount % longBreakInterval === 0 → long_break），二者天然同步；
  // 不用后端 todayStats.completedCount（含口径差异，会与长休节奏漂移）。
  // - work / short_break / idle：count % interval = 本轮已完成的番茄数；
  // - long_break：count % interval 刚归零，语义上是「整轮完成」→ 圆点全满；
  // - 中断（stop(true)）不推进计数，圆点原地不动，与长休节奏一致。
  const cycleLength = settings.longBreakInterval;
  const cycleDone =
    mode === 'long_break' ? cycleLength : completedPomodorosToday % cycleLength;

  const modeIcon =
    mode === 'work' ? (
      <Brain size={13} weight="fill" aria-hidden />
    ) : mode === 'short_break' || mode === 'long_break' ? (
      <Coffee size={13} weight="fill" aria-hidden />
    ) : (
      <Timer size={13} weight="fill" aria-hidden />
    );

  return (
    <div
      ref={ref}
      className="wb-sys-pomo flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden"
      data-wb-sys-app="pomodoro"
      data-mode={mode}
      data-status={mode === 'idle' ? 'idle' : status}
      data-anim={isRunning && isVisible && renderThrottleMs <= 0 ? 'on' : 'off'}
      data-view={view}
      data-flash={flash ? 'true' : undefined}
    >
      {taskDialog}
      {/* ==== 主视图（Hero + 控制坞）==== */}
      <div
        className="wb-sys-pomo-view-main"
        {...(view !== 'main' ? { inert: '' } : {})}
        aria-hidden={view !== 'main' ? true : undefined}
      >
        {/* ==== Hero 计时盘（data-agent-entity：agent 控制成功后的实体级 flash 锚点） ==== */}
        <div className="wb-sys-pomo-hero-scroll">
          <div
            className="wb-sys-pomo-hero"
            role="timer"
            aria-label={`${modeLabel} ${formatClock(timeLeft)}`}
            data-agent-entity="pomodoro:timer"
          >
            <div className="wb-sys-pomo-badges">
              <span className={cn('wb-sys-pomo-chip', isPaused ? 'wb-sys-pomo-chip-paused' : 'wb-sys-pomo-chip-mode')}>
                {isPaused ? <Pause size={12} weight="fill" aria-hidden /> : modeIcon}
                {modeLabel}
              </span>
              {strictLocked && (
                <span
                  className="wb-sys-pomo-chip wb-sys-pomo-chip-strict"
                  title={t('pomodoro.strictHint')}
                >
                  <ShieldCheck size={12} weight="fill" aria-hidden />
                  {t('pomodoro.strictBadge')}
                </span>
              )}
            </div>

          <div className="wb-sys-pomo-dial-wrap">
            <span className="wb-sys-pomo-glow" aria-hidden />
            <span className="wb-sys-pomo-flash" aria-hidden />
            <svg
              className="wb-sys-pomo-dial"
              viewBox={`0 0 ${DIAL_SIZE} ${DIAL_SIZE}`}
              aria-hidden
              focusable="false"
            >
              <circle
                className="wb-sys-pomo-track"
                cx={DIAL_SIZE / 2}
                cy={DIAL_SIZE / 2}
                r={DIAL_RADIUS}
              />
              {/* key=mode：切阶段时重挂载，避免 dashoffset 跨模式反向长扫 */}
              <circle
                key={mode}
                className="wb-sys-pomo-progress"
                cx={DIAL_SIZE / 2}
                cy={DIAL_SIZE / 2}
                r={DIAL_RADIUS}
                strokeDasharray={DIAL_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
              />
            </svg>
            <div className="wb-sys-pomo-readout">
              <span className="wb-sys-pomo-time" data-wb-sys-pomo-time
                data-slots={clockSlots(totalDuration, countUpReadout)}
                style={clockLayout(totalDuration, countUpReadout)}>
                {formatClock(timeLeft)}
              </span>
              <span className="wb-sys-pomo-sub">
                {mode === 'idle'
                  ? t('apps.system.idleHint')
                  : isCountUpWork
                    ? t('pomodoro.countUpLabel')
                    : `/ ${formatClock(totalDuration)}`}
              </span>
            </div>
          </div>

          {mode === 'work' && (
            <div className="wb-sys-pomo-phase-slot">
              {/* 两条译文与加时共用一个网格单元，最长文本参与排版，非当前内容不参与交互。 */}
              <span className="wb-sys-pomo-preview-note" aria-hidden={allowExtend || !isShortFocusPreview}>
                {t('pomodoro.controls.previewNote', { defaultValue: '不足 1 分钟不计入番茄数' })}
              </span>
              <span className="wb-sys-pomo-preview-note" aria-hidden={allowExtend || isShortFocusPreview}>
                {t('pomodoro.controls.eligibleHint', { ns: 'todo', defaultValue: '已满 1 分钟，可提前完成' })}
              </span>
              {!isCountUpWork && extensionButtons(allowExtend)}
            </div>
          )}

          {currentTaskTitle && mode !== 'idle' && !(pendingTodos.length > 0 || Boolean(currentTaskId)) && (
            <span
              data-testid="wb-pomo-active-task-badge"
              className="wb-sys-pomo-task min-w-0 max-w-full truncate"
              title={currentTaskTitle}
            >
              {currentTaskTitle}
            </span>
          )}

          {(pendingTodos.length > 0 || Boolean(currentTaskId)) && (
            <div className="wb-sys-pomo-task-picker flex w-full min-w-0 max-w-full items-center justify-center px-2">
              <div className="relative inline-flex min-w-0 max-w-full items-center sm:max-w-[240px]">
                <select
                  aria-label={t('pomodoro.controls.bindTodo', {
                    ns: 'todo',
                    defaultValue: '绑定待办任务',
                  })}
                  value={currentTaskId ?? ''}
                  onChange={(e) => {
                    const id = e.target.value;
                    if (!id) {
                      chooseTask(null, null, 'bind');
                      return;
                    }
                    const picked = pendingTodos.find((item) => item.id === id);
                    if (picked) {
                      chooseTask(picked.id, picked.title, 'bind');
                    } else if (id === currentTaskId) {
                      chooseTask(id, currentTaskTitle ?? id, 'bind');
                    }
                  }}
                  className="h-7 min-w-0 max-w-full cursor-pointer appearance-none truncate rounded-full border-0 bg-foreground/[0.04] pl-3 pr-6 text-center text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground focus:outline-none focus:ring-1 focus:ring-primary/40 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:text-base"
                >
                  <option value="">
                    {t('pomodoro.controls.bindTodoNone', {
                      ns: 'todo',
                      defaultValue: '不绑定任务（自由专注）',
                    })}
                  </option>
                  {currentTaskId && !pendingTodos.some((todo) => todo.id === currentTaskId) && (
                    <option value={currentTaskId}>{currentTaskTitle || currentTaskId}</option>
                  )}
                  {pendingTodos.map((todo) => (
                    <option key={todo.id} value={todo.id}>
                      {todo.title}
                    </option>
                  ))}
                </select>
                <CaretDown
                  size={11}
                  weight="bold"
                  aria-hidden
                  className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/60"
                />
              </div>
            </div>
          )}

            {/* 休息期联动：有到期闪卡时提供「去复习 N 张」（利用休息碎片完成到期复习） */}
            {(mode === 'short_break' || mode === 'long_break') && dueCount > 0 && (
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                className="wb-sys-pomo-break-review"
                data-testid="wb-sys-pomo-break-review"
                onClick={launchFlashcardsDueReview}
                title={t('pomodoro.breakReview', { count: dueCount })}
                aria-label={t('pomodoro.breakReview', { count: dueCount })}
              >
                <Cards size={13} weight="duotone" aria-hidden />
                <span>{t('pomodoro.breakReview', { count: dueCount })}</span>
              </DsButton>
            )}

            {/* 长休息周期圆点（间隔 >1 才有周期可言） */}
            {cycleLength > 1 && (
              <div
                className="wb-sys-pomo-cycles"
                role="img"
                aria-label={t('pomodoro.progressTitle', { done: cycleDone, total: cycleLength })}
                title={t('pomodoro.progressTitle', { done: cycleDone, total: cycleLength })}
              >
                {Array.from({ length: cycleLength }, (_, i) => (
                  <span
                    key={i}
                    className="wb-sys-pomo-cycle"
                    data-filled={i < cycleDone ? 'true' : 'false'}
                    data-current={i === cycleDone && mode === 'work' ? 'true' : 'false'}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* ==== 控制坞 ==== */}
        <div className="wb-sys-pomo-dock">
          {/* 今日微摘要：剥离碎片统计盒与进度条竞争，迷你小窗下自动退让 */}
          <div className="wb-sys-pomo-today" aria-hidden={!!pending}>
            <span className="wb-sys-pomo-today-info">
              <Flame
                size={12}
                weight={goalReached ? 'fill' : 'regular'}
                className={cn(
                  'wb-sys-pomo-today-flame',
                  goalReached && 'is-goal',
                )}
                aria-hidden
              />
              <span className="wb-sys-pomo-today-text">
                {t('pomodoro.today.label')}{' '}
                <strong>
                  {todayCount}
                  {settings.dailyGoal > 0 && <span>/{settings.dailyGoal}</span>}
                </strong>{' '}
                <span className="wb-sys-pomo-today-unit">{t('pomodoro.today.unit')}</span>
              </span>
              {streakDays >= 2 && (
                <span className="wb-sys-pomo-today-streak">
                  · {t('pomodoro.today.streak', { count: streakDays })}
                </span>
              )}
              {focusSeconds > 0 && (
                <span
                  className="wb-sys-pomo-today-meta"
                  title={focusTooltip}
                  data-focus-seconds={focusSeconds}
                >
                  · {t('pomodoro.today.focus')} {focusLabel}
                </span>
              )}
              {interruptedCount > 0 && focusSeconds === 0 && (
                <span className="wb-sys-pomo-today-meta is-dim">
                  · {t('pomodoro.today.interrupted', { value: interruptedCount })}
                </span>
              )}
            </span>
            <div className="wb-sys-pomo-tools">
              {mode !== 'idle' && (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={() => setImmersive(true)}
                  title={t('pomodoro.controls.enterImmersive')}
                  aria-label={t('pomodoro.controls.enterImmersive')}
                  className="lg:h-7 lg:w-7 transition-colors duration-150 ease-standard"
                >
                  <ArrowsOut size={14} />
                </DsButton>
              )}
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={toggleNoise}
                title={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
                aria-label={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
                aria-pressed={noiseEnabled}
                className={cn(
                  'lg:h-7 lg:w-7 transition-colors duration-150 ease-standard',
                  noiseEnabled && 'text-[color:hsl(var(--primary))]',
                )}
              >
                {noiseEnabled ? <SpeakerHigh size={15} /> : <SpeakerSlash size={15} />}
              </DsButton>
              <DsButton
                ref={statsBtnRef}
                type="button"
                variant="ghost"
                size="sm"
                className="wb-sys-pomo-today-stats h-6 gap-1 !px-2 text-2xs text-muted-foreground hover:text-foreground"
                onClick={() => openSubView('stats')}
                aria-label={t('pomodoro.statsTitle')}
                title={t('pomodoro.statsTitle')}
              >
                <ChartLineUp size={13} aria-hidden />
                <span>{t('pomodoro.today.statsButton')}</span>
              </DsButton>
              <DsButton
                ref={settingsBtnRef}
                variant="ghost"
                size="icon"
                iconOnly
                onClick={() => openSubView('settings')}
                title={t('pomodoro.settingsTitle')}
                aria-label={t('pomodoro.settingsTitle')}
                className="lg:h-7 lg:w-7 transition-colors duration-150 ease-standard"
              >
                <GearSix size={15} />
              </DsButton>
            </div>
          </div>

          {/* 设置、环境音与沉浸模式独立于计时操作，避免挤压暂停和结束按钮。 */}
          <div ref={controlsRef} className="wb-sys-pomo-controls" data-deciding={!!pending}>
            {pending ? (
              <div className="wb-sys-pomo-stop-confirm" role="group" aria-label={exitLabel}
                onMouseDownCapture={(event) => {
                  if (event.detail > 1 || event.target === event.currentTarget) event.preventDefault();
                }}
                onClickCapture={(event) => {
                  // 保留键盘激活和独立点击，吞掉来自上一层同一次双击的第二击。
                  if (event.detail > 1) event.stopPropagation();
                }}
                onKeyDown={(event) => {
                  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
                }}>
                <span className="wb-sys-pomo-exit-detail">
                  {t('pomodoro.controls.stopProgress', { ns: 'todo', time: formatClock(elapsedWorkSeconds) })}
                </span>
                <DsButton type="button" variant="danger" size="sm"
                  data-testid="pomodoro-stop-confirm-btn" onClick={confirm}>
                  {exitLabel}
                </DsButton>
                <DsButton type="button" autoFocus variant="ghost" size="sm" onClick={cancel}>
                  {t('common:actions.cancel')}
                </DsButton>
              </div>
            ) : (
              <>
                {mode !== 'idle' && (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="icon"
                    iconOnly
                    data-testid="pomodoro-stop-btn"
                    data-pomo-origin="stop"
                    onClick={() => openDecision('stop')}
                    title={t('pomodoro.controls.stop')}
                    aria-label={t('pomodoro.controls.stop')}
                    className="lg:h-7 lg:w-7 transition-colors duration-150 ease-standard"
                  >
                    <Square size={14} />
                  </DsButton>
                )}

                {/* 严格模式专注中：暂停位换成严格提示（store 同样拦截，双保险） */}
                {strictLocked && !isCountUpWork ? (
                  <span
                    className="wb-sys-pomo-controls-strict"
                    title={t('pomodoro.strictHint')}
                  >
                    <ShieldCheck size={13} weight="fill" aria-hidden />
                    {t('pomodoro.strictBadge')}
                  </span>
                ) : (
                  !(strictLocked && isRunning) && (
                    <DsButton
                      variant={isRunning ? 'utility' : 'primary'}
                      size="sm"
                      onClick={handleTogglePlay}
                      title={playLabel}
                      aria-label={playLabel}
                      className="wb-sys-pomo-play lg:h-8 gap-1.5 px-4 text-xs transition-colors duration-150 ease-standard"
                    >
                      {isRunning ? <Pause size={14} /> : <Play size={14} weight="fill" />}
                      <span>{playLabel}</span>
                    </DsButton>
                  )
                )}

                {/* 专注阶段：满 1 分钟支持提前完成并记录完整番茄；不足 1 分钟标为短时预览，结束仅计中断不记完整番茄 */}
                {mode === 'work' && (
                  <>
                    <DsButton
                      variant="utility"
                      size="sm"
                      {...finishGuard}
                      data-pomo-origin="preview"
                      data-short-preview={isShortFocusPreview ? 'true' : undefined}
                      onClick={() => {
                        if (isShortFocusPreview) {
                          openDecision('preview');
                          return;
                        }
                        if (isCountUpWork) completeCurrentSession();
                        else finishWorkEarly();
                      }}
                      title={
                        isShortFocusPreview
                          ? t('pomodoro.controls.finishEarlyShortHint', {
                              ns: 'todo',
                              defaultValue: '专注不足 1 分钟，仅作为短时预览结束，不计入完整番茄数',
                            })
                          : t('pomodoro.controls.finishEarly', {
                              ns: 'todo',
                              defaultValue: '提前完成并记录',
                            })
                      }
                      aria-label={
                        isShortFocusPreview
                          ? t('pomodoro.controls.finishEarlyShort', {
                              ns: 'todo',
                              defaultValue: '结束预览（不足 1 分钟不计番茄）',
                            })
                          : t('pomodoro.controls.finishEarly', {
                              ns: 'todo',
                              defaultValue: '提前完成并记录',
                            })
                      }
                      className="wb-sys-pomo-secondary-btn lg:h-8 min-w-0 max-w-full !shrink overflow-hidden truncate gap-1.5 px-2.5 text-xs transition-colors duration-150 ease-standard"
                    >
                      <CheckCircle size={14} className="shrink-0" />
                      <span className="wb-sys-pomo-btn-label min-w-0 truncate">
                        {isShortFocusPreview
                          ? t('pomodoro.controls.endPreview', { defaultValue: '结束预览' })
                          : t('pomodoro.controls.finishEarlyLabel', { defaultValue: '提前完成' })}
                      </span>
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-pomo-origin="rest"
                      onClick={() => openDecision('rest')}
                      title={t('pomodoro.controls.skipPhase', {
                        ns: 'todo',
                        defaultValue: '跳过到休息',
                      })}
                      aria-label={t('pomodoro.controls.skipPhase', {
                        ns: 'todo',
                        defaultValue: '跳过到休息',
                      })}
                      className="wb-sys-pomo-secondary-btn wb-sys-pomo-skip lg:h-8 min-w-0 max-w-full !shrink overflow-hidden truncate gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      <SkipForward size={14} className="shrink-0" />
                      <span className="wb-sys-pomo-btn-label min-w-0 truncate">
                        {t('pomodoro.controls.skipPhase', {
                          ns: 'todo',
                          defaultValue: '跳过到休息',
                        })}
                      </span>
                    </DsButton>
                  </>
                )}

                {(mode === 'short_break' || mode === 'long_break') && (
                  <DsButton
                    variant="ghost"
                    size="icon"
                    iconOnly
                    onClick={() => skipBreak()}
                    title={t('pomodoro.controls.skipBreak')}
                    aria-label={t('pomodoro.controls.skipBreak')}
                    className="lg:h-7 lg:w-7 transition-colors duration-150 ease-standard"
                  >
                    <SkipForward size={14} />
                  </DsButton>
                )}

                {(mode === 'short_break' || mode === 'long_break') && extensionButtons(true)}
              </>
            )}
          </div>
        </div>
      </div>

      {/* ==== 子视图：设置 / 统计（同层切换，退场期间保持挂载） ==== */}
      {renderedSub && (
        <PomoSubView
          title={
            renderedSub === 'settings'
              ? t('pomodoro.settingsTitle')
              : t('pomodoro.statsTitle')
          }
          active={view === renderedSub}
          focused={isActive && isVisible}
          onClose={closeSubView}
        >
          {renderedSub === 'settings' ? (
            <PomodoroWindowSettings />
          ) : (
            <PomodoroStatsContent showTitle={false} />
          )}
        </PomoSubView>
      )}
    </div>
  );
};

export default PomodoroAppWindow;

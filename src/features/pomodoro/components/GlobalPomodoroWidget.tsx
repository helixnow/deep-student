import { clockLayout } from '../utils/clockLayout';
import React, { useEffect, useRef, useState, useCallback, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion, useMotionValue, animate } from 'framer-motion';
import { Pause, Play, Square, Coffee, Brain, ArrowsOut, PictureInPicture, CaretLeft, CaretRight, SkipForward, X } from '@phosphor-icons/react';
import {
  POMODORO_STORAGE_KEY, syncPomodoroSettingsFromBackend, syncSharedTimer, usePomodoroStore,
} from '../stores/usePomodoroStore';
import type { PomodoroState } from '../types';
import { MIN_FOCUS_SECONDS_FOR_CREDIT } from '../utils/focusDuration';
import { useLocalDateKey } from '../utils/localDate';
import { useViewStore } from '@/stores/viewStore';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useIsKeyboardShown, useKeyboardInset } from '@/hooks/useKeyboardHeight';
import { useComposerDockHeight } from '@/hooks/useComposerDockHeight';
import { useMobileHeaderContextSafe } from '@/components/layout/MobileHeaderContext';
import { Z_INDEX } from '@/config/zIndex';
import { isWebUiShell } from '@/utils/platform';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { springSoft, tweenFast, motionSafe } from '@/styles/motion-springs';
import { ImmersiveFocusMode } from './ImmersiveFocusMode';
import {
  openPomodoroMiniWindow,
  closePomodoroMiniWindow,
  broadcastPomodoroState,
  isPomodoroMiniWindowOpen,
  subscribePomodoroMiniWindowOpen,
  EVT_MINI_COMMAND,
  EVT_MINI_READY,
  type PomodoroMiniCommand,
} from '../miniWindow';

/**
 * GlobalPomodoroWidget
 *
 * 职责：
 * 1. 全局 tick 驱动（唯一的 setInterval 来源）
 * 2. 沉浸式专注模式渲染（AnimatePresence 转场）
 * 3. 没有可见番茄钟宿主时的悬浮药丸（仅在有活跃会话时显示）
 *
 * 空闲态不显示任何浮动 UI——番茄钟主入口在 Todo 页面内的 PomodoroPanel。
 * 药丸让位规则：legacy Todo 页、Workbench 的 pomodoro / todo 窗口、
 * Workbench 菜单栏投影或置顶小窗只要有一个可见，药丸就隐藏，
 * 避免同屏出现多份计时。
 *
 * 药丸交互（桌面）：
 * - 默认紧凑（环形微进度 + 倒计时），hover / 键盘聚焦时横向展开任务名与快捷控制
 *   （grid-template-columns 0fr→1fr，与 InlineReveal 同一质感）
 * - 可拖拽重新定位：松手后左右边缘吸附 + 垂直方向收回视口（springSoft 轻惯性）
 * - 专注进行中点「放弃」需内联二次确认（3s 后自动还原），防误触
 * - 休息阶段展开区提供「跳过休息」
 * - 点击药丸主体进入沉浸模式
 * 触屏保持原有"收起/展开"开关（无 hover 语义，不可拖拽）。
 */

/** 当前阶段进度 0–1（正计时相对设定工作时长封顶；extraSeconds = extendPhase 累计加时） */
const phaseProgress = (
  mode: string,
  timeLeft: number,
  countUp: boolean,
  settings: { workDuration: number; shortBreak: number; longBreak: number },
  extraSeconds = 0,
  sessionDuration: number | null = null,
): number => {
  if (mode === 'idle') return 0;
  const base =
    sessionDuration ??
    (mode === 'work'
      ? settings.workDuration
      : mode === 'short_break'
        ? settings.shortBreak
        : settings.longBreak);
  // 正计时无目标时长，加时不参与分母
  const total = mode === 'work' && countUp ? base : base + Math.max(0, extraSeconds);
  if (total <= 0) return 0;
  const raw = mode === 'work' && countUp ? timeLeft / total : 1 - timeLeft / total;
  return Math.min(1, Math.max(0, raw));
};

function miniPhaseKey(state: PomodoroState): string {
  const clock = state.status === 'paused'
    ? [state.timeLeft, state.pausedFractionMs]
    : state.phaseEndsAt ?? state.phaseStartedAt;
  return JSON.stringify([state.phaseId ?? state.sessionStartTime, state.mode, state.status, state.currentTaskId, clock]);
}

/** 初次就绪和后续刷新都使用本轮锁定的时长与模式。 */
function broadcastCurrentPhase(): void {
  const s = usePomodoroStore.getState();
  const countUp = s.sessionCountUp ?? s.settings.countUp;
  broadcastPomodoroState({
    mode: s.mode,
    status: s.status,
    timeLeft: s.timeLeft,
    taskTitle: s.currentTaskTitle,
    strictMode: s.settings.strictMode,
    progress: phaseProgress(s.mode, s.timeLeft, countUp, s.settings, s.phaseExtraSeconds, s.sessionDuration),
    countUp,
    plannedSeconds: s.sessionDuration == null ? undefined : s.sessionDuration + s.phaseExtraSeconds,
    phaseKey: miniPhaseKey(s),
  });
}

/** 拖拽偏移在组件卸载/重挂（切页）间保留（会话级，不持久化） */
const pillOffset = { x: 0, y: 0 };

/**
 * 已经把番茄钟画在屏幕上的 Workbench 窗口类型：
 * - `pomodoro`：PomodoroAppWindow（投射窗，自带完整计时盘与控制坞）
 * - `todo`：TodoAppWindow → TodoContentView → PomodoroPanel
 * 任一未最小化时，悬浮药丸就是第三份重复呈现，不再渲染。
 */
const POMODORO_HOST_TYPE_IDS = new Set(['pomodoro', 'todo']);

/** 视口边距（拖拽吸附/收回目标） */
const PILL_MARGIN = 24;

/** 环形微进度（包裹模式图标） */
const MicroRing: React.FC<{ progress: number; children: React.ReactNode }> = ({ progress, children }) => {
  const size = 26;
  const strokeWidth = 2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <span className="relative flex h-[26px] w-[26px] flex-shrink-0 items-center justify-center">
      <svg width={size} height={size} className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-border"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - progress)}
          className="transition-[stroke-dashoffset] duration-1000 ease-linear motion-reduce:transition-none"
        />
      </svg>
      {children}
    </span>
  );
};

/** 横向内联展开容器（InlineReveal 的水平版：grid-cols [0fr]→[1fr]）。
 *  用 span 承载以便合法嵌入 <button>（display 由 grid/flex 类接管）。 */
const InlineRevealX: React.FC<{ open: boolean; children: React.ReactNode; className?: string }> = ({
  open,
  children,
  className,
}) => (
  <span
    aria-hidden={!open}
    className={cn(
      'grid transition-[grid-template-columns,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
      open ? 'grid-cols-[1fr] opacity-100' : 'pointer-events-none grid-cols-[0fr] opacity-0',
      className,
    )}
  >
    <span className="flex min-w-0 items-center overflow-hidden">{children}</span>
  </span>
);

export interface GlobalPomodoroWidgetProps {
  /**
   * Workbench（OS 桌面）激活时不显示悬浮药丸：番茄状态已由菜单栏
   * StatusBarItems 与 PomodoroAppWindow 投射，药丸只会形成第三重投影。
   * tick 驱动 / 沉浸模式 / 置顶小窗桥接不受影响，仍全局常驻。
   */
  workbenchActive?: boolean;
  /** 小屏让计时条与工作区共享可用高度，避免遮挡题目、输入框或底部操作。 */
  dockTarget?: HTMLElement | null;
}

export const GlobalPomodoroWidget: React.FC<GlobalPomodoroWidgetProps> = ({
  workbenchActive = false,
  dockTarget,
}) => {
  const { t } = useTranslation('todo');
  const {
    mode, status, timeLeft, currentTaskId, currentTaskTitle, settings, sessionStartTime, phaseId,
    sessionCountUp, sessionDuration, phaseExtraSeconds, pause, resume, stop, skipBreak,
    tick, syncCalendarDay, syncWallClock, isImmersive, setImmersive,
  } = usePomodoroStore();
  const todayKey = useLocalDateKey();

  useEffect(() => {
    syncCalendarDay();
  }, [todayKey, syncCalendarDay]);
  const currentView = useViewStore((s) => s.currentView);
  // Workbench 下 legacy currentView 不再切换，仅靠它判断会与 PomodoroAppWindow /
  // Todo 窗口同时出现三份番茄钟；改为直接问窗口状态机有没有可见宿主。
  const hasVisibleWindowHost = useWindowStore((s) => Object.values(s.windows).some(
    (win) => !win.minimized && POMODORO_HOST_TYPE_IDS.has(win.typeId),
  ));
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const isCompactViewport = useMediaQuery('(max-width: 1024px)');
  const docked = dockTarget != null && (coarsePointer || isCompactViewport);
  // 接鼠标的移动设备仍需常显控制，不能依赖 hover。
  const isTouchPrimary = coarsePointer || docked;
  const keyboardShown = useIsKeyboardShown();
  const mobileDrawerOpen = useMobileHeaderContextSafe()?.drawerOpen ?? false;
  // 移动端可收起：设置页或小屏默认折叠紧凑，减少对表单与底栏内容的遮挡
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if ((isTouchPrimary || isCompactViewport) && currentView === 'settings') {
      setCollapsed(true);
    }
  }, [currentView, isTouchPrimary, isCompactViewport]);
  // 桌面 hover/聚焦展开（任务名 + 快捷控制）
  const [hovered, setHovered] = useState(false);
  // 放弃专注的内联二次确认（10s 无操作自动还原）
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);

  // 拖拽定位：偏移量挂在 motion value 上，松手吸附边缘
  const x = useMotionValue(pillOffset.x);
  const y = useMotionValue(pillOffset.y);
  const pillRef = useRef<HTMLDivElement>(null);
  // 拖拽后抑制紧随而来的 click（避免拖完误触发按钮/进入沉浸）
  const dragMovedRef = useRef(false);

  // 启动时墙钟矫正 + 异步拉取后端同步白名单 'pomodoro.settings'
  useEffect(() => {
    syncWallClock();
    void syncPomodoroSettingsFromBackend();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全局唯一 tick 驱动（tick 内部以 phaseEndsAt 墙钟为准，
  // 定时器被后台节流也不会让计时变慢——恢复前台后一次 tick 即矫正）
  useEffect(() => {
    let intervalId: number;
    if (status === 'running') {
      intervalId = window.setInterval(() => tick(), 1000);
    }
    return () => { if (intervalId) window.clearInterval(intervalId); };
  }, [status, tick]);

  // 窗口重新可见 / 聚焦 / 系统唤醒后立即矫正剩余时间
  useEventRegistry(
    [
      { target: 'document', type: 'visibilitychange', listener: () => syncWallClock() },
      { target: 'window', type: 'focus', listener: () => syncWallClock() },
      { target: 'window', type: 'storage', listener: (event: Event) => {
        if ((event as StorageEvent).key === POMODORO_STORAGE_KEY) syncSharedTimer();
      } },
    ],
    [syncWallClock],
  );

  // ★ 3.2 置顶小窗：状态广播（每次 tick / 状态变化时同步给小窗；
  // progress / countUp 为向后兼容的可选扩展字段）
  // 会话锁定的计时模式优先；旧持久化会话无该字段时回退设置
  //（与 PomodoroPanel / ImmersiveFocusMode / PomodoroAppWindow 同口径）
  const countUpWork = sessionCountUp ?? settings.countUp;

  useEffect(broadcastCurrentPhase, [
    mode, status, timeLeft, currentTaskId, currentTaskTitle, settings,
    countUpWork, phaseExtraSeconds, sessionDuration, sessionStartTime, phaseId,
  ]);

  // ★ 3.2 置顶小窗：监听小窗命令 + ready 请求；停止时收回小窗
  useEffect(() => {
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;

    let disposed = false;
    const unlisteners: Array<() => void> = [];

    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return;
      listen<PomodoroMiniCommand>(EVT_MINI_COMMAND, (event) => {
        if (disposed) return;
        const s = usePomodoroStore.getState();
        if (s.mode === 'idle' || (event.payload.phaseKey != null && event.payload.phaseKey !== miniPhaseKey(s))) {
          broadcastCurrentPhase();
          return;
        }
        switch (event.payload.action) {
          case 'pause': s.pause(); break;
          case 'resume': s.resume(); break;
          case 'stop': s.stop(true); break;
          case 'finish':
            // 老版本小窗没有 phaseKey，仍需拦截重复完成和不再符合条件的操作。
            if (s.mode === 'work' && s.status === 'running' &&
                (s.sessionCountUp ?? s.settings.countUp) && s.timeLeft >= MIN_FOCUS_SECONDS_FOR_CREDIT) {
              s.completeCurrentSession();
            }
            break;
        }
      }).then((fn) => { if (disposed) fn(); else unlisteners.push(fn); });

      listen(EVT_MINI_READY, () => {
        if (!disposed) broadcastCurrentPhase();
      }).then((fn) => { if (disposed) fn(); else unlisteners.push(fn); });
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  // 番茄停止后小窗失去意义，主动收回
  useEffect(() => {
    if (mode === 'idle') {
      void closePomodoroMiniWindow();
    }
  }, [mode]);

  // 二次确认定时器清理
  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  // 视口尺寸变化时把药丸收回可视范围（避免吸附偏移悬在窗外）
  const clampIntoViewport = useCallback((fromDrag: boolean) => {
    const el = pillRef.current;
    if (!el || (!fromDrag && dragMovedRef.current)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let targetLeft = rect.left;
    if (fromDrag) {
      // 左右边缘吸附：按药丸中心决定归属侧
      const snapLeft = rect.left + rect.width / 2 < vw / 2;
      targetLeft = snapLeft ? PILL_MARGIN : vw - PILL_MARGIN - rect.width;
    } else {
      targetLeft = Math.min(Math.max(rect.left, PILL_MARGIN), vw - PILL_MARGIN - rect.width);
    }

    // offsetTop 不包含动画位移。键盘或转屏临时挤压视口时，只限位，不改用户拖动位置。
    const baseTop = el.offsetTop;
    const targetY = Math.min(
      Math.max(fromDrag ? y.get() : pillOffset.y, PILL_MARGIN - baseTop),
      vh - PILL_MARGIN - el.offsetHeight - baseTop,
    );
    const targetX = x.get() + (targetLeft - rect.left);
    if (targetX !== x.get()) animate(x, targetX, motionSafe(springSoft));
    pillOffset.x = targetX;
    if (fromDrag) {
      pillOffset.y = targetY;
      if (targetY !== y.get()) animate(y, targetY, motionSafe(springSoft));
    } else {
      y.jump(targetY);
    }
  }, [x, y]);

  useEventRegistry(
    isTouchPrimary
      ? []
      : [{ target: 'window', type: 'resize', listener: () => clampIntoViewport(false) }],
    [isTouchPrimary, clampIntoViewport],
  );

  // 药丸右锚定，hover 展开向左增宽：吸附在左缘时展开可能探出视口，
  // 等展开过渡（200ms）走完后轻推回可视范围
  const hoveredForClamp = !isTouchPrimary && hovered;
  useEffect(() => {
    if (!hoveredForClamp) return;
    const id = window.setTimeout(() => clampIntoViewport(false), 230);
    return () => window.clearTimeout(id);
  }, [hoveredForClamp, clampIntoViewport]);

  const handleDragStart = useCallback(() => {
    dragMovedRef.current = true;
  }, []);

  const handleDragEnd = useCallback(() => {
    clampIntoViewport(true);
    // 拖拽结束的同一轮事件里可能派发 click，下一帧再解除抑制
    window.setTimeout(() => { dragMovedRef.current = false; }, 0);
  }, [clampIntoViewport]);

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const progress = phaseProgress(mode, timeLeft, countUpWork, settings, phaseExtraSeconds, sessionDuration);

  // 阶段语义色（与沉浸模式一致：work = primary，short_break = success，long_break = info）
  const modeColorClass =
    mode === 'work' ? 'text-primary' : mode === 'short_break' ? 'text-success' : 'text-info';

  const getModeIcon = () => {
    switch (mode) {
      case 'work': return <Brain size={14} className={modeColorClass} />;
      case 'short_break': return <Coffee size={14} className={modeColorClass} />;
      case 'long_break': return <Coffee size={14} className={modeColorClass} />;
      default: return null;
    }
  };

  const resetConfirmAbandon = useCallback(() => {
    if (confirmTimerRef.current) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmAbandon(false);
  }, []);

  const handleTogglePlay = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (status === 'running') pause(); else resume();
  };

  const handleStop = (e: React.MouseEvent) => {
    e.stopPropagation();
    const totalWork = (sessionDuration ?? settings.workDuration) + Math.max(0, phaseExtraSeconds);
    const elapsedWork = countUpWork ? timeLeft : Math.max(0, totalWork - timeLeft);
    // 已专注 >10s 需内联二次确认（保持展开态，防止移出 hover 重置确认态）；<=10s 或休息阶段直接停止
    if (mode === 'work' && elapsedWork > 10 && !confirmAbandon) {
      setConfirmAbandon(true);
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => setConfirmAbandon(false), 10000);
      return;
    }
    resetConfirmAbandon();
    stop(true);
    showGlobalNotification(
      'info',
      t('pomodoro.notifications.stopped', { defaultValue: '已停止当前番茄钟' }),
    );
  };

  const handleSkipBreak = (e: React.MouseEvent) => {
    e.stopPropagation();
    skipBreak();
  };

  const handleEnterImmersive = () => {
    if (dragMovedRef.current) return;
    setImmersive(true);
  };

  const handlePopOut = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await openPomodoroMiniWindow();
    if (!ok) {
      showGlobalNotification(
        'error',
        t('pomodoro.miniWindow.openFailed', { defaultValue: '置顶小窗打开失败，请重试' }),
      );
    }
  };

  // 悬浮药丸：仅在有活跃会话 + 无可见番茄钟宿主 + 移动端导航抽屉未展开时显示
  const controlButtonClass = isTouchPrimary
    ? 'flex h-11 w-11 items-center justify-center rounded-full transition-colors motion-reduce:transition-none'
    : 'p-1.5 rounded-full transition-colors motion-reduce:transition-none';
  const controlIconSize = isTouchPrimary ? 16 : 14;

  // 触屏：沿用收起/展开开关；桌面：hover / 键盘聚焦或处于停止二次确认态时保持展开
  const expanded = isTouchPrimary ? (!collapsed || confirmAbandon) : (hovered || confirmAbandon);

  // 确认只对当前任务的当前阶段生效，移出悬浮条仍保留确认。
  useEffect(() => {
    resetConfirmAbandon();
  }, [mode, currentTaskId, sessionStartTime, resetConfirmAbandon]);

  // 置顶小窗本身就是常驻投影，药丸再叠加只剩噪音（小窗被直接关闭时经
  // destroyed 镜像回落，药丸自动恢复）
  const miniWindowOpen = useSyncExternalStore(
    subscribePomodoroMiniWindowOpen,
    isPomodoroMiniWindowOpen,
    () => false,
  );
  // 聊天页在切到资料库后仍会保活，只有当前聊天需要避开它的输入栏。
  const measuredComposerHeight = useComposerDockHeight();
  const composerDockHeight = currentView === 'chat-v2' ? measuredComposerHeight : null;
  // 订阅键盘高度以确保持续向 :root 写入 --keyboard-inset，供触屏药丸避让软键盘
  useKeyboardInset();

  const hasVisiblePomodoroHost = currentView === 'todo' || hasVisibleWindowHost;
  const showPill =
    !isImmersive &&
    mode !== 'idle' &&
    !hasVisiblePomodoroHost &&
    !workbenchActive &&
    !miniWindowOpen &&
    !mobileDrawerOpen &&
    !(docked && keyboardShown);
  const isBreak = mode === 'short_break' || mode === 'long_break';
  const avoidBottomDock = isTouchPrimary || isCompactViewport || Boolean(composerDockHeight);

  useEffect(() => {
    if (showPill && !isTouchPrimary) clampIntoViewport(false);
  }, [showPill, isTouchPrimary, composerDockHeight, clampIntoViewport]);

  const pill = (
      <AnimatePresence>
        {showPill && (
          <motion.div
            key="pill"
            ref={pillRef}
            data-testid="global-pomodoro-pill"
            data-docked={docked || undefined}
            initial={{ opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1, transition: motionSafe(springSoft) }}
            exit={{ opacity: 0, scale: 0.9, transition: motionSafe(tweenFast) }}
            drag={!isTouchPrimary}
            dragMomentum={false}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            className={cn(
              'flex items-center border-border bg-background',
              'transition-shadow duration-200 motion-reduce:transition-none',
              docked ? 'min-h-12 w-full gap-1 border-t px-2' : [
                'fixed right-6 gap-2 rounded-full border px-3 shadow-xl',
                isTouchPrimary ? 'h-14 max-w-[calc(100vw-3rem)]' : 'h-12 max-w-[calc(100vw-3rem)] cursor-grab active:cursor-grabbing hover:shadow-2xl',
                expanded && 'pr-2',
              ],
            )}
            style={docked ? {
              paddingBottom: 'var(--mobile-safe-area-bottom, var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px)))',
            } : {
              x,
              y,
              zIndex: Z_INDEX.fullscreenContent,
              // 触屏 / 紧凑视口 / 存在底部输入栏时避开底部发送键、安全区与软键盘
              bottom: avoidBottomDock
                ? `calc(var(--mobile-safe-area-bottom, var(--android-safe-area-bottom, env(safe-area-inset-bottom, 0px))) + ${composerDockHeight ?? '96px'} + var(--keyboard-inset, 0px))`
                : '1.5rem',
            }}
            onMouseEnter={isTouchPrimary ? undefined : () => setHovered(true)}
            onMouseLeave={isTouchPrimary ? undefined : () => setHovered(false)}
            onFocus={isTouchPrimary ? undefined : () => setHovered(true)}
            onBlur={
              isTouchPrimary
                ? undefined
                : (e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHovered(false);
                }
            }
          >
            {/* 触屏：收起/展开开关（左端，44×44 触控带） */}
            {isTouchPrimary && !(docked && confirmAbandon) && (
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => setCollapsed((v) => !v)}
                className={cn('flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full text-muted-foreground', !docked && '-mx-2')}
                title={collapsed ? t('common:actions.expand') : t('common:actions.collapse')}
                aria-label={collapsed ? t('common:actions.expand') : t('common:actions.collapse')}
                aria-expanded={!collapsed}
              >
                {collapsed ? <CaretLeft size={14} /> : <CaretRight size={14} />}
              </button>
            )}

            {/* 药丸主体：环形微进度 + 倒计时（+ 展开时任务名）；点击进入沉浸模式 */}
            <button
              type="button"
              onClick={handleEnterImmersive}
              className={cn('flex min-w-0 items-center rounded-full py-1 pr-1 text-left [@media(pointer:coarse)]:!min-h-11', docked ? 'min-h-11 flex-1 gap-1.5 overflow-hidden' : 'gap-2.5')}
              title={t('pomodoro.controls.enterImmersive')}
              aria-label={t('pomodoro.controls.enterImmersive')}
            >
              <span className={modeColorClass}>
                <MicroRing progress={progress}>{getModeIcon()}</MicroRing>
              </span>
              <span
                className={cn(
                  'flex-shrink-0 font-mono text-sm font-medium tabular-nums tracking-wider transition-colors duration-200 motion-reduce:transition-none',
                  status === 'running' ? 'text-foreground' : 'text-muted-foreground',
                )}
                style={clockLayout((sessionDuration ?? settings.workDuration) + phaseExtraSeconds, mode === 'work' && countUpWork)}
              >
                {formatTime(timeLeft)}
              </span>
              {currentTaskTitle && (docked ? (
                <span className="min-w-0 truncate text-xs text-muted-foreground" title={currentTaskTitle}>{currentTaskTitle}</span>
              ) : (
                <InlineRevealX open={expanded}>
                  <span
                    className="block min-w-0 max-w-full sm:max-w-[140px] truncate pr-0.5 text-xs text-muted-foreground"
                    title={currentTaskTitle}
                  >
                    {currentTaskTitle}
                  </span>
                </InlineRevealX>
              ))}
            </button>

            {/* 快捷控制（hover / 展开 / 停止确认态时横向滑出；显式阻止 pointerdown 冒泡防止拖拽吞点击） */}
            {(!docked || expanded) && <InlineRevealX open={expanded} className="flex-shrink-0">
              <span className="flex items-center gap-1">
                {/* 严格模式专注中不显示暂停（store 同样拦截） */}
                {!(docked && confirmAbandon) && !(settings.strictMode && mode === 'work' && status === 'running') && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={handleTogglePlay}
                    className={cn(controlButtonClass, 'hover:bg-[var(--interactive-hover)]')}
                    title={status === 'running' ? t('pomodoro.controls.pause') : t('pomodoro.controls.resume')}
                    aria-label={status === 'running' ? t('pomodoro.controls.pause') : t('pomodoro.controls.resume')}
                  >
                    {status === 'running' ? <Pause size={controlIconSize} /> : <Play size={controlIconSize} />}
                  </button>
                )}
                {/* 休息阶段：跳过休息 */}
                {isBreak && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={handleSkipBreak}
                    className={cn(controlButtonClass, 'text-foreground/85 hover:bg-[var(--interactive-hover)] hover:text-foreground')}
                    title={t('pomodoro.controls.skipBreak')}
                    aria-label={t('pomodoro.controls.skipBreak')}
                  >
                    <SkipForward size={controlIconSize} weight="fill" aria-hidden="true" />
                  </button>
                )}
                {/* 停止/放弃：专注进行中需内联二次确认 */}
                {confirmAbandon ? (
                  <span className="inline-flex flex-shrink-0 items-center gap-1">
                    <DsButton
                      type="button"
                      variant="danger"
                      size="sm"
                      data-testid="pomodoro-pill-stop-confirm-btn"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={handleStop}
                      className={cn('ui-rise-in flex-shrink-0 rounded-full px-2.5 text-xs font-medium', docked && '!min-h-11 !min-w-11')}
                      title={t('pomodoro.controls.abandonConfirm', { defaultValue: '放弃本次专注？' })}
                      aria-label={t('pomodoro.controls.abandonConfirm', { defaultValue: '放弃本次专注？' })}
                    >
                      {t('pomodoro.controls.abandonConfirmShort', { defaultValue: '放弃？' })}
                    </DsButton>
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      iconOnly
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        resetConfirmAbandon();
                      }}
                      className={cn('flex-shrink-0 rounded-full text-muted-foreground hover:text-foreground', docked && '!size-11')}
                      title={t('common:actions.cancel')}
                      aria-label={t('common:actions.cancel')}
                    >
                      <X size={controlIconSize} aria-hidden="true" />
                    </DsButton>
                  </span>
                ) : (
                  <button
                    type="button"
                    data-testid="pomodoro-pill-stop-btn"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={handleStop}
                    className={cn(controlButtonClass, 'text-foreground/85 hover:bg-destructive/10 hover:text-destructive')}
                    title={t('pomodoro.controls.stop')}
                    aria-label={t('pomodoro.controls.stop')}
                  >
                    <Square size={controlIconSize} weight="fill" aria-hidden="true" />
                  </button>
                )}
                {!docked && <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => { e.stopPropagation(); setImmersive(true); }}
                  className={cn(controlButtonClass, 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground')}
                  title={t('pomodoro.controls.immersive')}
                  aria-label={t('pomodoro.controls.immersive')}
                >
                  <ArrowsOut size={controlIconSize} />
                </button>}
                {/* ★ 3.2 弹出置顶小窗（仅桌面原生壳；WebUI 壳下不支持多窗口，隐藏该按钮） */}
                {!isTouchPrimary && !isWebUiShell() && (window as any).__TAURI_INTERNALS__ && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => { void handlePopOut(e); }}
                    className={cn(controlButtonClass, 'text-muted-foreground hover:bg-[var(--interactive-hover)] hover:text-foreground')}
                    title={t('pomodoro.controls.popOut')}
                    aria-label={t('pomodoro.controls.popOut')}
                  >
                    <PictureInPicture size={controlIconSize} />
                  </button>
                )}
              </span>
            </InlineRevealX>}
          </motion.div>
        )}
      </AnimatePresence>
  );

  return (
    <>
      <AnimatePresence>
        {isImmersive && (
          <ImmersiveFocusMode key="immersive" onClose={() => setImmersive(false)} />
        )}
      </AnimatePresence>
      {docked ? (showPill && createPortal(pill, dockTarget)) : pill}
    </>
  );
};

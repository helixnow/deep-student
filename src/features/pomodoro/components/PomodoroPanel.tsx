/**
 * PomodoroPanel - 嵌入 Todo 页面的番茄钟面板
 *
 * 视觉规则（设计系统白名单，本区所有改动必须遵守）：
 * - 按钮一律 DsButton（variant: primary/utility/ghost）；禁大号 rounded-full 圆形主按钮
 * - 颜色走语义 token：--primary/--success/--warning/--info/--destructive；扁平布局忌盒中盒
 * - 分隔用 divide-border/[0.08]；边框/分隔走 --shell-workspace-border / --shell-inspector-border
 * - 动效克制：ui-rise-in / 200ms 级过渡，尊重 prefers-reduced-motion
 * - 触控用 [@media(pointer:coarse)] 扩 hit area（≥44px）；等宽计时 font-mono tabular-nums
 * - 设置/统计不走浮层：桌面端在面板内内联展开（grid 0fr→1fr，200ms，
 *   参考 ComposerInlinePanel 金标准写法），移动端交给宿主页全屏子屏
 * - 设置表单复用 SnappySlider / Switch / SegmentedControl / Slider，不用原生 number/checkbox/select
 *
 * 移动端（isSmallScreen 或 coarse 指针）重排：大号等宽时间 + 单一主 CTA（≥44px）
 * + 次要操作收进「⋯」可折叠区域；正在进行的阶段操作始终可见。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setAndroidBackgroundCompletion } from '../androidBackgroundAlarm';
import { isAndroidMobileShell } from '@/utils/platform';
import {
  Play,
  Pause,
  Square,
  Brain,
  Coffee,
  ArrowsOut,
  SkipForward,
  Timer,
  Flame,
  Fire,
  GearSix,
  CheckCircle,
  SpeakerHigh,
  SpeakerSlash,
  ChartBar,
  DotsThree,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useIsKeyboardShown } from '@/hooks/useKeyboardHeight';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { Switch } from '@/components/ui/shad/Switch';
import { Slider } from '@/components/ui/shad/Slider';
import { SnappySlider } from '@/components/ui/SnappySlider';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { IconSwap } from '@/components/ui/IconSwap';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import { usePomodoroStore } from '../stores/usePomodoroStore';
import { usePomodoroTodayStats } from './usePomodoroStats';
import { noiseEngine, NOISE_TYPES, type NoiseType } from '../noiseEngine';
import { formatFocusDisplay, formatFocusTooltip, formatPomodoroPhase, MIN_FOCUS_SECONDS_FOR_CREDIT } from '../utils/focusDuration';
import { PomodoroStatsContent } from './PomodoroStatsPopover';
import { useFocusInterruption } from './useFocusInterruption';
import { clockLayout } from '../utils/clockLayout';
import { RollingTime } from './RollingTime';
import '../styles/pomodoro-panel.css';

/** 空闲态时长快捷预设（分钟）；内联自定义走设置区滑杆 */
const DURATION_PRESETS = [15, 25, 45, 60] as const;

/** 延长阶段 chips：+1min / +5min（休息阶段常显；专注倒计时临近结束时显示） */
const ExtendChips: React.FC<{
  onExtend: (seconds: number) => void;
  available: boolean;
  /** 触控友好尺寸（≥44px hit area） */
  touch?: boolean;
  className?: string;
}> = ({ onExtend, available, touch = false, className }) => {
  const { t } = useTranslation('todo');
  return (
    <>
      {[1, 5].map((minutes) => (
        <DsButton
          key={minutes}
          variant="utility"
          size="sm"
          disabled={!available}
          aria-hidden={!available}
          onClick={() => onExtend(minutes * 60)}
          title={t('pomodoro.controls.extendTitle', { count: minutes })}
          aria-label={t('pomodoro.controls.extendTitle', { count: minutes })}
          className={cn(
            'gap-0 !rounded-full !px-2.5 text-xs font-medium tabular-nums transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100',
            touch ? 'flex-shrink-0 !px-3 text-sm' : 'h-6',
            !available && 'invisible',
            className,
          )}
        >
          {t('pomodoro.controls.extendMinutes', { count: minutes })}
        </DsButton>
      ))}
    </>
  );
};

// ============================================================================
// 紧凑 hero 环 —— 桌面行内布局用的 44px SVG 进度环（阶段语义色 + 中心模式图标）
// ============================================================================

const HERO_RING_SIZE = 44;
const HERO_RING_STROKE = 3.5;
const HERO_RING_RADIUS = (HERO_RING_SIZE - HERO_RING_STROKE) / 2;
const HERO_RING_CIRCUMFERENCE = 2 * Math.PI * HERO_RING_RADIUS;

const HeroRing: React.FC<{
  /** 0–1 */
  progress: number;
  /** 阶段语义色（hsl(var(--primary)) 等） */
  accent: string;
  paused: boolean;
  idle: boolean;
  /** 阶段切换时重挂进度弧，避免 dashoffset 跨模式反向长扫 */
  arcKey: string;
  children: React.ReactNode;
}> = ({ progress, accent, paused, idle, arcKey, children }) => {
  const clamped = Math.min(1, Math.max(0, progress));
  const offset = HERO_RING_CIRCUMFERENCE * (1 - clamped);
  return (
    <div
      className="relative flex-shrink-0"
      style={{ width: HERO_RING_SIZE, height: HERO_RING_SIZE }}
      aria-hidden="true"
    >
      <svg
        viewBox={`0 0 ${HERO_RING_SIZE} ${HERO_RING_SIZE}`}
        className="h-full w-full -rotate-90"
        focusable="false"
      >
        <circle
          cx={HERO_RING_SIZE / 2}
          cy={HERO_RING_SIZE / 2}
          r={HERO_RING_RADIUS}
          fill="none"
          stroke="var(--shell-workspace-border)"
          strokeWidth={HERO_RING_STROKE}
        />
        <circle
          key={arcKey}
          cx={HERO_RING_SIZE / 2}
          cy={HERO_RING_SIZE / 2}
          r={HERO_RING_RADIUS}
          fill="none"
          stroke={accent}
          strokeWidth={HERO_RING_STROKE}
          strokeLinecap="round"
          strokeDasharray={HERO_RING_CIRCUMFERENCE}
          strokeDashoffset={offset}
          className={cn(
            '[transition:stroke-dashoffset_1000ms_linear,stroke_200ms_cubic-bezier(0.22,1,0.36,1),opacity_200ms_cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
            paused && 'opacity-50',
            idle && 'opacity-0',
          )}
        />
      </svg>
      {/* 中心模式图标（随阶段语义色，150ms 微交互过渡） */}
      <span
        className="absolute inset-0 flex items-center justify-center transition-colors duration-150 ease-standard motion-reduce:transition-none"
        style={{ color: idle ? 'hsl(var(--muted-foreground))' : accent }}
      >
        {children}
      </span>
    </div>
  );
};

// ============================================================================
// PomodoroSettingsContent — 时长/间隔/自动开始设置（内容主体）
// 桌面端由面板内内联展开区承载；移动端由 Todo 页 inline 子屏承载
// size='md' 用于移动端子屏：行高/控件放大到触控友好尺寸
// ============================================================================

type SettingsRowSize = 'sm' | 'md';

/** 分区标题：12px muted（不加 uppercase / 过宽字距，适配中文） */
const SettingsSection: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div>
    <div className="pb-1 text-xs font-medium text-muted-foreground">
      {label}
    </div>
    <div className="space-y-0.5">{children}</div>
  </div>
);

const SettingsSliderRow: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  /** 中间刻度（min/max 自动并入），双击滑轨回到 defaultValue */
  snapValues: number[];
  defaultValue: number;
  unit?: string;
  onChange: (v: number) => void;
  size?: SettingsRowSize;
}> = ({ label, value, min, max, snapValues, defaultValue, unit, onChange, size = 'sm' }) => (
  <SnappySlider
    label={label}
    values={[min, ...snapValues, max]}
    defaultValue={defaultValue}
    value={value}
    min={min}
    max={max}
    step={1}
    suffix={unit || undefined}
    snapping
    config={{ snappingThreshold: Math.max(1, Math.round((max - min) * 0.02)) }}
    onChange={onChange}
    className={cn(size === 'md' && 'py-1.5')}
  />
);

const SettingsToggleRow: React.FC<{
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  size?: SettingsRowSize;
}> = ({ label, checked, onChange, size = 'sm' }) => (
  <label
    className={cn(
      'flex cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-shell-control)] [@media(pointer:coarse)]:min-h-11',
      size === 'md' ? 'min-h-[2.75rem] py-1.5' : 'py-1',
    )}
  >
    <span className={cn('text-muted-foreground', size === 'md' ? 'text-sm' : 'text-xs')}>{label}</span>
    <Switch
      size={size === 'md' ? 'default' : 'sm'}
      checked={checked}
      onCheckedChange={onChange}
      aria-label={label}
    />
  </label>
);

export const PomodoroSettingsContent = React.memo(function PomodoroSettingsContent({
  size = 'sm',
}: { size?: SettingsRowSize }) {
  const { t } = useTranslation('todo');
  const phaseActive = usePomodoroStore((s) => s.mode !== 'idle');
  const settings = usePomodoroStore((s) => s.settings);
  const updateSettings = usePomodoroStore((s) => s.updateSettings);
  const noiseEnabled = usePomodoroStore((s) => s.noiseEnabled);

  const noiseAutoWithFocus = settings.noiseAutoWithFocus;
  const volumePct = Math.round(settings.noiseVolume * 100);

  return (
    <div className={cn('flex flex-col', size === 'md' ? 'gap-4' : 'gap-3')}>
      <SettingsSection label={t('pomodoro.settings.sections.duration')}>
        {phaseActive && (
          <p
            data-testid="pomodoro-settings-next-round-hint"
            className="mb-1 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
          >
            {t('pomodoro.settings.appliesNextRound', {
              defaultValue: '当前阶段进行中，时长调整将在下一轮生效',
            })}
          </p>
        )}
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.workDuration')}
          value={Math.round(settings.workDuration / 60)}
          min={1}
          max={120}
          snapValues={[15, 25, 45, 60, 90]}
          defaultValue={25}
          unit={t('pomodoro.settings.minutesUnit')}
          onChange={(v) => updateSettings({ workDuration: v * 60 })}
        />
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.shortBreak')}
          value={Math.round(settings.shortBreak / 60)}
          min={1}
          max={60}
          snapValues={[5, 10, 15, 30]}
          defaultValue={5}
          unit={t('pomodoro.settings.minutesUnit')}
          onChange={(v) => updateSettings({ shortBreak: v * 60 })}
        />
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.longBreak')}
          value={Math.round(settings.longBreak / 60)}
          min={1}
          max={90}
          snapValues={[10, 15, 20, 30, 45]}
          defaultValue={15}
          unit={t('pomodoro.settings.minutesUnit')}
          onChange={(v) => updateSettings({ longBreak: v * 60 })}
        />
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.longBreakInterval')}
          value={settings.longBreakInterval}
          min={1}
          max={12}
          snapValues={[2, 4, 6, 8]}
          defaultValue={4}
          unit={t('pomodoro.settings.pomodorosUnit')}
          onChange={(v) => updateSettings({ longBreakInterval: v })}
        />
      </SettingsSection>

      <SettingsSection label={t('pomodoro.settings.sections.automation')}>
        <SettingsToggleRow
          size={size}
          label={t('pomodoro.settings.autoStartBreaks')}
          checked={settings.autoStartBreaks}
          onChange={(v) => updateSettings({ autoStartBreaks: v })}
        />
        <SettingsToggleRow
          size={size}
          label={t('pomodoro.settings.autoStartWork')}
          checked={settings.autoStartWork}
          onChange={(v) => updateSettings({ autoStartWork: v })}
        />
      </SettingsSection>

      <SettingsSection label={t('pomodoro.settings.sections.focus')}>
        <SettingsToggleRow
          size={size}
          label={t('pomodoro.settings.strictMode')}
          checked={settings.strictMode}
          onChange={(v) => updateSettings({ strictMode: v })}
        />
        <SettingsToggleRow
          size={size}
          label={t('pomodoro.settings.countUp')}
          checked={settings.countUp}
          onChange={(v) => updateSettings({ countUp: v })}
        />
        {isAndroidMobileShell() && (
          <SettingsToggleRow
            size={size}
            label={t('pomodoro.settings.androidBackgroundCompletion')}
            checked={settings.androidBackgroundCompletion}
            onChange={setAndroidBackgroundCompletion}
          />
        )}
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.endReminder')}
          value={Math.round(settings.endReminderSeconds / 60)}
          min={0}
          max={10}
          snapValues={[1, 2, 3, 5]}
          defaultValue={2}
          unit={t('pomodoro.settings.minutesUnit')}
          onChange={(v) => updateSettings({ endReminderSeconds: v * 60 })}
        />
      </SettingsSection>

      <SettingsSection label={t('pomodoro.settings.sections.goal')}>
        <SettingsSliderRow
          size={size}
          label={t('pomodoro.settings.dailyGoal')}
          value={settings.dailyGoal}
          min={0}
          max={99}
          snapValues={[4, 8, 12, 16, 25, 50]}
          defaultValue={8}
          unit={t('pomodoro.settings.pomodorosUnit')}
          onChange={(v) => updateSettings({ dailyGoal: v })}
        />
      </SettingsSection>

      <SettingsSection label={t('pomodoro.settings.sections.sound')}>
        <SettingsToggleRow
          size={size}
          label={t('pomodoro.settings.noiseAutoWithFocus')}
          checked={noiseAutoWithFocus}
          onChange={(v) => updateSettings({ noiseAutoWithFocus: v })}
        />
        <div className={cn(size === 'md' ? 'py-1.5' : 'py-1')}>
          <SegmentedControl<NoiseType>
            ariaLabel={t('pomodoro.settings.noiseType')}
            size="compact"
            value={settings.noiseType}
            onValueChange={(type) => {
              updateSettings({ noiseType: type });
              noiseEngine.setType(type);
            }}
            className="w-full"
            itemClassName="min-w-0 flex-1 px-1 [@media(pointer:coarse)]:!min-h-11"
            options={NOISE_TYPES.map((type) => ({
              value: type,
              label: (
                <span className="min-w-0 truncate">{t(`pomodoro.noise.${type}`)}</span>
              ),
              ariaLabel: t(`pomodoro.noise.${type}`),
            }))}
          />
        </div>
        <div
          className={cn(
            'flex items-center justify-between gap-3',
            size === 'md' ? 'min-h-[2.75rem] py-1.5' : 'py-1',
          )}
        >
          <span
            className={cn(
              'inline-flex items-center gap-1.5 text-muted-foreground',
              size === 'md' ? 'text-sm' : 'text-xs',
            )}
          >
            {t('pomodoro.settings.noiseVolume')}
            {/* 播放态指示：细微声波柱（reduced-motion 下静态） */}
            {noiseEnabled && (
              <span className="pomodoro-noise-eq" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            <Slider
              className={cn('shrink-0', size === 'md' ? 'w-40' : 'w-28')}
              value={[volumePct]}
              min={0}
              max={100}
              step={5}
              onValueChange={([v]) => {
                const volume = (v ?? 0) / 100;
                updateSettings({ noiseVolume: volume });
                noiseEngine.setVolume(volume);
              }}
              aria-label={t('pomodoro.settings.noiseVolume')}
            />
            <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">
              {volumePct}%
            </span>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
});

interface ModeInfo {
  label: string;
  icon: React.ReactNode;
  colorClass: string;
  progressClass: string;
}

interface PomodoroPanelProps {
  /**
   * 移动端：外部承载「设置」inline 子屏时传入。
   * 提供后设置按钮不再弹锚定弹层，而是交给宿主页面全屏展示。
   */
  onOpenSettingsSubView?: () => void;
  /** 移动端：外部承载「统计」inline 子屏时传入（同上） */
  onOpenStatsSubView?: () => void;
}

export const PomodoroPanel: React.FC<PomodoroPanelProps> = ({
  onOpenSettingsSubView,
  onOpenStatsSubView,
}) => {
  const { t } = useTranslation('todo');
  const {
    mode,
    status,
    timeLeft,
    currentTaskTitle,
    settings,
    completedPomodorosToday,
    sessionCountUp,
    sessionDuration,
    phaseExtraSeconds,
    streakDays,
    noiseEnabled,
    setNoiseEnabled,
    isImmersive,
    start,
    pause,
    resume,
    skipBreak,
    extendPhase,
    completeCurrentSession,
    finishWorkEarly,
    updateSettings,
    setImmersive,
  } = usePomodoroStore();

  const todayStats = usePomodoroTodayStats();

  // 内联展开区（设置/统计）：inlinePanel 为目标态，renderedPanel 让内容在
  // 0fr 收起过渡（200ms）期间保持挂载，过渡结束后再卸载
  type InlinePanelKind = 'settings' | 'stats';
  const [inlinePanel, setInlinePanel] = useState<InlinePanelKind | null>(null);
  const [renderedPanel, setRenderedPanel] = useState<InlinePanelKind | null>(null);
  const panelRootRef = useRef<HTMLDivElement>(null);
  const statsTrigger = useRef<HTMLButtonElement>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const closeInlinePanel = useCallback(() => {
    const trigger = inlinePanel === 'stats' ? statsTrigger.current : settingsTrigger.current;
    (trigger ?? panelRootRef.current)?.focus({ preventScroll: true });
    setInlinePanel(null);
  }, [inlinePanel]);

  const toggleInlinePanel = useCallback((kind: InlinePanelKind) => {
    setInlinePanel((cur) => {
      const next = cur === kind ? null : kind;
      if (next) setRenderedPanel(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (inlinePanel !== null || renderedPanel === null) return;
    const id = window.setTimeout(() => setRenderedPanel(null), 240);
    return () => window.clearTimeout(id);
  }, [inlinePanel, renderedPanel]);

  useEventRegistry(
    inlinePanel !== null
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (event: Event) => {
              const e = event as KeyboardEvent;
              if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
              const root = panelRootRef.current;
              if (!root || !root.isConnected || root.getClientRects().length === 0) return;
              if (typeof window.getComputedStyle === 'function') {
                const style = window.getComputedStyle(root);
                if (style.visibility === 'hidden' || style.display === 'none') return;
              }
              const wbWindow = root.closest<HTMLElement>('[data-wb-window]');
              if (wbWindow && !wbWindow.hasAttribute('data-focused')) return;
              const target = e.target instanceof Element ? e.target : null;
              if (
                target?.closest(
                  'dialog, [role="menu"], [role="listbox"], [role="dialog"]:not([data-wb-window]), [role="alertdialog"]',
                )
              ) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              closeInlinePanel();
            },
          },
        ]
      : [],
    [inlinePanel, closeInlinePanel],
  );

  // 移动端布局：小屏或触屏主输入设备时重排（大号时间 + 单主 CTA + 「⋯」次要操作）
  const { isSmallScreen } = useBreakpoint();
  const isTouchPrimary = useMediaQuery('(pointer: coarse)');
  const isMobile = isSmallScreen || isTouchPrimary;
  const keyboardShown = useIsKeyboardShown();
  // 「⋯」仅展开辅助工具和统计，不影响当前阶段的控制按钮
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const toggleNoise = useCallback(() => {
    setNoiseEnabled(!noiseEnabled);
  }, [noiseEnabled, setNoiseEnabled]);

  const formatTime = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
  };

  const visiblePomodoroWindowId = useWindowStore((s) => {
    const win = Object.values(s.windows).find(
      (w) => !w.minimized && w.typeId === 'pomodoro',
    );
    return win?.id ?? null;
  });

  const formatMinutes = (s: number) => formatFocusDisplay(s, t, 'pomodoro.stats');

  /** 按钮因阶段切换卸载后若焦点掉回 body，收回到面板根节点以保持 Space/B/M 连贯可用 */
  const keepPanelFocusAlive = useCallback(() => {
    requestAnimationFrame(() => {
      if (typeof document !== 'undefined' && document.activeElement === document.body) {
        panelRootRef.current?.focus({ preventScroll: true });
      }
    });
  }, []);

  const handleTogglePlay = useCallback(() => {
    if (mode === 'idle') {
      start();
    } else if (status === 'running') {
      pause();
    } else {
      resume();
    }
    keepPanelFocusAlive();
  }, [mode, status, start, pause, resume, keepPanelFocusAlive]);

  const handleSkipBreak = useCallback(() => {
    skipBreak();
    keepPanelFocusAlive();
  }, [skipBreak, keepPanelFocusAlive]);

  // 正计时阶段：会话锁定的计时模式优先；旧持久化会话无该字段时回退设置
  //（严格真值判断会让旧数据下「完成」按钮消失）
  const isCountUpWork = mode === 'work' && (sessionCountUp ?? settings.countUp);
  const countUpReadout = mode === 'idle' ? settings.countUp : isCountUpWork;

  const totalDuration = (() => {
    const base = (() => {
      switch (mode) {
        case 'work':
          return sessionDuration ?? settings.workDuration;
        case 'short_break':
          return sessionDuration ?? settings.shortBreak;
        case 'long_break':
          return sessionDuration ?? settings.longBreak;
        default:
          return settings.workDuration;
      }
    })();
    // 倒计时阶段的计划总时长含 extendPhase 加时（进度环分母同步伸长）
    return mode !== 'idle' && !isCountUpWork ? base + phaseExtraSeconds : base;
  })();
  const elapsedWorkSeconds =
    mode === 'work' ? (isCountUpWork ? timeLeft : Math.max(0, totalDuration - timeLeft)) : 0;

  const isShortFocusPreview = mode === 'work' && elapsedWorkSeconds < MIN_FOCUS_SECONDS_FOR_CREDIT;
  const finishLabel = isShortFocusPreview
    ? t('pomodoro.controls.finishEarlyShort')
    : t('pomodoro.controls.finishEarly', { defaultValue: '提前完成并记录' });
  const finishHint = isShortFocusPreview
    ? t('pomodoro.controls.finishEarlyShortHint')
    : t('pomodoro.controls.eligibleHint', { time: formatTime(elapsedWorkSeconds) });

  const { pending, finishGuard, begin, cancel: cancelStopConfirm, confirm } = useFocusInterruption(elapsedWorkSeconds, () => {
    showGlobalNotification('info', t('pomodoro.notifications.stopped', { defaultValue: '已停止当前番茄钟' }));
    keepPanelFocusAlive();
  }, !isImmersive);
  const confirmingStop = !!pending;
  const handleFinish = () => {
    if (confirmingStop) return;
    if (isShortFocusPreview) begin();
    else if (isCountUpWork) completeCurrentSession();
    else finishWorkEarly();
  };

  const progress =
    mode === 'idle'
      ? 0
      : isCountUpWork
        ? Math.min(1, timeLeft / totalDuration)
        : 1 - timeLeft / totalDuration;

  // 严格模式下专注阶段隐藏暂停（store 同样拦截，双保险）
  const pauseLocked = settings.strictMode && mode === 'work' && status === 'running';

  // ==== 键盘快捷键（面板内任意位置聚焦或点击后生效；沉浸模式有自己的处理器）====
  // Space = 开始/暂停/继续；B = 跳过休息；M = 环境音开关。
  // 挂在带 tabIndex={-1} 的面板根节点合成事件上：既不全局抢走待办列表 j/k 行的 Space，
  // 又保证点击计时环/空白区域后焦点落在面板内，空格启停随时响应。
  const handlePanelKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isImmersive) return;
      if (confirmingStop && e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.stopPropagation();
        cancelStopConfirm();
        return;
      }
      if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLElement) {
        if (target.isContentEditable || target.closest('[data-pomodoro-details]')) return;
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        // 焦点在按钮或 ARIA 控件上时空格归原生控件交互，避免重复触发
        if (
          e.key === ' ' &&
          target.closest('button, [role="slider"], [role="switch"], [role="checkbox"], [role="radio"]')
        ) {
          return;
        }
      }

      const s = usePomodoroStore.getState();
      if (e.key === ' ') {
        e.preventDefault();
        if (s.mode === 'idle') {
          s.start();
        } else if (s.status === 'running') {
          s.pause(); // 严格模式下 store 内部拦截，无副作用
        } else {
          s.resume();
        }
        keepPanelFocusAlive();
      } else if (e.key === 'b' || e.key === 'B') {
        if (s.mode === 'short_break' || s.mode === 'long_break') {
          e.preventDefault();
          s.skipBreak();
          keepPanelFocusAlive();
        }
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        s.setNoiseEnabled(!s.noiseEnabled);
      }
    },
    [isImmersive, keepPanelFocusAlive, confirmingStop, cancelStopConfirm],
  );

  const getModeInfo = (): ModeInfo => {
    const label = formatPomodoroPhase(mode, status, t);
    switch (mode) {
      case 'work':
        return {
          label,
          icon: <Brain size={14} />,
          colorClass: 'text-primary',
          progressClass: 'bg-primary',
        };
      case 'short_break':
        return {
          label,
          icon: <Coffee size={14} />,
          colorClass: 'text-[color:hsl(var(--success))]',
          progressClass: 'bg-[color:hsl(var(--success))]',
        };
      case 'long_break':
        return {
          label,
          icon: <Coffee size={14} />,
          colorClass: 'text-[color:hsl(var(--info))]',
          progressClass: 'bg-[color:hsl(var(--info))]',
        };
      default:
        return {
          label,
          icon: <Timer size={14} />,
          colorClass: 'text-muted-foreground',
          progressClass: 'bg-[color:var(--shell-workspace-border)]',
        };
    }
  };

  const modeInfo = getModeInfo();
  const isRunning = status === 'running';

  // 阶段语义色（work=primary / short_break=success / long_break=info），
  // 供 hero 环 stroke 等需要具体色值的地方消费
  const modeAccent = (() => {
    switch (mode) {
      case 'work':
        return 'hsl(var(--primary))';
      case 'short_break':
        return 'hsl(var(--success))';
      case 'long_break':
        return 'hsl(var(--info))';
      default:
        return 'hsl(var(--muted-foreground))';
    }
  })();

  // 延长阶段 chips：休息阶段常显；专注倒计时剩余 <2min 时也给一次「再来一分钟」的机会
  const isBreakMode = mode === 'short_break' || mode === 'long_break';
  const reserveExtension = isBreakMode || (mode === 'work' && !isCountUpWork);
  const showExtendChips =
    isBreakMode || (mode === 'work' && !isCountUpWork && timeLeft > 0 && timeLeft <= 120);

  // 每日目标进度（后端统计优先，store 计数兜底）
  const todayCount = todayStats?.completedCount ?? completedPomodorosToday;
  const goalReached = settings.dailyGoal > 0 && todayCount >= settings.dailyGoal;

  // 严格模式徽章说明：触屏无 hover（Tooltip 不可达），tap 徽章切换内联提示行
  const [showStrictHint, setShowStrictHint] = useState(false);

  const statsLabel = t('pomodoro.statsPopover.title');
  const settingsLabel = t('pomodoro.settings.title');

  // 统计/设置入口在桌面控制行与移动横滑区共用；
  // 宿主页提供 inline 子屏回调时直开子屏，否则切换面板内内联展开区（禁浮层承载主内容）
  const renderStatsControl = (btnClass: string, iconSize: number) => (
    <DsButton
      ref={statsTrigger}
      variant="ghost"
      size="icon"
      iconOnly
      onClick={onOpenStatsSubView ?? (() => toggleInlinePanel('stats'))}
      title={statsLabel}
      aria-label={statsLabel}
      aria-expanded={onOpenStatsSubView ? undefined : inlinePanel === 'stats'}
      className={cn(btnClass, !onOpenStatsSubView && inlinePanel === 'stats' && 'text-primary')}
    >
      <ChartBar size={iconSize} />
    </DsButton>
  );

  const renderSettingsControl = (btnClass: string, iconSize: number) => (
    <DsButton
      ref={settingsTrigger}
      variant="ghost"
      size="icon"
      iconOnly
      onClick={onOpenSettingsSubView ?? (() => toggleInlinePanel('settings'))}
      title={settingsLabel}
      aria-label={settingsLabel}
      aria-expanded={onOpenSettingsSubView ? undefined : inlinePanel === 'settings'}
      className={cn(
        btnClass,
        !onOpenSettingsSubView && inlinePanel === 'settings' && 'text-primary',
      )}
    >
      <GearSix size={iconSize} />
    </DsButton>
  );

  // ===== 内联展开区（设置/统计）——grid 0fr→1fr 200ms（ComposerInlinePanel 金标准） =====
  const inlinePanelTitle = renderedPanel === 'settings' ? settingsLabel : statsLabel;
  const inlineExpandArea = (
    <div
      className={cn(
        'grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[grid-template-rows]',
        'motion-reduce:transition-none',
        inlinePanel !== null && inlinePanel === renderedPanel
          ? 'grid-rows-[1fr] opacity-100'
          : 'grid-rows-[0fr] opacity-0',
      )}
    >
      {/* 0fr→1fr 动画要求直接子元素 min-h-0 + overflow-hidden 才能被裁切 */}
      <div className="min-h-0 overflow-hidden">
        {renderedPanel && (
          <div
            role="region"
            data-pomodoro-details={renderedPanel}
            {...(!inlinePanel ? { inert: '', 'aria-hidden': true } : {})}
            aria-label={inlinePanelTitle}
            className="border-b border-[color:var(--shell-workspace-border)] px-4 pb-3 pt-2.5 sm:px-6"
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if ((e.target as Element).closest('dialog, [role="menu"], [role="listbox"], [role="alertdialog"], [role="dialog"]:not([data-wb-window])')) return;
              e.preventDefault();
              e.stopPropagation();
              closeInlinePanel();
            }}
          >
            <div className="mb-2 flex items-center gap-2">
              {renderedPanel === 'settings' ? (
                <GearSix size={16} weight="bold" className="shrink-0 text-foreground" aria-hidden="true" />
              ) : (
                <ChartBar size={16} weight="bold" className="shrink-0 text-foreground" aria-hidden="true" />
              )}
              <span className="text-ui font-semibold text-foreground">{inlinePanelTitle}</span>
              {isMobile && (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={closeInlinePanel}
                  title={t('close', { ns: 'common' })}
                  aria-label={t('close', { ns: 'common' })}
                  // 视觉保持 24px；coarse 触屏用伪元素 -inset-2.5 扩成 44px 触控目标（24 + 2×10）
                  className="relative ml-auto !h-6 !w-6 transition-colors duration-150 ease-standard after:absolute after:content-[''] [@media(pointer:coarse)]:after:-inset-2.5"
                >
                  <X size={14} />
                </DsButton>
              )}
            </div>
            <div className="-mr-1 max-h-[min(48vh,420px)] min-h-0 overflow-y-auto overscroll-contain pr-1">
              {renderedPanel === 'settings' ? (
                <div className="mx-auto max-w-xl">
                  <PomodoroSettingsContent />
                </div>
              ) : (
                <div className="mx-auto max-w-xl">
                  <PomodoroStatsContent showTitle={false} />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  /** 移动横滑区次要按钮统一 44px 触控标准 + 按压阻尼 */
  const mobileIconBtnClass =
    '!h-11 !w-11 flex-shrink-0 transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100';
  const desktopIconBtnClass =
    '!h-7 !w-7 transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100';

  const panelSurfaceClass = (() => {
    switch (mode) {
      case 'work':
        return 'border-t border-[color:hsl(var(--primary))]/20 bg-[color:hsl(var(--primary))]/[0.025]';
      case 'short_break':
        return 'border-t border-[color:hsl(var(--success))]/25 bg-[color:hsl(var(--success))]/[0.035]';
      case 'long_break':
        return 'border-t border-[color:hsl(var(--info))]/25 bg-[color:hsl(var(--info))]/[0.035]';
      default:
        return 'border-t border-[color:var(--shell-workspace-border)] bg-transparent';
    }
  })();

  const ctaAccentClass = !isRunning
    ? mode === 'short_break'
      ? '!border-[color:hsl(var(--success))]/35 !bg-[color:hsl(var(--success))]/10 !text-[color:hsl(var(--success))] hover:!bg-[color:hsl(var(--success))]/15'
      : mode === 'long_break'
        ? '!border-[color:hsl(var(--info))]/35 !bg-[color:hsl(var(--info))]/10 !text-[color:hsl(var(--info))] hover:!bg-[color:hsl(var(--info))]/15'
        : '!border-primary/30 !bg-primary/10 !text-primary hover:!bg-primary/15'
    : '';

  // ==== 停止 / 放弃确认（内联二次确认，随处复用）====
  const abandonConfirmLabel = t('pomodoro.controls.abandonConfirm');
  const abandonLabel = pending === 'rest' ? t('pomodoro.controls.interruptForBreak') : t('pomodoro.controls.abandon');
  const renderStopControl = (touch: boolean) => {
    if (mode === 'idle') return null;
    if (confirmingStop) {
      return (
        <span
          className="ui-rise-in motion-reduce:animate-none inline-flex max-w-full flex-wrap items-center gap-1"
          role="group"
          aria-label={abandonConfirmLabel}
        >
          <span
            className={cn(
              'font-medium text-[color:hsl(var(--destructive))]',
              touch ? 'w-full text-sm tabular-nums' : 'pl-1 text-xs',
            )}
          >
            {t('pomodoro.controls.stopProgress', { time: formatTime(elapsedWorkSeconds) })}
          </span>
          <DsButton
            type="button"
            variant="danger"
            size="sm"
            data-testid="pomodoro-stop-confirm-btn"
            onClick={confirm}
            title={abandonLabel}
            aria-label={abandonLabel}
            className={cn(
              '!px-2.5 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100',
              touch ? 'flex-shrink-0 text-sm' : 'h-7',
            )}
          >
            {abandonLabel}
          </DsButton>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            autoFocus
            onClick={cancelStopConfirm}
            className={cn(
              '!px-2 text-xs transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100',
              touch ? 'flex-shrink-0 text-sm' : 'h-7',
            )}
          >
            {t('common:actions.cancel')}
          </DsButton>
        </span>
      );
    }
    return (
      <DsButton
        type="button"
        variant="utility"
        size="sm"
        data-testid="pomodoro-stop-btn"
        onClick={() => begin()}
        title={t('pomodoro.controls.stop')}
        aria-label={t('pomodoro.controls.stop')}
        className={cn(
          'flex-shrink-0 gap-1.5 whitespace-nowrap text-xs font-medium !border-border/75 !bg-background/90 !text-foreground transition-[transform,background-color,border-color,color] duration-150 ease-standard hover:!border-[color:hsl(var(--destructive))]/50 hover:!bg-[color:hsl(var(--destructive))]/10 hover:!text-[color:hsl(var(--destructive))] active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100',
          touch ? '!px-1 text-sm' : 'h-7 !px-2.5',
        )}
      >
        {(!touch || isBreakMode) && <Square size={touch ? 14 : 12} weight="fill" aria-hidden="true" className="shrink-0" />}
        <span>{t('pomodoro.controls.stop')}</span>
      </DsButton>
    );
  };

  // ==== 空闲态时长快捷预设胶囊（点选即改工作时长；内联自定义走设置滑杆）====
  const workMinutes = Math.round(settings.workDuration / 60);
  const renderDurationPresets = (touch: boolean) =>
    mode === 'idle' && !settings.countUp ? (
      <span
        className="inline-flex min-w-0 flex-wrap items-center gap-1"
        role="group"
        aria-label={t('pomodoro.presets.label')}
      >
        {DURATION_PRESETS.map((minutes) => (
          <DsButton
            key={minutes}
            variant="ghost"
            size="sm"
            onClick={() => updateSettings({ workDuration: minutes * 60 })}
            title={t('pomodoro.presets.setTitle', { count: minutes })}
            aria-label={t('pomodoro.presets.setTitle', { count: minutes })}
            aria-pressed={workMinutes === minutes}
            className={cn(
              'gap-0 !rounded-full !px-2.5 font-mono text-xs tabular-nums transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100',
              touch ? 'h-11 flex-shrink-0 !px-3' : 'h-6',
              workMinutes === minutes
                ? '!border-primary/30 !bg-primary/12 font-semibold !text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {minutes}
          </DsButton>
        ))}
        <span className="text-2xs text-muted-foreground/60">{t('pomodoro.settings.minutesUnit')}</span>
      </span>
    ) : null;

  // ==== 环境音快速调节行：播放中内联展开（音色 + 音量），关掉即收起 ====
  // 收起后延迟卸载内容：0fr 收起态下控件虽不可见但仍可被 Tab 聚焦
  //（pointer-events-none 拦不住键盘），过渡走完再摘掉，消除隐形 tab 停靠点
  const [noiseRowRendered, setNoiseRowRendered] = useState(noiseEnabled);
  useEffect(() => {
    if (noiseEnabled) {
      setNoiseRowRendered(true);
      return undefined;
    }
    const id = window.setTimeout(() => setNoiseRowRendered(false), 240);
    return () => window.clearTimeout(id);
  }, [noiseEnabled]);

  const noiseQuickRow = (
    <div
      aria-hidden={!noiseEnabled}
      className={cn(
        'grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
        noiseEnabled ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0',
      )}
    >
      <div className="min-h-0 overflow-hidden">
        {noiseRowRendered && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pb-1.5 pt-0.5 sm:px-6">
          <SegmentedControl<NoiseType>
            ariaLabel={t('pomodoro.settings.noiseType')}
            size="compact"
            value={settings.noiseType}
            onValueChange={(type) => updateSettings({ noiseType: type })}
            itemClassName="min-w-0 px-2 [@media(pointer:coarse)]:!min-h-11"
            options={NOISE_TYPES.map((type) => ({
              value: type,
              label: <span className="min-w-0 truncate text-xs">{t(`pomodoro.noise.${type}`)}</span>,
              ariaLabel: t(`pomodoro.noise.${type}`),
            }))}
          />
          <span className="flex min-w-[8rem] flex-1 items-center gap-2">
            <Slider
              className="max-w-[10rem] flex-1"
              value={[Math.round(settings.noiseVolume * 100)]}
              min={0}
              max={100}
              step={5}
              onValueChange={([v]) => updateSettings({ noiseVolume: (v ?? 0) / 100 })}
              aria-label={t('pomodoro.settings.noiseVolume')}
            />
            <span className="w-8 text-right font-mono text-2xs tabular-nums text-muted-foreground">
              {Math.round(settings.noiseVolume * 100)}%
            </span>
          </span>
        </div>
        )}
      </div>
    </div>
  );

  if (visiblePomodoroWindowId && mode !== 'idle') {
    return (
      <div
        ref={panelRootRef}
        tabIndex={-1}
        data-pomodoro-mode={mode}
        data-testid="pomodoro-panel-host-bridge"
        className="pomodoro-panel-root flex flex-wrap flex-shrink-0 items-center justify-between gap-1.5 min-w-0 border-t border-[color:var(--shell-workspace-border)] bg-[var(--surface-panel)]/75 px-3 sm:px-4 py-2 text-xs pb-[var(--mobile-safe-area-bottom,0px)]"
      >
        <div className="flex min-w-0 flex-1 basis-[9rem] items-center gap-2 text-muted-foreground">
          <Timer size={14} className="flex-shrink-0 text-primary" aria-hidden="true" />
          <span className="min-w-0 truncate font-medium text-foreground">
            {t('pomodoro.hostBridge.runningInWindow', {
              defaultValue: '番茄钟正在独立窗口中运行',
            })}
          </span>
          <span className="flex-shrink-0 font-mono tabular-nums text-primary" style={clockLayout(totalDuration, countUpReadout)}>{formatTime(timeLeft)}</span>
        </div>
        <div className="flex flex-shrink-0 items-center gap-1.5 min-w-0 max-w-full">
          <DsButton
            variant="utility"
            size="sm"
            data-testid="pomodoro-panel-focus-window"
            onClick={() => useWindowStore.getState().focusWindow(visiblePomodoroWindowId)}
            className="h-7 min-w-0 max-w-full !shrink overflow-hidden truncate px-2.5 text-xs"
          >
            <span className="min-w-0 truncate">
              {t('pomodoro.hostBridge.focusWindow', { defaultValue: '切换至番茄钟窗口' })}
            </span>
          </DsButton>
        </div>
      </div>
    );
  }

  const panelDetails = (
    <>
      {/* 内联展开区（设置/统计）：面板向上「长出」，不走浮层（宿主提供子屏时按钮直开子屏，此区不会被触发） */}
      {inlineExpandArea}
      {isMobile && (mode !== 'idle' || mobileMoreOpen) && (
        <div
          className="pomodoro-panel-inner flex min-w-0 flex-col gap-1 px-3 pt-1.5 sm:px-6"
          data-collapse-on-quick-add={
            keyboardShown && mode === 'work' && !isRunning && !mobileMoreOpen && !confirmingStop ? '' : undefined
          }
        >
          {currentTaskTitle && mode !== 'idle' && (
            <span
              data-testid="pomodoro-active-task-badge"
              className="block min-w-0 truncate text-sm text-muted-foreground"
              title={currentTaskTitle}
            >
              {currentTaskTitle}
            </span>
          )}
          {/* 细线进度条 */}
          {mode !== 'idle' && (
            <div className="ui-rise-in motion-reduce:animate-none h-1 overflow-hidden rounded-full bg-[color:var(--shell-workspace-border)]">
              <div
                className={cn(
                  'h-full rounded-full transition-[width,background-color] duration-1000 ease-linear motion-reduce:transition-none',
                  modeInfo.progressClass,
                )}
                style={{ width: `${progress * 100}%` }}
              />
            </div>
          )}

          <div
            data-testid="pomodoro-mobile-secondary-bar"
            className="ui-rise-in motion-reduce:animate-none flex flex-wrap items-center gap-1.5 min-w-0"
          >
            {renderDurationPresets(true)}
            {mode !== 'idle' && (
              <div className="pomodoro-phase-actions flex max-w-full grow flex-wrap items-center gap-1">
                {renderStopControl(true)}
                {mode === 'work' && !confirmingStop && (
                  <>
                    <DsButton
                      variant="utility"
                      size="sm"
                      {...finishGuard}
                      onClick={handleFinish}
                      title={finishHint}
                      aria-label={finishLabel}
                      className="grow !px-1 text-sm transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      <span className="pomodoro-fixed-finish"
                        data-alt={t(isShortFocusPreview ? 'pomodoro.controls.finishCompact' : 'pomodoro.controls.finishPreviewCompact')}>
                        <span>{t(isShortFocusPreview ? 'pomodoro.controls.finishPreviewCompact' : 'pomodoro.controls.finishCompact')}</span>
                      </span>
                    </DsButton>
                    <DsButton
                      type="button"
                      variant="utility"
                      size="sm"
                      onClick={() => begin('rest')}
                      disabled={confirmingStop}
                      title={t('pomodoro.controls.skipPhase', { defaultValue: '跳过到休息' })}
                      aria-label={t('pomodoro.controls.skipPhase', { defaultValue: '跳过到休息' })}
                      className="!border-border/75 !bg-background/90 !px-1 text-sm font-medium !text-foreground transition-[transform,background-color,border-color,color] duration-150 ease-standard hover:!bg-muted/80 active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      {t('pomodoro.controls.skipPhase')}
                    </DsButton>
                  </>
                )}
                {(mode === 'short_break' || mode === 'long_break') && (
                  <DsButton
                    type="button"
                    variant="utility"
                    size="sm"
                    data-testid="pomodoro-skip-break-btn"
                    onClick={handleSkipBreak}
                    title={t('pomodoro.controls.skipBreak')}
                    aria-label={t('pomodoro.controls.skipBreak')}
                    className="grow !border-border/75 !bg-background/90 !px-1.5 text-sm font-medium !text-foreground transition-[transform,background-color,border-color,color] duration-150 ease-standard hover:!bg-muted/80 active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
                  >
                    <SkipForward size={15} weight="fill" aria-hidden="true" className="shrink-0" />
                    {t('pomodoro.controls.skipBreak')}
                  </DsButton>
                )}
              </div>
            )}
            {/* 休息时常显，专注加时归入更多，剩余两分钟时不挤走待办。 */}
            {reserveExtension && (isBreakMode || mobileMoreOpen) && <ExtendChips touch onExtend={extendPhase} available={showExtendChips && !pending} />}
            {mobileMoreOpen && (
              <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5">
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={toggleNoise}
                  title={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
                  aria-label={noiseEnabled ? t('pomodoro.controls.noiseOff') : t('pomodoro.controls.noiseOn')}
                  className={cn(mobileIconBtnClass, noiseEnabled && 'text-primary')}
                >
                  <IconSwap
                    active={noiseEnabled}
                    a={<SpeakerSlash size={16} />}
                    b={<SpeakerHigh size={16} weight="fill" />}
                  />
                </DsButton>
                {mode !== 'idle' && (
                  <DsButton
                    variant="ghost"
                    size="icon"
                    iconOnly
                    onClick={() => setImmersive(true)}
                    title={t('pomodoro.controls.enterImmersive')}
                    aria-label={t('pomodoro.controls.enterImmersive')}
                    className={mobileIconBtnClass}
                  >
                    <ArrowsOut size={16} />
                  </DsButton>
                )}
                {renderStatsControl(mobileIconBtnClass, 16)}
                {renderSettingsControl(mobileIconBtnClass, 16)}
              </div>
            )}
          </div>
        </div>
      )}
      {!isMobile && (
      <div
        className={cn(
          'pomodoro-panel-bar flex flex-wrap items-center gap-1.5 sm:gap-x-3 sm:gap-y-1.5 min-w-0 px-3 sm:px-6',
          mode === 'idle' ? 'py-2' : 'py-2.5',
        )}
      >
        {/* 计时与状态：空闲态单行极简（无重复 44px 空环），运行态展示进度环与大号计时 */}
        <div className={cn(
          'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1',
          mode === 'idle' ? 'flex-[1_1_11rem]' : 'flex-[1_1_20rem]',
        )}>
          {mode !== 'idle' && (
            <HeroRing
              progress={progress}
              accent={modeAccent}
              paused={!isRunning}
              idle={false}
              arcKey={`${mode}-${isCountUpWork ? 'up' : 'down'}`}
            >
              {modeInfo.icon}
            </HeroRing>
          )}
          <span
            className={cn(
              'inline-flex flex-shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium transition-colors duration-150 ease-standard',
              modeInfo.colorClass,
            )}
          >
            {mode === 'idle' && modeInfo.icon}
            {modeInfo.label}
          </span>
          {currentTaskTitle && mode !== 'idle' && (
            <span
              data-testid="pomodoro-active-task-badge"
              className="study-shell-badge order-last min-w-0 max-w-full flex-[0_1_auto] truncate !border-0 !bg-transparent !px-0"
              title={currentTaskTitle}
            >
              <span className="min-w-0 truncate">{currentTaskTitle}</span>
            </span>
          )}
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            {/* 逐位滚动：每秒仅变化的数字位做 transform 过渡 */}
            <RollingTime
              text={formatTime(timeLeft)} plannedSeconds={totalDuration} countUp={countUpReadout}
              className={cn(
                'font-mono font-semibold tabular-nums transition-[color,opacity] duration-150 ease-standard',
                mode === 'idle'
                  ? 'text-sm text-foreground'
                  : 'text-lg text-foreground',
                mode !== 'idle' && !isRunning && 'opacity-60',
              )}
            />
            {mode !== 'idle' && !isCountUpWork && (
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                / {formatTime(totalDuration)}
              </span>
            )}
            {isCountUpWork && (
              <span className="text-xs text-muted-foreground">
                {t('pomodoro.countUpLabel')}
              </span>
            )}
            {/* 空闲态时长快捷预设 */}
            {renderDurationPresets(false)}
          </div>

          {/* 桌面空闲态：今日番茄计数并入单行，省去底部整条空状态行 */}
          {mode === 'idle' && (
            <span className="hidden items-center gap-1.5 font-mono text-xs tabular-nums text-muted-foreground md:inline-flex">
              <span aria-hidden="true" className="text-muted-foreground/35">·</span>
              <span
                data-testid="pomodoro-today-badge"
                className={cn(
                  'inline-flex items-center transition-colors duration-200 motion-reduce:transition-none',
                  goalReached
                    ? 'font-medium text-[color:hsl(var(--success))]'
                    : todayCount > 0
                      ? 'text-foreground/85'
                      : 'text-muted-foreground/75',
                )}
                title={
                  settings.dailyGoal > 0
                    ? goalReached
                      ? t('pomodoro.stats.goalReached')
                      : t('pomodoro.stats.goalProgress', {
                          done: todayCount,
                          goal: settings.dailyGoal,
                        })
                    : undefined
                }
              >
                <span>
                  {t('pomodoro.stats.todayLabel')}{' '}
                  <strong className="font-semibold text-current">
                    <span key={todayCount} className="pomodoro-num-roll">
                      {todayCount}
                    </span>
                    {settings.dailyGoal > 0 && (
                      <span className="font-normal opacity-75">/{settings.dailyGoal}</span>
                    )}
                  </strong>{' '}
                  {t('pomodoro.stats.pomodoroUnit')}
                </span>
              </span>
              {goalReached && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                  <span className="font-medium text-[color:hsl(var(--success))]">
                    {t('pomodoro.stats.goalReached')}
                  </span>
                </>
              )}
              {streakDays >= 2 && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                  <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
                    <Fire size={12} weight="fill" aria-hidden="true" className="text-[color:hsl(var(--warning))]" />
                    {t('pomodoro.stats.streak', { count: streakDays })}
                  </span>
                </>
              )}
              {todayStats && todayStats.totalFocusSeconds > 0 && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                  <span
                    title={formatFocusTooltip(todayStats.totalFocusSeconds, t, 'pomodoro.stats')}
                    data-focus-seconds={todayStats.totalFocusSeconds}
                  >
                    {t('pomodoro.stats.focusLabel')}{' '}
                    <strong className="font-medium text-foreground">
                      {formatMinutes(todayStats.totalFocusSeconds)}
                    </strong>
                  </span>
                </>
              )}
            </span>
          )}
        </div>

        {/* 控制按钮组 */}
        <div className="pomodoro-panel-controls flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
          {mode === 'idle' && !pauseLocked && (
            <span
              data-testid="pomodoro-space-hint"
              className="mr-1.5 hidden whitespace-nowrap font-mono text-2xs text-muted-foreground/50 xl:inline"
            >
              {t('pomodoro.controls.spaceShortcutHint')}
            </span>
          )}
          {renderStopControl(false)}

          {/* 专注中：支持提前完成并记录（倒计时/正计时通用）与跳过阶段 */}
          {mode === 'work' && (
            <>
              <DsButton
                variant="utility"
                size="sm"
                {...finishGuard}
                onClick={handleFinish}
                disabled={confirmingStop}
                title={finishHint}
                aria-label={finishLabel}
                className="h-7 min-w-0 max-w-full !shrink overflow-hidden truncate gap-1.5 !border-[color:hsl(var(--success))]/35 !bg-[color:hsl(var(--success))]/10 !px-2.5 text-xs !text-[color:hsl(var(--success))] transition-[transform,background-color,border-color,color] duration-150 ease-standard hover:!bg-[color:hsl(var(--success))]/15 active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
              >
                <CheckCircle size={14} className="shrink-0" />
                <span className="pomodoro-fixed-finish min-w-0 truncate"
                  data-alt={t(isShortFocusPreview ? 'pomodoro.controls.finishEarly' : 'pomodoro.controls.finishEarlyShort')}>
                  <span className="truncate">{finishLabel}</span>
                </span>
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => begin('rest')}
                disabled={confirmingStop}
                title={t('pomodoro.controls.skipPhase', { defaultValue: '跳过到休息' })}
                aria-label={t('pomodoro.controls.skipPhase', { defaultValue: '跳过到休息' })}
                className="h-7 min-w-0 max-w-full !shrink overflow-hidden truncate gap-1 !px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <SkipForward size={13} className="shrink-0" />
                <span className="min-w-0 truncate">{t('pomodoro.controls.skipPhase', { defaultValue: '跳过到休息' })}</span>
              </DsButton>
            </>
          )}

          {/* 严格模式专注中不可暂停 */}
          {!(pauseLocked && isRunning) && (
            <DsButton
              variant={mode === 'idle' || !isRunning ? 'primary' : 'utility'}
              size="sm"
              onClick={handleTogglePlay}
              title={isRunning ? t('pomodoro.controls.pauseSpace') : mode === 'idle' ? t('pomodoro.controls.startSpace') : t('pomodoro.controls.resumeSpace')}
              aria-label={isRunning ? t('pomodoro.controls.pause') : mode === 'idle' ? t('pomodoro.controls.startFocus') : t('pomodoro.controls.resume')}
              className={cn(
                'h-7 gap-1.5 !px-3 text-xs transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100',
                ctaAccentClass,
              )}
            >
              <IconSwap
                active={isRunning}
                a={<Play size={14} />}
                b={<Pause size={14} />}
              />
              <span>{isRunning ? t('pomodoro.controls.pause') : mode === 'idle' ? t('pomodoro.controls.start') : t('pomodoro.controls.resume')}</span>
            </DsButton>
          )}
          {pauseLocked && isRunning && !isCountUpWork && (
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowStrictHint((v) => !v)}
                  aria-expanded={showStrictHint}
                  className="h-7 !px-1.5 text-xs text-muted-foreground/60"
                >
                  {t('pomodoro.strictBadge')}
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="top">{t('pomodoro.strictHint')}</TooltipContent>
            </Tooltip>
          )}

          {(mode === 'short_break' || mode === 'long_break') && (
            <DsButton
              type="button"
              variant="utility"
              size="sm"
              data-testid="pomodoro-skip-break-btn"
              onClick={handleSkipBreak}
              title={t('pomodoro.controls.skipBreakKey')}
              aria-label={t('pomodoro.controls.skipBreak')}
              className="h-7 flex-shrink-0 gap-1.5 whitespace-nowrap !border-border/75 !bg-background/90 !px-2.5 text-xs font-medium !text-foreground transition-[transform,background-color,border-color,color] duration-150 ease-standard hover:!bg-muted/80 active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100"
            >
              <SkipForward size={13} weight="fill" aria-hidden="true" className="shrink-0" />
              <span>{t('pomodoro.controls.skipBreak')}</span>
            </DsButton>
          )}

          {/* 延长阶段：休息中常显；专注倒计时剩余 <2min 时也显示 */}
          {reserveExtension && <ExtendChips onExtend={extendPhase} available={showExtendChips && !pending} />}

          {/* 环境音开关（全局状态收敛在 store：noiseEnabled/setNoiseEnabled） */}
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={toggleNoise}
            title={noiseEnabled ? t('pomodoro.controls.noiseOffKey') : t('pomodoro.controls.noiseOnKey')}
            aria-label={noiseEnabled ? t('pomodoro.controls.noiseOffKey') : t('pomodoro.controls.noiseOnKey')}
            className={cn(
              desktopIconBtnClass,
              noiseEnabled && 'text-primary',
            )}
          >
            <IconSwap
              active={noiseEnabled}
              a={<SpeakerSlash size={14} />}
              b={<SpeakerHigh size={14} weight="fill" />}
            />
          </DsButton>

          {mode !== 'idle' && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={() => setImmersive(true)}
              title={t('pomodoro.controls.enterImmersive')}
              aria-label={t('pomodoro.controls.enterImmersive')}
              className={desktopIconBtnClass}
            >
              <ArrowsOut size={14} />
            </DsButton>
          )}

          {/* 统计趋势 / 设置（移动端交给宿主页 inline 子屏，桌面端切换面板内联展开区） */}
          {renderStatsControl(desktopIconBtnClass, 14)}
          {renderSettingsControl(desktopIconBtnClass, 14)}
        </div>
      </div>
      )}

      {/* 环境音快速调节：播放中内联展开（音色/音量即改即生效） */}
      {noiseQuickRow}

      {/* 严格模式说明行：tap 徽章展开（触屏等价物），再次 tap 收起 */}
      {showStrictHint && pauseLocked && (isMobile || !isCountUpWork) && (
        <div className="px-4 pb-1.5 text-xs text-muted-foreground sm:px-6">
          {t('pomodoro.strictHint')}
        </div>
      )}

      {/* 今日已完成番茄计数徽标 + 每日目标 + 连续达标：桌面空闲态合并入主行，手机随更多操作展开 */}
      {(isMobile ? mobileMoreOpen : mode !== 'idle') && (
      <div className="pomodoro-panel-footer flex flex-wrap items-center gap-1.5 min-w-0 px-3 pb-2.5 font-mono text-xs tabular-nums text-muted-foreground sm:px-6">
        <span
          data-testid="pomodoro-today-badge"
          className={cn(
            'inline-flex items-center rounded-full border px-2 py-0.5 transition-colors duration-200 motion-reduce:transition-none',
            goalReached
              ? 'border-[color:hsl(var(--success))]/30 bg-[color:hsl(var(--success))]/10 text-[color:hsl(var(--success))]'
              : todayCount > 0
                ? 'border-primary/20 bg-primary/[0.06] text-foreground'
                : 'border-[color:var(--shell-workspace-border)] bg-muted/35 text-muted-foreground',
          )}
          title={
            settings.dailyGoal > 0
              ? goalReached
                ? t('pomodoro.stats.goalReached')
                : t('pomodoro.stats.goalProgress', {
                    done: todayCount,
                    goal: settings.dailyGoal,
                  })
              : undefined
          }
        >
          <span>
            {t('pomodoro.stats.todayLabel')}{' '}
            <strong className="font-semibold text-current">
              <span key={todayCount} className="pomodoro-num-roll">
                {todayCount}
              </span>
              {settings.dailyGoal > 0 && (
                <span className="font-normal opacity-75">/{settings.dailyGoal}</span>
              )}
            </strong>{' '}
            {t('pomodoro.stats.pomodoroUnit')}
          </span>
        </span>
        {goalReached && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/45">·</span>
            <span className="font-medium text-[color:hsl(var(--success))]">
              {t('pomodoro.stats.goalReached')}
            </span>
          </>
        )}
        {/* 连续 N 天达成每日目标 */}
        {streakDays >= 2 && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/45">·</span>
            <span className="inline-flex items-center gap-1 font-medium text-foreground/85">
              <Fire size={12} weight="fill" aria-hidden="true" className="text-[color:hsl(var(--warning))]" />
              {t('pomodoro.stats.streak', { count: streakDays })}
            </span>
          </>
        )}
        {todayStats && todayStats.totalFocusSeconds > 0 && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/45">·</span>
            <span
              title={formatFocusTooltip(todayStats.totalFocusSeconds, t, 'pomodoro.stats')}
              data-focus-seconds={todayStats.totalFocusSeconds}
            >
              {t('pomodoro.stats.focusLabel')}{' '}
              <strong className="font-medium text-foreground">
                {formatMinutes(todayStats.totalFocusSeconds)}
              </strong>
            </span>
          </>
        )}
        {todayStats && todayStats.interruptedCount > 0 && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/45">·</span>
            <span className="text-muted-foreground/70">
              {t('pomodoro.stats.interrupted', { value: todayStats.interruptedCount })}
            </span>
          </>
        )}
        {!pauseLocked && (
          <span
            data-testid="pomodoro-space-hint"
            className="ml-auto hidden items-center rounded border border-border/50 bg-muted/35 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground/65 sm:inline-flex [@media(pointer:coarse)]:hidden"
          >
            {t('pomodoro.controls.spaceShortcutHint')}
          </span>
        )}
      </div>
      )}
    </>
  );

  return (
    <div
      ref={panelRootRef}
      tabIndex={-1}
      data-pomodoro-mode={mode}
      onKeyDown={handlePanelKeyDown}
      className={cn(
        'pomodoro-panel-root min-w-0 pb-[var(--mobile-safe-area-bottom,0px)] outline-none transition-colors duration-300 ease-standard motion-reduce:transition-none',
        isMobile ? 'flex min-h-0 flex-col' : 'flex-shrink-0',
        panelSurfaceClass,
      )}
    >
      {/* 主控固定在安全区上方；横屏空间不足时只滚动展开的工具、统计和阶段操作。 */}
      <div className={isMobile ? 'min-h-0 overflow-y-auto overscroll-contain' : 'contents'}>
        {panelDetails}
      </div>
      {isMobile && (
        <div className="pomodoro-panel-bar flex min-w-0 flex-shrink-0 items-center gap-1.5 px-3 py-1.5 sm:px-6">
          <div className="flex min-w-0 flex-1 flex-col items-start">
            <span className={cn('inline-flex items-center gap-1 text-sm font-medium leading-tight', modeInfo.colorClass)}>
              {modeInfo.icon}
              {modeInfo.label}
            </span>
            <span className="inline-flex items-baseline gap-1">
              <RollingTime
                text={formatTime(timeLeft)} plannedSeconds={totalDuration} countUp={countUpReadout}
                className="font-mono text-xl font-semibold leading-none tabular-nums text-foreground"
              />
              {mode !== 'idle' && (
                <span className="font-mono text-sm leading-none tabular-nums text-muted-foreground">
                  {isCountUpWork ? t('pomodoro.countUpLabel') : `/ ${formatTime(totalDuration)}`}
                </span>
              )}
            </span>
          </div>
          <div className="ml-auto flex flex-shrink-0 items-center gap-1.5">
            {pauseLocked && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowStrictHint((v) => !v)}
                    aria-expanded={showStrictHint}
                    className="rounded-md !px-2 text-sm text-muted-foreground"
                  >
                    {t('pomodoro.strictBadge')}
                  </DsButton>
                </TooltipTrigger>
                <TooltipContent side="top">{t('pomodoro.strictHint')}</TooltipContent>
              </Tooltip>
            )}
            {/* 单一主 CTA：开始/暂停/继续（44px 触控） */}
            {!pauseLocked && (
              <DsButton
                variant={mode === 'idle' || !isRunning ? 'primary' : 'utility'}
                size="icon"
                iconOnly
                onClick={handleTogglePlay}
                title={isRunning ? t('pomodoro.controls.pause') : mode === 'idle' ? t('pomodoro.controls.startFocus') : t('pomodoro.controls.resume')}
                aria-label={isRunning ? t('pomodoro.controls.pause') : mode === 'idle' ? t('pomodoro.controls.startFocus') : t('pomodoro.controls.resume')}
                className={cn(
                  'text-sm transition-[transform,background-color,border-color,color] duration-150 ease-standard active:scale-[0.96] motion-reduce:transition-none motion-reduce:active:scale-100',
                  ctaAccentClass,
                )}
              >
                <IconSwap
                  active={isRunning}
                  a={<Play size={18} />}
                  b={<Pause size={18} />}
                />
              </DsButton>
            )}
            {/* 次要操作收纳开关 */}
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={() => setMobileMoreOpen((v) => !v)}
              aria-expanded={mobileMoreOpen}
              title={t('pomodoro.controls.more', '更多操作')}
              aria-label={t('pomodoro.controls.more', '更多操作')}
              className={cn(
                'transition-colors duration-150 ease-standard',
                mobileMoreOpen && 'text-primary',
              )}
            >
              <DotsThree size={20} weight="bold" />
            </DsButton>
          </div>
        </div>
      )}
    </div>
  );
};

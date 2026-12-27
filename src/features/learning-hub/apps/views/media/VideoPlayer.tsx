/**
 * VideoPlayer — 视频预览播放器（Learning Hub 文件预览）
 *
 * 黑底沉浸式布局 + 悬浮控制条（播放时 2.5s 自动隐藏，隐藏时光标一并隐藏）。
 * 能力：播放/暂停、±10s（700ms 窗口累加一次性 Seek）、可拖进度（含缓冲显示与 160ms 防抖缩略图预览）、
 * 倍速（含长按 450ms 临时 3.0x 倍速播放松手恢复）、循环、音量+静音（记忆，hover 展开滑杆）、
 * 全屏、快捷键（J K L / 空格 / ← → / M / F）、缓冲指示、首帧未就绪防黑块闪烁、单击暂停 / 双击全屏。
 */

import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import './VideoPlayer.css';
import {
  Play,
  Pause,
  ArrowCounterClockwise,
  ArrowClockwise,
  SpeakerHigh,
  SpeakerLow,
  SpeakerX,
  Repeat,
  ArrowsOut,
  ArrowsIn,
  CircleNotch,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { isAndroidMobileShell } from '@/utils/platform';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { DsButton } from '@/components/ui/DsButton';
import { Slider } from '@/components/ui/shad/Slider';
import { formatMediaTime } from '../previewUtils';
import { LARGE_FILE_THRESHOLD } from '@/utils/base64FileUtils';
import { useMediaPlayback, type MediaPlaybackError } from './useMediaPlayback';
import { MediaScrubber, type MediaScrubberMarker, type MediaScrubberRange } from './MediaScrubber';
import { PlaybackRateMenu } from './PlaybackRateMenu';
import { QualityMenu, type QualityMenuOption } from './QualityMenu';
import { hasShortcutModifier, isInteractiveShortcutTarget, isPlayerInputEvent, SKIP_SECONDS } from './mediaShortcuts';
import {
  CumulativeSeekController,
  HoldSpeedBoostController,
  formatBoostRate,
  type CumulativeSeekSnapshot,
} from './playerMicroInteractions';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import type { MediaPlayerHandle, MediaPlayerStatus } from './mediaPlayerHandle';
import { useScreenWakeLock } from './useScreenWakeLock';

/** 触屏双击判定窗口 */
const DOUBLE_TAP_MS = 280;
/** 左 / 右两侧各占画面宽度的比例（双击快退 / 快进区） */
const DOUBLE_TAP_ZONE = 0.35;
/** 快进退提示气泡的显示时长 */
const SEEK_FLASH_MS = 650;

const HIDE_CONTROLS_DELAY_MS = 2500;
/** 低于该宽度（px）采用紧凑间距并隐藏低频循环按钮 */
const COMPACT_PLAYER_WIDTH = 520;
/** 仅低于该极窄宽度（px）才收起 ±10s 与静音/音量，兼顾 390px 触屏零溢出与 440–520px 默认分屏直接操作 */
const ULTRA_NARROW_PLAYER_WIDTH = 420;

export interface VideoPlayerProps {
  src: string;
  sourceSizeBytes?: number;
  fileName: string;
  /** 格式兼容性提示（可能无法播放的容器/编码） */
  compatibilityHint?: string;
  /** 所属标签页是否活跃；false 时自动暂停（除非开启后台听课） */
  isActive?: boolean;
  /** 是否允许切视图后继续后台播放（后台听课模式） */
  allowBackgroundPlayback?: boolean;
  onError: (reason?: MediaPlaybackError) => void;
  /** 外部驱动句柄（转写面板点击跳转、引用跳转、帧截取） */
  handleRef?: React.Ref<MediaPlayerHandle>;
  /** 播放状态变化（~10Hz，用于字幕跟随高亮与断点续播） */
  onStatusChange?: (status: MediaPlayerStatus) => void;
  onManualSeek?: () => void;
  /** 渲染在 <video> 内的子节点（WebVTT <track>） */
  trackSlot?: React.ReactNode;
  captionsVisible?: boolean;
  /** 帧截取需要 CORS 模式读取 filestream，canvas 才不被污染 */
  crossOrigin?: 'anonymous';
  /** 悬浮控制条上的附加按钮（字幕开关等），插在倍速按钮之前 */
  extraControls?: React.ReactNode;
  /** 清晰度菜单（B 站链接条目）；不传或没有选项时不显示 */
  quality?: {
    options: QualityMenuOption[];
    value: number;
    onChange: (value: number) => void;
  } | null;
  /** 进度条上的时间标记（检查点 / 章节）与需回看区间 */
  scrubberMarkers?: readonly MediaScrubberMarker[];
  scrubberHighlights?: readonly MediaScrubberRange[];
}

/** 视频悬浮控制条上的图标按钮统一样式（白色系 overlay；触屏 ≥44px 触控目标） */
const overlayButtonClass =
  'h-8 w-8 text-white hover:bg-[var(--overlay-control-hover)] hover:text-white [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11';

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  src,
  sourceSizeBytes,
  fileName,
  compatibilityHint,
  isActive = true,
  allowBackgroundPlayback = false,
  onError,
  handleRef,
  onStatusChange,
  onManualSeek,
  trackSlot,
  captionsVisible = false,
  crossOrigin,
  extraControls,
  quality = null,
  scrubberMarkers,
  scrubberHighlights,
}) => {
  const { t } = useTranslation(['learningHub']);
  const containerRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const [showControls, setShowControls] = useState(true);
  const [controlsFocused, setControlsFocused] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // 倍速 / 清晰度 / 音量滑块打开期间控制条不自动隐藏（否则菜单或滑块会随控制条一起消失）
  const [rateMenuOpen, setRateMenuOpen] = useState(false);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const volumeGroupRef = useRef<HTMLDivElement>(null);
  const volumePointerTypeRef = useRef<string>('mouse');
  const volumePointerDownRef = useRef(false);
  const menuOpen = rateMenuOpen || qualityMenuOpen || volumeOpen;

  const cumulativeSeekRef = useRef<CumulativeSeekController | null>(null);
  const handleManualSeek = useCallback(() => {
    cumulativeSeekRef.current?.cancel();
    onManualSeek?.();
  }, [onManualSeek]);

  const {
    mediaRef,
    isPlaying,
    currentTime,
    duration,
    bufferedEnd,
    volume,
    muted,
    rate,
    loop,
    isBuffering,
    isReady,
    togglePlay,
    play,
    pause,
    seekTo,
    seekManually,
    setVolume,
    toggleMute,
    setRate,
    toggleLoop,
  } = useMediaPlayback<HTMLVideoElement>({
    src,
    isActive,
    allowBackgroundPlayback,
    title: fileName,
    onManualSeek: handleManualSeek,
    onError,
  });

  // 首帧未就绪防黑块闪烁：新源切入到首帧解码前保持透明，解码完成后平滑显现
  const [isFirstFrameReady, setIsFirstFrameReady] = useState(false);
  useEffect(() => {
    setIsFirstFrameReady(false);
  }, [src]);

  const rateRef = useRef(rate);
  rateRef.current = rate;
  const seekToRef = useRef(seekTo);
  seekToRef.current = seekTo;

  // 1. 长按 450ms 临时 3.0x 倍速播放控制器
  const [boostState, setBoostState] = useState<{ active: boolean; rate: number }>({
    active: false,
    rate: 3.0,
  });
  const suppressNextClickRef = useRef(false);
  const arrowRightHeldRef = useRef(false);

  const boostControllerRef = useRef<HoldSpeedBoostController | null>(null);
  if (boostControllerRef.current === null) {
    boostControllerRef.current = new HoldSpeedBoostController({
      getPlaybackRate: () => {
        const el = mediaRef.current;
        return el && Number.isFinite(el.playbackRate) && el.playbackRate > 0
          ? el.playbackRate
          : rateRef.current;
      },
      applyPlaybackRate: (nextRate) => {
        const el = mediaRef.current;
        if (el) {
          el.playbackRate = nextRate;
        }
      },
      onBoostStateChange: (active, nextRate) => {
        setBoostState({ active, rate: nextRate });
      },
    });
  }

  // 2. 连按快进退 700ms 窗口累加一次性 Seek 控制器
  const [seekFlash, setSeekFlash] = useState<{
    side: 'left' | 'right';
    seconds: number;
    key: number;
  } | null>(null);
  const [cumulativeState, setCumulativeState] = useState<CumulativeSeekSnapshot>({
    isAccumulating: false,
    anchorTime: 0,
    accumulatedDelta: 0,
    targetTime: 0,
  });

  if (cumulativeSeekRef.current === null) {
    cumulativeSeekRef.current = new CumulativeSeekController({
      commitSeek: (targetTime) => {
        seekToRef.current(targetTime);
      },
      onStateChange: (snapshot) => {
        setCumulativeState(snapshot);
      },
    });
  }

  useEffect(() => {
    const boostCtrl = boostControllerRef.current;
    const seekCtrl = cumulativeSeekRef.current;
    return () => {
      boostCtrl?.dispose();
      seekCtrl?.dispose();
    };
  }, []);

  const triggerCumulativeSeek = useCallback(
    (deltaSeconds: number) => {
      const el = mediaRef.current;
      const baseTime =
        el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime;
      const totalDuration =
        el && Number.isFinite(el.duration) && el.duration > 0
          ? el.duration
          : duration;
      onManualSeek?.();
      const snapshot = cumulativeSeekRef.current!.stepSeek(
        deltaSeconds,
        baseTime,
        totalDuration,
      );
      const totalSeconds = Math.abs(snapshot.accumulatedDelta);
      setSeekFlash({
        side: snapshot.accumulatedDelta < 0 ? 'left' : 'right',
        seconds: totalSeconds > 0 ? totalSeconds : Math.abs(deltaSeconds),
        key: Date.now(),
      });
    },
    [mediaRef, currentTime, duration, onManualSeek],
  );

  useImperativeHandle(
    handleRef,
    () => ({
      getElement: () => mediaRef.current,
      seekTo: (seconds) => {
        cumulativeSeekRef.current?.cancel();
        seekTo(seconds);
      },
      play,
      pause,
    }),
    [mediaRef, seekTo, play, pause],
  );

  const pendingSeek = cumulativeState.isAccumulating ? cumulativeState.targetTime : undefined;
  useEffect(() => {
    onStatusChange?.({ currentTime, duration, isPlaying, isReady, isBuffering, pendingSeek });
  }, [onStatusChange, currentTime, duration, isPlaying, isReady, isBuffering, pendingSeek]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHideControls = useCallback(() => {
    setShowControls(true);
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      setShowControls(false);
    }, HIDE_CONTROLS_DELAY_MS);
  }, [clearHideTimer]);

  // 暂停 / 倍速菜单打开时控制条常驻；播放中依赖 mousemove 重新调度隐藏
  useEffect(() => {
    if (!isPlaying || menuOpen) {
      clearHideTimer();
      setShowControls(true);
      return;
    }
    scheduleHideControls();
    return clearHideTimer;
  }, [isPlaying, menuOpen, scheduleHideControls, clearHideTimer]);

  useEffect(() => clearHideTimer, [clearHideTimer]);

  const handleMouseMove = useCallback(() => {
    if (isPlaying && !menuOpen) {
      scheduleHideControls();
    }
  }, [isPlaying, menuOpen, scheduleHideControls]);

  const handleMouseLeave = useCallback(() => {
    if (isPlaying && !menuOpen) {
      clearHideTimer();
      setShowControls(false);
    }
  }, [isPlaying, menuOpen, clearHideTimer]);

  // 触屏轻触语义与鼠标点击不同：控制条隐藏时首次轻触只唤出控制条，
  // 可见时轻触才切换播放；双击全屏仅保留给鼠标（触屏双击易误触）。
  // 可见性在 pointerdown 时快照：轻触在 click 前会派发合成 mousemove
  // 把控制条提前唤出，click 时读实时 state 会误判为"已可见"。
  const lastPointerTypeRef = useRef<string>('mouse');
  const controlsVisibleAtPointerDownRef = useRef(true);
  const [holdTracking, setHoldTracking] = useState(false);

  const handleVideoPointerUpOrCancel = useCallback(() => {
    setHoldTracking(false);
    const result = boostControllerRef.current?.endHold();
    if (result?.wasBoosting) {
      suppressNextClickRef.current = true;
    }
  }, []);

  useEventRegistry(
    holdTracking
      ? [
          { target: 'window', type: 'pointerup', listener: handleVideoPointerUpOrCancel, options: { once: true } },
          { target: 'window', type: 'pointercancel', listener: handleVideoPointerUpOrCancel, options: { once: true } },
          { target: 'window', type: 'contextmenu', listener: handleVideoPointerUpOrCancel, options: { once: true } },
          { target: 'window', type: 'blur', listener: handleVideoPointerUpOrCancel, options: { once: true } },
        ]
      : [],
    [holdTracking, handleVideoPointerUpOrCancel],
  );

  const handleVideoPointerDown = useCallback(
    (event: React.PointerEvent<HTMLVideoElement>) => {
      const pointerType = event.pointerType || 'mouse';
      if (pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0) {
        return;
      }
      lastPointerTypeRef.current = pointerType;
      controlsVisibleAtPointerDownRef.current = showControls || !isPlaying;
      suppressNextClickRef.current = false;
      if (!isPlaying) return;

      // 长按画面（仅鼠标左键或触屏且正在播放时）满 450ms 进入临时 3.0x 倍速播放
      const currentRate =
        mediaRef.current && Number.isFinite(mediaRef.current.playbackRate)
          ? mediaRef.current.playbackRate
          : rate;
      boostControllerRef.current?.startHold(currentRate);
      setHoldTracking(true);
    },
    [showControls, isPlaying, mediaRef, rate],
  );

  const runSingleTap = useCallback(() => {
    if (lastPointerTypeRef.current !== 'mouse' && !controlsVisibleAtPointerDownRef.current) {
      // 仅唤出控制条（并重新调度自动隐藏），不切换播放
      scheduleHideControls();
      return;
    }
    // 播放/暂停状态变化后的控制条显隐由 isPlaying effect 统一调度
    togglePlay();
  }, [scheduleHideControls, togglePlay]);

  // 触屏双击左 / 右侧 ±10 秒：只有落在两侧的轻触等一个双击窗口，中间轻触照旧立即响应
  const tapRef = useRef<{ at: number; side: 'left' | 'right' | null; timer: number | null }>({
    at: 0,
    side: null,
    timer: null,
  });
  useEffect(() => () => {
    if (tapRef.current.timer !== null) window.clearTimeout(tapRef.current.timer);
  }, []);
  useEffect(() => {
    if (!seekFlash) return undefined;
    const timer = window.setTimeout(() => setSeekFlash(null), SEEK_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [seekFlash]);

  const handleVideoClick = useCallback((event: React.MouseEvent<HTMLVideoElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (lastPointerTypeRef.current === 'mouse') {
      runSingleTap();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
    const side = x < DOUBLE_TAP_ZONE ? 'left' : x > 1 - DOUBLE_TAP_ZONE ? 'right' : null;
    const tap = tapRef.current;
    const now = Date.now();
    if (tap.timer !== null) window.clearTimeout(tap.timer);
    tap.timer = null;
    if (side && tap.side === side && now - tap.at < DOUBLE_TAP_MS) {
      tap.side = null;
      triggerCumulativeSeek(side === 'left' ? -SKIP_SECONDS : SKIP_SECONDS);
      return;
    }
    if (!side) {
      tap.side = null;
      runSingleTap();
      return;
    }
    tap.at = now;
    tap.side = side;
    tap.timer = window.setTimeout(() => {
      tap.timer = null;
      tap.side = null;
      runSingleTap();
    }, DOUBLE_TAP_MS);
  }, [runSingleTap, triggerCumulativeSeek]);

  // 保活页切走时未必收到 pointerup / keyup。撤销延迟单击和临时倍速，保留已显示的快退位置。
  const stopGestures = useCallback(() => {
    const tap = tapRef.current;
    if (tap.timer !== null) window.clearTimeout(tap.timer);
    tap.timer = null;
    tap.side = null;
    arrowRightHeldRef.current = false;
    setHoldTracking(false);
    boostControllerRef.current?.cancel();
    cumulativeSeekRef.current?.flush();
  }, []);
  useEffect(() => {
    if (!isActive) stopGestures();
  }, [isActive, stopGestures]);
  useEventRegistry([
    { target: 'window', type: 'pagehide', listener: stopGestures },
    { target: 'document', type: 'visibilitychange', listener: () => {
      if (document.visibilityState === 'hidden') stopGestures();
    } },
  ], [stopGestures]);

  useScreenWakeLock(isPlaying && isActive);

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;
    try {
      if (!document.fullscreenElement) {
        await container.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // 全屏 API 不可用时静默降级
    }
  }, []);

  useEventRegistry(
    [
      {
        target: 'document',
        type: 'fullscreenchange',
        listener: () => {
          setIsFullscreen(document.fullscreenElement === containerRef.current);
        },
      },
    ],
    [],
  );

  // Android 系统返回键：全屏时先退出全屏，而不是退出预览/页面
  useEffect(() => {
    if (!isFullscreen) return;
    return registerBackHandler(() => {
      void document.exitFullscreen().catch(() => {
        // 全屏 API 不可用时静默降级
      });
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isFullscreen]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (hasShortcutModifier(event)) return;
      if (isPlayerInputEvent(event)) return;
      const onControl = isInteractiveShortcutTarget(event.target);
      switch (event.key) {
        case 'k':
        case 'K':
        case ' ':
          if (onControl && event.key === ' ') return;
          event.preventDefault();
          if (!event.repeat) togglePlay();
          break;
        case 'j':
        case 'J':
        case 'ArrowLeft':
          if (onControl && event.key === 'ArrowLeft') return;
          event.preventDefault();
          triggerCumulativeSeek(-SKIP_SECONDS);
          break;
        case 'l':
        case 'L':
          event.preventDefault();
          triggerCumulativeSeek(SKIP_SECONDS);
          break;
        case 'ArrowRight': {
          if (onControl) return;
          event.preventDefault();
          if (event.repeat || arrowRightHeldRef.current) return;
          arrowRightHeldRef.current = true;
          const currentRate =
            mediaRef.current && Number.isFinite(mediaRef.current.playbackRate)
              ? mediaRef.current.playbackRate
              : rate;
          boostControllerRef.current?.startHold(currentRate);
          break;
        }
        case 'm':
        case 'M':
          event.preventDefault();
          toggleMute();
          break;
        case 'f':
        case 'F':
          event.preventDefault();
          void toggleFullscreen();
          break;
        default:
          break;
      }
    },
    [togglePlay, triggerCumulativeSeek, mediaRef, rate, toggleMute, toggleFullscreen],
  );

  const handleKeyUp = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowRight') return;
      if (!arrowRightHeldRef.current && !boostControllerRef.current?.isHolding) return;
      event.preventDefault();
      arrowRightHeldRef.current = false;
      const result = boostControllerRef.current?.endHold();
      if (!result?.wasBoosting) {
        triggerCumulativeSeek(SKIP_SECONDS);
      }
    },
    [triggerCumulativeSeek],
  );

  const handleBlur = useCallback(() => {
    arrowRightHeldRef.current = false;
    boostControllerRef.current?.cancel();
    cumulativeSeekRef.current?.flush();
  }, []);

  const handleVolumeSlider = useCallback(
    (value: number[]) => {
      if (typeof value[0] === 'number') {
        setVolume(value[0]);
      }
    },
    [setVolume],
  );

  const VolumeIcon = muted || volume === 0 ? SpeakerX : volume < 0.5 ? SpeakerLow : SpeakerHigh;
  const controlsVisible = showControls || controlsFocused || !isPlaying;
  const displayedCurrentTime = pendingSeek ?? currentTime;
  const firstFrameVisible = isFirstFrameReady || isReady;

  // 分屏自适应：440–520px 紧凑排版保留 ±10s 与静音/音量；仅 < 380px 极窄视口才收起次级按钮
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (el.clientWidth > 0) {
      setContainerWidth(el.clientWidth);
    }
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const width = entry?.contentRect.width ?? 0;
      if (width > 0) {
        setContainerWidth(width);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 清晰度选项还需一枚带文字的按钮，先给它留位再决定是否收起次级控件。
  const hasQualityMenu = Boolean(quality?.options.length);
  const controlsWidth = containerWidth - (hasQualityMenu ? 80 : 0);
  const isCompact = containerWidth > 0 && controlsWidth < COMPACT_PLAYER_WIDTH;
  const isUltraNarrow = containerWidth > 0 && controlsWidth < ULTRA_NARROW_PLAYER_WIDTH;
  const stackTimes = isCompact && (!isUltraNarrow || hasQualityMenu);

  // 点击音量组外部时自动收起已展开的音量滑块
  const handleVolumeOutsidePointerDown = useCallback((event: Event) => {
    const group = volumeGroupRef.current;
    if (group && event.target instanceof Node && group.contains(event.target)) {
      return;
    }
    setVolumeOpen(false);
  }, []);

  useEventRegistry(
    volumeOpen
      ? [{ target: 'window', type: 'pointerdown', listener: handleVolumeOutsidePointerDown, options: true }]
      : [],
    [volumeOpen, handleVolumeOutsidePointerDown],
  );

  const handleVolumeButtonPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    volumePointerTypeRef.current = event.pointerType || 'mouse';
    volumePointerDownRef.current = true;
  }, []);

  const handleVolumeButtonFocus = useCallback((event: React.FocusEvent<HTMLButtonElement>) => {
    // 触屏轻点会先触发 focus 再触发 click：指针按下触发的聚焦不提前展开滑块，
    // 避免首次轻点误判为已展开而直接静音；仅键盘 :focus-visible 聚焦时自动展开。
    if (volumePointerDownRef.current) return;
    let isFocusVisible = false;
    try {
      isFocusVisible = event.currentTarget.matches(':focus-visible');
    } catch {
      isFocusVisible = false;
    }
    if (isFocusVisible) {
      setVolumeOpen(true);
    }
  }, []);

  const handleVolumeButtonClick = useCallback(() => {
    const pointerType = volumePointerTypeRef.current;
    volumePointerDownRef.current = false;
    // 触屏首次轻点先展开滑块，方便直接调节音量；滑块已展开时再次轻点切换静音
    if (pointerType !== 'mouse' && !volumeOpen) {
      setVolumeOpen(true);
      return;
    }
    setVolumeOpen(true);
    toggleMute();
  }, [toggleMute, volumeOpen]);

  const handleVolumeGroupBlur = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    volumePointerDownRef.current = false;
    const next = event.relatedTarget;
    if (next instanceof Node && volumeGroupRef.current?.contains(next)) return;
    setVolumeOpen(false);
  }, []);

  // 画面字幕避让底部控制条：控制条可见时按其实际高度把 cue 底边放到它上方，
  // 隐藏时回落到画面底部附近（手机上控制条占画面比例远大于桌面，固定百分比必然重叠）
  const controlsBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const video = mediaRef.current;
    const bar = controlsBarRef.current;
    if (!video || !bar) return;
    const tracks = video.textTracks;
    const boundTracks = new Set<TextTrack>();
    const apply = () => {
      const videoRect = video.getBoundingClientRect();
      if (!videoRect.height) return;
      // 从进度条顶端算起（控制条上沿是透明渐变垫高区，不计入避让高度）
      const controlsTop = (bar.firstElementChild ?? bar).getBoundingClientRect().top;
      const occupied = controlsVisible ? Math.max(0, videoRect.bottom - controlsTop) : 0;
      const line = Math.max(50, Math.min(94, Math.floor(100 * (1 - occupied / videoRect.height)) - 2));
      for (const track of boundTracks) {
        for (const cue of Array.from(track.cues ?? []) as VTTCue[]) {
          // Updating a cue can itself schedule another cuechange.
          if (cue.size !== 92) cue.size = 92;
          if (cue.snapToLines) cue.snapToLines = false;
          if (cue.line !== line) cue.line = line;
          if (cue.lineAlign !== 'end') cue.lineAlign = 'end';
        }
      }
    };
    const bindTrack = (track: TextTrack) => {
      if (boundTracks.has(track)) return;
      boundTracks.add(track);
      track.addEventListener?.('cuechange', apply);
    };
    const unbindTrack = (track: TextTrack) => {
      if (boundTracks.delete(track)) track.removeEventListener?.('cuechange', apply);
    };
    const onAddTrack = (event: TrackEvent) => {
      if (event.track) bindTrack(event.track);
      apply();
    };
    const onRemoveTrack = (event: TrackEvent) => {
      if (event.track) unbindTrack(event.track);
    };
    for (const track of tracks ? Array.from(tracks) : []) bindTrack(track);
    tracks?.addEventListener?.('addtrack', onAddTrack);
    tracks?.addEventListener?.('removetrack', onRemoveTrack);
    apply();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    ro?.observe(video);
    ro?.observe(bar);
    return () => {
      ro?.disconnect();
      tracks?.removeEventListener?.('addtrack', onAddTrack);
      tracks?.removeEventListener?.('removetrack', onRemoveTrack);
      for (const track of boundTracks) unbindTrack(track);
    };
  }, [mediaRef, controlsVisible]);

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label={fileName}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={handleBlur}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      className={cn(
        'group media-video-player relative flex h-full flex-col overflow-hidden bg-black outline-none',
        'focus-visible:ring-2 focus-visible:ring-ring/40',
        !controlsVisible && 'cursor-none',
      )}
    >
      {/* 双击全屏只挂在 video 上，避免快速双击控制条按钮误触全屏；playsInline 防止 iOS 强制原生全屏；首帧就绪前隐藏防黑块闪烁 */}
      <video
        ref={mediaRef}
        src={src}
        data-ds-managed-media="true"
        crossOrigin={crossOrigin}
        // The Android WebView's default poster adds a second play icon behind our button.
        poster={isAndroidMobileShell() ? "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E" : undefined}
        playsInline
        preload="metadata"
        data-first-frame-ready={firstFrameVisible ? 'true' : 'false'}
        className={cn(
          'media-study-video absolute inset-0 h-full w-full object-contain transition-opacity duration-150 motion-reduce:transition-none',
          firstFrameVisible ? 'opacity-100' : 'opacity-0',
        )}
        onLoadedData={() => setIsFirstFrameReady(true)}
        onCanPlay={() => setIsFirstFrameReady(true)}
        onPointerDown={handleVideoPointerDown}
        onPointerUp={handleVideoPointerUpOrCancel}
        onPointerCancel={handleVideoPointerUpOrCancel}
        onClick={handleVideoClick}
        onDoubleClick={() => {
          // 触屏禁用双击全屏（与单击唤出控制条/播放切换冲突且易误触）
          if (lastPointerTypeRef.current !== 'mouse') return;
          void toggleFullscreen();
        }}
      >
        {trackSlot}
      </video>

      {/* 顶部居中毛玻璃倍速胶囊指示器（长按 450ms 临时 3.0x 倍速播放时显现） */}
      {boostState.active && (
        <div
          role="status"
          aria-live="polite"
          data-testid="speed-boost-indicator"
          data-boost-active="true"
          data-wb-blur-surface
          className="pointer-events-none absolute left-1/2 top-4 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/15 bg-black/65 px-3 py-1 text-xs font-medium text-white backdrop-blur-md"
        >
          <span className="font-mono tabular-nums">{formatBoostRate(boostState.rate)}</span>
          <span>{t('learningHub:mediaPreview.playbackRate')}</span>
        </div>
      )}

      {seekFlash && (
        <div
          key={seekFlash.key}
          aria-hidden="true"
          data-seek-flash={seekFlash.side}
          className={cn(
            'pointer-events-none absolute inset-y-0 flex w-1/3 items-center justify-center',
            seekFlash.side === 'left' ? 'left-0' : 'right-0',
          )}
        >
          <span className="rounded-full bg-black/55 px-3 py-1.5 font-mono text-sm font-medium tabular-nums text-white">
            {seekFlash.side === 'left' ? `−${seekFlash.seconds}s` : `+${seekFlash.seconds}s`}
          </span>
        </div>
      )}

      {/* 顶部信息条：仅全屏或有兼容性告警时展示，避免内嵌播放时顶部黑渐变遮挡课件标题 */}
      {(isFullscreen || Boolean(compatibilityHint)) && (
        <div
          className={cn(
            'pointer-events-none absolute inset-x-0 top-0 z-10 bg-gradient-to-b from-black/60 to-transparent px-4 pb-8 pt-3',
            'transition-opacity duration-150 motion-reduce:transition-none',
            controlsVisible ? 'opacity-100' : 'opacity-0',
          )}
        >
          {isFullscreen && (
            <p className="truncate text-sm font-medium text-white/90">{fileName}</p>
          )}
          {compatibilityHint && (
            <p className="mt-0.5 text-xs text-warning">{compatibilityHint}</p>
          )}
        </div>
      )}

      {/* 缓冲指示 */}
      {(isBuffering || !isReady) && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <CircleNotch size={40} className="animate-spin text-white/80" aria-hidden="true" />
        </div>
      )}

      {/* 字幕课暂停后保留画面点按与底栏播放，不用中央图标盖住停下阅读的句子。 */}
      {!isPlaying && isReady && !isBuffering && !(captionsVisible && currentTime > 0) && (
        <button
          type="button"
          aria-label={t('learningHub:mediaPreview.play')}
          onClick={() => {
            // 中央播放键播放后卸载，把后续键盘操作留在播放器内。
            containerRef.current?.focus({ preventScroll: true });
            togglePlay();
          }}
          className="media-video-center-play absolute inset-0 z-10 flex cursor-pointer items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white"
        >
          <span data-wb-blur-surface className="ui-rise-in flex h-16 w-16 items-center justify-center rounded-full bg-white/15 backdrop-blur-sm transition-colors duration-150 hover:bg-white/25 motion-reduce:transition-none">
            <Play size={28} weight="fill" className="ml-1 text-white" aria-hidden="true" />
          </span>
        </button>
      )}

      {/* 底部悬浮控制条（全屏/刘海屏下避让底部手势安全区；390px 窄屏收缩边距与次级按钮防溢出） */}
      <div
        ref={controlsBarRef}
        onFocus={(event) => setControlsFocused(event.target.matches(':focus-visible'))}
        onKeyDownCapture={() => setControlsFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setControlsFocused(false);
        }}
        className={cn(
          'absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/70 via-black/35 to-transparent pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] pt-10',
          isCompact ? 'px-2' : 'px-4',
          'transition-opacity duration-150 motion-reduce:transition-none',
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        <MediaScrubber
          currentTime={displayedCurrentTime}
          duration={duration}
          bufferedEnd={bufferedEnd}
          disabled={!isReady}
          appearance="overlay"
          ariaLabel={t('learningHub:mediaPreview.progress')}
          onSeek={seekManually}
          markers={scrubberMarkers}
          highlightRanges={scrubberHighlights}
          // A second decoder can compete for range requests on large or unmeasured sources.
          previewSrc={sourceSizeBytes && sourceSizeBytes > 0 && sourceSizeBytes <= LARGE_FILE_THRESHOLD ? src : undefined}
          previewCrossOrigin={crossOrigin}
        />

        <div className={cn('mt-1.5 flex min-w-0 items-center', isCompact ? 'gap-0.5' : 'gap-1')}>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={
              isPlaying
                ? t('learningHub:mediaPreview.pause')
                : t('learningHub:mediaPreview.play')
            }
            title={`${isPlaying ? t('learningHub:mediaPreview.pause') : t('learningHub:mediaPreview.play')} (K)`}
            aria-keyshortcuts="K"
            onClick={togglePlay}
            disabled={!isReady}
            className={cn(overlayButtonClass, 'shrink-0')}
          >
            {isPlaying ? (
              <Pause size={16} weight="fill" aria-hidden="true" />
            ) : (
              <Play size={16} weight="fill" aria-hidden="true" />
            )}
          </DsButton>

          {!isUltraNarrow && (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('learningHub:mediaPreview.skipBackward')}
                title={`${t('learningHub:mediaPreview.skipBackward')} (J)`}
                aria-keyshortcuts="J"
                onClick={() => triggerCumulativeSeek(-SKIP_SECONDS)}
                disabled={!isReady}
                className={cn(overlayButtonClass, 'shrink-0')}
              >
                <ArrowCounterClockwise size={16} aria-hidden="true" />
              </DsButton>

              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('learningHub:mediaPreview.skipForward')}
                title={`${t('learningHub:mediaPreview.skipForward')} (L)`}
                aria-keyshortcuts="L"
                onClick={() => triggerCumulativeSeek(SKIP_SECONDS)}
                disabled={!isReady}
                className={cn(overlayButtonClass, 'shrink-0')}
              >
                <ArrowClockwise size={16} aria-hidden="true" />
              </DsButton>
            </>
          )}

          <span
            className={cn(
              'shrink-0 whitespace-nowrap font-mono tabular-nums text-white/90',
              stackTimes && 'flex flex-col text-center',
              isCompact ? 'ml-1 text-2xs' : 'ml-1.5 text-xs',
            )}
          >
            {formatMediaTime(displayedCurrentTime)}
            <span className="text-white/70">
              <span className={stackTimes ? 'sr-only' : undefined}> / </span>
              {isReady ? formatMediaTime(duration) : '--:--'}
            </span>
          </span>

          <div className="min-w-0 flex-1" />

          {/* 音量：支持 hover、点击与键盘聚焦展开滑杆，默认分屏及触屏均可直接调节 */}
          {!isUltraNarrow && (
            <div
              ref={volumeGroupRef}
              onBlur={handleVolumeGroupBlur}
              onPointerEnter={(event) => {
                if (event.pointerType === 'mouse') setVolumeOpen(true);
              }}
              onPointerLeave={(event) => {
                if (
                  event.pointerType === 'mouse' &&
                  !volumeGroupRef.current?.contains(document.activeElement)
                ) {
                  setVolumeOpen(false);
                }
              }}
              data-volume-open={volumeOpen ? 'true' : 'false'}
              className="relative flex shrink-0 items-center"
            >
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={
                  muted
                    ? t('learningHub:mediaPreview.unmute')
                    : t('learningHub:mediaPreview.mute')
                }
                aria-expanded={volumeOpen}
                title={
                  muted
                    ? t('learningHub:mediaPreview.unmute')
                    : t('learningHub:mediaPreview.mute')
                }
                onPointerDown={handleVolumeButtonPointerDown}
                onFocus={handleVolumeButtonFocus}
                onClick={handleVolumeButtonClick}
                className={overlayButtonClass}
              >
                <VolumeIcon size={16} aria-hidden="true" />
              </DsButton>
              <div
                data-testid="video-volume-slider-wrap"
                className={cn(
                  'absolute bottom-full left-1/2 z-10 -translate-x-1/2 rounded-lg bg-black/80 px-3 py-2',
                  volumeOpen ? 'flex' : 'hidden',
                )}
              >
                <Slider
                  value={[muted ? 0 : volume]}
                  max={1}
                  step={0.05}
                  onValueChange={handleVolumeSlider}
                  aria-label={t('learningHub:mediaPreview.volume')}
                  className="h-8 !w-24"
                />
              </div>
            </div>
          )}

          {extraControls}

          {quality && quality.options.length > 0 && (
            <QualityMenu
              options={quality.options}
              value={quality.value}
              onChange={quality.onChange}
              onOpenChange={setQualityMenuOpen}
            />
          )}

          <PlaybackRateMenu
            rate={rate}
            onRateChange={setRate}
            appearance="overlay"
            onOpenChange={setRateMenuOpen}
          />

          {!isCompact && (
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={t('learningHub:mediaPreview.loop')}
              aria-pressed={loop}
              title={t('learningHub:mediaPreview.loop')}
              onClick={toggleLoop}
              className={cn(overlayButtonClass, loop && 'bg-[var(--overlay-control-hover)]')}
            >
              <Repeat size={16} aria-hidden="true" />
            </DsButton>
          )}

          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            aria-label={
              isFullscreen
                ? t('learningHub:mediaPreview.exitFullscreen')
                : t('learningHub:mediaPreview.fullscreen')
            }
            title={
              isFullscreen
                ? t('learningHub:mediaPreview.exitFullscreen')
                : t('learningHub:mediaPreview.fullscreen')
            }
            onClick={() => void toggleFullscreen()}
            className={cn(overlayButtonClass, 'shrink-0')}
          >
            {isFullscreen ? (
              <ArrowsIn size={16} aria-hidden="true" />
            ) : (
              <ArrowsOut size={16} aria-hidden="true" />
            )}
          </DsButton>
        </div>
      </div>
    </div>
  );
};

export default VideoPlayer;

/**
 * useMediaPlayback — 音视频播放器共享状态 Hook
 *
 * 封装 HTMLMediaElement 的播放状态与控制动作：
 * - 播放/暂停、进度、时长、缓冲区间
 * - 音量 + 静音（localStorage 记忆，音视频共享同一偏好）
 * - 倍速、循环
 * - 缓冲指示（waiting/playing）
 * - isActive=false 时自动暂停（非活跃标签页不出声）
 * - 卸载时释放媒体解码器资源（pause + removeAttribute + load）
 *
 * 使用方以 key={src} 重挂载组件，保证切源时状态从零开始。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { claimPlayback, releasePlayback } from './playbackFocus';

/** 可选倍速档位 */
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

const VOLUME_STORAGE_KEY = 'dstu-media-player-volume';
const RATE_STORAGE_KEY = 'dstu-media-player-rate';
export const MEDIA_LOAD_TIMEOUT_MS = 30_000;

/** 播放进度写入 React state 的最小间隔（约 10Hz，避免 60fps 全量重渲染） */
export const PROGRESS_COMMIT_INTERVAL_MS = 100;

interface StoredVolume {
  volume: number;
  muted: boolean;
}

function loadStoredVolume(): StoredVolume {
  try {
    const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredVolume>;
      if (typeof parsed.volume === 'number' && isFinite(parsed.volume)) {
        return {
          volume: Math.min(1, Math.max(0, parsed.volume)),
          muted: Boolean(parsed.muted),
        };
      }
    }
  } catch {
    // localStorage 不可用时使用默认音量
  }
  return { volume: 1, muted: false };
}

function saveStoredVolume(volume: number, muted: boolean): void {
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, JSON.stringify({ volume, muted }));
  } catch {
    // 持久化失败不影响播放
  }
}

function loadStoredRate(): number {
  try {
    const parsed = Number(localStorage.getItem(RATE_STORAGE_KEY));
    // 仅接受当前档位集合内的值，避免旧版本残留的任意倍速
    if ((PLAYBACK_RATES as readonly number[]).includes(parsed)) {
      return parsed;
    }
  } catch {
    // localStorage 不可用时使用默认倍速
  }
  return 1;
}

function saveStoredRate(rate: number): void {
  try {
    localStorage.setItem(RATE_STORAGE_KEY, String(rate));
  } catch {
    // 持久化失败不影响播放
  }
}

// 同一页面只有一套系统播控。优先交给最近播放的实例，关闭时归还给仍在播放/可见的实例。
type SessionOwner = (selected: boolean) => void;
const sessionPlayers = new Map<SessionOwner, boolean>();
let sessionOwner: SessionOwner | undefined;

function selectSessionOwner() {
  let next: SessionOwner | undefined;
  for (const [player, playing] of sessionPlayers) {
    if (playing || !next || !sessionPlayers.get(next)) next = player;
  }
  if (next === sessionOwner) return;
  sessionOwner?.(false);
  sessionOwner = next;
  next?.(true);
}

export type MediaPlaybackError = 'timeout' | 'network' | 'decode' | 'unsupported' | 'media';

function playbackError(error: MediaError | null, rejection?: string): MediaPlaybackError {
  // Keep decoder messages and potentially signed source URLs out of the UI.
  switch (error?.code) {
    case 2: return 'network';
    case 3: return 'decode';
    case 4: return 'unsupported';
    default:
      if (rejection === 'NotSupportedError') return 'unsupported';
      return rejection === 'NetworkError' ? 'network' : 'media';
  }
}

export interface UseMediaPlaybackOptions {
  /** 媒体源 URL（filestream:// 转换后的 URL 或 blob URL） */
  src: string;
  /** 所属标签页是否活跃；变为 false 时默认自动暂停（除非 allowBackgroundPlayback 为 true） */
  isActive?: boolean;
  /** 允许切视图/切标签时继续在后台播放（纯音频或已开启后台听课） */
  allowBackgroundPlayback?: boolean;
  /** 媒体标题（用于锁屏 / 通知栏 MediaSession 元数据） */
  title?: string;
  /** 媒体作者/来源（用于 MediaSession 元数据） */
  artist?: string;
  /** 进度条、快捷键和系统媒体控件主动定位，不含恢复与外部引用。 */
  onManualSeek?: () => void;
  /** 媒体加载/解码失败回调 */
  onError?: (reason?: MediaPlaybackError) => void;
}

export function useMediaPlayback<T extends HTMLMediaElement>({
  src,
  isActive = true,
  allowBackgroundPlayback = false,
  title,
  artist = 'DeepStudent',
  onManualSeek,
  onError,
}: UseMediaPlaybackOptions) {
  const mediaRef = useRef<T | null>(null);
  const storedRef = useRef<StoredVolume>(loadStoredVolume());
  const storedRateRef = useRef(loadStoredRate());

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolumeState] = useState(storedRef.current.volume);
  const [muted, setMutedState] = useState(storedRef.current.muted);
  const [rate, setRateState] = useState(storedRateRef.current);
  const [loop, setLoopState] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isReady, setIsReady] = useState(false);

  const onErrorRef = useRef(onError);
  const activeRef = useRef(isActive);
  const playAttempt = useRef(0);
  const invalidatePlay = useCallback(() => { playAttempt.current++; }, []);
  const visibilityChangedAt = useRef(0);
  activeRef.current = isActive;
  useEventRegistry([
    { target: 'document', type: 'visibilitychange', listener: () => { visibilityChangedAt.current = Date.now(); } },
  ], []);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  // 装载新媒体源时应用持久化的音量/倍速偏好
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.volume = storedRef.current.volume;
    el.muted = storedRef.current.muted;
    el.defaultPlaybackRate = storedRateRef.current;
    el.playbackRate = storedRateRef.current;
  }, [src]);

  // 事件订阅：跟随 src 重建，保证状态与当前源一致
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;

    setIsReady(false);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    setIsBuffering(false);

    let lastProgress = Date.now();
    let failed = false;
    const fail = (reason: 'timeout' | 'media') => {
      if (failed) return;
      failed = true;
      // 错误提示出现后播放器可能仍挂载，且媒体失败不一定派发 pause。
      setIsPlaying(false);
      setIsBuffering(false);
      if (/^(?:bilistream:|https?:\/\/bilistream\.localhost\/|http:\/\/127\.0\.0\.1:\d+\/deepstudent-bili-stream\/v1\/)/.test(src)) {
        const details = {
          reason,
          mediaErrorCode: el.error?.code ?? null,
          readyState: el.readyState,
          networkState: el.networkState,
          currentTime: Number.isFinite(el.currentTime) ? el.currentTime : null,
          paused: el.paused,
          visibility: document.visibilityState,
        };
        // Do not log currentSrc or the decoder's message: either can contain signed URLs.
        console.error('[bilibili_player]', JSON.stringify(details));
        void invoke('report_frontend_log', {
          payload: { level: 'ERROR', kind: 'BILIBILI_PLAYBACK', component: 'useMediaPlayback', message: 'Bilibili playback failed', extra: details },
        }).catch(() => undefined);
      }
      invalidatePlay();
      onErrorRef.current?.(reason === 'timeout' ? reason : playbackError(el.error));
    };
    const noteProgress = () => {
      lastProgress = Date.now();
    };
    let previousTime = el.currentTime;
    let previousBuffered = 0;
    let waiting = false;
    const watchdog = window.setInterval(() => {
      lastProgress = Math.max(lastProgress, visibilityChangedAt.current);
      if (!activeRef.current || document.visibilityState === 'hidden') {
        noteProgress();
        return;
      }
      if (failed) return;
      if (el.currentTime !== previousTime) noteProgress();
      previousTime = el.currentTime;
      const stalled = !el.ended && (waiting || (!el.paused && el.readyState < 3));
      if ((el.readyState === 0 || stalled) && Date.now() - lastProgress >= MEDIA_LOAD_TIMEOUT_MS) {
        fail('timeout');
      }
    }, 1_000);

    const updateBuffered = () => {
      try {
        const ranges = el.buffered;
        if (ranges.length > 0) {
          const end = ranges.end(ranges.length - 1);
          if (end > previousBuffered) noteProgress();
          previousBuffered = end;
          setBufferedEnd(end);
        }
      } catch {
        // 部分状态下 buffered ranges 不可读
      }
    };

    const handleLoadedMetadata = () => {
      noteProgress();
      setDuration(isFinite(el.duration) ? el.duration : 0);
      setIsReady(true);
      updateBuffered();
    };
    const handleDurationChange = () => {
      setDuration(isFinite(el.duration) ? el.duration : 0);
    };
    const handleTimeUpdate = () => {
      setCurrentTime(el.currentTime);
      updateBuffered();
    };
    const handlePlay = () => { claimPlayback(el); noteProgress(); setIsPlaying(true); };
    const handlePause = () => {
      releasePlayback(el);
      invalidatePlay();
      // pause / ended 可能早于下一次 timeupdate 或节流后的动画帧。
      setCurrentTime(el.currentTime);
      waiting = false;
      setIsPlaying(false);
      setIsBuffering(false);
    };
    const handleWaiting = () => {
      if (!waiting) noteProgress();
      waiting = true;
      setIsBuffering(true);
    };
    const handlePlaying = () => {
      invalidatePlay();
      noteProgress();
      waiting = false;
      setIsPlaying(true);
      setIsBuffering(false);
    };
    const handleCanPlay = () => { waiting = false; setIsBuffering(false); };
    const handleProgress = () => updateBuffered();
    const handleVolumeChange = () => {
      setVolumeState(el.volume);
      setMutedState(el.muted);
    };
    const handleError = () => {
      fail('media');
    };

    el.addEventListener('loadedmetadata', handleLoadedMetadata);
    el.addEventListener('durationchange', handleDurationChange);
    el.addEventListener('timeupdate', handleTimeUpdate);
    el.addEventListener('play', handlePlay);
    el.addEventListener('pause', handlePause);
    el.addEventListener('ended', handlePause);
    el.addEventListener('waiting', handleWaiting);
    el.addEventListener('playing', handlePlaying);
    el.addEventListener('canplay', handleCanPlay);
    el.addEventListener('progress', handleProgress);
    el.addEventListener('volumechange', handleVolumeChange);
    el.addEventListener('error', handleError);

    return () => {
      invalidatePlay();
      releasePlayback(el);
      window.clearInterval(watchdog);
      el.removeEventListener('loadedmetadata', handleLoadedMetadata);
      el.removeEventListener('durationchange', handleDurationChange);
      el.removeEventListener('timeupdate', handleTimeUpdate);
      el.removeEventListener('play', handlePlay);
      el.removeEventListener('pause', handlePause);
      el.removeEventListener('ended', handlePause);
      el.removeEventListener('waiting', handleWaiting);
      el.removeEventListener('playing', handlePlaying);
      el.removeEventListener('canplay', handleCanPlay);
      el.removeEventListener('progress', handleProgress);
      el.removeEventListener('volumechange', handleVolumeChange);
      el.removeEventListener('error', handleError);
    };
  }, [src, invalidatePlay]);

  // 播放中刷新进度：timeupdate 仅约 4Hz（细进度条明显跳动），rAF 又是 60Hz
  // 的 React 重渲染（进度条/时间标签整棵子树每帧 render）。折中为 ~10Hz：
  // 视觉上足够平滑，渲染成本降为 rAF 直驱的 1/6。
  useEffect(() => {
    if (!isPlaying) return;
    let frame = 0;
    let lastCommit = 0;
    const tick = (now: number) => {
      if (now - lastCommit >= PROGRESS_COMMIT_INTERVAL_MS) {
        lastCommit = now;
        const el = mediaRef.current;
        if (el) {
          setCurrentTime(el.currentTime);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying]);

  // 卸载时 ref 已置空，保留本次挂载的元素。StrictMode 重放 effect 时仍在文档中，
  // 清空它的 src 会让正在使用的播放器失去媒体源。
  useEffect(() => {
    const el = mediaRef.current;
    return () => {
      if (!el || el.isConnected) return;
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, []);

  // 非活跃标签页自动暂停；纯音频或已开启后台听课时允许继续播放
  useEffect(() => {
    if (!isActive && !allowBackgroundPlayback) {
      invalidatePlay();
      mediaRef.current?.pause();
    }
  }, [isActive, allowBackgroundPlayback, invalidatePlay]);

  const requestPlay = useCallback((el: T, automatic: boolean) => {
    const attempt = ++playAttempt.current;
    void el.play().catch((err: unknown) => {
      const name = (err as DOMException | null)?.name;
      // 旧请求不得让已播放成功或主动暂停的播放器误入文件加载回退。
      if (attempt !== playAttempt.current || el !== mediaRef.current || name === 'AbortError') return;
      if (automatic && name === 'NotAllowedError') return;
      onErrorRef.current?.(playbackError(el.error, name));
    });
  }, []);

  const pause = useCallback(() => {
    invalidatePlay();
    mediaRef.current?.pause();
  }, [invalidatePlay]);

  const togglePlay = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    if (el.paused) requestPlay(el, false);
    else pause();
  }, [pause, requestPlay]);

  /** 外部驱动（引用跳转 / 转写面板点击）：开始播放，自动播放策略拒绝时静默 */
  const play = useCallback(() => {
    const el = mediaRef.current;
    if (el?.paused) requestPlay(el, true);
  }, [requestPlay]);

  const seekTo = useCallback((time: number) => {
    const el = mediaRef.current;
    if (!el) return;
    const max = isFinite(el.duration) ? el.duration : time;
    const clamped = Math.min(Math.max(0, time), max);
    el.currentTime = clamped;
    setCurrentTime(clamped);
  }, []);

  const seekManually = useCallback((time: number) => {
    onManualSeek?.();
    seekTo(time);
  }, [onManualSeek, seekTo]);

  const seekBy = useCallback(
    (delta: number) => {
      const el = mediaRef.current;
      if (!el) return;
      seekManually(el.currentTime + delta);
    },
    [seekManually],
  );

  const setVolume = useCallback((next: number) => {
    const el = mediaRef.current;
    const clamped = Math.min(1, Math.max(0, next));
    if (el) {
      el.volume = clamped;
      if (clamped > 0 && el.muted) {
        el.muted = false;
      }
    }
    setVolumeState(clamped);
    const nextMuted = clamped > 0 ? false : (el?.muted ?? false);
    setMutedState(nextMuted);
    saveStoredVolume(clamped, nextMuted);
  }, []);

  const toggleMute = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    const nextMuted = !el.muted;
    el.muted = nextMuted;
    setMutedState(nextMuted);
    saveStoredVolume(el.volume, nextMuted);
  }, []);

  const setRate = useCallback((next: number) => {
    const el = mediaRef.current;
    if (el) {
      // load() 会把实际倍速重置为 defaultPlaybackRate。长按加速不更改这个默认值。
      el.defaultPlaybackRate = next;
      el.playbackRate = next;
    }
    storedRateRef.current = next;
    setRateState(next);
    saveStoredRate(next);
  }, []);

  const toggleLoop = useCallback(() => {
    const el = mediaRef.current;
    setLoopState((prev) => {
      const next = !prev;
      if (el) {
        el.loop = next;
      }
      return next;
    });
  }, []);

  // 锁屏与通知栏播控（Media Session API）
  const eligible = isActive || (allowBackgroundPlayback && isPlaying);
  const [ownsSession, setOwnsSession] = useState(false);
  useEffect(() => {
    if (!eligible || typeof navigator === 'undefined' || !navigator.mediaSession) return;
    sessionPlayers.set(setOwnsSession, isPlaying);
    selectSessionOwner();
    return () => {
      sessionPlayers.delete(setOwnsSession);
      selectSessionOwner();
    };
  }, [eligible, isPlaying]);
  const mediaSessionActive = eligible && ownsSession;

  useEffect(() => {
    if (!mediaSessionActive) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    const ms = navigator.mediaSession;
    try {
      const displayTitle = (title || '').replace(/\.[^.]+$/, '') || title || 'DeepStudent';
      if (typeof MediaMetadata !== 'undefined') {
        ms.metadata = new MediaMetadata({
          title: displayTitle,
          artist,
        });
      } else {
        ms.metadata = { title: displayTitle, artist } as unknown as MediaMetadata;
      }
    } catch {
      // 部分 WebView 不支持 MediaMetadata 构造器
    }
    try {
      ms.playbackState = isPlaying ? 'playing' : 'paused';
    } catch {
      // 忽略不支持 playbackState 的环境
    }
    const currentMetadata = ms.metadata;
    return () => {
      if (ms.metadata !== currentMetadata) return;
      try {
        ms.playbackState = 'none';
        ms.metadata = null;
      } catch {
        // Older WebViews may not allow resetting media session metadata.
      }
    };
  }, [mediaSessionActive, title, artist, isPlaying]);

  useEffect(() => {
    if (!mediaSessionActive) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    const ms = navigator.mediaSession;
    if (typeof ms.setPositionState === 'function' && Number.isFinite(duration) && duration > 0) {
      try {
        ms.setPositionState({
          duration,
          playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
          position: Math.min(Math.max(0, currentTime), duration),
        });
      } catch {
        // 忽略 positionState 参数校验异常
      }
    }
  }, [mediaSessionActive, duration, rate, currentTime]);

  useEffect(() => {
    if (!mediaSessionActive) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !navigator.mediaSession) {
      return;
    }
    const ms = navigator.mediaSession;
    if (typeof ms.setActionHandler !== 'function') return;

    const safeSet = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // 个别平台不支持全部 action（如 seekto）
      }
    };

    safeSet('play', () => play());
    safeSet('pause', () => pause());
    safeSet('seekbackward', (details) => {
      seekBy(-(details?.seekOffset && details.seekOffset > 0 ? details.seekOffset : 10));
    });
    safeSet('seekforward', (details) => {
      seekBy(details?.seekOffset && details.seekOffset > 0 ? details.seekOffset : 10);
    });
    safeSet('seekto', (details) => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        seekManually(details.seekTime);
      }
    });

    return () => {
      safeSet('play', null);
      safeSet('pause', null);
      safeSet('seekbackward', null);
      safeSet('seekforward', null);
      safeSet('seekto', null);
    };
  }, [mediaSessionActive, play, pause, seekBy, seekManually]);

  return {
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
    seekBy,
    setVolume,
    toggleMute,
    setRate,
    toggleLoop,
  };
}

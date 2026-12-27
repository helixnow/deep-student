/**
 * MediaScrubber — 媒体进度条
 *
 * 相比通用 Slider 额外支持：
 * - 缓冲区间显示（双层轨道）
 * - hover/拖拽时轨道增高 + 显示 thumb（IINA 式安静默认态）
 * - overlay 外观（视频黑底悬浮控制条上使用白色系）
 * - 键盘 ←/→ ±5s、Home/End
 * - 时间标记（课中检查点 / 章节起点）与区间高亮（薄弱片段），只做展示不拦截拖动
 * - YouTube/Bilibili 级 160ms 延迟防抖缩略图预览 + 160px 横竖屏封顶尺寸 + 首帧未就绪防黑块闪烁
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/utils/cn';
import { formatMediaTime } from '../previewUtils';
import {
  HoverThumbnailPreviewController,
  type HoverPreviewSnapshot,
} from './playerMicroInteractions';

export interface MediaScrubberMarker {
  /** 秒 */
  at: number;
  /** checkpoint=课中检查点（按作答状态着色）；chapter=章节起点 */
  kind: 'checkpoint' | 'chapter';
  state?: 'pending' | 'correct' | 'wrong';
}

export interface MediaScrubberRange {
  /** 秒 */
  from: number;
  to: number;
}

export interface MediaScrubberProps {
  currentTime: number;
  duration: number;
  /** 已缓冲末端（秒） */
  bufferedEnd?: number;
  disabled?: boolean;
  /** default=安静原生风（语义色）；overlay=视频悬浮控制条（白色系） */
  appearance?: 'default' | 'overlay';
  ariaLabel: string;
  onSeek: (time: number) => void;
  className?: string;
  markers?: readonly MediaScrubberMarker[];
  /** 需要回看的区间（答错的检查点附近） */
  highlightRanges?: readonly MediaScrubberRange[];
  /** 可选：用于悬停 160ms 后解码预览帧的视频源 URL */
  previewSrc?: string;
  /** 可选：预览视频跨域属性 */
  previewCrossOrigin?: 'anonymous';
}

const MARKER_TONE: Record<NonNullable<MediaScrubberMarker['state']>, string> = {
  pending: 'bg-warning',
  correct: 'bg-success',
  wrong: 'bg-destructive',
};

// The video track has a fixed dark backing in both themes. Its markers
// must also stand out against buffered gray and already-played white.
const OVERLAY_MARKER_TONE: typeof MARKER_TONE = {
  pending: 'bg-amber-200',
  correct: 'bg-emerald-200',
  wrong: 'bg-red-200',
};

export const MediaScrubber: React.FC<MediaScrubberProps> = ({
  currentTime,
  duration,
  bufferedEnd = 0,
  disabled = false,
  appearance = 'default',
  ariaLabel,
  onSeek,
  className,
  markers,
  highlightRanges,
  previewSrc,
  previewCrossOrigin,
}) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekTimeRef = useRef<number>(0);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const dragPointerRef = useRef<number | null>(null);

  const syncPreviewFrame = useCallback(() => {
    const video = previewVideoRef.current;
    if (!video) return;
    const targetTime = pendingSeekTimeRef.current;
    try {
      if (Math.abs(video.currentTime - targetTime) >= 0.05) {
        video.currentTime = targetTime;
      }
    } catch {
      // 元数据未就绪时由 onLoadedMetadata 补做一次 seek
    }
  }, []);

  // 时间标签随指针移动，预览视频只同步控制器节流后请求的帧。
  const attachPreviewVideo = useCallback((video: HTMLVideoElement | null) => {
    previewVideoRef.current = video;
    syncPreviewFrame();
  }, [syncPreviewFrame]);

  const hoverControllerRef = useRef<HoverThumbnailPreviewController | null>(null);
  if (hoverControllerRef.current === null) {
    hoverControllerRef.current = new HoverThumbnailPreviewController({
      onDecodeRequest: (targetTime) => {
        pendingSeekTimeRef.current = targetTime;
        syncPreviewFrame();
      },
      onStateChange: (snapshot) => {
        setHoverSnapshot(snapshot);
      },
    });
  }

  const [hoverSnapshot, setHoverSnapshot] = useState<HoverPreviewSnapshot>(() =>
    hoverControllerRef.current!.getSnapshot(),
  );

  useEffect(() => {
    const controller = hoverControllerRef.current;
    return () => {
      controller?.dispose();
    };
  }, []);

  // 失败后同一来源只显示时间，避免每次悬停都重试。
  useEffect(() => {
    setPreviewFailed(false);
    hoverControllerRef.current?.leaveHover();
  }, [previewSrc]);

  const seekable = !disabled && isFinite(duration) && duration > 0;

  const updateHoverFromClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || !isFinite(duration) || duration <= 0) return;
      const rect = track.getBoundingClientRect();
      const trackWidth = rect.width > 0 ? rect.width : track.clientWidth || 160;
      const pointerOffsetX = clientX - rect.left;
      hoverControllerRef.current?.updateHover({
        pointerOffsetX,
        trackWidth,
        duration,
      });
    },
    [duration],
  );

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || !isFinite(duration) || duration <= 0) return;
      const rect = track.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      onSeek(ratio * duration);
    },
    [duration, onSeek],
  );

  const handlePointerEnter = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seekable) return;
      const pointerType =
        event.pointerType || (event.nativeEvent as { pointerType?: string })?.pointerType;
      if (pointerType === 'touch' && !isDragging) return;
      updateHoverFromClientX(event.clientX);
    },
    [seekable, isDragging, updateHoverFromClientX],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seekable || dragPointerRef.current !== null || (event.button != null && event.button !== 0)) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      dragPointerRef.current = event.pointerId;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // pointer capture 不可用时退化为点击定位
      }
      setIsDragging(true);
      updateHoverFromClientX(event.clientX);
      seekFromClientX(event.clientX);
    },
    [seekable, updateHoverFromClientX, seekFromClientX],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seekable || (dragPointerRef.current !== null && dragPointerRef.current !== event.pointerId)) return;
      if (event.pointerType !== 'touch' || isDragging) {
        updateHoverFromClientX(event.clientX);
      }
      if (dragPointerRef.current === event.pointerId) seekFromClientX(event.clientX);
    },
    [seekable, isDragging, updateHoverFromClientX, seekFromClientX],
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (dragPointerRef.current !== event.pointerId) return;
      dragPointerRef.current = null;
      if (event.pointerType !== 'mouse') hoverControllerRef.current?.leaveHover();
      setIsDragging(false);
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // capture 已释放时忽略
      }
    },
    [],
  );

  const handlePointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (dragPointerRef.current !== event.pointerId) return;
      handlePointerUp(event);
      hoverControllerRef.current?.leaveHover();
    },
    [handlePointerUp],
  );

  const handlePointerLeave = useCallback(() => {
    hoverControllerRef.current?.leaveHover();
  }, []);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!seekable) return;
      switch (event.key) {
        case 'ArrowLeft':
        case 'ArrowDown':
          event.preventDefault();
          event.stopPropagation();
          onSeek(Math.max(0, currentTime - 5));
          break;
        case 'ArrowRight':
        case 'ArrowUp':
          event.preventDefault();
          event.stopPropagation();
          onSeek(Math.min(duration, currentTime + 5));
          break;
        case 'Home':
          event.preventDefault();
          onSeek(0);
          break;
        case 'End':
          event.preventDefault();
          onSeek(duration);
          break;
        default:
          break;
      }
    },
    [seekable, currentTime, duration, onSeek],
  );

  const playedPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const overlay = appearance === 'overlay';
  const showHoverPreview = seekable && hoverSnapshot.isHovering &&
    (isDragging || !window.matchMedia?.('(hover: none)')?.matches);
  const showThumbnailVideo = Boolean(previewSrc) && !previewFailed && hoverSnapshot.isDecodeActive;

  return (
    <div
      ref={trackRef}
      role="slider"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, Math.floor(duration))}
      aria-valuenow={Math.max(0, Math.floor(currentTime))}
      aria-valuetext={seekable ? `${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}` : undefined}
      aria-disabled={!seekable || undefined}
      tabIndex={seekable ? 0 : -1}
      className={cn(
        'group/scrubber relative flex h-4 w-full touch-none select-none items-center outline-none',
        // 触屏命中区扩到 ≥44px（视觉轨道仍是细线，透明区域承担命中）
        '[@media(pointer:coarse)]:min-h-11',
        // 视频焦点环沿可见轨道绘制。透明的触控区域更高，描边会压住短横屏字幕。
        overlay
          ? 'before:absolute before:inset-x-0 before:h-3 before:rounded-full before:bg-black/90 focus-visible:before:ring-2 focus-visible:before:ring-white focus-visible:before:ring-offset-2 focus-visible:before:ring-offset-black'
          : 'rounded-full focus-visible:ring-2 focus-visible:ring-ring/40',
        seekable ? 'cursor-pointer' : 'cursor-default opacity-50',
        className,
      )}
      onPointerEnter={handlePointerEnter}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}
    >
      {/* 时间胶囊立即显示，可用的缩略图源在悬停 160ms 后开始解码。 */}
      {showHoverPreview && (
        <div
          aria-hidden="true"
          data-testid="scrubber-hover-preview"
          data-decode-active={showThumbnailVideo ? 'true' : 'false'}
          className="pointer-events-none absolute bottom-full z-30 mb-2.5 flex -translate-x-1/2 flex-col items-center"
          style={{ left: `${hoverSnapshot.clampedCenterX}px` }}
        >
          {showThumbnailVideo ? (
            <div
              data-testid="scrubber-preview-box"
              className="relative overflow-hidden rounded border border-white/40 bg-black shadow-lg"
              style={{
                width: `${hoverSnapshot.dimensions.width}px`,
                height: `${hoverSnapshot.dimensions.height}px`,
              }}
            >
              <video
                ref={attachPreviewVideo}
                data-testid="scrubber-preview-video"
                data-media-preview="true"
                aria-hidden="true"
                data-ready={hoverSnapshot.isFirstFrameReady ? 'true' : 'false'}
                src={previewSrc}
                crossOrigin={previewCrossOrigin}
                preload="metadata"
                muted
                playsInline
                className={cn(
                  'block h-full w-full object-cover transition-opacity duration-150 motion-reduce:transition-none',
                  hoverSnapshot.isFirstFrameReady ? 'opacity-100' : 'opacity-0',
                )}
                onError={(event) => {
                  event.stopPropagation();
                  setPreviewFailed(true);
                }}
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget;
                  if (video.videoWidth > 0 && video.videoHeight > 0) {
                    hoverControllerRef.current?.setVideoMetadata(
                      video.videoWidth,
                      video.videoHeight,
                    );
                  }
                  syncPreviewFrame();
                }}
                onLoadedData={() => {
                  hoverControllerRef.current?.markFirstFrameReady(true);
                }}
                onSeeked={() => {
                  hoverControllerRef.current?.markFirstFrameReady(true);
                }}
              />
              <span
                data-testid="scrubber-preview-time"
                className="absolute bottom-1 left-1/2 -translate-x-1/2 rounded bg-black/80 px-1.5 py-0.5 font-mono text-2xs leading-4 tabular-nums text-white"
              >
                {formatMediaTime(hoverSnapshot.targetTime)}
              </span>
            </div>
          ) : (
            <span
              data-testid="scrubber-preview-time"
              className="rounded bg-black/80 px-1.5 py-0.5 font-mono text-2xs leading-4 tabular-nums text-white shadow-sm"
            >
              {formatMediaTime(hoverSnapshot.targetTime)}
            </span>
          )}
        </div>
      )}

      <div
        className={cn(
          'relative h-1 w-full overflow-hidden rounded-full transition-[height] duration-150 motion-reduce:transition-none',
          'group-hover/scrubber:h-1.5',
          isDragging && 'h-1.5',
          overlay ? 'bg-neutral-900 ring-1 ring-neutral-500' : 'bg-muted',
        )}
      >
        {/* 缓冲层 */}
        <div
          className={cn(
            'absolute inset-y-0 left-0 rounded-full',
            overlay ? 'bg-neutral-500' : 'bg-muted-foreground/25',
          )}
          style={{ width: `${bufferedPct}%` }}
        />
        {/* 需回看区间 */}
        {duration > 0 && highlightRanges?.map((range) => {
          const left = Math.max(0, Math.min(100, (range.from / duration) * 100));
          const right = Math.max(left, Math.min(100, (range.to / duration) * 100));
          return (
            <div
              key={`${range.from}-${range.to}`}
              aria-hidden="true"
              data-scrubber-range=""
              className={cn('absolute inset-y-0', overlay ? 'bg-red-200' : 'bg-destructive/45')}
              style={{ left: `${left}%`, width: `${right - left}%` }}
            />
          );
        })}
        {/* 已播放层 */}
        <div
          className={cn(
            'absolute inset-y-0 left-0 rounded-full',
            overlay ? 'bg-white' : 'bg-primary',
          )}
          style={{ width: `${playedPct}%` }}
        />
      </div>
      {/* 时间标记：检查点为圆点（按作答状态着色），章节为细竖线 */}
      {duration > 0 && markers?.map((marker, index) => (
        <span
          key={`${marker.kind}-${marker.at}-${index}`}
          aria-hidden="true"
          data-scrubber-marker={marker.kind}
          data-state={marker.state}
          className={cn(
            'pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2',
            marker.kind === 'checkpoint'
              ? cn(
                  'h-2 w-2 rounded-full',
                  overlay ? 'ring-2 ring-black' : 'ring-1 ring-background',
                  (overlay ? OVERLAY_MARKER_TONE : MARKER_TONE)[marker.state ?? 'pending'],
                )
              : cn('h-2.5 w-0.5 rounded-full', overlay ? 'bg-white ring-1 ring-black' : 'bg-foreground/40'),
          )}
          style={{ left: `${Math.max(0, Math.min(100, (marker.at / duration) * 100))}%` }}
        />
      ))}
      {/* Thumb：默认隐藏，hover/拖拽/聚焦时淡入；触屏无 hover → 常显作为可拖提示 */}
      <div
        className={cn(
          'pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full',
          'opacity-0 transition-opacity duration-150 motion-reduce:transition-none',
          'group-hover/scrubber:opacity-100 group-focus-visible/scrubber:opacity-100',
          seekable && '[@media(pointer:coarse)]:opacity-100',
          isDragging && 'opacity-100',
          overlay ? 'bg-white' : 'bg-primary',
        )}
        style={{ left: `${playedPct}%` }}
      />
    </div>
  );
};

export default MediaScrubber;

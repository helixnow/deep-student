/**
 * AudioPlayer — 音频预览播放器（Learning Hub 文件预览）
 *
 * 居中卡片式布局：封面占位 + 文件名 + 进度条 + 控制条。
 * 能力：播放/暂停、±10s、可拖进度、倍速、循环、音量+静音（记忆）、
 * 快捷键（J K L / 空格 / ← → / M）、缓冲指示。
 */

import React, { useCallback, useEffect, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MusicNotes,
  Play,
  Pause,
  ArrowCounterClockwise,
  ArrowClockwise,
  SpeakerHigh,
  SpeakerLow,
  SpeakerX,
  Repeat,
  CircleNotch,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { Slider } from '@/components/ui/shad/Slider';
import { formatMediaTime } from '../previewUtils';
import { useMediaPlayback, type MediaPlaybackError } from './useMediaPlayback';
import { MediaScrubber, type MediaScrubberMarker, type MediaScrubberRange } from './MediaScrubber';
import { PlaybackRateMenu } from './PlaybackRateMenu';
import { hasShortcutModifier, isInteractiveShortcutTarget, isPlayerInputEvent, SKIP_SECONDS } from './mediaShortcuts';
import type { MediaPlayerHandle, MediaPlayerStatus } from './mediaPlayerHandle';

export interface AudioPlayerProps {
  src: string;
  fileName: string;
  /** 文件大小等附加信息（已格式化） */
  meta?: string;
  /** 格式兼容性提示（可能无法播放的容器/编码） */
  compatibilityHint?: string;
  /** 所属标签页是否活跃；默认允许纯音频后台续播（allowBackgroundPlayback=true） */
  isActive?: boolean;
  /** 是否允许切视图后继续后台播放（纯音频默认 true） */
  allowBackgroundPlayback?: boolean;
  onError: (reason?: MediaPlaybackError) => void;
  /** 外部驱动句柄（转写面板点击跳转、引用跳转） */
  handleRef?: React.Ref<MediaPlayerHandle>;
  /** 播放状态变化（~10Hz，用于字幕跟随高亮与断点续播） */
  onStatusChange?: (status: MediaPlayerStatus) => void;
  onManualSeek?: () => void;
  /** 紧凑布局（与字幕面板同屏时缩小封面与留白） */
  compact?: boolean;
  /** 进度条上的时间标记（检查点 / 章节）与需回看区间 */
  scrubberMarkers?: readonly MediaScrubberMarker[];
  scrubberHighlights?: readonly MediaScrubberRange[];
}

export const AudioPlayer: React.FC<AudioPlayerProps> = ({
  src,
  fileName,
  meta,
  compatibilityHint,
  isActive = true,
  allowBackgroundPlayback = true,
  onError,
  handleRef,
  onStatusChange,
  onManualSeek,
  compact = false,
  scrubberMarkers,
  scrubberHighlights,
}) => {
  const { t } = useTranslation(['learningHub']);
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
    seekBy,
    setVolume,
    toggleMute,
    setRate,
    toggleLoop,
  } = useMediaPlayback<HTMLAudioElement>({
    src,
    isActive,
    allowBackgroundPlayback,
    title: fileName,
    onManualSeek,
    onError,
  });

  useImperativeHandle(
    handleRef,
    () => ({
      getElement: () => mediaRef.current,
      seekTo,
      play,
      pause,
    }),
    [mediaRef, seekTo, play, pause],
  );

  useEffect(() => {
    onStatusChange?.({ currentTime, duration, isPlaying, isReady, isBuffering });
  }, [onStatusChange, currentTime, duration, isPlaying, isReady, isBuffering]);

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
          seekBy(-SKIP_SECONDS);
          break;
        case 'l':
        case 'L':
        case 'ArrowRight':
          if (onControl && event.key === 'ArrowRight') return;
          event.preventDefault();
          seekBy(SKIP_SECONDS);
          break;
        case 'm':
        case 'M':
          event.preventDefault();
          toggleMute();
          break;
        default:
          break;
      }
    },
    [togglePlay, seekBy, toggleMute],
  );

  const handleVolumeSlider = useCallback(
    (value: number[]) => {
      if (typeof value[0] === 'number') {
        setVolume(value[0]);
      }
    },
    [setVolume],
  );

  const VolumeIcon = muted || volume === 0 ? SpeakerX : volume < 0.5 ? SpeakerLow : SpeakerHigh;
  const showSpinner = !isReady || isBuffering;

  return (
    <div className="h-full min-h-0 overflow-auto bg-background">
      <div className={cn('flex min-h-full min-w-full items-center justify-center max-[360px]:!px-[4px]', compact ? 'p-2 sm:p-3' : 'p-3 sm:p-6')}>
        <div
          role="group"
          aria-label={fileName}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          className={cn(
            '@container/audio-player ui-rise-in w-full max-w-md rounded-2xl border border-border/30 bg-foreground/[0.015]',
            compact ? 'p-2.5 sm:p-3.5' : 'p-3.5 sm:p-6',
            'max-[360px]:!px-[6px]',
            'outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
          )}
        >
          <audio ref={mediaRef} src={src} data-ds-managed-media="true" preload="metadata" />

          <div className={cn('flex flex-col items-center', compact ? 'gap-2' : 'gap-4 sm:gap-5')}>
          {/* 克制单色音频图标（紧凑模式下小屏收起装饰图标释放纵向留白） */}
          <MusicNotes
            size={compact ? 22 : 36}
            weight="regular"
            className={cn('text-muted-foreground/65', compact && 'max-sm:hidden')}
            aria-hidden="true"
          />

          {/* 文件名 + 附加信息 */}
          <div className="w-full space-y-1 text-center">
            <h3 className="truncate text-sm font-medium text-foreground" title={fileName}>
              {fileName}
            </h3>
            {meta && <p className="text-xs text-muted-foreground">{meta}</p>}
            {compatibilityHint && (
              <p className="text-xs text-warning">{compatibilityHint}</p>
            )}
          </div>

          {/* 进度条 + 时间 */}
          <div className="w-full space-y-1.5">
            <MediaScrubber
              currentTime={currentTime}
              duration={duration}
              bufferedEnd={bufferedEnd}
              disabled={!isReady}
              ariaLabel={t('learningHub:mediaPreview.progress')}
              onSeek={seekManually}
              markers={scrubberMarkers}
              highlightRanges={scrubberHighlights}
            />
            <div className="flex justify-between font-mono text-xs tabular-nums text-muted-foreground">
              <span>{formatMediaTime(currentTime)}</span>
              <span>{isReady ? formatMediaTime(duration) : '--:--'}</span>
            </div>
          </div>

          {/* 控制条：弹性单行排布（替代三等分 grid-cols-3，消除 360px 窄屏下中栏溢出与相邻按钮 4px 重叠） */}
          <div className="flex w-full min-w-0 items-center justify-between gap-1 max-[360px]:gap-[2px]">
            <div className="flex shrink-0 items-center gap-1 max-[360px]:gap-[2px]">
              <PlaybackRateMenu rate={rate} onRateChange={setRate} />
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('learningHub:mediaPreview.loop')}
                aria-pressed={loop}
                title={t('learningHub:mediaPreview.loop')}
                onClick={toggleLoop}
                className={cn(
                  'shrink-0',
                  loop && 'bg-[var(--interactive-hover)] text-primary',
                )}
              >
                <Repeat size={16} aria-hidden="true" />
              </DsButton>
            </div>

            <div className="flex shrink-0 items-center justify-center gap-1 max-[360px]:gap-[2px] @[360px]/audio-player:gap-2">
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('learningHub:mediaPreview.skipBackward')}
                title={`${t('learningHub:mediaPreview.skipBackward')} (J)`}
                aria-keyshortcuts="J"
                onClick={() => seekBy(-SKIP_SECONDS)}
                disabled={!isReady}
                className="shrink-0"
              >
                <ArrowCounterClockwise size={16} aria-hidden="true" />
              </DsButton>

              <DsButton
                variant="ghost"
                size="md"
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
                className="shrink-0 rounded-full border-transparent bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground"
              >
                {showSpinner ? (
                  <CircleNotch size={20} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : isPlaying ? (
                  <Pause size={20} weight="fill" aria-hidden="true" />
                ) : (
                  <Play size={20} weight="fill" className="ml-0.5" aria-hidden="true" />
                )}
              </DsButton>

              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={t('learningHub:mediaPreview.skipForward')}
                title={`${t('learningHub:mediaPreview.skipForward')} (L)`}
                aria-keyshortcuts="L"
                onClick={() => seekBy(SKIP_SECONDS)}
                disabled={!isReady}
                className="shrink-0"
              >
                <ArrowClockwise size={16} aria-hidden="true" />
              </DsButton>
            </div>

            <div className="flex shrink-0 items-center justify-end gap-1">
              <DsButton
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={
                  muted
                    ? t('learningHub:mediaPreview.unmute')
                    : t('learningHub:mediaPreview.mute')
                }
                title={
                  muted
                    ? t('learningHub:mediaPreview.unmute')
                    : t('learningHub:mediaPreview.mute')
                }
                onClick={toggleMute}
                className="shrink-0"
              >
                <VolumeIcon size={16} aria-hidden="true" />
              </DsButton>
              {/* 触屏与窄容器隐藏 64px 微型滑杆（手指不可精确操作且挤压传输按钮），保留静音钮 */}
              <Slider
                value={[muted ? 0 : volume]}
                max={1}
                step={0.05}
                onValueChange={handleVolumeSlider}
                aria-label={t('learningHub:mediaPreview.volume')}
                className="hidden w-16 @[380px]/audio-player:flex [@media(pointer:coarse)]:!hidden"
              />
            </div>
          </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AudioPlayer;

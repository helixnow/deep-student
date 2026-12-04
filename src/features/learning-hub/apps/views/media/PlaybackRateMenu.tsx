/**
 * PlaybackRateMenu — 倍速选择（Popover 菜单）
 *
 * 视频全屏时 body portal 不在 top layer 内，因此 overlay 外观使用
 * portal={false} 并锚定在触发器上方，保证全屏内可见。
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from '@phosphor-icons/react';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/shad/Popover';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import { PLAYBACK_RATES } from './useMediaPlayback';

export interface PlaybackRateMenuProps {
  rate: number;
  onRateChange: (rate: number) => void;
  appearance?: 'default' | 'overlay';
  /** 菜单开合通知（视频控制条据此在菜单打开期间暂停自动隐藏） */
  onOpenChange?: (open: boolean) => void;
}

const formatRate = (rate: number): string => `${rate}×`;

export const PlaybackRateMenu: React.FC<PlaybackRateMenuProps> = ({
  rate,
  onRateChange,
  appearance = 'default',
  onOpenChange,
}) => {
  const { t } = useTranslation(['learningHub']);
  const [open, setOpen] = useState(false);
  const overlay = appearance === 'overlay';
  const label = t('learningHub:mediaPreview.playbackRate');

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <DsButton
          variant="ghost"
          size="sm"
          aria-label={label}
          title={label}
          className={cn(
            'min-w-[var(--touch-target-size)] shrink-0 px-1.5 text-xs font-medium tabular-nums sm:px-2 lg:min-w-0',
            overlay && 'text-white hover:bg-[var(--overlay-control-hover)]',
          )}
        >
          {formatRate(rate)}
        </DsButton>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        portal={!overlay}
        className={cn(
          'min-w-[108px] rounded-xl border border-border/45 bg-popover/95 p-1 shadow-md backdrop-blur-md',
          overlay && 'bottom-full mb-2',
        )}
      >
        <div role="menu" aria-label={label}>
          {PLAYBACK_RATES.map((option) => (
            <DsButton
              key={option}
              type="button"
              variant="ghost"
              size="sm"
              role="menuitemradio"
              aria-checked={option === rate}
              onClick={() => {
                onRateChange(option);
                handleOpenChange(false);
              }}
              className={cn(
                'flex h-auto w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-xs tabular-nums',
                '[@media(pointer:coarse)]:min-h-11',
                'hover:bg-[var(--interactive-hover)]',
                option === rate ? 'bg-primary/10 font-medium text-primary' : 'text-foreground',
              )}
            >
              <span>{formatRate(option)}</span>
              {option === rate && <Check size={14} aria-hidden="true" />}
            </DsButton>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};

export default PlaybackRateMenu;

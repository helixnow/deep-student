/** 使用共享浮层的视口避让与全屏容器，窄屏和短横屏将九档排成三列。 */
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
  const triggerRef = React.useRef<HTMLButtonElement>(null);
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
          ref={triggerRef}
          aria-label={label}
          title={label}
          className={cn(
            'min-w-[var(--touch-target-size)] shrink-0 px-1.5 text-xs font-medium tabular-nums sm:px-2 lg:min-w-0',
            overlay && '!w-12 !min-w-12 !px-0 text-white hover:bg-[var(--overlay-control-hover)]',
          )}
        >
          {formatRate(rate)}
        </DsButton>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        collisionPadding={16}
        className={cn(
          '!min-w-[108px] max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain rounded-xl border border-border/45 bg-popover/95 p-1 shadow-md backdrop-blur-md',
          'max-sm:w-[min(18rem,calc(100vw-2rem))] [@media(max-height:520px)]:w-[min(18rem,calc(100vw-2rem))]',
        )}
      >
        <div
          role="menu"
          aria-label={label}
          className="grid gap-0.5 max-sm:grid-cols-3 [@media(max-height:520px)]:grid-cols-3"
          onKeyDown={(event) => {
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
            const index = items.indexOf(document.activeElement as HTMLElement);
            if (index < 0) return;
            const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(' ').length;
            const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: columns, ArrowUp: -columns }[event.key];
            if (delta == null) return;
            event.preventDefault();
            event.stopPropagation();
            items[(index + delta + items.length) % items.length]?.focus();
          }}
        >
          {PLAYBACK_RATES.map((option) => (
            <DsButton
              key={option}
              type="button"
              variant="ghost"
              size="sm"
              role="menuitemradio"
              aria-checked={option === rate}
              autoFocus={option === rate}
              onClick={() => {
                onRateChange(option);
                handleOpenChange(false);
                triggerRef.current?.focus({ preventScroll: true });
              }}
              className={cn(
                'flex h-auto w-full items-center justify-center !gap-1 rounded-lg !px-1.5 py-1.5 text-xs tabular-nums',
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

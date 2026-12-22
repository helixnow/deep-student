import React from 'react';
import { useTranslation } from 'react-i18next';
import { CaretLeft, CaretRight } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { preferredScrollBehavior } from '@/styles/motion-springs';
import { cn } from '@/utils/cn';

export const reviewSourceLinkClass =
  'shrink-0 gap-1.5 border-0 !bg-transparent px-1.5 text-xs font-normal tabular-nums text-muted-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:text-primary focus-visible:underline focus-visible:ring-inset active:text-primary [@media(pointer:coarse)]:min-w-[var(--touch-target-size)]';

/** Keep the source text intact. Only the edges with more content get a fade and a scroll control. */
export function ReviewSourceRow({ label, children }: { label: string; children: React.ReactNode }) {
  const { t } = useTranslation('common');
  const viewport = React.useRef<HTMLDivElement>(null);
  const [left, setLeft] = React.useState(false);
  const [right, setRight] = React.useState(false);
  const measure = React.useCallback(() => {
    const el = viewport.current;
    if (!el) return;
    const overflow = el.scrollWidth - el.clientWidth;
    setLeft(overflow > 1 && el.scrollLeft > 1);
    setRight(overflow > 1 && overflow - el.scrollLeft > 1);
  }, []);

  React.useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [measure]);

  const edge = 'var(--source-edge)';
  const start = left ? `transparent calc(${edge} - 8px), black calc(${edge} + 8px)` : 'black';
  const end = right ? `black calc(100% - ${edge} - 8px), transparent calc(100% - ${edge} + 8px)` : 'black';
  const mask = left || right ? `linear-gradient(to right, ${start}, ${end})` : undefined;
  const arrow = (back: boolean) => {
    const Icon = back ? CaretLeft : CaretRight;
    return (
      <DsButton
        type="button" size="sm" variant="ghost" iconOnly
        aria-label={t(back ? 'actions.scrollLeft' : 'actions.scrollRight')}
        className={cn(
          'absolute inset-y-0 !h-full !w-[var(--source-edge)] border-0 !bg-transparent p-0 hover:text-primary focus-visible:ring-inset',
          back ? 'left-0' : 'right-0',
        )}
        onClick={event => {
          const el = viewport.current;
          if (!el) return;
          const width = event.currentTarget.offsetWidth;
          const page = Math.max(width, el.clientWidth - 2 * width);
          el.scrollBy({ left: back ? -page : page, behavior: preferredScrollBehavior() });
        }}
      >
        <Icon size={14} aria-hidden="true" />
      </DsButton>
    );
  };
  return (
    <div
      role="group"
      aria-label={label}
      className="relative min-w-0 max-w-full [--source-edge:1.5rem] [@media(pointer:coarse)]:[--source-edge:2.75rem]"
      data-no-screen-swipe
      onClick={event => event.stopPropagation()}
    >
      <div
        ref={viewport}
        onScroll={measure}
        className="scrollbar-none overflow-x-auto overscroll-x-contain scroll-px-14"
        style={{ maskImage: mask, WebkitMaskImage: mask }}
      >
        <div className="flex w-max items-center gap-2 whitespace-nowrap">{children}</div>
      </div>
      {left && arrow(true)}
      {right && arrow(false)}
    </div>
  );
}

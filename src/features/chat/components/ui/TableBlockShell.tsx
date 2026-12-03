import React, { useEffect, useRef } from 'react';
import { cn } from '@/utils/cn';

export interface TableBlockShellProps extends React.HTMLAttributes<HTMLDivElement> {
  tableClassName?: string;
  tableProps?: React.TableHTMLAttributes<HTMLTableElement>;
}

/**
 * Updates left/right horizontal overflow cue attributes on a non-scrolling wrapper
 * without triggering React re-renders or subscribing to theme mutations.
 */
export function syncHorizontalScrollCue(
  wrapper: HTMLElement | null,
  scroller: HTMLElement | null,
): void {
  if (!wrapper || !scroller) return;
  const maxScrollLeft = scroller.scrollWidth - scroller.clientWidth;
  const canScrollLeft = scroller.scrollLeft > 1;
  const canScrollRight = maxScrollLeft > 1 && scroller.scrollLeft < maxScrollLeft - 1;

  const hasLeft = wrapper.hasAttribute('data-scroll-overflow-left');
  if (canScrollLeft !== hasLeft) {
    if (canScrollLeft) {
      wrapper.setAttribute('data-scroll-overflow-left', 'true');
    } else {
      wrapper.removeAttribute('data-scroll-overflow-left');
    }
  }

  const hasRight = wrapper.hasAttribute('data-scroll-overflow-right');
  if (canScrollRight !== hasRight) {
    if (canScrollRight) {
      wrapper.setAttribute('data-scroll-overflow-right', 'true');
    } else {
      wrapper.removeAttribute('data-scroll-overflow-right');
    }
  }
}

interface HorizontalScrollCueEntry {
  wrapper: HTMLElement;
  scroller: HTMLElement;
}

// 共享两阶段 FastDOM rAF 批处理器：
// 把同一帧内数十个表格/块级公式的 scrollWidth 测量合并为「先全部读、再统一写」，
// 消除 F5 恢复长对话时的强制同步回流风暴（layout thrashing）。
const pendingCueEntries = new Set<HorizontalScrollCueEntry>();
let sharedCueRafId: number | null = null;
const observedTargetToEntry = new WeakMap<Element, HorizontalScrollCueEntry>();
let sharedResizeObserver: ResizeObserver | null = null;

function flushHorizontalScrollCueBatch(): void {
  sharedCueRafId = null;
  if (pendingCueEntries.size === 0) return;

  const batch = Array.from(pendingCueEntries);
  pendingCueEntries.clear();

  // Phase 1: 集中读取几何信息（最多触发一次 layout）
  const measurements: Array<{
    wrapper: HTMLElement;
    canScrollLeft: boolean;
    canScrollRight: boolean;
  }> = [];

  for (const entry of batch) {
    if (!entry.wrapper.isConnected || !entry.scroller.isConnected) continue;
    const { scroller, wrapper } = entry;
    const maxScrollLeft = scroller.scrollWidth - scroller.clientWidth;
    measurements.push({
      wrapper,
      canScrollLeft: scroller.scrollLeft > 1,
      canScrollRight: maxScrollLeft > 1 && scroller.scrollLeft < maxScrollLeft - 1,
    });
  }

  // Phase 2: 集中写入发生变化的 DOM 属性
  for (const item of measurements) {
    const hasLeft = item.wrapper.hasAttribute('data-scroll-overflow-left');
    if (item.canScrollLeft !== hasLeft) {
      if (item.canScrollLeft) {
        item.wrapper.setAttribute('data-scroll-overflow-left', 'true');
      } else {
        item.wrapper.removeAttribute('data-scroll-overflow-left');
      }
    }
    const hasRight = item.wrapper.hasAttribute('data-scroll-overflow-right');
    if (item.canScrollRight !== hasRight) {
      if (item.canScrollRight) {
        item.wrapper.setAttribute('data-scroll-overflow-right', 'true');
      } else {
        item.wrapper.removeAttribute('data-scroll-overflow-right');
      }
    }
  }
}

function scheduleHorizontalScrollCueEntry(entry: HorizontalScrollCueEntry): void {
  pendingCueEntries.add(entry);
  if (typeof requestAnimationFrame !== 'function') {
    flushHorizontalScrollCueBatch();
    return;
  }
  if (sharedCueRafId === null) {
    sharedCueRafId = requestAnimationFrame(flushHorizontalScrollCueBatch);
  }
}

function getSharedResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver !== 'function') return null;
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const roEntry of entries) {
        const entry = observedTargetToEntry.get(roEntry.target);
        if (entry) {
          scheduleHorizontalScrollCueEntry(entry);
        }
      }
    });
  }
  return sharedResizeObserver;
}

/**
 * Lightweight native horizontal scroll cue observer for wide markdown tables
 * and display math blocks. Uses passive scroll + shared ResizeObserver and
 * two-phase rAF batching to prevent synchronous reflow storms on mount.
 */
export function useHorizontalScrollCue(
  wrapperRef: React.RefObject<HTMLElement | null>,
  scrollerRef: React.RefObject<HTMLElement | null>,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    const wrapper = wrapperRef.current;
    const scroller = scrollerRef.current;
    if (!wrapper || !scroller) return;

    const entry: HorizontalScrollCueEntry = { wrapper, scroller };
    const scheduleSync = () => {
      scheduleHorizontalScrollCueEntry(entry);
    };

    scheduleSync();
    scroller.addEventListener('scroll', scheduleSync, { passive: true });

    const ro = getSharedResizeObserver();
    const observedChild = scroller.firstElementChild;
    if (ro) {
      observedTargetToEntry.set(scroller, entry);
      ro.observe(scroller);
      if (observedChild) {
        observedTargetToEntry.set(observedChild, entry);
        ro.observe(observedChild);
      }
    }

    return () => {
      scroller.removeEventListener('scroll', scheduleSync);
      pendingCueEntries.delete(entry);
      if (ro) {
        ro.unobserve(scroller);
        observedTargetToEntry.delete(scroller);
        if (observedChild) {
          ro.unobserve(observedChild);
          observedTargetToEntry.delete(observedChild);
        }
      }
    };
  }, [wrapperRef, scrollerRef, enabled]);
}

/**
 * Shared shell for markdown tables.
 * Uses a lightweight native horizontal scroll container with visible thin scrollbars
 * and edge overflow cues so wide tables remain discoverably scrollable without
 * OverlayScrollbars theme re-init overhead.
 */
export const TableBlockShell: React.FC<TableBlockShellProps> = ({
  className,
  tableClassName,
  tableProps,
  children,
  ...props
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useHorizontalScrollCue(wrapperRef, scrollerRef);

  return (
    <div ref={wrapperRef} className={cn('table-wrapper', 'w-full min-w-0 max-w-full overflow-x-hidden', className)} {...props}>
      <div
        ref={scrollerRef}
        tabIndex={0}
        data-orientation="horizontal"
        data-native-scrollbars="true"
        className="table-scroll-area scroll-area--native w-full min-w-0 max-w-full [contain:inline-size] overflow-x-auto overflow-y-hidden"
      >
        <table className={cn('markdown-table w-max min-w-full max-w-none', tableClassName)} {...tableProps}>
          {children}
        </table>
      </div>
    </div>
  );
};

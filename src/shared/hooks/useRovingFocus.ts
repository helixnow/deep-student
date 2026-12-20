import { useEffect, useRef } from 'react';
import { resolveElementTarget, type ElementTarget } from '../utils/elementTarget';

export interface UseRovingFocusOptions {
  container: ElementTarget;
  /** 参与巡航的子项选择器，默认 '[data-wb-roving]' */
  itemSelector?: string;
  /** 方向键轴向：horizontal=←/→，vertical=↑/↓，both=全部，默认 'both' */
  orientation?: 'horizontal' | 'vertical' | 'both';
  /** 到边界后回卷，默认 true */
  wrap?: boolean;
  disabled?: boolean;
}

const DEFAULT_ROVING_SELECTOR = '[data-wb-roving]';

function collectRovingItems(container: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true',
  );
}

/**
 * roving tabindex：容器内仅一个子项 tabIndex=0（Tab 进入组），
 * 方向键 / Home / End 在组内巡航（直写 tabIndex，不进 state）。
 * 子项打 `data-wb-roving` 标记（或传自定义 selector）。
 */
export function useRovingFocus(options: UseRovingFocusOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const container = resolveElementTarget(optionsRef.current.container);
    if (!container || optionsRef.current.disabled) return undefined;

    const selector = optionsRef.current.itemSelector ?? DEFAULT_ROVING_SELECTOR;

    const syncTabIndices = (activeEl: HTMLElement | null) => {
      const items = collectRovingItems(container, selector);
      if (items.length === 0) return;
      const active = activeEl && items.includes(activeEl) ? activeEl : items[0];
      for (const item of items) {
        item.tabIndex = item === active ? 0 : -1;
      }
    };

    // 初始：第一项可 Tab 达，其余 -1
    syncTabIndices(null);

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && target.matches(selector)) syncTabIndices(target);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const opts = optionsRef.current;
      const orientation = opts.orientation ?? 'both';
      const horizontal = orientation !== 'vertical';
      const vertical = orientation !== 'horizontal';

      let step = 0;
      if (event.key === 'ArrowRight' && horizontal) step = 1;
      else if (event.key === 'ArrowLeft' && horizontal) step = -1;
      else if (event.key === 'ArrowDown' && vertical) step = 1;
      else if (event.key === 'ArrowUp' && vertical) step = -1;
      else if (event.key !== 'Home' && event.key !== 'End') return;

      const items = collectRovingItems(container, selector);
      if (items.length === 0) return;
      const current = document.activeElement as HTMLElement | null;
      const currentIndex = current ? items.indexOf(current) : -1;
      if (currentIndex === -1 && event.key !== 'Home' && event.key !== 'End') return;

      event.preventDefault();
      event.stopPropagation();

      let nextIndex: number;
      if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = items.length - 1;
      else if (opts.wrap === false) {
        nextIndex = Math.min(Math.max(currentIndex + step, 0), items.length - 1);
      } else {
        nextIndex = (currentIndex + step + items.length) % items.length;
      }

      const next = items[nextIndex];
      syncTabIndices(next);
      next.focus();
    };

    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('keydown', onKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.disabled, options.container]);
}

import { useEffect, type RefObject } from 'react';
import { registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';

/**
 * Milkdown owns the Vue nodes. Delegate to the permanent React wrapper so
 * lazily mounted previews need no observers and scroll never scans the doc.
 * A browser click, rather than pointerdown, excludes a cancelled scroll.
 */
export function usePreviewTools(wrapperRef: RefObject<HTMLElement | null>, noteId?: string) {
  const touch = useMediaQuery('(hover: none), (pointer: coarse)');
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!touch || !wrapper) return;
    const doc = wrapper.ownerDocument;
    let current: HTMLElement | null = null;
    let unregister: (() => void) | undefined;
    const clear = () => {
      if (!current) return;
      delete current.dataset.previewTools;
      current.style.removeProperty('--ds-preview-inset');
      current = null;
      unregister?.();
      unregister = undefined;
    };
    const onOutside = (event: Event) => {
      if (event.target instanceof Node && !current?.contains(event.target)) clear();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      clear();
      event.preventDefault();
      event.stopPropagation();
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.preview-toggle-button')) {
        clear();
        return;
      }
      if (target.closest('button, a, input, [role="button"]')) return;
      const block = target.closest<HTMLElement>('.milkdown-code-block');
      if (!block?.querySelector(':scope > .codemirror-host.hidden')) return;
      const same = current === block;
      clear();
      if (same) return;
      current = block;
      const top = block.closest('.scroll-area__viewport')?.getBoundingClientRect().top ?? 0;
      const height = block.querySelector<HTMLElement>(':scope > .tools')?.offsetHeight ?? 44;
      // Reuse the preview's own whitespace instead of obscuring its equation
      // or the text in the previous paragraph. Read geometry once per tap.
      const rect = block.getBoundingClientRect();
      const math = block.querySelector('.preview .katex')?.getBoundingClientRect();
      const above = (math?.top ?? rect.top) - Math.max(0, top) > height + 4;
      const spare = math ? (above ? math.top - rect.top : rect.bottom - math.bottom) : 0;
      block.style.setProperty('--ds-preview-inset', `${Math.max(0, spare - 4)}px`);
      block.dataset.previewTools = above ? 'above' : 'below';
      const releaseBack = registerVisibilityGuardedBackHandler({ current: block }, () => {
        clear();
        return true;
      });
      const releaseEvents = registerEventEntries([
        { target: doc, type: 'pointerdown', listener: onOutside, options: true },
        { target: doc, type: 'focusin', listener: onOutside, options: true },
        { target: doc, type: 'scroll', listener: onOutside, options: { capture: true, passive: true } },
        { target: doc, type: 'keydown', listener: onKey, options: true },
      ]);
      unregister = () => {
        releaseEvents();
        releaseBack();
      };
    };
    wrapper.addEventListener('click', onClick, true);
    return () => {
      clear();
      wrapper.removeEventListener('click', onClick, true);
    };
  }, [wrapperRef, noteId, touch]);
}

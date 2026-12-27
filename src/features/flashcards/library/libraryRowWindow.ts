import { startTransition, type RefObject } from 'react';

type RowListener = (height: number | null) => void;

/** Share one observer between both queues. The viewport ref is assigned at commit. */
export function createLibraryRowWindow(viewport: RefObject<HTMLElement>, narrow: boolean) {
  if (typeof IntersectionObserver !== 'function') return undefined;

  const listeners = new Map<Element, RowListener>();
  let observer: IntersectionObserver | undefined;
  const estimatedHeight = narrow ? 114 : 76;
  return {
    // Paint the first screen synchronously, including a couple of rows for scrolling.
    initialRows: Math.ceil(window.innerHeight / estimatedHeight) + 2,
    estimatedHeight,
    observe(element: HTMLElement, listener: RowListener) {
      observer ??= new IntersectionObserver((entries) => {
        startTransition(() => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              listeners.get(entry.target)?.(null);
            } else if (entry.boundingClientRect.height > 0) {
              listeners.get(entry.target)?.(entry.boundingClientRect.height);
            }
          }
        });
      }, { root: viewport.current, rootMargin: '360px 0px' });
      listeners.set(element, listener);
      observer.observe(element);
      return () => {
        listeners.delete(element);
        observer?.unobserve(element);
        if (!listeners.size) {
          observer?.disconnect();
          observer = undefined;
        }
      };
    },
  };
}

export type LibraryRowWindow = ReturnType<typeof createLibraryRowWindow>;

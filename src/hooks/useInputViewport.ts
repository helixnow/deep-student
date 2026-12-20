import { useEffect, useRef } from 'react';

/** Keep the focused input and its adjacent actions together when a keyboard
 * changes the space available to a form. Observe the scroll viewport, not every
 * input or row. An ordinary swipe does not change its size. */
export function useInputViewport(enabled = true) {
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = viewport.current;
    if (!enabled || !node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const input = node.ownerDocument.activeElement;
      if (!input || !node.contains(input) || !input.matches('input, textarea')) return;
      const group = input.closest('[data-input-actions]');
      const target = group && group.clientHeight <= node.clientHeight ? group : input;
      target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return viewport;
}

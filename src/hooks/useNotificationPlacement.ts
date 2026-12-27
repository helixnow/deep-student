import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react';

const reservations = new Set<HTMLElement>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const topReserved = () => reservations.size > 0;

export function useNotificationTopReserved() {
  return useSyncExternalStore(subscribe, topReserved, () => false);
}

/** Keep mobile notifications off active controls, including when several panels are mounted. */
export function useReserveNotificationTop(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!enabled || !root) return;

    const reserve = (visible: boolean) => {
      const before = topReserved();
      if (visible) reservations.add(root);
      else reservations.delete(root);
      if (before !== topReserved()) listeners.forEach((listener) => listener());
    };

    // Cached panels can change visibility without unmounting. Only watch their ancestor chain.
    const refresh = () => reserve(root.isConnected && !root.closest('[inert], [aria-hidden="true"], [hidden]'));
    const observer = new MutationObserver(refresh);
    for (let node: HTMLElement | null = root; node; node = node.parentElement) {
      observer.observe(node, { attributeFilter: ['inert', 'aria-hidden', 'hidden'] });
    }
    refresh();
    return () => {
      observer.disconnect();
      reserve(false);
    };
  }, [ref, enabled]);
}

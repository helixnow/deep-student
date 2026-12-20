import type { RefObject } from 'react';

export type ElementTarget =
  | RefObject<HTMLElement | null>
  | (() => HTMLElement | null)
  | HTMLElement
  | null;

export function resolveElementTarget(target: ElementTarget): HTMLElement | null {
  if (!target || typeof HTMLElement === 'undefined') return null;
  if (target instanceof HTMLElement) return target;
  if (typeof target === 'function') return target();
  return target.current;
}

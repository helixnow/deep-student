import { useCallback, useRef } from 'react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

/**
 * macOS 120Hz WebKit/Blink trailing keydown guard window after `compositionend`.
 * Committing or cancelling an IME candidate with Enter/Escape can fire `compositionend`
 * first and a non-composing trailing `keydown` within the next 1-2 frames (< 80ms).
 */
export const POST_COMPOSITION_GUARD_MS = 80;

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function isWithinPostCompositionWindow(lastCompositionEndAt: number, currentNow = nowMs()): boolean {
  if (!Number.isFinite(lastCompositionEndAt) || lastCompositionEndAt <= 0) return false;
  const elapsed = currentNow - lastCompositionEndAt;
  return elapsed >= 0 && elapsed < POST_COMPOSITION_GUARD_MS;
}

export interface ImeGuardState {
  isComposingRef: React.MutableRefObject<boolean>;
  lastCompositionEndAtRef: React.MutableRefObject<number>;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  shouldIgnoreKeyEvent: (event: Parameters<typeof isComposingKeyEvent>[0]) => boolean;
}

export function useImeCompositionGuard(): ImeGuardState {
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(-Infinity);

  const onCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    lastCompositionEndAtRef.current = nowMs();
  }, []);

  const shouldIgnoreKeyEvent = useCallback(
    (event: Parameters<typeof isComposingKeyEvent>[0]): boolean =>
      isComposingRef.current ||
      isComposingKeyEvent(event) ||
      isWithinPostCompositionWindow(lastCompositionEndAtRef.current),
    [],
  );

  return {
    isComposingRef,
    lastCompositionEndAtRef,
    onCompositionStart,
    onCompositionEnd,
    shouldIgnoreKeyEvent,
  };
}

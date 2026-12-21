import { useCallback, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

/** Local to the focused prompt. Never let an IME or a held key decide another request. */
export function useApprovalInput(reject: () => void, sendReason?: () => void) {
  const composing = useRef(false);
  const committedAt = useRef(-Infinity);
  const onCompositionEnd = useCallback(() => {
    composing.current = false;
    committedAt.current = Date.now();
  }, []);

  return {
    onClickCapture(event: MouseEvent) {
      // The second click may hit a newly mounted button at the same position.
      // Keyboard and assistive activations have detail 0, a fresh click has 1.
      if (event.detail > 1 && event.target instanceof Element && event.target.closest('button')) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onCompositionStart() { composing.current = true; },
    onCompositionEnd,
    onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.stopPropagation();
      const editing = event.target instanceof HTMLInputElement;
      if (composing.current || isComposingKeyEvent(event)) {
        if (!editing) event.preventDefault();
        return;
      }
      // The final IME key can land on a newly focused decision button.
      const elapsed = Date.now() - committedAt.current;
      if (event.repeat || (elapsed >= 0 && elapsed < 150)) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        reject();
      } else if (editing && sendReason) {
        event.preventDefault();
        sendReason();
      }
    },
  };
}

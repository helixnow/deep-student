import { registerEventEntries } from '@/hooks/useEventRegistry';

/** Allow shell activation, but let user interaction supersede any delayed focus request. */
export function watchComposerFocus(shell: Element | null | undefined, cancel: () => void) {
  return registerEventEntries([
    {
      target: 'document', type: 'focusin', options: true,
      listener: event => { if (event.target !== shell) cancel(); },
    },
    { target: 'document', type: 'pointerdown', options: true, listener: cancel },
    { target: 'document', type: 'keydown', options: true, listener: cancel },
  ]);
}

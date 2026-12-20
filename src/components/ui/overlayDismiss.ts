import { registerEventEntries } from '@/hooks/useEventRegistry';

/** Touch holds and scrolling can both suppress the compatibility mousedown. */
export function registerOverlayDismiss(
  onPress: EventListener,
  onKeyDown: (event: KeyboardEvent) => void,
) {
  return registerEventEntries([
    {
      target: 'document',
      type: typeof window.PointerEvent === 'undefined' ? 'touchstart' : 'pointerdown',
      options: { capture: true, passive: true },
      listener: (event) => {
        // Keep mouse dismissal in the bubble phase, after local handlers.
        if ('pointerType' in event && event.pointerType === 'mouse') return;
        onPress(event);
      },
    },
    { target: 'document', type: 'mousedown', listener: onPress },
    { target: 'document', type: 'keydown', listener: onKeyDown as EventListener },
  ]);
}

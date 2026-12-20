import { useRef, type SyntheticEvent } from 'react';
import { suppressTouchRelease, useLongPress, type LongPressBind, type LongPressPoint } from './useLongPress';

/** Buttons which open the item itself can opt in. Secondary actions keep their own gesture. */
export function isMenuControl(event: SyntheticEvent) {
  if (!(event.target instanceof Element)) return false;
  const control = event.target.closest(
    'button:not([data-long-press-target]), a[href], input, textarea, select, [contenteditable="true"], [data-no-long-press]',
  );
  return !!control && control !== event.currentTarget && event.currentTarget.contains(control);
}

function openContextMenu({ x, y }: LongPressPoint, row: Element) {
  row.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, clientX: x, clientY: y,
  }));
}

/** Touch and pen only. The regular contextmenu path still handles mouse and keyboard. */
export function useLongPressMenu(
  open?: (point: LongPressPoint, row: Element) => void,
  disabled = false,
): LongPressBind {
  const row = useRef<Element | null>(null);
  const opened = useRef(false);
  function activate(point: LongPressPoint) {
    const target = row.current;
    if (disabled || opened.current || !target?.isConnected) return;
    suppressTouchRelease(target);
    (open ?? openContextMenu)(point, target);
    opened.current = true;
  }

  const { bind, cancel } = useLongPress({
    disabled,
    onLongPress: activate,
  });

  function start(event: SyntheticEvent) {
    opened.current = false;
    row.current = disabled || isMenuControl(event) ? null : event.currentTarget;
    if (!row.current) cancel();
    return row.current;
  }

  return {
    ...bind,
    onPointerDown(event) {
      if (!start(event) || event.pointerType === 'mouse' || event.isPrimary === false) {
        row.current = null;
        return cancel();
      }
      bind.onPointerDown(event);
    },
    onTouchStart(event) {
      if (!start(event) || event.touches.length !== 1) {
        row.current = null;
        return cancel();
      }
      bind.onTouchStart(event);
    },
    onTouchEnd(event) {
      row.current = null;
      bind.onTouchEnd(event);
    },
    onTouchCancel() {
      row.current = null;
      cancel();
    },
    onContextMenu(event) {
      cancel();
      if (disabled || isMenuControl(event)) return;
      // Some WebViews report the native gesture before our fallback timer.
      if (event.nativeEvent.isTrusted && row.current) {
        event.preventDefault();
        event.stopPropagation();
        activate({ x: event.clientX, y: event.clientY });
      } else if (opened.current && (event.clientX || event.clientY)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onClickCapture(event) {
      if (opened.current && event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}

import type { MouseEventHandler } from 'react';
import { isMenuControl, useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';

export function useFinderItemMenu(onMenu: MouseEventHandler | undefined, disabled = false) {
  const press = useLongPressMenu(undefined, disabled || !onMenu);

  const onContextMenu: MouseEventHandler = (event) => {
    press.onContextMenu(event);
    if (!onMenu || event.isPropagationStopped()) return;
    event.stopPropagation();
    if (isMenuControl(event)) return;
    event.preventDefault();
    onMenu(event);
  };
  return { ...press, onContextMenu };
}

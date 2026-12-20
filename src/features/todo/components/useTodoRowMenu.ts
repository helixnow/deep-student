import { useRef } from 'react';
import { useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';

/** 复用原来的菜单触发器和定位，保留键盘及读屏入口。 */
export function useTodoRowMenu(disabled = false, beforeOpen?: () => void) {
  const touch = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const trigger = useRef<HTMLElement>(null);
  const bind = useLongPressMenu(() => {
    const button = trigger.current;
    if (!button || button.getAttribute('aria-expanded') === 'true') return;
    beforeOpen?.();
    button.click();
  }, !touch || disabled);
  return { touch, trigger, bind };
}

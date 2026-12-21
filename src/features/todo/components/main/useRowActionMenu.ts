import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import { getTabbableElements } from '@/hooks/useFocusTrap';
import { useRovingFocus } from '@/shared/hooks/useRovingFocus';

/** 同一行的快改菜单共用焦点规则。日期网格和月份按钮保留自己的键盘导航。 */
export function useRowActionMenu(sharedTrigger?: RefObject<HTMLElement>) {
  const [open, setOpen] = useState(false);
  const localTrigger = useRef<HTMLElement>(null);
  const triggerRef = sharedTrigger ?? localTrigger;
  // Popover 经 portal 在下一次提交才挂载。等菜单实际存在再聚焦，不能只监听 open。
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  useRovingFocus({
    container: menu,
    disabled: !open,
    orientation: 'vertical',
    itemSelector: '[role="menuitem"], [role="menuitemradio"]',
  });

  useEffect(() => {
    if (!open || !menu) return;
    const current = menu.querySelector<HTMLElement>('[aria-checked="true"]')
      ?? menu.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"]');
    current?.focus();
  }, [open, menu]);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, [triggerRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Escape 由 Popover 统一处理，其他键不能触发列表快捷键或行内编辑。
    if (event.key === 'Escape') return;
    event.stopPropagation();
    if (event.key !== 'Tab') return;
    const items = getTabbableElements(event.currentTarget);
    const edge = event.shiftKey ? items[0] : items[items.length - 1];
    // 把浏览器的 Tab 起点放回原行，避免从 body 末尾的 portal 跳到页面开头。
    if (event.target === edge) close();
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && next !== triggerRef.current && !event.currentTarget.contains(next)) {
      setOpen(false);
    }
  };

  return { open, setOpen, triggerRef, setMenu, close, onKeyDown, onBlur };
}

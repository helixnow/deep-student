import * as React from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';

export const menuItemSelector =
  '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], .app-menu-item button';

export const unavailableSelector =
  '[disabled], [aria-disabled="true"], [inert], [hidden], [aria-hidden="true"]';

const editableTargetSelector = 'input, textarea, [contenteditable="true"]';

const focusableTriggerSelector =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/** 键盘导航的起始锚点：识别"当前选中"的菜单项（勾选态 / aria-checked）。 */
export function isCheckedMenuItem(item: HTMLElement): boolean {
  return (
    item.getAttribute('aria-checked') === 'true' ||
    item.classList.contains('app-menu-item-checked')
  );
}

export function enabledMenuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>(menuItemSelector)).filter(
    (item) =>
      !item.closest(unavailableSelector) &&
      item.closest('[role="menu"]') === menu &&
      item.checkVisibility?.({ visibilityProperty: true }) !== false,
  );
}

export function isEditableTarget(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement ? target.closest<HTMLElement>(editableTargetSelector) : null;
}

export function revealMenuItem(item: HTMLElement): void {
  item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export function focusMenuItem(item: HTMLElement): void {
  item.focus({ preventScroll: true });
  revealMenuItem(item);
}

/**
 * Resolve initial open focus for both root menus and submenus:
 * - Keyboard open ('keyboard' | 'last'): focuses checked row or boundary item.
 * - Pointer open ('pointer'): keeps focus on the menu shell and reveals any checked row.
 */
export function focusMenuOnOpen(
  menu: HTMLElement | null,
  intent: 'keyboard' | 'last' | 'pointer' = 'pointer',
  options?: { excludeFallbackClass?: string },
): void {
  if (!menu) return;
  const items = enabledMenuItems(menu);
  const checked = items.find(isCheckedMenuItem);
  const excludeClass = options?.excludeFallbackClass;
  const fallback = excludeClass
    ? items.find((item) => !item.classList.contains(excludeClass))
    : items[intent === 'last' ? items.length - 1 : 0];
  const target = checked ?? fallback;
  if (intent !== 'pointer' && target) {
    focusMenuItem(target);
  } else {
    menu.focus({ preventScroll: true });
    if (checked) revealMenuItem(checked);
  }
}

/**
 * 右键和长按菜单的触发器可能是整行，本身不可聚焦。优先还给实际发起操作的控件。
 */
export function restoreMenuFocus(container: HTMLElement | null, opener: HTMLElement | null): void {
  if (!container) return;
  const target =
    opener && container.contains(opener) && !opener.matches(':disabled')
      ? opener
      : container.querySelector<HTMLElement>(focusableTriggerSelector);
  target?.focus({ preventScroll: true });
}

/**
 * Child components can replace their own rows without rerendering the shell.
 * Keep the next key in this level, without activating a neighbour by accident.
 */
export function useMenuFocusRecovery(ref: React.RefObject<HTMLElement> | undefined, open: boolean): void {
  React.useLayoutEffect(() => {
    const menu = ref?.current;
    if (!open || !menu || typeof MutationObserver === 'undefined') return;
    let focused = menu.contains(document.activeElement) ? document.activeElement : null;
    const disconnect = registerEventEntries([
      {
        target: menu,
        type: 'focusin',
        listener: () => {
          focused = document.activeElement;
        },
      },
      {
        target: menu,
        type: 'focusout',
        listener: (event) => {
          if ((event as FocusEvent).relatedTarget) focused = null;
        },
      },
    ]);
    const observer = new MutationObserver(() => {
      if (!focused || focused === menu || !menu.isConnected) return;
      if (document.activeElement !== focused && document.activeElement !== document.body) return;
      if (menu.contains(focused) && !focused.closest(unavailableSelector)) return;
      menu.focus({ preventScroll: true });
    });
    observer.observe(menu, {
      subtree: true,
      childList: true,
      attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'aria-hidden', 'inert'],
    });
    return () => {
      disconnect();
      observer.disconnect();
    };
  }, [open, ref]);
}

export function useRevealOnResize(
  ref: React.RefObject<HTMLElement> | undefined,
  size: { availableHeight: number; availableWidth: number } | null,
): void {
  React.useLayoutEffect(() => {
    const active = document.activeElement;
    const menu = ref?.current;
    if (active instanceof HTMLElement && menu && active !== menu && menu.contains(active)) {
      revealMenuItem(active);
    }
  }, [ref, size?.availableHeight, size?.availableWidth]);
}

/** Portal siblings have independent roving focus, including secondary buttons in a row. */
export function navigateMenu(event: React.KeyboardEvent<HTMLDivElement>): void {
  const key = event.key;
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
  // A loading or empty submenu must not move focus in the parent portal.
  event.stopPropagation();
  const items = enabledMenuItems(event.currentTarget);
  if (!items.length) return;
  const active = document.activeElement?.closest<HTMLElement>(menuItemSelector);
  const current = active ? items.indexOf(active) : -1;
  const checked = current < 0 ? items.findIndex(isCheckedMenuItem) : -1;
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? items.length - 1
        : current >= 0
          ? current + (key === 'ArrowDown' ? 1 : -1)
          : checked >= 0
            ? checked
            : key === 'ArrowDown'
              ? 0
              : items.length - 1;
  event.preventDefault();
  const target = items[(next + items.length) % items.length];
  if (target) focusMenuItem(target);
}

/** 识别直接或间接会渲染 <button> 的 React 节点，防止 <button> 嵌套 <button>（validateDOMNesting）。 */
export function isButtonLikeElement(node: React.ReactNode): boolean {
  if (!React.isValidElement(node)) return false;
  if (node.type === 'button') return true;
  if (typeof node.type === 'function' || (typeof node.type === 'object' && node.type !== null)) {
    const comp = node.type as {
      displayName?: string;
      name?: string;
      render?: { displayName?: string; name?: string };
    };
    const name = comp.displayName || comp.name || comp.render?.displayName || comp.render?.name || '';
    if (/button/i.test(name)) return true;
  }
  return false;
}

export function containsButtonLikeElement(node: React.ReactNode): boolean {
  let found = false;
  React.Children.forEach(node, (child) => {
    if (found || !React.isValidElement<{ children?: React.ReactNode }>(child)) return;
    if (isButtonLikeElement(child)) {
      found = true;
      return;
    }
    const props = child.props;
    if (props?.children !== undefined && containsButtonLikeElement(props.children)) {
      found = true;
    }
  });
  return found;
}

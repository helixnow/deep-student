import * as React from 'react';
import { MagnifyingGlass } from '@phosphor-icons/react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { isBackTargetActive } from '@/platform/navigation/backTarget';
import { fitMenuWidth } from './menuPlacement';
import type { AppMenuContextValue } from './appMenuContext';
import {
  focusMenuOnOpen,
  isEditableTarget,
  navigateMenu,
  restoreMenuFocus,
} from './appMenuFocus';
import type { RootMenuPosition } from './useAppMenuPositioning';

export interface BuildRootMenuContentStyleOptions {
  position: RootMenuPosition;
  width?: number | string;
  maxHeight?: number | string;
  zIndex: number | null;
  style?: React.CSSProperties;
}

export function buildRootMenuContentStyle({
  position,
  width,
  maxHeight,
  zIndex,
  style,
}: BuildRootMenuContentStyleOptions): React.CSSProperties {
  return {
    position: 'fixed',
    top: position.top,
    left: position.left,
    width:
      typeof width === 'number' && position.availableWidth
        ? Math.min(width, position.availableWidth)
        : width,
    // 保持在所属弹层之上，无 owner 时沿用 CSS 的默认层级。
    // 调用方传入的 style.zIndex 优先级最高（兼容显式覆盖）。
    ...(zIndex !== null ? { zIndex } : {}),
    // Use the actual anchor only after layout, including menus clamped to a screen edge.
    transformOrigin: position.availableWidth ? `${position.originX}px ${position.origin}` : undefined,
    '--app-menu-available-width': position.availableWidth ? `${position.availableWidth}px` : undefined,
    ...(maxHeight
      ? {
          maxHeight: position.availableHeight
            ? `min(${typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight}, ${position.availableHeight}px)`
            : maxHeight,
          display: 'flex',
          flexDirection: 'column' as const,
          overflow: 'hidden',
        }
      : {}),
    '--app-menu-available-height': position.availableHeight
      ? `${position.availableHeight}px`
      : undefined,
    '--radix-dropdown-menu-content-available-height': position.availableHeight
      ? `${position.availableHeight}px`
      : undefined,
    ...style,
    ...fitMenuWidth(style, position.inlineLimit),
  } as React.CSSProperties;
}

export interface UseOwnedMenuOverlayOptions {
  shouldRender: boolean;
  overlayOwnerId: string | null;
  menuId: string | undefined;
  contentRef: React.RefObject<HTMLDivElement>;
  portalTarget: Element | null;
}

/**
 * 浮层归属登记：ownerId 存在且菜单可见（含关闭动画期）时登记 contentRef。
 * effect 挂在 shouldRender 上而非 isOpen：portal 内容在 shouldRender 置 true
 * 的那次 commit 才挂载，effect 于 commit 后执行，此时 contentRef.current 必已就绪。
 * 附带 selector 兜底：子菜单 SubContent 各自 portal 到同层容器、不在 contentRef
 * 之内，但同样带 data-app-menu-id，selector 让点在飞出层里也判为归属内。
 */
export function useOwnedMenuOverlay({
  shouldRender,
  overlayOwnerId,
  menuId,
  contentRef,
  portalTarget,
}: UseOwnedMenuOverlayOptions): void {
  const { registerOwnedOverlay } = useOverlayCoordinator();
  React.useEffect(() => {
    if (!shouldRender || !overlayOwnerId || !menuId) return;
    const element = contentRef.current;
    if (!element) return;
    return registerOwnedOverlay({
      ownerId: overlayOwnerId,
      element,
      selector: `[data-app-menu-id="${menuId}"]`,
    });
  }, [contentRef, menuId, overlayOwnerId, portalTarget, registerOwnedOverlay, shouldRender]);
}

export interface UseRootMenuOpenFocusOptions {
  isOpen: boolean;
  shouldRender: boolean;
  shown: boolean;
  showSearch?: boolean;
  menuId: string | undefined;
  contentRef: React.RefObject<HTMLDivElement>;
  triggerRef: React.RefObject<HTMLDivElement> | undefined;
  searchInputRef: React.RefObject<HTMLInputElement>;
  openIntentRef: React.MutableRefObject<'keyboard' | 'last' | 'pointer'> | undefined;
}

/**
 * 打开后建立键盘入口；timer 必须随 close/reopen 清理，避免旧会话抢焦点。
 * 指针打开：焦点落在菜单容器（tabIndex=-1），避免第一项出现"假悬浮"高亮。
 * 键盘打开：按 APG 把焦点交给当前选中项或第一项。
 */
export function useRootMenuOpenFocus({
  isOpen,
  shouldRender,
  shown,
  showSearch,
  menuId,
  contentRef,
  triggerRef,
  searchInputRef,
  openIntentRef,
}: UseRootMenuOpenFocusOptions): void {
  React.useEffect(() => {
    if (!isOpen || !shouldRender || !shown) return undefined;
    const timer = window.setTimeout(() => {
      // 进场期间可能已切换工作台窗口，portal 本身仍然可见。
      if (!isOpen || !isBackTargetActive(triggerRef?.current ?? null)) return;
      // presence.shown 要等进入过渡的两帧；若此前焦点已进入本菜单（如键盘展开的子菜单项）则不抢回容器
      const active = document.activeElement;
      if (
        menuId &&
        active &&
        active !== contentRef.current &&
        active.closest(`[data-app-menu-id="${menuId}"]`)
      ) {
        return;
      }
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        return;
      }
      focusMenuOnOpen(contentRef.current, openIntentRef?.current ?? 'pointer');
    }, showSearch ? 50 : 0);
    return () => window.clearTimeout(timer);
  }, [contentRef, isOpen, menuId, openIntentRef, searchInputRef, shouldRender, showSearch, shown, triggerRef]);
}

export interface HandleRootMenuKeyDownOptions {
  event: React.KeyboardEvent<HTMLDivElement>;
  ctx: AppMenuContextValue | null;
  searchInput: HTMLInputElement | null;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
}

export function handleRootMenuKeyDown({
  event,
  ctx,
  searchInput,
  onKeyDown,
}: HandleRootMenuKeyDownOptions): void {
  onKeyDown?.(event);
  if (!ctx || isComposingKeyEvent(event)) return;
  if (event.defaultPrevented) {
    // A dialog's native focus trap may already have handled Tab before
    // React sees it. Keep the trap's destination and dismiss the old menu.
    if (event.key === 'Tab' && !document.activeElement?.closest(`[data-app-menu-id="${ctx.menuId}"]`)) {
      ctx.setOpen(false);
    }
    return;
  }
  const editing = isEditableTarget(event.target);
  if (editing && (event.key === 'Home' || event.key === 'End')) {
    // At an already reached boundary Chromium can scroll the whole menu
    // instead of moving the search caret. Keep normal editing and selection.
    if (
      searchInput &&
      editing === searchInput &&
      searchInput.selectionStart === searchInput.selectionEnd &&
      searchInput.selectionStart === (event.key === 'Home' ? 0 : searchInput.value.length)
    ) {
      event.preventDefault();
    }
    return;
  }
  if (editing && editing !== searchInput && event.key.startsWith('Arrow')) return;
  switch (event.key) {
    case 'Escape':
    case 'Tab': {
      // Resume native Tab traversal at the trigger, not at the body portal.
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      ctx.setOpen(false);
      restoreMenuFocus(ctx.triggerRef.current, ctx.openerRef.current);
      break;
    }
    default:
      navigateMenu(event);
  }
}

export interface AppMenuSearchBarProps {
  inputRef: React.RefObject<HTMLInputElement>;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}

export function AppMenuSearchBar({ inputRef, placeholder, value, onChange }: AppMenuSearchBarProps) {
  return (
    <label className="app-menu-search" style={{ flexShrink: 0 }}>
      <MagnifyingGlass className="app-menu-search-icon" aria-hidden />
      <input
        ref={inputRef}
        type="search"
        className="app-menu-search-input ds-search-input"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onClick={(e) => e.stopPropagation()}
      />
    </label>
  );
}

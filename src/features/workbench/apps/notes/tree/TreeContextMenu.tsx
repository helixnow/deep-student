import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AppMenuSub, AppMenuSubContent, AppMenuSubLevelProvider, AppMenuSubTrigger } from '@/components/ui/app-menu/AppMenu';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import type { NotesWorkspaceTreeMenuItem } from './types';

const VIEWPORT_MARGIN = 8;
const CREATE_ACTIONS = new Set([
  'dstu.ui.menu:notes-tree:new-note',
  'dstu.ui.menu:notes-tree:new-folder',
  'dstu.ui.menu:notes-tree:new-mindmap',
  'dstu.ui.menu:notes-tree:new-learning-note',
]);

/**
 * 把菜单限制在视口内：底部放不下时向上翻到指针上方，仍放不下则贴边；右侧同理。
 * 之前直接用指针坐标定位，文件树靠下的行右键时菜单下半截（新建 / 删除）被窗口底边裁掉。
 */
export function clampMenuPosition(
  x: number,
  y: number,
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  let left = Math.max(VIEWPORT_MARGIN, x);
  if (left + menu.width > viewport.width - VIEWPORT_MARGIN) {
    left = Math.max(VIEWPORT_MARGIN, viewport.width - VIEWPORT_MARGIN - menu.width);
  }
  let top = Math.max(VIEWPORT_MARGIN, y);
  if (top + menu.height > viewport.height - VIEWPORT_MARGIN) {
    const flipped = y - menu.height;
    top = flipped >= VIEWPORT_MARGIN
      ? flipped
      : Math.max(VIEWPORT_MARGIN, viewport.height - VIEWPORT_MARGIN - menu.height);
  }
  return { left, top };
}

interface TreeContextMenuProps {
  x: number;
  y: number;
  items: NotesWorkspaceTreeMenuItem[];
  onClose: () => void;
}

export function TreeContextMenu({ x, y, items, onClose }: TreeContextMenuProps) {
  const { t } = useTranslation(['common', 'workbench']);
  const menuId = React.useId();
  // 文件夹的主要任务就是新建，保留直达。只折叠笔记/导图上的官方新建动作，插件行照常显示。
  const createItems = items.some((item) => item.id === 'dstu.ui.menu:notes-tree:open')
    ? items.filter((item) => CREATE_ACTIONS.has(item.id))
    : [];
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    setPosition(clampMenuPosition(
      x,
      y,
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    ));
  }, [x, y, items]);

  const onOutsidePointerDown = useCallback((event: Event) => {
    if (menuRef.current?.contains(event.target as Node)) return;
    if (event.target instanceof Element && event.target.closest(`[data-notes-tree-submenu="${menuId}"]`)) return;
    onClose();
  }, [menuId, onClose]);
  const onEscapeKeyDown = useCallback((event: Event) => {
    if (event instanceof KeyboardEvent && event.key === 'Escape') onClose();
  }, [onClose]);
  useEventRegistry([
    { target: 'window', type: 'pointerdown', listener: onOutsidePointerDown, options: true },
    { target: 'window', type: 'keydown', listener: onEscapeKeyDown },
  ], [onEscapeKeyDown, onOutsidePointerDown]);

  useEffect(() => {
    if (menuRef.current?.contains(document.activeElement)
      || document.activeElement?.closest(`[data-notes-tree-submenu="${menuId}"]`)) return;
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)');
    first?.focus();
  }, [items, menuId]);

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.target as Node)) return;
    const isVertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
    const isEdge = event.key === 'Home' || event.key === 'End';
    if (!isVertical && !isEdge) return;

    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (!buttons.length) return;
    event.preventDefault();
    event.stopPropagation();

    const currentIndex = buttons.findIndex((button) => button === document.activeElement);
    let nextIndex: number;
    if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;
    else if (currentIndex === -1) nextIndex = event.key === 'ArrowDown' ? 0 : buttons.length - 1;
    else if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % buttons.length;
    else nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;

    buttons[nextIndex]?.focus();
  }, []);

  if (typeof document === 'undefined') return null;

  const renderAction = (item: NotesWorkspaceTreeMenuItem) => (
    <button
      key={item.id}
      type="button"
      role="menuitem"
      className={item.danger ? 'nwt-context-menu-item is-danger' : 'nwt-context-menu-item'}
      disabled={item.disabled}
      onClick={() => {
        if (item.disabled) return;
        item.onSelect();
        onClose();
      }}
    >
      {item.label}
    </button>
  );

  return createPortal(
    <div
      ref={menuRef}
      className="nwt-context-menu"
      role="menu"
      aria-label={t('workbench:notesWorkspace.explorer.title')}
      style={{ left: position.left, top: position.top }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={handleMenuKeyDown}
    >
      <AppMenuSubLevelProvider hoverDelay={220}>
        {items.map((item) => {
          const grouped = createItems.length > 1 && CREATE_ACTIONS.has(item.id);
          if (grouped && item !== createItems[0]) return null;
          return (
            <React.Fragment key={item.id}>
              {item.separatorBefore && <div role="separator" className="nwt-context-menu-separator" />}
              {grouped ? (
                <AppMenuSub>
                  <AppMenuSubTrigger className="nwt-context-menu-item">{t('common:create')}</AppMenuSubTrigger>
                  <AppMenuSubContent
                    className="nwt-context-menu"
                    data-notes-tree-submenu={menuId}
                    aria-label={t('common:create')}
                    backLabel={t('common:back')}
                  >
                    {createItems.map(renderAction)}
                  </AppMenuSubContent>
                </AppMenuSub>
              ) : renderAction(item)}
            </React.Fragment>
          );
        })}
      </AppMenuSubLevelProvider>
    </div>,
    document.body,
  );
}

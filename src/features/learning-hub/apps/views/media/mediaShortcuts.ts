/**
 * 媒体播放器键盘快捷键的公共判定逻辑
 */

import type { KeyboardEvent } from 'react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

/**
 * 判断快捷键事件目标是否为自带键盘语义的交互控件
 * （按钮的空格/回车、滑杆的方向键应交给控件本身处理，避免双触发）
 */
export function isInteractiveShortcutTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.getAttribute !== 'function') return false;
  const tag = el.tagName;
  return (
    tag === 'BUTTON' ||
    tag === 'INPUT' ||
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    el.getAttribute('role') === 'slider'
  );
}

/**
 * 判断事件是否带 Cmd/Ctrl/Alt 修饰键。
 * 媒体/图片查看器的单键快捷键（F/M/R/±/方向键等）必须放行组合键，
 * 否则 ⌘F（搜索）会触发全屏、⌘M（最小化）会静音、⌘R（刷新）会旋转图片。
 */
export function hasShortcutModifier(event: {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): boolean {
  return event.metaKey || event.ctrlKey || event.altKey;
}

/** 快进/快退步长（秒） */
export const SKIP_SECONDS = 10;

/** 按钮点击后仍可使用 J/K/L，输入框与弹出菜单保留原生键盘语义。 */
export function isPlayerInputEvent(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || isComposingKeyEvent(event)) return true;
  const target = event.target;
  return target instanceof HTMLElement && (
    !event.currentTarget.contains(target)
    || target.isContentEditable
    || Boolean(target.closest('input, textarea, select, [role="textbox"], [role="menu"]'))
  );
}

/** 打开时浮层尚未定位，避免原生 autoFocus 滚走缩放视口。定位后由 Popover 滚动显示当前项。 */
export function focusPlaybackMenuSelection(menu: HTMLDivElement | null): void {
  menu?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus({ preventScroll: true });
}

/** 倍速可能按三列排列，清晰度始终为单列。只在菜单内移动焦点，不触发播放器快进。 */
export function handlePlaybackMenuKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (hasShortcutModifier(event) || isComposingKeyEvent(event)) return;
  const menu = event.currentTarget;
  const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
  const index = items.indexOf(document.activeElement as HTMLElement);
  if (index < 0) return;
  const columns = getComputedStyle(menu).gridTemplateColumns.split(' ').length;
  const next = {
    ArrowLeft: index - 1,
    ArrowRight: index + 1,
    ArrowUp: index - columns,
    ArrowDown: index + columns,
    Home: 0,
    End: items.length - 1,
  }[event.key];
  if (next == null) return;
  event.preventDefault();
  event.stopPropagation();
  items[(next + items.length) % items.length]?.focus();
}

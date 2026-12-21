/**
 * 快捷键工具函数（统一版本）
 *
 * 本模块是所有快捷键解析、格式化、标准化的唯一来源。
 * shortcutManager / commandRegistry / CommandPaletteProvider / ShortcutSettings
 * 均应从此处导入，禁止各自重复实现。
 */

import { isMacOS } from '@/utils/platform';

// ==================== 常量 ====================

/**
 * 特殊功能键列表（无需修饰键即可作为快捷键）
 * 注意：不包含 escape/enter/tab，这些键通常用于 UI 交互
 */
export const SPECIAL_KEYS = new Set([
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
  'delete', 'backspace',
  'home', 'end', 'pageup', 'pagedown',
  'insert', 'pause',
]);

// ==================== 标准化 ====================

/**
 * 标准化快捷键格式
 * 将快捷键转为统一的小写、排序格式，用于比较和存储。
 *
 * 例：`"Mod+Shift+K"` → `"k+mod+shift"`
 */
export function normalizeShortcut(shortcut: string): string {
  return shortcut
    .toLowerCase()
    .replace(/\s+/g, '')
    .split('+')
    .sort()
    .join('+');
}

// ==================== 格式化 ====================

const KEY_DISPLAY_MAP: Record<string, { mac: string; other: string }> = {
  mod: { mac: '⌘', other: 'Ctrl' },
  meta: { mac: '⌘', other: 'Win' },
  cmd: { mac: '⌘', other: 'Ctrl' },
  command: { mac: '⌘', other: 'Ctrl' },
  ctrl: { mac: '⌃', other: 'Ctrl' },
  control: { mac: '⌃', other: 'Ctrl' },
  shift: { mac: '⇧', other: 'Shift' },
  alt: { mac: '⌥', other: 'Alt' },
  option: { mac: '⌥', other: 'Alt' },
  space: { mac: 'Space', other: 'Space' },
  enter: { mac: '↵', other: 'Enter' },
  return: { mac: '↵', other: 'Enter' },
  escape: { mac: 'Esc', other: 'Esc' },
  esc: { mac: 'Esc', other: 'Esc' },
  tab: { mac: '⇥', other: 'Tab' },
  backspace: { mac: '⌫', other: 'Backspace' },
  delete: { mac: '⌦', other: 'Delete' },
  up: { mac: '↑', other: '↑' },
  down: { mac: '↓', other: '↓' },
  left: { mac: '←', other: '←' },
  right: { mac: '→', other: '→' },
  arrowup: { mac: '↑', other: '↑' },
  arrowdown: { mac: '↓', other: '↓' },
  arrowleft: { mac: '←', other: '←' },
  arrowright: { mac: '→', other: '→' },
  home: { mac: 'Home', other: 'Home' },
  end: { mac: 'End', other: 'End' },
  pageup: { mac: 'PageUp', other: 'PageUp' },
  pagedown: { mac: 'PageDown', other: 'PageDown' },
  insert: { mac: 'Insert', other: 'Insert' },
  pause: { mac: 'Pause', other: 'Pause' },
  comma: { mac: ',', other: ',' },
  period: { mac: '.', other: '.' },
};

/**
 * 格式化快捷键为用户可读的显示格式
 *
 * macOS: `mod+shift+k` → `⌘⇧K`, `mod+shift+space` → `⌘⇧Space`, `f11` → `F11`
 * Others: `mod+shift+k` → `Ctrl+Shift+K`, `mod+shift+space` → `Ctrl+Shift+Space`, `f11` → `F11`
 */
export function formatShortcut(shortcut: string): string {
  const trimmed = shortcut.trim();
  if (!trimmed) return '';
  const isMac = isMacOS();
  const tokens = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);

  const formatted = tokens.map((token) => {
    const lower = token.toLowerCase();
    const mapped = KEY_DISPLAY_MAP[lower];
    if (mapped) {
      return isMac ? mapped.mac : mapped.other;
    }
    if (/^f([1-9]|1[0-2])$/i.test(lower)) {
      return lower.toUpperCase();
    }
    if (token.length === 1 && /^[a-z]$/i.test(token)) {
      return token.toUpperCase();
    }
    return token;
  });

  return formatted.join(isMac ? '' : '+');
}

// ==================== 事件解析 ====================

/**
 * 标准化 `KeyboardEvent.key` 值
 */
function normalizeEventKey(key: string): string {
  const lower = key.toLowerCase();
  switch (lower) {
    case ' ': return 'space';
    case 'arrowup': return 'up';
    case 'arrowdown': return 'down';
    case 'arrowleft': return 'left';
    case 'arrowright': return 'right';
    default: return lower;
  }
}

/** 文本编辑与导航键即使被用户改绑也应先交给输入控件。 */
export function isTextEditingShortcut(event: KeyboardEvent, element: Element | null): boolean {
  if (!element?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return false;
  if (!event.metaKey && !event.ctrlKey) return !/^F\d{1,2}$/.test(event.key);
  return !event.altKey && /^(a|c|v|x|y|z|backspace|delete|home|end|arrow(left|right|up|down))$/i.test(event.key);
}

/** A modal owns its keyboard events. The palette may still toggle itself. */
export function isPaletteShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return true;
  const target = event.composedPath?.()[0] ?? event.target;
  const element = target instanceof Element ? target : document.activeElement;
  if (isTextEditingShortcut(event, element)) return true;
  if (element?.closest('.milkdown, .ProseMirror, .crepe-editor-wrapper, [data-rich-editor], .cm-editor, .monaco-editor, [inert]')) return true;
  const dialog = element?.closest('[aria-modal="true"], dialog[open]');
  return Boolean(dialog && !dialog.hasAttribute('data-command-palette'));
}

/**
 * 从键盘事件构建快捷键字符串
 *
 * 返回 `null` 表示该事件不应被视为快捷键（纯字符输入、单独按下修饰键等）。
 */
export function buildShortcutString(e: KeyboardEvent): string | null {
  const parts: string[] = [];

  if (e.metaKey || e.ctrlKey) parts.push('mod');
  if (e.shiftKey) parts.push('shift');
  if (e.altKey) parts.push('alt');

  // 忽略单独的修饰键
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) {
    return null;
  }

  const key = normalizeEventKey(e.key);
  parts.push(key);

  // 有修饰键，或者是特殊功能键时返回快捷键字符串
  if (parts.length > 1 || SPECIAL_KEYS.has(key)) {
    return parts.join('+');
  }

  return null;
}

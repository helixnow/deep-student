/**
 * 画布交互偏好（全局、localStorage 持久化、跨实例实时同步）：
 *
 * - 空白拖拽行为：框选（select）或平移（pan）
 * - 滚轮语义固定为直接缩放（不可切换，由 MindMapCanvas 锁死）
 *
 * 实现：useSyncExternalStore + 模块级监听集合，多个画布实例（分屏/多标签）
 * 实时同步。触屏设备由调用方强制平移，偏好只影响鼠标/触控板指针。
 */

import { useCallback, useSyncExternalStore } from 'react';

/** 通用的 localStorage 字符串枚举偏好（模块级单例，跨组件实例同步） */
function createStoredPreference<T extends string>(
  storageKey: string,
  defaultValue: T | (() => T),
  isValid: (raw: string) => raw is T,
) {
  const resolveDefault = (): T =>
    typeof defaultValue === 'function' ? (defaultValue as () => T)() : defaultValue;

  const listeners = new Set<() => void>();

  const readStored = (): T | null => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      return raw !== null && isValid(raw) ? raw : null;
    } catch {
      return null;
    }
  };

  const initialStored = readStored();
  let hasExplicitOverride = initialStored !== null;
  let current: T = initialStored ?? resolveDefault();

  const get = (): T => {
    if (!hasExplicitOverride) {
      const stored = readStored();
      if (stored !== null) {
        hasExplicitOverride = true;
        current = stored;
        return current;
      }
      return resolveDefault();
    }
    return current;
  };

  const set = (next: T): void => {
    const prev = get();
    if (hasExplicitOverride && next === prev) return;
    hasExplicitOverride = true;
    current = next;
    try {
      window.localStorage.setItem(storageKey, next);
    } catch {
      // localStorage 不可用（隐私模式等）：仅内存生效
    }
    if (next !== prev) {
      listeners.forEach((listener) => listener());
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  return { get, set, subscribe, getDefault: resolveDefault };
}

// ============================================================================
// 空白拖拽：框选 / 平移
// ============================================================================

export type CanvasDragMode = 'select' | 'pan';

// Direct manipulation is the friendliest default for trackpads and mice.
// Marquee selection remains available with Shift + drag.
const dragModePreference = createStoredPreference<CanvasDragMode>(
  'mindmap:canvas-drag-mode',
  'pan',
  (raw): raw is CanvasDragMode => raw === 'pan' || raw === 'select',
);

export function getCanvasDragMode(): CanvasDragMode {
  return dragModePreference.get();
}

export function setCanvasDragMode(mode: CanvasDragMode): void {
  dragModePreference.set(mode);
}

export function useCanvasDragMode(): [CanvasDragMode, (mode: CanvasDragMode) => void] {
  const mode = useSyncExternalStore(
    dragModePreference.subscribe,
    dragModePreference.get,
    dragModePreference.getDefault,
  );
  const setMode = useCallback((next: CanvasDragMode) => setCanvasDragMode(next), []);
  return [mode, setMode];
}

// ============================================================================
// 画布底部快捷键轻提示胶囊：展开（默认） / 收起
// ============================================================================

export type CanvasShortcutHintMode = 'expanded' | 'collapsed';

const shortcutHintModePreference = createStoredPreference<CanvasShortcutHintMode>(
  'mindmap:canvas-shortcut-hint',
  'expanded',
  (raw): raw is CanvasShortcutHintMode => raw === 'expanded' || raw === 'collapsed',
);

export function getCanvasShortcutHintMode(): CanvasShortcutHintMode {
  return shortcutHintModePreference.get();
}

export function setCanvasShortcutHintMode(mode: CanvasShortcutHintMode): void {
  shortcutHintModePreference.set(mode);
}

export function useCanvasShortcutHintMode(): [
  CanvasShortcutHintMode,
  (mode: CanvasShortcutHintMode) => void,
] {
  const mode = useSyncExternalStore(
    shortcutHintModePreference.subscribe,
    shortcutHintModePreference.get,
    shortcutHintModePreference.getDefault,
  );
  const setMode = useCallback((next: CanvasShortcutHintMode) => setCanvasShortcutHintMode(next), []);
  return [mode, setMode];
}

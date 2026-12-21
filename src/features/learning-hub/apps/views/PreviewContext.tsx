/**
 * 预览控制 Context
 *
 * 提供预览器的统一状态管理，包括缩放比例、字号比例等
 * 支持 docx、xlsx、pptx、image、text 等预览类型
 */

import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useMemo,
  useEffect,
  type ReactNode,
} from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';

import {
  ZOOM_MIN,
  ZOOM_MAX,
  FONT_MIN,
  FONT_MAX,
  schedulePreviewPrefsSave,
  flushPreviewPrefsSaves,
  loadPreviewPrefs,
  clampNumber,
} from './previewUtils';

import type { PreviewType as FullPreviewType } from '@/features/notes/types/reference';

// ============================================================================
// 类型定义
// ============================================================================

/** 预览控制所支持的类型子集（从 reference.ts 的 canonical PreviewType 中提取） */
export type PreviewType = Extract<FullPreviewType, 'docx' | 'xlsx' | 'pptx' | 'image' | 'text'> | null;

/** 预览控制 Context 值类型 */
export interface PreviewContextValue {
  /** 缩放比例，默认 1 */
  zoomScale: number;
  /** 字号比例，默认 1，仅用于 docx/xlsx */
  fontScale: number;
  /** 当前预览类型 */
  previewType: PreviewType;
  /** 设置缩放比例 */
  setZoomScale: (scale: number) => void;
  /** 设置字号比例 */
  setFontScale: (scale: number) => void;
  /** 重置缩放为默认值 */
  resetZoom: () => void;
  /** 重置字号为默认值 */
  resetFont: () => void;
  /** 设置预览类型 */
  setPreviewType: (type: PreviewType) => void;
}

/** PreviewProvider 组件属性 */
export interface PreviewProviderProps {
  /** 子组件 */
  children: ReactNode;
  /** 初始预览类型 */
  initialPreviewType?: PreviewType;
  /** 初始缩放比例 */
  initialZoomScale?: number;
  /** 初始字号比例 */
  initialFontScale?: number;
}

// ============================================================================
// 默认值
// ============================================================================

/** 默认缩放比例 */
const DEFAULT_ZOOM_SCALE = 1;
/** 默认字号比例 */
const DEFAULT_FONT_SCALE = 1;

function readPrefs(type: PreviewType) {
  if (type === 'docx' || type === 'xlsx') return loadPreviewPrefs(type);
  if (type === 'pptx') return { zoomScale: loadPreviewPrefs(type)?.zoomScale, fontScale: undefined };
  return null;
}

/** Context 默认值 */
const defaultContextValue: PreviewContextValue = {
  zoomScale: DEFAULT_ZOOM_SCALE,
  fontScale: DEFAULT_FONT_SCALE,
  previewType: null,
  setZoomScale: () => {},
  setFontScale: () => {},
  resetZoom: () => {},
  resetFont: () => {},
  setPreviewType: () => {},
};

// ============================================================================
// Context 创建
// ============================================================================

/** 预览控制 Context */
export const PreviewContext = createContext<PreviewContextValue>(defaultContextValue);

PreviewContext.displayName = 'PreviewContext';

// ============================================================================
// Hook
// ============================================================================

/**
 * 使用预览控制 Context 的 Hook
 *
 * @throws {Error} 在 PreviewProvider 外部使用时抛出错误
 * @returns PreviewContextValue
 *
 * @example
 * ```tsx
 * const { zoomScale, setZoomScale, resetZoom } = usePreviewContext();
 * ```
 */
export const usePreviewContext = (): PreviewContextValue => {
  const context = useContext(PreviewContext);

  if (context === defaultContextValue) {
    throw new Error('usePreviewContext 必须在 PreviewProvider 内部使用');
  }

  return context;
};

// ============================================================================
// Provider 组件
// ============================================================================

/**
 * 预览控制 Provider 组件
 *
 * 提供预览器状态管理，支持缩放比例和字号比例的持久化
 *
 * @example
 * ```tsx
 * <PreviewProvider initialPreviewType="docx">
 *   <DocxPreview />
 * </PreviewProvider>
 * ```
 */
export const PreviewProvider: React.FC<PreviewProviderProps> = ({
  children,
  initialPreviewType = null,
  initialZoomScale,
  initialFontScale,
}) => {
  // 预览类型状态
  const [previewType, setPreviewTypeState] = useState<PreviewType>(initialPreviewType);

  const [zoomScale, setZoomScaleState] = useState(() =>
    clampNumber(initialZoomScale ?? readPrefs(initialPreviewType)?.zoomScale ?? DEFAULT_ZOOM_SCALE, ZOOM_MIN, ZOOM_MAX)
  );
  const [fontScale, setFontScaleState] = useState(() =>
    clampNumber(initialFontScale ?? readPrefs(initialPreviewType)?.fontScale ?? DEFAULT_FONT_SCALE, FONT_MIN, FONT_MAX)
  );

  // 只持久化主动调整的字段。切换类型、重新打开预览和分屏中的旧快照都不能覆盖另一个窗口的调整。
  const setZoomScale = useCallback((scale: number) => {
    const next = clampNumber(scale, ZOOM_MIN, ZOOM_MAX);
    setZoomScaleState(next);
    if (previewType === 'docx' || previewType === 'xlsx' || previewType === 'pptx') {
      schedulePreviewPrefsSave(previewType, {
        zoomScale: next,
        fontScale: previewType === 'pptx' ? undefined : loadPreviewPrefs(previewType)?.fontScale,
      });
    }
  }, [previewType]);

  const setFontScale = useCallback((scale: number) => {
    const next = clampNumber(scale, FONT_MIN, FONT_MAX);
    setFontScaleState(next);
    if (previewType === 'docx' || previewType === 'xlsx') {
      schedulePreviewPrefsSave(previewType, {
        zoomScale: loadPreviewPrefs(previewType)?.zoomScale ?? DEFAULT_ZOOM_SCALE,
        fontScale: next,
      });
    }
  }, [previewType]);

  const resetZoom = useCallback(() => setZoomScale(DEFAULT_ZOOM_SCALE), [setZoomScale]);
  const resetFont = useCallback(() => setFontScale(DEFAULT_FONT_SCALE), [setFontScale]);

  // 关闭预览或 WebView 时写出最后一次调整。分屏各自持有监听，关闭一侧不影响另一侧。
  useEffect(() => {
    const unregister = registerEventEntries([
      { target: 'window', type: 'beforeunload', listener: () => flushPreviewPrefsSaves() },
    ]);
    return () => {
      unregister();
      flushPreviewPrefsSaves();
    };
  }, []);

  const setPreviewType = useCallback((type: PreviewType) => {
    const prefs = readPrefs(type);
    setPreviewTypeState(type);
    setZoomScaleState(prefs?.zoomScale ?? DEFAULT_ZOOM_SCALE);
    setFontScaleState(prefs?.fontScale ?? DEFAULT_FONT_SCALE);
  }, []);

  // 使用 useMemo 缓存 Context 值，避免不必要的重渲染
  const contextValue = useMemo<PreviewContextValue>(
    () => ({
      zoomScale,
      fontScale,
      previewType,
      setZoomScale,
      setFontScale,
      resetZoom,
      resetFont,
      setPreviewType,
    }),
    [
      zoomScale,
      fontScale,
      previewType,
      setZoomScale,
      setFontScale,
      resetZoom,
      resetFont,
      setPreviewType,
    ]
  );

  return (
    <PreviewContext.Provider value={contextValue}>
      {children}
    </PreviewContext.Provider>
  );
};

PreviewProvider.displayName = 'PreviewProvider';

// ============================================================================
// 导出常量（便于外部使用）
// ============================================================================

export { ZOOM_MIN, ZOOM_MAX, FONT_MIN, FONT_MAX } from './previewUtils';
export { DEFAULT_ZOOM_SCALE, DEFAULT_FONT_SCALE };

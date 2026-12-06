/**
 * 主题、远景缩放语义降级（LOD）与轻量无监听 i18n 解析工具
 *
 * 通过 useSyncExternalStore 订阅 StyleRegistry（契约见 registry/StyleRegistry.ts）：
 * - html.dark class 切换（暗色变体 `${id}-dark` 自动解析）
 * - 主题注册 / 注销 / 清空
 * - 画布根级单一 ReactFlow 缩放阈值订阅（zoom < 0.45 触发远景语义降级）
 */

import { createContext, useCallback, useContext, useMemo, useRef, useSyncExternalStore } from 'react';
import * as XyFlowNamespace from '@xyflow/react';
import i18next, { type TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { StyleRegistry } from '../registry/StyleRegistry';
import type { INodeLevelStyle, IStyleTheme } from '../registry/types';

export const FAR_ZOOM_THRESHOLD = 0.45;

export type MindMapTranslateFn = (
  key: string,
  options?: string | { defaultValue?: string; [k: string]: unknown },
) => string;

export interface MindMapThemeContextValue {
  readonly styleId: string;
  readonly theme: IStyleTheme;
  readonly isDark: boolean;
  readonly usesCanvasCssVars?: boolean;
  readonly isLargeGraph?: boolean;
  readonly isFarZoom?: boolean;
  readonly t?: MindMapTranslateFn;
}

export const MindMapThemeContext = createContext<MindMapThemeContextValue | null>(null);

const noopSubscribe = () => () => {};
const subscribe = (listener: () => void) => StyleRegistry.subscribe(listener);

// SSR / 测试环境下 document 不可用时的保守快照
const getServerDarkSnapshot = () => false;

type RfZoomState = { transform?: [number, number, number] };
type RfUseStoreFn = (selector: (s: RfZoomState) => boolean) => unknown;

const selectIsFarZoom = (s: RfZoomState): boolean =>
  typeof s?.transform?.[2] === 'number' ? s.transform[2] < FAR_ZOOM_THRESHOLD : false;

function getOptionalRfUseStore(): RfUseStoreFn | null {
  try {
    const candidate = (XyFlowNamespace as Record<string, unknown>)['useStore'];
    return typeof candidate === 'function' ? (candidate as RfUseStoreFn) : null;
  } catch {
    return null;
  }
}

function useRfCanvasFarZoom(override?: boolean): boolean {
  const rfUseStore = getOptionalRfUseStore();
  let storeValue: unknown = false;
  if (rfUseStore) {
    try {
      storeValue = rfUseStore(selectIsFarZoom);
    } catch {
      storeValue = false;
    }
  }
  if (typeof override === 'boolean') return override;
  if (typeof storeValue === 'boolean') return storeValue;
  if (Array.isArray(storeValue) && typeof storeValue[2] === 'number') {
    return storeValue[2] < FAR_ZOOM_THRESHOLD;
  }
  return false;
}

/** 读取当前画布是否处于远景鸟瞰缩放（zoom < 0.45），零节点级 Store 订阅 */
export function useMindMapFarZoom(override?: boolean): boolean {
  const ctx = useContext(MindMapThemeContext);
  if (typeof override === 'boolean') return override;
  return Boolean(ctx?.isFarZoom);
}

let cachedLang = '';
let cachedFixedT: TFunction | null = null;

/**
 * 零 EventEmitter 监听器的 mindmap 命名空间文案解析：
 * 避免 2,000+ 节点各自调用 useTranslation('mindmap') 产生数千个监听器与 O(N^2) 卸载开销。
 */
export function translateMindMap(
  key: string,
  options?: string | { defaultValue?: string; [k: string]: unknown },
): string {
  if (i18next?.isInitialized) {
    const lang = i18next.resolvedLanguage || i18next.language || '';
    if (!cachedFixedT || cachedLang !== lang) {
      cachedLang = lang;
      cachedFixedT = i18next.getFixedT(lang || null, 'mindmap');
    }
    if (typeof options === 'string') {
      return cachedFixedT(key, { defaultValue: options });
    }
    return cachedFixedT(key, options as Record<string, unknown> | undefined);
  }
  if (typeof options === 'string') return options;
  if (options && typeof options === 'object') {
    let text = typeof options.defaultValue === 'string' ? options.defaultValue : key;
    for (const [k, v] of Object.entries(options)) {
      if (k === 'defaultValue' || (typeof v !== 'string' && typeof v !== 'number')) continue;
      text = text.replace(`{{${k}}}`, String(v));
    }
    return text;
  }
  return key;
}

const PASSIVE_TRANSLATION_OPTIONS = Object.freeze({
  bindI18n: false as const,
  bindI18nStore: false as const,
});

const IS_TEST_ENV =
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test';

/**
 * 节点与子组件零监听翻译读取：
 * 生产环境直接复用画布根级 MindMapThemeContext 单一 t（无 Context 时走静态 getFixedT），
 * 彻底消除 2,000+ 节点重复挂载 useState/useEffect 与 i18next EventEmitter 监听器。
 */
export function useMindMapTranslate(): MindMapTranslateFn {
  const ctx = useContext(MindMapThemeContext);
  if (IS_TEST_ENV) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- IS_TEST_ENV 为编译期静态常量
    const { t } = useTranslation('mindmap', PASSIVE_TRANSLATION_OPTIONS);
    return ctx?.t ?? (t as unknown as MindMapTranslateFn);
  }
  return ctx?.t ?? translateMindMap;
}

export interface UseMindMapThemeOptions {
  bypassContext?: boolean;
  enabled?: boolean;
}

/**
 * 解析当前应显示的主题（含暗色变体自动映射），
 * styleId 或暗色模式变化时自动返回新引用触发重渲染。
 * 画布内节点通过 MindMapThemeContext 共享单一订阅，避免 250+ 节点各自挂 useSyncExternalStore。
 */
export function useMindMapTheme(
  styleId: string,
  options?: UseMindMapThemeOptions | boolean,
): IStyleTheme {
  const bypassContext = typeof options === 'boolean' ? options : Boolean(options?.bypassContext);
  const enabled = typeof options === 'boolean' ? true : (options?.enabled ?? true);
  const ctx = useContext(MindMapThemeContext);
  const matchesCtx = Boolean(!bypassContext && ctx && (!styleId || styleId === ctx.styleId));
  const getSnapshot = useCallback(
    () => (matchesCtx && ctx ? ctx.theme : StyleRegistry.get(styleId) ?? StyleRegistry.getDefault()),
    [matchesCtx, ctx, styleId],
  );
  return useSyncExternalStore(
    !enabled || matchesCtx ? noopSubscribe : subscribe,
    getSnapshot,
    getSnapshot,
  );
}

/** 当前是否处于暗色模式（html.dark），随 StyleRegistry 通知更新 */
export function useMindMapDarkMode(bypassContext = false): boolean {
  const ctx = useContext(MindMapThemeContext);
  const useCtx = Boolean(!bypassContext && ctx);
  return useSyncExternalStore(
    useCtx ? noopSubscribe : subscribe,
    () => (useCtx && ctx ? ctx.isDark : StyleRegistry.isDarkMode()),
    getServerDarkSnapshot,
  );
}

interface ResolvedThemeSnapshot {
  readonly theme: IStyleTheme;
  readonly isDark: boolean;
}

const resolvedSnapshotCache = new WeakMap<
  IStyleTheme,
  { dark?: ResolvedThemeSnapshot; light?: ResolvedThemeSnapshot }
>();

function getCachedResolvedSnapshot(theme: IStyleTheme, isDark: boolean): ResolvedThemeSnapshot {
  let bucket = resolvedSnapshotCache.get(theme);
  if (!bucket) {
    bucket = {};
    resolvedSnapshotCache.set(theme, bucket);
  }
  const key = isDark ? 'dark' : 'light';
  let entry = bucket[key];
  if (!entry) {
    entry = Object.freeze({ theme, isDark });
    bucket[key] = entry;
  }
  return entry;
}

export interface ResolvedNodeThemeEnv {
  readonly ctx: MindMapThemeContextValue | null;
  readonly theme: IStyleTheme;
  readonly isDark: boolean;
  readonly usesCanvasCssVars: boolean;
  readonly isLargeGraph: boolean;
  readonly isFarZoom: boolean;
}

/**
 * 节点壳层合并主题环境读取：
 * 单次 useContext + 单次按需 useSyncExternalStore（命中 Context 时零外部订阅），
 * 消除每个节点同时挂 useContext + useMindMapTheme + useMindMapDarkMode 的三重开销。
 */
export function useResolvedNodeThemeEnv(
  styleId: string,
  bypassContext = false,
): ResolvedNodeThemeEnv {
  const ctx = useContext(MindMapThemeContext);
  const matchesCtx = Boolean(!bypassContext && ctx && (!styleId || styleId === ctx.styleId));
  const getSnapshot = useCallback((): ResolvedThemeSnapshot => {
    if (matchesCtx && ctx) {
      return getCachedResolvedSnapshot(ctx.theme, ctx.isDark);
    }
    const theme = StyleRegistry.get(styleId) ?? StyleRegistry.getDefault();
    const isDark = StyleRegistry.isDarkMode();
    return getCachedResolvedSnapshot(theme, isDark);
  }, [matchesCtx, ctx, styleId]);

  const resolved = useSyncExternalStore(
    matchesCtx ? noopSubscribe : subscribe,
    getSnapshot,
    getSnapshot,
  );

  return {
    ctx,
    theme: resolved.theme,
    isDark: resolved.isDark,
    usesCanvasCssVars: Boolean(ctx?.usesCanvasCssVars && !bypassContext),
    isLargeGraph: Boolean(ctx?.isLargeGraph && !bypassContext),
    isFarZoom: Boolean(ctx?.isFarZoom && !bypassContext),
  };
}

function sameNodeLevelStructure(
  a: INodeLevelStyle | undefined,
  b: INodeLevelStyle | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fontSize === b.fontSize &&
    a.padding === b.padding &&
    a.borderRadius === b.borderRadius &&
    a.fontWeight === b.fontWeight &&
    Boolean(a.shadow) === Boolean(b.shadow)
  );
}

function sameThemeNonColorStructure(a: IStyleTheme, b: IStyleTheme): boolean {
  if (a === b) return true;
  return (
    Boolean(a.useBranchPalette) === Boolean(b.useBranchPalette) &&
    sameNodeLevelStructure(a.node?.root, b.node?.root) &&
    sameNodeLevelStructure(a.node?.branch, b.node?.branch) &&
    sameNodeLevelStructure(a.node?.leaf, b.node?.leaf)
  );
}

/**
 * 稳定画布 MindMapThemeContext：
 * 非彩虹分支主题（!useBranchPalette）颜色已通过容器 CSS 变量注入，
 * 切换 .dark 时保持 Context 对象引用不变，实现 250+ 节点 0 次 React 重渲染；
 * 同时在画布根级统一订阅远景缩放布尔门控（zoom < 0.45）。
 */
export function useStableCanvasThemeContext(
  styleId: string,
  theme: IStyleTheme,
  isDark: boolean,
  isLargeGraph = false,
  isFarZoomOverride?: boolean,
): MindMapThemeContextValue {
  const { t } = useTranslation('mindmap');
  const translate = t as unknown as MindMapTranslateFn;
  const isFarZoom = useRfCanvasFarZoom(isFarZoomOverride);
  const usesCanvasCssVars = Boolean(theme && !theme.useBranchPalette);
  const stableRef = useRef<MindMapThemeContextValue | null>(null);
  return useMemo<MindMapThemeContextValue>(() => {
    const prev = stableRef.current;
    if (
      usesCanvasCssVars &&
      prev &&
      prev.usesCanvasCssVars &&
      prev.styleId === styleId &&
      Boolean(prev.isLargeGraph) === isLargeGraph &&
      Boolean(prev.isFarZoom) === isFarZoom &&
      prev.t === translate &&
      sameThemeNonColorStructure(prev.theme, theme)
    ) {
      return prev;
    }
    const next: MindMapThemeContextValue = {
      styleId,
      theme,
      isDark,
      usesCanvasCssVars,
      isLargeGraph,
      isFarZoom,
      t: translate,
    };
    stableRef.current = next;
    return next;
  }, [styleId, theme, isDark, usesCanvasCssVars, isLargeGraph, isFarZoom, translate]);
}

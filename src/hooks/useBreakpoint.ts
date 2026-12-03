import React, { createContext, useContext, useMemo } from 'react';
import { useMediaQuery } from './useMediaQuery';
import { BREAKPOINTS } from '@/config/breakpoints';

export type Breakpoint = 'mobile' | 'tablet' | 'laptop' | 'desktop' | 'wide';

/**
 * 容器级断点阈值（px）：
 * - `< 540`：紧凑单列（学习桌面 480px 分屏子窗 / 手机竖屏）
 * - `540–839`：中等容器（学习桌面中等分屏 / 平板竖屏）
 * - `< 768`：视为小容器（与 `isSmallScreen` 切紧凑/卡片流阈值一致）
 * - `>= 840`：宽容器
 */
export const CONTAINER_BREAKPOINTS = {
  compact: 540,
  small: BREAKPOINTS.md,
  medium: 840,
} as const;

export type ContainerTier = 'compact' | 'medium' | 'wide';

export interface ContainerSize {
  width: number;
  height?: number;
}

export const ContainerSizeContext = createContext<ContainerSize | null>(null);

export interface ContainerSizeProviderProps {
  width: number;
  height?: number;
  children: React.ReactNode;
}

/**
 * 容器尺寸上下文提供者（供 WindowShell 等可缩放子窗容器注入真实内容宽度）。
 * 当 width <= 0 或无效时提供 null，使后代 useBreakpoint 无缝回退到视口媒体查询。
 */
export const ContainerSizeProvider: React.FC<ContainerSizeProviderProps> = ({
  width,
  height,
  children,
}) => {
  const normalizedWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  const normalizedHeight =
    typeof height === 'number' && Number.isFinite(height) && height > 0
      ? Math.round(height)
      : undefined;

  const value = useMemo<ContainerSize | null>(
    () =>
      normalizedWidth > 0
        ? {
            width: normalizedWidth,
            ...(normalizedHeight !== undefined ? { height: normalizedHeight } : {}),
          }
        : null,
    [normalizedWidth, normalizedHeight],
  );

  return React.createElement(ContainerSizeContext.Provider, { value }, children);
};

/**
 * 响应式断点 Hook
 * 提供统一的屏幕与容器尺寸检测能力。
 * 当祖先存在有效的 ContainerSizeProvider（如学习桌面子窗 WindowShell）时，
 * 优先按容器实宽计算断点与 isMobile / isSmallScreen / isCompact；
 * 无 Provider 时无缝回退至 window 媒体查询，保持 100% 向后兼容。
 *
 * @example
 * const { isSmallScreen, isCompact, isTablet, currentBreakpoint } = useBreakpoint();
 *
 * if (isSmallScreen) {
 *   return <MobileLayout />;
 * }
 */
export function useBreakpoint() {
  const container = useContext(ContainerSizeContext);

  // 严格保持 5 条媒体查询订阅（与既有测试基线一致，无 Provider 时直接驱动断点）
  const mediaSm = useMediaQuery(`(min-width: ${BREAKPOINTS.sm}px)`);
  const mediaMd = useMediaQuery(`(min-width: ${BREAKPOINTS.md}px)`);
  const mediaLg = useMediaQuery(`(min-width: ${BREAKPOINTS.lg}px)`);
  const mediaXl = useMediaQuery(`(min-width: ${BREAKPOINTS.xl}px)`);
  const media2Xl = useMediaQuery(`(min-width: ${BREAKPOINTS['2xl']}px)`);

  const containerWidth =
    container && Number.isFinite(container.width) && container.width > 0
      ? container.width
      : null;
  const containerHeight =
    container &&
    typeof container.height === 'number' &&
    Number.isFinite(container.height) &&
    container.height > 0
      ? container.height
      : null;

  const result = useMemo(() => {
    const isContainerScoped = containerWidth !== null;
    const isSm = isContainerScoped ? containerWidth >= BREAKPOINTS.sm : mediaSm;
    const isMd = isContainerScoped ? containerWidth >= BREAKPOINTS.md : mediaMd;
    const isLg = isContainerScoped ? containerWidth >= BREAKPOINTS.lg : mediaLg;
    const isXl = isContainerScoped ? containerWidth >= BREAKPOINTS.xl : mediaXl;
    const is2Xl = isContainerScoped ? containerWidth >= BREAKPOINTS['2xl'] : media2Xl;

    const isCompact = isContainerScoped
      ? containerWidth < CONTAINER_BREAKPOINTS.compact
      : !mediaSm;
    const isMediumContainer = isContainerScoped
      ? containerWidth >= CONTAINER_BREAKPOINTS.compact && containerWidth < CONTAINER_BREAKPOINTS.medium
      : mediaSm && !mediaLg;
    const containerTier: ContainerTier = isContainerScoped
      ? containerWidth < CONTAINER_BREAKPOINTS.compact
        ? 'compact'
        : containerWidth < CONTAINER_BREAKPOINTS.medium
          ? 'medium'
          : 'wide'
      : !mediaSm
        ? 'compact'
        : !mediaLg
          ? 'medium'
          : 'wide';

    // 判断当前处于哪个断点范围
    let currentBreakpoint: Breakpoint = 'mobile';
    if (is2Xl) currentBreakpoint = 'wide';
    else if (isXl) currentBreakpoint = 'desktop';
    else if (isLg) currentBreakpoint = 'laptop';
    else if (isMd) currentBreakpoint = 'tablet';
    else if (isSm) currentBreakpoint = 'mobile';

    return {
      // 具体断点检测
      isSm,
      isMd,
      isLg,
      isXl,
      is2Xl,

      // 语义化别名（与 isSmallScreen 同源：<768px 为小容器/移动端布局）
      isMobile: !isMd,
      isCompact,
      isMediumContainer,
      containerTier,
      containerWidth,
      containerHeight,
      isContainerScoped,

      // L-1 修复（2026-07）：isTablet 统一对齐 useIsTablet 的区间（768px ~ 1280px）
      isTablet: isMd && !isXl,
      isLaptop: isLg && !is2Xl,
      isDesktop: isXl,
      isWide: is2Xl,

      // 常用组合判断
      isSmallScreen: !isMd,     // < 768px，常用于切换紧凑/移动端布局
      isMediumScreen: isMd && !isXl, // 768px ~ 1280px
      isLargeScreen: isXl,      // >= 1280px

      // 当前断点
      currentBreakpoint,

      // 获取当前宽度范围（容器作用域下返回实宽，否则估算）
      getApproximateWidth: (): number => {
        if (containerWidth !== null) return Math.round(containerWidth);
        if (is2Xl) return 1600;
        if (isXl) return 1400;
        if (isLg) return 1100;
        if (isMd) return 900;
        if (isSm) return 700;
        return 400;
      },
    };
  }, [containerWidth, containerHeight, mediaSm, mediaMd, mediaLg, mediaXl, media2Xl]);

  return result;
}

/**
 * 容器级响应式断点 Hook（显式语义出口）
 * 在 ContainerSizeProvider 内基于容器实宽分级：
 * - `< 540px`：compact（紧凑单列）
 * - `540–839px`：medium（中等容器）
 * - `>= 840px`：wide（宽容器）
 * - `< 768px`：isSmallScreen / isMobile = true
 * 无 Provider 时回退视口断点。
 */
export function useContainerBreakpoint() {
  const bp = useBreakpoint();
  return useMemo(
    () => ({
      ...bp,
      width: bp.containerWidth,
      height: bp.containerHeight,
      tier: bp.containerTier,
      isMedium: bp.isMediumContainer,
    }),
    [bp],
  );
}

/**
 * 简化版：只检测是否为移动端（<768px，与 isSmallScreen / App shell 同源）
 *
 * 实现为 isSmallScreen 同款查询的精确取反（!min-width:768），
 * 而非 max-width:767——后者在缩放产生的小数视口宽度（如 767.5px）下
 * 会与 isSmallScreen 判定不一致，导致布局分支错位。
 */
export function useIsMobile(): boolean {
  return !useMediaQuery(`(min-width: ${BREAKPOINTS.md}px)`);
}

/**
 * 简化版：只检测是否为平板（768px ≤ 宽度 < 1280px，边界与 useBreakpoint 精确互补）
 */
export function useIsTablet(): boolean {
  const isAboveMobile = useMediaQuery(`(min-width: ${BREAKPOINTS.md}px)`);
  const isDesktopUp = useMediaQuery(`(min-width: ${BREAKPOINTS.xl}px)`);
  return isAboveMobile && !isDesktopUp;
}

/**
 * 手机横屏媒体查询：矮 + 横，排除宽矮桌面窗口（> 960px）与平板横屏（> 500px）
 */
export const PHONE_LANDSCAPE_MEDIA_QUERY =
  '(orientation: landscape) and (max-height: 500px) and (max-width: 960px)';

/**
 * 纯函数：判定给定视口宽高是否处于手机横屏自适应区间
 * 与 PHONE_LANDSCAPE_MEDIA_QUERY 严格一致（width > height 且 height <= 500 且 width <= 960）
 */
export function isPhoneLandscapeViewport(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }
  return width > height && height <= 500 && width <= 960;
}

/**
 * 检测当前视口是否处于手机横屏紧凑模式
 */
export function usePhoneLandscape(): boolean {
  return useMediaQuery(PHONE_LANDSCAPE_MEDIA_QUERY);
}

export default useBreakpoint;

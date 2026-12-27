import * as React from 'react';
import { overlaySpace, subscribeMenuBounds } from '../menuBounds';
import { aboveMenuOwner, menuPortal, trackMenuAnchor } from './menuPlacement';
import { addVisualViewportChangeListener, getVisualViewportSize } from '../visualViewport';
import {
  subscribeWorkbenchGestureFrames,
  type WorkbenchGestureFrameSignal,
} from '@/features/workbench/core/workbenchGestureFollowers';

export interface RootMenuPosition {
  top: number;
  left: number;
  origin: 'top' | 'bottom';
  originX: number;
  availableWidth: number;
  inlineLimit?: number;
  availableHeight: number;
  ownerZ?: number;
  /** 下拉菜单上下都放不下时被限高（内部滚动） */
  constrained?: boolean;
}

export interface SubMenuPosition {
  left: number;
  top: number;
  availableHeight: number;
  availableWidth: number;
  inlineLimit?: number;
  ownerZ?: number;
  overlapsTrigger: boolean;
}

const INITIAL_ROOT_POSITION: RootMenuPosition = {
  top: 0,
  left: 0,
  origin: 'top',
  originX: 0,
  availableWidth: 0,
  availableHeight: 0,
};

export function isSameRootMenuPosition(a: RootMenuPosition, b: RootMenuPosition): boolean {
  return (
    a.top === b.top &&
    a.left === b.left &&
    a.origin === b.origin &&
    a.originX === b.originX &&
    a.availableWidth === b.availableWidth &&
    a.inlineLimit === b.inlineLimit &&
    a.ownerZ === b.ownerZ &&
    a.availableHeight === b.availableHeight &&
    a.constrained === b.constrained
  );
}

export function isSameSubMenuPosition(a: SubMenuPosition | null, b: SubMenuPosition): boolean {
  return (
    a !== null &&
    a.left === b.left &&
    a.top === b.top &&
    a.availableHeight === b.availableHeight &&
    a.overlapsTrigger === b.overlapsTrigger &&
    a.availableWidth === b.availableWidth &&
    a.inlineLimit === b.inlineLimit &&
    a.ownerZ === b.ownerZ
  );
}

export interface ComputeRootMenuPositionParams {
  contentEl: HTMLElement;
  triggerEl: HTMLElement | null;
  menuViewportEl: HTMLElement | null;
  menuMode: 'dropdown' | 'context' | undefined;
  align: 'start' | 'center' | 'end';
  collisionPadding: number;
  maxHeight?: number | string;
  contextPositionX: number;
  contextPositionY: number;
}

export function computeRootMenuPosition({
  contentEl,
  triggerEl,
  menuViewportEl,
  menuMode,
  align,
  collisionPadding,
  maxHeight,
  contextPositionX,
  contextPositionY,
}: ComputeRootMenuPositionParams): RootMenuPosition | null {
  // Keep collision placement independent from ui-zoom-fade-in transforms.
  const contentRect = {
    width: contentEl.offsetWidth,
    height: contentEl.offsetHeight,
  };
  // 软键盘感知：用 visualViewport 尺寸做边界（键盘弹出时 innerHeight 不变，
  // 只有 visualViewport.height 缩小），桌面端两者相等、行为不变。
  const viewport = getVisualViewportSize();
  const pad = Math.max(0, collisionPadding);
  const bounds = overlaySpace(contentEl, viewport, pad);
  const availableWidth = bounds.width;
  const inlineLimit = contentRect.width >= availableWidth ? availableWidth : undefined;
  const ownerZ = aboveMenuOwner(triggerEl);
  contentRect.width = Math.min(contentRect.width, availableWidth);
  let anchorX: number;
  const gap = 6;
  let top: number;
  let left: number;
  let origin: 'top' | 'bottom' = 'top';
  let constrainedHeight: number | null = null;

  if (menuMode === 'context') {
    // 默认以点击点为左上角向下展开；下方空间不足时，改用同一点击点
    // 作为左下角向上展开。最后仍走统一边界钳位，处理菜单高于视口等极端情况。
    const pointY = bounds.y(contextPositionY);
    const fitsBelow = pointY + contentRect.height <= bounds.bottom;
    top = fitsBelow ? pointY : pointY - contentRect.height;
    left = anchorX = bounds.x(contextPositionX);
    if (!fitsBelow) origin = 'bottom';
    // Keep the scroll container after its first constrained measurement.
    if (Math.max(contentRect.height, contentEl.scrollHeight) > bounds.bottom - bounds.top) {
      constrainedHeight = Math.max(0, Math.floor(bounds.bottom - bounds.top));
    }
  } else {
    // 下拉菜单模式：使用触发器位置
    if (!triggerEl) return null;
    const triggerRect = bounds.rect(triggerEl);

    // 下方放得下就向下；否则上方放得下就向上；两边都放不下时选空间大的一侧，
    // 并把菜单高度限制在该侧（内部滚动）。之前两边都放不下时整体贴到视口底部，
    // 菜单会盖住自己的触发按钮和顶部状态栏（导图「更多操作」这类长菜单）。
    // 限高菜单的滚动在内层。测量未裁切内容，防止位置观察器把收缩后的
    // 高度误当成自然高度，再次展开菜单并遮住触发器。
    const overflow = menuViewportEl ? Math.max(0, menuViewportEl.scrollHeight - menuViewportEl.clientHeight) : 0;
    const desiredHeight = Math.max(contentRect.height + overflow, contentEl.scrollHeight);
    const naturalHeight = typeof maxHeight === 'number' ? Math.min(maxHeight, desiredHeight) : desiredHeight;
    const spaceBelow = bounds.bottom - (triggerRect.bottom + gap);
    const spaceAbove = triggerRect.top - gap - bounds.top;
    if (naturalHeight <= spaceBelow) {
      top = triggerRect.bottom + gap;
    } else if (naturalHeight <= spaceAbove) {
      top = triggerRect.top - gap - naturalHeight;
      origin = 'bottom';
    } else if (spaceBelow >= spaceAbove) {
      top = triggerRect.bottom + gap;
      constrainedHeight = Math.max(0, Math.floor(spaceBelow));
    } else {
      constrainedHeight = Math.max(0, Math.floor(spaceAbove));
      top = triggerRect.top - gap - constrainedHeight;
      origin = 'bottom';
    }
    if (constrainedHeight !== null) contentRect.height = constrainedHeight;

    const fraction = align === 'start' ? 0 : align === 'center' ? 0.5 : 1;
    anchorX = triggerRect.left + triggerRect.width * fraction;
    left = anchorX - contentRect.width * fraction;
  }

  // 边界检测
  left = Math.max(bounds.left, Math.min(left, bounds.right - contentRect.width));
  const originX = Math.min(contentRect.width, Math.max(0, anchorX - left));

  const maxTop = bounds.bottom - contentRect.height;
  top = Math.max(bounds.top, Math.min(top, maxTop));
  const remainingToBottom = Math.max(0, Math.floor(bounds.bottom - top));
  const availableHeight =
    constrainedHeight !== null ? Math.min(constrainedHeight, remainingToBottom) : remainingToBottom;
  const constrained = constrainedHeight !== null;

  return {
    top,
    left,
    origin,
    originX,
    availableWidth,
    inlineLimit,
    availableHeight,
    constrained,
    ownerZ,
  };
}

export function computeSubMenuPosition(triggerEl: HTMLElement, contentEl: HTMLElement): SubMenuPosition {
  // The submenu has the same animated entry class as its parent menu.
  const contentRect = {
    width: contentEl.offsetWidth,
    height: contentEl.offsetHeight,
  };
  // 与主菜单一致：边界用 visualViewport 尺寸，感知软键盘
  const viewport = getVisualViewportSize();
  const viewportPadding = 8;
  const gap = 6;

  const bounds = overlaySpace(contentEl, viewport, viewportPadding);
  const triggerRect = bounds.rect(triggerEl);
  const ownerZ = aboveMenuOwner(triggerEl);
  const availableWidth = bounds.width;
  const inlineLimit = contentRect.width >= availableWidth ? availableWidth : undefined;
  contentRect.width = Math.min(contentRect.width, availableWidth);
  const rightRoom = bounds.right - triggerRect.right - gap;
  const leftRoom = triggerRect.left - gap - bounds.left;
  const preferredLeft =
    rightRoom >= contentRect.width || rightRoom >= leftRoom
      ? triggerRect.right + gap
      : triggerRect.left - gap - contentRect.width;
  const left = Math.max(bounds.left, Math.min(preferredLeft, bounds.right - contentRect.width));

  const preferredTop = triggerRect.top - 4;
  const fitsBelow = preferredTop + contentRect.height <= bounds.bottom;
  const flippedUpTop = triggerRect.bottom + 4 - contentRect.height;
  const targetTop = fitsBelow
    ? preferredTop
    : flippedUpTop >= bounds.top
      ? flippedUpTop
      : bounds.bottom - contentRect.height;
  const top = Math.max(bounds.top, Math.min(targetTop, bounds.bottom - contentRect.height));
  const availableHeight = Math.max(0, bounds.bottom - bounds.top);
  const overlapsTrigger = left < triggerRect.right && left + contentRect.width > triggerRect.left;

  return {
    left,
    top,
    availableHeight,
    availableWidth,
    inlineLimit,
    overlapsTrigger,
    ownerZ,
  };
}

export interface UseRootMenuPositioningOptions {
  isOpen: boolean;
  shouldRender: boolean;
  menuMode: 'dropdown' | 'context' | undefined;
  align: 'start' | 'center' | 'end';
  collisionPadding: number;
  maxHeight?: number | string;
  contextPositionX: number;
  contextPositionY: number;
  contentRef: React.RefObject<HTMLDivElement>;
  triggerRef: React.RefObject<HTMLDivElement> | undefined;
  menuViewportRef: React.RefObject<HTMLDivElement>;
  onDismiss?: () => void;
}

export function useRootMenuPositioning({
  isOpen,
  shouldRender,
  menuMode,
  align,
  collisionPadding,
  maxHeight,
  contextPositionX,
  contextPositionY,
  contentRef,
  triggerRef,
  menuViewportRef,
  onDismiss,
}: UseRootMenuPositioningOptions): {
  position: RootMenuPosition;
  portalTarget: Element | null;
} {
  const [position, setPosition] = React.useState<RootMenuPosition>(INITIAL_ROOT_POSITION);
  const portalContainerRef = React.useRef<Element | null>(null);
  const dismissRef = React.useRef(onDismiss);
  React.useLayoutEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);

  // Retain the same portal during exit even when the owner has just unmounted.
  const portalTarget =
    shouldRender && typeof document !== 'undefined'
      ? menuPortal(triggerRef?.current) ?? portalContainerRef.current ?? document.body
      : null;

  React.useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    portalContainerRef.current = portalTarget;
    if (!isOpen || !shouldRender) return;

    const updatePosition = () => {
      const contentEl = contentRef.current;
      if (!contentEl || contentEl.dataset.wbGestureFollow === 'drag') return;
      const next = computeRootMenuPosition({
        contentEl,
        triggerEl: triggerRef?.current ?? null,
        menuViewportEl: menuViewportRef.current,
        menuMode,
        align,
        collisionPadding,
        maxHeight,
        contextPositionX,
        contextPositionY,
      });
      if (!next) return;
      setPosition((prev) => (isSameRootMenuPosition(prev, next) ? prev : next));
    };

    // Workbench drag frames are emitted after WindowShell writes its transform.
    // Apply the same delta immediately; a follower rAF would lag by one frame.
    // On release, suppress the dropdown transition while the anchor commits,
    // otherwise the menu animates from the old unanchored position.
    const clearGestureFollow = (reposition: boolean) => {
      const el = contentRef.current;
      if (!el) return;
      const wasFollowing = el.dataset.wbGestureFollow === 'drag';
      if (!wasFollowing) {
        if (reposition) updatePosition();
        return;
      }
      delete el.dataset.wbGestureFollow;
      el.style.removeProperty('--wb-follow-x');
      el.style.removeProperty('--wb-follow-y');
      el.dataset.wbGestureRelease = 'true';
      // Flush the no-transition state before React commits the new left/top.
      void el.offsetWidth;
      if (reposition) updatePosition();
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (el.isConnected) delete el.dataset.wbGestureRelease;
        });
      });
    };

    const handleGestureFrame = (signal: WorkbenchGestureFrameSignal) => {
      const el = contentRef.current;
      if (!el) return;
      if (signal.phase === 'drag') {
        el.dataset.wbGestureFollow = 'drag';
        el.style.setProperty('--wb-follow-x', `${signal.x ?? 0}px`);
        el.style.setProperty('--wb-follow-y', `${signal.y ?? 0}px`);
        return;
      }
      clearGestureFollow(true);
    };

    let stopTracking: (() => void) | undefined;
    const observe = () => {
      const anchor = triggerRef?.current;
      const content = contentRef.current;
      if (anchor && content) {
        stopTracking = trackMenuAnchor(anchor, content, updatePosition, () => dismissRef.current?.());
      }
    };
    observe();
    const rafId = requestAnimationFrame(() => {
      // An initially-open controlled menu mounts before its parent's ref.
      if (!stopTracking) observe();
      else updatePosition();
    });
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    // 软键盘弹出/收起只反映在 visualViewport 上（对照 ComposerPanelOverlay）；
    // window 监听保留作兜底，桌面无 visualViewport 变化时行为等价。
    const removeVisualViewportListener = addVisualViewportChangeListener(updatePosition);
    const removeBoundsListener = subscribeMenuBounds(updatePosition);
    const unsubscribeGestureFrames = subscribeWorkbenchGestureFrames(handleGestureFrame, () => triggerRef?.current);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      stopTracking?.();
      removeVisualViewportListener();
      removeBoundsListener();
      unsubscribeGestureFrames();
    };
  }, [
    align,
    collisionPadding,
    contentRef,
    contextPositionX,
    contextPositionY,
    isOpen,
    maxHeight,
    menuMode,
    menuViewportRef,
    portalTarget,
    shouldRender,
    triggerRef,
  ]);

  return { position, portalTarget };
}

export interface UseSubMenuPositioningOptions {
  open: boolean;
  mounted: boolean;
  triggerRef: React.RefObject<HTMLDivElement> | undefined;
  contentRef: React.RefObject<HTMLDivElement> | undefined;
  onDismiss?: () => void;
}

export function useSubMenuPositioning({
  open,
  mounted,
  triggerRef,
  contentRef,
  onDismiss,
}: UseSubMenuPositioningOptions): SubMenuPosition | null {
  const [position, setPosition] = React.useState<SubMenuPosition | null>(null);
  const dismissRef = React.useRef(onDismiss);
  React.useLayoutEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);

  React.useLayoutEffect(() => {
    if (!open || !mounted || typeof window === 'undefined') return;

    const updatePosition = () => {
      const triggerEl = triggerRef?.current;
      const contentEl = contentRef?.current;
      if (!triggerEl || !contentEl) return;
      const next = computeSubMenuPosition(triggerEl, contentEl);
      setPosition((prev) => (isSameSubMenuPosition(prev, next) ? prev : next));
    };

    const anchor = triggerRef?.current;
    const content = contentRef?.current;
    if (!anchor || !content) return;
    const stopTracking = trackMenuAnchor(anchor, content, updatePosition, () => dismissRef.current?.());
    const frame = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition, { passive: true });
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    const removeVisualViewportListener = addVisualViewportChangeListener(updatePosition);
    const removeBoundsListener = subscribeMenuBounds(updatePosition);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      removeVisualViewportListener();
      removeBoundsListener();
      stopTracking();
    };
  }, [contentRef, mounted, open, triggerRef]);

  return position;
}

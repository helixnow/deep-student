import * as React from 'react';
import { registerBackHandler, BACK_PRIORITY } from '@/platform/navigation/backHandlers';
import { isBackTargetActive } from '@/platform/navigation/backTarget';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import {
  AppMenuContext,
  AppMenuSubContext,
  AppMenuSubLevelContext,
  type AppMenuSubContextValue,
} from './appMenuContext';

export interface PointerPoint {
  clientX: number;
  clientY: number;
}

export interface FlyoutRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Crossing a neighbouring row on the way to the flyout must not replace it.
 * Project the previous pointer position onto the flyout's near edge, including left flips.
 */
export function isPointerMovingTowardFlyout(
  from: PointerPoint,
  to: PointerPoint,
  rect: FlyoutRect,
): boolean {
  const edge = from.clientX < rect.left ? rect.left : rect.right;
  const deltaX = edge - from.clientX;
  if (deltaX === 0) return false;
  const progress = (to.clientX - from.clientX) / deltaX;
  return (
    progress > 0 &&
    progress <= 1 &&
    to.clientY >= from.clientY + progress * (rect.top - from.clientY) &&
    to.clientY <= from.clientY + progress * (rect.bottom - from.clientY)
  );
}

interface UseSubmenuHoverTriangleOptions {
  open: boolean;
  shouldOpenOnClick: boolean;
  hoverDelay: number;
  protectUntil: React.MutableRefObject<number> | undefined;
  contentRef: React.RefObject<HTMLDivElement>;
}

function useSubmenuHoverTriangle({
  open,
  shouldOpenOnClick,
  hoverDelay,
  protectUntil,
  contentRef,
}: UseSubmenuHoverTriangleOptions): void {
  React.useEffect(() => {
    if (!open || shouldOpenOnClick || !hoverDelay || !protectUntil) return;
    let previous: MouseEvent | undefined;
    const dispose = registerEventEntries([
      {
        target: 'document',
        type: 'mousemove',
        listener: (event) => {
          const point = event as MouseEvent;
          const from = previous;
          previous = point;
          const panel = contentRef.current;
          if (!panel || !from || panel.contains(point.target as Node)) {
            protectUntil.current = 0;
            return;
          }
          const rect = panel.getBoundingClientRect();
          const movingInside = isPointerMovingTowardFlyout(from, point, rect);
          protectUntil.current = movingInside ? Date.now() + 360 : 0;
        },
      },
    ]);
    return () => {
      dispose();
      protectUntil.current = 0;
    };
  }, [contentRef, hoverDelay, open, protectUntil, shouldOpenOnClick]);
}

export function useAppMenuSubmenuState(openOnClick: boolean): {
  contextValue: AppMenuSubContextValue;
  shouldOpenOnClick: boolean;
  triggerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  scheduleClose: () => void;
} {
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const shouldOpenOnClick = openOnClick || isCoarsePointer;
  const [open, setOpen] = React.useState(false);
  const [focusRequest, setFocusRequest] = React.useState<AppMenuSubContextValue['focusRequest']>(null);
  const triggerRef = React.useRef<HTMLDivElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const hoverTimerRef = React.useRef<number | null>(null);
  const subId = React.useId();
  const levelCtx = React.useContext(AppMenuSubLevelContext);
  const hoverDelay = levelCtx?.hoverDelay ?? 0;
  const protectUntil = levelCtx?.protectUntil;

  useSubmenuHoverTriangle({
    open,
    shouldOpenOnClick,
    hoverDelay,
    protectUntil,
    contentRef,
  });

  const clearHoverTimer = React.useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const claimActive = React.useCallback(() => {
    levelCtx?.setActiveSubId(subId);
  }, [levelCtx, subId]);

  const releaseActive = React.useCallback(() => {
    levelCtx?.setActiveSubId((cur) => (cur === subId ? null : cur));
  }, [levelCtx, subId]);

  const openSub = React.useCallback(() => {
    clearHoverTimer();
    claimActive();
    setOpen(true);
  }, [claimActive, clearHoverTimer]);

  const openWithFocus = React.useCallback(
    (intent: 'keyboard' | 'pointer') => {
      openSub();
      setFocusRequest({ intent });
    },
    [openSub],
  );

  const closeSub = React.useCallback(() => {
    clearHoverTimer();
    releaseActive();
    setOpen(false);
  }, [clearHoverTimer, releaseActive]);

  // 系统返回与子菜单内的 ArrowLeft / Escape 一样，只收起本级并归焦父项。
  // 父菜单退场动画仍保留子树，故同时检查根的打开状态及触发器所属视图。
  const root = React.useContext(AppMenuContext);
  const rootTrigger = root?.triggerRef;
  const closeSubRef = React.useRef(closeSub);
  React.useLayoutEffect(() => {
    closeSubRef.current = closeSub;
  }, [closeSub]);
  React.useEffect(() => {
    if (!open || !root?.open) return;
    return registerBackHandler(() => {
      if (!isBackTargetActive(rootTrigger?.current ?? null)) return false;
      closeSubRef.current();
      triggerRef.current?.focus({ preventScroll: true });
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open, root?.open, rootTrigger]);

  const scheduleHover = React.useCallback(
    (action: () => void, delay: number) => {
      clearHoverTimer();
      if (!delay) return action();
      const limit = Date.now() + 1200;
      const commit = () => {
        if (protectUntil && Date.now() < Math.min(limit, protectUntil.current)) {
          hoverTimerRef.current = window.setTimeout(commit, 80);
        } else {
          action();
        }
      };
      hoverTimerRef.current = window.setTimeout(commit, delay);
    },
    [clearHoverTimer, protectUntil],
  );

  const hoverSub = React.useCallback(
    () => scheduleHover(openSub, open ? 0 : hoverDelay),
    [hoverDelay, open, openSub, scheduleHover],
  );

  const scheduleClose = React.useCallback(() => {
    if (shouldOpenOnClick) return;
    if (!open) {
      clearHoverTimer();
      return;
    }
    scheduleHover(closeSub, hoverDelay ? 360 : 120);
  }, [clearHoverTimer, closeSub, hoverDelay, open, scheduleHover, shouldOpenOnClick]);

  // The parent's exit transition retains this React subtree. Its portal must
  // stop accepting input immediately and stay collapsed on a quick reopen.
  const parentSub = React.useContext(AppMenuSubContext);
  const parentOpen = (root?.open ?? true) && (parentSub?.open ?? true);
  React.useLayoutEffect(() => {
    if (!parentOpen) closeSub();
    if (!open) {
      setFocusRequest(null);
      // The owner may be disabled, scrolled away, or replaced by a sibling.
      if (parentOpen && contentRef.current?.contains(document.activeElement)) {
        triggerRef.current?.closest<HTMLElement>('[role="menu"]')?.focus({ preventScroll: true });
      }
    }
  }, [closeSub, open, parentOpen]);

  // 同级互斥：另一个同级子菜单成为激活项时，本子菜单立即收合
  const levelActiveSubId = levelCtx?.activeSubId;
  React.useEffect(() => {
    if (!levelCtx) return;
    if (open && levelActiveSubId !== subId) {
      clearHoverTimer();
      setOpen(false);
    }
  }, [clearHoverTimer, levelActiveSubId, levelCtx, open, subId]);

  React.useEffect(() => {
    return () => {
      clearHoverTimer();
    };
  }, [clearHoverTimer]);

  const effectiveOpen = open && parentOpen;
  const contextValue = React.useMemo<AppMenuSubContextValue>(
    () => ({
      open: effectiveOpen,
      setOpen,
      triggerRef,
      contentRef,
      openOnClick: shouldOpenOnClick,
      focusRequest,
      openSub,
      hoverSub,
      openWithFocus,
      closeSub,
      scheduleClose,
    }),
    [
      closeSub,
      effectiveOpen,
      focusRequest,
      hoverSub,
      openSub,
      openWithFocus,
      scheduleClose,
      shouldOpenOnClick,
    ],
  );

  return {
    contextValue,
    shouldOpenOnClick,
    triggerRef,
    contentRef,
    scheduleClose,
  };
}

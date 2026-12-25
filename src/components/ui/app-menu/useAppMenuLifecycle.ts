import * as React from 'react';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { isBackTargetActive, isMouseBack } from '@/platform/navigation/backTarget';
import { registerOverlayDismiss } from '../overlayDismiss';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { restoreMenuFocus } from './appMenuFocus';

export interface UseAppMenuRootLifecycleOptions {
  actualOpen: boolean;
  mode: 'dropdown' | 'context';
  menuId: string;
  setOpen: (open: boolean) => void;
  containerRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  openerRef: React.MutableRefObject<HTMLElement | null>;
}

/**
 * Root menu interaction lifecycle:
 * - Captures opener focus on open and reclaims focus on exit if still within this menu.
 * - Registers interactive overlay presence with OverlayCoordinator.
 * - Dismisses on outside pointer press, Escape, or ancestor list scroll in context mode.
 */
export function useAppMenuRootLifecycle({
  actualOpen,
  mode,
  menuId,
  setOpen,
  containerRef,
  contentRef,
  openerRef,
}: UseAppMenuRootLifecycleOptions): void {
  const { registerInteractiveOverlay } = useOverlayCoordinator();

  const handleKeyDown = React.useCallback(
    (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isComposingKeyEvent(event)) {
        if (!isBackTargetActive(containerRef.current)) return;
        event.preventDefault();
        setOpen(false);
      }
    },
    [containerRef, setOpen],
  );

  React.useLayoutEffect(() => {
    const active = document.activeElement;
    if (actualOpen) {
      openerRef.current =
        active instanceof HTMLElement && containerRef.current?.contains(active) ? active : null;
      return;
    }
    // A selection may hand focus to a dialog or editor. Only reclaim focus
    // still inside this menu (including a portal submenu) during its exit.
    if (
      contentRef.current &&
      active?.closest(`[data-app-menu-id="${menuId}"]`) &&
      isBackTargetActive(containerRef.current)
    ) {
      restoreMenuFocus(containerRef.current, openerRef.current);
    }
    openerRef.current = null;
  }, [actualOpen, containerRef, contentRef, menuId, openerRef]);

  React.useEffect(() => {
    if (!actualOpen) return;
    return registerInteractiveOverlay();
  }, [actualOpen, registerInteractiveOverlay]);

  React.useEffect(() => {
    if (!actualOpen) return;
    const handlePress = (event: Event) => {
      if (isMouseBack(event)) return;
      const target = event.target as Node;
      const targetElement = target instanceof Element ? target : null;
      if (targetElement?.closest(`[data-app-menu-id="${menuId}"]`)) return;
      if (containerRef.current?.contains(target) || contentRef.current?.contains(target)) return;
      setOpen(false);
    };
    return registerOverlayDismiss(handlePress, handleKeyDown);
  }, [actualOpen, containerRef, contentRef, handleKeyDown, menuId, setOpen]);

  React.useEffect(() => {
    if (!actualOpen || mode !== 'context') return;
    // Coordinates belong to the pressed row. When its list moves they can
    // point at a different row. Menu and submenu scrollers are not ancestors.
    return registerEventEntries([
      {
        target: 'window',
        type: 'scroll',
        options: { capture: true, passive: true },
        listener: ({ target }) => {
          const row = containerRef.current;
          if (row && target instanceof Node && target.contains(row)) setOpen(false);
        },
      },
    ]);
  }, [actualOpen, containerRef, mode, setOpen]);
}

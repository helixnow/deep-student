import * as React from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CaretRight } from '@phosphor-icons/react';
import { cn } from '../../../lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isBackTargetActive } from '@/platform/navigation/backTarget';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { fitMenuWidth, menuPortal } from './menuPlacement';
import {
  AppMenuContext,
  AppMenuSubContext,
  AppMenuSubLevelContext,
  AppMenuSubLevelProvider,
} from './appMenuContext';
import {
  focusMenuOnOpen,
  isEditableTarget,
  navigateMenu,
  useMenuFocusRecovery,
  useRevealOnResize,
} from './appMenuFocus';
import { useSubMenuPositioning } from './useAppMenuPositioning';
import { useAppMenuSubmenuState } from './useAppMenuSubmenu';

export interface AppMenuSubProps {
  children: React.ReactNode;
  openOnClick?: boolean;
}

export function AppMenuSub({ children, openOnClick = false }: AppMenuSubProps) {
  const { contextValue, shouldOpenOnClick, triggerRef, contentRef, scheduleClose } =
    useAppMenuSubmenuState(openOnClick);

  return (
    <AppMenuSubContext.Provider value={contextValue}>
      <div
        className="app-menu-sub"
        onMouseLeave={shouldOpenOnClick ? undefined : scheduleClose}
        onBlur={(event) => {
          if (event.defaultPrevented) return;
          const next = event.relatedTarget;
          if (
            next instanceof Node &&
            (contentRef.current?.contains(next) || triggerRef.current?.contains(next))
          ) {
            return;
          }
          scheduleClose();
        }}
      >
        {children}
      </div>
    </AppMenuSubContext.Provider>
  );
}

export interface AppMenuSubTriggerProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  disabled?: boolean;
}

export function AppMenuSubTrigger({
  icon,
  children,
  disabled,
  className,
  onClick,
  onKeyDown,
  onMouseEnter,
  onMouseMove,
  onMouseLeave,
  ...rest
}: AppMenuSubTriggerProps) {
  const subCtx = React.useContext(AppMenuSubContext);
  const openingPoint = React.useContext(AppMenuSubLevelContext)?.openingPoint;
  const waitingForMove = React.useRef(false);
  // Ignore layout-induced entry only until the pointer actually leaves its opening point.
  const stillAtOpen = (event: React.MouseEvent) => {
    const point = openingPoint?.current;
    if (!openingPoint || !point) return false;
    if (event.clientX === point.x && event.clientY === point.y) return true;
    openingPoint.current = undefined;
    return false;
  };
  const triggerId = React.useId();
  const closeSub = subCtx?.closeSub;
  React.useLayoutEffect(() => {
    // Cancel pending hover as well as any already open choices.
    if (disabled) closeSub?.();
  }, [closeSub, disabled]);

  return (
    <div
      ref={subCtx?.triggerRef}
      id={triggerId}
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={subCtx?.open}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-sub-trigger',
        disabled && 'app-menu-item-disabled',
        className,
      )}
      onMouseEnter={(event) => {
        waitingForMove.current = false;
        onMouseEnter?.(event);
        if (event.defaultPrevented || disabled || subCtx?.openOnClick) return;
        waitingForMove.current = stillAtOpen(event);
        if (!waitingForMove.current) subCtx?.hoverSub();
      }}
      onMouseMove={openingPoint ? (event) => {
        onMouseMove?.(event);
        if (!waitingForMove.current || event.defaultPrevented || stillAtOpen(event)) return;
        waitingForMove.current = false;
        if (!disabled && !subCtx?.openOnClick) subCtx?.hoverSub();
      } : onMouseMove}
      onMouseLeave={openingPoint ? (event) => {
        if (waitingForMove.current) stillAtOpen(event);
        waitingForMove.current = false;
        onMouseLeave?.(event);
      } : onMouseLeave}
      onClick={(event) => {
        if (disabled) return;
        onClick?.(event);
        if (event.defaultPrevented || !subCtx) return;
        if (subCtx.openOnClick && subCtx.open) subCtx.closeSub();
        else subCtx.openWithFocus('pointer');
      }}
      onKeyDown={(event) => {
        if (disabled || isComposingKeyEvent(event)) return;
        onKeyDown?.(event);
        if (event.defaultPrevented || !subCtx) return;
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight') {
          event.preventDefault();
          event.stopPropagation();
          subCtx.openWithFocus('keyboard');
        }
        if (subCtx.open && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
          event.preventDefault();
          event.stopPropagation();
          subCtx.closeSub();
          subCtx.triggerRef.current?.focus({ preventScroll: true });
        }
      }}
      {...rest}
    >
      {icon && <span className="app-menu-item-icon">{icon}</span>}
      <span className="app-menu-item-content">{children}</span>
      <CaretRight className="app-menu-sub-arrow" aria-hidden />
    </div>
  );
}

export interface AppMenuSubContentProps extends React.HTMLAttributes<HTMLDivElement> {
  /** On narrow screens an overlapping submenu needs an explicit route back. */
  backLabel?: string;
}

export interface AppMenuSubContentBaseProps extends AppMenuSubContentProps {
  renderBackItem: (
    label: string,
    onBack: (event: React.MouseEvent<HTMLButtonElement>) => void,
  ) => React.ReactNode;
}

export function AppMenuSubContentBase({
  className,
  style,
  backLabel,
  renderBackItem,
  children,
  onKeyDown,
  onFocusCapture,
  onBlur,
  ...rest
}: AppMenuSubContentBaseProps) {
  const subCtx = React.useContext(AppMenuSubContext);
  const rootMenuCtx = React.useContext(AppMenuContext);
  const rootTrigger = rootMenuCtx?.triggerRef;
  const { t } = useTranslation('common');
  const subOpen = !!subCtx?.open;
  const subFocusRequest = subCtx?.focusRequest ?? null;
  const subContentRef = subCtx?.contentRef;
  const presence = useMotionPresence(subOpen, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'animation',
  });

  const position = useSubMenuPositioning({
    open: subOpen,
    mounted: presence.mounted,
    triggerRef: subCtx?.triggerRef,
    contentRef: subContentRef,
    onDismiss: subCtx?.closeSub,
  });

  useRevealOnResize(subContentRef, position);
  useMenuFocusRecovery(subContentRef, subOpen && presence.mounted);

  React.useEffect(() => {
    if (!subOpen || !presence.mounted || !subFocusRequest) return undefined;
    const timer = window.setTimeout(() => {
      if (!subOpen || (rootTrigger && !isBackTargetActive(rootTrigger.current))) return;
      const menu = subContentRef?.current ?? null;
      if (!menu || (subFocusRequest.intent === 'pointer' && menu.contains(document.activeElement))) {
        return;
      }
      focusMenuOnOpen(menu, subFocusRequest.intent, { excludeFallbackClass: 'app-menu-sub-back' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [presence.mounted, rootTrigger, subContentRef, subFocusRequest, subOpen]);

  if (!subCtx || !presence.mounted) return null;

  const handleSubContentKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (
      isEditableTarget(event.target) &&
      (isComposingKeyEvent(event) ||
        event.key.startsWith('Arrow') ||
        event.key === 'Home' ||
        event.key === 'End')
    ) {
      event.stopPropagation();
      return;
    }
    switch (event.key) {
      case 'ArrowLeft':
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        subCtx.closeSub();
        subCtx.triggerRef.current?.focus({ preventScroll: true });
        break;
      default:
        navigateMenu(event);
    }
  };

  const handleBackClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    subCtx.closeSub();
    subCtx.triggerRef.current?.focus({ preventScroll: true });
  };

  return createPortal(
    <div
      ref={subCtx.contentRef}
      role="menu"
      aria-labelledby={rest['aria-label'] ? undefined : subCtx.triggerRef.current?.id}
      tabIndex={-1}
      data-app-menu-id={rootMenuCtx?.menuId}
      data-app-menu-sub-content=""
      className={cn('app-menu-sub-content', className)}
      data-state={presence.exiting || !subCtx.open ? 'closed' : 'open'}
      aria-hidden={presence.exiting || !subCtx.open ? true : undefined}
      onMouseEnter={subCtx.openOnClick ? undefined : subCtx.openSub}
      onMouseLeave={subCtx.openOnClick ? undefined : subCtx.scheduleClose}
      onFocusCapture={(event) => {
        onFocusCapture?.(event);
        if (!event.defaultPrevented) subCtx.openSub();
      }}
      onBlur={onBlur}
      onKeyDown={handleSubContentKeyDown}
      style={
        {
          position: 'fixed',
          left: position?.left ?? 8,
          top: position?.top ?? 8,
          visibility: position ? 'visible' : 'hidden',
          zIndex: position?.ownerZ,
          ...style,
          ...fitMenuWidth(style, position?.inlineLimit),
          pointerEvents: presence.exiting || !subCtx.open ? 'none' : 'auto',
          '--app-menu-available-width': position?.availableWidth
            ? `${position.availableWidth}px`
            : undefined,
          '--app-menu-available-height': position?.availableHeight
            ? `${position.availableHeight}px`
            : undefined,
        } as React.CSSProperties
      }
      {...rest}
    >
      <AppMenuSubLevelProvider hoverDelay={220}>
        {position?.overlapsTrigger && renderBackItem(backLabel ?? t('back'), handleBackClick)}
        {children}
      </AppMenuSubLevelProvider>
    </div>,
    subCtx.triggerRef.current?.closest('.app-menu-content, .app-menu-sub-content')?.parentElement ??
      menuPortal(subCtx.triggerRef.current) ??
      document.body,
  );
}

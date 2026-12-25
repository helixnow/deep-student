/**
 * AppMenu - 现代化下拉菜单/右键菜单通用组件
 *
 * 特性：
 * - 柔和的深色/浅色主题适配
 * - 更大的圆角和内边距，视觉更精致
 * - 支持图标 + 文本 + 快捷键布局
 * - 分组标题、分隔线、底部元信息
 * - 搜索框、开关控件等高级元素
 * - 子菜单支持
 * - DropdownMenu 和 ContextMenu 两种模式
 */

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { Check as PhosphorCheck, CaretRight } from '@phosphor-icons/react';
import { CustomScrollArea } from '../../custom-scroll-area';
import { useOverlayCoordinator } from '../../shared/OverlayCoordinator';
import { useNestedOverlayZ } from '../../shared/OverlayLayer';
import { registerBackHandler, BACK_PRIORITY } from '@/platform/navigation/backHandlers';
import { isBackTargetActive } from '@/platform/navigation/backTarget';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { isMenuControl } from '@/hooks/mobile/useLongPressMenu';
import { useAppMenuRootLifecycle } from './useAppMenuLifecycle';
import {
  AppMenuContext,
  AppMenuOverlayOwnerContext,
  AppMenuSubLevelProvider,
} from './appMenuContext';
import {
  containsButtonLikeElement,
  restoreMenuFocus,
  useMenuFocusRecovery,
  useRevealOnResize,
} from './appMenuFocus';
import { useRootMenuPositioning } from './useAppMenuPositioning';
import {
  AppMenuSearchBar,
  buildRootMenuContentStyle,
  handleRootMenuKeyDown,
  useOwnedMenuOverlay,
  useRootMenuOpenFocus,
} from './AppMenuContentParts';
import { AppMenuSubContentBase, type AppMenuSubContentProps } from './AppMenuSub';
import './AppMenu.css';

// ============ Root Component ============

export interface AppMenuProps {
  /** 受控模式的开关状态 */
  open?: boolean;
  /** 开关状态变化回调 */
  onOpenChange?: (open: boolean) => void;
  /** 菜单模式：dropdown (下拉) 或 context (右键) */
  mode?: 'dropdown' | 'context';
  /**
   * 浮层归属 ownerId（可选）。提供后（或由 AppMenuOverlayOwnerProvider 供给），
   * 菜单打开时会 registerOwnedOverlay({ ownerId, element: contentRef })，让 owner
   * 面板的外点关闭 / back 处理把"点在菜单里"识别为面板内。默认不登记。
   */
  overlayOwnerId?: string;
  /** 根容器类名 */
  className?: string;
  children: React.ReactNode;
}

export function AppMenu({ open, onOpenChange, mode = 'dropdown', overlayOwnerId, className, children }: AppMenuProps) {
  const isControlled = open !== undefined;
  const [internalOpen, setInternalOpen] = React.useState(false);
  const [position, setPosition] = React.useState({ x: 0, y: 0 });
  const actualOpen = isControlled ? !!open : internalOpen;
  const menuId = React.useId();
  const { dismissTooltips } = useOverlayCoordinator();
  const contextOverlayOwnerId = React.useContext(AppMenuOverlayOwnerContext);
  const resolvedOverlayOwnerId = overlayOwnerId ?? contextOverlayOwnerId;

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (next) dismissTooltips();
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [dismissTooltips, isControlled, onOpenChange],
  );

  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const openIntentRef = React.useRef<'keyboard' | 'last' | 'pointer'>('pointer');
  const openerRef = React.useRef<HTMLElement | null>(null);

  useAppMenuRootLifecycle({
    actualOpen,
    mode,
    menuId,
    setOpen,
    containerRef,
    contentRef,
    openerRef,
  });

  // Android 返回键：AppMenu 是自绘浮层（非 Radix），在根组件统一注册 overlay 级 handler。
  const setOpenRef = React.useRef(setOpen);
  React.useLayoutEffect(() => {
    setOpenRef.current = setOpen;
  }, [setOpen]);
  React.useEffect(() => {
    if (!actualOpen) return;
    return registerBackHandler(() => {
      const el = containerRef.current;
      if (!el || el.closest('[inert]') || el.offsetParent === null) return false;
      if (!isBackTargetActive(el)) return false;
      setOpenRef.current(false);
      restoreMenuFocus(el, openerRef.current);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [actualOpen]);

  const contextValue = React.useMemo(
    () => ({
      open: actualOpen,
      setOpen,
      triggerRef: containerRef,
      contentRef,
      menuId,
      mode,
      position,
      setPosition,
      openIntentRef,
      openerRef,
      overlayOwnerId: resolvedOverlayOwnerId,
    }),
    [actualOpen, menuId, mode, position, resolvedOverlayOwnerId, setOpen],
  );

  return (
    <AppMenuContext.Provider value={contextValue}>
      <div ref={containerRef} className={cn('app-menu-root relative inline-flex', className)}>
        {children}
      </div>
    </AppMenuContext.Provider>
  );
}

// ============ Content ============

export interface AppMenuContentProps extends React.HTMLAttributes<HTMLDivElement> {
  align?: 'start' | 'center' | 'end';
  /** 视口边缘避让内边距（默认 8px） */
  collisionPadding?: number;
  /** 菜单宽度 */
  width?: number | string;
  /** 菜单最大高度（超出后滚动） */
  maxHeight?: number | string;
  /** 是否显示搜索框 */
  showSearch?: boolean;
  /** 搜索框占位符 */
  searchPlaceholder?: string;
  /** 搜索值 */
  searchValue?: string;
  /** 搜索值变化回调 */
  onSearchChange?: (value: string) => void;
}

export function AppMenuContent({
  className,
  align = 'start',
  collisionPadding = 8,
  width,
  maxHeight,
  showSearch,
  searchPlaceholder,
  searchValue,
  onSearchChange,
  children,
  style,
  onKeyDown,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...rest
}: AppMenuContentProps) {
  const ctx = React.useContext(AppMenuContext);
  const { t } = useTranslation('app_menu');
  const nestedZ = useNestedOverlayZ();
  const [internalSearchValue, setInternalSearchValue] = React.useState('');
  const menuViewport = React.useRef<HTMLDivElement>(null);
  const fallbackContentRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = ctx?.contentRef ?? fallbackContentRef;
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const isOpen = !!ctx?.open;
  const triggerRef = ctx?.triggerRef;
  const presence = useMotionPresence(isOpen, {
    exitMs: readCssDurationMs('--dropdown-close-dur', 150),
    enter: 'transition',
  });
  const shouldRender = presence.mounted;
  const isClosing = presence.exiting;

  const { position, portalTarget } = useRootMenuPositioning({
    isOpen,
    shouldRender,
    menuMode: ctx?.mode,
    align,
    collisionPadding,
    maxHeight,
    contextPositionX: ctx?.position.x ?? 0,
    contextPositionY: ctx?.position.y ?? 0,
    contentRef,
    triggerRef,
    menuViewportRef: menuViewport,
    onDismiss: () => ctx?.setOpen(false),
  });

  useRevealOnResize(contentRef, position);
  useMenuFocusRecovery(contentRef, isOpen && shouldRender);
  useOwnedMenuOverlay({
    shouldRender,
    overlayOwnerId: ctx?.overlayOwnerId ?? null,
    menuId: ctx?.menuId,
    contentRef,
    portalTarget,
  });
  useRootMenuOpenFocus({
    isOpen,
    shouldRender,
    shown: presence.shown,
    showSearch,
    menuId: ctx?.menuId,
    contentRef,
    triggerRef,
    searchInputRef,
    openIntentRef: ctx?.openIntentRef,
  });

  if (!ctx || !portalTarget) return null;
  const triggerId = triggerRef?.current?.querySelector('.app-menu-trigger')?.id;
  const zIndex = position.ownerZ ? Math.max(position.ownerZ, nestedZ ?? 0) : nestedZ;

  return createPortal(
    <div
      ref={contentRef}
      role="menu"
      data-app-menu-id={ctx.menuId}
      data-state={isClosing || !isOpen ? 'closed' : 'open'}
      tabIndex={-1}
      aria-hidden={isClosing || !isOpen ? true : undefined}
      aria-label={ariaLabel ?? (!ariaLabelledBy && ctx.mode === 'context' ? t('common:actions.actions') : undefined)}
      aria-labelledby={
        ariaLabelledBy ??
        (ariaLabel || ctx.mode !== 'dropdown' ? undefined : triggerId || `${ctx.menuId}-trigger`)
      }
      className={cn(
        'app-menu-content',
        !maxHeight &&
          'max-h-[min(var(--radix-dropdown-menu-content-available-height,80dvh),calc(100dvh-1.5rem))] overflow-y-auto overscroll-contain',
        position.origin === 'bottom' ? 'app-menu-origin-bottom' : 'app-menu-origin-top',
        position.constrained && 'app-menu-constrained',
        isOpen && presence.shown && 'app-menu-open',
        isClosing && 'app-menu-closing',
        className,
      )}
      style={buildRootMenuContentStyle({ position, width, maxHeight, zIndex, style })}
      onKeyDown={(event) =>
        handleRootMenuKeyDown({ event, ctx, searchInput: searchInputRef.current, onKeyDown })
      }
      {...rest}
    >
      {showSearch && (
        <AppMenuSearchBar
          inputRef={searchInputRef}
          placeholder={searchPlaceholder || t('app_menu.search.placeholder')}
          value={searchValue !== undefined ? searchValue : internalSearchValue}
          onChange={(value) => (onSearchChange ? onSearchChange(value) : setInternalSearchValue(value))}
        />
      )}
      <AppMenuSubLevelProvider hoverDelay={220}>
        {maxHeight ? (
          <CustomScrollArea
            viewportRef={menuViewport}
            viewportClassName="overscroll-contain"
            style={{ flex: 1, minHeight: 0 }}
          >
            {children}
          </CustomScrollArea>
        ) : (
          children
        )}
      </AppMenuSubLevelProvider>
    </div>,
    portalTarget,
  );
}

// ============ Item ============

export interface AppMenuItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 左侧图标 */
  icon?: React.ReactNode;
  /** 快捷键显示 */
  shortcut?: string;
  /** 是否危险操作（红色） */
  destructive?: boolean;
  /** 是否禁用 */
  disabled?: boolean;
  /** 是否选中状态 */
  checked?: boolean;
  /** 右侧额外内容 */
  suffix?: React.ReactNode;
}

export const AppMenuItem = React.forwardRef<HTMLButtonElement, AppMenuItemProps>(
  ({ className, icon, children, shortcut, destructive, disabled, checked, suffix, onClick, onKeyDown, onMouseEnter, type = 'button', tabIndex = -1, ...rest }, ref) => {
    const ctx = React.useContext(AppMenuContext);
    const hasNestedButton = containsButtonLikeElement(children) || containsButtonLikeElement(suffix);
    const itemClassName = cn(
      'app-menu-item',
      destructive && 'app-menu-item-destructive',
      disabled && 'app-menu-item-disabled',
      checked && 'app-menu-item-checked',
      className,
    );
    const handleMouseEnter = (event: React.MouseEvent<HTMLElement>) => {
      onMouseEnter?.(event as React.MouseEvent<HTMLButtonElement>);
      if (typeof children !== 'string' || rest.title) return;
      const label = event.currentTarget.querySelector<HTMLElement>(':scope > .app-menu-item-content');
      if (label) {
        label.title =
          label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight ? children : '';
      }
    };
    const inner = (
      <>
        {icon && <span className="app-menu-item-icon">{icon}</span>}
        <span className="app-menu-item-content">{children}</span>
        {checked !== undefined && (
          <span className="app-menu-item-check">
            {checked && (
              <Slot aria-hidden>
                <PhosphorCheck size={16} weight="bold" />
              </Slot>
            )}
          </span>
        )}
        {suffix && <span className="app-menu-item-suffix">{suffix}</span>}
        {shortcut && <span className="app-menu-item-shortcut">{shortcut}</span>}
      </>
    );

    if (hasNestedButton) {
      return (
        <div
          ref={ref as unknown as React.Ref<HTMLDivElement>}
          role="menuitem"
          aria-disabled={disabled || undefined}
          aria-current={checked && !rest.role ? true : undefined}
          tabIndex={tabIndex}
          className={itemClassName}
          onMouseEnter={handleMouseEnter}
          onClick={(event) => {
            if (disabled || isMenuControl(event)) return;
            onClick?.(event as unknown as React.MouseEvent<HTMLButtonElement>);
            if (event.defaultPrevented) return;
            ctx?.setOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || isComposingKeyEvent(event)) return;
            onKeyDown?.(event as unknown as React.KeyboardEvent<HTMLButtonElement>);
            if (event.defaultPrevented || disabled) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.currentTarget.click();
            }
          }}
          {...(rest as unknown as React.HTMLAttributes<HTMLDivElement>)}
        >
          {inner}
        </div>
      );
    }

    return (
      <button
        ref={ref}
        type={type}
        role="menuitem"
        disabled={disabled}
        aria-current={checked && !rest.role ? true : undefined}
        tabIndex={tabIndex}
        className={itemClassName}
        onMouseEnter={handleMouseEnter}
        onClick={(event) => {
          if (disabled) return;
          onClick?.(event);
          if (event.defaultPrevented) return;
          ctx?.setOpen(false);
        }}
        onKeyDown={onKeyDown}
        {...rest}
      >
        {inner}
      </button>
    );
  },
);
AppMenuItem.displayName = 'AppMenuItem';

// ============ SubContent (wires AppMenuItem for overlapping mobile back row) ============

export function AppMenuSubContent(props: AppMenuSubContentProps) {
  return (
    <AppMenuSubContentBase
      {...props}
      renderBackItem={(label, onBack) => (
        <AppMenuItem
          className="app-menu-sub-back"
          icon={<CaretRight className="rotate-180" aria-hidden />}
          onClick={onBack}
        >
          {label}
        </AppMenuItem>
      )}
    />
  );
}

// ============ Export All ============

export {
  AppMenu as Root,
  AppMenuContent as Content,
  AppMenuItem as Item,
  AppMenuSubContent as SubContent,
};

export {
  AppMenuOverlayOwnerProvider,
  AppMenuOverlayOwnerProvider as OverlayOwnerProvider,
  AppMenuSubLevelProvider,
  type AppMenuOverlayOwnerProviderProps,
} from './appMenuContext';

export { AppMenuTrigger, AppMenuTrigger as Trigger, type AppMenuTriggerProps } from './AppMenuTrigger';

export {
  AppMenuSub,
  AppMenuSub as Sub,
  AppMenuSubTrigger,
  AppMenuSubTrigger as SubTrigger,
  type AppMenuSubProps,
  type AppMenuSubTriggerProps,
  type AppMenuSubContentProps,
} from './AppMenuSub';

export {
  AppMenuGroup,
  AppMenuGroup as Group,
  AppMenuSeparator,
  AppMenuSeparator as Separator,
  AppMenuLabel,
  AppMenuLabel as Label,
  AppMenuFooter,
  AppMenuFooter as Footer,
  AppMenuSwitchItem,
  AppMenuSwitchItem as SwitchItem,
  AppMenuCheckboxItem,
  AppMenuOptionGroup,
  AppMenuOptionGroup as OptionGroup,
  AppMenuShortcut,
  AppMenuShortcut as Shortcut,
  type AppMenuGroupProps,
  type AppMenuSeparatorProps,
  type AppMenuLabelProps,
  type AppMenuFooterProps,
  type AppMenuSwitchItemProps,
  type AppMenuCheckboxItemProps,
  type AppMenuOptionItem,
  type AppMenuOptionGroupProps,
  type AppMenuShortcutProps,
} from './AppMenuItems';

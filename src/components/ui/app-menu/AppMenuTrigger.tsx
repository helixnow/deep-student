import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cn } from '../../../lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isMenuControl, useLongPressMenu } from '@/hooks/mobile/useLongPressMenu';
import { AppMenuContext } from './appMenuContext';
import { containsButtonLikeElement, isButtonLikeElement } from './appMenuFocus';

export interface AppMenuTriggerProps extends React.HTMLAttributes<HTMLElement> {
  asChild?: boolean;
  /** Treat a touch hold on this item as a context click. */
  longPress?: boolean;
  children: React.ReactNode;
}

export const AppMenuTrigger = React.forwardRef<HTMLElement, AppMenuTriggerProps>(
  ({ asChild, longPress, children, className, onClick, onContextMenu, onKeyDown, ...rest }, ref) => {
    const ctx = React.useContext(AppMenuContext);
    const touchMenu = longPress && ctx?.mode === 'context';
    const press = useLongPressMenu(undefined, !touchMenu);
    if (!ctx) return <>{children}</>;

    // 防止双 <button> 嵌套：
    // 1. 显式 asChild 或单子元素本身就是按钮（<button>/<DsButton>）时，通过 Slot 合并到子元素；
    // 2. 非 asChild 且内部包含按钮（或 context 模式容器）时，退化为非 button 容器元素，避免 <button> 包裹 <button>/<div>。
    const childCount = React.Children.count(children);
    const singleValidChild = childCount === 1 && React.isValidElement(children) ? children : null;
    const autoSlot = !asChild && singleValidChild !== null && isButtonLikeElement(singleValidChild);
    const useSlot = Boolean(asChild) || autoSlot;
    const hasNestedButton = !useSlot && containsButtonLikeElement(children);
    const useNonButtonWrapper = !useSlot && (hasNestedButton || ctx.mode === 'context');
    const Comp = (
      useSlot ? Slot : useNonButtonWrapper ? (ctx.mode === 'context' ? 'div' : 'span') : 'button'
    ) as React.ElementType;

    const handleClick = (e: React.MouseEvent) => {
      onClick?.(e as React.MouseEvent<HTMLElement>);
      if (e.defaultPrevented) return;

      if (ctx.mode === 'dropdown') {
        // Keyboard activation synthesizes click with detail=0; keep the keydown intent.
        if (e.detail !== 0) {
          ctx.openIntentRef.current = 'pointer';
        }
        ctx.setOpen(!ctx.open);
        return;
      }

      // Context menus should only open from the native context-menu gesture.
      // A regular left click can still bubble to the child trigger for selection,
      // but it should never leave the menu open or reopen it.
      ctx.setOpen(false);
    };

    const handleContextMenu = (e: React.MouseEvent) => {
      if (touchMenu) {
        if (isMenuControl(e)) return;
        press.onContextMenu(e);
        if (e.isPropagationStopped()) return;
        e.stopPropagation();
      }
      onContextMenu?.(e as React.MouseEvent<HTMLElement>);
      if (e.defaultPrevented && ctx.mode !== 'context') return;

      if (ctx.mode === 'context') {
        e.preventDefault();
        ctx.setPosition({ x: e.clientX, y: e.clientY });
        ctx.openIntentRef.current = 'pointer';
        ctx.setOpen(true);
      }
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent) => {
      onKeyDown?.(e as React.KeyboardEvent<HTMLElement>);
      if (e.defaultPrevented || isComposingKeyEvent(e)) return;
      // 进场两帧内焦点仍在入口，不能让外层 Popover 先收到这次 Escape。
      if (ctx.open && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        ctx.setOpen(false);
        return;
      }
      const keyboardContext = e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10');
      if (ctx.mode === 'context' && keyboardContext) {
        if (touchMenu && isMenuControl(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = e.currentTarget.getBoundingClientRect();
        ctx.setPosition({
          x: rect.left + Math.min(16, rect.width / 2),
          y: rect.top + Math.min(16, rect.height / 2),
        });
        ctx.openIntentRef.current = 'keyboard';
        ctx.setOpen(true);
        return;
      }
      if (
        ctx.mode === 'dropdown' &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ')
      ) {
        e.preventDefault();
        ctx.openIntentRef.current = e.key === 'ArrowUp' ? 'last' : 'keyboard';
        ctx.setOpen(true);
      }
    };

    return (
      <Comp
        ref={ref}
        id={ctx.menuId + '-trigger'}
        type={useSlot || useNonButtonWrapper ? undefined : 'button'}
        aria-haspopup="menu"
        aria-expanded={ctx.open}
        {...(touchMenu ? press : undefined)}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onKeyDown={handleTriggerKeyDown}
        className={cn(
          'app-menu-trigger',
          useNonButtonWrapper && ctx.mode !== 'context' && 'inline-flex',
          className,
        )}
        {...rest}
      >
        {children}
      </Comp>
    );
  },
);
AppMenuTrigger.displayName = 'AppMenuTrigger';

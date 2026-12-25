import * as React from 'react';
import { cn } from '../../../lib/utils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

// ============ Shared Toggle Handler ============

interface ToggleMenuItemHandlerOptions {
  checked: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onClick?: React.MouseEventHandler<HTMLDivElement>;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
}

function createToggleMenuItemHandlers({
  checked,
  disabled,
  onCheckedChange,
  onClick,
  onKeyDown,
}: ToggleMenuItemHandlerOptions) {
  return {
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (disabled) return;
      onClick?.(event);
      if (!event.defaultPrevented) onCheckedChange?.(!checked);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled || isComposingKeyEvent(event)) return;
      onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onCheckedChange?.(!checked);
      }
    },
  };
}

// ============ Group ============

export interface AppMenuGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 分组标题 */
  label?: string;
}

export function AppMenuGroup({ label, className, children, ...rest }: AppMenuGroupProps) {
  return (
    <div className={cn('app-menu-group', className)} role="group" aria-label={label} {...rest}>
      {label && <div className="app-menu-group-label">{label}</div>}
      {children}
    </div>
  );
}

// ============ Separator ============

export type AppMenuSeparatorProps = React.HTMLAttributes<HTMLDivElement>;

export function AppMenuSeparator({ className, ...rest }: AppMenuSeparatorProps) {
  return <div className={cn('app-menu-separator', className)} role="separator" {...rest} />;
}

// ============ Label ============

export type AppMenuLabelProps = React.HTMLAttributes<HTMLDivElement>;

export const AppMenuLabel = React.forwardRef<HTMLDivElement, AppMenuLabelProps>(
  ({ className, ...rest }, ref) => (
    <div ref={ref} className={cn('app-menu-label', className)} {...rest} />
  ),
);
AppMenuLabel.displayName = 'AppMenuLabel';

// ============ Footer ============

export type AppMenuFooterProps = React.HTMLAttributes<HTMLDivElement>;

export function AppMenuFooter({ className, children, ...rest }: AppMenuFooterProps) {
  return (
    <div className={cn('app-menu-footer', className)} {...rest}>
      {children}
    </div>
  );
}

// ============ Switch Item ============

export interface AppMenuSwitchItemProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ReactNode;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
}

export function AppMenuSwitchItem({
  icon,
  children,
  checked = false,
  onCheckedChange,
  disabled,
  className,
  onClick,
  onKeyDown,
  ...rest
}: AppMenuSwitchItemProps) {
  const handlers = createToggleMenuItemHandlers({
    checked,
    disabled,
    onCheckedChange,
    onClick,
    onKeyDown,
  });

  return (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-switch-item',
        disabled && 'app-menu-item-disabled',
        className,
      )}
      {...handlers}
      {...rest}
    >
      {icon && <span className="app-menu-item-icon">{icon}</span>}
      <span className="app-menu-item-content">{children}</span>
      <span
        aria-hidden="true"
        className={cn('app-menu-switch', checked && 'app-menu-switch-checked')}
      >
        <span className="app-menu-switch-thumb" />
      </span>
    </div>
  );
}

// ============ Checkbox Item (复选框菜单项) ============

export interface AppMenuCheckboxItemProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 是否选中 */
  checked?: boolean;
  /** 选中状态变更回调 */
  onCheckedChange?: (checked: boolean) => void;
  /** 是否禁用 */
  disabled?: boolean;
}

export function AppMenuCheckboxItem({
  children,
  checked = false,
  onCheckedChange,
  disabled,
  className,
  onClick,
  onKeyDown,
  ...rest
}: AppMenuCheckboxItemProps) {
  const handlers = createToggleMenuItemHandlers({
    checked,
    disabled,
    onCheckedChange,
    onClick,
    onKeyDown,
  });

  return (
    <div
      role="menuitemcheckbox"
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      className={cn(
        'app-menu-item app-menu-checkbox-item',
        checked && 'app-menu-checkbox-item-checked',
        disabled && 'app-menu-item-disabled',
        className,
      )}
      {...handlers}
      {...rest}
    >
      <span
        aria-hidden="true"
        className={cn(
          'w-4 h-4 mr-2 flex items-center justify-center rounded',
          'border border-muted-foreground/40 transition-colors',
          checked && 'bg-primary border-primary',
          disabled && 'opacity-50',
        )}
      >
        {checked && (
          <svg
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            className="text-primary-foreground"
          >
            <path
              d="M10 3L4.5 8.5L2 6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </span>
      <span className="app-menu-item-content flex-1">{children}</span>
    </div>
  );
}

// ============ Option Group (类似字体选择器) ============

export interface AppMenuOptionItem {
  value: string;
  label: React.ReactNode;
  description?: string;
}

export interface AppMenuOptionGroupProps extends React.HTMLAttributes<HTMLDivElement> {
  options: AppMenuOptionItem[];
  value?: string;
  onValueChange?: (value: string) => void;
}

export function AppMenuOptionGroup({
  options,
  value,
  onValueChange,
  className,
  ...rest
}: AppMenuOptionGroupProps) {
  return (
    <div className={cn('app-menu-option-group', className)} role="group" {...rest}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="menuitemradio"
          tabIndex={-1}
          aria-checked={value === option.value}
          className={cn(
            'app-menu-option-item',
            value === option.value && 'app-menu-option-item-selected',
          )}
          onClick={() => onValueChange?.(option.value)}
        >
          <span className="app-menu-option-label">{option.label}</span>
          {option.description && (
            <span className="app-menu-option-description">{option.description}</span>
          )}
        </button>
      ))}
    </div>
  );
}

// ============ Keyboard Shortcut Display ============

export type AppMenuShortcutProps = React.HTMLAttributes<HTMLSpanElement>;

export function AppMenuShortcut({ className, ...rest }: AppMenuShortcutProps) {
  return <span className={cn('app-menu-shortcut', className)} {...rest} />;
}

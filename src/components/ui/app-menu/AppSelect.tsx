/**
 * AppSelect - 基于 AppMenu 样式的下拉选择框组件
 * 提供 Select 语义，同时保持与 AppMenu 一致的视觉风格
 */

import React, { useMemo, useCallback } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { useTranslation } from 'react-i18next';
import { Check, CaretDown } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuGroup,
  AppMenuSeparator,
} from './AppMenu';

export interface AppSelectOption {
  value: string;
  label: string;
  icon?: React.ReactNode;
  description?: string;
  disabled?: boolean;
}

export interface AppSelectGroup {
  label?: string;
  options: AppSelectOption[];
}

export interface AppSelectProps {
  id?: string;
  'data-testid'?: string;
  'data-active'?: 'true' | 'false';
  ariaLabel?: string;
  /** 当前选中值 */
  value?: string;
  /** 值变化回调 */
  onValueChange?: (value: string) => void;
  /** 选项列表（简单模式） */
  options?: AppSelectOption[];
  /** 分组选项（分组模式） */
  groups?: AppSelectGroup[];
  /** 占位文本 */
  placeholder?: string;
  /** 是否禁用 */
  disabled?: boolean;
  /** 根容器类名 */
  rootClassName?: string;
  /** 触发器类名 */
  className?: string;
  /** 触发器样式变体 */
  variant?: 'default' | 'outline' | 'ghost';
  /** 内容宽度 */
  width?: number;
  /** 对齐方式 */
  align?: 'start' | 'center' | 'end';
  /** 触发器尺寸 */
  size?: 'sm' | 'default' | 'lg';
  /** 触发器前置图标（固定显示，不随选项变化） */
  triggerIcon?: React.ReactNode;
  /** 下拉菜单展开/收起回调 */
  onOpenChange?: (open: boolean) => void;
  /** 下拉面板的额外内联样式（如在高 z-index popover 中需要覆盖 z-index） */
  popoverStyle?: React.CSSProperties;
  /** 下拉面板的额外类名 */
  popoverClassName?: string;
}

/**
 * AppSelect 组件
 * 
 * @example
 * // 简单用法
 * <AppSelect
 *   value={mode}
 *   onValueChange={setMode}
 *   placeholder="选择模式"
 *   options={[
 *     { value: 'basic', label: '基础筛选' },
 *     { value: 'advanced', label: '高级筛选' },
 *   ]}
 * />
 * 
 * @example
 * // 带图标和描述
 * <AppSelect
 *   value={theme}
 *   onValueChange={setTheme}
 *   options={[
 *     { value: 'light', label: '浅色', icon: <Sun /> },
 *     { value: 'dark', label: '深色', icon: <Moon /> },
 *   ]}
 * />
 * 
 * @example
 * // 分组模式
 * <AppSelect
 *   value={font}
 *   onValueChange={setFont}
 *   groups={[
 *     { label: '系统字体', options: [{ value: 'system', label: '系统默认' }] },
 *     { label: '自定义字体', options: [{ value: 'mono', label: '等宽' }] },
 *   ]}
 * />
 */
export function AppSelect({
  id,
  'data-testid': dataTestId,
  'data-active': dataActive,
  ariaLabel,
  value,
  onValueChange,
  options = [],
  groups,
  placeholder,
  disabled = false,
  rootClassName,
  className,
  variant = 'outline',
  width = 200,
  align = 'start',
  size = 'default',
  triggerIcon,
  onOpenChange,
  popoverStyle,
  popoverClassName,
}: AppSelectProps) {
  const { t } = useTranslation('app_menu');

  const resolvedPlaceholder = placeholder || t('app_menu.select_app');

  // 获取当前选中项的标签
  const selectedLabel = useMemo(() => {
    // 从 options 中查找
    const fromOptions = options.find((opt) => opt.value === value);
    if (fromOptions) return fromOptions.label;

    // 从 groups 中查找
    if (groups) {
      for (const group of groups) {
        const found = group.options.find((opt) => opt.value === value);
        if (found) return found.label;
      }
    }

    return null;
  }, [value, options, groups]);

  // 获取当前选中项的图标
  const selectedIcon = useMemo(() => {
    const fromOptions = options.find((opt) => opt.value === value);
    if (fromOptions?.icon) return fromOptions.icon;

    if (groups) {
      for (const group of groups) {
        const found = group.options.find((opt) => opt.value === value);
        if (found?.icon) return found.icon;
      }
    }

    return null;
  }, [value, options, groups]);

  const handleSelect = useCallback(
    (optionValue: string) => {
      onValueChange?.(optionValue);
    },
    [onValueChange]
  );

  // 尺寸样式（coarse 指针下回归 44px 触控基线，桌面视觉不变）
  const sizeClasses = {
    sm: 'h-7 px-2 text-xs [@media(pointer:coarse)]:!h-11',
    default: 'h-9 px-3 text-sm [@media(pointer:coarse)]:!h-11',
    lg: 'h-11 px-4 text-base',
  };

  // 变体样式
  const variantClasses = {
    default: 'bg-primary text-primary-foreground hover:bg-primary/90',
    outline: 'border border-input bg-background hover:bg-[var(--interactive-hover)] hover:text-accent-foreground',
    ghost: 'hover:bg-[var(--interactive-hover)] hover:text-accent-foreground',
  };

  // 渲染选项
  const renderOption = (option: AppSelectOption) => (
    <AppMenuItem
      key={option.value}
      icon={option.icon}
      disabled={option.disabled}
      checked={value === option.value}
      onClick={() => handleSelect(option.value)}
    >
      {/* .app-menu-item-content 是行内容器：包一层 flex 才能让描述不参与截断 */}
      <span className="flex min-w-0 items-center">
        <span className="min-w-0 flex-1 truncate">{option.label}</span>
        {option.description && (
          // 描述是短补充（如「满分 15 分」）：宽度不足时先截主标签
          <span className="ml-2 shrink-0 whitespace-nowrap text-xs text-muted-foreground">{option.description}</span>
        )}
      </span>
    </AppMenuItem>
  );

  // 按完整 class token 检测宽度，避免把 `max-w-full` 误判成 `w-full` 导致触发器撑满整行并挤换行内相邻按钮
  const classTokens = (className ?? '').split(/\s+/).filter(Boolean);
  const hasFullWidth = classTokens.some((token) => /^(?:[^:\s]+:)*!?w-full$/.test(token));
  const hasCustomWidth = classTokens.some(
    (token) =>
      /^(?:[^:\s]+:)*!?flex-1$/.test(token)
      || /^(?:[^:\s]+:)*!?w-/.test(token)
      || /^(?:[^:\s]+:)*!?min-w-/.test(token),
  );

  return (
    <AppMenu
      onOpenChange={onOpenChange}
      className={cn(hasFullWidth && 'w-full', rootClassName)}
    >
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          disabled={disabled}
          {...(id ? { id } : {})}
          data-testid={dataTestId}
          data-active={dataActive}
          data-value={value}
          aria-haspopup="listbox"
          aria-label={ariaLabel ?? t('app_menu.select_app')}
          className={cn(
            '!inline-flex !justify-between !gap-2 !rounded-md font-medium',
            'disabled:pointer-events-none disabled:opacity-50',
            sizeClasses[size],
            variantClasses[variant],
            className
          )}
          style={hasCustomWidth ? undefined : { minWidth: width }}
        >
          <span className="flex min-w-0 items-center gap-2 truncate">
            {/* 优先显示 triggerIcon，否则显示选中项的图标 */}
            {(triggerIcon || selectedIcon) && (
              <span className="shrink-0">{triggerIcon || selectedIcon}</span>
            )}
            <span className={cn('truncate', !selectedLabel && 'text-muted-foreground')}>
              {selectedLabel || resolvedPlaceholder}
            </span>
          </span>
          <CaretDown size={size === 'sm' ? 12 : 16} className="shrink-0 opacity-50" aria-hidden="true" />
        </DsButton>
      </AppMenuTrigger>

      <AppMenuContent align={align} width={width} maxHeight={360} className={popoverClassName} style={popoverStyle}>
        {/* 分组模式 */}
        {groups ? (
          groups.map((group, groupIndex) => (
            <React.Fragment key={group.label || groupIndex}>
              {groupIndex > 0 && <AppMenuSeparator />}
              <AppMenuGroup label={group.label}>
                {group.options.map(renderOption)}
              </AppMenuGroup>
            </React.Fragment>
          ))
        ) : (
          /* 简单模式 */
          options.map(renderOption)
        )}
      </AppMenuContent>
    </AppMenu>
  );
}

export default AppSelect;

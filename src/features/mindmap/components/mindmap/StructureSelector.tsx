/**
 * 结构选择器组件
 *
 * 布局结构选择器
 * 支持思维导图、逻辑图、组织结构图三种分类
 */

import React, { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { Z_INDEX } from '@/config/zIndex';
import { useMotionPresence } from '@/hooks/useMotionPresence';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  BACK_PRIORITY,
  registerBackHandler,
} from '@/app/navigation/androidBackCoordinator';
import { useMindMapStore } from '../../store';
import { useMindMapIsActive } from '../../MindMapActiveContext';
import { PresetRegistry } from '../../registry';
import { ensureInitialized } from '../../init';
import type { PresetCategory, IPreset } from '../../registry/types';
import { PresetIcon } from './PresetIcons';
import {
  SquaresFour,
  GitBranch,
  Users,
  CaretDown,
  Check,
  Lock,
} from '@phosphor-icons/react';

// ============================================================================
// 类型定义
// ============================================================================

type StructureDisplayCategoryId = Exclude<PresetCategory, 'custom'> | 'fishbone';

interface CategoryConfig {
  id: StructureDisplayCategoryId;
  name: string;
  icon: React.ReactNode;
}

interface PresetItemProps {
  preset: IPreset;
  isActive: boolean;
  onClick: () => void;
}

interface StructureSelectorProps {
  className?: string;
  /** 触发按钮的自定义渲染 */
  trigger?: React.ReactNode;
  /** 面板弹出位置，'inline' 表示直接内联显示面板内容 */
  placement?: 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'inline';
  /** 选择预设后的回调 */
  onSelect?: () => void;
  /** 受控模式：面板开关状态 */
  open?: boolean;
  /** 受控模式：面板开关状态变化回调 */
  onOpenChange?: (open: boolean) => void;
}

// ============================================================================
// 分类图标配置（名称由 i18n 动态提供）
// ============================================================================

const FishboneCategoryIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    className={className}
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <line
      x1="2"
      y1="8"
      x2="12"
      y2="8"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    <rect x="11.5" y="5.5" width="3" height="5" rx="1" fill="currentColor" />
    <line x1="4" y1="3" x2="6.8" y2="8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <line x1="8" y1="3" x2="10.8" y2="8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <line x1="5" y1="13" x2="7.8" y2="8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    <line x1="9" y1="13" x2="11.8" y2="8" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
  </svg>
);

const FishbonePresetIcon: React.FC<{
  direction: IPreset['layoutDirection'];
  className?: string;
}> = ({ direction, className }) => {
  const isLeft = direction === 'left';
  return (
    <svg
      className={className}
      width="40"
      height="28"
      viewBox="0 0 40 28"
      fill="none"
      data-testid={`mm-fishbone-icon-${isLeft ? 'left' : 'right'}`}
      data-fishbone-direction={isLeft ? 'left' : 'right'}
    >
      <g transform={isLeft ? 'translate(40, 0) scale(-1, 1)' : undefined}>
        {/* 尾鳍与水平主脊骨 */}
        <path
          d="M2.5 10.5 L5 14 L2.5 17.5"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="5"
          y1="14"
          x2="30"
          y2="14"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        {/* 鱼头主干卡片 */}
        <rect x="30" y="9.5" width="7.5" height="9" rx="2" fill="currentColor" />
        {/* 上下交替斜向主骨肋与水平细骨刺 */}
        <line x1="9" y1="4.5" x2="14.5" y2="14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="7" y1="8" x2="10.8" y2="8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity="0.78" />
        <line x1="19" y1="4.5" x2="24.5" y2="14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="17" y1="8" x2="20.8" y2="8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity="0.78" />
        <line x1="11.5" y1="23.5" x2="17" y2="14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="9.5" y1="20" x2="13.3" y2="20" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity="0.78" />
        <line x1="21.5" y1="23.5" x2="27" y2="14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <line x1="19.5" y1="20" x2="23.3" y2="20" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity="0.78" />
      </g>
    </svg>
  );
};

const categoryIcons: Record<StructureDisplayCategoryId, React.ReactNode> = {
  mindmap: <SquaresFour className="w-4 h-4" />,
  logic: <GitBranch className="w-4 h-4" />,
  orgchart: <Users className="w-4 h-4" />,
  fishbone: <FishboneCategoryIcon className="w-4 h-4" />,
};

const categoryIds: StructureDisplayCategoryId[] = ['mindmap', 'logic', 'orgchart', 'fishbone'];

function isFishbonePreset(preset: IPreset): boolean {
  return preset.layoutId === 'fishbone' || (preset.category as string) === 'fishbone';
}

// ============================================================================
// 预设项组件
// ============================================================================

const PresetItem: React.FC<PresetItemProps> = ({ preset, isActive, onClick }) => {
  const { t } = useTranslation('mindmap');
  const resolvedName = t(preset.name);
  const iconClassName = cn(
    'transition-colors motion-reduce:transition-none',
    isActive ? 'text-primary' : 'text-muted-foreground',
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex w-full">
          <DsButton variant="ghost"
            className={cn(
              'mm-structure-preset',
              'flex items-center justify-center',
              isActive
                ? 'is-active'
                : '',
              preset.locked && 'opacity-60 cursor-not-allowed'
            )}
            onClick={onClick}
            disabled={preset.locked}
            aria-pressed={isActive}
            aria-label={resolvedName}
            data-preset-id={preset.id}
          >
            {/* 预设图标 */}
            {isFishbonePreset(preset) ? (
              <FishbonePresetIcon
                direction={preset.layoutDirection}
                className={iconClassName}
              />
            ) : (
              <PresetIcon
                category={preset.category}
                direction={preset.layoutDirection}
                className={iconClassName}
              />
            )}

            {/* 选中标记 */}
            {isActive && (
              <div className="mm-structure-check">
                <Check className="w-3 h-3" strokeWidth={2.5} />
              </div>
            )}

            {/* 锁定标记 */}
            {preset.locked && (
              <div className="absolute -top-1 -right-1 w-4 h-4 bg-muted-foreground rounded-full flex items-center justify-center">
                <Lock className="w-2.5 h-2.5 text-muted" />
              </div>
            )}
          </DsButton>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{resolvedName}</TooltipContent>
    </Tooltip>
  );
};

// ============================================================================
// 分类区块组件
// ============================================================================

const CategorySection: React.FC<{
  category: CategoryConfig;
  presets: IPreset[];
  activePreset: IPreset | null;
  onPresetSelect: (preset: IPreset) => void;
}> = ({ category, presets, activePreset, onPresetSelect }) => {
  if (presets.length === 0) return null;

  return (
    <div className="mm-structure-section">
      {/* 分类标题 */}
      <div className="mm-panel-section-label">
        <span className="text-muted-foreground">{category.icon}</span>
        <h4>
          {category.name}
        </h4>
      </div>

      {/* 预设网格 */}
      <div className="mm-structure-grid">
        {presets.map((preset) => (
          <PresetItem
            key={preset.id}
            preset={preset}
            isActive={activePreset?.id === preset.id}
            onClick={() => onPresetSelect(preset)}
          />
        ))}
      </div>
    </div>
  );
};

// ============================================================================
// 仅在打开态或 inline 模式下挂载的面板体（避免外层关闭态订阅 Store 与预构建面板 JSX）
// ============================================================================

const StructureSelectorPanelBody: React.FC<{
  isInline: boolean;
  onSelectPreset: () => void;
}> = ({ isInline, onSelectPreset }) => {
  const { t } = useTranslation('mindmap');

  const categories: CategoryConfig[] = useMemo(
    () =>
      categoryIds.map((id) => ({
        id,
        name: t(`structure.${id}`),
        icon: categoryIcons[id],
      })),
    [t],
  );

  const layoutId = useMindMapStore((s) => s.layoutId);
  const layoutDirection = useMindMapStore((s) => s.layoutDirection);
  const applyPreset = useMindMapStore((s) => s.applyPreset);

  const allPresets = useMemo(() => {
    ensureInitialized();
    return PresetRegistry.getAll();
  }, []);

  const getPresetsForCategory = useCallback(
    (categoryId: StructureDisplayCategoryId): IPreset[] => {
      if (categoryId === 'fishbone') {
        return allPresets.filter(isFishbonePreset);
      }
      return allPresets.filter((p) => p.category === categoryId && !isFishbonePreset(p));
    },
    [allPresets],
  );

  const activePreset = useMemo(
    () =>
      allPresets.find(
        (p) => p.layoutId === layoutId && p.layoutDirection === layoutDirection,
      ) || null,
    [allPresets, layoutId, layoutDirection],
  );

  const handlePresetSelect = useCallback(
    (preset: IPreset) => {
      if (!preset.locked) {
        applyPreset(preset.id);
        onSelectPreset();
      }
    },
    [applyPreset, onSelectPreset],
  );

  return (
    <>
      {!isInline && (
        <div className="mm-panel-heading">
          <h3>{t('selectStructure')}</h3>
          {activePreset && (
            <span className="mm-panel-current">{t(activePreset.name)}</span>
          )}
        </div>
      )}

      {isInline && activePreset && (
        <div className="mb-3 text-xs text-[var(--mm-text-secondary)]">
          {t('structure.current')}{' '}
          <span className="text-[var(--mm-primary)] font-medium">{t(activePreset.name)}</span>
        </div>
      )}

      <div>
        {categories.map((category) => (
          <CategorySection
            key={category.id}
            category={category}
            presets={getPresetsForCategory(category.id)}
            activePreset={activePreset}
            onPresetSelect={handlePresetSelect}
          />
        ))}
      </div>
    </>
  );
};

// ============================================================================
// 主组件（外层触发壳零 Store 订阅、零死 JSX 构建）
// ============================================================================

export const StructureSelector: React.FC<StructureSelectorProps> = ({
  className,
  trigger,
  placement = 'bottom-right',
  onSelect,
  open: controlledOpen,
  onOpenChange,
}) => {
  const { t } = useTranslation('mindmap');
  const isMindMapActive = useMindMapIsActive();
  const [internalOpen, setInternalOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);
  // Portal fixed 锚点定位（防止 <= 520px 工具栏横向滚动容器裁切弹出面板）
  const [popoverPos, setPopoverPos] = useState<{
    left: number;
    top: number;
    maxHeight: number;
  } | null>(null);

  // 受控/非受控模式
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : internalOpen;
  const setIsOpen = useCallback((next: boolean) => {
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  }, [isControlled, onOpenChange]);

  // inline 模式下始终显示面板
  const isInline = placement === 'inline';
  const presence = useMotionPresence(isOpen && !isInline, {
    exitMs: 150,
    enter: 'animation',
  });

  const handleSelectComplete = useCallback(() => {
    if (!isInline) {
      setIsOpen(false);
    }
    onSelect?.();
  }, [isInline, onSelect, setIsOpen]);

  // 处理点击外部关闭
  useEffect(() => {
    if (!isOpen || isInline) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(event.target as Node) &&
        !triggerRef.current?.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isInline, isOpen, setIsOpen]);

  // 处理键盘事件（capture 阶段优先消费 Escape，避免透传触发外层演示/背诵退出）
  useEffect(() => {
    if (!isOpen || isInline) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setIsOpen(false);
      triggerRef.current?.querySelector<HTMLElement>('button')?.focus();
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isInline, isOpen, setIsOpen]);

  useEffect(() => {
    if (!isOpen || isInline || !isMindMapActive) return;
    return registerBackHandler(() => {
      setIsOpen(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isInline, isMindMapActive, isOpen, setIsOpen]);

  // Portal fixed 锚点定位与视口钳位：resize 与祖先滚动时实时重算，杜绝窄屏工具栏裁切
  useLayoutEffect(() => {
    if (!isOpen || isInline) return;
    const measure = () => {
      const triggerEl = triggerRef.current;
      if (!triggerEl) return;
      const rect = triggerEl.getBoundingClientRect();
      const margin = 8;
      const gap = 8;
      const panelWidth = panelRef.current?.offsetWidth || 296;
      const panelHeight = panelRef.current?.offsetHeight || 0;
      const isLeftAligned = placement === 'bottom-left' || placement === 'top-left';
      const isTopAligned = placement === 'top-left' || placement === 'top-right';

      const rawLeft = isLeftAligned ? rect.left : rect.right - panelWidth;
      const maxLeft = Math.max(margin, window.innerWidth - margin - panelWidth);
      const left = Math.min(Math.max(rawLeft, margin), maxLeft);

      let top: number;
      let maxHeight: number;
      if (isTopAligned) {
        maxHeight = Math.max(160, Math.min(680, Math.floor(rect.top - gap - margin)));
        const effectiveHeight = panelHeight > 0 ? Math.min(panelHeight, maxHeight) : maxHeight;
        top = Math.max(margin, rect.top - gap - effectiveHeight);
      } else {
        const rawTop = rect.bottom + gap;
        maxHeight = Math.max(160, Math.min(680, Math.floor(window.innerHeight - rawTop - margin)));
        top = Math.min(Math.max(margin, rawTop), Math.max(margin, window.innerHeight - margin - 160));
      }

      setPopoverPos((prev) =>
        prev && prev.left === left && prev.top === top && prev.maxHeight === maxHeight
          ? prev
          : { left, top, maxHeight },
      );
    };

    const handleScroll = (event: Event) => {
      if (panelRef.current && event.target instanceof Node && panelRef.current.contains(event.target)) {
        return;
      }
      measure();
    };

    measure();
    const frameId = requestAnimationFrame(measure);
    window.addEventListener('resize', measure, { passive: true });
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [isOpen, isInline, placement]);

  // inline 模式：直接渲染面板内容
  if (isInline) {
    return (
      <div className={cn('p-2', className)}>
        <StructureSelectorPanelBody isInline onSelectPreset={handleSelectComplete} />
      </div>
    );
  }

  return (
    <div ref={triggerRef} className={cn('relative', className)}>
      {/* 触发按钮 */}
      {trigger ? (
        <div onClick={() => setIsOpen(!isOpen)}>{trigger}</div>
      ) : (
        <DsButton variant="ghost"
          onClick={() => setIsOpen(!isOpen)}
          className={cn(
            'flex items-center gap-2 px-2 h-7 rounded',
            "relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2 [@media(pointer:coarse)]:after:content-['']",
            'bg-transparent border border-transparent',
            'hover:bg-[var(--mm-bg-hover)]',
            'transition-colors duration-100 motion-reduce:transition-none',
            'text-sm text-[var(--mm-text-secondary)]',
            'focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--mm-primary)]',
            isOpen && 'bg-[var(--mm-bg-hover)] text-[var(--mm-text)]'
          )}
          aria-expanded={isOpen}
          aria-haspopup="true"
        >
          <SquaresFour className="w-4 h-4 text-[var(--mm-text-muted)]" />
          <span>{t('toolbar.structure')}</span>
          <CaretDown
            className={cn(
              'w-4 h-4 text-[var(--mm-text-muted)] transition-transform duration-150 motion-reduce:transition-none',
              isOpen && 'rotate-180'
            )}
          />
        </DsButton>
      )}

      {/* 弹出面板（仅在 presence.mounted 时挂载并订阅 Store） */}
      {presence.mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-state={presence.exiting ? 'closed' : 'open'}
            aria-hidden={presence.exiting ? true : undefined}
            className={cn(
              presence.exiting ? 'ui-zoom-fade-out' : 'ui-zoom-fade-in',
              'mindmap-container fixed mm-settings-popover mm-structure-popover',
            )}
            style={{
              zIndex: Z_INDEX.popover,
              left: popoverPos?.left ?? 0,
              top: popoverPos?.top ?? 0,
              maxHeight: popoverPos ? `min(680px, ${popoverPos.maxHeight}px)` : undefined,
              visibility: popoverPos ? 'visible' : 'hidden',
            }}
            data-testid="mm-structure-popover"
          >
            <ScrollArea
              ref={panelRef}
              className="h-full w-full"
              viewportClassName="h-full max-h-[inherit] min-h-0 w-full min-w-0 mm-settings-popover-viewport p-2"
              role="dialog"
              aria-label={t('structure.selectorLabel')}
            >
              <StructureSelectorPanelBody isInline={false} onSelectPreset={handleSelectComplete} />
            </ScrollArea>
          </div>,
          document.body,
        )}
    </div>
  );
};

export default StructureSelector;

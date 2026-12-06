/**
 * 节点资源引用卡片
 *
 * 在思维导图节点内显示关联的 VFS 资源引用，
 * 支持点击跳转和右键移除。
 */

import React, { useCallback } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { X } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { getResourceIcon, type ResourceIconType } from '@/features/learning-hub/icons';
import { useMindMapTranslate } from '../../hooks/useMindMapTheme';
import type { MindMapNodeRef } from '../../types';

// ============================================================================
// 组件
// ============================================================================

export interface NodeRefCardProps {
  ref_: MindMapNodeRef;
  onRemove?: (sourceId: string) => void;
  onClick?: (sourceId: string) => void;
  readonly?: boolean;
  className?: string;
}

const NodeRefCardComponent: React.FC<NodeRefCardProps> = ({
  ref_,
  onRemove,
  onClick,
  readonly = false,
  className,
}) => {
  const t = useMindMapTranslate();
  const IconComp = getResourceIcon(ref_.type as ResourceIconType);

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onClick?.(ref_.sourceId);
    },
    [onClick, ref_.sourceId],
  );

  const handleRemove = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      onRemove?.(ref_.sourceId);
    },
    [onRemove, ref_.sourceId],
  );

  return (
    <div
      className={cn(
        'group/ref nopan nodrag',
        'inline-flex items-center gap-1 px-1.5 py-0.5 rounded',
        '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:pl-2',
        'text-[11px] leading-tight',
        'bg-[var(--mm-bg-elevated)] hover:bg-[var(--mm-bg-hover)]',
        'border border-border/30 hover:border-border/60',
        'cursor-pointer transition-colors duration-150 motion-reduce:transition-none',
        className,
      )}
      onClick={handleClick}
      title={`${ref_.name} (${ref_.sourceId})`}
    >
      <IconComp size={14} className="shrink-0 text-[var(--mm-text-secondary)]" />
      <span className="whitespace-nowrap max-w-[200px] truncate">{ref_.name}</span>
      {!readonly && onRemove && (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={handleRemove}
          className="!ml-0.5 !-mr-0.5 !p-0.5 !h-auto !w-auto !min-w-0 !rounded-sm opacity-0 group-hover/ref:opacity-60 hover:!opacity-100 hover:bg-destructive/10 [@media(pointer:coarse)]:opacity-60 [@media(pointer:coarse)]:!p-1 [@media(pointer:coarse)]:!w-11 [@media(pointer:coarse)]:!h-11"
          aria-label={t('refs.remove', { name: ref_.name })}
        >
          <X className="w-2.5 h-2.5" />
        </DsButton>
      )}
    </div>
  );
};

export const NodeRefCard = React.memo(NodeRefCardComponent);
NodeRefCard.displayName = 'NodeRefCard';

// ============================================================================
// 引用列表组件
// ============================================================================

export interface NodeRefListProps {
  refs: MindMapNodeRef[];
  onRemove?: (sourceId: string) => void;
  onClick?: (sourceId: string) => void;
  readonly?: boolean;
  className?: string;
}

const NodeRefListComponent: React.FC<NodeRefListProps> = ({
  refs,
  onRemove,
  onClick,
  readonly = false,
  className,
}) => {
  if (!refs || refs.length === 0) return null;

  return (
    <div className={cn('flex flex-col gap-0.5 mt-1 whitespace-normal', className)}>
      {refs.map((ref) => (
        <NodeRefCard
          key={ref.sourceId}
          ref_={ref}
          onRemove={onRemove}
          onClick={onClick}
          readonly={readonly}
        />
      ))}
    </div>
  );
};

export const NodeRefList = React.memo(NodeRefListComponent);
NodeRefList.displayName = 'NodeRefList';

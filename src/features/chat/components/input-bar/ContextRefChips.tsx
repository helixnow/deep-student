/**
 * ContextRefChips 组件
 *
 * 显示 pendingContextRefs 中非附件类型的上下文引用，统一单槽位 h-7 rounded-lg text-xs 芯片尺寸。
 */

import { ComposerResourceName } from './ComposerResourceName';
import React, { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { X, FileText, BookOpen, ClipboardText, Translate, PencilSimple, Folder, Lightning, Quotes } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import type { ContextRef } from '../../resources/types';
import type { AttachmentMeta } from '../../core/types/common';
import { dispatchContextRefPreview } from '../../utils/contextRefPreview';
import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import { SelectionRefButton } from '../SelectionRefButton';

export interface ContextRefChipsProps {
  refs: ContextRef[];
  attachments?: AttachmentMeta[];
  onRemove: (resourceId: string) => void;
  onClearAll: (resourceIds: string[]) => void;
  disabled?: boolean;
  className?: string;
}

const TYPE_ICONS: Readonly<Record<string, React.ElementType>> = {
  note: FileText,
  textbook: BookOpen,
  exam: ClipboardText,
  essay: PencilSimple,
  translation: Translate,
  folder: Folder,
  skill: Lightning,
  skill_instruction: Lightning,
  selection: Quotes,
};

export const getTypeIcon = (typeId: string): React.ElementType =>
  Object.hasOwn(TYPE_ICONS, typeId) ? TYPE_ICONS[typeId] : FileText;

const TRANSLATED_TYPE_IDS = new Set(['note', 'textbook', 'exam', 'essay', 'translation', 'folder', 'skill', 'selection', 'file', 'image']);

export const getTypeLabelKey = (typeId: string): string =>
  TRANSLATED_TYPE_IDS.has(typeId) ? `chatV2:contextRef.type.${typeId}` : typeId;

const SKILL_VISUALIZED_TYPES = new Set(['skill', 'skill_instruction']);

const NEUTRAL_CHIP_COLOR_CLASS = 'bg-muted/70 text-foreground border-border/40';

const INTERNAL_RESOURCE_ID_RE =
  /^(?:note|file|tb|textbook|exam|essay|trans|translation|mm|mindmap|att|res|doc|folder|card|vfs)[_-][a-zA-Z0-9_-]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isInternalResourceId(value: string | undefined): boolean {
  if (!value) return false;
  return INTERNAL_RESOURCE_ID_RE.test(value.trim());
}

export const getTypeColorClass = (_typeId: string): string => NEUTRAL_CHIP_COLOR_CLASS;

export const ContextRefChips: React.FC<ContextRefChipsProps> = memo(
  ({ refs, attachments = [], onRemove, onClearAll, disabled = false, className }) => {
    const { t } = useTranslation(['chatV2', 'common']);

    const displayRefs = useMemo(() => {
      const attached = new Set(attachments.map((item) => item.resourceId));
      return refs.filter((ref) => !attached.has(ref.resourceId)
        && !SKILL_VISUALIZED_TYPES.has(ref.typeId) && !ref.autoLoaded);
    }, [refs, attachments]);

    if (displayRefs.length === 0) {
      return null;
    }

    return (
      <div
        className={cn(
          'context-ref-chips contents',
          className
        )}
      >
        {displayRefs.map((ref, index) => {
          const Icon = getTypeIcon(ref.typeId);
          const labelKey = getTypeLabelKey(ref.typeId);
          const fallbackTypeLabel = labelKey.startsWith('chatV2:') ? t(labelKey) : labelKey;
          const rawDisplayName = ref.displayName?.trim();
          const folder = ref.typeId === 'folder';
          const baseLabel =
            rawDisplayName && (folder || !isInternalResourceId(rawDisplayName))
              ? rawDisplayName
              : fallbackTypeLabel;
          const duplicate = (folder || ref.typeId === 'selection') && displayRefs.some(other =>
            other.resourceId !== ref.resourceId && other.typeId === ref.typeId && other.displayName?.trim() === rawDisplayName);
          const label = duplicate ? `#${index + 1} · ${baseLabel}` : baseLabel;
          const colorClass = getTypeColorClass(ref.typeId);
          const isSticky = ref.isSticky;
          const isSelection = ref.typeId === 'selection';

          return (
            <div
              key={`${ref.resourceId}-${ref.hash}`}
              className={cn(
                'context-ref-chip inline-flex min-w-0 max-w-full shrink-0 items-center rounded-lg border text-xs font-medium',
                isSelection ? 'gap-0.5' : 'h-7 gap-1.5 px-2.5',
                'transition-colors duration-150 cursor-default',
                colorClass,
                isSticky && 'shadow-sm ring-1 ring-background/50'
              )}
              title={label}
            >
              {isSelection ? (
                <SelectionRefButton
                  draft
                  label={label}
                  title={`${fallbackTypeLabel}: ${label}`}
                  onClick={(event) => dispatchContextRefPreview(ref, undefined, resolveChatPreviewSource(event.currentTarget))}
                />
              ) : (
                <>
                  <Icon size={12} weight="bold" className="shrink-0" />
                  <span className="min-w-0 max-w-[200px]"><ComposerResourceName name={label} /></span>
                </>
              )}
              {!disabled && (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={() => onRemove(ref.resourceId)}
                  className={cn(
                    'relative shrink-0 rounded p-0 opacity-60 hover:bg-[var(--interactive-hover)] hover:opacity-100',
                    isSelection
                      ? 'lg:h-7 lg:w-7'
                      : cn('ml-0.5 -mr-1 h-4 w-4', coarseHitClassForBadge16),
                  )}
                  aria-label={t('chatV2:common.removeNamed', { name: label })}
                  title={t('common:actions.remove')}
                >
                  <X size={isSelection ? 13 : 10} weight="bold" />
                </DsButton>
              )}
            </div>
          );
        })}

        {displayRefs.length > 1 && !disabled && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => onClearAll(displayRefs.map((ref) => ref.resourceId))}
            className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
            title={t('chatV2:contextRef.clearAll')}
          >
            {t('common:actions.clear_all')}
          </DsButton>
        )}
      </div>
    );
  }
);

ContextRefChips.displayName = 'ContextRefChips';

export default ContextRefChips;

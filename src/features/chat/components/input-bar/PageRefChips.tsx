/**
 * PageRefChips - PDF 页码引用 Chips 组件（统一 h-7 rounded-lg text-xs 单槽位芯片）
 */

import React, { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { X, BookOpen } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import type { PdfPageRefsState } from './usePdfPageRefs';

export interface PageRefChipsProps {
  pageRefs: PdfPageRefsState;
  onRemove: (page: number) => void;
  onClearAll: () => void;
  disabled?: boolean;
  className?: string;
}

export function formatPageRanges(
  pages: number[],
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (pages.length === 0) return '';
  if (pages.length === 1) return t('chatV2:pageRef.singlePage', { page: pages[0] });

  const ranges: [number, number][] = [];
  let start = pages[0];
  let end = pages[0];

  for (let i = 1; i < pages.length; i++) {
    if (pages[i] === end + 1) {
      end = pages[i];
    } else {
      ranges.push([start, end]);
      start = pages[i];
      end = pages[i];
    }
  }
  ranges.push([start, end]);

  const parts = ranges.map(([s, e]) => (s === e ? `${s}` : `${s}-${e}`));
  return t('chatV2:pageRef.pageRanges', { pages: parts.join(', ') });
}

export const PageRefChips: React.FC<PageRefChipsProps> = memo(
  ({ pageRefs, onClearAll, disabled = false, className }) => {
    const { t } = useTranslation(['chatV2', 'common']);

    const label = useMemo(() => formatPageRanges(pageRefs.pages, t), [pageRefs.pages, t]);

    if (pageRefs.pages.length === 0) return null;

    return (
      <div
        className={cn(
          'page-ref-chips contents',
          className
        )}
      >
        <div
          className={cn(
            'inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium',
            'border-border/40 bg-muted/70 text-foreground'
          )}
          title={`${pageRefs.sourceName} ${label}`}
        >
          <BookOpen size={12} weight="bold" className="shrink-0" />
          <span className="min-w-0 max-w-[120px] truncate">{pageRefs.sourceName}</span>
          <span className="opacity-60">·</span>
          {pageRefs.pages.length === 1 ? (
            <span className="shrink-0 tabular-nums">{label}</span>
          ) : (
            <>
              <span className="shrink-0 tabular-nums sm:hidden">
                {t('chatV2:pageRef.selectedCount', { count: pageRefs.pages.length })}
              </span>
              <span className="hidden min-w-0 truncate tabular-nums sm:inline">{label}</span>
            </>
          )}
          {!disabled && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={onClearAll}
              className={cn(
                '-mr-1 h-4 w-4 rounded p-0 opacity-60 hover:bg-[var(--interactive-hover)] hover:opacity-100 relative',
                coarseHitClassForBadge16,
              )}
              aria-label={t('chatV2:pageRef.clearAll')}
              title={t('chatV2:pageRef.clearAll')}
            >
              <X size={10} weight="bold" />
            </DsButton>
          )}
        </div>
      </div>
    );
  }
);

PageRefChips.displayName = 'PageRefChips';

export default PageRefChips;

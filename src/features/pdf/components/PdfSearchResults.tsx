import { DsButton } from '@/components/ui/DsButton';
import React, { useLayoutEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { pdfSearchExcerpt } from '../pdfSearch';

export interface PdfSearchHit {
  pageIndex: number;
  matchIndex: number;
  /** 同页结果复用已拼接的文本，不重新读取 PDF 或为每次命中生成一份摘要。 */
  text: string;
  offset: number;
}

interface Props {
  hits: PdfSearchHit[];
  current: number;
  queryLength: number;
  onChoose: (index: number) => void;
}

export function PdfSearchResults({ hits, current, queryLength, onChoose }: Props) {
  const { t } = useTranslation('pdf');
  const list = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({
    count: hits.length,
    getScrollElement: () => list.current,
    estimateSize: () => 46,
    overscan: 2,
  });
  useLayoutEffect(() => {
    rows.scrollToIndex(current, { align: 'auto' });
  }, [current, rows]);

  return (
    <div className="ds-search-hits" ref={list} role="group" aria-label={t('pdf:toolbar.search_matches')}>
      <div style={{ position: 'relative', height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index, start, size }) => {
          const { pageIndex, text, offset } = hits[index];
          const { before, match, after } = pdfSearchExcerpt(text, offset, queryLength);
          return (
            <DsButton
              variant="ghost"
              size="sm"
              type="button"
              key={index}
              className="ds-search-hit justify-start"
              style={{ height: size, top: start }}
              onClick={() => onChoose(index)}
              aria-current={index === current ? 'true' : undefined}
            >
              <span>{t('pdf:toolbar.page', { page: pageIndex })}</span>
              <span>{before}<mark>{match}</mark>{after}</span>
            </DsButton>
          );
        })}
      </div>
    </div>
  );
}

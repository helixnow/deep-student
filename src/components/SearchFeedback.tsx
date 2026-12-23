import React from 'react';
import { useTranslation } from 'react-i18next';
import { isVectorIndexUnavailable, useEmbeddingReadiness } from '@/hooks/useEmbeddingReadiness';
import { DsButton } from '@/components/ui/DsButton';
import type { SearchFailure } from '@/hooks/useAbortableDebouncedQuery';

interface Props {
  failures: SearchFailure[];
  loading: boolean;
  shortQuery?: boolean;
  onRetry: () => void;
}

/** 只在检索范围有限或部分来源不可用时占一行，避免把失败当成空结果。 */
export function SearchFeedback({ failures, loading, shortQuery, onRetry }: Props) {
  const { t } = useTranslation();
  if (!shortQuery && !failures.length) return null;
  const sources = failures.map((source) => t(`common:searchFeedback.${source}`))
    .join(t('common:searchFeedback.separator'));
  return (
    <div className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
      <span role="status" className="min-w-0">
        {shortQuery && <span className="block">{t('common:searchFeedback.short')}</span>}
        {failures.length > 0 && t('common:searchFeedback.failed', { sources })}
      </span>
      {failures.length > 0 && (
        <DsButton type="button" variant="ghost" size="sm" disabled={loading} onClick={onRetry}>
          {t('common:retry')}
        </DsButton>
      )}
    </div>
  );
}

/** Readiness describes model configuration, never coverage of a specific PDF. */
export function LibrarySearchHint({ empty = false }: { empty?: boolean }) {
  const { t } = useTranslation('learningHub');
  const readiness = useEmbeddingReadiness();
  const missing = readiness?.ready === false && !isVectorIndexUnavailable(readiness);
  if (!empty && !missing) return null;
  return (
    <p className={empty
      ? 'max-w-[340px] text-center text-ui leading-relaxed text-muted-foreground'
      : 'shrink-0 px-3 py-2 text-xs leading-relaxed text-muted-foreground'}>
      {t(missing ? 'finder.searchCoverageMissing' : 'finder.searchCoverage')}
    </p>
  );
}

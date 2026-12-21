import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';

export function SessionPageError() {
  const { t } = useTranslation('chatV2');
  return (
    <p role="alert" className="px-2 py-1 text-xs text-destructive [overflow-wrap:anywhere]">
      {t('page.loadMoreSessionsFailed')}
    </p>
  );
}

/** A failed partition can coexist with usable rows in the other partition. */
export function SessionListLoadError({ failure, onRetry }: {
  failure: 'sessions' | 'groups' | null;
  onRetry: () => Promise<void>;
}) {
  const { t } = useTranslation('chatV2');
  const [retrying, setRetrying] = useState(false);
  if (!failure) return null;

  return (
    <div
      role="alert"
      data-testid="sidebar-sessions-load-error"
      className="mx-1 my-1 rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 py-2 text-xs text-muted-foreground"
    >
      <p className="leading-snug text-foreground/85 [overflow-wrap:anywhere]">
        {failure === 'sessions' ? t('page.loadSessionsFailed') : `${t('page.studySessions')} · ${t('error.loadFailed')}`}
      </p>
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        disabled={retrying}
        data-testid="sidebar-sessions-retry"
        onClick={() => {
          setRetrying(true);
          // The store retains the error on failure and shares concurrent retries.
          void onRetry().catch(() => {}).finally(() => setRetrying(false));
        }}
        className="mt-1.5 lg:h-7 px-2 text-xs font-medium text-primary hover:bg-primary/10 [@media(pointer:coarse)]:min-h-11"
      >
        {retrying ? t('page.loading') : t('error.retry')}
      </DsButton>
    </div>
  );
}

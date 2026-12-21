import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Skeleton } from '@/components/ui/shad/Skeleton';

export type ModelLoadState = 'loading' | 'failed' | 'ready';

export function ModelSettingsLoadState({ state, retry }: {
  state: 'loading' | 'failed';
  retry?: () => void;
}) {
  const { t } = useTranslation(['settings', 'common']);
  if (state === 'loading') {
    return (
      <div role="status" aria-busy="true" className="space-y-3 py-4">
        <span className="sr-only">{t('common:loading')}</span>
        <Skeleton className="h-5 w-1/3" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 py-6 text-sm">
      {t('settings:developer.load_failed')}
      {retry && <DsButton variant="outline" size="sm" onClick={retry}>{t('common:retry')}</DsButton>}
    </div>
  );
}

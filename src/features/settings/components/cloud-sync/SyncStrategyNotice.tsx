import { useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { SYNC_STRATEGY_REVIEW_KEY, useGlobalSyncStore } from '@/stores/syncStatusStore';
import type { MergeStrategy } from '@/types/dataGovernance';

export function SyncStrategyNotice({ status, strategy }: {
  status: 'saving' | 'failed' | null;
  strategy: MergeStrategy;
}) {
  const { t } = useTranslation(['data', 'common']);
  const failedStrategy = useGlobalSyncStore(state => state.failedStrategy);
  const check = useGlobalSyncStore(state => state.strategyReviewCheck);
  useLayoutEffect(() => {
    const refresh = (event?: StorageEvent) => {
      if (event && event.key !== SYNC_STRATEGY_REVIEW_KEY && event.key !== null) return;
      const store = useGlobalSyncStore.getState();
      store.refreshStrategyReview();
      if (event || store.failedStrategy !== useGlobalSyncStore.getState().failedStrategy) {
        void store.hydrateSyncStrategy(true);
      }
    };
    window.addEventListener('storage', refresh);
    // This panel may have missed storage events while it was closed.
    refresh();
    return () => window.removeEventListener('storage', refresh);
  }, []);
  if (!status) return null;
  if (status === 'saving') {
    return (
      <span role="status" className="text-xs text-muted-foreground">
        {check === 'pending' ? t('common:loading') : t('common:saving')}
      </span>
    );
  }
  const review = (mode: 'check' | 'confirm') => {
    const store = useGlobalSyncStore.getState();
    if (store.strategySave === 'saving' || (mode === 'confirm' && !failedStrategy)) return;
    store.refreshStrategyReview();
    const current = useGlobalSyncStore.getState();
    // Do not reinterpret a click on an old label as consent to a new choice.
    if (current.failedStrategy !== failedStrategy || current.syncStrategy !== strategy) {
      void current.hydrateSyncStrategy(true);
      return;
    }
    void current.setSyncStrategy(strategy, mode, failedStrategy ?? undefined);
  };
  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      <span role="alert" className="text-xs text-destructive">
        {failedStrategy && t('data:governance.sync_strategy_unsaved', {
          strategy: t(`data:governance.${failedStrategy}`),
        })}{' '}
        {check === 'unavailable'
          ? t('data:governance.sync_strategy_read_failed')
          : check === 'checked'
            ? t('data:governance.sync_strategy_checked', { strategy: t(`data:governance.${strategy}`) })
            : t('data:governance.sync_strategy_reverted')}
      </span>
      <DsButton variant="outline" size="sm" onClick={() => review('check')}>
        {t('data:governance.sync_strategy_check')}
      </DsButton>
      {failedStrategy && (
        <DsButton variant="outline" size="sm" onClick={() => review('confirm')}>
          {t('data:governance.sync_strategy_confirm', { strategy: t(`data:governance.${strategy}`) })}
        </DsButton>
      )}
    </div>
  );
}

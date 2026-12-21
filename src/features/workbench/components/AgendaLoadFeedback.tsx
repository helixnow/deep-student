import React, { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { refreshTodoAgenda, type TodoAgendaSnapshot } from '../apps/system/todoAgendaSource';

/** Both calendar surfaces keep their last readable rows available during a retry. */
export function AgendaLoadFeedback({ snapshot, className }: {
  snapshot: TodoAgendaSnapshot;
  className: string;
}) {
  const { t } = useTranslation(['workbench', 'common']);
  const retryList = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (snapshot.error !== null || !retryList.current) return;
    if (document.activeElement === document.body) {
      retryList.current.querySelector<HTMLElement>('[data-agenda-entry]')?.focus();
    }
    retryList.current = null;
  }, [snapshot.error]);

  if (snapshot.error !== null) {
    return (
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        className={`${className} !h-auto whitespace-normal`}
        aria-disabled={snapshot.isLoading}
        onClick={event => {
          if (snapshot.isLoading) return;
          if (document.activeElement === event.currentTarget) retryList.current = event.currentTarget.parentElement;
          void refreshTodoAgenda();
        }}
      >
        {snapshot.isLoading ? t('agenda.loading') : `${t('agenda.loadFailed')} · ${t('common:retry')}`}
      </DsButton>
    );
  }
  if (!snapshot.updatedAt) return <div role="status">{t('agenda.loading')}</div>;
  return null;
}

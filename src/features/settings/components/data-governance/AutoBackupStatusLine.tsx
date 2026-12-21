import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataGovernanceApi, type AutoBackupStatus } from '@/api/dataGovernance';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import { formatTimestamp } from '@/types/dataGovernance';
import { DsButton } from '@/components/ui/DsButton';

export function AutoBackupStatusLine({ intervalHours, onSnapshot }: {
  intervalHours: number;
  onSnapshot?: () => void;
}) {
  const { t } = useTranslation(['data', 'common']);
  const [status, setStatus] = useState<AutoBackupStatus | null>();
  const [revision, refresh] = React.useReducer((value: number) => value + 1, 0);
  useRefreshOnReturn(refresh);

  useEffect(() => {
    let active = true;
    void DataGovernanceApi.getAutoBackupStatus().then(
      result => { if (active) setStatus(result); },
      () => { if (active) setStatus(null); },
    );
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    let active = true;
    const removeReconnect = registerEventEntries([
      { target: 'window', type: 'ds-webui-reconnected', listener: refresh },
    ]);
    const subscribed = DataGovernanceApi.listenBackupProgress(null, event => {
      if (!active || event.kind !== 'export' || !DataGovernanceApi.isBackupJobTerminal(event.status)) return;
      // Failed exports can lack stats. Re-read the scheduler's own record.
      if (event.result?.stats?.automatic === true) onSnapshot?.();
      refresh();
    });
    void subscribed.catch(() => undefined); // Returning to the page also refreshes the status.
    return () => {
      active = false;
      removeReconnect();
      void subscribed.then(stop => stop()).catch(() => undefined);
    };
  }, [onSnapshot]);

  if (status === undefined) return (
    <p role="status" aria-busy="true" className="text-xs text-muted-foreground">{t('common:status.loading')}</p>
  );
  if (status === null) return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-foreground" role="alert">
      {t('data:governance.auto_status_unavailable')}
      <DsButton variant="ghost" size="sm" onClick={refresh}>{t('common:actions.retry')}</DsButton>
    </div>
  );
  const { lastError, lastAttemptAt, lastSuccessAt, nextDueAt } = status;
  const unconfirmed = lastAttemptAt && (!lastSuccessAt || Date.parse(lastAttemptAt) > Date.parse(lastSuccessAt));
  // A saved due date can still refer to the previous interval until the scheduler checks again.
  // A cancelled attempt can schedule an hourly retry without lastError,
  // even when no backup has succeeded yet.
  const retryDue = unconfirmed && nextDueAt && Date.parse(nextDueAt) > Date.parse(lastAttemptAt);
  const due = nextDueAt && (lastError || retryDue || (lastSuccessAt &&
    Date.parse(nextDueAt) - Date.parse(lastSuccessAt) === intervalHours * 3_600_000));
  return (
    <div className="space-y-1 break-words text-xs text-muted-foreground" aria-live="polite">
      {lastError ? (
        <div className="space-y-1 text-foreground" role="alert">
          <p>{t('data:governance.auto_status_failed')}</p>
          <details>
            <summary className="cursor-pointer content-center [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">{t('data:governance.auto_status_details')}</summary>
            <p className="break-all">{lastAttemptAt && formatTimestamp(lastAttemptAt)} {lastError}</p>
          </details>
        </div>
      ) : unconfirmed ? (
        <p>{t('data:governance.auto_status_attempt', { time: formatTimestamp(lastAttemptAt) })}</p>
      ) : !lastSuccessAt && <p>{t('data:governance.auto_status_waiting')}</p>}
      {lastSuccessAt && <p>{t('data:governance.auto_status_success', { time: formatTimestamp(lastSuccessAt) })}</p>}
      {due && <p>{t('data:governance.auto_status_next', { time: formatTimestamp(nextDueAt) })}</p>}
    </div>
  );
}

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { getErrorMessage } from '@/utils/errorUtils';
import { retryRecoveryStartup } from './dataRecoveryApi';

/** The Host still owns the old, write-locked library until restart. */
export function PendingRestoreScreen() {
  const { t } = useTranslation(['data', 'common']);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState('');
  const restart = async () => {
    if (restarting) return;
    setError('');
    setRestarting(true);
    try {
      await retryRecoveryStartup();
    } catch (cause) {
      setError(getErrorMessage(cause));
      setRestarting(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6 py-10 text-foreground">
      <section className="max-w-md space-y-4" aria-labelledby="pending-restore-title">
        <h1 id="pending-restore-title" className="text-xl font-semibold">{t('data:governance.restore_complete_title')}</h1>
        <p className="text-sm leading-relaxed">{t('data:governance.restore_complete_desc')}</p>
        <p className="text-sm leading-relaxed text-muted-foreground">{t('data:governance.restore_save_work_warning')}</p>
        {error && <p role="alert" className="break-words text-sm text-destructive">{t('common:maintenance.restart_failed')} {error}</p>}
        <DsButton variant="primary" className="min-h-11" onClick={restart} disabled={restarting}>
          <ArrowClockwise size={16} className={restarting ? 'mr-2 animate-spin' : 'mr-2'} />
          {t(restarting ? 'data:recovery.retrying_startup' : 'data:governance.restart_now')}
        </DsButton>
      </section>
    </main>
  );
}

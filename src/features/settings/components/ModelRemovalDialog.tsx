import React from 'react';
import { useTranslation } from 'react-i18next';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { getModelSlotLabel, type ModelRemoval } from './VendorSettingsContext';

interface ModelRemovalDialogProps {
  summary: ModelRemoval | null;
  additions?: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  onExitComplete?: () => void;
}

export function ModelRemovalDialog({
  summary, additions = 0, busy, onCancel, onConfirm, onExitComplete,
}: ModelRemovalDialogProps) {
  const { t } = useTranslation(['settings', 'common']);
  const count = summary?.profileIds.length ?? 0;
  return (
    <DsAlertDialog
      open={summary !== null}
      title={t('settings:model_management.remove_title', { count })}
      description={t('settings:model_management.remove_body')}
      confirmText={t('common:actions.confirm_delete')}
      disabled={!count}
      loading={busy}
      onOpenChange={open => { if (!open && !busy) onCancel(); }}
      onConfirm={onConfirm}
      onExitComplete={onExitComplete}
      className="[--button-destructive-bg:hsl(var(--destructive))] dark:[--button-destructive-bg:inherit] [@media(pointer:coarse)]:[&_button]:!h-12"
    >
      {summary && (
        <div className="space-y-2 text-sm text-foreground">
          {additions > 0 && <p>{t('settings:model_management.additions', { count: additions })}</p>}
          {summary.skipped > 0 && (
            <p>{t('settings:model_management.skipped', { count: summary.skipped })}</p>
          )}
          {summary.slots.length ? (
            <>
              <p className="font-medium">{t('settings:model_management.affected')}</p>
              <ul className="list-disc space-y-1 pl-5">
                {summary.slots.map(slot => <li key={slot}>{getModelSlotLabel(slot, t)}</li>)}
              </ul>
            </>
          ) : (
            <p>{t('settings:model_management.unassigned')}</p>
          )}
        </div>
      )}
    </DsAlertDialog>
  );
}

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { DsButton } from '@/components/ui/DsButton';
import { getDatabaseDisplayName, getSyncTableDisplayName, type MissingRecordsPreview } from '@/types/dataGovernance';
import * as cloudApi from '@/utils/cloudStorageApi';
import { getErrorMessage } from '@/utils/errorUtils';
import { formatFriendlySyncError } from './localizeCloudError';

interface Props {
  target: cloudApi.SafeCloudStorageConfig;
  disabled: boolean;
  onConfirm: (previewId: string) => void | boolean | Promise<void | boolean>;
}

export function MissingRecordsRecovery({ target, disabled, onConfirm }: Props) {
  const { t, i18n } = useTranslation(['data', 'common']);
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<MissingRecordsPreview | null>(null);
  const [error, setError] = useState('');

  const check = async () => {
    setChecking(true);
    setPreview(null);
    setError('');
    try {
      const current = await cloudApi.resolveCloudStorageConfig();
      if (!current || !cloudApi.matchesCloudDestination(current, target)) {
        setError(t('data:governance.initialize_target_changed'));
        return;
      }
      const result = await DataGovernanceApi.previewMissingRecords(cloudApi.toRuntimeCloudStorageConfig(current));
      if (result.candidate_count > 0 && !result.preview_id) {
        setError(t('data:governance.missing_preview_stale'));
      } else {
        setPreview(result);
      }
    } catch (e) {
      setError(formatFriendlySyncError(getErrorMessage(e), t, i18n?.language));
    } finally {
      setChecking(false);
    }
  };

  const exclusions = preview && t('data:governance.missing_exclusions', {
    existing: preview.skipped_existing,
    dependencies: preview.skipped_dependencies,
    ambiguous: preview.skipped_ambiguous,
  });
  return (
    <div className="space-y-2 border-t border-border/50 pt-3 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 basis-56">{t('data:governance.missing_hint')}</span>
        <DsButton variant="outline" size="sm" disabled={disabled || checking} onClick={() => void check()}>
          {checking ? t('data:governance.missing_checking') : t('data:governance.missing_check')}
        </DsButton>
      </div>
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
      {preview?.candidate_count === 0 && (
        <p role="status">{t('data:governance.missing_none')} {exclusions}</p>
      )}
      {preview && preview.candidate_count > 0 && (
        <DsAlertDialog
          open
          onOpenChange={(open) => { if (!open) setPreview(null); }}
          title={t('data:governance.missing_title', { count: preview.candidate_count })}
          description={t('data:governance.missing_description', {
            provider: target.provider,
            root: target.root || 'deep-student-sync',
          })}
          confirmText={t('data:governance.missing_confirm')}
          cancelText={t('common:actions.cancel')}
          confirmVariant="warning"
          disabled={disabled || !preview.preview_id}
          onConfirm={() => {
            if (!preview.preview_id || disabled) return;
            setPreview(null);
            void onConfirm(preview.preview_id);
          }}
        >
          <ul className="max-h-48 space-y-1 overflow-y-auto text-sm">
            {preview.tables.map(({ database_name, table_name, count }) => (
              <li key={`${database_name}/${table_name}`} className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 break-words" title={table_name}>
                  {getDatabaseDisplayName(database_name, t)} · {getSyncTableDisplayName(table_name, t)}
                </span>
                <span className="tabular-nums">{count}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{exclusions}</p>
        </DsAlertDialog>
      )}
    </div>
  );
}

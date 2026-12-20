import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, CircleNotch, ShieldCheck, WarningCircle, XCircle } from '@phosphor-icons/react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { DsButton } from '@/components/ui/DsButton';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import * as cloudApi from '@/utils/cloudStorageApi';
import {
  BAD_OBJECT_KINDS, MANIFEST_KINDS, isRecoverableBackup, type RecoverableBackup, type RepoCheckReport,
} from './types';

interface CloudRepoCheckCardProps {
  syncStatus: cloudApi.SyncStatus | null;
  deleting: boolean;
  repoChecking: boolean;
  uploading: boolean;
  downloading: boolean;
  connectionStatus: 'unknown' | 'connected' | 'failed';
  repoCheckError: string | null;
  repoCheckReport: RepoCheckReport | null;
  pendingRecovery: RecoverableBackup | null;
  setPendingRecovery: (problem: RecoverableBackup | null) => void;
  onRecover: () => Promise<void>;
  onRunRepoCheck: () => void;
}

export const CloudRepoCheckCard: React.FC<CloudRepoCheckCardProps> = ({
  syncStatus,
  deleting,
  repoChecking,
  uploading,
  downloading,
  connectionStatus,
  repoCheckError,
  repoCheckReport,
  pendingRecovery,
  setPendingRecovery,
  onRecover,
  onRunRepoCheck,
}) => {
  const { t } = useTranslation(['cloudStorage', 'common']);

  // A lost primary manifest can itself prevent the version list from loading.
  if (!syncStatus && connectionStatus !== 'connected') return null;
  const busy = deleting || repoChecking || uploading || downloading || connectionStatus !== 'connected';
  const selected = pendingRecovery && repoCheckReport?.problems.includes(pendingRecovery) ? pendingRecovery : null;

  return (
    <div className="border-t border-border/40 pt-4 space-y-3">
      <h4 className="font-medium">
        {t('cloudStorage:repoCheck.title')}
      </h4>
      <p className="text-xs text-muted-foreground leading-relaxed">
        {t('cloudStorage:repoCheck.description')}
      </p>
      <DsButton
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={onRunRepoCheck}
      >
        {repoChecking ? (
          <>
            <CircleNotch size={16} className="mr-2 animate-spin" />
            {t('cloudStorage:repoCheck.running')}
          </>
        ) : (
          <>
            <ShieldCheck size={16} className="mr-2" />
            {t('cloudStorage:repoCheck.run')}
          </>
        )}
      </DsButton>

      {repoCheckError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <WarningCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
          <p className="min-w-0 leading-relaxed break-words">
            {t('cloudStorage:repoCheck.failed')}: {repoCheckError}
          </p>
        </div>
      )}

      {repoCheckReport && (
        <div className="space-y-3 text-sm">
          {repoCheckReport.status === 'ok' && (
            <div className="flex items-start gap-2 rounded-lg border border-success/40 bg-success/10 p-3 text-foreground">
              <CheckCircle size={16} className="mt-0.5 shrink-0 text-success" aria-hidden />
              <p className="font-medium">{t('cloudStorage:repoCheck.statusOk')}</p>
            </div>
          )}
          {repoCheckReport.status === 'problemsFound' && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
              <XCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
              <p className="font-medium">
                {t('cloudStorage:repoCheck.statusProblems', { count: repoCheckReport.problems.length })}
              </p>
            </div>
          )}
          {repoCheckReport.status === 'incomplete' && (
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-warning">
              <WarningCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
              <p className="font-medium">{t('cloudStorage:repoCheck.statusIncomplete')}</p>
            </div>
          )}

          <p className="text-xs text-muted-foreground">
            {t('cloudStorage:repoCheck.summary', {
              versions: repoCheckReport.versionsReferenced,
              objects: repoCheckReport.objectsChecked,
              bytes: cloudApi.formatFileSize(repoCheckReport.bytesVerified),
            })}
            {' • '}
            {t('cloudStorage:repoCheck.checkedAt')}: {cloudApi.formatTimestamp(repoCheckReport.checkedAt)}
          </p>
          {repoCheckReport.encryptionMarkerPresent && (
            <p className="text-xs text-muted-foreground">{t('cloudStorage:repoCheck.encryptedRepo')}</p>
          )}
          {repoCheckReport.listingTruncated && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              {t('cloudStorage:repoCheck.truncatedNotice')}
            </div>
          )}
          {repoCheckReport.orphanObjects > 0 && (
            <p className="text-xs text-muted-foreground">
              {t('cloudStorage:repoCheck.orphanCount', { count: repoCheckReport.orphanObjects })}
            </p>
          )}

          {repoCheckReport.problems.length > 0 && (
            <div className="space-y-2">
              <h5 className="text-sm font-medium">{t('cloudStorage:repoCheck.problemsTitle')}</h5>
              {repoCheckReport.problemsTruncated && (
                <p className="text-xs text-muted-foreground">
                  {t('cloudStorage:repoCheck.problemsTruncated', { count: repoCheckReport.problems.length })}
                </p>
              )}
              <ScrollArea className="max-h-64" viewportClassName="max-h-[inherit] pr-1">
                <div className="space-y-2">
                  {repoCheckReport.problems.map((problem, index) => (
                    <div
                      key={`${problem.kind}-${problem.objectKey ?? ''}-${index}`}
                      className="rounded-md border border-destructive/30 bg-destructive/5 p-2 text-xs"
                    >
                      <div className="font-medium break-all text-destructive">
                        {t(`cloudStorage:repoCheck.problemKind.${problem.kind}`, {
                          defaultValue: problem.kind,
                        })}
                        {problem.versionId && (
                          <span className="ml-1 font-normal text-muted-foreground">
                            ({problem.versionId})
                          </span>
                        )}
                      </div>
                      {problem.objectKey && (
                        <div id={`cloud-check-object-${index}`} className="mt-0.5 break-all font-mono text-muted-foreground">
                          {problem.objectKey}
                        </div>
                      )}
                      <div className="mt-0.5 break-words leading-relaxed text-muted-foreground">{problem.detail}</div>
                      {isRecoverableBackup(problem) && (
                        <DsButton
                          size="sm"
                          variant="outline"
                          className="mt-2"
                          aria-describedby={`cloud-check-object-${index}`}
                          disabled={busy}
                          onClick={() => setPendingRecovery(problem)}
                        >
                          {t('cloudStorage:repoCheck.recover')}
                        </DsButton>
                      )}
                    </div>
                  ))}
                </div>
              </ScrollArea>
            </div>
          )}

          {repoCheckReport.status !== 'ok' && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
              <h5 className="text-sm font-medium">{t('cloudStorage:repoCheck.guidance.title')}</h5>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t('cloudStorage:repoCheck.guidance.readOnly')}
              </p>
              {repoCheckReport.problems.some((p) => BAD_OBJECT_KINDS.has(p.kind)) && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('cloudStorage:repoCheck.guidance.badObject')}
                </p>
              )}
              {repoCheckReport.orphanObjects > 0 && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('cloudStorage:repoCheck.guidance.orphan')}
                </p>
              )}
              {repoCheckReport.problems.some((p) => MANIFEST_KINDS.has(p.kind)) && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('cloudStorage:repoCheck.guidance.manifest')}
                </p>
              )}
              {(repoCheckReport.listingTruncated
                || repoCheckReport.problems.some((p) => p.kind === 'objectReadFailed')) && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('cloudStorage:repoCheck.guidance.incomplete')}
                </p>
              )}
            </div>
          )}
        </div>
      )}
      <DsAlertDialog
        open={!!selected}
        onOpenChange={open => { if (!open) setPendingRecovery(null); }}
        title={t('cloudStorage:repoCheck.recoverTitle')}
        description={t('cloudStorage:repoCheck.recoverHint')}
        confirmText={t('cloudStorage:repoCheck.recover')}
        confirmVariant="primary"
        cancelText={t('common:actions.cancel')}
        disabled={busy || !selected}
        onConfirm={onRecover}
      >
        {selected && (
          <div className="space-y-2 text-sm">
            <p className="break-all font-mono text-xs">{selected.objectKey}</p>
            <p className={selected.kind === 'orphanObject' ? 'font-medium text-foreground' : 'text-muted-foreground'}>
              {t(selected.kind === 'orphanObject'
                ? 'cloudStorage:repoCheck.noChecksumHint' : 'cloudStorage:repoCheck.hasChecksumHint')}
            </p>
          </div>
        )}
      </DsAlertDialog>
    </div>
  );
};

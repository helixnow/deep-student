import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, CircleNotch, ShieldCheck, WarningCircle, XCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Label } from '@/components/ui/shad/Label';
import type * as cloudApi from '@/utils/cloudStorageApi';
import { ApiKeyField } from '../ApiKeyField';

interface EncryptionAndPhaseSectionProps {
  accessIssue?: 'stale' | 'interrupted' | null;
  credentialState: 'checking' | 'ready' | 'unavailable';
  credentialStatus: cloudApi.CloudStorageCredentialStatus;
  encryptionPassword: string;
  setEncryptionPassword: (value: string) => void;
  showEncryptionPwd: boolean;
  setShowEncryptionPwd: (show: boolean) => void;
  onOpenDisableEncryptionConfirm: () => void;
  validationErrors: string[];
  connectionStatus: 'unknown' | 'connected' | 'failed';
  draftTestError: string | null;
  hasSavedConfig: boolean;
  sameAccount: boolean;
  testing: boolean;
  saving: boolean;
  configPhase: 'draft' | 'published';
  configValid: boolean;
  disabledValidationReasons: string[];
  onTestConnection: () => void;
  onSaveConfig: () => void;
  onOpenClearConfirm: () => void;
}

export const EncryptionAndPhaseSection: React.FC<EncryptionAndPhaseSectionProps> = ({
  accessIssue,
  credentialState,
  credentialStatus,
  encryptionPassword,
  setEncryptionPassword,
  showEncryptionPwd,
  setShowEncryptionPwd,
  onOpenDisableEncryptionConfirm,
  validationErrors,
  connectionStatus,
  draftTestError,
  hasSavedConfig,
  sameAccount,
  testing,
  saving,
  configPhase,
  configValid,
  disabledValidationReasons,
  onTestConnection,
  onSaveConfig,
  onOpenClearConfirm,
}) => {
  const { t, i18n } = useTranslation(['cloudStorage', 'common']);
  const storedKey = credentialState === 'ready' && credentialStatus.encryptionPasswordConfigured;
  const unboundKey = storedKey && !hasSavedConfig;
  const reusingKey = storedKey && !encryptionPassword.trim();

  return (
    <>
      <div className="space-y-2 border-t border-border/40 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <WarningCircle size={16} className="text-warning shrink-0" />
          <Label htmlFor="cloud-encryption-password" className="font-medium">
            {t('cloudStorage:encryption.title')}
          </Label>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${
              storedKey && hasSavedConfig
                ? 'border-success/40 bg-success/10 text-success'
                : 'border-border bg-muted/40 text-muted-foreground'
            }`}
          >
            {credentialState === 'checking' ? (
              <CircleNotch className="animate-spin motion-reduce:animate-none" size={12} aria-hidden />
            ) : credentialState === 'unavailable' || unboundKey ? (
              <WarningCircle size={12} aria-hidden />
            ) : credentialStatus.encryptionPasswordConfigured ? (
              <CheckCircle size={12} aria-hidden />
            ) : (
              <XCircle size={12} aria-hidden />
            )}
            {credentialState === 'checking'
              ? t('cloudStorage:encryption.statusChecking')
              : credentialState === 'unavailable'
                ? t('cloudStorage:encryption.statusUnavailable')
                : unboundKey
                  ? t('cloudStorage:encryption.statusUnbound')
                  : storedKey
                    ? t('cloudStorage:encryption.statusConfigured')
                    : t('cloudStorage:encryption.statusNotConfigured')}
          </span>
        </div>
        <ApiKeyField
          id="cloud-encryption-password"
          name="cloud_e2ee_backup_password"
          autoComplete="new-password"
          placeholder={
            unboundKey
              ? t('cloudStorage:encryption.placeholderUnbound')
              : storedKey
                ? t('cloudStorage:encryption.placeholderConfigured')
                : t('cloudStorage:encryption.placeholderUnset')
          }
          value={encryptionPassword}
          onChange={(e) => setEncryptionPassword(e.target.value)}
          revealed={showEncryptionPwd}
          canReveal={encryptionPassword.trim().length > 0}
          onToggle={() => setShowEncryptionPwd(!showEncryptionPwd)}
          showLabel={t('common:securePassword.showPassword')}
          hideLabel={t('common:securePassword.hidePassword')}
        />
        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('cloudStorage:encryption.description')}{' '}
          <span className="text-destructive font-medium">{t('cloudStorage:encryption.warning')}</span>
        </p>
        {(unboundKey || (reusingKey && !sameAccount)) && (
          <p role="status" className="text-xs text-warning leading-relaxed">
            {unboundKey
              ? t('cloudStorage:errors.encryptionAccountRequired')
              : t('cloudStorage:encryption.changedAccount')}
          </p>
        )}
        {storedKey && (
          <DsButton
            size="sm"
            variant="outline"
            className="border-destructive/40 text-destructive hover:bg-destructive/10"
            onClick={onOpenDisableEncryptionConfirm}
          >
            {t('cloudStorage:encryption.disableAction')}
          </DsButton>
        )}
      </div>

      {validationErrors.length > 0 && (
        <div
          role="alert"
          data-testid="cloud-validation-errors"
          className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          {validationErrors.map((msg, idx) => (
            <div key={idx} className="flex items-start gap-2">
              <WarningCircle size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{msg}</span>
            </div>
          ))}
        </div>
      )}

      {connectionStatus === 'failed' && draftTestError && (
        <div
          role="alert"
          data-testid="cloud-draft-test-error-banner"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          <XCircle size={15} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 break-words">
            <span className="font-medium">
              {hasSavedConfig
                ? t('cloudStorage:phase.draftTestFailed')
                : t('cloudStorage:phase.unsavedTestFailed')}
            </span>
            <span>{`${i18n?.language?.startsWith('en') ? ': ' : '：'}${draftTestError}`}</span>
          </div>
        </div>
      )}

      {!accessIssue && (testing || configPhase === 'published' || connectionStatus !== 'unknown' || configValid) && (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="cloud-config-phase">
          {testing ? (
            <>
              <CircleNotch size={14} className="animate-spin" />
              <span>{t('cloudStorage:phase.testing')}</span>
            </>
          ) : configPhase === 'published' ? (
            <>
              <ShieldCheck size={14} className="text-success" />
              <span>{t('cloudStorage:phase.published')}</span>
            </>
          ) : connectionStatus === 'connected' ? (
            <>
              <CheckCircle size={14} className="text-warning" />
              <span>{t('cloudStorage:phase.draftTested')}</span>
            </>
          ) : connectionStatus === 'failed' ? (
            <>
              <XCircle size={14} className="text-destructive" />
              <span>
                {hasSavedConfig ? (
                  <>
                    {t('cloudStorage:phase.draftTestFailed')}
                    {draftTestError
                      ? `${i18n?.language?.startsWith('en') ? ': ' : '：'}${draftTestError}`
                      : ''}
                  </>
                ) : draftTestError ? (
                  t('cloudStorage:phase.unsavedTestFailedWithReason', { reason: draftTestError })
                ) : (
                  t('cloudStorage:phase.unsavedTestFailed')
                )}
              </span>
            </>
          ) : (
            <>
              <WarningCircle size={14} className="text-warning" />
              <span>{t('cloudStorage:phase.draftUntested')}</span>
            </>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2 max-md:justify-end">
        <DsButton
          variant="outline"
          onClick={onTestConnection}
          disabled={testing || !configValid}
        >
          {testing ? (
            <>
              <CircleNotch size={16} className="mr-2 animate-spin motion-reduce:animate-none" />
              {t('cloudStorage:actions.testing')}
            </>
          ) : (
            <>
              {connectionStatus === 'connected' && <CheckCircle size={16} className="mr-2 text-success" />}
              {connectionStatus === 'failed' && <XCircle size={16} className="mr-2 text-destructive" />}
              {t('cloudStorage:actions.testConnection')}
            </>
          )}
        </DsButton>
        <DsButton variant="primary" onClick={onSaveConfig} disabled={saving || !configValid || (unboundKey && reusingKey)}>
          {saving && <CircleNotch size={16} className="mr-2 animate-spin motion-reduce:animate-none" />}
          {t('cloudStorage:actions.save')}
        </DsButton>
        <DsButton variant="outline" className="!text-destructive" onClick={onOpenClearConfirm} disabled={saving || accessIssue === 'stale' || credentialState === 'checking'}>
          {t('cloudStorage:actions.clearConfig')}
        </DsButton>
      </div>

      {credentialState === 'ready' && !configValid && disabledValidationReasons.length > 0 && (
        <div
          role="status"
          data-testid="cloud-config-disabled-reasons"
          className="rounded-lg border border-border/50 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">
            {t('cloudStorage:validation.disabledReasonsTitle')}
          </span>{' '}
          <span>{disabledValidationReasons.join(' · ')}</span>
        </div>
      )}
    </>
  );
};

/**
 * 云存储配置面板（壳层组件）
 *
 * 支持 WebDAV，按当前平台的能力显示 S3 兼容存储与实验性 FTP。
 * 逻辑与子视图已拆分为 `./cloud-sync/` 模块。
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WarningCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { GroupTitle } from './settingsTabPrimitives';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { DATA_GOVERNANCE_EVENTS, notifyLocalDataChange } from '@/events/dataGovernance';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import * as cloudApi from '@/utils/cloudStorageApi';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { createFailedSyncProgress, useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  localizeCloudStorageError,
  notifyErrorDeduped,
} from './data-governance/localizeCloudError';
import { isSyncCancellation } from './cloud-sync/syncOutcome';
import { useManualSyncPreflight, confirmManualSync } from './cloud-sync/syncRetry';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { DevicePairingSection } from './DevicePairingSection';
import { CloudConfirmDialogs } from './cloud-sync/CloudConfirmDialogs';
import { CloudRepoCheckCard } from './cloud-sync/CloudRepoCheckCard';
import { EncryptionAndPhaseSection } from './cloud-sync/EncryptionAndPhaseSection';
import { ProviderConfigTabs } from './cloud-sync/ProviderConfigTabs';
import { SyncStatusAndHistoryCard } from './cloud-sync/SyncStatusAndHistoryCard';
import type { CloudStorageSectionProps, SyncOpProgress } from './cloud-sync/types';
import { useCloudBackupRestore } from './cloud-sync/useCloudBackupRestore';
import { CLOUD_STORAGE_SOURCE, useCloudConfigController } from './cloud-sync/useCloudConfigController';

export type { CloudStorageSectionProps } from './cloud-sync/types';

export const CloudStorageSection: React.FC<CloudStorageSectionProps> = ({
  isDialog = false,
  onConfigChanged,
  latestIncrementalSyncAt = null,
}) => {
  const { t, i18n } = useTranslation(['cloudStorage', 'common', 'data', 'sync']);
  const [pairingRevision, setPairingRevision] = useState(0);
  const [discardDraftOpen, setDiscardDraftOpen] = useState(false);
  const [opProgress, setOpProgress] = useState<SyncOpProgress | null>(null);
  const onPairingApplied = () => {
    onConfigChanged?.();
  };

  useEffect(() => {
    void useGlobalSyncStore?.getState?.()?.hydrateSyncStrategy?.();
  }, []);

  useEventRegistry(
    [
      {
        target: 'window',
        type: DATA_GOVERNANCE_EVENTS.CLOUD_CONFIG_CHANGED,
        listener: (event: Event) => {
          const detail = (event as CustomEvent<{ source?: string }>).detail;
          if (detail?.source === CLOUD_STORAGE_SOURCE) return;
          setPairingRevision((value) => value + 1);
        },
      },
    ],
    [],
  );

  const beginManualSync = useManualSyncPreflight('cloud-pairing');
  const handlePairingRunSync = useCallback(
    async (
      direction: 'initialize_empty' | 'download' | 'bidirectional',
      confirmedTarget?: cloudApi.SafeCloudStorageConfig,
    ): Promise<boolean> => {
      const { strategySave } = useGlobalSyncStore.getState();
      if (strategySave === 'saving' || useGlobalSyncStore.getState().refreshStrategyReview()) {
        showGlobalNotification('warning', t(strategySave === 'saving' ? 'common:saving' : 'data:governance.sync_strategy_review'));
        return false;
      }
      const preflight = beginManualSync();
      if (!preflight) {
        showGlobalNotification('warning', t('data:governance.sync_already_running'));
        return false;
      }
      let finalProgress: ReturnType<typeof createFailedSyncProgress> | null = null;
      try {
        const resolved = await preflight.wait(cloudApi.resolveCloudStorageConfig());
        if (!resolved) {
          showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
          return false;
        }
        if ((direction === 'initialize_empty' || confirmedTarget) && (
          !confirmedTarget || useGlobalSyncStore.getState().hasUnsavedCloudDraft ||
          !cloudApi.matchesCloudDestination(resolved, confirmedTarget)
        )) throw new Error(t('data:governance.initialize_target_changed'));
        if (direction !== 'initialize_empty') {
          const gap = await preflight.wait(DataGovernanceApi.detectPruneGap(resolved));
          if (typeof gap?.has_gap !== 'boolean') throw new Error(t('data:governance.sync_failed'));
          if (gap.has_gap) {
            throw new Error(
              gap.gap_details
                ?? t('data:governance.sync_prune_gap_warning', {
                  since: gap.since_version,
                  minAvail: gap.min_available_version ?? 0,
                }),
            );
          }
        }
        const strategy = await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy());
        const result = await DataGovernanceApi.runSyncWithProgress(direction, resolved, strategy, undefined,
          confirmManualSync(resolved, t('data:governance.sync_settings_changed'),
            () => !useSystemStatusStore.getState().maintenanceMode, preflight));
        if (!result.success && isSyncCancellation(result.error_message)) {
          showGlobalNotification('info', t('data:governance.sync_cancelled'));
          return false;
        }
        if (!result.success || result.error_message || (result.skipped_changes ?? 0) > 0 || (result.conflicts_detected ?? 0) > 0) {
          const rawErr =
            result.error_message || t('sync:messages.syncFailed', { defaultValue: '同步失败' });
          const localized = localizeCloudStorageError(rawErr, t, i18n?.language);
          finalProgress = createFailedSyncProgress(
            useGlobalSyncStore.getState().progress,
            localized,
          );
          notifyErrorDeduped('error', localized);
          return false;
        }
        notifyLocalDataChange();
        return true;
      } catch (e: unknown) {
        if (preflight.signal.aborted || isSyncCancellation(e instanceof Error ? e.message : String(e))) {
          showGlobalNotification('info', t('data:governance.sync_cancelled'));
          return false;
        }
        const localized = localizeCloudStorageError(e, t, i18n?.language);
        finalProgress = createFailedSyncProgress(useGlobalSyncStore.getState().progress, localized);
        notifyErrorDeduped('error', localized);
        return false;
      } finally {
        useGlobalSyncStore.getState().endSync(finalProgress);
      }
    },
    [beginManualSync, i18n?.language, t],
  );

  const cfg = useCloudConfigController({
    t,
    language: i18n?.language,
    pairingRevision,
    onConfigChanged,
    setOpProgress,
  });

  const backup = useCloudBackupRestore({
    t,
    pairingRevision,
    getConfigRevision: cfg.getConfigRevision,
    historyState: cfg.historyState,
    hasSavedConfig: cfg.hasSavedConfig,
    configPhase: cfg.configPhase,
    connectionStatus: cfg.connectionStatus,
    encryptionPassword: cfg.encryptionPassword,
    encryptionPasswordConfigured: cfg.credentialStatus.encryptionPasswordConfigured,
    credentialGeneration: cfg.credentialStatus.generation,
    syncStatus: cfg.syncStatus,
    versions: cfg.versions,
    latestIncrementalSyncAt,
    buildConfig: () => cfg.buildConfig(),
    localizeCloudError: cfg.localizeCloudError,
    onAccessError: cfg.handleAccessError,
    accessPaused: Boolean(cfg.accessIssue),
    refreshStatus: cfg.refreshStatus,
    opProgress,
    setOpProgress,
  });

  const reloadConfig = () => {
    setDiscardDraftOpen(false);
    cfg.resetForm();
    setPairingRevision(value => value + 1);
  };
  const configValid = cfg.isConfigValid();
  const hasExistingRemoteDataset =
    Boolean(cfg.syncStatus && (cfg.syncStatus.cloudVersionCount > 0 || cfg.syncStatus.latestVersion))
    || cfg.versions.length > 0
    || cfg.remoteSyncObjectsPresent;
  const showFirstConnectRemoteNotice = Boolean(
    cfg.hasSavedConfig
    && cfg.configPhase === 'published'
    && hasExistingRemoteDataset
    && backup.localSyncOverview
    && backup.localSyncOverview.pendingChanges > 0
    && backup.localSyncOverview.hasNeverSynced
    && !backup.effectiveDeviceLastSyncTime,
  );
  const pendingRestoreVersion = cloudApi.findCloudBackupVersion(
    backup.pendingRestoreVersionId,
    cfg.versions,
    cfg.syncStatus?.latestVersion,
  );

  const content = (
    <div className={isDialog ? '[container-type:inline-size] space-y-4' : '[container-type:inline-size] space-y-6'}>
      {cfg.secureStoreIssue && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm text-warning"
        >
          <WarningCircle size={18} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="font-medium">{t('cloudStorage:messages.secureStoreIssueTitle')}</p>
            <p className="mt-0.5 text-xs leading-relaxed">{cfg.secureStoreIssue}</p>
          </div>
        </div>
      )}
      {cfg.persistedInsecureRisk && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <WarningCircle size={18} className="mt-0.5 shrink-0" aria-hidden />
          <p className="leading-relaxed">{cfg.persistedInsecureRiskMessage}</p>
        </div>
      )}
      {showFirstConnectRemoteNotice && backup.localSyncOverview && (
        <div
          role="status"
          data-testid="cloud-first-connect-remote-notice"
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
        >
          <WarningCircle size={18} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="font-medium">
              {t('sync:firstConnect.remoteDatasetNoticeTitle', {
                defaultValue: '检测到云端已有历史数据（本机尚未完成首次同步）',
              })}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed">
              {t('sync:firstConnect.remoteDatasetNoticeDesc', {
                pending: backup.localSyncOverview.pendingChanges,
                defaultValue: `当前工作区有 ${backup.localSyncOverview.pendingChanges} 条本地待同步变更，同时所连接的云端目录已存在历史数据。建议先在「同步」页确认合并策略（保留最新、保留本地或使用云端）或先做一次本地备份，避免首次同步时意外覆盖数据。`,
              })}
            </p>
          </div>
        </div>
      )}

      {(cfg.accessIssue || cfg.needsCredentialReview) && (
        <div
          role="alert"
          data-testid="cloud-access-issue"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm"
        >
          <WarningCircle size={18} className="shrink-0 text-warning" aria-hidden />
          <p className="min-w-0 flex-1 basis-56 leading-relaxed">
            {cfg.accessIssue === 'interrupted'
              ? t('cloudStorage:errors.publicationIncomplete')
              : cfg.accessIssue === 'stale'
                ? t('cloudStorage:messages.reloadRequired')
                : t('cloudStorage:errors.credentialTargetChanged')}
          </p>
          {cfg.accessIssue && (
            <DsButton
              variant="outline" size="sm"
              onClick={() => cfg.hasUserEdited ? setDiscardDraftOpen(true) : reloadConfig()}
            >
              {t('cloudStorage:actions.reloadConfig')}
            </DsButton>
          )}
        </div>
      )}
      <ProviderConfigTabs
        provider={cfg.provider}
        setProvider={cfg.setProvider}
        s3Enabled={cfg.s3Enabled}
        shouldShowFtpOption={cfg.shouldShowFtpOption}
        ftpDisabledOnMobile={cfg.ftpDisabledOnMobile}
        webdavConfig={cfg.webdavConfig}
        setWebdavConfig={cfg.setWebdavConfig}
        s3Config={cfg.s3Config}
        setS3Config={cfg.setS3Config}
        ftpConfig={cfg.ftpConfig}
        setFtpConfig={cfg.setFtpConfig}
        root={cfg.root}
        setRoot={cfg.setRoot}
        showPassword={cfg.showPassword}
        setShowPassword={cfg.setShowPassword}
        showSecretKey={cfg.showSecretKey}
        setShowSecretKey={cfg.setShowSecretKey}
        showFtpPassword={cfg.showFtpPassword}
        setShowFtpPassword={cfg.setShowFtpPassword}
      />

      <EncryptionAndPhaseSection
        accessIssue={cfg.accessIssue}
        credentialState={cfg.accessIssue ? 'unavailable' : cfg.credentialState}
        credentialStatus={cfg.credentialStatus}
        encryptionPassword={cfg.encryptionPassword}
        setEncryptionPassword={cfg.setEncryptionPassword}
        showEncryptionPwd={cfg.showEncryptionPwd}
        setShowEncryptionPwd={cfg.setShowEncryptionPwd}
        onOpenDisableEncryptionConfirm={() => cfg.setDisableEncryptionConfirmOpen(true)}
        validationErrors={cfg.validationErrors}
        connectionStatus={cfg.connectionStatus}
        draftTestError={cfg.draftTestError}
        hasSavedConfig={cfg.hasSavedConfig}
        sameAccount={cfg.sameAccount}
        testing={cfg.testing}
        saving={cfg.saving}
        configPhase={cfg.configPhase}
        configValid={configValid && cfg.credentialState !== 'checking'}
        disabledValidationReasons={cfg.disabledValidationReasons}
        onTestConnection={() => void cfg.testConnection()}
        onSaveConfig={() => void cfg.saveConfig()}
        onOpenClearConfirm={() => cfg.setClearConfirmOpen(true)}
      />

      <SyncStatusAndHistoryCard
        credentialState={cfg.accessIssue ? 'unavailable' : cfg.credentialState}
        historyErrorCode={cfg.historyErrorCode}
        syncStatus={cfg.syncStatus}
        effectiveDeviceLastSyncTime={backup.effectiveDeviceLastSyncTime}
        downloading={backup.downloading}
        uploading={backup.uploading}
        restoreVersionId={backup.restoreVersionId}
        opProgress={opProgress}
        setOpProgress={setOpProgress}
        retryFailedOperation={backup.retryFailedOperation}
        requestBackupAndUpload={backup.requestBackupAndUpload}
        openRestoreConfirm={backup.openRestoreConfirm}
        showHistory={backup.showHistory}
        setShowHistory={backup.setShowHistory}
        versions={cfg.versions}
        historyState={cfg.historyState}
        historyRoot={cfg.root}
        retryHistory={() => void cfg.refreshStatus()}
        currentDeviceId={backup.currentDeviceId}
        deletingVersionId={backup.deletingVersionId}
        confirmingDeleteVersionId={backup.confirmingDeleteVersionId}
        setConfirmingDeleteVersionId={backup.setConfirmingDeleteVersionId}
        setPendingDeleteVersionId={backup.setPendingDeleteVersionId}
        openDeleteConfirm={backup.openDeleteConfirm}
        handleDeleteVersion={backup.handleDeleteVersion}
      />

      {backup.unremovedVersions.length > 0 && (
        <p className="text-sm break-words text-foreground" role="alert">
          {t('cloudStorage:messages.unremovedVersion', {
            version: backup.unremovedVersions.join(i18n?.language?.startsWith('zh') ? '、' : ', '),
          })}
        </p>
      )}
      <CloudRepoCheckCard
        syncStatus={cfg.syncStatus}
        deleting={backup.deletingVersionId !== null}
        repoChecking={backup.repoChecking}
        uploading={backup.uploading}
        downloading={backup.downloading}
        connectionStatus={cfg.connectionStatus}
        repoCheckError={backup.repoCheckError}
        repoCheckReport={backup.repoCheckReport}
        pendingRecovery={backup.pendingRecovery}
        setPendingRecovery={backup.setPendingRecovery}
        onRecover={backup.handleRecover}
        onRunRepoCheck={() => void backup.handleRepoCheck()}
      />
    </div>
  );

  const dialogs = (
    <>
      <DsAlertDialog
        open={discardDraftOpen}
        onOpenChange={setDiscardDraftOpen}
        title={t('cloudStorage:messages.discardDraftTitle')}
        description={t('cloudStorage:messages.discardDraftDescription')}
        confirmText={t('cloudStorage:actions.discardAndReload')}
        cancelText={t('cloudStorage:actions.keepDraft')}
        confirmVariant="warning"
        onConfirm={reloadConfig}
      />
      <CloudConfirmDialogs
        historyRoot={cfg.root}
        pendingDeleteVersion={cfg.versions.find(item => item.id === backup.pendingDeleteVersionId)}
        uploadConfirmOpen={backup.uploadConfirmOpen}
        encryptedUpload={cfg.credentialStatus.encryptionPasswordConfigured || Boolean(cfg.encryptionPassword.trim())}
        setUploadConfirmOpen={backup.setUploadConfirmOpen}
        uploading={backup.uploading}
        handleBackupAndUpload={backup.handleBackupAndUpload}
        restoreConfirmOpen={backup.restoreConfirmOpen}
        downloadAction={backup.downloadAction}
        setRestoreConfirmOpen={backup.setRestoreConfirmOpen}
        pendingRestoreVersionId={backup.pendingRestoreVersionId}
        pendingRestoreVersion={pendingRestoreVersion}
        handleRestore={backup.handleRestore}
        clearConfirmOpen={cfg.clearConfirmOpen}
        setClearConfirmOpen={cfg.setClearConfirmOpen}
        clearConfig={cfg.clearConfig}
        disableEncryptionConfirmOpen={cfg.disableEncryptionConfirmOpen}
        setDisableEncryptionConfirmOpen={cfg.setDisableEncryptionConfirmOpen}
        disableEncryption={cfg.disableEncryption}
        deleteConfirmOpen={backup.deleteConfirmOpen}
        setDeleteConfirmOpen={backup.setDeleteConfirmOpen}
        handleDeleteVersion={backup.handleDeleteVersion}
        showInsecureFtpWarning={cfg.showInsecureFtpWarning}
        setShowInsecureFtpWarning={cfg.setShowInsecureFtpWarning}
        handleConfirmInsecureFtpSave={cfg.handleConfirmInsecureFtpSave}
        showInsecureWebdavWarning={cfg.showInsecureWebdavWarning}
        setShowInsecureWebdavWarning={cfg.setShowInsecureWebdavWarning}
        handleConfirmInsecureWebdavSave={cfg.handleConfirmInsecureWebdavSave}
        showInsecureS3Warning={cfg.showInsecureS3Warning}
        setShowInsecureS3Warning={cfg.setShowInsecureS3Warning}
        handleConfirmInsecureS3Save={cfg.handleConfirmInsecureS3Save}
        shortPasswordConfirm={cfg.shortPasswordConfirm}
        setShortPasswordConfirm={cfg.setShortPasswordConfirm}
        doSaveConfig={cfg.doSaveConfig}
        doTestConnection={cfg.doTestConnection}
      />
    </>
  );

  if (isDialog) {
    return (
      <>
        <div className="space-y-3">
          <GroupTitle
            title={t('cloudStorage:title')}
            description={t('cloudStorage:description')}
          />
          {content}
        </div>
        {dialogs}
      </>
    );
  }

  return (
    <>
      <div className="space-y-8 mb-6">
        <section className="min-w-0">
          <GroupTitle
            title={t('cloudStorage:title')}
            description={t('cloudStorage:description')}
          />
          <div className="rounded-2xl bg-muted p-4">
            {content}
          </div>
        </section>
        <DevicePairingSection
          onApplied={onPairingApplied}
          cloudConfigured={cfg.hasSavedConfig}
          onRunSync={handlePairingRunSync}
        />
      </div>
      {dialogs}
    </>
  );
};

export default CloudStorageSection;

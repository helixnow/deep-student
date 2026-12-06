/**
 * 云存储配置面板（壳层组件）
 *
 * 支持 WebDAV；桌面端还支持 S3 兼容存储与实验性 FTP。Android 仅 WebDAV。
 * 逻辑与子视图已拆分为 `./cloud-sync/` 模块。
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WarningCircle } from '@phosphor-icons/react';
import { GroupTitle } from './settingsTabPrimitives';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import * as cloudApi from '@/utils/cloudStorageApi';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { createFailedSyncProgress, useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  localizeCloudStorageError,
  notifyErrorDeduped,
} from './data-governance/localizeCloudError';
import { DevicePairingSection } from './DevicePairingSection';
import { CloudConfirmDialogs } from './cloud-sync/CloudConfirmDialogs';
import { CloudRepoCheckCard } from './cloud-sync/CloudRepoCheckCard';
import { EncryptionAndPhaseSection } from './cloud-sync/EncryptionAndPhaseSection';
import { ProviderConfigTabs } from './cloud-sync/ProviderConfigTabs';
import { SyncStatusAndHistoryCard } from './cloud-sync/SyncStatusAndHistoryCard';
import type { CloudStorageSectionProps, SyncOpProgress } from './cloud-sync/types';
import { useCloudBackupRestore } from './cloud-sync/useCloudBackupRestore';
import { useCloudConfigController } from './cloud-sync/useCloudConfigController';

export type { CloudStorageSectionProps } from './cloud-sync/types';

export const CloudStorageSection: React.FC<CloudStorageSectionProps> = ({
  isDialog = false,
  onConfigChanged,
  latestIncrementalSyncAt = null,
}) => {
  const { t, i18n } = useTranslation(['cloudStorage', 'common', 'data', 'sync']);
  const [pairingRevision, setPairingRevision] = useState(0);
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
        type: 'data-governance:cloud-config-changed',
        listener: (event: Event) => {
          const detail = (event as CustomEvent<{ source?: string }>).detail;
          if (detail?.source === 'cloud-storage-section') return;
          setPairingRevision((value) => value + 1);
        },
      },
    ],
    [],
  );

  const handlePairingRunSync = useCallback(
    async (direction: 'upload' | 'download' | 'bidirectional'): Promise<boolean> => {
      let acquiredSyncLock = false;
      let finalProgress: ReturnType<typeof createFailedSyncProgress> | null = null;
      try {
        const resolved = await cloudApi.resolveCloudStorageConfig();
        if (!resolved) {
          showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
          return false;
        }
        if (!useGlobalSyncStore.getState().beginSync('cloud-pairing')) {
          showGlobalNotification(
            'warning',
            t('data:governance.sync_already_running', { defaultValue: '已有同步任务正在运行' }),
          );
          return false;
        }
        acquiredSyncLock = true;
        if (direction !== 'upload' && typeof DataGovernanceApi?.detectPruneGap === 'function') {
          const gap = await DataGovernanceApi.detectPruneGap(resolved);
          if (gap?.has_gap) {
            throw new Error(
              gap.gap_details
                ?? t('data:governance.sync_prune_gap_warning', {
                  since: gap.since_version,
                  minAvail: gap.min_available_version ?? 0,
                }),
            );
          }
        }
        const strategy = useGlobalSyncStore?.getState?.()?.syncStrategy ?? 'keep_latest';
        const result = await DataGovernanceApi.runSyncWithProgress(direction, resolved, strategy);
        if (!result.success) {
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
        window.dispatchEvent(new CustomEvent('data-governance:local-change'));
        return true;
      } catch (e: unknown) {
        const localized = localizeCloudStorageError(e, t, i18n?.language);
        if (acquiredSyncLock) {
          finalProgress = createFailedSyncProgress(
            useGlobalSyncStore.getState().progress,
            localized,
          );
        }
        notifyErrorDeduped('error', localized);
        return false;
      } finally {
        if (acquiredSyncLock) {
          useGlobalSyncStore.getState().endSync(finalProgress);
        }
      }
    },
    [i18n?.language, t],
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
    hasSavedConfig: cfg.hasSavedConfig,
    configPhase: cfg.configPhase,
    connectionStatus: cfg.connectionStatus,
    encryptionPassword: cfg.encryptionPassword,
    encryptionPasswordConfigured: cfg.credentialStatus.encryptionPasswordConfigured,
    syncStatus: cfg.syncStatus,
    versions: cfg.versions,
    latestIncrementalSyncAt,
    buildConfig: () => cfg.buildConfig(),
    localizeCloudError: cfg.localizeCloudError,
    refreshStatus: cfg.refreshStatus,
    opProgress,
    setOpProgress,
  });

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
        testing={cfg.testing}
        saving={cfg.saving}
        configPhase={cfg.configPhase}
        configValid={configValid}
        disabledValidationReasons={cfg.disabledValidationReasons}
        onTestConnection={() => void cfg.testConnection()}
        onSaveConfig={() => void cfg.saveConfig()}
        onOpenClearConfirm={() => cfg.setClearConfirmOpen(true)}
      />

      <SyncStatusAndHistoryCard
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
        currentDeviceId={backup.currentDeviceId}
        confirmingDeleteVersionId={backup.confirmingDeleteVersionId}
        setConfirmingDeleteVersionId={backup.setConfirmingDeleteVersionId}
        setPendingDeleteVersionId={backup.setPendingDeleteVersionId}
        openDeleteConfirm={backup.openDeleteConfirm}
        handleDeleteVersion={backup.handleDeleteVersion}
      />

      <CloudRepoCheckCard
        syncStatus={cfg.syncStatus}
        repoChecking={backup.repoChecking}
        uploading={backup.uploading}
        downloading={backup.downloading}
        connectionStatus={cfg.connectionStatus}
        repoCheckError={backup.repoCheckError}
        repoCheckReport={backup.repoCheckReport}
        onRunRepoCheck={() => void backup.handleRepoCheck()}
      />
    </div>
  );

  const dialogs = (
    <CloudConfirmDialogs
      uploadConfirmOpen={backup.uploadConfirmOpen}
      setUploadConfirmOpen={backup.setUploadConfirmOpen}
      uploading={backup.uploading}
      handleBackupAndUpload={backup.handleBackupAndUpload}
      restoreConfirmOpen={backup.restoreConfirmOpen}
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

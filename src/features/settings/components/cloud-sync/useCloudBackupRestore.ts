import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import * as cloudApi from '@/utils/cloudStorageApi';
import { TauriAPI } from '@/utils/tauriApi';
import { DataGovernanceApi, type BackupJobSummary } from '@/api/dataGovernance';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import {
  CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS,
  notifyErrorDeduped,
} from '../data-governance/localizeCloudError';
import {
  isExplicitCloudEncryptionPasswordTooShort,
  runCloudRepoCheck,
  type RepoCheckReport,
  type SyncOpProgress,
} from './types';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

interface UseCloudBackupRestoreOptions {
  t: TFunction;
  hasSavedConfig: boolean;
  configPhase: 'draft' | 'published';
  connectionStatus: 'unknown' | 'connected' | 'failed';
  encryptionPassword: string;
  encryptionPasswordConfigured: boolean;
  syncStatus: cloudApi.SyncStatus | null;
  versions: cloudApi.BackupVersion[];
  latestIncrementalSyncAt: string | null;
  buildConfig: () => cloudApi.CloudStorageConfig;
  localizeCloudError: (error: unknown) => string;
  refreshStatus: () => Promise<void>;
  opProgress: SyncOpProgress | null;
  setOpProgress: React.Dispatch<React.SetStateAction<SyncOpProgress | null>>;
}

export function useCloudBackupRestore({
  t,
  hasSavedConfig,
  configPhase,
  connectionStatus,
  encryptionPassword,
  encryptionPasswordConfigured,
  syncStatus,
  versions,
  latestIncrementalSyncAt,
  buildConfig,
  localizeCloudError,
  refreshStatus,
  opProgress,
  setOpProgress,
}: UseCloudBackupRestoreOptions) {
  const { enterMaintenanceMode, requireMaintenanceRestart, exitMaintenanceMode } = useSystemStatusStore(
    useShallow((state) => ({
      enterMaintenanceMode: state.enterMaintenanceMode,
      requireMaintenanceRestart: state.requireMaintenanceRestart,
      exitMaintenanceMode: state.exitMaintenanceMode,
    })),
  );

  const [fallbackIncrementalSyncAt, setFallbackIncrementalSyncAt] = useState<string | null>(null);
  const [localSyncOverview, setLocalSyncOverview] = useState<{
    pendingChanges: number;
    hasNeverSynced: boolean;
  } | null>(null);
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadConfirmOpen, setUploadConfirmOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [restoreVersionId, setRestoreVersionId] = useState<string | null>(null);

  const [repoChecking, setRepoChecking] = useState(false);
  const [repoCheckReport, setRepoCheckReport] = useState<RepoCheckReport | null>(null);
  const [repoCheckError, setRepoCheckError] = useState<string | null>(null);

  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [pendingRestoreVersionId, setPendingRestoreVersionId] = useState<string | null>(null);

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [pendingDeleteVersionId, setPendingDeleteVersionId] = useState<string | null>(null);
  const [confirmingDeleteVersionId, setConfirmingDeleteVersionId] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmingDeleteVersionId) return;
    const timer = window.setTimeout(() => setConfirmingDeleteVersionId(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmingDeleteVersionId]);

  useEffect(() => {
    let active = true;
    void cloudApi.getDeviceId()
      .then(deviceId => {
        if (active) setCurrentDeviceId(deviceId);
      })
      .catch(error => {
        console.warn('[cloud-backup] failed to resolve current device id:', error);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const loadIncrementalSyncTimestamp = async () => {
      try {
        if (typeof DataGovernanceApi?.getSyncStatus !== 'function') return;
        const status = await DataGovernanceApi.getSyncStatus();
        if (!active || !status) return;
        const candidates = [
          status.last_sync_at,
          ...(status.databases ?? []).map((db) => db.last_sync_at),
        ];
        let bestStr: string | null = null;
        let bestMs = -Infinity;
        for (const raw of candidates) {
          if (!raw) continue;
          const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(raw.trim());
          const normalized = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : raw.trim();
          const ms = Date.parse(normalized);
          if (!Number.isNaN(ms) && ms > bestMs) {
            bestMs = ms;
            bestStr = sqliteUtc ? normalized : raw;
          }
        }
        setFallbackIncrementalSyncAt(bestStr);
        const totalPending = Number(status.total_pending_changes ?? 0);
        const totalSynced = Number(status.total_synced_changes ?? 0);
        setLocalSyncOverview({
          pendingChanges: Number.isFinite(totalPending) ? Math.max(0, totalPending) : 0,
          hasNeverSynced: totalSynced === 0 && !bestStr,
        });
      } catch {
        // Ignore when getSyncStatus is unavailable in isolated unit tests
      }
    };
    void loadIncrementalSyncTimestamp();
    const onLocalChange = () => {
      void loadIncrementalSyncTimestamp();
    };
    window.addEventListener('data-governance:local-change', onLocalChange);
    return () => {
      active = false;
      window.removeEventListener('data-governance:local-change', onLocalChange);
    };
  }, []);

  const effectiveDeviceLastSyncTime = useMemo(() => {
    const candidates = [
      syncStatus?.lastSyncTime,
      latestIncrementalSyncAt,
      fallbackIncrementalSyncAt,
    ];
    let bestStr: string | null = null;
    let bestMs = -Infinity;
    for (const raw of candidates) {
      if (!raw) continue;
      const sqliteUtc = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(raw.trim());
      const normalized = sqliteUtc ? `${sqliteUtc[1]}T${sqliteUtc[2]}Z` : raw.trim();
      const ms = Date.parse(normalized);
      if (!Number.isNaN(ms)) {
        if (ms > bestMs) {
          bestMs = ms;
          bestStr = sqliteUtc ? normalized : raw;
        }
      } else if (!bestStr) {
        bestStr = raw;
      }
    }
    return bestStr;
  }, [fallbackIncrementalSyncAt, latestIncrementalSyncAt, syncStatus?.lastSyncTime]);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    listen<{
      operation: 'upload' | 'download';
      stage: 'transferring' | 'done';
      stageLabel: string;
      bytesDone: number;
      bytesTotal: number;
      percent: number;
    }>('cloud-sync-progress', (event) => {
      const { operation, stage, bytesDone, bytesTotal } = event.payload;
      setOpProgress(prev => {
        if (!prev || prev.operation !== operation) return prev;
        if (stage === 'done') {
          return { ...prev, bytesDone: bytesTotal, bytesTotal, isTransferring: false };
        }
        return { ...prev, bytesDone, bytesTotal, isTransferring: true };
      });
    }).then(u => { unlisten = u; });
    return () => { unlisten?.(); };
  }, [setOpProgress]);

  const resolveBackupId = useCallback((job: BackupJobSummary | null): string | null => {
    const stats = job?.result?.stats as Record<string, unknown> | undefined;
    if (stats && typeof stats.backup_id === 'string' && stats.backup_id.trim().length > 0) {
      return stats.backup_id;
    }

    const outputPath = job?.result?.resolved_path || job?.result?.output_path;
    if (!outputPath) return null;
    const segments = outputPath.split(/[\\/]/).filter(Boolean);
    if (segments.length === 0) return null;
    const last = segments[segments.length - 1];
    return last.replace(/\.zip$/i, '') || null;
  }, []);

  const resolveExportZipPath = useCallback((job: BackupJobSummary | null): string | null => {
    const resolvedPath = job?.result?.resolved_path || job?.result?.output_path;
    return resolvedPath && resolvedPath.trim().length > 0 ? resolvedPath : null;
  }, []);

  const abortCtrlRef = useRef<AbortController | null>(null);
  const activeGovernanceJobRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      abortCtrlRef.current?.abort();
    };
  }, []);

  const waitForGovernanceJob = useCallback(async (
    jobId: string,
    kind: 'export' | 'import',
    inactivityTimeoutMs = 15 * 60 * 1000
  ): Promise<BackupJobSummary> => {
    abortCtrlRef.current?.abort();
    const ctrl = new AbortController();
    abortCtrlRef.current = ctrl;
    activeGovernanceJobRef.current = jobId;

    const startedAt = Date.now();
    const hardDeadlineMs = 24 * 60 * 60 * 1000;
    let lastActivityAt = startedAt;
    let lastSignature = '';
    try {
      while (
        Date.now() - lastActivityAt < inactivityTimeoutMs
        && Date.now() - startedAt < hardDeadlineMs
      ) {
        if (ctrl.signal.aborted) {
          throw new Error(`${kind} job polling cancelled (component unmounted)`);
        }

        const job = await DataGovernanceApi.getBackupJob(jobId);
        if (job) {
          const signature = `${job.status}|${job.phase}|${job.progress}|${job.message ?? ''}`;
          if (signature !== lastSignature) {
            lastSignature = signature;
            lastActivityAt = Date.now();
          }
          if (job.status === 'completed') {
            if (job.result?.success !== true) {
              throw new Error(
                job.result?.error ||
                job.result?.message ||
                job.message ||
                `${kind} task completed without a successful result`
              );
            }
            return job;
          }

          if (job.status === 'failed' || job.status === 'cancelled') {
            throw new Error(job.result?.error || job.message || `${kind} task failed`);
          }
        }

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 1000);
          ctrl.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }

      await DataGovernanceApi.cancelBackup(jobId).catch((error: unknown) => {
        console.warn('[cloud-backup] failed to cancel stalled job:', error);
      });
      throw new Error(
        Date.now() - startedAt >= hardDeadlineMs
          ? `backup job exceeded maximum runtime: ${kind} (24h)`
          : `backup job made no progress: ${kind} (${Math.floor(inactivityTimeoutMs / 1000)}s)`
      );
    } finally {
      if (activeGovernanceJobRef.current === jobId) {
        activeGovernanceJobRef.current = null;
      }
    }
  }, []);

  const setStage = useCallback((
    operation: 'upload' | 'download',
    stageIndex: number,
    stageTotal: number,
    stageLabel: string,
  ) => {
    setOpProgress({
      operation,
      stageIndex,
      stageTotal,
      stageLabel,
      bytesDone: 0,
      bytesTotal: 0,
      isTransferring: false,
      error: null,
    });
  }, [setOpProgress]);

  const resolveCloudZipEncryptionArgs = useCallback((): {
    encryptionPassword?: string;
    useStoredCloudEncryptionPassword?: boolean;
  } => {
    const explicit = encryptionPassword.trim();
    if (explicit) {
      return { encryptionPassword: explicit };
    }
    if (encryptionPasswordConfigured) {
      return { useStoredCloudEncryptionPassword: true };
    }
    return {};
  }, [encryptionPasswordConfigured, encryptionPassword]);

  const requestBackupAndUpload = useCallback(() => {
    if (!hasSavedConfig || configPhase !== 'published') {
      showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
      return;
    }
    if (connectionStatus === 'failed') {
      showGlobalNotification('warning', t('cloudStorage:errors.connectionFailed'));
      return;
    }
    if (isExplicitCloudEncryptionPasswordTooShort(encryptionPassword)) {
      showGlobalNotification(
        'error',
        t('cloudStorage:encryption.tooShort', { min: CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS }),
      );
      return;
    }
    setUploadConfirmOpen(true);
  }, [configPhase, connectionStatus, encryptionPassword, hasSavedConfig, t]);

  const handleBackupAndUpload = useCallback(async () => {
    if (!hasSavedConfig || configPhase !== 'published') {
      showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
      return;
    }
    if (connectionStatus === 'failed') {
      showGlobalNotification('warning', t('cloudStorage:errors.connectionFailed'));
      return;
    }
    if (isExplicitCloudEncryptionPasswordTooShort(encryptionPassword)) {
      showGlobalNotification(
        'error',
        t('cloudStorage:encryption.tooShort', { min: CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS }),
      );
      return;
    }
    setUploading(true);
    enterMaintenanceMode(t('cloudStorage:progress.maintenanceBackup'));
    setOpProgress({ operation: 'upload', stageIndex: 1, stageTotal: 4, stageLabel: t('cloudStorage:progress.backupDatabase'), bytesDone: 0, bytesTotal: 0, isTransferring: false, error: null });
    let uploadedArchiveSlotRestorable = true;
    try {
      let backupId: string;
      try {
        const backupJob = await DataGovernanceApi.backupTiered(
          ['core', 'important', 'rebuildable', 'large_assets'],
          undefined,
          undefined,
          true,
          Number.MAX_SAFE_INTEGER,
        );
        const backupSummary = await waitForGovernanceJob(backupJob.job_id, 'export');
        backupId = resolveBackupId(backupSummary) ?? '';
        if (!backupId) throw new Error('backup_id missing from backup result');
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.backupDatabaseFailed', { error: getErrorMessage(e) }));
      }

      setStage('upload', 2, 4, t('cloudStorage:progress.packageZip'));
      let zipPath: string;
      try {
        const zipArgs = resolveCloudZipEncryptionArgs();
        const zipExportJob = await DataGovernanceApi.exportZip(
          backupId,
          undefined,
          undefined,
          undefined,
          zipArgs.encryptionPassword,
          zipArgs.useStoredCloudEncryptionPassword,
        );
        const zipExportSummary = await waitForGovernanceJob(zipExportJob.job_id, 'export');
        zipPath = resolveExportZipPath(zipExportSummary) ?? '';
        if (!zipPath) throw new Error('zip export path missing from export result');
        uploadedArchiveSlotRestorable = cloudApi.isImportedArchiveSlotRestorable(
          zipExportSummary.result?.stats,
        );
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.packageZipFailed', { error: localizeCloudError(e) }));
      }

      setStage('upload', 3, 4, t('cloudStorage:progress.uploadCloud'));
      let result: cloudApi.UploadResult;
      try {
        const appVersion = await TauriAPI.getAppVersion();
        result = await cloudApi.uploadBackup(
          buildConfig(),
          zipPath,
          appVersion,
          undefined,
          uploadedArchiveSlotRestorable ? 'disaster_recovery' : 'partial_archive',
        );
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.uploadFileFailed', { error: localizeCloudError(e) }));
      }

      setStage('upload', 4, 4, t('cloudStorage:progress.refreshStatus'));
      await refreshStatus();

      setOpProgress(null);
      showGlobalNotification('success', t('cloudStorage:upload.successDetail', { version: result.version.id }));
      if (!uploadedArchiveSlotRestorable) {
        showGlobalNotification('warning', t('cloudStorage:upload.portableArchiveUploaded'));
      }
      if (result.prunedVersions.length > 0) {
        showGlobalNotification('info', t('cloudStorage:upload.pruned', { count: result.prunedVersions.length }));
      }
    } catch (e: unknown) {
      const msg = localizeCloudError(e);
      setOpProgress(prev => prev ? { ...prev, error: msg } : null);
      notifyErrorDeduped('error', msg);
    } finally {
      exitMaintenanceMode();
      setUploading(false);
    }
  }, [
    buildConfig,
    configPhase,
    connectionStatus,
    encryptionPassword,
    enterMaintenanceMode,
    exitMaintenanceMode,
    hasSavedConfig,
    localizeCloudError,
    refreshStatus,
    resolveBackupId,
    resolveCloudZipEncryptionArgs,
    resolveExportZipPath,
    setOpProgress,
    setStage,
    t,
    waitForGovernanceJob,
  ]);

  const openRestoreConfirm = useCallback((versionId: string) => {
    if (!hasSavedConfig || configPhase !== 'published') {
      showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
      return;
    }
    if (connectionStatus === 'failed') {
      showGlobalNotification('warning', t('cloudStorage:errors.connectionFailed'));
      return;
    }
    const version = cloudApi.findCloudBackupVersion(
      versionId,
      versions,
      syncStatus?.latestVersion,
    );
    if (cloudApi.isKnownPortableCloudBackup(version)) {
      showGlobalNotification('warning', t('cloudStorage:history.portableArchiveNotRestorable'));
      return;
    }
    setPendingRestoreVersionId(versionId);
    setRestoreConfirmOpen(true);
  }, [configPhase, connectionStatus, hasSavedConfig, syncStatus?.latestVersion, t, versions]);

  const lastRestoreVersionIdRef = useRef<string | null>(null);

  const performRestore = useCallback(async (versionId: string) => {
    const knownVersion = cloudApi.findCloudBackupVersion(
      versionId,
      versions,
      syncStatus?.latestVersion,
    );
    if (cloudApi.isKnownPortableCloudBackup(knownVersion)) {
      showGlobalNotification('warning', t('cloudStorage:history.portableArchiveNotRestorable'));
      return;
    }
    lastRestoreVersionIdRef.current = versionId;
    setDownloading(true);
    enterMaintenanceMode(t('cloudStorage:progress.maintenanceRestore'));
    setRestoreVersionId(versionId);
    setOpProgress({ operation: 'download', stageIndex: 1, stageTotal: 3, stageLabel: t('cloudStorage:progress.downloadCloud'), bytesDone: 0, bytesTotal: 0, isTransferring: false, error: null });

    try {
      const appDataDir = await TauriAPI.getAppDataDir();
      const downloadDir = `${appDataDir}/backups/cloud-downloads`;
      let downloadResult: cloudApi.DownloadResult;
      try {
        downloadResult = await cloudApi.downloadBackup(buildConfig(), versionId, downloadDir);
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.downloadBackupFailed', { error: localizeCloudError(e) }));
      }

      setStage('download', 2, 3, t('cloudStorage:progress.importZip'));
      let importedBackupId: string;
      let importSummary: BackupJobSummary;
      try {
        const credentialStatus = { encryptionPasswordConfigured };
        const importJob = await DataGovernanceApi.importZip(
          downloadResult.localPath,
          undefined,
          undefined,
          credentialStatus.encryptionPasswordConfigured || undefined,
        );
        importSummary = await waitForGovernanceJob(importJob.job_id, 'import');
        importedBackupId = resolveBackupId(importSummary) ?? '';
        if (!importedBackupId) throw new Error('backup_id missing from import result');
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.importZipFailed', { error: localizeCloudError(e) }));
      }

      if (!cloudApi.isImportedArchiveSlotRestorable(importSummary.result?.stats)) {
        throw new Error(
          t('cloudStorage:errors.restoreDatabaseFailed', {
            error: localizeCloudError({
              code: cloudApi.PARTIAL_ARCHIVE_NOT_SLOTABLE_CODE,
              message: `[${cloudApi.PARTIAL_ARCHIVE_NOT_SLOTABLE_CODE}] portable or partial archive`,
            }),
          }),
        );
      }

      let spaceCheck: Awaited<ReturnType<typeof DataGovernanceApi.checkDiskSpaceForRestore>>;
      try {
        spaceCheck = await DataGovernanceApi.checkDiskSpaceForRestore(importedBackupId);
      } catch (e: unknown) {
        throw new Error(
          t('cloudStorage:errors.restoreDatabaseFailed', { error: localizeCloudError(e) }),
        );
      }
      if (!spaceCheck.has_enough_space) {
        throw new Error(
          t('cloudStorage:errors.restoreInsufficientSpace', {
            required: (spaceCheck.required_bytes / 1024 / 1024 / 1024).toFixed(2),
            available: (spaceCheck.available_bytes / 1024 / 1024 / 1024).toFixed(2),
          }),
        );
      }

      setStage('download', 3, 3, t('cloudStorage:progress.restoreDatabase'));
      try {
        const restoreJob = await DataGovernanceApi.restoreBackup(importedBackupId);
        await waitForGovernanceJob(restoreJob.job_id, 'import');
      } catch (e: unknown) {
        throw new Error(t('cloudStorage:errors.restoreDatabaseFailed', { error: localizeCloudError(e) }));
      }

      setOpProgress(null);
      showGlobalNotification('success', t('cloudStorage:download.successRestart'));
      requireMaintenanceRestart(t('cloudStorage:progress.maintenanceRestore'));
      await TauriAPI.restartApp();
      if (import.meta.env.DEV) {
        window.location.reload();
      }
    } catch (e: unknown) {
      const msg = localizeCloudError(e);
      setOpProgress(prev => prev ? { ...prev, error: msg } : null);
      notifyErrorDeduped('error', msg);
    } finally {
      exitMaintenanceMode();
      setDownloading(false);
      setRestoreVersionId(null);
      setPendingRestoreVersionId(null);
    }
  }, [
    buildConfig,
    encryptionPasswordConfigured,
    enterMaintenanceMode,
    exitMaintenanceMode,
    localizeCloudError,
    requireMaintenanceRestart,
    resolveBackupId,
    setOpProgress,
    setStage,
    syncStatus?.latestVersion,
    t,
    versions,
    waitForGovernanceJob,
  ]);

  const handleRestore = useCallback(async () => {
    const versionId = pendingRestoreVersionId;
    if (!versionId) return;
    const version = cloudApi.findCloudBackupVersion(
      versionId,
      versions,
      syncStatus?.latestVersion,
    );
    if (cloudApi.isKnownPortableCloudBackup(version)) {
      showGlobalNotification('warning', t('cloudStorage:history.portableArchiveNotRestorable'));
      setRestoreConfirmOpen(false);
      setPendingRestoreVersionId(null);
      return;
    }
    setRestoreConfirmOpen(false);
    await performRestore(versionId);
  }, [pendingRestoreVersionId, performRestore, syncStatus?.latestVersion, t, versions]);

  const retryFailedOperation = useCallback(() => {
    if (!opProgress?.error) return;
    if (opProgress.operation === 'upload') {
      setOpProgress(null);
      void handleBackupAndUpload();
      return;
    }
    const versionId = lastRestoreVersionIdRef.current;
    if (!versionId) {
      setOpProgress(null);
      return;
    }
    setOpProgress(null);
    void performRestore(versionId);
  }, [opProgress, handleBackupAndUpload, performRestore, setOpProgress]);

  const handleRepoCheck = useCallback(async () => {
    if (!hasSavedConfig || configPhase !== 'published') {
      showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
      return;
    }
    if (connectionStatus === 'failed') {
      showGlobalNotification('warning', t('cloudStorage:errors.connectionFailed'));
      return;
    }
    setRepoChecking(true);
    setRepoCheckError(null);
    try {
      const report = await runCloudRepoCheck(buildConfig());
      setRepoCheckReport(report);
    } catch (e: unknown) {
      setRepoCheckReport(null);
      setRepoCheckError(localizeCloudError(e));
    } finally {
      setRepoChecking(false);
    }
  }, [buildConfig, configPhase, connectionStatus, hasSavedConfig, localizeCloudError, t]);

  const openDeleteConfirm = useCallback((versionId: string) => {
    setPendingDeleteVersionId(versionId);
    setDeleteConfirmOpen(true);
  }, []);

  const handleDeleteVersion = useCallback(async () => {
    const versionId = pendingDeleteVersionId;
    if (!versionId) return;

    setDeleteConfirmOpen(false);
    try {
      await cloudApi.deleteVersion(buildConfig(), versionId);
      showGlobalNotification('success', t('cloudStorage:messages.versionDeleted'));
      void refreshStatus();
    } catch (e: unknown) {
      showGlobalNotification('error', `${t('cloudStorage:errors.deleteFailed')}: ${localizeCloudError(e)}`);
    } finally {
      setPendingDeleteVersionId(null);
    }
  }, [buildConfig, localizeCloudError, pendingDeleteVersionId, refreshStatus, t]);

  return {
    effectiveDeviceLastSyncTime,
    localSyncOverview,
    currentDeviceId,
    showHistory,
    setShowHistory,
    uploading,
    uploadConfirmOpen,
    setUploadConfirmOpen,
    downloading,
    restoreVersionId,
    repoChecking,
    repoCheckReport,
    repoCheckError,
    restoreConfirmOpen,
    setRestoreConfirmOpen,
    pendingRestoreVersionId,
    deleteConfirmOpen,
    setDeleteConfirmOpen,
    setPendingDeleteVersionId,
    confirmingDeleteVersionId,
    setConfirmingDeleteVersionId,
    requestBackupAndUpload,
    handleBackupAndUpload,
    openRestoreConfirm,
    handleRestore,
    retryFailedOperation,
    handleRepoCheck,
    openDeleteConfirm,
    handleDeleteVersion,
  };
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DATA_GOVERNANCE_EVENTS, notifyLocalDataChange } from '@/events/dataGovernance';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import * as cloudApi from '@/utils/cloudStorageApi';
import { TauriAPI } from '@/utils/tauriApi';
import { DataGovernanceApi, type BackupJobSummary } from '@/api/dataGovernance';
import { hasCompleteSyncStatus } from '@/types/dataGovernance';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { pauseAutoSyncAfterRestore, useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  CLOUD_ENCRYPTION_PASSWORD_MIN_CHARS,
  notifyErrorDeduped,
  readCloudStorageErrorCode,
} from '../data-governance/localizeCloudError';
import {
  isExplicitCloudEncryptionPasswordTooShort,
  isRecoverableBackup,
  runCloudRepoCheck,
  type RecoverableBackup,
  type RepoCheckReport,
  type SyncOpProgress,
} from './types';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

// Match the host's cloudTargetLocation. Re-entering a password or adding a
// trailing slash does not establish that a different repository was selected.
function repositoryLocation({ provider, root, webdav, s3, ftp }: cloudApi.CloudStorageConfig) {
  const address = provider === 'webdav'
    ? [webdav?.endpoint?.trim().replace(/\/+$/, ''), webdav?.username?.trim()]
    : provider === 's3'
      ? [s3?.endpoint?.trim().replace(/\/+$/, ''), s3?.bucket?.trim(), s3?.accessKeyId?.trim(),
          s3?.region?.trim() || null, s3?.pathStyle ?? false]
      : [ftp?.host?.trim(), ftp?.port ?? 21, ftp?.username?.trim(), ftp?.useTls ?? false];
  const directory = root?.trim().replace(/^\/+|\/+$/g, '').trim() || 'deep-student-sync';
  return JSON.stringify([provider, directory, ...address]);
}

function sameArchive(selected: cloudApi.BackupVersion, current?: cloudApi.BackupVersion) {
  return current?.id === selected.id && current.deviceId === selected.deviceId && current.size === selected.size
    && current.checksum?.toLowerCase() === selected.checksum?.toLowerCase();
}

// Transfers already hold the global sync lock. Keep just enough public state
// for another settings panel to follow the stage and refresh its own history.
type RepositoryVersion = { location: string; versionId: string };
type DeferredFailure = { operation: 'upload'; location: string } | ({ operation: 'delete' | 'restore' } & RepositoryVersion);
interface RepositoryTransfer {
  owner: symbol;
  location: string;
  versionId: string | null;
  progress: SyncOpProgress;
  operationId?: string;
  done?: boolean;
}
const useRepositoryOperations = create<{
  pending: RepositoryVersion[];
  unremoved: RepositoryVersion[];
  transfer: RepositoryTransfer | null;
  failures: DeferredFailure[];
}>(() => ({ pending: [], unremoved: [], transfer: null, failures: [] }));

// An IPC rejection can land after the initiating form is gone. Store only
// the action and its public target, never the raw exception or credentials.
function deferFailure(failure: DeferredFailure) {
  useRepositoryOperations.setState(state => ({
    failures: [...state.failures.filter(item => item.location !== failure.location), failure],
  }));
}

function deleteFailure(versionId: string, error: string, retryable = true): SyncOpProgress {
  return {
    operation: 'delete', versionId, stageIndex: 1, stageTotal: 1, stageLabel: '',
    bytesDone: 0, bytesTotal: 0, isTransferring: false, error, retryable,
  };
}

// Once upload/import takes ownership the host handles the file, including
// resumable imports. Release unclaimed files if the handoff was interrupted.
async function releaseUnclaimedTransfer(path?: string) {
  if (!path) return;
  try {
    await cloudApi.releaseTransfer(path);
  } catch (error) {
    console.warn('[cloud-backup] transfer cleanup unavailable', error);
  }
}

interface UseCloudBackupRestoreOptions {
  t: TFunction;
  hasSavedConfig: boolean;
  configPhase: 'draft' | 'published';
  pairingRevision: number;
  getConfigRevision: () => number;
  historyState: 'idle' | 'loading' | 'ready' | 'failed';
  connectionStatus: 'unknown' | 'connected' | 'failed';
  encryptionPassword: string;
  encryptionPasswordConfigured: boolean;
  credentialGeneration?: number;
  syncStatus: cloudApi.SyncStatus | null;
  versions: cloudApi.BackupVersion[];
  latestIncrementalSyncAt: string | null;
  buildConfig: () => cloudApi.CloudStorageConfig;
  localizeCloudError: (error: unknown) => string;
  onAccessError?: (error: unknown) => void;
  accessPaused?: boolean;
  refreshStatus: () => Promise<void>;
  opProgress: SyncOpProgress | null;
  setOpProgress: React.Dispatch<React.SetStateAction<SyncOpProgress | null>>;
}

export function useCloudBackupRestore({
  t,
  hasSavedConfig,
  configPhase,
  pairingRevision,
  getConfigRevision,
  historyState,
  connectionStatus,
  encryptionPassword,
  encryptionPasswordConfigured,
  credentialGeneration,
  syncStatus,
  versions,
  latestIncrementalSyncAt,
  buildConfig,
  localizeCloudError,
  onAccessError,
  accessPaused,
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

  const [repoChecking, setRepoChecking] = useState(false);
  const [repoCheckReport, setRepoCheckReport] = useState<RepoCheckReport | null>(null);
  const [repoCheckError, setRepoCheckError] = useState<string | null>(null);
  const [pendingRecovery, setPendingRecovery] = useState<RecoverableBackup | null>(null);
  const repoCheckRevision = useRef<number | null>(null);

  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [pendingRestoreVersionId, setPendingRestoreVersionId] = useState<string | null>(null);
  const [downloadAction, setDownloadAction] = useState<'restore' | 'import'>('restore');

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [pendingDeleteVersionId, setPendingDeleteVersionId] = useState<string | null>(null);
  const [confirmingDeleteVersionId, setConfirmingDeleteVersionId] = useState<string | null>(null);
  const location = configPhase === 'published' ? repositoryLocation(buildConfig()) : null;
  const deletingVersionId = useRepositoryOperations(
    state => state.pending.find(entry => entry.location === location)?.versionId ?? null,
  );
  const unremoved = useRepositoryOperations(state => state.unremoved);
  const transfer = useRepositoryOperations(state => state.transfer?.location === location ? state.transfer : null);
  const failure = useRepositoryOperations(state => state.failures.find(item => item.location === location));
  const ownTransfer = useRef<symbol | null>(null);
  const repositoryChanged = useRef(false);
  useEffect(() => {
    if (!location) return;
    const active = useRepositoryOperations.getState().transfer;
    if (active?.location === location && active.owner !== ownTransfer.current) setOpProgress(active.progress);
    return useRepositoryOperations.subscribe((next, previous) => {
      if (next.transfer !== previous.transfer && next.transfer?.location === location) {
        const progress = next.transfer.progress;
        const isNewStage = next.transfer.owner !== previous.transfer?.owner;
        setOpProgress(prev => !isNewStage && prev?.error ? prev : progress);
      }
      const deleting = next.pending.some(entry => entry.location === location);
      const wasDeleting = previous.pending.some(entry => entry.location === location);
      const uploadStarted = next.transfer?.location === location
        && next.transfer.progress.operation === 'upload' && !previous.transfer;
      if ((deleting && !wasDeleting) || uploadStarted) {
        repositoryChanged.current = true;
        setRepoCheckReport(null);
        setRepoCheckError(null);
        setPendingRecovery(null);
      }
      if (wasDeleting && !deleting) void refreshStatus();
      // The initiating panel awaits its own refresh and keeps detailed errors.
      if (previous.transfer?.location === location && previous.transfer.owner !== ownTransfer.current && !next.transfer) {
        setOpProgress(prev => prev?.error ? prev : null);
        const { operation, stageIndex } = previous.transfer.progress;
        if (operation === 'upload' && stageIndex >= 3) void refreshStatus();
      }
    });
  }, [location, refreshStatus, setOpProgress]);

  useEffect(() => {
    if (!failure || transfer || deletingVersionId) return;
    useRepositoryOperations.setState(state => ({ failures: state.failures.filter(item => item !== failure) }));
    if (failure.operation === 'delete') {
      setOpProgress(deleteFailure(failure.versionId, `${t('cloudStorage:errors.deleteFailed')} · ${failure.versionId}`));
    } else if (failure.operation === 'restore') {
      // Cutover was already requested. Do not replay a restore from a new panel.
      setOpProgress({
        operation: 'download', stageIndex: 3, stageTotal: 3, stageLabel: t('cloudStorage:progress.restoreDatabase'),
        bytesDone: 0, bytesTotal: 0, isTransferring: false, retryable: false,
        error: `${t('data:restore_failed')} · ${failure.versionId}`,
      });
    } else {
      setOpProgress({
        operation: 'upload', stageIndex: 3, stageTotal: 4, stageLabel: t('cloudStorage:progress.uploadCloud'),
        bytesDone: 0, bytesTotal: 0, isTransferring: false, error: t('cloudStorage:errors.uploadFailed'),
      });
    }
  }, [deletingVersionId, failure, setOpProgress, t, transfer]);

  useEffect(() => {
    if (!confirmingDeleteVersionId) return;
    const cancel = () => {
      setConfirmingDeleteVersionId(null);
      setPendingDeleteVersionId(null);
    };
    if (!showHistory || restoreConfirmOpen || uploadConfirmOpen || pendingRecovery) return cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    const timer = window.setTimeout(cancel, 4000);
    const removeEscape = registerEventEntries([
      { target: 'document', type: 'keydown', listener: escape as EventListener, options: true },
    ]);
    return () => {
      window.clearTimeout(timer);
      removeEscape();
    };
  }, [confirmingDeleteVersionId, showHistory, restoreConfirmOpen, uploadConfirmOpen, pendingRecovery]);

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
    let generation = 0;
    const loadIncrementalSyncTimestamp = async () => {
      const request = ++generation;
      try {
        if (typeof DataGovernanceApi?.getSyncStatus !== 'function') return;
        const status = await DataGovernanceApi.getSyncStatus();
        if (!active || request !== generation) return;
        if (!status) {
          setFallbackIncrementalSyncAt(null);
          setLocalSyncOverview(null);
          return;
        }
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
        if (!hasCompleteSyncStatus(status)) {
          setLocalSyncOverview(null);
          return;
        }
        const totalPending = Number(status.total_pending_changes ?? 0);
        const totalSynced = Number(status.total_synced_changes ?? 0);
        setLocalSyncOverview({
          pendingChanges: Number.isFinite(totalPending) ? Math.max(0, totalPending) : 0,
          hasNeverSynced: totalSynced === 0 && !bestStr,
        });
      } catch {
        if (active && request === generation) {
          setFallbackIncrementalSyncAt(null);
          setLocalSyncOverview(null);
        }
      }
    };
    void loadIncrementalSyncTimestamp();
    const onLocalChange = () => {
      void loadIncrementalSyncTimestamp();
    };
    const unregister = registerEventEntries([
      { target: 'window', type: DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, listener: onLocalChange },
    ]);
    return () => {
      active = false;
      unregister();
    };
  }, []);

  const effectiveDeviceLastSyncTime = useMemo(() => {
    // The backup manifest also changes on another device's upload or deletion.
    const candidates = [latestIncrementalSyncAt, fallbackIncrementalSyncAt];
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
  }, [fallbackIncrementalSyncAt, latestIncrementalSyncAt]);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    listen<{
      operationId?: string;
      operation: 'upload' | 'download';
      stage: 'transferring' | 'done';
      stageLabel: string;
      bytesDone: number;
      bytesTotal: number;
      percent: number;
    }>('cloud-sync-progress', (event) => {
      if (disposed) return;
      const { operationId, operation, stage, bytesDone, bytesTotal } = event.payload;
      const active = useRepositoryOperations.getState().transfer;
      if (!active || active.done || (active.operationId && active.operationId !== operationId)) return;
      const previous = active.progress;
      if (previous.operation !== operation || previous.stageIndex !== (operation === 'download' ? 1 : 3)) return;
      const done = stage === 'done';
      // Downloads start at 0/0 until the provider has measured the object.
      if (!done && previous.isTransferring && (bytesDone < previous.bytesDone
        || (bytesDone === previous.bytesDone && bytesTotal <= previous.bytesTotal))) return;
      useRepositoryOperations.setState({
        transfer: {
          ...active, operationId, done,
          progress: { ...previous, bytesDone: done ? bytesTotal : bytesDone, bytesTotal, isTransferring: !done },
        },
      });
    }).then(u => {
      if (disposed) u();
      else unlisten = u;
    }).catch(error => console.warn('[cloud-backup] progress unavailable:', error));
    return () => { disposed = true; unlisten?.(); };
  }, []);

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

  useEffect(() => {
    return () => {
      abortCtrlRef.current?.abort();
    };
  }, []);

  const waitForGovernanceJob = useCallback(async (
    jobId: string,
    kind: 'export' | 'import' | 'restore',
    inactivityTimeoutMs = 15 * 60 * 1000
  ): Promise<BackupJobSummary> => {
    abortCtrlRef.current?.abort();
    const ctrl = new AbortController();
    // After restoreBackup accepts a cutover the host can commit it even if
    // settings closes. Keep its observer and write barrier until the result.
    abortCtrlRef.current = kind === 'restore' ? null : ctrl;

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
        if (!job) throw new Error(t('cloudStorage:errors.backupJobUnavailable'));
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

        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          };
          const timer = setTimeout(() => {
            ctrl.signal.removeEventListener('abort', onAbort);
            resolve();
          }, 1000);
          if (ctrl.signal.aborted) onAbort();
          else ctrl.signal.addEventListener('abort', onAbort, { once: true });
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
      if (abortCtrlRef.current === ctrl) abortCtrlRef.current = null;
    }
  }, [t]);

  const setStage = useCallback((
    operation: 'upload' | 'download',
    stageIndex: number,
    stageTotal: number,
    stageLabel: string,
    versionId: string | null = null,
  ) => {
    if (!location) return;
    const progress = {
      operation,
      stageIndex,
      stageTotal,
      stageLabel,
      bytesDone: 0,
      bytesTotal: 0,
      isTransferring: false,
      error: null,
    };
    const owner = Symbol();
    ownTransfer.current = owner;
    useRepositoryOperations.setState({ transfer: { owner, location, progress, versionId } });
  }, [location]);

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

  const beginTransfer = useCallback(() => {
    if (useRepositoryOperations.getState().pending.some(entry => entry.location === location)) {
      showGlobalNotification('warning', t('cloudStorage:errors.governanceBusy'));
      return false;
    }
    if (useSystemStatusStore.getState().maintenanceMode) {
      showGlobalNotification('warning', t('common:maintenance.banner_description'));
      return false;
    }
    if (!useGlobalSyncStore.getState().beginSync('cloud-backup')) {
      showGlobalNotification('warning', t('data:governance.sync_already_running'));
      return false;
    }
    return true;
  }, [location, t]);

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
    if (!beginTransfer()) return;
    const revision = getConfigRevision();
    setUploading(true);
    enterMaintenanceMode(t('cloudStorage:progress.maintenanceBackup'));
    const maintenanceGeneration = useSystemStatusStore.getState().maintenanceGeneration;
    setStage('upload', 1, 4, t('cloudStorage:progress.backupDatabase'));
    let uploadedArchiveSlotRestorable = false;
    let zipPath: string | undefined;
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

      if (revision !== getConfigRevision()) return;
      setStage('upload', 2, 4, t('cloudStorage:progress.packageZip'));
      try {
        const zipArgs = resolveCloudZipEncryptionArgs();
        // The host owns the temporary archive on every platform. In
        // particular, mobile must not open the system share sheet here.
        const zipExportJob = await DataGovernanceApi.exportZip(
          backupId,
          undefined,
          undefined,
          undefined,
          zipArgs.encryptionPassword,
          zipArgs.useStoredCloudEncryptionPassword,
          {
            forCloudUpload: true,
            ...(credentialGeneration === undefined ? {} : { expectedCloudGeneration: credentialGeneration }),
          },
        );
        const zipExportSummary = await waitForGovernanceJob(zipExportJob.job_id, 'export');
        zipPath = resolveExportZipPath(zipExportSummary) ?? '';
        if (!zipPath) throw new Error('zip export path missing from export result');
        const stats = zipExportSummary.result?.stats;
        if (zipArgs.encryptionPassword || zipArgs.useStoredCloudEncryptionPassword) {
          if (!(stats?.restorable === true || stats?.recovery_kind === 'disaster_recovery')
              || !cloudApi.isImportedArchiveSlotRestorable(stats)) {
            throw new Error(t('cloudStorage:errors.incompleteEncryptedExport'));
          }
          uploadedArchiveSlotRestorable = true;
        }
      } catch (e: unknown) {
        if (revision !== getConfigRevision()) return;
        throw new Error(t('cloudStorage:errors.packageZipFailed', { error: localizeCloudError(e) }));
      }

      if (revision !== getConfigRevision()) return;
      setStage('upload', 3, 4, t('cloudStorage:progress.uploadCloud'));
      let result: cloudApi.UploadResult;
      try {
        const appVersion = await TauriAPI.getAppVersion();
        if (revision !== getConfigRevision()) return;
        result = await cloudApi.uploadBackup(
          buildConfig(),
          zipPath,
          appVersion,
          undefined,
          uploadedArchiveSlotRestorable ? 'disaster_recovery' : 'partial_archive',
        );
      } catch (e: unknown) {
        if (revision !== getConfigRevision()) {
          if (location) deferFailure({ location, operation: 'upload' });
          return;
        }
        throw new Error(t('cloudStorage:errors.uploadFileFailed', { error: localizeCloudError(e) }));
      }

      if (revision !== getConfigRevision()) return;
      setStage('upload', 4, 4, t('cloudStorage:progress.refreshStatus'));
      await refreshStatus();
      if (revision !== getConfigRevision()) return;

      setOpProgress(null);
      showGlobalNotification('success', t('cloudStorage:upload.successDetail', { version: result.version.id }));
      if (!uploadedArchiveSlotRestorable) {
        showGlobalNotification('warning', t('cloudStorage:upload.portableArchiveUploaded'));
      }
      if (result.prunedVersions.length > 0) {
        showGlobalNotification('info', t('cloudStorage:upload.pruned', { count: result.prunedVersions.length }));
      }
    } catch (e: unknown) {
      if (revision !== getConfigRevision()) return;
      const msg = localizeCloudError(e);
      setOpProgress(prev => prev ? { ...prev, error: msg } : null);
      notifyErrorDeduped('error', msg);
    } finally {
      await releaseUnclaimedTransfer(zipPath);
      if (revision !== getConfigRevision()) setOpProgress(prev => prev?.error ? prev : null);
      useRepositoryOperations.setState({ transfer: null });
      if (maintenanceGeneration === useSystemStatusStore.getState().maintenanceGeneration) exitMaintenanceMode();
      useGlobalSyncStore.getState().endSync();
      setUploading(false);
    }
  }, [
    beginTransfer,
    buildConfig,
    configPhase,
    connectionStatus,
    credentialGeneration,
    encryptionPassword,
    enterMaintenanceMode,
    exitMaintenanceMode,
    getConfigRevision,
    hasSavedConfig,
    localizeCloudError,
    location,
    refreshStatus,
    resolveBackupId,
    resolveCloudZipEncryptionArgs,
    resolveExportZipPath,
    setOpProgress,
    setStage,
    t,
    waitForGovernanceJob,
  ]);

  const openRestoreConfirm = useCallback((versionId: string, action: 'restore' | 'import' = 'restore') => {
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
    if (historyState !== 'ready' || !version) return;
    if (action === 'restore' && cloudApi.isKnownPortableCloudBackup(version)) {
      showGlobalNotification('warning', t('cloudStorage:history.portableArchiveNotRestorable'));
      return;
    }
    setDownloadAction(action);
    setPendingRestoreVersionId(versionId);
    setRestoreConfirmOpen(true);
  }, [configPhase, connectionStatus, hasSavedConfig, historyState, syncStatus?.latestVersion, t, versions]);

  const lastRestoreVersionIdRef = useRef<{
    id: string; action: 'restore' | 'import'; recovery?: RecoverableBackup;
  } | null>(null);
  const unremovedVersions = unremoved.filter(entry => entry.location === location).map(entry => entry.versionId);
  useEffect(() => {
    ownTransfer.current = null;
    setUploading(false);
    setDownloading(false);
    lastRestoreVersionIdRef.current = null;
    setUploadConfirmOpen(false);
    setRepoChecking(false);
    setRepoCheckReport(null);
    setRepoCheckError(null);
    setPendingRecovery(null);
    repoCheckRevision.current = null;
  }, [configPhase, location, pairingRevision]);

  useEffect(() => {
    // A target change after import still needs to show the local backup ID.
    if (configPhase === 'draft' && !accessPaused) setOpProgress(null);
  }, [accessPaused, configPhase, setOpProgress]);

  useEffect(() => {
    setRestoreConfirmOpen(false);
    setPendingRestoreVersionId(null);
    setDeleteConfirmOpen(false);
    setPendingDeleteVersionId(null);
    setConfirmingDeleteVersionId(null);
  }, [configPhase, historyState, pairingRevision]);

  const performRestore = useCallback(async (
    versionId: string, action: 'restore' | 'import', recovery?: RecoverableBackup,
  ) => {
    const revision = getConfigRevision();
    const knownVersion = cloudApi.findCloudBackupVersion(
      versionId,
      versions,
      syncStatus?.latestVersion,
    );
    if (recovery) {
      if (action !== 'import' || !hasSavedConfig || configPhase !== 'published' || connectionStatus !== 'connected'
        || repoChecking || repositoryChanged.current || revision !== repoCheckRevision.current
        || !repoCheckReport?.problems.includes(recovery) || !isRecoverableBackup(recovery)) {
        showGlobalNotification('warning', t('cloudStorage:repoCheck.recoverUnavailable'));
        return;
      }
    } else if (configPhase !== 'published' || historyState !== 'ready' || !knownVersion) {
      showGlobalNotification('warning', t('cloudStorage:history.reselectVersion'));
      return;
    }
    if (action === 'restore' && knownVersion && cloudApi.isKnownPortableCloudBackup(knownVersion)) {
      showGlobalNotification('warning', t('cloudStorage:history.portableArchiveNotRestorable'));
      return;
    }
    if (!beginTransfer()) return;
    lastRestoreVersionIdRef.current = { id: versionId, action, recovery };
    setDownloading(true);
    if (action === 'restore') enterMaintenanceMode(t('cloudStorage:progress.maintenanceRestore'));
    const maintenanceGeneration = useSystemStatusStore.getState().maintenanceGeneration;
    const stageTotal = action === 'import' ? 2 : 3;
    setStage('download', 1, stageTotal, t('cloudStorage:progress.downloadCloud'), versionId);

    let downloadResult: { localPath: string; version?: cloudApi.BackupVersion; manifestChecksumVerified?: boolean } | undefined;
    try {
      const target = buildConfig();
      try {
        if (recovery) {
          downloadResult = await cloudApi.recoverBackupObject(target, recovery.objectKey);
        } else {
          const appDataDir = await TauriAPI.getAppDataDir();
          if (revision !== getConfigRevision()) return;
          const downloadDir = `${appDataDir}/backups/cloud-downloads`;
          downloadResult = await cloudApi.downloadBackup(target, versionId, downloadDir, undefined, { forImport: true });
        }
      } catch (e: unknown) {
        if (revision !== getConfigRevision()) return;
        throw new Error(t('cloudStorage:errors.downloadBackupFailed', { error: localizeCloudError(e) }));
      }

      if (revision !== getConfigRevision()) return;
      // A newer manifest can reuse an ID. The host verifies against that
      // manifest, so also compare the bytes with the version the user chose.
      if (!recovery && knownVersion && (downloadResult.version || knownVersion.checksum)
        && !sameArchive(knownVersion, downloadResult.version)) {
        lastRestoreVersionIdRef.current = null;
        const error = t('cloudStorage:history.reselectVersion');
        setOpProgress(prev => prev ? { ...prev, error, retryable: false } : null);
        void refreshStatus();
        return;
      }
      setStage('download', 2, stageTotal, t('cloudStorage:progress.importZip'), versionId);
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
        if (revision !== getConfigRevision()) return;
        throw new Error(t('cloudStorage:errors.importZipFailed', { error: localizeCloudError(e) }));
      }

      if (revision !== getConfigRevision()) return;
      notifyLocalDataChange();
      const legacyPartialEncryption = importSummary.result?.stats?.legacy_partial_encryption === true;
      const missingMedia = importSummary.result?.stats?.legacy_anki_media_missing === true;
      if (action === 'import') {
        // A legacy cloud label may predate a format fix. Let the local importer
        // classify the actual archive, without ever activating the new slot.
        lastRestoreVersionIdRef.current = null;
        setOpProgress(null);
        const key = cloudApi.isImportedArchiveSlotRestorable(importSummary.result?.stats)
          ? 'cloudStorage:history.imported' : 'cloudStorage:history.importedPortable';
        const message = t(key, { id: importedBackupId });
        const caveats = [
          recovery && downloadResult.manifestChecksumVerified !== true && t('cloudStorage:repoCheck.recoveredWithoutChecksum'),
          missingMedia && t('data:governance.anki_media_missing'),
          legacyPartialEncryption && t('data:governance.legacy_zip_partial_encryption'),
        ].filter(Boolean);
        if (caveats.length) showGlobalNotification('warning', message, caveats.join(' '));
        else showGlobalNotification('success', message);
        return;
      }
      if (legacyPartialEncryption) showGlobalNotification('warning', t('data:governance.legacy_zip_partial_encryption'));
      if (!cloudApi.isImportedArchiveSlotRestorable(importSummary.result?.stats)) {
        throw new Error(
          t('cloudStorage:errors.restoreDatabaseFailed', {
            error: missingMedia ? t('data:governance.anki_media_missing') : localizeCloudError({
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
        if (revision !== getConfigRevision()) return;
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

      if (revision !== getConfigRevision()) return;
      if (maintenanceGeneration !== useSystemStatusStore.getState().maintenanceGeneration) {
        throw new Error(t('common:maintenance.banner_description'));
      }
      setStage('download', 3, 3, t('cloudStorage:progress.restoreDatabase'), versionId);
      try {
        const restoreJob = await DataGovernanceApi.restoreBackup(
          importedBackupId, undefined, cloudApi.toRuntimeCloudStorageConfig(target),
        );
        const restored = await waitForGovernanceJob(restoreJob.job_id, 'restore');
        if (restored.result?.stats?.pre_restore_restorable === false) {
          showGlobalNotification('warning', t('data:governance.pre_restore_incomplete'));
        }
      } catch (e: unknown) {
        if (revision !== getConfigRevision()) {
          if (location) deferFailure({ operation: 'restore', location, versionId });
          return;
        }
        if (readCloudStorageErrorCode(e) === 'E_CLOUD_CONFIG_TARGET_CHANGED') {
          lastRestoreVersionIdRef.current = null;
          onAccessError?.(e);
          const msg = t('cloudStorage:errors.restoreTargetChanged', { id: importedBackupId });
          setOpProgress(prev => prev ? { ...prev, error: msg, retryable: false } : null);
          notifyErrorDeduped('error', msg);
          return;
        }
        throw new Error(t('cloudStorage:errors.restoreDatabaseFailed', { error: localizeCloudError(e) }));
      }

      lastRestoreVersionIdRef.current = null;
      pauseAutoSyncAfterRestore();
      if (revision === getConfigRevision()) setOpProgress(null);
      showGlobalNotification('success', t('cloudStorage:download.successRestart'));
      requireMaintenanceRestart(t('cloudStorage:progress.maintenanceRestore'));
      try {
        await TauriAPI.restartApp();
        if (import.meta.env.DEV) window.location.reload();
      } catch (error) {
        console.warn('[cloud-backup] restore staged, restart failed:', error);
        requireMaintenanceRestart(t('cloudStorage:download.restartManually'));
        showGlobalNotification('warning', t('cloudStorage:download.restartManually'));
      }
    } catch (e: unknown) {
      if (revision !== getConfigRevision()) return;
      const msg = localizeCloudError(e);
      setOpProgress(prev => prev ? { ...prev, error: msg } : null);
      notifyErrorDeduped('error', msg);
    } finally {
      await releaseUnclaimedTransfer(downloadResult?.localPath);
      if (revision !== getConfigRevision()) setOpProgress(prev => prev?.error ? prev : null);
      useRepositoryOperations.setState({ transfer: null });
      if (action === 'restore' && maintenanceGeneration === useSystemStatusStore.getState().maintenanceGeneration) {
        exitMaintenanceMode();
      }
      useGlobalSyncStore.getState().endSync();
      setDownloading(false);
    }
  }, [
    beginTransfer,
    buildConfig,
    configPhase,
    encryptionPasswordConfigured,
    enterMaintenanceMode,
    exitMaintenanceMode,
    getConfigRevision,
    historyState,
    hasSavedConfig,
    connectionStatus,
    repoChecking,
    repoCheckReport,
    refreshStatus,
    localizeCloudError,
    location,
    onAccessError,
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
    setRestoreConfirmOpen(false);
    setPendingRestoreVersionId(null);
    await performRestore(versionId, downloadAction);
  }, [pendingRestoreVersionId, performRestore, downloadAction]);

  const handleRecover = useCallback(async () => {
    if (!pendingRecovery || uploading || downloading || deletingVersionId) return;
    setPendingRecovery(null);
    await performRestore(pendingRecovery.versionId, 'import', pendingRecovery);
  }, [pendingRecovery, uploading, downloading, deletingVersionId, performRestore]);

  const retryFailedOperation = useCallback(() => {
    if (!opProgress?.error || opProgress.retryable === false) return;
    // Retry only opens confirmation. Keep the error and its focus target
    // until the user actually starts a new operation or dismisses the error.
    if (opProgress.operation === 'upload') {
      requestBackupAndUpload();
      return;
    }
    if (opProgress.operation === 'delete') {
      const version = versions.find(item => item.id === opProgress.versionId && item.deviceId === currentDeviceId);
      if (!version || historyState !== 'ready') {
        setOpProgress({ ...opProgress, error: t('cloudStorage:history.reselectVersion'), retryable: false });
        return;
      }
      setPendingDeleteVersionId(version.id);
      setDeleteConfirmOpen(true);
      return;
    }
    const last = lastRestoreVersionIdRef.current;
    if (!last) {
      setOpProgress(null);
      return;
    }
    if (last.recovery) {
      if (repoCheckReport?.problems.includes(last.recovery)) setPendingRecovery(last.recovery);
      else showGlobalNotification('warning', t('cloudStorage:repoCheck.recoverUnavailable'));
      return;
    }
    openRestoreConfirm(last.id, last.action);
  }, [currentDeviceId, historyState, opProgress, requestBackupAndUpload, openRestoreConfirm, repoCheckReport, setOpProgress, t, versions]);

  const handleRepoCheck = useCallback(async () => {
    if (deletingVersionId || repoChecking) return;
    if (!hasSavedConfig || configPhase !== 'published') {
      showGlobalNotification('warning', t('cloudStorage:errors.saveBeforeUpload'));
      return;
    }
    if (connectionStatus === 'failed') {
      showGlobalNotification('warning', t('cloudStorage:errors.connectionFailed'));
      return;
    }
    const revision = getConfigRevision();
    repositoryChanged.current = false;
    setPendingRecovery(null);
    repoCheckRevision.current = null;
    setRepoChecking(true);
    setRepoCheckError(null);
    setRepoCheckReport(null);
    try {
      const report = await runCloudRepoCheck(buildConfig());
      if (revision !== getConfigRevision()) return;
      if (!repositoryChanged.current) {
        repoCheckRevision.current = revision;
        setRepoCheckReport(report);
      }
      // A check cannot resolve deletions started after it or account for truncated listings.
      if (report.status === 'ok' && !report.listingTruncated && !report.problemsTruncated) {
        useRepositoryOperations.setState(state => ({
          unremoved: state.unremoved.filter(entry => entry.location !== location || !unremoved.includes(entry)),
        }));
      }
    } catch (e: unknown) {
      if (revision !== getConfigRevision() || repositoryChanged.current) return;
      setRepoCheckReport(null);
      setRepoCheckError(localizeCloudError(e));
    } finally {
      if (revision === getConfigRevision()) setRepoChecking(false);
    }
  }, [buildConfig, configPhase, connectionStatus, deletingVersionId, getConfigRevision, hasSavedConfig, localizeCloudError, location, repoChecking, t, unremoved]);

  const openDeleteConfirm = useCallback((versionId: string) => {
    setPendingDeleteVersionId(versionId);
    setDeleteConfirmOpen(true);
  }, []);

  const handleDeleteVersion = useCallback(async () => {
    const versionId = pendingDeleteVersionId;
    const selected = versions.find(item => item.id === versionId);
    if (deletingVersionId || !versionId || !selected || configPhase !== 'published' || historyState !== 'ready') return;

    const revision = getConfigRevision();
    const config = buildConfig();
    const target = repositoryLocation(config);
    if (useRepositoryOperations.getState().pending.some(entry => entry.location === target)
      || useSystemStatusStore.getState().maintenanceMode || useGlobalSyncStore.getState().isSyncing) {
      setDeleteConfirmOpen(false);
      setPendingDeleteVersionId(null);
      showGlobalNotification('warning', t('cloudStorage:errors.governanceBusy'));
      return;
    }
    const deletion = { location: target, versionId };
    useRepositoryOperations.setState(state => ({ pending: [...state.pending, deletion] }));
    setDeleteConfirmOpen(false);
    setPendingDeleteVersionId(null);
    setOpProgress(prev => prev?.operation === 'delete' ? null : prev);
    try {
      // The delete command accepts only an ID. Check that a second client
      // hasn't replaced the selected archive while confirmation was open.
      if (selected.checksum) {
        const current = await cloudApi.listVersions(config);
        if (revision !== getConfigRevision()) return;
        if (!sameArchive(selected, current.find(item => item.id === versionId))) {
          setOpProgress(deleteFailure(versionId, t('cloudStorage:history.reselectVersion'), false));
          return;
        }
        if (useSystemStatusStore.getState().maintenanceMode || useGlobalSyncStore.getState().isSyncing) {
          setOpProgress(deleteFailure(versionId, t('cloudStorage:errors.governanceBusy')));
          return;
        }
      }
      await cloudApi.deleteVersion(config, versionId);
      if (revision !== getConfigRevision()) return;
      showGlobalNotification('success', t('cloudStorage:messages.versionDeleted'));
    } catch (e: unknown) {
      if (cloudApi.getCloudStorageErrorCode(e) === 'E_CLOUD_VERSION_FILE_REMAINS') {
        useRepositoryOperations.setState(state => ({
          unremoved: [
            ...state.unremoved.filter(entry => entry.location !== target || entry.versionId !== versionId),
            deletion,
          ],
        }));
        if (revision !== getConfigRevision()) {
          showGlobalNotification('warning', t('cloudStorage:messages.unremovedPreviousVersion', {
            root: config.root, version: versionId,
          }));
          return;
        }
      } else if (revision === getConfigRevision()) {
        const error = `${t('cloudStorage:errors.deleteFailed')} · ${versionId} — ${localizeCloudError(e)}`;
        setOpProgress(deleteFailure(versionId, error));
      } else {
        deferFailure({ ...deletion, operation: 'delete' });
      }
    } finally {
      useRepositoryOperations.setState(state => ({
        pending: state.pending.filter(entry => entry !== deletion),
      }));
    }
  }, [buildConfig, configPhase, deletingVersionId, getConfigRevision, historyState, localizeCloudError, pendingDeleteVersionId, setOpProgress, t, versions]);

  return {
    effectiveDeviceLastSyncTime,
    localSyncOverview,
    currentDeviceId,
    showHistory,
    setShowHistory,
    uploading: transfer?.progress.operation === 'upload',
    uploadConfirmOpen,
    setUploadConfirmOpen,
    downloading: transfer?.progress.operation === 'download',
    restoreVersionId: transfer?.versionId ?? null,
    repoChecking,
    repoCheckReport,
    repoCheckError,
    pendingRecovery,
    setPendingRecovery,
    handleRecover,
    restoreConfirmOpen,
    setRestoreConfirmOpen,
    pendingRestoreVersionId,
    downloadAction,
    deleteConfirmOpen,
    setDeleteConfirmOpen,
    setPendingDeleteVersionId,
    pendingDeleteVersionId,
    deletingVersionId,
    unremovedVersions,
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

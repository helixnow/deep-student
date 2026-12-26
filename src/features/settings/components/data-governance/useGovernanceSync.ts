import { useState, useCallback, useEffect, useRef, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { DataGovernanceApi, type PruneGapResponse } from '@/api/dataGovernance';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { addTypedEventListener } from '@/events';
import { DATA_GOVERNANCE_EVENTS, notifyLocalDataChange } from '@/events/dataGovernance';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { createFailedSyncProgress, refreshSyncConflictCount, useGlobalSyncStore } from '@/stores/syncStatusStore';
import {
  hasCompleteSyncStatus,
  type ConflictDetectionResponse,
  type MergeStrategy,
  type SyncExecutionResponse,
  type SyncProgress,
  type SyncProgressDirection,
  type SyncStatusResponse,
} from '@/types/dataGovernance';
import { getErrorMessage } from '@/utils/errorUtils';
import * as cloudApi from '@/utils/cloudStorageApi';
import { probeStoredCloudConfigured } from '../QuickSyncNowButton';
import { readQuarantineCount } from '../cloud-sync/syncOutcome';
import { useManualSyncPreflight, confirmManualSync, getFailedSyncRequest, readSyncDestination } from '../cloud-sync/syncRetry';
import { formatFriendlySyncError, notifyErrorDeduped } from './localizeCloudError';

// The entry-point retry cache is filled after onRunSync resolves. Publish
// the same public request with the error for the synchronous store render.
type DashboardSyncProgress = SyncProgress & {
  dashboardRequest?: ReturnType<typeof getFailedSyncRequest>;
};

interface SyncFeedback {
  logError: (message: string, error: unknown) => void;
  checkGap: (gap: PruneGapResponse) => void;
  reportFailure: (result: Pick<SyncExecutionResponse, 'error_message'>) => string | null;
}

function readCloudSyncSummary() {
  const destination = readSyncDestination();
  return destination ? { provider: destination.provider, root: destination.root, destination } : null;
}

const loadCloudSyncConfig = () => cloudApi.loadStoredCloudStorageConfigWithCredentials();

export function useGovernanceSync({ checkGap, reportFailure, logError }: SyncFeedback) {
  const { t, i18n } = useTranslation(['data', 'common', 'sync']);
  const tRef = useRef(t);
  tRef.current = t;
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const syncStatusGeneration = useRef(0);
  const [verificationIssue, setVerificationIssue] = useState<'quarantine' | 'status' | null>(null);
  const [conflicts, setConflicts] = useState<ConflictDetectionResponse | null | 'checking'>(null);
  // 云端同步状态：进度与「正在同步」都在全局 store（#447）——本面板是 lazy
  // 渲染的设置栏目，切栏目会被卸载；进度由应用级事件监听写入，重挂载后
  // 立即恢复显示。其他入口（设置页同步区块、自动同步）同步时本面板同样可见。
  const {
    progress: syncProgress, globalSyncing, isSyncRunning, syncCancelRequested, canCancelSync,
    unresolvedConflictCount, syncStrategy, setSyncStrategy,
  } = useGlobalSyncStore(useShallow(state => ({
    progress: state.progress,
    globalSyncing: state.isSyncing,
    isSyncRunning: state.isSyncing && state.source === 'data-governance',
    syncCancelRequested: state.cancelRequested,
    canCancelSync: state.cancelTarget !== null,
    unresolvedConflictCount: state.unresolvedConflictCount ?? 0,
    syncStrategy: state.syncStrategy ?? 'keep_latest',
    setSyncStrategy: state.setSyncStrategy,
  })));

  const handleCancelSync = useCallback(async () => {
    const { cancelTarget, cancelRequested, requestCancel } = useGlobalSyncStore.getState();
    if (!cancelTarget || cancelRequested) return;
    await requestCancel();
    const current = useGlobalSyncStore.getState();
    if (current.cancelTarget === cancelTarget && !current.cancelRequested) {
      showGlobalNotification('warning', t('data:governance.backup_cancel_failed'));
    }
  }, [t]);
  useEffect(() => {
    void useGlobalSyncStore?.getState?.()?.hydrateSyncStrategy?.();
  }, []);
  const syncInFlightRef = useRef(false);
  const [syncStatusLoading, setSyncStatusLoading] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const detecting = conflicts === 'checking';
  const syncLoading = syncStatusLoading || isSyncRunning || detecting || verifying;
  const detection = useRef<symbol | null>(null);
  const [cloudSyncSummary, setCloudSyncSummary] = useState(readCloudSyncSummary);
  const [cloudSyncConfigured, setCloudSyncConfigured] = useState(Boolean(cloudSyncSummary));
  const beginManualSync = useManualSyncPreflight('data-governance');
  const cloudConfigRequest = useRef(0);
  // The only safe retry is the request attached to this exact failed progress
  // object. A newly mounted dashboard has no direction of its own to replay.
  const failedRequest = getFailedSyncRequest(syncProgress);
  const otherDestination = failedRequest?.target && cloudSyncSummary?.destination &&
    JSON.stringify(failedRequest.target) !== JSON.stringify(cloudSyncSummary.destination);

  const invalidateConflicts = useCallback(() => {
    detection.current = null;
    setConflicts(null);
  }, []);

  const refreshCloudSyncConfigured = useCallback(async () => {
    const request = ++cloudConfigRequest.current;
    try {
      const resolved = await cloudApi.resolveCloudStorageConfig().catch(() => undefined);
      const config = resolved !== undefined ? resolved : (await loadCloudSyncConfig().catch(() => null));
      if (request !== cloudConfigRequest.current) return;
      if (config) {
        const destination = cloudApi.toSafeCloudStorageConfig(config);
        setCloudSyncConfigured(true);
        setCloudSyncSummary({ provider: config.provider, root: destination.root, destination });
        return destination;
      } else if (resolved === null) {
        const fallbackConfigured = await probeStoredCloudConfigured();
        if (request !== cloudConfigRequest.current) return;
        if (fallbackConfigured) {
          setCloudSyncConfigured(true);
          const cached = readCloudSyncSummary();
          if (cached) setCloudSyncSummary(cached);
        } else {
          setCloudSyncConfigured(false);
          setCloudSyncSummary(null);
        }
        return null;
      } else {
        const cached = readCloudSyncSummary();
        setCloudSyncConfigured(Boolean(cached));
        setCloudSyncSummary(cached);
      }
    } catch (error: unknown) {
      if (request !== cloudConfigRequest.current) return;
      logError('读取云存储配置失败:', error);
      const cached = readCloudSyncSummary();
      setCloudSyncConfigured(Boolean(cached));
    }
  }, [logError]);

  const handleCloudConfigChanged = useCallback(() => {
    invalidateConflicts();
    setVerificationIssue(null);
    setCloudSyncSummary(readCloudSyncSummary());
    void refreshCloudSyncConfigured();
  }, [invalidateConflicts, refreshCloudSyncConfigured]);

  useEffect(() => {
    void refreshCloudSyncConfigured();
    const unsubscribe = addTypedEventListener(DATA_GOVERNANCE_EVENTS.CLOUD_CONFIG_CHANGED, handleCloudConfigChanged);
    return () => {
      unsubscribe();
      detection.current = null;
      syncStatusGeneration.current += 1;
      cloudConfigRequest.current += 1;
    };
  }, [refreshCloudSyncConfigured, handleCloudConfigChanged]);

  // 加载同步状态（silent=true 用于后台轮询和本地变更事件刷新，避免闪烁 loading 或重复报错）
  const loadSyncStatus = useCallback(async (options?: { silent?: boolean }) => {
    const generation = ++syncStatusGeneration.current;
    const silent = options?.silent === true;
    if (!silent) setSyncStatusLoading(true);
    // 每次加载同步状态时重新读取云存储配置，保证配置变更后及时反映
    const cachedSummary = readCloudSyncSummary();
    if (cachedSummary) {
      setCloudSyncSummary(cachedSummary);
    }
    const destination = refreshCloudSyncConfigured();
    try {
      const status = await DataGovernanceApi.getSyncStatus();
      if (generation !== syncStatusGeneration.current) return;
      setSyncStatus(status);
      return { status, destination };
    } catch (error: unknown) {
      if (generation !== syncStatusGeneration.current) return;
      setSyncStatus(null);
      logError('加载同步状态失败:', error);
      if (!silent) {
        notifyErrorDeduped('error', formatFriendlySyncError(getErrorMessage(error), tRef.current, i18n?.language));
      }
    } finally {
      if (generation === syncStatusGeneration.current) setSyncStatusLoading(false);
    }
  }, [refreshCloudSyncConfigured, i18n?.language, logError]);

  // Only the submitting panel performs its own final read. Other instances
  // must still observe the global local-change event after navigation.
  const refreshSyncTab = useCallback((silent = false) => {
    if (!syncInFlightRef.current) void loadSyncStatus({ silent });
  }, [loadSyncStatus]);

  const onRefresh = useCallback(() => refreshSyncTab(), [refreshSyncTab]);

  const verifySyncCompletion = useCallback(async (detected = 0) => {
    const quarantine = await readQuarantineCount();
    const conflicts = await refreshSyncConflictCount(detected);
    const snapshot = await loadSyncStatus({ silent: true });
    // The local counters often finish before the host configuration read.
    // Wait for both before accepting a pairing or reporting full completion.
    const destination = await snapshot?.destination;
    const issue = quarantine === null ? 'quarantine'
      : conflicts === null || !snapshot?.status || !hasCompleteSyncStatus(snapshot.status) || destination === undefined
        ? 'status' : null;
    setVerificationIssue(issue);
    return { quarantine, conflicts, issue, destination };
  }, [loadSyncStatus]);

  const retryVerification = useCallback(async (event: MouseEvent<HTMLButtonElement>) => {
    if (syncLoading || useGlobalSyncStore.getState().isSyncing) return;
    const trigger = event.currentTarget;
    // Keep the panel reference: a successful check unmounts its button.
    const panel = trigger.closest<HTMLElement>('[role="tabpanel"]');
    const wasFocused = document.activeElement === trigger;
    setVerifying(true);
    try {
      // A committed transfer must never be replayed just to refresh its checks.
      const { quarantine, issue } = await verifySyncCompletion();
      if (quarantine) notifyLocalDataChange();
      if (!issue && wasFocused && (document.activeElement === trigger || document.activeElement === document.body)) {
        panel?.focus({ preventScroll: true });
      }
    } finally {
      setVerifying(false);
    }
  }, [syncLoading, verifySyncCompletion]);

  const warnNotConfigured = useCallback(() => {
    showGlobalNotification('warning', t('data:governance.cloud_sync_not_configured'),
      t('data:governance.cloud_sync_configure_now'));
  }, [t]);

  // 执行云端同步（带进度事件）
  const runCloudSync = useCallback(async (
    direction: SyncProgressDirection,
    _strategy: MergeStrategy,
    confirmedTarget?: cloudApi.SafeCloudStorageConfig,
    previewId?: string
  ): Promise<boolean> => {
    const maintenanceBlocked = () => {
      if (!useSystemStatusStore.getState().maintenanceMode) return false;
      showGlobalNotification('warning', t('common:maintenance.banner_description'));
      return true;
    };
    if (maintenanceBlocked()) return false;
    const preflight = beginManualSync();
    if (!preflight) {
      showGlobalNotification('warning', t('data:governance.sync_already_running'));
      return false;
    }
    invalidateConflicts();
    syncInFlightRef.current = true;
    // 结束时保留展示的进度：失败时带 error，供面板继续显示错误结论
    let target = confirmedTarget ?? readSyncDestination();
    let finalProgress: DashboardSyncProgress | null = null;
    const failWith = (result: Pick<SyncExecutionResponse, 'error_message'>) => {
      const message = reportFailure(result);
      if (message === null) return false;
      finalProgress = {
        ...createFailedSyncProgress(useGlobalSyncStore.getState().progress, message),
        dashboardRequest: { direction, target },
      };
      return true;
    };
    let succeeded = false;
    let syncMaintenanceGeneration: number | null = null;

    try {
      // Header and retry actions can capture a choice that is still being saved.
      const strategy = await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy());
      const cloudConfig = await preflight.wait(loadCloudSyncConfig());
      if (!cloudConfig) {
        setCloudSyncConfigured(false);
        warnNotConfigured();
        return false;
      }
      const showDestination = (destination: cloudApi.SafeCloudStorageConfig | null) => {
        // Publish only the public fields to this view. An older background
        // refresh must not overwrite the destination the user is reviewing.
        cloudConfigRequest.current += 1;
        setCloudSyncConfigured(Boolean(destination));
        setCloudSyncSummary(destination && { provider: destination.provider, root: destination.root, destination });
      };
      const destination = cloudApi.toSafeCloudStorageConfig(cloudConfig);
      showDestination(destination);
      // Keep the original confirmed target even if the cache was cold.
      target ??= destination;

      // The account or root may have changed in another window since confirmation.
      if (((direction === 'initialize_empty' || direction === 'upload_missing') && !confirmedTarget)
        || useGlobalSyncStore.getState().hasUnsavedCloudDraft
        || (target && !cloudApi.matchesCloudDestination(cloudConfig, target))) {
        throw new Error(t('data:governance.initialize_target_changed'));
      }
      if (direction === 'upload_missing' && !previewId) {
        throw new Error(t('data:governance.missing_preview_stale'));
      }

      // 同步断层预检必须 fail-close。检测本身失败也不能继续，因为此时无法
      // 证明本地游标仍被云端历史覆盖。
      if (direction === 'download' || direction === 'bidirectional') {
        checkGap(await preflight.wait(DataGovernanceApi.detectPruneGap(cloudConfig)));
      }

      if (maintenanceBlocked()) return false;
      useSystemStatusStore.getState().enterMaintenanceMode(t('data:governance.maintenance_sync'));
      syncMaintenanceGeneration = useSystemStatusStore.getState().maintenanceGeneration;

      // 进度由应用级监听写入全局 store（不绑定本组件实例）；成功与否以命令
      // 返回结果为准
      // Keep cancellation local until listener setup and the final checks finish.
      const result = await preflight.wait(DataGovernanceApi.runSyncWithProgress(
        direction, cloudConfig, strategy, direction === 'upload_missing' ? previewId : undefined,
        confirmManualSync(cloudConfig, t('data:governance.sync_settings_changed'),
          () => syncMaintenanceGeneration === useSystemStatusStore.getState().maintenanceGeneration,
          preflight, showDestination),
      ));

      if (result.success === true) {
        const { quarantine: unresolvedQuarantine, conflicts: effectiveConflictCount, issue, destination } =
          await verifySyncCompletion(result.conflicts_detected);
        notifyLocalDataChange();
        if (destination === null || (destination && !cloudApi.matchesCloudDestination(cloudConfig, destination))) {
          showGlobalNotification('warning', t('data:governance.initialize_target_changed'));
        } else if (result.error_message) {
          showGlobalNotification('warning', formatFriendlySyncError(result.error_message, t, i18n?.language));
        } else if (unresolvedQuarantine === null) {
          showGlobalNotification('warning', t('data:governance.quarantine_read_error'));
        } else if (unresolvedQuarantine > 0) {
          showGlobalNotification('warning', t('data:governance.sync_partial_with_quarantine', {
            count: unresolvedQuarantine,
          }));
        } else if (result.skipped_changes) {
          showGlobalNotification('warning', t('data:governance.sync_partial_with_skipped', {
            skipped: result.skipped_changes,
          }));
        } else if (effectiveConflictCount !== null && effectiveConflictCount > 0) {
          showGlobalNotification(
            'warning',
            t('data:governance.sync_completed_with_conflicts', {
              count: effectiveConflictCount,
            }),
          );
        } else if (issue) {
          showGlobalNotification('warning', t('data:governance.presync_partial'));
        } else {
          succeeded = true;
          showGlobalNotification('success', direction === 'upload_missing'
            ? t('data:governance.missing_upload_complete', { count: result.changes_uploaded })
            : t('data:governance.sync_success'));
        }
      } else if (failWith(result)) {
        await loadSyncStatus();
      } else {
        // Cancellation frees the host slot immediately, even if a read stalls.
        void loadSyncStatus({ silent: true });
      }
      return succeeded;
    } catch (error) {
      if (preflight.signal.aborted) showGlobalNotification('info', t('data:governance.sync_cancelled'));
      else failWith({ error_message: getErrorMessage(error) });
      return false;
    } finally {
      syncInFlightRef.current = false;
      useGlobalSyncStore.getState().endSync(finalProgress);
      if (syncMaintenanceGeneration === useSystemStatusStore.getState().maintenanceGeneration) {
        useSystemStatusStore.getState().exitMaintenanceMode();
      }
    }
  }, [beginManualSync, checkGap, invalidateConflicts, loadSyncStatus, reportFailure,
    verifySyncCompletion, warnNotConfigured, i18n?.language, t]);

  // A check belongs to one destination. A configuration change releases its
  // controls immediately and late replies cannot publish or finish a newer read.
  const detectConflicts = useCallback(async () => {
    if (syncInFlightRef.current || detection.current) {
      showGlobalNotification('warning', t(syncInFlightRef.current
        ? 'data:governance.sync_already_running' : 'data:governance.detect_conflicts_running'));
      return;
    }
    const check = Symbol();
    detection.current = check;
    setConflicts('checking');
    let next: ConflictDetectionResponse | null = null;
    try {
      const cloudConfig = await loadCloudSyncConfig();
      if (detection.current !== check) return;
      if (!cloudConfig) return warnNotConfigured();
      const [result, recordGroups] = await Promise.all([
        DataGovernanceApi.detectConflicts(undefined, cloudConfig),
        refreshSyncConflictCount(),
      ]);
      if (detection.current !== check) return;
      const unresolved = Math.max(result.record_conflict_count ?? 0, recordGroups ?? 0);
      const mergedResult: ConflictDetectionResponse = {
        ...result,
        record_conflict_count: unresolved,
        has_conflicts: Boolean(result.has_conflicts || unresolved > 0 || result.needs_migration),
      };
      if (recordGroups === null && !mergedResult.has_conflicts) {
        showGlobalNotification('warning', t('data:governance.presync_partial'));
        return;
      }
      next = mergedResult;

      showGlobalNotification(
        mergedResult.has_conflicts ? 'warning' : 'success',
        mergedResult.has_conflicts
          ? t('data:governance.conflicts_found')
          : t('data:governance.no_conflicts')
      );
    } catch (error: unknown) {
      if (detection.current !== check) return;
      notifyErrorDeduped('error', formatFriendlySyncError(getErrorMessage(error), t, i18n?.language));
    } finally {
      if (detection.current === check) {
        detection.current = null;
        setConflicts(next);
      }
    }
  }, [warnNotConfigured, i18n?.language, t]);

  return {
    syncProgress, isSyncRunning, globalSyncing, unresolvedConflictCount, cloudSyncConfigured,
    verificationIssue, retryVerification, syncLoading, refreshSyncTab, loadSyncStatus,
    runQuickSync: () => runCloudSync('bidirectional', syncStrategy),
    tab: {
      syncStatus, conflicts: detecting ? null : conflicts, loading: syncLoading, statusLoading: syncStatusLoading,
      onRefresh, onDetectConflicts: detectConflicts, unresolvedConflictCount,
      cloudSyncConfigured, cloudSyncSummary, syncRunning: isSyncRunning || globalSyncing,
      syncProgress: otherDestination ? null : syncProgress, syncCancelRequested,
      onCancelSync: canCancelSync ? handleCancelSync : undefined,
      syncStrategy, onSyncStrategyChange: setSyncStrategy, onCloudConfigChanged: handleCloudConfigChanged,
      onRunSync: runCloudSync,
      onRetrySync: failedRequest?.target && !otherDestination &&
        failedRequest.direction !== 'initialize_empty' && failedRequest.direction !== 'upload_missing'
        ? () => runCloudSync(failedRequest.direction, syncStrategy, failedRequest.target) : undefined,
    },
  };
}

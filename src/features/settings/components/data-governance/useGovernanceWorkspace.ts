import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { DataGovernanceApi } from '@/api/dataGovernance';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, useAppEvent } from '@/events';
import { DATA_GOVERNANCE_EVENTS } from '@/events/dataGovernance';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import type { AuditLogResponse, AuditOperationType, AuditStatus, DashboardTab } from '@/types/dataGovernance';
import { getErrorMessage } from '@/utils/errorUtils';

function refreshUnresolvedConflicts() {
  void useGlobalSyncStore.getState().refreshUnresolvedConflictCount?.();
}

const PAGE_SIZE = 50;

function useAuditSession() {
  const [logs, setLogs] = useState<AuditLogResponse[]>([]);
  const [total, setTotal] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const filter = useRef<{ operationType?: AuditOperationType; status?: AuditStatus }>({});
  const revision = useRef(0);

  // Prefetch, filtering and pagination replace each other. A stale page cannot
  // append rows, announce an error or stop a newer request's loading state.
  const read = useCallback(async (limit: number, offset?: number) => {
    const { operationType, status } = filter.current;
    const request = ++revision.current;
    const silent = offset === undefined;
    if (!silent) setLoading(true);
    try {
      const result = silent
        ? await DataGovernanceApi.getAuditLogs(operationType, status, limit)
        : await DataGovernanceApi.getAuditLogs(operationType, status, limit, offset);
      if (request !== revision.current) return;
      const page = Array.isArray(result) ? result : Array.isArray(result?.logs) ? result.logs : [];
      setLogs(previous => offset ? [...previous, ...page] : page);
      if (typeof result?.total === 'number') setTotal(result.total);
      else if (!offset) setTotal(page.length);
      setLoadError(null);
    } catch (error) {
      if (request !== revision.current) return;
      const message = getErrorMessage(error);
      if (!offset) setLoadError(message);
      if (!silent) showGlobalNotification('error', message);
    } finally {
      if (!silent && request === revision.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void read(PAGE_SIZE);
    return () => { revision.current += 1; };
  }, [read]);

  const onFilterChange = useCallback((operationType?: AuditOperationType, status?: AuditStatus) => {
    filter.current = { operationType, status };
    return read(PAGE_SIZE, 0);
  }, [read]);

  return {
    logs, loading, total, loadError, onFilterChange,
    onRefresh: () => read(Math.max(PAGE_SIZE, logs.length), 0),
    onLoadMore: () => read(PAGE_SIZE, logs.length),
    hasMore: logs.length < total,
  };
}

interface Workspace {
  embedded: boolean;
  isSyncRunning: boolean;
  isBackupRunning: boolean;
  cloudSyncConfigured: boolean;
  loadOverviewData: () => void;
  loadBackups: () => void;
  loadResumableJobs: () => void;
  loadSyncStatus: (options?: { silent?: boolean }) => void;
  refreshSyncTab: (silent?: boolean) => void;
}

export function useGovernanceWorkspace({
  embedded, isSyncRunning, isBackupRunning, cloudSyncConfigured,
  loadOverviewData, loadBackups, loadResumableJobs, loadSyncStatus, refreshSyncTab,
}: Workspace) {
  const {
    maintenanceMode, maintenanceReason, maintenanceRequiresRestart,
  } = useSystemStatusStore(useShallow(state => ({
    maintenanceMode: state.maintenanceMode,
    maintenanceReason: state.maintenanceReason,
    maintenanceRequiresRestart: state.maintenanceRequiresRestart,
  })));
  const [activeTab, select] = useState<DashboardTab>('overview');
  const [syncTabVisited, setSyncTabVisited] = useState(false);
  const [externalConflictJumpSignal, setExternalConflictJumpSignal] = useState(0);
  const [showCloudSettingsEditor, setShowCloudSettingsEditor] = useState(false);
  const audit = useAuditSession();
  const loadAuditLogs = audit.onFilterChange;
  const frame = useRef<number | null>(null);
  const cancelScroll = useCallback(() => {
    if (frame.current !== null) window.cancelAnimationFrame?.(frame.current);
    frame.current = null;
  }, []);
  useEffect(() => cancelScroll, [cancelScroll]);

  // Deep links, local actions and maintenance navigation share one transition.
  const setActiveTab = useCallback((next: DashboardTab) => {
    cancelScroll();
    if (next === 'sync') setSyncTabVisited(true);
    select(next);
  }, [cancelScroll]);

  const jumpToRecordConflicts = useCallback(() => {
    setActiveTab('sync');
    setExternalConflictJumpSignal(n => n + 1);
  }, [setActiveTab]);

  const loadActiveTab = useCallback(() => {
    switch (activeTab) {
      case 'overview':
        void loadOverviewData();
        break;
      case 'recovery':
        void loadBackups();
        break;
      case 'backup':
        void loadBackups();
        void loadResumableJobs();
        break;
      case 'sync':
        void loadSyncStatus();
        break;
      case 'audit':
        void loadAuditLogs();
        break;
    }
  }, [
    activeTab,
    loadOverviewData,
    loadBackups,
    loadResumableJobs,
    loadSyncStatus,
    loadAuditLogs,
  ]);

  useRefreshOnReturn(() => activeTab === 'audit' ? audit.onRefresh() : loadActiveTab());
  useEffect(loadActiveTab, [loadActiveTab]);

  useEffect(() => {
    if (embedded) return;
    void loadBackups();
    void loadSyncStatus({ silent: true });
  }, [embedded, loadBackups, loadSyncStatus]);

  useEffect(() => {
    if (activeTab !== 'sync') return;
    const refreshSilently = () => refreshSyncTab(true);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshSilently();
      }
    };
    const intervalId = window.setInterval(refreshSilently, 5000);
    const unsubscribe = registerEventEntries([
      { target: 'window', type: DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, listener: refreshSilently },
      { target: 'window', type: 'focus', listener: refreshSilently },
      { target: 'document', type: 'visibilitychange', listener: handleVisibility },
    ]);
    return () => {
      window.clearInterval(intervalId);
      unsubscribe();
    };
  }, [activeTab, refreshSyncTab]);

  const revealActiveMaintenanceDetail = useCallback(() => {
    const reason = maintenanceReason ?? '';
    if (isSyncRunning || /同步|sync/i.test(reason)) {
      setActiveTab('sync');
    } else if (isBackupRunning) {
      setActiveTab('backup');
    } else if (maintenanceRequiresRestart) {
      setActiveTab('recovery');
    } else if (/云|cloud/i.test(reason)) {
      setActiveTab('sync');
      setShowCloudSettingsEditor(true);
    } else if (/恢复|restore/i.test(reason)) {
      setActiveTab('recovery');
    } else if (maintenanceMode) {
      setActiveTab(cloudSyncConfigured ? 'sync' : 'backup');
      if (cloudSyncConfigured) setShowCloudSettingsEditor(true);
    }
    const scrollDetailPanel = () => {
      frame.current = null;
      const target = document.querySelector<HTMLElement>(
        '[data-testid="active-sync-progress-panel"], [data-testid="cloud-op-progress-panel"], [data-testid="active-backup-progress-panel"], [data-testid="sync-status-overview-card"], [data-testid="recovery-quick-actions"]',
      );
      target?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    };
    if (typeof window.requestAnimationFrame === 'function') {
      frame.current = window.requestAnimationFrame(scrollDetailPanel);
    } else {
      scrollDetailPanel();
    }
  }, [setActiveTab, cloudSyncConfigured, isBackupRunning, isSyncRunning,
    maintenanceMode, maintenanceReason, maintenanceRequiresRestart]);

  useAppEvent(
    APP_EVENTS.SETTINGS_NAVIGATE_TAB,
    (detail) => {
      if (
        (detail.tab === 'data-governance' || (detail.tab as string) === 'data') &&
        !detail.dataGovernanceTab &&
        (maintenanceMode || isSyncRunning || isBackupRunning)
      ) {
        revealActiveMaintenanceDetail();
      }
    },
    [revealActiveMaintenanceDetail, maintenanceMode, isSyncRunning, isBackupRunning],
  );

  useEffect(refreshUnresolvedConflicts, []);
  useEventRegistry([
    { target: 'window', type: DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE, listener: refreshUnresolvedConflicts },
    { target: 'window', type: DATA_GOVERNANCE_EVENTS.JUMP_TO_CONFLICTS, listener: jumpToRecordConflicts },
  ], [jumpToRecordConflicts]);

  return {
    activeTab, setActiveTab, syncTabVisited, audit, jumpToRecordConflicts, externalConflictJumpSignal,
    maintenanceMode, maintenanceReason, revealActiveMaintenanceDetail, showCloudSettingsEditor,
    setShowCloudSettingsEditor, toggleCloudStorageSettingsEditor: () => setShowCloudSettingsEditor(open => !open),
  };
}

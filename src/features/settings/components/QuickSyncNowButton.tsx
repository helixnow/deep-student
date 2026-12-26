import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowsLeftRight, CircleNotch, Warning } from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { DsButton } from '@/components/ui/DsButton';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DataGovernanceApi, runSyncWithProgress } from '@/api/dataGovernance';
import * as cloudApi from '@/utils/cloudStorageApi';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { APP_EVENTS, dispatchAppEvent, dispatchTypedEvent } from '@/events';
import { DATA_GOVERNANCE_EVENTS, notifyLocalDataChange } from '@/events/dataGovernance';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  localizeCloudStorageError,
  notifyErrorDeduped,
} from './data-governance/localizeCloudError';
import { cn } from '@/lib/utils';
import { useManualSyncPreflight, confirmManualSync, readSyncDestination, runWithSyncRequest } from './cloud-sync/syncRetry';
import { isSyncCancellation, readQuarantineCount } from './cloud-sync/syncOutcome';

export async function probeStoredCloudConfigured(options?: {
  allowBackendResolve?: boolean;
}): Promise<boolean> {
  try {
    const cached = cloudApi.loadStoredCloudStorageConfigSafe();
    if (cached && typeof cached === 'object') return true;
  } catch {
    // Ignore storage read failure
  }
  if (options?.allowBackendResolve !== false) {
    try {
      const resolved = await cloudApi.resolveCloudStorageConfig();
      if (resolved && typeof resolved === 'object') return true;
    } catch {
      // Ignore backend resolution failure
    }
    return false;
  }
  try {
    const ssot = await cloudApi.getCloudConfigSsot();
    return Boolean(ssot?.configured && ssot.config);
  } catch {
    // Ignore when Tauri IPC is unavailable in isolated unit tests
    return false;
  }
}

export interface QuickSyncNowButtonProps {
  /** Optional explicit cloudConfigured flag from parent state */
  cloudConfiguredOverride?: boolean;
  /** Optional custom sync trigger (e.g. DataGovernanceDashboard's runCloudSync) */
  onSyncTrigger?: () => void | boolean | Promise<void | boolean>;
  /** Custom testid for unambiguous test targeting */
  dataTestId?: string;
  /** 父容器已展示持久化未解决冲突横幅时隐藏重复徽章 */
  hideConflictBadge?: boolean;
  className?: string;
}

export const QuickSyncNowButton: React.FC<QuickSyncNowButtonProps> = ({
  cloudConfiguredOverride,
  onSyncTrigger,
  dataTestId = 'settings-quick-sync-now-btn',
  hideConflictBadge = false,
  className,
}) => {
  const { t, i18n } = useTranslation(['sync', 'data', 'common']);
  const isSyncing = useGlobalSyncStore((state) => state.isSyncing);
  const unresolvedConflictCount = useGlobalSyncStore((state) => state.unresolvedConflictCount ?? 0);
  const { enterMaintenanceMode, exitMaintenanceMode } = useSystemStatusStore(
    useShallow((state) => ({
      enterMaintenanceMode: state.enterMaintenanceMode,
      exitMaintenanceMode: state.exitMaintenanceMode,
    })),
  );

  const [storedConfigured, setStoredConfigured] = useState<boolean>(() => {
    try {
      return Boolean(cloudApi.loadStoredCloudStorageConfigSafe());
    } catch {
      return false;
    }
  });
  const [localRunning, setLocalRunning] = useState(false);
  const probeSeqRef = useRef(0);

  const refreshConfigured = useCallback(async () => {
    const seq = ++probeSeqRef.current;
    const found = await probeStoredCloudConfigured();
    if (seq === probeSeqRef.current) {
      setStoredConfigured(found);
    }
  }, []);

  const refreshConflictCount = useCallback(() => {
    const refreshFn = useGlobalSyncStore?.getState?.()?.refreshUnresolvedConflictCount;
    if (typeof refreshFn === 'function') {
      void refreshFn();
    }
  }, []);

  useEffect(() => {
    refreshConflictCount();
  }, [refreshConflictCount]);

  useEffect(() => {
    if (cloudConfiguredOverride !== undefined) return;
    void refreshConfigured();
  }, [cloudConfiguredOverride, refreshConfigured]);

  useEventRegistry(
    [
      {
        target: 'window',
        type: DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE,
        listener: () => { refreshConflictCount(); },
      },
      ...(cloudConfiguredOverride === undefined
        ? [
            {
              target: 'window' as const,
              type: DATA_GOVERNANCE_EVENTS.CLOUD_CONFIG_CHANGED,
              listener: () => { void refreshConfigured(); },
            },
            {
              target: 'window' as const,
              type: 'storage',
              listener: () => { void refreshConfigured(); },
            },
            {
              target: 'window' as const,
              type: 'focus',
              listener: () => {
                void refreshConfigured();
                refreshConflictCount();
              },
            },
          ]
        : []),
    ],
    [cloudConfiguredOverride, refreshConfigured, refreshConflictCount],
  );

  const handleOpenConflicts = useCallback(() => {
    const route = { tab: 'data-governance', dataGovernanceTab: 'sync' } as const;
    useSettingsShellStore.getState().applySettingsRoute(route);
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, route);
    dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.JUMP_TO_CONFLICTS);
  }, []);

  const effectiveConfigured =
    cloudConfiguredOverride !== undefined
      ? Boolean(cloudConfiguredOverride || storedConfigured)
      : storedConfigured;

  const beginManualSync = useManualSyncPreflight('settings-quick-sync');
  const handleQuickSync = useCallback(async () => {
    if (isSyncing || localRunning || useGlobalSyncStore.getState().isSyncing) return;
    if (useGlobalSyncStore.getState().hasUnsavedCloudDraft) {
      showGlobalNotification('warning', t('data:governance.unsaved_cloud_draft_sync_warning'));
      return;
    }

    const { strategySave } = useGlobalSyncStore.getState();
    if (strategySave === 'saving' || useGlobalSyncStore.getState().refreshStrategyReview()) {
      showGlobalNotification('warning', t(strategySave === 'saving' ? 'common:saving' : 'data:governance.sync_strategy_review'));
      return;
    }
    setLocalRunning(true);
    try {
      const target = readSyncDestination();
      if (onSyncTrigger) {
        await runWithSyncRequest({ direction: 'bidirectional', target }, onSyncTrigger);
        return;
      }
      const preflight = beginManualSync();
      if (!preflight) {
        showGlobalNotification('warning', t('data:governance.sync_already_running'));
        return;
      }

      let syncGeneration: number | null = null;
      try {
        const cloudConfig = await preflight.wait(cloudApi.loadStoredCloudStorageConfigWithCredentials());
        if (!cloudConfig) {
          setStoredConfigured(false);
          showGlobalNotification('warning', t('data:governance.cloud_sync_not_configured'));
          return;
        }
        setStoredConfigured(true);
        if (target && !cloudApi.matchesCloudDestination(cloudConfig, target)) {
          showGlobalNotification('warning', t('data:governance.initialize_target_changed'));
          return;
        }
        if (useSystemStatusStore.getState().maintenanceMode) {
          showGlobalNotification('warning', t('common:maintenance.banner_description'));
          return;
        }
        enterMaintenanceMode(t('data:governance.maintenance_sync'));
        syncGeneration = useSystemStatusStore.getState().maintenanceGeneration;
        const gap = await preflight.wait(DataGovernanceApi.detectPruneGap(cloudConfig));
        if (syncGeneration !== useSystemStatusStore.getState().maintenanceGeneration) {
          showGlobalNotification('warning', t('common:maintenance.banner_description'));
          return;
        }
        if (typeof gap?.has_gap !== 'boolean') throw new Error(t('data:governance.sync_failed'));
        if (gap.has_gap) {
          throw new Error(
            gap.gap_details ??
              t('data:governance.sync_prune_gap_warning', {
                since: gap.since_version,
                minAvail: gap.min_available_version ?? 0,
              }),
          );
        }

        const strategy = await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy());
        if (syncGeneration !== useSystemStatusStore.getState().maintenanceGeneration) return;
        if (useGlobalSyncStore.getState().hasUnsavedCloudDraft) {
          showGlobalNotification('warning', t('data:governance.unsaved_cloud_draft_sync_warning'));
          return;
        }
        const result = await runSyncWithProgress('bidirectional', cloudConfig, strategy, undefined,
          confirmManualSync(cloudConfig, t('data:governance.sync_settings_changed'),
            () => syncGeneration === useSystemStatusStore.getState().maintenanceGeneration, preflight));
        if (!result.success && isSyncCancellation(result.error_message)) {
          showGlobalNotification('info', t('data:governance.sync_cancelled'));
          return;
        }
        const quarantineCount = await readQuarantineCount();
        let liveConflictCount = 0;
        try {
          const refreshFn = useGlobalSyncStore?.getState?.()?.refreshUnresolvedConflictCount;
          if (typeof refreshFn === 'function') {
            liveConflictCount = await refreshFn();
          }
        } catch {
          // Ignore optional conflict query error
        }
        const effectiveConflictCount = Math.max(liveConflictCount, result.conflicts_detected ?? 0);
        if (effectiveConflictCount > liveConflictCount) {
          useGlobalSyncStore?.getState?.()?.setUnresolvedConflictCount?.(effectiveConflictCount);
        }

        notifyLocalDataChange();

        if (
          result.success &&
          !result.error_message &&
          (result.skipped_changes ?? 0) === 0 &&
          quarantineCount === 0
        ) {
          if (effectiveConflictCount > 0) {
            showGlobalNotification(
              'warning',
              t('data:governance.sync_completed_with_conflicts', {
                count: effectiveConflictCount,
              }),
            );
          } else {
            showGlobalNotification('success', t('data:sync_settings.sync_success'));
          }
          return;
        }

        const message =
          result.error_message ??
          (!result.success ? t('data:sync_settings.sync_failed')
            : quarantineCount === null ? t('data:governance.quarantine_read_error')
            : quarantineCount > 0
            ? t('data:governance.sync_partial_with_quarantine', { count: quarantineCount })
            : t('data:governance.sync_partial_with_skipped', {
                skipped: result.skipped_changes ?? 0,
              }));

        if (result.success) {
          showGlobalNotification(
            'warning',
            localizeCloudStorageError(message, t, i18n?.language),
          );
        } else {
          notifyErrorDeduped(
            'error',
            localizeCloudStorageError(
              `${t('data:sync_settings.sync_failed')}: ${message}`,
              t,
              i18n?.language,
            ),
          );
        }
      } catch (error) {
        if (!preflight.signal.aborted) throw error;
        showGlobalNotification('info', t('data:governance.sync_cancelled'));
      } finally {
        useGlobalSyncStore.getState().endSync();
        if (syncGeneration === useSystemStatusStore.getState().maintenanceGeneration) {
          exitMaintenanceMode();
        }
      }
    } catch (error: unknown) {
      const raw = getErrorMessage(error);
      if (isSyncCancellation(raw)) {
        showGlobalNotification('info', t('data:governance.sync_cancelled'));
      } else {
        notifyErrorDeduped(
          'error',
          `${t('data:sync_settings.sync_failed')}: ${localizeCloudStorageError(
            error,
            t,
            i18n?.language,
          )}`,
        );
      }
    } finally {
      setLocalRunning(false);
    }
  }, [beginManualSync, enterMaintenanceMode, exitMaintenanceMode, i18n?.language, isSyncing, localRunning, onSyncTrigger, t]);

  if (!effectiveConfigured && (hideConflictBadge || unresolvedConflictCount === 0)) {
    return null;
  }

  const busy = isSyncing || localRunning;

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      {!hideConflictBadge && unresolvedConflictCount > 0 && (
        <DsButton
          type="button"
          variant="warning"
          size="sm"
          data-testid="quick-sync-conflict-badge"
          onClick={handleOpenConflicts}
          aria-label={t('data:governance.unresolved_conflicts_banner_title', {
            count: unresolvedConflictCount,
          })}
          className="shrink-0 rounded-xl border-warning/45 bg-warning/15 px-2.5 text-xs font-medium text-warning hover:bg-warning/25"
        >
          <Warning size={14} className="mr-1 shrink-0" aria-hidden="true" />
          <span className="tabular-nums">
            {t('data:governance.unresolved_conflicts_badge', {
              count: unresolvedConflictCount,
            })}
          </span>
        </DsButton>
      )}
      {effectiveConfigured && (
        <DsButton
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          aria-busy={busy}
          data-testid={dataTestId}
          onClick={() => {
            void handleQuickSync();
          }}
          className={cn(
            'shrink-0 rounded-xl border-primary/40 bg-primary/12 px-3 font-medium text-primary hover:bg-primary/20',
            className,
          )}
        >
          {busy ? (
            <CircleNotch size={14} className="mr-1.5 animate-spin shrink-0" />
          ) : (
            <ArrowsLeftRight size={14} className="mr-1.5 shrink-0" />
          )}
          <span>{t('sync:syncNow', { defaultValue: '立即同步' })}</span>
        </DsButton>
      )}
    </div>
  );
};

export default QuickSyncNowButton;

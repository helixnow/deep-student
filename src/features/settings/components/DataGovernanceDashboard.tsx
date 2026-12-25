/**
 * 数据治理 Dashboard 组件
 *
 * 提供数据库状态概览、备份管理、同步状态、审计日志功能
 *
 * 子组件已拆分至 data-governance/ 目录：
 * - OverviewTab: 概览标签页
 * - BackupTab: 备份管理标签页
 * - SyncTab: 同步标签页
 * - AuditTab: 审计日志标签页
 */

import { useRefreshOnReturn } from '@/hooks/useRefreshOnReturn';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  Bug,
  CaretRight,
  Cloud,
  FileText,
  Gauge,
  HardDrive,
  Image,
  ArrowsClockwise,
  Warning,
  XCircle,
  Play,
  Database,
  Trash,
  CircleNotch,
  ShieldCheck,
  Upload,
  ArrowCounterClockwise,
} from '@phosphor-icons/react';

import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/shad/Tabs';
import { Badge } from '@/components/ui/shad/Badge';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import {
  DsAlertDialog,
  DsDialog,
  DsDialogDescription,
  DsDialogFooter,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { SecurityStatusIndicator } from '@/components/SecurityStatusIndicator';
import { SettingSection } from './SettingsCommon';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { isWebUiShell } from '@/utils/platform';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import * as cloudApi from '@/utils/cloudStorageApi';
import {
  formatFriendlySyncError,
  localizeBackendErrorText,
  localizeCloudStorageError,
  notifyErrorDeduped,
  shouldNotifyDeduped,
} from './data-governance/localizeCloudError';

import {
  DataGovernanceApi,
  type BackupJobEvent,
  type ResumableJob,
  type DiskSpaceCheckResponse,
} from '@/api/dataGovernance';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { MediaCacheSection } from './MediaCacheSection';
import { LanceOptimizationPanel } from './IndexMaintenanceSection';
import { GroupTitle } from './settingsTabPrimitives';
import { useShallow } from 'zustand/react/shallow';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { readQuarantineCount } from './cloud-sync/syncOutcome';
import { useManualSyncPreflight, confirmManualSync, getFailedSyncRequest, readSyncDestination } from './cloud-sync/syncRetry';
import {
  createFailedSyncProgress,
  pauseAutoSyncAfterRestore,
  refreshSyncConflictCount,
  useGlobalSyncStore,
} from '@/stores/syncStatusStore';
import { useBackupJobListener } from '@/hooks/useBackupJobListener';
import type {
  DashboardTab,
  HealthCheckResponse,
  MigrationStatusResponse,
  BackupInfoResponse,
  BackupVerifyResponse,
  AutoVerifyResponse,
  SyncStatusResponse,
  SyncProgressDirection,
  ConflictDetectionResponse,
  SyncProgress,
  AuditLogResponse,
  AuditOperationType,
  AuditStatus,
  MergeStrategy,
} from '@/types/dataGovernance';
import {
  INCREMENTAL_BACKUP_REMOVED_MESSAGE,
  INCREMENTAL_RESTORE_NOT_SUPPORTED_MESSAGE,
  formatBytes,
  formatTimestamp,
  getDatabaseDisplayName,
  hasCompleteSyncStatus,
} from '@/types/dataGovernance';
import { APP_EVENTS, useAppEvent } from '@/events';
import { QuickSyncNowButton, probeStoredCloudConfigured } from './QuickSyncNowButton';
import {
  BackupImportDialog,
  backupStorageError,
  buildSnapshotAriaLabelMap,
  classifyBackupImportError,
  clearPendingRestoreRestart,
  EMPTY_RESTORE_RESTART_NOTICES,
  extractRestoreRestartNotices,
  extractSnapshotName,
  type RestoreRestartNotices,
  RestoreSyncGuardNotice,
  canConfirmRestoreWithGuard,
  classifyRestoreManagedReview,
  evaluateRestoreSyncGuard,
  formatBackupImportError,
  formatSnapshotDisplayName,
  hasLiveManagedSyncPending,
  isManagedRestoreReviewRequiredError,
  isPreRestoreSafetySnapshot,
  isSyncStrategyUnavailable,
  isRestorableBackup,
  pruneImportedBackupNames,
  readImportedBackupNames,
  readPendingRestoreRestart,
  sameBackup,
  sanitizeImportedSourceName,
  writeImportedBackupNames,
  writePendingRestoreRestart,
} from './data-governance/BackupImportDialog';
import { open, save } from '@tauri-apps/plugin-dialog';
import { TauriAPI } from '@/utils/tauriApi';

// 拆分后的子组件
import { OverviewTab } from './data-governance/OverviewTab';
import { BackupProgressPanel, BackupTab, type BackupTabProps, type BackupJobOperation, type BackupVerificationStatus } from './data-governance/BackupTab';
import { SyncTab } from './data-governance/SyncTab';
import { AuditTab } from './data-governance/AuditTab';
import { ChatSessionArchiveTab } from './data-governance/ChatSessionArchiveTab';
import { DataMaintenanceSection } from './data-governance/DataMaintenanceSection';
import { RecoveryCenter } from '@/features/data-recovery/RecoveryCenter';
import {
  createPartialDegradationDebugIssues,
  setRecoveryDebugScenario,
  type RecoveryDebugScenario,
} from '@/features/data-recovery/debugRecoveryScenarios';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

/** 备份/恢复/导出/导入任务生命周期通知复用键：新状态原子替换在途 info，避免「已完成」与「进行中」同屏叠放 */
const BACKUP_JOB_NOTIFICATION_KEY = 'data-governance:backup-job';

const notifyBackupJobError = (message: string) => {
  if (!shouldNotifyDeduped('error', message)) return;
  showGlobalNotification('error', message, undefined, {
    replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
  });
};

/**
 * Debug 页签是否可见。
 *
 * 生产构建里该页签的每个控件都被 `disabled={!import.meta.env.DEV}` 灰掉，
 * 页签本身却照常渲染 —— 用户（移动端更只看得到一个虫子图标）点进去
 * 只会看到一屏无法操作的按钮。实现保留，入口只在开发构建暴露。
 */
const isDebugTabEnabled = (): boolean => import.meta.env.DEV;

// ==================== 调试面板（DEV only） ====================

export const DebugTab: React.FC = () => {
  const { t } = useTranslation(['data', 'common']);
  const { showMigrationStatus, clearMigrationStatus, setComponentHealth } = useSystemStatusStore(
    useShallow((state) => ({
      showMigrationStatus: state.showMigrationStatus,
      clearMigrationStatus: state.clearMigrationStatus,
      setComponentHealth: state.setComponentHealth,
    }))
  );
  const [flowRunning, setFlowRunning] = useState(false);
  const [slotCTestRunning, setSlotCTestRunning] = useState(false);
  const [slotDTestRunning, setSlotDTestRunning] = useState(false);
  const [slotCResult, setSlotCResult] = useState<{ success: boolean; report: string; finishedAt: string } | null>(null);
  const [slotDResult, setSlotDResult] = useState<{ success: boolean; report: string; finishedAt: string } | null>(null);
  const flowTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [showPurgeDialog, setShowPurgeDialog] = useState(false);
  const [isPurgeRunning, setIsPurgeRunning] = useState(false);
  const componentHealthBeforePreviewRef = useRef(
    useSystemStatusStore.getState().componentHealth,
  );
  const partialPreviewActiveRef = useRef(false);

  const openRecoveryScenario = useCallback((scenario: RecoveryDebugScenario) => {
    if (!import.meta.env.DEV) return;
    setRecoveryDebugScenario(scenario);
    window.location.reload();
  }, []);

  const previewPartialDegradation = useCallback(() => {
    if (!import.meta.env.DEV) return;
    if (!partialPreviewActiveRef.current) {
      componentHealthBeforePreviewRef.current =
        useSystemStatusStore.getState().componentHealth;
      partialPreviewActiveRef.current = true;
    }
    setComponentHealth(createPartialDegradationDebugIssues());
    showMigrationStatus({
      level: 'error',
      message: t('data:governance.debug_partial_degradation_message'),
      details: t('data:governance.debug_partial_degradation_details'),
    });
    showGlobalNotification(
      'info',
      t('data:governance.debug_partial_degradation_hint'),
    );
  }, [setComponentHealth, showMigrationStatus, t]);

  const clearPartialDegradationPreview = useCallback(() => {
    setComponentHealth(componentHealthBeforePreviewRef.current);
    clearMigrationStatus();
    partialPreviewActiveRef.current = false;
  }, [clearMigrationStatus, setComponentHealth]);

  const handlePurgeAllData = useCallback(async () => {
    if (isPurgeRunning) return;
    setIsPurgeRunning(true);
    try {
      await DataGovernanceApi.purgeAllData();
      showGlobalNotification('info', t('data:governance.purge_initiated'));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      showGlobalNotification('error', message, t('data:governance.purge_failed'));
      setIsPurgeRunning(false);
    }
  }, [isPurgeRunning, t]);

  // 清理所有定时器
  useEffect(() => {
    return () => {
      for (const timer of flowTimersRef.current) {
        clearTimeout(timer);
      }
      flowTimersRef.current = [];
    };
  }, []);

  const triggerWarning = useCallback(() => {
    showMigrationStatus({
      level: 'warning',
      message: t('data:governance.listener_migration_warning_title'),
      details: t('data:governance.debug_warning_details'),
    });
  }, [showMigrationStatus, t]);

  const triggerError = useCallback(() => {
    showMigrationStatus({
      level: 'error',
      message: t('data:governance.listener_migration_failed_title'),
      details: 'Refinery error: `error applying migrations`, `FOREIGN KEY constraint failed`',
    });
  }, [showMigrationStatus, t]);

  const triggerInfo = useCallback(() => {
    showMigrationStatus({
      level: 'info',
      message: t('data:governance.debug_info_message'),
      details: t('data:governance.debug_info_details'),
    });
  }, [showMigrationStatus, t]);

  const simulateFlow = useCallback(() => {
    if (flowRunning) return;
    setFlowRunning(true);

    // 清理之前残留的定时器
    for (const timer of flowTimersRef.current) {
      clearTimeout(timer);
    }
    flowTimersRef.current = [];

    // Step 1: error
    showMigrationStatus({
      level: 'error',
      message: t('data:governance.debug_flow_error_message'),
      details: t('data:governance.debug_flow_error_details'),
    });

    // Step 2: warning after 2.5s
    flowTimersRef.current.push(setTimeout(() => {
      showMigrationStatus({
        level: 'warning',
        message: t('data:governance.debug_flow_warning_message'),
        details: t('data:governance.debug_flow_warning_details'),
      });
    }, 2500));

    // Step 3: success after 5s
    flowTimersRef.current.push(setTimeout(() => {
      showMigrationStatus({
        level: 'info',
        message: t('data:governance.debug_flow_success_message'),
        details: t('data:governance.debug_flow_success_details'),
      });
    }, 5000));

    // Step 4: clear after 8s
    flowTimersRef.current.push(setTimeout(() => {
      clearMigrationStatus();
      setFlowRunning(false);
    }, 8000));
  }, [flowRunning, showMigrationStatus, clearMigrationStatus, t]);

  const runSlotCEmptyDbTest = useCallback(async () => {
    if (slotCTestRunning) return;
    setSlotCTestRunning(true);
    try {
      const result = await DataGovernanceApi.runSlotCEmptyDbTest();
      setSlotCResult({
        success: result.success,
        report: result.report,
        finishedAt: new Date().toLocaleString(),
      });
      showGlobalNotification(
        result.success ? 'success' : 'warning',
        result.success
          ? t('data:governance.debug_slot_c_test_success')
          : t('data:governance.debug_slot_c_test_failed')
      );
      if (!result.success) {
        console.warn('[DataGovernance][DebugTab] Slot C test failed report:', result.report);
      }
    } catch (error: unknown) {
      setSlotCResult({
        success: false,
        report: getErrorMessage(error),
        finishedAt: new Date().toLocaleString(),
      });
      showGlobalNotification(
        'error',
        t('data:governance.debug_slot_test_error_action', { error: getErrorMessage(error) })
      );
    } finally {
      setSlotCTestRunning(false);
    }
  }, [slotCTestRunning, t]);

  const runSlotDCloneDbTest = useCallback(async () => {
    if (slotDTestRunning) return;
    setSlotDTestRunning(true);
    try {
      const result = await DataGovernanceApi.runSlotDCloneDbTest();
      setSlotDResult({
        success: result.success,
        report: result.report,
        finishedAt: new Date().toLocaleString(),
      });
      showGlobalNotification(
        result.success ? 'success' : 'warning',
        result.success
          ? t('data:governance.debug_slot_d_test_success')
          : t('data:governance.debug_slot_d_test_failed')
      );
      if (!result.success) {
        console.warn('[DataGovernance][DebugTab] Slot D test failed report:', result.report);
      }
    } catch (error: unknown) {
      setSlotDResult({
        success: false,
        report: getErrorMessage(error),
        finishedAt: new Date().toLocaleString(),
      });
      showGlobalNotification(
        'error',
        t('data:governance.debug_slot_test_error_action', { error: getErrorMessage(error) })
      );
    } finally {
      setSlotDTestRunning(false);
    }
  }, [slotDTestRunning, t]);

  return (
    <div className="space-y-8">
      <section className="min-w-0">
        <GroupTitle
          title={t('data:governance.debug_panel_title')}
          description={t('data:governance.debug_panel_desc')}
        />
        <div className="rounded-2xl bg-muted p-4 space-y-4">
          <div className="rounded-[var(--radius-shell-panel)] border border-warning/25 bg-warning/5 p-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="mt-0.5 shrink-0 text-warning" size={20} />
          <div className="min-w-0 flex-1">
            <h4 className="text-sm font-semibold text-foreground">
              {t('data:governance.debug_recovery_scenarios_title')}
            </h4>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t('data:governance.debug_recovery_scenarios_desc')}
            </p>
          </div>
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <DsButton
            variant="secondary"
            size="sm"
            disabled={!import.meta.env.DEV}
            onClick={() => openRecoveryScenario('startup-conflict')}
            data-testid="debug-startup-conflict"
          >
            <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
            {t('data:governance.debug_preview_startup_conflict')}
          </DsButton>
          <DsButton
            variant="secondary"
            size="sm"
            disabled={!import.meta.env.DEV}
            onClick={() => openRecoveryScenario('startup-preflight-failure')}
            data-testid="debug-startup-preflight-failure"
          >
            <Warning className="mr-1.5 h-3.5 w-3.5" />
            {t('data:governance.debug_preview_preflight_failure')}
          </DsButton>
          <DsButton
            variant="secondary"
            size="sm"
            disabled={!import.meta.env.DEV}
            onClick={() => openRecoveryScenario('core-migration-failure')}
            data-testid="debug-core-migration-failure"
          >
            <Database className="mr-1.5 h-3.5 w-3.5" />
            {t('data:governance.debug_preview_core_failure')}
          </DsButton>
          <DsButton
            variant="secondary"
            size="sm"
            disabled={!import.meta.env.DEV}
            onClick={previewPartialDegradation}
            data-testid="debug-partial-degradation"
          >
            <Warning className="mr-1.5 h-3.5 w-3.5" />
            {t('data:governance.debug_preview_partial_failure')}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            onClick={clearPartialDegradationPreview}
            className="sm:col-span-2"
          >
            <XCircle className="mr-1.5 h-3.5 w-3.5" />
            {t('data:governance.debug_clear_partial_failure')}
          </DsButton>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <DsButton variant="warning" size="sm" onClick={triggerWarning}>
          <Warning className="h-3.5 w-3.5 mr-1.5" />
          {t('data:governance.debug_trigger_warning')}
        </DsButton>
        <DsButton variant="danger" size="sm" onClick={triggerError}>
          <XCircle className="h-3.5 w-3.5 mr-1.5" />
          {t('data:governance.debug_trigger_error')}
        </DsButton>
        <DsButton variant="primary" size="sm" onClick={triggerInfo}>
          <Database className="h-3.5 w-3.5 mr-1.5" />
          {t('data:governance.debug_trigger_info')}
        </DsButton>
        <DsButton variant="ghost" size="sm" onClick={clearMigrationStatus}>
          <XCircle className="h-3.5 w-3.5 mr-1.5" />
          {t('data:governance.debug_clear_toast')}
        </DsButton>
        <DsButton
          variant="default"
          size="sm"
          onClick={simulateFlow}
          disabled={flowRunning}
          className="col-span-2 sm:col-span-2"
        >
          <Play className="h-3.5 w-3.5 mr-1.5" />
          {flowRunning
            ? t('data:governance.debug_flow_in_progress')
            : t('data:governance.debug_simulate_flow')}
        </DsButton>
      </div>

      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          {t('data:governance.debug_slot_test_title')}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <DsButton
            variant="default"
            size="sm"
            onClick={runSlotCEmptyDbTest}
            disabled={slotCTestRunning}
            data-testid="slot-c-empty-db-test-button"
          >
            <Database className="h-3.5 w-3.5 mr-1.5" />
            {slotCTestRunning
              ? t('data:governance.debug_slot_test_running')
              : t('data:governance.debug_run_slot_c_test')}
          </DsButton>
          <DsButton
            variant="default"
            size="sm"
            onClick={runSlotDCloneDbTest}
            disabled={slotDTestRunning}
            data-testid="slot-d-clone-db-test-button"
          >
            <Database className="h-3.5 w-3.5 mr-1.5" />
            {slotDTestRunning
              ? t('data:governance.debug_slot_test_running')
              : t('data:governance.debug_run_slot_d_test')}
          </DsButton>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <div className="rounded-lg border border-border/40 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              {t('data:governance.debug_slot_c_log_title')}
            </p>
            <span className={`text-xs px-2 py-0.5 rounded ${
              slotCResult == null
                ? 'bg-muted text-muted-foreground'
                : slotCResult.success
                  ? 'bg-success/10 text-success'
                  : 'bg-destructive/10 text-destructive'
            }`}>
              {slotCResult == null
                ? t('data:governance.debug_slot_status_idle')
                : slotCResult.success
                  ? t('data:governance.debug_slot_status_success')
                  : t('data:governance.debug_slot_status_failed')}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {slotCResult
              ? `${t('data:governance.debug_slot_last_run')}: ${slotCResult.finishedAt}`
              : t('data:governance.debug_slot_no_log')}
          </p>
          {slotCResult && (
            <CustomScrollArea className="h-48 rounded-md border border-border/40 bg-muted/20" viewportClassName="p-2">
              <pre className="whitespace-pre-wrap break-words text-xs">{slotCResult.report}</pre>
            </CustomScrollArea>
          )}
        </div>

        <div className="rounded-lg border border-border/40 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              {t('data:governance.debug_slot_d_log_title')}
            </p>
            <span className={`text-xs px-2 py-0.5 rounded ${
              slotDResult == null
                ? 'bg-muted text-muted-foreground'
                : slotDResult.success
                  ? 'bg-success/10 text-success'
                  : 'bg-destructive/10 text-destructive'
            }`}>
              {slotDResult == null
                ? t('data:governance.debug_slot_status_idle')
                : slotDResult.success
                  ? t('data:governance.debug_slot_status_success')
                  : t('data:governance.debug_slot_status_failed')}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {slotDResult
              ? `${t('data:governance.debug_slot_last_run')}: ${slotDResult.finishedAt}`
              : t('data:governance.debug_slot_no_log')}
          </p>
          {slotDResult && (
            <CustomScrollArea className="h-48 rounded-md border border-border/40 bg-muted/20" viewportClassName="p-2">
              <pre className="whitespace-pre-wrap break-words text-xs">{slotDResult.report}</pre>
            </CustomScrollArea>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-border/40 p-4 text-xs text-muted-foreground space-y-1">
        <p>{t('data:governance.debug_toast_behavior_title')}</p>
        <ul className="list-disc pl-4 space-y-0.5">
          <li>{t('data:governance.debug_toast_behavior_warning_info')}</li>
          <li>{t('data:governance.debug_toast_behavior_error')}</li>
          <li>{t('data:governance.debug_toast_behavior_flow')}</li>
        </ul>
      </div>
        </div>
      </section>

      {/* 清空所有应用数据（危险操作） */}
      <section className="min-w-0">
        <GroupTitle
          title={t('data:governance.danger_zone')}
          description={t('data:governance.purge_all_data_desc')}
        />
        <div className="rounded-2xl border border-destructive/30 bg-destructive/5 p-4 space-y-3">
          <DsButton
            variant="danger"
            size="sm"
            onClick={() => setShowPurgeDialog(true)}
            disabled={isPurgeRunning}
          >
            {isPurgeRunning ? (
              <CircleNotch className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <Trash className="h-4 w-4 mr-2" />
            )}
            {t('data:governance.purge_all_data_button')}
          </DsButton>
        </div>

        <DsAlertDialog
          open={showPurgeDialog}
          onOpenChange={(open) => { if (!open) setShowPurgeDialog(false); }}
          title={t('data:governance.purge_confirm_title')}
          description={t('data:governance.purge_confirm_desc')}
          confirmText={t('data:governance.purge_confirm_button')}
          cancelText={t('common:actions.cancel')}
          confirmVariant="danger"
          onConfirm={handlePurgeAllData}
          loading={isPurgeRunning}
          disabled={isPurgeRunning}
        />
      </section>
    </div>
  );
};

/** 识别用户/后端取消同步，按中性态处理而非报错 */
export function isSyncCancelledMessage(message: string | undefined | null): boolean {
  if (!message) return false;
  return /同步已取消|sync\s+cancel(?:led|ed)/i.test(message) || /\bcancel(?:led|ed)\b/i.test(message);
}

/** 拦截 Tauri ACL 权限异常，并将内部同步错误/堆栈转为用户可读的本地化文案 */
export function sanitizeAclErrorMessage(
  raw: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
  language?: string,
): string {
  return formatFriendlySyncError(raw, t, language);
}

export function formatGovernanceError(
  error: unknown,
  t: (key: string, opts?: Record<string, unknown>) => string,
  language?: string,
): string {
  return sanitizeAclErrorMessage(getErrorMessage(error), t, language);
}

/** 生成本地时区 YYYY-MM-DD，避免 UTC 跨日导致的导出文件名偏移 */
function formatLocalDateYmd(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Map Rust English backup rejection strings to i18n (identity for en-US). */
function localizeBackupJobError(
  message: string | undefined,
  t: (key: string) => string,
): string {
  if (!message) return t('data:governance.backup_failed');
  if (message === 'E_BACKUP_JOB_UNAVAILABLE') return t('data:governance.reconnected_job_unavailable');
  if (message === INCREMENTAL_BACKUP_REMOVED_MESSAGE) {
    return t('data:governance.incremental_create_removed');
  }
  if (message === INCREMENTAL_RESTORE_NOT_SUPPORTED_MESSAGE) {
    return t('data:governance.restore_incremental_not_supported');
  }
  if (isManagedRestoreReviewRequiredError(message)) {
    return t('data:governance.restore_blocked_managed_review_required');
  }
  if (
    message.includes('E_MANAGED_SYNC_PENDING') ||
    /上传期间受管数据已有新修改/.test(message)
  ) {
    return t('data:governance.restore_blocked_managed_sync_pending');
  }
  if (
    message.includes('E_SYNC_UPLOAD_UNCONFIRMED') ||
    /本机仍有未确认的上传分片|无法核实本机上传回执/.test(message)
  ) {
    return message.includes('无法核实本机上传回执')
      ? t('data:governance.restore_blocked_upload_receipt_unverifiable')
      : t('data:governance.restore_blocked_unconfirmed_upload');
  }
  if (message.includes('工作区缺少主数据库文件')) {
    return /恢复前快照|中止恢复/.test(message)
      ? t('data:governance.restore_workspace_main_db_missing')
      : t('data:governance.backup_workspace_main_db_missing');
  }
  if (
    message.includes('E_BACKUP_PARTIAL_ARCHIVE_NOT_SLOTABLE') ||
    /备份不能用于完整恢复|不是可替换数据槽的完整快照|partial archive 不能替换数据槽/.test(
      message,
    )
  ) {
    return t('data:governance.restore_partial_archive_refused');
  }
  if (message.includes('E_BACKUP_SEALED_PASSWORD_REQUIRED')) {
    return t('data:governance.import_sealed_password_required');
  }
  if (message.includes('E_BACKUP_SEALED_DECRYPT_FAILED')) {
    return t('data:governance.import_sealed_decrypt_failed');
  }
  if (message.includes('E_BACKUP_ATOMIC_RESTORE_UNAVAILABLE')) {
    return t('data:governance.restore_atomic_unavailable');
  }
  // 恢复域账本稳定码（src-tauri/src/data_governance/restore_codes.rs）。
  // 结果 details JSON 里对应字段：`isolation_state`（值 "IsolatedPendingTrust"
  // → data:governance.restore_isolated_pending_trust）、`unconsumed_domains`、
  // `failed_domains`。
  if (message.includes('E_RESTORE_DOMAIN_UNCONSUMED')) {
    return t('data:governance.restore_domain_unconsumed');
  }
  if (message.includes('E_RESTORE_DOMAIN_FAILED')) {
    return t('data:governance.restore_domain_failed');
  }
  if (message.includes('E_RESTORE_UNTRUSTED_ISOLATED')) {
    return t('data:governance.restore_untrusted_isolated');
  }
  return message;
}

// ==================== 主 Dashboard 组件 ====================

// The entry-point retry cache is filled after onRunSync resolves. Publish
// the same public request with the error for the synchronous store render.
type DashboardSyncProgress = SyncProgress & {
  dashboardRequest?: ReturnType<typeof getFailedSyncRequest>;
};

export interface DataGovernanceTabTarget {
  tab: DashboardTab;
  requestId: number;
}

interface DataGovernanceDashboardProps {
  embedded?: boolean;
  tabTarget?: DataGovernanceTabTarget | null;
  hideHeaderQuickSync?: boolean;
}


const BACKUP_VERIFICATION_STORAGE_KEY = 'dataGovernance.backupVerification.v1';

/** 读取本机记录的备份验证结论；「验证中」不落盘（重开页面不会卡在验证中） */
function readBackupVerificationStatuses(): Record<string, BackupVerificationStatus> {
  try {
    const raw = localStorage.getItem(BACKUP_VERIFICATION_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, BackupVerificationStatus] => entry[1] === 'verified' || entry[1] === 'failed',
      ),
    );
  } catch {
    return {};
  }
}

function writeBackupVerificationStatuses(map: Record<string, BackupVerificationStatus>): void {
  try {
    const persisted = Object.fromEntries(
      Object.entries(map).filter(([, status]) => status === 'verified' || status === 'failed'),
    );
    localStorage.setItem(BACKUP_VERIFICATION_STORAGE_KEY, JSON.stringify(persisted));
  } catch {
    // 存储不可用（隐私模式等）：本次会话内仍显示
  }
}

export const DataGovernanceDashboard: React.FC<DataGovernanceDashboardProps> = ({
  embedded = false,
  tabTarget = null,
  hideHeaderQuickSync = true,
}) => {
  const { t, i18n } = useTranslation(['data', 'common', 'sync']);
  const isNativeMobile = !isWebUiShell() && readShellPlatform()?.kind === 'mobile';
  /**
   * `t` 的身份不保证跨渲染稳定。
   *
   * 「按 activeTab 拉数据」的 effect 依赖各个 loader，只要有一个 loader 把 `t` 放进
   * useCallback 依赖，它就每渲染换一次身份 → effect 每渲染重跑 → loader 里的
   * setState 又触发下一次渲染，构成自激循环（jsdom 下会一路吃到堆溢出）。
   * 这些地方只在报错分支用文案，从 ref 读即可，不需要参与依赖。
   */
  const tRef = useRef(t);
  tRef.current = t;
  const {
    maintenanceMode,
    maintenanceReason,
    maintenanceRequiresRestart,
    enterMaintenanceMode,
    requireMaintenanceRestart,
    exitMaintenanceMode,
  } = useSystemStatusStore(
    useShallow((state) => ({
      maintenanceMode: state.maintenanceMode,
      maintenanceReason: state.maintenanceReason,
      maintenanceRequiresRestart: state.maintenanceRequiresRestart,
      enterMaintenanceMode: state.enterMaintenanceMode,
      requireMaintenanceRestart: state.requireMaintenanceRestart,
      exitMaintenanceMode: state.exitMaintenanceMode,
    }))
  );
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [syncTabVisited, setSyncTabVisited] = useState(false);
  const debugTabEnabled = isDebugTabEnabled();
  const lastAppliedTabRequestIdRef = useRef<number | null>(null);

  const handleSelectTab = useCallback((next: DashboardTab) => {
    if (next === 'sync') {
      setSyncTabVisited(true);
    }
    setActiveTab(next);
  }, []);

  useEffect(() => {
    if (!tabTarget) return;
    if (lastAppliedTabRequestIdRef.current === tabTarget.requestId) return;
    lastAppliedTabRequestIdRef.current = tabTarget.requestId;
    // 生产构建没有 debug 页签，外部深链不能把面板切到一个不存在的页签
    if (tabTarget.tab === 'debug' && !debugTabEnabled) return;
    if (tabTarget.tab === 'sync') {
      setSyncTabVisited(true);
    }
    setActiveTab(tabTarget.tab);
  }, [tabTarget, debugTabEnabled]);

  const [loadingState, setLoadingState] = useState({
    overview: 0,
    backup: 0,
    sync: 0,
    audit: 0,
  });

  const startTabLoading = useCallback((tab: 'overview' | 'backup' | 'sync' | 'audit') => {
    setLoadingState((prev) => ({
      ...prev,
      [tab]: prev[tab] + 1,
    }));
  }, []);

  const stopTabLoading = useCallback((tab: 'overview' | 'backup' | 'sync' | 'audit') => {
    setLoadingState((prev) => ({
      ...prev,
      [tab]: Math.max(0, prev[tab] - 1),
    }));
  }, []);

  const overviewLoading = loadingState.overview > 0;
  const backupLoading = loadingState.backup > 0;
  // A newer status read supersedes the previous one. Transfers and conflict
  // checks keep their own loading count until they actually finish.
  const [syncStatusLoading, setSyncStatusLoading] = useState(false);
  const syncLoading = loadingState.sync > 0 || syncStatusLoading;
  const auditLoading = loadingState.audit > 0;

  // 数据状态
  const [migrationStatus, setMigrationStatus] = useState<MigrationStatusResponse | null>(null);
  const [healthCheck, setHealthCheck] = useState<HealthCheckResponse | null>(null);
  const [backups, setBackups] = useState<BackupInfoResponse[]>([]);
  const backupListGeneration = useRef(0);
  const resumableListGeneration = useRef(0);
  const [hasLoadedBackups, setHasLoadedBackups] = useState(false);
  const latestBackups = useRef<BackupInfoResponse[] | null>(null);
  const [backupListError, setBackupListError] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse | null>(null);
  const syncStatusGeneration = useRef(0);
  const [verificationIssue, setVerificationIssue] = useState<'quarantine' | 'status' | null>(null);
  const [conflicts, setConflicts] = useState<ConflictDetectionResponse | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogResponse[]>([]);
  const [auditTotal, setAuditTotal] = useState<number>(0);
  const [auditLoadError, setAuditLoadError] = useState<string | null>(null);

  // 审计日志分页
  const AUDIT_PAGE_SIZE = 50;
  const auditFilterRef = useRef<{ operationType?: AuditOperationType; status?: AuditStatus }>({});
  const auditRequestGeneration = useRef(0);

  // 云端同步状态：进度与「正在同步」都在全局 store（#447）——本面板是 lazy
  // 渲染的设置栏目，切栏目会被卸载；进度由应用级事件监听写入，重挂载后
  // 立即恢复显示。其他入口（设置页同步区块、自动同步）同步时本面板同样可见。
  const syncProgress: DashboardSyncProgress | null = useGlobalSyncStore((s) => s.progress);
  const managedSyncPendingNotice = hasLiveManagedSyncPending(syncProgress)
    ? t('data:governance.restore_blocked_managed_sync_pending')
    : null;
  const [isSyncRunning, setIsSyncRunning] = useState(false);
  const globalSyncing = useGlobalSyncStore((s) => s.isSyncing);
  const syncCancelRequested = useGlobalSyncStore((s) => s.cancelRequested);
  const canCancelSync = useGlobalSyncStore((s) => s.cancelTarget !== null);
  const unresolvedConflictCount = useGlobalSyncStore((s) => s.unresolvedConflictCount ?? 0);
  const handleCancelSync = useCallback(async () => {
    const { cancelTarget, cancelRequested, requestCancel } = useGlobalSyncStore.getState();
    if (!cancelTarget || cancelRequested) return;
    await requestCancel();
    const current = useGlobalSyncStore.getState();
    if (current.cancelTarget === cancelTarget && !current.cancelRequested) {
      showGlobalNotification('warning', t('data:governance.backup_cancel_failed'));
    }
  }, [t]);
  const syncStrategy = useGlobalSyncStore((s) => s.syncStrategy ?? 'keep_latest');
  const setSyncStrategy = useGlobalSyncStore((s) => s.setSyncStrategy);
  useEffect(() => {
    void useGlobalSyncStore?.getState?.()?.hydrateSyncStrategy?.();
  }, []);
  const syncInFlightRef = useRef(false);
  const detectInFlightRef = useRef(false);

  // 后台备份任务状态
  const [backupJobId, setBackupJobId] = useState<string | null>(null);
  const [backupProgress, setBackupProgress] = useState<BackupJobEvent | null>(null);
  const [isBackupRunning, setIsBackupRunning] = useState(false);
  const currentJobOperationRef = useRef<BackupJobOperation | null>(null);
  const [currentJobOperation, setCurrentJobOperation] = useState<BackupJobOperation | null>(null);
  const pendingPreflight = useRef<AbortController | null>(null);
  const cancellingJob = useRef<string | null>(null);
  const [cancelState, setCancelState] = useState<BackupTabProps['cancelState']>(null);

  const setJobOperation = useCallback((op: BackupJobOperation | null) => {
    if (op) {
      pendingPreflight.current?.abort();
      pendingPreflight.current = null;
    }
    cancellingJob.current = null;
    setCancelState(null);
    currentJobOperationRef.current = op;
    setCurrentJobOperation(op);
  }, []);

  // File pickers and disk checks precede the host job. Reserve the controls
  // now, but never start a job from an obsolete picker or a closed dashboard.
  const runBackupPreflight = useCallback(async <T,>(prepare: () => Promise<T>) => {
    if (pendingPreflight.current || currentJobOperationRef.current) return null;
    const token = new AbortController();
    pendingPreflight.current = token;
    setBackupProgress(null);
    setIsBackupRunning(true);
    try {
      // The disk probe itself cannot be interrupted over IPC. Release the UI
      // on dismissal and discard its eventual reply before any write starts.
      const cancelled = new Promise<null>(resolve => {
        token.signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      const result = await Promise.race([prepare(), cancelled]);
      return token.signal.aborted ? null : result;
    } catch (error) {
      if (token.signal.aborted) return null;
      throw error;
    } finally {
      if (pendingPreflight.current === token) {
        pendingPreflight.current = null;
        setIsBackupRunning(false);
      }
    }
  }, []);

  useEffect(() => () => {
    pendingPreflight.current?.abort();
    pendingPreflight.current = null;
    cancellingJob.current = null;
    backupListGeneration.current++;
    resumableListGeneration.current++;
  }, []);

  // 可恢复任务状态
  const [resumableJobs, setResumableJobs] = useState<ResumableJob[]>([]);

  // 恢复完成后重启对话框状态
  const [showRestartDialog, setShowRestartDialog] = useState(false);
  const [restoreRestartNotices, setRestoreRestartNotices] = useState<RestoreRestartNotices>(EMPTY_RESTORE_RESTART_NOTICES);
  const [restoreBlockedNotice, setRestoreBlockedNotice] = useState<string | null>(null);
  const [restoreBlockedSeq, setRestoreBlockedSeq] = useState(0);
  const recoveryBlockedAlertRef = useRef<HTMLDivElement | null>(null);
  const showRestoreBlockedNotice = useCallback((message: string) => {
    setRestoreBlockedNotice(message);
    setRestoreBlockedSeq((n) => n + 1);
  }, []);
  const [restoreSyncStatus, setRestoreSyncStatus] = useState<SyncStatusResponse | null>(null);
  const [restoreSyncStatusLoaded, setRestoreSyncStatusLoaded] = useState(false);
  const [restoreSyncStatusError, setRestoreSyncStatusError] = useState(false);
  const [restoreSyncChecking, setRestoreSyncChecking] = useState(false);
  const restoreSyncCheckGen = useRef(0);
  const [recoveryPendingOverwriteAck, setRecoveryPendingOverwriteAck] = useState(false);
  const [importPendingOverwriteAck, setImportPendingOverwriteAck] = useState(false);
  const [pendingManagedReview, setPendingManagedReview] = useState<{
    backup: BackupInfoResponse;
    backupId: string;
    snapshotName: string;
    snapshotTime: string;
    managedRecordCount: number;
    managedReviewId: string;
    allowPendingOverwrite: boolean;
    generation: number;
    returnFocusBackupId?: string;
    returnFocusElement?: HTMLElement | null;
  } | null>(null);
  const [managedReviewAckChecked, setManagedReviewAckChecked] = useState(false);
  const managedReviewGenRef = useRef(0);
  const managedReviewTitleRef = useRef<HTMLSpanElement | null>(null);
  const backupListRestoreOpenerRef = useRef<{ backupId: string; element: HTMLElement | null } | null>(null);
  const pendingManagedReviewReturnFocusRef = useRef<{ backupId: string; element: HTMLElement | null } | null>(null);
  const pendingManagedReviewRef = useRef<typeof pendingManagedReview>(null);
  pendingManagedReviewRef.current = pendingManagedReview;

  const isUsableRestoreFocusTarget = useCallback((el: HTMLElement | null | undefined): el is HTMLElement => {
    if (!el || !el.isConnected) return false;
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest('[inert], [aria-hidden="true"], [hidden]')) return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      let node: HTMLElement | null = el;
      while (node) {
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        node = node.parentElement;
      }
    }
    return true;
  }, []);

  const restoreManagedReviewFocus = useCallback(() => {
    const pending = pendingManagedReviewReturnFocusRef.current;
    if (!pending) return;
    pendingManagedReviewReturnFocusRef.current = null;
    if (pendingManagedReviewRef.current || typeof document === 'undefined') return;
    const active = document.activeElement;
    const exitingDialog = managedReviewTitleRef.current?.closest('[role="alertdialog"]') ?? null;
    const focusLostOrInsideExitingDialog =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      !active.isConnected ||
      Boolean(exitingDialog?.contains(active));
    if (!focusLostOrInsideExitingDialog) return;

    let target: HTMLElement | null = isUsableRestoreFocusTarget(pending.element) ? pending.element : null;
    if (!target) {
      const candidates = document.querySelectorAll<HTMLButtonElement>('button[data-backup-restore-id]');
      for (const candidate of candidates) {
        if (
          candidate.getAttribute('data-backup-restore-id') === pending.backupId &&
          isUsableRestoreFocusTarget(candidate)
        ) {
          target = candidate;
          break;
        }
      }
    }
    target?.focus({ preventScroll: true });
  }, [isUsableRestoreFocusTarget]);

  const cancelManagedReview = useCallback((options?: { restoreFocus?: boolean }) => {
    const current = pendingManagedReviewRef.current;
    if (options?.restoreFocus) {
      if (current?.returnFocusBackupId) {
        pendingManagedReviewReturnFocusRef.current = {
          backupId: current.returnFocusBackupId,
          element: current.returnFocusElement ?? null,
        };
      }
    } else {
      pendingManagedReviewReturnFocusRef.current = null;
      backupListRestoreOpenerRef.current = null;
    }
    managedReviewGenRef.current += 1;
    pendingManagedReviewRef.current = null;
    setPendingManagedReview(null);
    setManagedReviewAckChecked(false);
  }, []);

  useEffect(() => {
    if (pendingManagedReview || !pendingManagedReviewReturnFocusRef.current) return;
    const exitingDialog = managedReviewTitleRef.current?.closest('[role="alertdialog"]') ?? null;
    if (!exitingDialog || !exitingDialog.isConnected) {
      restoreManagedReviewFocus();
    }
  }, [pendingManagedReview, restoreManagedReviewFocus]);

  useEffect(() => () => {
    managedReviewGenRef.current += 1;
    backupListRestoreOpenerRef.current = null;
    pendingManagedReviewReturnFocusRef.current = null;
  }, []);

  const recheckRestoreSyncGuard = useCallback(async () => {
    const gen = ++restoreSyncCheckGen.current;
    setRestoreSyncChecking(true);
    try {
      const status = await DataGovernanceApi.getSyncStatus();
      if (gen === restoreSyncCheckGen.current) {
        setRestoreSyncStatus(status ?? null);
        setRestoreSyncStatusLoaded(true);
        setRestoreSyncStatusError(false);
        setRestoreSyncChecking(false);
      }
      return { status: status ?? null, error: false };
    } catch {
      if (gen === restoreSyncCheckGen.current) {
        setRestoreSyncStatus(null);
        setRestoreSyncStatusLoaded(true);
        setRestoreSyncStatusError(true);
        setRestoreSyncChecking(false);
      }
      return { status: null, error: true };
    }
  }, []);

  const syncStrategyUnavailable = useGlobalSyncStore(isSyncStrategyUnavailable);
  const restoreSyncGuard = React.useMemo(
    () => evaluateRestoreSyncGuard({
      checking: restoreSyncChecking,
      isSyncing: globalSyncing || isSyncRunning,
      strategyUnavailable: syncStrategyUnavailable,
      syncProgress,
      syncStatus: restoreSyncStatus,
      syncStatusLoaded: restoreSyncStatusLoaded,
      syncStatusError: restoreSyncStatusError,
    }),
    [
      restoreSyncChecking,
      globalSyncing,
      isSyncRunning,
      syncStrategyUnavailable,
      syncProgress,
      restoreSyncStatus,
      restoreSyncStatusLoaded,
      restoreSyncStatusError,
    ],
  );

  useEffect(() => {
    if (restoreSyncGuard.kind !== 'pending_changes') {
      setRecoveryPendingOverwriteAck(false);
      setImportPendingOverwriteAck(false);
    }
    if (
      restoreSyncGuard.kind === 'managed_pending' ||
      restoreSyncGuard.kind === 'status_unknown' ||
      restoreSyncGuard.kind === 'syncing'
    ) {
      setManagedReviewAckChecked(false);
    }
  }, [restoreSyncGuard.kind]);
  const [isRestarting, setIsRestarting] = useState(false);
  const restartingRef = useRef(false);

  // 导入完成后提示恢复对话框状态与导入文件名映射（仅保留安全 basename，不含目录路径）
  const [restorePrompt, setRestorePrompt] = useState<{ id: string; legacyPartialEncryption: boolean } | null>(null);
  const [importedBackupNames, setImportedBackupNames] = useState<Record<string, string>>(readImportedBackupNames);
  const pendingImportSourcesRef = useRef<Map<string, string>>(new Map());
  const recordImportedBackupName = useCallback((backupId: string, sourceName: string | null | undefined) => {
    const safe = sanitizeImportedSourceName(sourceName);
    if (!backupId || !safe) return;
    setImportedBackupNames((prev) => {
      if (prev[backupId] === safe) return prev;
      const next = { ...prev, [backupId]: safe };
      writeImportedBackupNames(next);
      return next;
    });
  }, []);
  const removeImportedBackupName = useCallback((backupId: string) => {
    if (!backupId) return;
    setImportedBackupNames((prev) => {
      if (!(backupId in prev)) return prev;
      const next = { ...prev };
      delete next[backupId];
      writeImportedBackupNames(next);
      return next;
    });
  }, []);
  useEffect(() => {
    if (!hasLoadedBackups) return;
    const liveIds = backups.map((item) => item.path);
    setImportedBackupNames((prev) => {
      const next = pruneImportedBackupNames(prev, liveIds);
      if (Object.keys(next).length === Object.keys(prev).length) return prev;
      writeImportedBackupNames(next);
      return next;
    });
  }, [backups, hasLoadedBackups]);
  const [showRecoveryImportDialog, setShowRecoveryImportDialog] = useState(false);
  const [pendingRecoveryRestore, setPendingRecoveryRestore] = useState<BackupInfoResponse | null>(null);
  useEffect(() => {
    setRecoveryPendingOverwriteAck(false);
    if (pendingRecoveryRestore) {
      cancelManagedReview();
      void recheckRestoreSyncGuard();
    }
  }, [pendingRecoveryRestore, cancelManagedReview, recheckRestoreSyncGuard]);
  useEffect(() => {
    setImportPendingOverwriteAck(false);
    if (restorePrompt) {
      cancelManagedReview();
      void recheckRestoreSyncGuard();
    }
  }, [restorePrompt, cancelManagedReview, recheckRestoreSyncGuard]);
  const pendingRecoveryRestoreId = pendingRecoveryRestore?.path;
  const recoverySnapshotAriaLabels = React.useMemo(
    () => buildSnapshotAriaLabelMap(backups, t('data:governance.imported_copy')),
    [backups, t]
  );

  // 备份验证结果详细信息
  const [verifyResult, setVerifyResult] = useState<(BackupVerifyResponse & { snapshotId: string }) | null>(null);
  // 备份列表「验证状态」列：此前 BackupTab 的 verificationStatusMap 无人传入，验证通过后仍显示「未验证」。
  // 备份内容不可变，验证结论按备份 ID 记在本机（localStorage），重开页面仍可见。
  const [verificationStatusMap, setVerificationStatusMap] = useState<Record<string, BackupVerificationStatus>>(
    readBackupVerificationStatuses,
  );
  const setBackupVerification = useCallback((backupId: string, status: BackupVerificationStatus) => {
    setVerificationStatusMap((prev) => {
      const next = { ...prev, [backupId]: status };
      // A transport failure or closing mid-check must not erase a previous failure.
      if (status !== 'verifying') writeBackupVerificationStatuses(next);
      return next;
    });
  }, []);
  const [showVerifyDialog, setShowVerifyDialog] = useState(false);

  // 最新备份自动验证（概览页「验证最新备份」按钮）
  const [lastAutoVerifyResult, setLastAutoVerifyResult] = useState<AutoVerifyResponse | null>(null);
  const [isAutoVerifying, setIsAutoVerifying] = useState(false);

  // 云存储配置（由 CloudStorageSection 维护：localStorage + 安全存储）
  const readCloudSyncSummary = useCallback(() => {
    const destination = readSyncDestination();
    if (!destination) return null;
    return { provider: destination.provider, root: destination.root, destination };
  }, []);

  const [cloudSyncSummary, setCloudSyncSummary] = useState(readCloudSyncSummary);
  const [cloudSyncConfigured, setCloudSyncConfigured] = useState(Boolean(cloudSyncSummary));
  const beginManualSync = useManualSyncPreflight('data-governance');
  const cloudConfigRequest = useRef(0);
  // The only safe retry is the request attached to this exact failed progress
  // object. A newly mounted dashboard has no direction of its own to replay.
  const failedRequest = getFailedSyncRequest(syncProgress);
  const otherDestination = failedRequest?.target && cloudSyncSummary?.destination &&
    JSON.stringify(failedRequest.target) !== JSON.stringify(cloudSyncSummary.destination);
  const [showCloudSettingsEditor, setShowCloudSettingsEditor] = useState(false);

  const toggleCloudStorageSettingsEditor = useCallback(() => {
    setShowCloudSettingsEditor((prev) => !prev);
  }, []);

  const loadCloudSyncConfig = useCallback(async (): Promise<cloudApi.CloudStorageConfig | null> => {
    return await cloudApi.loadStoredCloudStorageConfigWithCredentials();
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
      console.error('读取云存储配置失败:', error);
      const cached = readCloudSyncSummary();
      setCloudSyncConfigured(Boolean(cached));
    }
  }, [loadCloudSyncConfig, readCloudSyncSummary]);

  const handleCloudConfigChanged = useCallback(() => {
    setVerificationIssue(null);
    setCloudSyncSummary(readCloudSyncSummary());
    void refreshCloudSyncConfigured();
  }, [readCloudSyncSummary, refreshCloudSyncConfigured]);

  useEffect(() => {
    void refreshCloudSyncConfigured();
  }, [refreshCloudSyncConfigured]);

  useEffect(() => {
    const onCloudConfigChanged = () => {
      handleCloudConfigChanged();
    };
    window.addEventListener('data-governance:cloud-config-changed', onCloudConfigChanged);
    return () => {
      window.removeEventListener('data-governance:cloud-config-changed', onCloudConfigChanged);
    };
  }, [handleCloudConfigChanged]);

  // 加载概览数据
  const loadOverviewData = useCallback(async () => {
    startTabLoading('overview');
    try {
      const [migration, health] = await Promise.all([
        DataGovernanceApi.getMigrationStatus(),
        DataGovernanceApi.runHealthCheck(),
      ]);
      setMigrationStatus(migration);
      setHealthCheck(health);
    } catch (error: unknown) {
      console.error('加载概览数据失败:', error);
      showGlobalNotification('error', formatGovernanceError(error, tRef.current));
    } finally {
      stopTabLoading('overview');
    }
  }, [startTabLoading, stopTabLoading]);

  // 加载备份列表
  const loadBackups = useCallback(async () => {
    const request = ++backupListGeneration.current;
    startTabLoading('backup');
    try {
      const entries = await DataGovernanceApi.getBackupList();
      // An old host may omit the scope. Keep the entry for inspection without
      // offering to replace data whose coverage the user cannot review.
      const list = entries.map(entry => Array.isArray(entry.databases)
        ? entry : { ...entry, databases: [], restorable: false });
      if (request !== backupListGeneration.current) return;
      latestBackups.current = list;
      setBackups(list);
      setBackupListError(false);
      setHasLoadedBackups(true);
      return list;
    } catch (error: unknown) {
      if (request !== backupListGeneration.current) return;
      latestBackups.current = null;
      setBackupListError(true);
      setHasLoadedBackups(false);
      console.error('加载备份列表失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      stopTabLoading('backup');
    }
  }, [startTabLoading, stopTabLoading]);

  // 加载可恢复任务列表
  const loadResumableJobs = useCallback(async () => {
    const request = ++resumableListGeneration.current;
    try {
      const jobs = await DataGovernanceApi.listResumableJobs();
      if (request !== resumableListGeneration.current) return;
      setResumableJobs(jobs);
    } catch (error: unknown) {
      if (request !== resumableListGeneration.current) return;
      console.error('加载可恢复任务失败:', error);
      showGlobalNotification(
        'warning',
        tRef.current('data:governance.resumable_jobs_load_failed')
      );
    }
  }, []);

  type BackupJobOutcome = {
    success: boolean;
    cancelled?: boolean;
    error?: string;
    requiresRestart?: boolean;
  };
  const jobOutcomeWaitersRef = useRef<Map<string, (outcome: BackupJobOutcome) => void>>(new Map());

  const resolveJobOutcome = useCallback((jobId: string | undefined | null, outcome: BackupJobOutcome) => {
    if (jobId) {
      const waiter = jobOutcomeWaitersRef.current.get(jobId);
      if (waiter) {
        jobOutcomeWaitersRef.current.delete(jobId);
        waiter(outcome);
      }
      return;
    }
    if (jobOutcomeWaitersRef.current.size > 0) {
      const entries = Array.from(jobOutcomeWaitersRef.current.entries());
      jobOutcomeWaitersRef.current.clear();
      for (const [, waiter] of entries) {
        waiter(outcome);
      }
    }
  }, []);

  const waitForBackupJobOutcome = useCallback((jobId: string): Promise<BackupJobOutcome> => {
    return new Promise((resolve) => {
      jobOutcomeWaitersRef.current.set(jobId, resolve);
    });
  }, []);

  /**
   * 以后端聚合状态为真相收敛前端维护横幅。
   *
   * 仅当后端处于恢复切槽、启动降级或无活跃非恢复操作却仍被屏障锁住时，
   * 才进入不可撤销的重启恢复态；瞬时查询失败不再误锁整个桌面 UI。
   */
  const reconcileMaintenanceMode = useCallback(async () => {
    const generation = useSystemStatusStore.getState().maintenanceGeneration;
    try {
      const status = await DataGovernanceApi.getMaintenanceStatus();
      // 查询期间若有新任务进入/退出维护模式，旧结果不得覆盖新状态。
      if (useSystemStatusStore.getState().maintenanceGeneration !== generation) return;
      if (status?.is_in_maintenance_mode) {
        const opKind = status.current_operation?.kind;
        const hasComponentIssues = (status.component_issues?.length ?? 0) > 0;
        if (!opKind || opKind === 'restore' || hasComponentIssues) {
          requireMaintenanceRestart(t('common:maintenance.recovery_required'));
        } else {
          enterMaintenanceMode(t('data:governance.maintenance_backup'));
        }
      } else {
        exitMaintenanceMode();
      }
    } catch (error: unknown) {
      console.error('查询维护屏障聚合状态失败:', error);
      if (useSystemStatusStore.getState().maintenanceGeneration !== generation) return;
      if (!useSystemStatusStore.getState().maintenanceRequiresRestart) {
        exitMaintenanceMode();
      }
    }
  }, [enterMaintenanceMode, exitMaintenanceMode, requireMaintenanceRestart, t]);

  // Starting a job can fail before there is a progress event. Apply the same
  // storage, archive and restore diagnostics on both sides of that boundary.
  const describeBackupError = useCallback((error: unknown, importing = false) => {
    const raw = getErrorMessage(error);
    const isPendingSyncGuard = isManagedRestoreReviewRequiredError(raw)
      || raw.includes('E_MANAGED_SYNC_PENDING')
      || raw.includes('E_SYNC_UPLOAD_UNCONFIRMED')
      || /上传期间受管数据已有新修改|本机仍有未确认的上传分片|无法核实本机上传回执/.test(raw);
    return backupStorageError(raw, t) ?? (
      importing && classifyBackupImportError(raw) !== 'generic'
        ? formatBackupImportError(raw, t, i18n?.language).message
        : isPendingSyncGuard
          ? localizeBackupJobError(raw, t)
          : localizeBackupJobError(localizeCloudStorageError(error, t, i18n?.language), t)
    );
  }, [t, i18n?.language]);

  // 使用统一的备份任务监听 Hook
  const { startListening, stopListening } = useBackupJobListener({
    onProgress: (event) => {
      setBackupProgress(event);
    },
    onComplete: (event) => {
      setIsBackupRunning(false);
      stopTabLoading('backup');
      setBackupJobId(null);
      // Only restore requests restart. It can finish while the dashboard is
      // reattaching, after the active operation has already been released.
      const op = event.result?.requires_restart === true ? 'restore' : currentJobOperationRef.current;
      setJobOperation(null);

      const stats = event.result?.stats;
      const autoVerify = stats && typeof stats === 'object'
        ? (stats as Record<string, unknown>).auto_verify
        : null;
      const autoVerifyValid = autoVerify && typeof autoVerify === 'object'
        ? (autoVerify as Record<string, unknown>).is_valid
        : undefined;
      const autoVerifyFailed = autoVerifyValid === false;
      const resultSuccess = event.result?.success === true && !autoVerifyFailed;

      const checkedBackupId = stats?.backup_id ?? event.result?.output_path;
      if (typeof autoVerifyValid === 'boolean' && typeof checkedBackupId === 'string' && checkedBackupId) {
        setBackupVerification(checkedBackupId, autoVerifyValid ? 'verified' : 'failed');
      }
      if (op === 'restore') {
        if (resultSuccess) {
          const notices = extractRestoreRestartNotices(stats as Record<string, unknown> | undefined);
          setRestoreRestartNotices(notices);
          if (event.result?.requires_restart === true) {
            writePendingRestoreRestart(notices);
          }
        } else {
          setRestoreRestartNotices(EMPTY_RESTORE_RESTART_NOTICES);
        }
      }
      if (autoVerifyFailed) {
        showGlobalNotification(
          'warning',
          t('data:governance.auto_verify_failed_action'),
          t('data:governance.auto_verify_failed')
        );
      }

      // 根据任务操作类型显示不同消息（注意：后端 kind=export/import 过于粗粒度，不能直接区分备份 vs ZIP 导出）
      const zipStats = stats as {
        add_to_backup_list?: boolean;
        delivery?: string;
        encrypted?: boolean;
        restorable?: boolean;
      } | undefined;
      const combinedExport = (op === 'backup' || op === 'tiered_backup')
        && (zipStats?.add_to_backup_list === true || Boolean(zipStats?.delivery));
      if (op === 'zip_export' || combinedExport) {
        const browserDownload = isWebUiShell() || zipStats?.delivery === 'download';
        const incompleteEncryptedZip = zipStats?.encrypted === true && zipStats.restorable === false;
        const successKey = browserDownload ? 'data:governance.export_download_started'
          : combinedExport ? 'data:governance.backup_and_export_complete' : 'data:governance.export_success_simple';
        showGlobalNotification(
          resultSuccess && !incompleteEncryptedZip ? 'success' : 'warning',
          !resultSuccess ? t('data:governance.backup_completed_with_issues')
            : incompleteEncryptedZip ? t('data:governance.export_encrypted_partial') : t(successKey),
          incompleteEncryptedZip && browserDownload ? t('data:governance.export_download_started') : undefined,
          { replaceKey: BACKUP_JOB_NOTIFICATION_KEY },
        );
        if (combinedExport) void loadBackups();
      } else if (op === 'zip_import') {
        const legacyPartialEncryption = resultSuccess && stats?.legacy_partial_encryption === true;
        const backupId = typeof stats?.backup_id === 'string' ? stats.backup_id.trim() : '';
        const importedSourceName = pendingImportSourcesRef.current.get(event.job_id);
        pendingImportSourcesRef.current.delete(event.job_id);
        if (backupId && resultSuccess && importedSourceName) {
          recordImportedBackupName(backupId, importedSourceName);
        }
        const missingMedia = stats?.legacy_anki_media_missing === true;
        const partial = !cloudApi.isImportedArchiveSlotRestorable(stats);
        const caveats = [
          !backupId && t('data:backup_import.error_get_backup_info'),
          missingMedia && t('data:governance.anki_media_missing'),
          partial && !missingMedia && t('data:governance.partial_archive_not_restorable'),
          legacyPartialEncryption && t('data:governance.legacy_zip_partial_encryption'),
        ].filter(Boolean);
        showGlobalNotification(
          resultSuccess && !caveats.length ? 'success' : 'warning',
          !resultSuccess ? t('data:governance.backup_completed_with_issues')
            : missingMedia ? t('data:governance.import_anki_incomplete') : t('data:governance.import_success_simple'),
          caveats.join(' ') || undefined,
          { replaceKey: BACKUP_JOB_NOTIFICATION_KEY },
        );
        void loadBackups();
        // A legacy receipt without a scope may still be inspected in the list.
        // Only the window submitting a confirmed full import can offer restore.
        const importedArchiveIsRestorable = !partial &&
          (stats?.restorable === true || stats?.recovery_kind === 'disaster_recovery');
        if (jobOutcomeWaitersRef.current.has(event.job_id)) {
          if (backupId && resultSuccess && importedArchiveIsRestorable) {
            setRestorePrompt({ id: backupId, legacyPartialEncryption });
          } else {
            setRestorePrompt(null);
          }
        }
      } else if (op === 'restore') {
        if (resultSuccess) pauseAutoSyncAfterRestore();
        const incompleteSafetyCopy = resultSuccess
          && (stats as Record<string, unknown> | undefined)?.pre_restore_restorable === false;
        const restartUnknown = typeof event.result?.requires_restart !== 'boolean';
        const message = !resultSuccess ? t('data:governance.backup_completed_with_issues')
          : restartUnknown ? t('data:governance.restore_restart_unknown')
          : event.result?.requires_restart ? t('data:governance.restore_success_restart')
          : t('data:governance.restore_success_simple');
        showGlobalNotification(
          resultSuccess && !restartUnknown && !incompleteSafetyCopy ? 'success' : 'warning',
          [
            (!incompleteSafetyCopy || restartUnknown) && message,
            incompleteSafetyCopy && t('data:governance.pre_restore_incomplete'),
          ].filter(Boolean).join(' '),
          undefined,
          { replaceKey: BACKUP_JOB_NOTIFICATION_KEY },
        );
        void loadBackups();
        void loadOverviewData(); // 恢复后刷新概览数据
      } else if (op === 'tiered_backup') {
        showGlobalNotification(
          resultSuccess ? 'success' : 'warning',
          resultSuccess ? t('data:governance.tiered_backup_success') : t('data:governance.backup_completed_with_issues'),
          undefined,
          { replaceKey: BACKUP_JOB_NOTIFICATION_KEY },
        );
        void loadBackups();
      } else {
        // 普通备份完成
        showGlobalNotification(
          resultSuccess ? 'success' : 'warning',
          resultSuccess ? t('data:governance.backup_success') : t('data:governance.backup_completed_with_issues'),
          undefined,
          { replaceKey: BACKUP_JOB_NOTIFICATION_KEY },
        );
        void loadBackups();
      }

      // 检查是否需要重启（恢复操作特有）—— 显示模态对话框而非通知
      if (event.result?.requires_restart === true) {
        // 恢复切槽在重启前有意保持后端屏障；横幅与不可关闭对话框必须一致。
        requireMaintenanceRestart(t('common:maintenance.recovery_required'));
        setShowRestartDialog(true);
      } else {
        void reconcileMaintenanceMode();
      }

      resolveJobOutcome(event.job_id, {
        success: resultSuccess,
        error: resultSuccess
          ? undefined
          : localizeBackupJobError(event.result?.error || event.message, t),
        requiresRestart: event.result?.requires_restart,
      });

      // 刷新可恢复任务列表
      void loadResumableJobs();
    },
    onError: (event) => {
      pendingImportSourcesRef.current.delete(event.job_id);
      setIsBackupRunning(false);
      stopTabLoading('backup');
      setBackupJobId(null);
      const op = currentJobOperationRef.current;
      setJobOperation(null);
      void reconcileMaintenanceMode();
      const rawErr = event.result?.error || event.message;
      const isImportOp = op === 'zip_import' || (!op && event.kind === 'import');
      const savedLocal = event.result?.stats?.add_to_backup_list === true;
      // completed + success=false is delivered here by useBackupJobListener.
      // The snapshot still exists and must not be offered for restoration.
      const autoCheck = event.result?.stats?.auto_verify as { is_valid?: boolean } | undefined;
      const failedId = event.result?.stats?.backup_id ?? event.result?.output_path;
      if (autoCheck?.is_valid === false && typeof failedId === 'string' && failedId) {
        setBackupVerification(failedId, 'failed');
      }
      // Desktop can publish an intermediate or safety snapshot before ZIP
      // delivery or restore fails, even without add_to_backup_list in stats.
      void loadBackups();
      void loadResumableJobs();
      const localizedError = autoCheck?.is_valid === false
        ? t('data:governance.auto_verify_failed_action')
        : describeBackupError(rawErr, isImportOp);
      if (
        !isImportOp &&
        typeof rawErr === 'string' &&
        (isManagedRestoreReviewRequiredError(rawErr)
          || rawErr.includes('E_SYNC_UPLOAD_UNCONFIRMED')
          || rawErr.includes('E_MANAGED_SYNC_PENDING'))
      ) {
        showRestoreBlockedNotice(localizedError);
      }
      notifyBackupJobError(savedLocal
        ? t('data:governance.backup_saved_export_failed', { error: localizedError })
        : localizedError);
      resolveJobOutcome(event.job_id, {
        success: false,
        error: localizedError,
      });
    },
    onCancelled: (event?: BackupJobEvent) => {
      if (event?.job_id) pendingImportSourcesRef.current.delete(event.job_id);
      setIsBackupRunning(false);
      stopTabLoading('backup');
      setBackupJobId(null);
      setJobOperation(null);
      void reconcileMaintenanceMode();
      const savedLocal = event?.result?.stats?.add_to_backup_list === true;
      void loadBackups();
      const message = savedLocal ? 'data:governance.backup_saved_export_cancelled' : 'data:governance.backup_cancelled';
      showGlobalNotification('info', t(message), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
      resolveJobOutcome(event?.job_id, {
        success: false,
        cancelled: true,
      });
      void loadResumableJobs();
    },
  });

  // 组件卸载时停止监听并清理未决等待器
  useEffect(() => {
    const waiters = jobOutcomeWaitersRef.current;
    return () => {
      stopListening();
      if (waiters.size > 0) {
        for (const [, waiter] of Array.from(waiters.entries())) {
          waiter({ success: false, cancelled: true });
        }
        waiters.clear();
      }
    };
  }, [stopListening]);

  // 恢复任务
  const resumeJob = useCallback(async (jobId: string, password?: string): Promise<BackupJobOutcome> => {
    if (isBackupRunning) {
      const msg = t('data:governance.backup_already_running');
      showGlobalNotification('warning', msg);
      return { success: false, error: msg };
    }
    setIsBackupRunning(true);
    setBackupProgress(null);
    const resumable = resumableJobs.find((j) => j.job_id === jobId);
    setJobOperation(resumable?.kind === 'import' ? 'zip_import' : 'backup');
    enterMaintenanceMode(t('data:governance.maintenance_backup'));
    
    try {
      const response = await DataGovernanceApi.resumeBackupJob(jobId, password);
      setBackupJobId(response.job_id);
      showGlobalNotification('info', t('data:governance.job_resumed'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
      
      // 使用统一的监听 Hook
      const outcomePromise = waitForBackupJobOutcome(response.job_id);
      await startListening(response.job_id);
      return await outcomePromise;
    } catch (error: unknown) {
      const msg = describeBackupError(error, resumable?.kind === 'import');
      notifyBackupJobError(msg);
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      return { success: false, error: msg };
    }
  }, [isBackupRunning, resumableJobs, setJobOperation, enterMaintenanceMode, reconcileMaintenanceMode, startListening, waitForBackupJobOutcome, t, describeBackupError]);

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
      console.error('加载同步状态失败:', error);
      if (!silent) {
        notifyErrorDeduped('error', formatGovernanceError(error, tRef.current, i18n?.language));
      }
    } finally {
      if (generation === syncStatusGeneration.current) setSyncStatusLoading(false);
    }
  }, [readCloudSyncSummary, refreshCloudSyncConfigured, i18n?.language]);

  // A manual sync performs its own final status read. Its local-change
  // event still refreshes other mounted panels, including a reopened dashboard.
  const refreshSyncTab = useCallback(() => {
    if (!syncInFlightRef.current) void loadSyncStatus();
  }, [loadSyncStatus]);

  // 加载审计日志
  const loadAuditLogs = useCallback(async (
    operationType?: AuditOperationType,
    status?: AuditStatus,
    limit = AUDIT_PAGE_SIZE,
  ) => {
    const generation = ++auditRequestGeneration.current;
    auditFilterRef.current = { operationType, status };
    startTabLoading('audit');
    try {
      const result = await DataGovernanceApi.getAuditLogs(operationType, status, limit, 0);
      const logs = Array.isArray(result) ? result : Array.isArray(result?.logs) ? result.logs : [];
      if (auditRequestGeneration.current === generation) {
        setAuditLogs(logs);
        setAuditTotal(typeof result?.total === 'number' ? result.total : logs.length);
        setAuditLoadError(null);
      }
    } catch (error: unknown) {
      if (auditRequestGeneration.current === generation) {
        console.error('加载审计日志失败:', error);
        setAuditLoadError(getErrorMessage(error));
        showGlobalNotification('error', getErrorMessage(error));
      }
    } finally {
      stopTabLoading('audit');
    }
  }, [startTabLoading, stopTabLoading]);

  const reloadAuditLogs = useCallback(() => {
    const { operationType, status } = auditFilterRef.current;
    return loadAuditLogs(operationType, status, Math.max(AUDIT_PAGE_SIZE, auditLogs.length));
  }, [auditLogs.length, loadAuditLogs]);

  // 加载更多审计日志（追加）
  const loadMoreAuditLogs = useCallback(async () => {
    const { operationType, status } = auditFilterRef.current;
    const generation = ++auditRequestGeneration.current;
    startTabLoading('audit');
    try {
      const offset = auditLogs.length;
      const result = await DataGovernanceApi.getAuditLogs(operationType, status, AUDIT_PAGE_SIZE, offset);
      const moreLogs = Array.isArray(result) ? result : Array.isArray(result?.logs) ? result.logs : [];
      if (auditRequestGeneration.current === generation) {
        setAuditLogs((prev) => [...prev, ...moreLogs]);
        if (typeof result?.total === 'number') {
          setAuditTotal(result.total);
        }
      }
    } catch (error: unknown) {
      console.error('加载更多审计日志失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      stopTabLoading('audit');
    }
  }, [startTabLoading, stopTabLoading, auditLogs.length]);

  // 运行健康检查
  const runHealthCheck = useCallback(async () => {
    startTabLoading('overview');
    try {
      const result = await DataGovernanceApi.runHealthCheck();
      setHealthCheck(result);
      showGlobalNotification(
        result.overall_healthy ? 'success' : 'warning',
        result.overall_healthy
          ? t('data:governance.health_check_passed')
          : t('data:governance.health_check_issues')
      );
    } catch (error: unknown) {
      console.error('健康检查失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      stopTabLoading('overview');
    }
  }, [startTabLoading, stopTabLoading, t]);

  // 验证最新备份（调用后端 data_governance_auto_verify_latest_backup）
  const verifyLatestBackup = useCallback(async () => {
    if (isAutoVerifying || isBackupRunning || backupLoading) return;
    setIsAutoVerifying(true);
    try {
      const currentBackups = latestBackups.current ?? await loadBackups();
      if (currentBackups?.length === 0) {
        showGlobalNotification('info', t('data:governance.auto_verify_no_backups'));
        return;
      }
      const result = await DataGovernanceApi.autoVerifyLatestBackup();
      setLastAutoVerifyResult(result);
      if (result.backup_id) setBackupVerification(result.backup_id, result.is_valid ? 'verified' : 'failed');
      showGlobalNotification(
        result.is_valid ? 'success' : 'warning',
        result.is_valid
          ? t('data:governance.auto_verify_success')
          : t('data:governance.auto_verify_failed')
      );
    } catch (error: unknown) {
      console.error('验证最新备份失败:', error);
      showGlobalNotification('error', formatGovernanceError(error, t));
    } finally {
      setIsAutoVerifying(false);
    }
  }, [backupLoading, isAutoVerifying, isBackupRunning, loadBackups, setBackupVerification, t]);

  // 立即创建完整本地恢复点（直接写入备份列表，支持整槽恢复）
  const createLocalBackup = useCallback(async () => {
    if (isBackupRunning) {
      showGlobalNotification('warning', t('data:governance.backup_already_running'));
      return;
    }

    startTabLoading('backup');
    setIsBackupRunning(true);
    setBackupProgress(null);
    setJobOperation('backup');
    enterMaintenanceMode(t('data:governance.maintenance_backup'));

    try {
      const response = await DataGovernanceApi.runBackup('full', true);
      setBackupJobId(response.job_id);
      showGlobalNotification('info', t('data:governance.create_restore_point_started'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
      await startListening(response.job_id);
    } catch (error: unknown) {
      console.error('创建本地恢复点失败:', error);
      notifyBackupJobError(describeBackupError(error));
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      stopTabLoading('backup');
    }
  }, [isBackupRunning, startTabLoading, setJobOperation, enterMaintenanceMode, t, startListening, describeBackupError, reconcileMaintenanceMode, stopTabLoading]);

  // 一步导出备份（备份 + ZIP）
  const backupAndExportZip = useCallback(async (options: {
    compressionLevel: number;
    addToBackupList: boolean;
    useTiered: boolean;
    tiers?: string[];
    includeAssets?: boolean;
    assetTypes?: string[];
    /** 可选 E2EE 备份密码：提供后导出加密全保真换机包 */
    encryptionPassword?: string;
    /** 未加密便携 ZIP 默认排除回收站软删除内容 */
    excludeTrash?: boolean;
  }) => {
    if (isBackupRunning) {
      showGlobalNotification('warning', t('data:governance.backup_already_running'));
      return;
    }

    try {
      const savePath = isNativeMobile ? '' : await runBackupPreflight(() => save({
        title: t('data:governance.save_zip'),
        defaultPath: `backup-${formatLocalDateYmd()}.zip`,
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
      }));

      if (savePath === null) {
        return;
      }

      startTabLoading('backup');
      setIsBackupRunning(true);
      setBackupProgress(null);
      setJobOperation(
        options.addToBackupList
          ? (options.useTiered ? 'tiered_backup' : 'backup')
          : 'zip_export',
      );
      enterMaintenanceMode(t('data:governance.maintenance_backup'));

      const response =
        !options.encryptionPassword && options.excludeTrash === false
          ? await invoke<{ job_id: string }>('data_governance_backup_and_export_zip', {
              outputPath: savePath,
              compressionLevel: options.compressionLevel,
              addToBackupList: options.addToBackupList,
              useTiered: options.useTiered,
              tiers: options.tiers ?? null,
              includeAssets: options.includeAssets ?? null,
              assetTypes: options.assetTypes ?? null,
              encryptionPassword: null,
              excludeTrash: false,
            })
          : await DataGovernanceApi.backupAndExportZip(
              savePath,
              options.compressionLevel,
              options.addToBackupList,
              options.useTiered,
              options.tiers as any,
              options.includeAssets,
              options.assetTypes as any,
              options.encryptionPassword,
            );

      setBackupJobId(response.job_id);
      showGlobalNotification('info', t('data:governance.backup_and_export_started'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
      await startListening(response.job_id);
    } catch (error: unknown) {
      console.error('备份并导出 ZIP 失败:', error);
      notifyBackupJobError(describeBackupError(error));
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      stopTabLoading('backup');
    }
  }, [runBackupPreflight, setJobOperation, enterMaintenanceMode, reconcileMaintenanceMode, startListening, describeBackupError, t, isBackupRunning, startTabLoading, stopTabLoading, isNativeMobile]);

  // 取消备份
  const cancelBackup = useCallback(async () => {
    if (!backupJobId || cancellingJob.current || !currentJobOperationRef.current) return;
    cancellingJob.current = backupJobId;
    setCancelState('requesting');
    try {
      const cancelled = await DataGovernanceApi.cancelBackup(backupJobId);
      // The terminal event can arrive before the command reply.
      if (cancellingJob.current !== backupJobId) return;
      if (cancelled) {
        setCancelState('requested');
        showGlobalNotification('info', t('data:governance.backup_cancel_requested'), undefined, {
          replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
        });
      } else {
        cancellingJob.current = null;
        setCancelState('failed');
        showGlobalNotification('warning', t('data:governance.backup_cancel_failed'), undefined, {
          replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
        });
      }
    } catch (error: unknown) {
      if (cancellingJob.current !== backupJobId) return;
      cancellingJob.current = null;
      setCancelState('failed');
      console.error('取消备份失败:', error);
      showGlobalNotification('error', getErrorMessage(error), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
    }
  }, [backupJobId, t]);

  // 导出为 ZIP（异步）；encryptionPassword 非空时执行加密全保真导出
  const exportZip = useCallback(async (
    backupId: string,
    compressionLevel: number,
    encryptionPassword?: string,
    excludeTrash?: boolean,
  ) => {
    // 如果已有任务在运行，不允许再次启动
    if (isBackupRunning) {
      showGlobalNotification('warning', t('data:governance.backup_already_running'));
      return;
    }

    try {
      // 让用户选择保存路径（独立移动壳跳过桌面保存对话框，手机 WebUI 仍走浏览器保存导出）
      const savePath = isNativeMobile ? '' : await runBackupPreflight(() => save({
        title: t('data:governance.save_zip'),
        defaultPath: `backup-${formatLocalDateYmd()}.zip`,
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
      }));
      
      if (savePath === null) {
        return;
      }

      startTabLoading('backup');
      setIsBackupRunning(true);
      setBackupProgress(null);
      setJobOperation('zip_export');
      enterMaintenanceMode(t('data:governance.maintenance_export'));

      // 启动后台 ZIP 导出任务
      const response =
        !encryptionPassword && excludeTrash === false
          ? await invoke<{ job_id: string }>('data_governance_export_zip', {
              backupId,
              outputPath: savePath ?? null,
              compressionLevel,
              includeChecksums: true,
              encryptionPassword: null,
              excludeTrash: false,
            })
          : await DataGovernanceApi.exportZip(
              backupId,
              savePath,
              compressionLevel,
              true, // includeChecksums
              encryptionPassword,
            );
      setBackupJobId(response.job_id);

      showGlobalNotification('info', t('data:governance.export_started'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });

      // 使用统一的监听 Hook
      await startListening(response.job_id);
    } catch (error: unknown) {
      console.error('ZIP 导出失败:', error);
      notifyBackupJobError(describeBackupError(error));
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      stopTabLoading('backup');
    }
  }, [runBackupPreflight, setJobOperation, enterMaintenanceMode, reconcileMaintenanceMode, startListening, describeBackupError, t, isBackupRunning, startTabLoading, stopTabLoading, isNativeMobile]);

  // 从 ZIP 导入（异步）；WebUI/显式路径优先直接提交，否则走系统文件选择器；password 为加密备份密码
  const importZip = useCallback(async (password?: string, explicitPath?: string): Promise<BackupJobOutcome> => {
    // 如果已有任务在运行，不允许再次启动
    if (isBackupRunning) {
      const msg = t('data:governance.backup_already_running');
      showGlobalNotification('warning', msg);
      return { success: false, error: msg };
    }

    try {
      const trimmedExplicit = explicitPath?.trim();
      let selected: string | string[] | null = trimmedExplicit || null;
      if (!selected) {
        // 让用户选择 ZIP 文件（独立移动壳使用 'mobile-picker:'，手机 WebUI 走浏览器文件选择与上传暂存）
        selected = isNativeMobile ? 'mobile-picker:' : await runBackupPreflight(() => open({
          title: t('data:governance.select_zip'),
          multiple: false,
          filters: [{ name: 'ZIP', extensions: ['zip'] }],
        }));
      }

      // 完整的空值检查
      if (!selected) {
        return { success: false, cancelled: true };
      }

      // 处理数组情况（用户取消时可能返回空数组）
      let zipPath: string;
      if (Array.isArray(selected)) {
        if (selected.length === 0) {
          return { success: false, cancelled: true }; // 空数组，用户取消
        }
        zipPath = selected[0];
      } else {
        zipPath = selected;
      }

      // 确保 zipPath 有效
      if (!zipPath) {
        return { success: false, cancelled: true };
      }

      startTabLoading('backup');
      setIsBackupRunning(true);
      setBackupProgress(null);
      setJobOperation('zip_import');
      enterMaintenanceMode(t('data:governance.maintenance_import'));

      // 启动后台 ZIP 导入任务（password 非空时用于解封加密全保真包）
      const response = await DataGovernanceApi.importZip(zipPath, undefined, password);
      const safeSourceName = sanitizeImportedSourceName(zipPath);
      if (safeSourceName) pendingImportSourcesRef.current.set(response.job_id, safeSourceName);
      setBackupJobId(response.job_id);

      showGlobalNotification('info', t('data:governance.import_started'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });

      // 使用统一的监听 Hook 并等待任务终态（供口令错弹窗保留错误反馈）
      const outcomePromise = waitForBackupJobOutcome(response.job_id);
      await startListening(response.job_id);
      return await outcomePromise;
    } catch (error: unknown) {
      console.error('ZIP 导入失败:', error);
      const msg = describeBackupError(error, true);
      notifyBackupJobError(msg);
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      stopTabLoading('backup');
      return { success: false, error: msg };
    }
  }, [runBackupPreflight, setJobOperation, enterMaintenanceMode, reconcileMaintenanceMode, startListening, waitForBackupJobOutcome, t, describeBackupError, isBackupRunning, startTabLoading, stopTabLoading, isNativeMobile]);

  // 删除备份
  const deleteBackup = useCallback(async (backupId: string) => {
    startTabLoading('backup');
    try {
      const deleted = await DataGovernanceApi.deleteBackup(backupId);
      if (deleted === true) {
        setBackupVerification(backupId, 'unverified');
        removeImportedBackupName(backupId);
        showGlobalNotification('success', t('data:governance.backup_deleted'));
      } else {
        showGlobalNotification('warning', t('data:backup_import.error_file_not_found'));
      }
      await loadBackups();
    } catch (error: unknown) {
      console.error('删除备份失败:', error);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      stopTabLoading('backup');
    }
  }, [loadBackups, removeImportedBackupName, setBackupVerification, t, startTabLoading, stopTabLoading]);

  // 验证备份（展示详细结果）
  const verifyBackup = useCallback(async (backupId: string) => {
    if (backupLoading || isBackupRunning || isAutoVerifying) return;
    const previous = verificationStatusMap[backupId] ?? 'unverified';
    startTabLoading('backup');
    setBackupVerification(backupId, 'verifying');
    try {
      const result = await DataGovernanceApi.verifyBackup(backupId);
      setBackupVerification(backupId, result.is_valid ? 'verified' : 'failed');
      setVerifyResult({ ...result, snapshotId: backupId });
      void loadBackups();
      setShowVerifyDialog(true);
    } catch (error: unknown) {
      console.error('验证备份失败:', error);
      setBackupVerification(backupId, previous);
      showGlobalNotification('error', getErrorMessage(error));
    } finally {
      stopTabLoading('backup');
    }
  }, [backupLoading, isBackupRunning, isAutoVerifying, verificationStatusMap, startTabLoading, stopTabLoading, setBackupVerification, loadBackups]);

  const dispatchRestoreBackupJob = useCallback(async (
    backupId: string,
    managedReviewId?: string,
  ): Promise<boolean> => {
    setIsBackupRunning(true);
    setBackupProgress(null);
    setJobOperation('restore');
    enterMaintenanceMode(t('data:governance.maintenance_restore'));

    try {
      // 启动后台恢复任务；仅在桌面明确二次同意时通过第四参数传递当次 managed_review_id
      const response = managedReviewId
        ? await DataGovernanceApi.restoreBackup(backupId, undefined, undefined, managedReviewId)
        : await DataGovernanceApi.restoreBackup(backupId);
      setBackupJobId(response.job_id);

      showGlobalNotification('info', t('data:governance.restore_started'), undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });

      // 使用统一的监听 Hook
      await startListening(response.job_id);
      return true;
    } catch (error: unknown) {
      console.error('恢复备份失败:', error);
      const rawMsg = getErrorMessage(error);
      const localized = describeBackupError(error);
      if (
        isManagedRestoreReviewRequiredError(rawMsg)
        || rawMsg.includes('E_SYNC_UPLOAD_UNCONFIRMED')
        || rawMsg.includes('E_MANAGED_SYNC_PENDING')
      ) {
        showRestoreBlockedNotice(localized);
      }
      showGlobalNotification('error', localized, undefined, {
        replaceKey: BACKUP_JOB_NOTIFICATION_KEY,
      });
      setIsBackupRunning(false);
      void reconcileMaintenanceMode();
      setJobOperation(null);
      stopTabLoading('backup');
      return false;
    }
  }, [setJobOperation, enterMaintenanceMode, reconcileMaintenanceMode, startListening, describeBackupError, t, stopTabLoading]);

  // 恢复备份（异步，含同步状态防误覆盖预检、磁盘空间预检查与桌面受管记录二次核对）
  const restoreBackup = useCallback(async (
    backupId: string,
    options?: { allowPendingOverwrite?: boolean },
  ): Promise<boolean | 'blocked_closed'> => {
    // 每次发起新的恢复流程都会使任何旧的受管覆盖核对失效（禁止沿用上次确认）
    const reviewGen = ++managedReviewGenRef.current;
    setPendingManagedReview(null);
    setManagedReviewAckChecked(false);

    // 如果已有任务在运行，不允许再次启动
    if (isBackupRunning) {
      showGlobalNotification('warning', t('data:governance.backup_already_running'));
      return false;
    }
    const preStore = useGlobalSyncStore.getState();
    if (preStore.isSyncing || isSyncRunning) {
      showGlobalNotification('warning', t('data:governance.restore_guard_syncing'));
      return false;
    }
    if (hasLiveManagedSyncPending(preStore.progress)) {
      const msg = t('data:governance.restore_blocked_managed_sync_pending');
      setRestoreBlockedNotice(msg);
      showGlobalNotification('warning', msg);
      return false;
    }

    const selectedBackup = backups.find((backup) => backup.path === backupId);
    const verification = verificationStatusMap[backupId];
    if (!selectedBackup || backupListError) {
      showGlobalNotification('warning', t('data:backup_import.error_get_backup_info'));
      return false;
    }
    if (!isRestorableBackup(selectedBackup, verification)) {
      const reason = selectedBackup.anki_media_missing ? 'data:governance.anki_media_missing'
        : selectedBackup.recovery_kind === 'damaged' ? 'data:governance.damaged_backup_notice'
        : verification === 'failed' ? 'data:governance.failed_backup_notice'
        : verification === 'verifying' ? 'data:governance.verification_verifying'
        : 'data:governance.restore_non_full_not_supported';
      showGlobalNotification('warning', t(reason));
      return false;
    }

    const freshSync = await recheckRestoreSyncGuard();
    if (reviewGen !== managedReviewGenRef.current) return false;
    const afterSyncStore = useGlobalSyncStore.getState();
    const liveGuard = evaluateRestoreSyncGuard({
      checking: false,
      isSyncing: afterSyncStore.isSyncing || isSyncRunning,
      strategyUnavailable: isSyncStrategyUnavailable(afterSyncStore),
      syncProgress: afterSyncStore.progress,
      syncStatus: freshSync.status,
      syncStatusLoaded: true,
      syncStatusError: freshSync.error,
    });
    if (!canConfirmRestoreWithGuard(liveGuard, options?.allowPendingOverwrite === true)) {
      setRecoveryPendingOverwriteAck(false);
      setImportPendingOverwriteAck(false);
      const warnText = liveGuard.kind === 'managed_pending'
        ? t('data:governance.restore_blocked_managed_sync_pending')
        : liveGuard.kind === 'syncing'
          ? t('data:governance.restore_guard_syncing')
          : liveGuard.kind === 'status_unknown'
            ? t('data:governance.restore_guard_status_unknown')
            : liveGuard.kind === 'pending_changes' && liveGuard.pendingCount > 0
              ? t('data:governance.restore_guard_pending_changes', { count: liveGuard.pendingCount })
              : t('data:governance.restore_guard_pending_changes_unknown_count');
      showGlobalNotification('warning', warnText);
      return false;
    }

    // Task 1: 恢复前磁盘空间与桌面受管记录检查
    setRestoreBlockedNotice(null);
    startTabLoading('backup');
    let closeShortcutDialogs = true;
    let verifiedCurrent: BackupInfoResponse | undefined;
    let reviewDecision: ReturnType<typeof classifyRestoreManagedReview> = { kind: 'proceed_normal' };
    try {
      const spaceCheck = await runBackupPreflight(() => DataGovernanceApi.checkDiskSpaceForRestore(backupId));
      if (!spaceCheck || reviewGen !== managedReviewGenRef.current) {
        stopTabLoading('backup');
        return false;
      }
      const postDiskStore = useGlobalSyncStore.getState();
      const postDiskStrategyUnavailable = isSyncStrategyUnavailable(postDiskStore);
      if (
        postDiskStore.isSyncing
        || hasLiveManagedSyncPending(postDiskStore.progress)
        || postDiskStrategyUnavailable
      ) {
        closeShortcutDialogs = false;
        const msg = hasLiveManagedSyncPending(postDiskStore.progress)
          ? t('data:governance.restore_blocked_managed_sync_pending')
          : postDiskStrategyUnavailable
            ? t('data:governance.restore_guard_status_unknown')
            : t('data:governance.restore_guard_syncing');
        if (hasLiveManagedSyncPending(postDiskStore.progress)) {
          setRestoreBlockedNotice(msg);
        }
        showGlobalNotification('warning', msg);
        stopTabLoading('backup');
        return false;
      }
      const current = latestBackups.current?.find(item => item.path === backupId);
      if (!current || !sameBackup(selectedBackup, current) || !isRestorableBackup(current)) {
        showGlobalNotification('warning', t('data:backup_import.error_get_backup_info'));
        stopTabLoading('backup');
        return false;
      }
      if (spaceCheck.has_enough_space !== true) {
        const { available_bytes: available, required_bytes: required } = spaceCheck;
        const exact = formatBytes(available) === formatBytes(required);
        showGlobalNotification('error', t('data:governance.restore_insufficient_space_units', {
          required: exact ? String(required) + ' B' : formatBytes(required),
          available: exact ? String(available) + ' B' : formatBytes(available),
        }));
        stopTabLoading('backup');
        return false;
      }
      verifiedCurrent = current;
      reviewDecision = classifyRestoreManagedReview(spaceCheck, !isNativeMobile);
    } catch (error: unknown) {
      // 只有 API 层确认是旧后端 CommandNotFound 时才会返回兼容结果。
      // 权限、I/O、清单损坏、目标卷不明等错误必须 fail-close。
      console.error('磁盘空间检查失败，已阻止恢复:', error);
      showGlobalNotification('error', describeBackupError(error));
      stopTabLoading('backup');
      return false;
    } finally {
      // Keep both shortcuts cancellable until the read-only preflight ends.
      if (closeShortcutDialogs) {
        setPendingRecoveryRestore(null);
        setRestorePrompt(null);
      }
    }

    if (reviewGen !== managedReviewGenRef.current || !verifiedCurrent) {
      stopTabLoading('backup');
      return false;
    }

    if (reviewDecision.kind === 'reject_unknown_or_legacy') {
      backupListRestoreOpenerRef.current = null;
      const msg = t('data:governance.restore_blocked_managed_review_unknown_host');
      showRestoreBlockedNotice(msg);
      showGlobalNotification('error', msg, undefined, { replaceKey: BACKUP_JOB_NOTIFICATION_KEY });
      stopTabLoading('backup');
      return 'blocked_closed';
    }

    if (reviewDecision.kind === 'reject_missing_review_id') {
      backupListRestoreOpenerRef.current = null;
      const msg = t('data:governance.restore_blocked_managed_review_missing_id', {
        count: reviewDecision.count,
      });
      showRestoreBlockedNotice(msg);
      showGlobalNotification('error', msg, undefined, { replaceKey: BACKUP_JOB_NOTIFICATION_KEY });
      stopTabLoading('backup');
      return 'blocked_closed';
    }

    if (reviewDecision.kind === 'require_review') {
      const opener = backupListRestoreOpenerRef.current?.backupId === backupId
        ? backupListRestoreOpenerRef.current
        : null;
      backupListRestoreOpenerRef.current = null;
      pendingManagedReviewReturnFocusRef.current = null;
      stopTabLoading('backup');
      setManagedReviewAckChecked(false);
      setPendingManagedReview({
        backup: verifiedCurrent,
        backupId,
        snapshotName: formatSnapshotDisplayName(backupId, importedBackupNames[backupId]),
        snapshotTime: recoverySnapshotAriaLabels.get(backupId) ?? formatTimestamp(verifiedCurrent.created_at),
        managedRecordCount: reviewDecision.count,
        managedReviewId: reviewDecision.reviewId,
        allowPendingOverwrite: options?.allowPendingOverwrite === true,
        generation: reviewGen,
        returnFocusBackupId: opener?.backupId,
        returnFocusElement: opener?.element ?? null,
      });
      return true;
    }

    backupListRestoreOpenerRef.current = null;
    return dispatchRestoreBackupJob(backupId);
  }, [
    backups,
    backupListError,
    verificationStatusMap,
    runBackupPreflight,
    recheckRestoreSyncGuard,
    importedBackupNames,
    recoverySnapshotAriaLabels,
    isNativeMobile,
    showRestoreBlockedNotice,
    dispatchRestoreBackupJob,
    describeBackupError,
    t,
    isBackupRunning,
    isSyncRunning,
    startTabLoading,
    stopTabLoading,
  ]);

  const confirmManagedRestoreReview = useCallback(async () => {
    const review = pendingManagedReview;
    if (
      !review ||
      !managedReviewAckChecked ||
      review.generation !== managedReviewGenRef.current ||
      isBackupRunning
    ) {
      return;
    }
    // Single-use review token: consume immediately and capture confirmGen so any
    // cancel, entry switch, target change, or unmount during the async recheck aborts.
    const confirmGen = ++managedReviewGenRef.current;
    pendingManagedReviewReturnFocusRef.current = null;
    backupListRestoreOpenerRef.current = null;
    pendingManagedReviewRef.current = null;
    setPendingManagedReview(null);
    setManagedReviewAckChecked(false);

    const preStore = useGlobalSyncStore.getState();
    if (preStore.isSyncing || isSyncRunning) {
      showGlobalNotification('warning', t('data:governance.restore_guard_syncing'));
      return;
    }
    if (hasLiveManagedSyncPending(preStore.progress)) {
      const msg = t('data:governance.restore_blocked_managed_sync_pending');
      setRestoreBlockedNotice(msg);
      showGlobalNotification('warning', msg);
      return;
    }
    if (isSyncStrategyUnavailable(preStore)) {
      showGlobalNotification('warning', t('data:governance.restore_guard_status_unknown'));
      return;
    }

    const freshSync = await recheckRestoreSyncGuard();
    if (confirmGen !== managedReviewGenRef.current) {
      return;
    }
    const afterSyncStore = useGlobalSyncStore.getState();
    const liveGuard = evaluateRestoreSyncGuard({
      checking: false,
      isSyncing: afterSyncStore.isSyncing || isSyncRunning,
      strategyUnavailable: isSyncStrategyUnavailable(afterSyncStore),
      syncProgress: afterSyncStore.progress,
      syncStatus: freshSync.status,
      syncStatusLoaded: true,
      syncStatusError: freshSync.error,
    });
    if (!canConfirmRestoreWithGuard(liveGuard, review.allowPendingOverwrite)) {
      const warnText = liveGuard.kind === 'managed_pending'
        ? t('data:governance.restore_blocked_managed_sync_pending')
        : liveGuard.kind === 'syncing'
          ? t('data:governance.restore_guard_syncing')
          : liveGuard.kind === 'status_unknown'
            ? t('data:governance.restore_guard_status_unknown')
            : liveGuard.kind === 'pending_changes' && liveGuard.pendingCount > 0
              ? t('data:governance.restore_guard_pending_changes', { count: liveGuard.pendingCount })
              : t('data:governance.restore_guard_pending_changes_unknown_count');
      if (liveGuard.kind === 'managed_pending') {
        setRestoreBlockedNotice(warnText);
      }
      showGlobalNotification('warning', warnText);
      return;
    }

    const current = latestBackups.current?.find((item) => item.path === review.backupId);
    const verification = verificationStatusMap[review.backupId];
    if (
      backupListError ||
      !current ||
      !sameBackup(review.backup, current) ||
      !isRestorableBackup(current, verification)
    ) {
      showGlobalNotification('warning', t('data:backup_import.error_get_backup_info'));
      return;
    }
    if (!review.managedReviewId || review.managedReviewId.trim().length === 0) {
      const msg = t('data:governance.restore_blocked_managed_review_missing_id', {
        count: review.managedRecordCount,
      });
      showRestoreBlockedNotice(msg);
      showGlobalNotification('error', msg);
      return;
    }

    startTabLoading('backup');
    await dispatchRestoreBackupJob(review.backupId, review.managedReviewId);
  }, [
    pendingManagedReview,
    managedReviewAckChecked,
    isBackupRunning,
    isSyncRunning,
    recheckRestoreSyncGuard,
    verificationStatusMap,
    backupListError,
    startTabLoading,
    showRestoreBlockedNotice,
    dispatchRestoreBackupJob,
    t,
  ]);

  useEffect(() => {
    if (
      restoreBlockedNotice &&
      activeTab === 'recovery' &&
      !pendingRecoveryRestore &&
      !restorePrompt &&
      !pendingManagedReview
    ) {
      recoveryBlockedAlertRef.current?.focus();
    }
  }, [restoreBlockedNotice, restoreBlockedSeq, activeTab, pendingRecoveryRestore, restorePrompt, pendingManagedReview]);

  // Invalidate any pending managed-data overwrite review immediately if the target
  // backup disappears, changes, or becomes non-restorable while the dialog is open.
  useEffect(() => {
    if (!pendingManagedReview) return;
    const current = backups.find((item) => item.path === pendingManagedReview.backupId);
    const verification = verificationStatusMap[pendingManagedReview.backupId];
    if (
      backupListError ||
      !current ||
      !sameBackup(pendingManagedReview.backup, current) ||
      !isRestorableBackup(current, verification)
    ) {
      cancelManagedReview();
      showGlobalNotification('warning', t('data:backup_import.error_get_backup_info'));
    }
  }, [pendingManagedReview, backups, backupListError, verificationStatusMap, cancelManagedReview, t]);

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

  const retryVerification = useCallback(async (event: React.MouseEvent<HTMLButtonElement>) => {
    if (syncLoading || useGlobalSyncStore.getState().isSyncing) return;
    const trigger = event.currentTarget;
    // Keep the panel reference: a successful check unmounts its button.
    const panel = trigger.closest<HTMLElement>('[role="tabpanel"]');
    const wasFocused = document.activeElement === trigger;
    startTabLoading('sync');
    try {
      // A committed transfer must never be replayed just to refresh its checks.
      const { quarantine, issue } = await verifySyncCompletion();
      if (quarantine) window.dispatchEvent(new CustomEvent('data-governance:local-change'));
      if (!issue && wasFocused && (document.activeElement === trigger || document.activeElement === document.body)) {
        panel?.focus({ preventScroll: true });
      }
    } finally {
      stopTabLoading('sync');
    }
  }, [syncLoading, startTabLoading, stopTabLoading, verifySyncCompletion]);

  // 执行云端同步（带进度事件）
  const runCloudSync = useCallback(async (
    direction: SyncProgressDirection,
    _strategy: MergeStrategy,
    confirmedTarget?: cloudApi.SafeCloudStorageConfig,
    previewId?: string
  ): Promise<boolean> => {
    if (isSyncRunning || syncInFlightRef.current) {
      showGlobalNotification(
        'warning',
        t('data:governance.sync_already_running')
      );
      return false;
    }
    // 全局占用：拦截来自其他入口（如设置页同步区块）的并发触发
    if (useSystemStatusStore.getState().maintenanceMode) {
      showGlobalNotification('warning', t('common:maintenance.banner_description'));
      return false;
    }
    const preflight = beginManualSync();
    if (!preflight) {
      showGlobalNotification(
        'warning',
        t('data:governance.sync_already_running')
      );
      return false;
    }
    syncInFlightRef.current = true;

    startTabLoading('sync');
    setIsSyncRunning(true);
    // 结束时保留展示的进度：失败时带 error，供面板继续显示错误结论
    let target = confirmedTarget ?? readSyncDestination();
    let finalProgress: DashboardSyncProgress | null = null;
    const failWith = (errorMessage: string) => {
      finalProgress = {
        ...createFailedSyncProgress(useGlobalSyncStore.getState().progress, errorMessage),
        dashboardRequest: { direction, target },
      };
    };
    let succeeded = false;
    let syncMaintenanceGeneration: number | null = null;

    try {
      // Header and retry actions can capture a choice that is still being saved.
      const strategy = await preflight.wait(useGlobalSyncStore.getState().hydrateSyncStrategy());
      const cloudConfig = await preflight.wait(loadCloudSyncConfig());
      if (!cloudConfig) {
        setCloudSyncConfigured(false);
        showGlobalNotification(
          'warning',
          t('data:governance.cloud_sync_not_configured'),
          t('data:governance.cloud_sync_configure_now')
        );
        return false;
      }
      const showDestination = (destination: cloudApi.SafeCloudStorageConfig | null) => {
        // Publish only the public fields to this view. An older background
        // refresh must not overwrite the destination the user is reviewing.
        cloudConfigRequest.current += 1;
        setCloudSyncConfigured(Boolean(destination));
        setCloudSyncSummary(destination && { provider: destination.provider, root: destination.root, destination });
      };
      showDestination(cloudApi.toSafeCloudStorageConfig(cloudConfig));
      // A cold cache has no target at click time. Bind retry to this read,
      // without ever replacing the user's original confirmed destination.
      target ??= cloudApi.toSafeCloudStorageConfig(cloudConfig);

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
        const gap = await preflight.wait(DataGovernanceApi.detectPruneGap(cloudConfig));
        if (typeof gap?.has_gap !== 'boolean') throw new Error(t('data:governance.sync_failed'));
        if (gap.has_gap) {
          const since = gap.since_version;
          const minAvail = gap.min_available_version ?? 0;
          throw new Error(gap.gap_details ?? t('data:governance.sync_prune_gap_warning', {
            since,
            minAvail,
          }));
        }
      }

      if (useSystemStatusStore.getState().maintenanceMode) {
        showGlobalNotification('warning', t('common:maintenance.banner_description'));
        return false;
      }
      enterMaintenanceMode(t('data:governance.maintenance_sync'));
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
        window.dispatchEvent(new CustomEvent('data-governance:local-change'));
        if (destination === null || (destination && !cloudApi.matchesCloudDestination(cloudConfig, destination))) {
          showGlobalNotification('warning', t('data:governance.initialize_target_changed'));
        } else if (result.error_message) {
          showGlobalNotification('warning', sanitizeAclErrorMessage(result.error_message, t, i18n?.language));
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
        setConflicts(null);
      } else {
        const errorMessage = result.error_message ?? t('data:governance.sync_failed');
        if (isSyncCancelledMessage(errorMessage)) {
          // The command has stopped. A background status read must not
          // retain the cancel slot, maintenance mode or the running UI.
          void loadSyncStatus({ silent: true });
          showGlobalNotification('info', t('data:governance.sync_cancelled'));
          return false;
        } else {
          const sanitized = sanitizeAclErrorMessage(errorMessage, t, i18n?.language);
          failWith(sanitized);
          notifyErrorDeduped('error', sanitized);
        }
        await loadSyncStatus();
      }
      return succeeded;
    } catch (error: unknown) {
      if (preflight.signal.aborted) {
        showGlobalNotification('info', t('data:governance.sync_cancelled'));
        return false;
      }
      const rawMessage = getErrorMessage(error);
      if (isSyncCancelledMessage(rawMessage)) {
        finalProgress = null;
        showGlobalNotification('info', t('data:governance.sync_cancelled'));
      } else {
        const errorMessage = sanitizeAclErrorMessage(rawMessage, t, i18n?.language);
        failWith(errorMessage);
        if (shouldNotifyDeduped('error', errorMessage)) {
          showGlobalNotification('error', errorMessage);
        }
      }
      return false;
    } finally {
      stopTabLoading('sync');
      setIsSyncRunning(false);
      syncInFlightRef.current = false;
      useGlobalSyncStore.getState().endSync(finalProgress);
      if (syncMaintenanceGeneration === useSystemStatusStore.getState().maintenanceGeneration) {
        exitMaintenanceMode();
      }
    }
  }, [
    beginManualSync,
    isSyncRunning,
    loadCloudSyncConfig,
    loadSyncStatus,
    verifySyncCompletion,
    enterMaintenanceMode,
    exitMaintenanceMode,
    startTabLoading,
    stopTabLoading,
    i18n?.language,
    t,
  ]);

  // 检测冲突
  const detectConflicts = useCallback(async () => {
    if (isSyncRunning || syncInFlightRef.current) {
      showGlobalNotification(
        'warning',
        t('data:governance.sync_already_running')
      );
      return;
    }
    if (detectInFlightRef.current) {
      showGlobalNotification(
        'warning',
        t('data:governance.detect_conflicts_running')
      );
      return;
    }
    detectInFlightRef.current = true;
    startTabLoading('sync');
    setConflicts(null);
    try {
      const cloudConfig = await loadCloudSyncConfig();

      if (!cloudConfig) {
        showGlobalNotification(
          'warning',
          t('data:governance.cloud_sync_not_configured'),
          t('data:governance.cloud_sync_configure_now')
        );
        return;
      }

      const [result, recordGroups] = await Promise.all([
        DataGovernanceApi.detectConflicts(undefined, cloudConfig),
        refreshSyncConflictCount(),
      ]);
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
      setConflicts(mergedResult);

      showGlobalNotification(
        mergedResult.has_conflicts ? 'warning' : 'success',
        mergedResult.has_conflicts
          ? t('data:governance.conflicts_found')
          : t('data:governance.no_conflicts')
      );
    } catch (error: unknown) {
      console.error('检测冲突失败:', error);
      setConflicts(null);
      notifyErrorDeduped('error', formatGovernanceError(error, t, i18n?.language));
    } finally {
      stopTabLoading('sync');
      detectInFlightRef.current = false;
    }
  }, [isSyncRunning, loadCloudSyncConfig, startTabLoading, stopTabLoading, i18n?.language, t]);

  const [externalConflictJumpSignal, setExternalConflictJumpSignal] = useState(0);

  // 跳转到记录级冲突面板（旧版批量清单级覆盖接口 data_governance_resolve_conflicts 已停用）
  const jumpToRecordConflicts = useCallback(() => {
    setSyncTabVisited(true);
    setActiveTab('sync');
    setExternalConflictJumpSignal((n) => n + 1);
  }, []);

  // 预取审计日志：提升切换体验（并与单测期望对齐）
  useEffect(() => {
    let mounted = true;
    const generation = ++auditRequestGeneration.current;
    void (async () => {
      try {
        const result = await DataGovernanceApi.getAuditLogs(undefined, undefined, AUDIT_PAGE_SIZE);
        if (mounted && auditRequestGeneration.current === generation) {
          const logs = Array.isArray(result) ? result : Array.isArray(result?.logs) ? result.logs : [];
          setAuditLogs(logs);
          setAuditTotal(typeof result?.total === 'number' ? result.total : logs.length);
          setAuditLoadError(null);
        }
      } catch (error: unknown) {
        console.error('预加载审计日志失败:', error);
        if (mounted && auditRequestGeneration.current === generation) {
          setAuditLoadError(getErrorMessage(error));
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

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
        setSyncTabVisited(true);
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

  useRefreshOnReturn(() => activeTab === 'audit' ? reloadAuditLogs() : loadActiveTab());

  useEffect(loadActiveTab, [loadActiveTab]);

  // 首屏冷启动即水合本地备份统计与同步/云存储配置，避免概览页与同步页在首次访问前显示 0 / 未配置
  // embedded 模式下由当前激活 Tab 按需加载，保持原有按需请求契约
  useEffect(() => {
    if (embedded) return;
    void loadBackups();
    void loadSyncStatus({ silent: true });
    void refreshCloudSyncConfigured();
  }, [embedded, loadBackups, loadSyncStatus, refreshCloudSyncConfigured]);

  // 停留在同步标签页时后台静默轮询 + 监听本地编辑/窗口获焦，离线也能及时更新待同步计数
  useEffect(() => {
    if (activeTab !== 'sync') return;
    const refreshSilently = () => {
      if (!syncInFlightRef.current) {
        void loadSyncStatus({ silent: true });
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshSilently();
      }
    };
    const intervalId = window.setInterval(refreshSilently, 5000);
    window.addEventListener('data-governance:local-change', refreshSilently);
    window.addEventListener('focus', refreshSilently);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('data-governance:local-change', refreshSilently);
      window.removeEventListener('focus', refreshSilently);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [activeTab, loadSyncStatus]);

  // 监听可恢复任务事件（应用启动时发送）
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let mounted = true;
    
    void (async () => {
      try {
        const maybeUnlisten = await listen<unknown[]>('backup-jobs-resumable', (event) => {
          // 检查组件是否仍然挂载
          if (!mounted) return;

          // 启动事件只负责提示；重新走列表命令，以取得后端根据 ZIP 条目
          // 实时计算的 requires_password，避免密封导入续传绕过口令对话框。
          void loadResumableJobs();
          const count = Array.isArray(event.payload) ? event.payload.length : 0;
          if (count > 0) {
            showGlobalNotification(
              'info',
              tRef.current('data:governance.resumable_jobs_found', {
                count,
              })
            );
          }
        });

        if (!mounted) {
          // 组件已卸载，立即清理
          if (typeof maybeUnlisten === 'function') {
            maybeUnlisten();
          }
          return;
        }

        if (typeof maybeUnlisten === 'function') {
          unlisten = maybeUnlisten;
        }
      } catch (error: unknown) {
        // 测试环境或非 Tauri 环境下可能不可用；静默失败即可
      }
    })();
    
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [loadResumableJobs]);

  // 组件挂载时自动重连到正在运行的备份任务
  useEffect(() => {
    let mounted = true;

    const reconnectRunningJob = async () => {
      // 如果已经在监听，不需要重连
      if (isBackupRunning) return;

      try {
        const maintenanceGeneration =
          useSystemStatusStore.getState().maintenanceGeneration;
        const allJobs = await DataGovernanceApi.listBackupJobs();
        if (!mounted || useSystemStatusStore.getState().maintenanceGeneration !== maintenanceGeneration) return;
        const maintenance = await DataGovernanceApi.getMaintenanceStatus();
        if (!mounted || useSystemStatusStore.getState().maintenanceGeneration !== maintenanceGeneration) return;

        // A ZIP import and a full restore both have kind "import". Match the
        // actual operation by id, even if another job was queued first.
        const operation = maintenance?.current_operation;
        const active = allJobs.filter(j => j.status === 'running' || j.status === 'queued');
        const runningJob = active.find(j => j.job_id === operation?.operation_id)
          ?? active.find(j => j.status === 'running') ?? active[0];
        if (runningJob) {
          const kind = operation?.operation_id === runningJob.job_id ? operation.kind : null;
          const op: BackupJobOperation = kind === 'restore' || kind === 'zip_import' || kind === 'zip_export'
            ? kind : runningJob.kind === 'import' ? 'zip_import' : 'backup';
          setJobOperation(op);
          setBackupJobId(runningJob.job_id);
          setIsBackupRunning(true);
          setBackupProgress({
            ...runningJob,
            processed_items: 0, total_items: 0,
            cancellable: runningJob.cancellable ?? false,
          });
          enterMaintenanceMode(t(op === 'restore'
            ? 'data:governance.maintenance_restore' : 'data:governance.maintenance_backup'));
          await startListening(runningJob.job_id);
          return;
        }

        // A finished restore keeps the cutover barrier until restart. Never
        // let a navigation away and back turn it into a dismissible banner.
        if (maintenance?.is_in_maintenance_mode) {
          const hasBlockedWithoutOp = !operation && (maintenance.blocked_components?.length ?? 0) > 0;
          const hasComponentIssues = (maintenance.component_issues?.length ?? 0) > 0;
          if (operation?.kind === 'restore' || hasBlockedWithoutOp || hasComponentIssues) {
            requireMaintenanceRestart(t('common:maintenance.recovery_required'));
            const completedRestoreJob = [...allJobs]
              .reverse()
              .find(j => j.status === 'completed' && j.result?.success === true && j.result.requires_restart === true);
            if (completedRestoreJob) {
              const notices = extractRestoreRestartNotices(completedRestoreJob.result?.stats as Record<string, unknown> | undefined);
              writePendingRestoreRestart(notices);
              pauseAutoSyncAfterRestore();
              setRestoreRestartNotices(notices);
              setShowRestartDialog(true);
            } else if (operation?.kind === 'restore' || hasBlockedWithoutOp) {
              const cachedNotices = readPendingRestoreRestart();
              if (cachedNotices) {
                pauseAutoSyncAfterRestore();
                setRestoreRestartNotices(cachedNotices);
                setShowRestartDialog(true);
              }
            }
          }
        } else {
          clearPendingRestoreRestart();
          if (!useGlobalSyncStore.getState().isSyncing) {
            // No backup job does not mean a still-running sync has released its barrier.
            exitMaintenanceMode();
          }
        }
      } catch (error: unknown) {
        console.error('检查运行中的备份任务失败:', error);
        showGlobalNotification(
          'warning',
          t('data:governance.reconnect_running_job_failed')
        );
      }
    };

    void reconnectRunningJob();

    return () => {
      mounted = false;
    };
  }, []); // 仅在挂载时执行一次

  const revealActiveMaintenanceDetail = useCallback(() => {
    const reasonText = maintenanceReason ?? '';
    let nextTab: DashboardTab = activeTab;
    if (isSyncRunning || globalSyncing || /同步|sync/i.test(reasonText)) {
      nextTab = 'sync';
      setSyncTabVisited(true);
    } else if (isBackupRunning) {
      nextTab = 'backup';
    } else if (maintenanceRequiresRestart) {
      nextTab = 'recovery';
    } else if (/云|cloud/i.test(reasonText)) {
      nextTab = 'sync';
      setSyncTabVisited(true);
      setShowCloudSettingsEditor(true);
    } else if (/恢复|restore/i.test(reasonText)) {
      nextTab = 'recovery';
    } else if (maintenanceMode) {
      nextTab = cloudSyncConfigured ? 'sync' : 'backup';
      if (nextTab === 'sync') {
        setSyncTabVisited(true);
        setShowCloudSettingsEditor(true);
      }
    }
    setActiveTab(nextTab);
    const scrollDetailPanel = () => {
      if (typeof document === 'undefined') return;
      const target = document.querySelector<HTMLElement>(
        '[data-testid="active-sync-progress-panel"], [data-testid="cloud-op-progress-panel"], [data-testid="active-backup-progress-panel"], [data-testid="sync-status-overview-card"], [data-testid="recovery-quick-actions"]',
      );
      target?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => scrollDetailPanel());
    } else {
      scrollDetailPanel();
    }
  }, [
    activeTab,
    cloudSyncConfigured,
    globalSyncing,
    isBackupRunning,
    isSyncRunning,
    maintenanceMode,
    maintenanceReason,
    maintenanceRequiresRestart,
  ]);

  useAppEvent(
    APP_EVENTS.SETTINGS_NAVIGATE_TAB,
    (detail) => {
      if (
        (detail.tab === 'data-governance' || (detail.tab as string) === 'data') &&
        !detail.dataGovernanceTab &&
        (maintenanceMode || isSyncRunning || globalSyncing || isBackupRunning)
      ) {
        revealActiveMaintenanceDetail();
      }
    },
    [revealActiveMaintenanceDetail, maintenanceMode, isSyncRunning, globalSyncing, isBackupRunning],
  );

  // 启动/挂载即刷新持久化未解决冲突计数，并监听外部跳转冲突事件
  const refreshUnresolvedConflicts = useCallback(() => {
    const fn = useGlobalSyncStore?.getState?.()?.refreshUnresolvedConflictCount;
    if (typeof fn === 'function') {
      void fn();
    }
  }, []);

  useEffect(() => {
    refreshUnresolvedConflicts();
  }, [refreshUnresolvedConflicts]);

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'data-governance:local-change',
        listener: () => { refreshUnresolvedConflicts(); },
      },
      {
        target: 'window',
        type: 'data-governance:jump-to-conflicts',
        listener: () => { jumpToRecordConflicts(); },
      },
    ],
    [jumpToRecordConflicts, refreshUnresolvedConflicts],
  );

  const tabTriggerClassName =
    'inline-flex shrink-0 max-w-full cursor-pointer min-h-[var(--touch-target-size)] lg:min-h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border-0 bg-transparent !px-2.5 sm:!px-3 !py-1 !text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground data-[state=active]:bg-muted data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-none sm:justify-start';
  const governanceTabsListRef = useRef<HTMLDivElement>(null);
  const [tabsScrollHints, setTabsScrollHints] = useState({ left: false, right: false });

  const updateTabsScrollHints = useCallback(() => {
    const el = governanceTabsListRef.current;
    if (!el) return;
    const maxScrollLeft = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 2;
    const right = maxScrollLeft - el.scrollLeft > 2;
    setTabsScrollHints((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    governanceTabsListRef.current
      ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateTabsScrollHints();
  }, [activeTab, updateTabsScrollHints]);

  useEffect(() => {
    const el = governanceTabsListRef.current;
    if (!el) return undefined;
    updateTabsScrollHints();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateTabsScrollHints) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [debugTabEnabled, cloudSyncConfigured, hideHeaderQuickSync, updateTabsScrollHints]);

  const tabsMaskImage = tabsScrollHints.left && tabsScrollHints.right
    ? 'linear-gradient(to right, transparent, black 16px, black calc(100% - 26px), transparent)'
    : tabsScrollHints.right
      ? 'linear-gradient(to right, black calc(100% - 26px), transparent)'
      : tabsScrollHints.left
        ? 'linear-gradient(to right, transparent, black 16px)'
        : undefined;

  const importedSnapshot = restorePrompt && backups.find(item => item.path === restorePrompt.id);
  const checkingRestore = isBackupRunning && !currentJobOperation;
  const importReady = importedSnapshot && !backupListError
    && isRestorableBackup(importedSnapshot, verificationStatusMap[importedSnapshot.path]);
  const listError = backupListError ? (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-foreground">
      <span>{t('data:load_backup_list_failed')}</span>
      <DsButton variant="outline" size="sm" disabled={backupLoading} onClick={() => void loadBackups()}>
        {t('common:actions.retry')}
      </DsButton>
    </div>
  ) : null;
  const recoveryProgress = activeTab === 'recovery' && isBackupRunning && currentJobOperation ? (
    <BackupProgressPanel
      backupProgress={backupProgress}
      currentJobOperation={currentJobOperation}
      onCancelBackup={cancelBackup}
      cancelState={cancelState}
    />
  ) : null;

  const content = (
    <Tabs value={activeTab} onValueChange={(v) => handleSelectTab(v as DashboardTab)} className="w-full min-w-0 max-w-full">
      {maintenanceMode ? (
        <div
          role="status"
          data-testid="governance-maintenance-banner"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CircleNotch className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-warning" />
            <span className="font-medium text-warning">
              {t('data:governance.maintenance_banner_active')}
            </span>
            {maintenanceReason && (
              <span className="truncate text-muted-foreground">
                · {maintenanceReason}
              </span>
            )}
          </div>
          <DsButton
            type="button"
            variant="outline"
            size="sm"
            data-testid="governance-maintenance-view-details"
            onClick={revealActiveMaintenanceDetail}
            className="h-7 px-2.5 text-xs"
          >
            {t('data:governance.maintenance_view_details', {
              defaultValue: i18n?.language?.startsWith('en') ? 'View Details' : '查看详情',
            })}
          </DsButton>
        </div>
      ) : unresolvedConflictCount > 0 ? (
        <div
          role="alert"
          data-testid="governance-unresolved-conflicts-banner"
          className="mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Warning className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold text-foreground">
                {t('data:governance.unresolved_conflicts_banner_title', {
                  count: unresolvedConflictCount,
                })}
              </div>
              <p className="text-muted-foreground leading-relaxed">
                {t('data:governance.unresolved_conflicts_banner_desc')}
              </p>
            </div>
          </div>
          <DsButton
            type="button"
            variant="warning"
            size="sm"
            data-testid="governance-unresolved-conflicts-jump-btn"
            onClick={jumpToRecordConflicts}
            className="h-7 shrink-0 px-2.5 text-xs"
          >
            {t('data:governance.unresolved_conflicts_go_resolve')}
          </DsButton>
        </div>
      ) : null}
      {/* 单行可横向滚动页签条（窄屏 360px 带右侧渐隐与滑动指示提示），立即同步操作内联在同一行右侧。 */}
      <div
        className="relative z-10 mb-4 flex w-full min-w-0 max-w-full items-center gap-2 border-b border-border/40 pb-3"
        data-testid="governance-tabs-strip"
      >
        <div className="relative flex min-w-0 flex-1 items-center">
          <TabsList
            ref={governanceTabsListRef}
            aria-label={t('data:governance.tabs_nav_label')}
            onScroll={updateTabsScrollHints}
            style={{
              height: 'auto',
              ...(tabsMaskImage ? { maskImage: tabsMaskImage, WebkitMaskImage: tabsMaskImage } : {}),
            }}
            className="!flex !h-auto !min-h-0 w-full min-w-0 max-w-full flex-1 flex-nowrap items-center justify-start !gap-1.5 overflow-x-auto overscroll-x-contain rounded-none border-0 bg-transparent !p-0 !pr-5 scrollbar-none"
          >
            <TabsTrigger value="overview" aria-label={t('data:governance.tab_overview')} className={tabTriggerClassName}>
              <Gauge className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_overview')}</span>
            </TabsTrigger>
            <TabsTrigger value="recovery" aria-label={t('data:governance.tab_recovery')} className={tabTriggerClassName}>
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_recovery')}</span>
            </TabsTrigger>
            <TabsTrigger value="archive" aria-label={t('data:governance.tab_archive')} className={tabTriggerClassName}>
              <Archive className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_archive')}</span>
            </TabsTrigger>
            <TabsTrigger value="backup" aria-label={t('data:governance.tab_backup')} className={tabTriggerClassName}>
              <HardDrive className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_backup')}</span>
            </TabsTrigger>
            <TabsTrigger value="sync" aria-label={t('data:governance.tab_sync')} className={tabTriggerClassName}>
              <Cloud className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_sync')}</span>
              {unresolvedConflictCount > 0 && (
                <span
                  data-testid="governance-sync-tab-conflict-badge"
                  className="ml-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-warning/20 px-1.5 text-2xs font-semibold tabular-nums text-warning ring-1 ring-inset ring-warning/40"
                >
                  {unresolvedConflictCount}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger value="audit" aria-label={t('data:governance.tab_audit')} className={tabTriggerClassName}>
              <FileText className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_audit')}</span>
            </TabsTrigger>
            <TabsTrigger value="cache" aria-label={t('data:governance.tab_cache')} className={tabTriggerClassName}>
              <Image className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap text-xs">{t('data:governance.tab_cache')}</span>
            </TabsTrigger>
            {/* Debug 页签只在开发构建出现：生产里它的控件全部 disabled，
                对用户是一个「点得到但什么都不能做」的死页签，移动端尤其误导。 */}
            {debugTabEnabled && (
              <TabsTrigger value="debug" aria-label={t('data:governance.debug_tab_title')} className={tabTriggerClassName}>
                <Bug className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap text-xs">{t('data:governance.debug_tab_title')}</span>
              </TabsTrigger>
            )}
          </TabsList>
          {tabsScrollHints.right && (
            <span
              aria-hidden="true"
              data-testid="governance-tabs-scroll-hint"
              className="pointer-events-none absolute inset-y-0 right-0 flex items-center pl-2 text-muted-foreground/75"
            >
              <CaretRight className="h-3.5 w-3.5" weight="bold" />
            </span>
          )}
        </div>
        {!hideHeaderQuickSync && cloudSyncConfigured && activeTab !== 'sync' && (
          <div className="shrink-0">
            <QuickSyncNowButton
              dataTestId="governance-quick-sync-now-btn"
              cloudConfiguredOverride={cloudSyncConfigured}
              hideConflictBadge
              onSyncTrigger={() => runCloudSync('bidirectional', syncStrategy)}
            />
          </div>
        )}
      </div>

      <TabsContent value="overview">
        {isNativeMobile && <SecurityStatusIndicator className="mb-4" />}
        <OverviewTab
          migrationStatus={migrationStatus}
          healthCheck={healthCheck}
          loading={overviewLoading}
          onRunHealthCheck={runHealthCheck}
          backups={hasLoadedBackups ? backups : undefined}
          lastAutoVerifyResult={lastAutoVerifyResult}
          isVerifying={isAutoVerifying}
          onVerifyLatestBackup={verifyLatestBackup}
          onOpenArchive={() => setActiveTab('archive')}
          onOpenSync={() => handleSelectTab('sync')}
        />
      </TabsContent>

      <TabsContent value="recovery">
        <div className="space-y-6">
          {!showRecoveryImportDialog && recoveryProgress}
          <section data-testid="recovery-quick-actions" className="min-w-0">
            <GroupTitle
              title={t('data:governance.recovery_quick_title', {
                defaultValue: '从备份或快照恢复数据',
              })}
              description={t('data:governance.recovery_quick_desc', {
                defaultValue: '可直接导入加密备份 (.zip) 或选择本机完整快照一键恢复。',
              })}
            />
            <div className="rounded-2xl bg-muted p-4 space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <DsButton
                  variant="primary"
                  size="sm"
                  onClick={() => setShowRecoveryImportDialog(true)}
                  disabled={backupLoading || isBackupRunning || isAutoVerifying}
                  className="rounded-xl border-primary/40 bg-primary/15 px-4 font-medium text-primary hover:bg-primary/25"
                >
                  <Upload className="h-4 w-4 mr-1.5" />
                  {t('data:governance.recovery_import_encrypted_zip', {
                    defaultValue: '导入加密备份 (.zip)',
                  })}
                </DsButton>
                <DsButton
                  variant="outline"
                  size="sm"
                  onClick={() => setActiveTab('backup')}
                  className="rounded-xl border-border/70 bg-background/60 px-4 text-foreground hover:bg-background/90"
                >
                  <HardDrive className="h-4 w-4 mr-1.5" />
                  {t('data:governance.recovery_manage_backups', {
                    defaultValue: '前往备份管理',
                  })}
                </DsButton>
              </div>

              {restoreBlockedNotice && (
                <div
                  ref={recoveryBlockedAlertRef}
                  tabIndex={-1}
                  role="alert"
                  aria-live="assertive"
                  aria-atomic="true"
                  data-testid="restore-blocked-not-replaced-alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive focus:outline-none focus:ring-2 focus:ring-destructive/40"
                >
                  <span>{restoreBlockedNotice}</span>
                  <DsButton type="button" variant="outline" size="sm" onClick={() => setRestoreBlockedNotice(null)}>
                    {t('common:actions.close')}
                  </DsButton>
                </div>
              )}
              {managedSyncPendingNotice && (
                <p
                  role="alert"
                  data-testid="managed-sync-pending-restore-alert"
                  className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs font-medium text-warning"
                >
                  {managedSyncPendingNotice}
                </p>
              )}
              <div className="space-y-2">
                <div className="text-sm font-medium text-foreground">
                  {t('data:governance.recovery_restore_local_snapshot', {
                    defaultValue: '从本地快照恢复',
                  })}
                </div>
                {listError}
                {backupListError && backups.length === 0 ? null : backupLoading && backups.length === 0 ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
                    <CircleNotch size={14} className="animate-spin" />
                    {t('common:status.loading')}
                  </div>
                ) : backups.length === 0 ? (
                  <p className="text-xs text-muted-foreground py-1">
                    {t('data:governance.no_backups')}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {backups.map((backup) => {
                      const preRestoreSafety = isPreRestoreSafetySnapshot(backup);
                      const verification = verificationStatusMap[backup.path];
                      const restorable = isRestorableBackup(backup, verification);
                      const damaged = backup.recovery_kind === 'damaged';
                      const ariaTime =
                        recoverySnapshotAriaLabels.get(backup.path) ??
                        formatTimestamp(backup.created_at);
                      return (
                        <div
                          key={backup.path}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/40 bg-background/60 px-3 py-2.5"
                        >
                          <div className="min-w-0 flex flex-wrap items-center gap-2">
                            <div className="min-w-0 space-y-0.5">
                              {importedBackupNames[backup.path] ? (
                                <>
                                  <span className="block min-w-0 break-all text-sm font-medium text-foreground">
                                    {importedBackupNames[backup.path]}
                                  </span>
                                  <span className="block text-xs text-muted-foreground">
                                    {ariaTime}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <span className="block min-w-0 break-words text-sm font-medium text-foreground">
                                    {ariaTime}
                                  </span>
                                  <span className="block font-mono text-2xs text-muted-foreground break-all">
                                    {extractSnapshotName(backup.path)}
                                  </span>
                                </>
                              )}
                            </div>
                            <Badge
                              variant={
                                damaged || verification === 'failed' ? 'destructive'
                                  : preRestoreSafety ? 'secondary'
                                  : backup.backup_type === 'full'
                                    ? 'default'
                                    : 'secondary'
                              }
                              className="rounded-sm font-normal whitespace-nowrap"
                            >
                              {damaged ? t('data:governance.backup_damaged')
                                : verification === 'failed' ? t('data:governance.verification_failed')
                                : verification === 'verifying' ? t('data:governance.verification_verifying')
                                : preRestoreSafety && !restorable ? t('data:governance.backup_type_pre_restore_partial')
                                : preRestoreSafety ? t('data:governance.backup_type_pre_restore', {
                                    defaultValue: '[Pre-restore safety snapshot]',
                                  })
                                : backup.recovery_kind === 'partial_archive'
                                  ? t('data:governance.partial_archive', {
                                      defaultValue: 'Partial archive',
                                    })
                                  : backup.backup_type === 'full'
                                    ? t('data:governance.full')
                                    : t('data:governance.partial_overlay')}
                            </Badge>
                            <span className="font-mono text-xs text-muted-foreground whitespace-nowrap">
                              {formatBytes(backup.size)}
                            </span>
                          </div>
                          {!restorable && !damaged && verification !== 'failed' && verification !== 'verifying' && (
                            <p className="basis-full text-xs text-muted-foreground">
                              {t(backup.anki_media_missing
                                ? 'data:governance.anki_media_missing'
                                : preRestoreSafety
                                  ? 'data:governance.pre_restore_partial_entry_notice'
                                  : 'data:governance.recovery_partial_archive_notice')}
                            </p>
                          )}
                          {(damaged || verification === 'failed') && (
                            <p className="basis-full text-xs text-destructive">
                              {t(damaged ? 'data:governance.damaged_backup_notice' : 'data:governance.failed_backup_notice')}
                            </p>
                          )}
                          <DsButton
                            variant="outline"
                            size="sm"
                            disabled={backupLoading || backupListError || isAutoVerifying || isBackupRunning || !restorable}
                            onClick={() => setPendingRecoveryRestore(backup)}
                            aria-label={t('data:governance.restore_snapshot_aria', {
                              time: ariaTime,
                              defaultValue: '恢复 {{time}} 快照',
                            })}
                            className="gap-1.5"
                          >
                            <ArrowCounterClockwise size={14} className="shrink-0" />
                            <span>{t('data:governance.restore')}</span>
                          </DsButton>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </section>
          <RecoveryCenter mode="settings" />
          <DataMaintenanceSection />
        </div>
        <BackupImportDialog
          open={showRecoveryImportDialog}
          onOpenChange={setShowRecoveryImportDialog}
          progressPanel={recoveryProgress}
          onImportZip={importZip}
        />
        {(() => {
          const pendingBackup = pendingRecoveryRestore;
          const current = pendingBackup && backups.find(item => sameBackup(pendingBackup, item));
          const unavailable = backupListError || !current || !isRestorableBackup(current, verificationStatusMap[current.path]);
          const snapshotName = pendingRecoveryRestoreId
            ? formatSnapshotDisplayName(pendingRecoveryRestoreId, importedBackupNames[pendingRecoveryRestoreId])
            : '-';
          const snapshotTime = pendingBackup
            ? recoverySnapshotAriaLabels.get(pendingBackup.path) ?? formatTimestamp(pendingBackup.created_at)
            : '-';
          const listSep = i18n?.language?.startsWith('zh') ? '、' : ', ';
          const coveredDbsText =
            pendingBackup && pendingBackup.databases.length > 0
              ? pendingBackup.databases
                  .map((dbId) => getDatabaseDisplayName(dbId, t))
                  .join(listSep)
              : t('data:governance.legacy_unknown');
          return (
            <DsAlertDialog
              open={Boolean(pendingBackup)}
              disabled={backupLoading || isBackupRunning || isAutoVerifying || unavailable || !canConfirmRestoreWithGuard(restoreSyncGuard, recoveryPendingOverwriteAck)}
              onOpenChange={(open) => {
                if (open) return;
                if (checkingRestore) pendingPreflight.current?.abort();
                setPendingRecoveryRestore(null);
              }}
              title={t('data:governance.confirm_restore_title')}
              description={t('data:governance.restore_warning')}
              confirmText={t('data:governance.restore')}
              cancelText={t('common:actions.cancel')}
              confirmVariant="warning"
              onConfirm={() => {
                const targetId = pendingRecoveryRestoreId;
                if (targetId && !unavailable && canConfirmRestoreWithGuard(restoreSyncGuard, recoveryPendingOverwriteAck)) {
                  void restoreBackup(targetId, { allowPendingOverwrite: recoveryPendingOverwriteAck });
                }
              }}
            >
              <div
                data-testid="recovery-restore-confirm-details"
                className="space-y-1.5 text-xs text-muted-foreground"
              >
                <p className="font-medium text-foreground">
                  {t('data:governance.restore_dialog_snapshot_info', {
                    name: snapshotName,
                    time: snapshotTime,
                  })}
                </p>
                <p>
                  {t('data:governance.restore_dialog_covered_dbs', {
                    databases: coveredDbsText,
                  })}
                </p>
                {unavailable && <p role="alert" className="text-destructive">{t('data:backup_import.error_get_backup_info')}</p>}
                {checkingRestore && <p role="status">{t('data:governance.backup_stage_prepare')}</p>}
                <RestoreSyncGuardNotice
                  guard={restoreSyncGuard}
                  pendingAckChecked={recoveryPendingOverwriteAck}
                  onPendingAckChange={setRecoveryPendingOverwriteAck}
                  onRecheck={() => void recheckRestoreSyncGuard()}
                />
                <p data-testid="restore-unconfirmed-and-managed-notice" className="text-warning font-medium">
                  {t('data:governance.restore_dialog_unconfirmed_edits_and_managed_notice')}
                </p>
                <p>{t('data:governance.restore_plugin_scope')} {t('data:governance.restore_plugin_guidance')}</p>
                <p>{t('data:governance.restore_dialog_safety_backup_notice')}</p>
                <p>{t('data:governance.restore_dialog_reload_notice')}</p>
                <p className="text-warning font-medium">
                  {t('data:governance.restore_save_work_warning')}
                </p>
              </div>
            </DsAlertDialog>
          );
        })()}
      </TabsContent>

      <TabsContent value="archive">
        <ChatSessionArchiveTab />
      </TabsContent>

      <TabsContent value="backup">
        <BackupTab
          backups={backups}
          loading={backupLoading || isAutoVerifying}
          listError={listError}
          onCreateLocalBackup={createLocalBackup}
          onAutomaticSnapshot={loadBackups}
          onBackupAndExportZip={backupAndExportZip}
          onDeleteBackup={deleteBackup}
          onVerifyBackup={verifyBackup}
          verificationStatusMap={verificationStatusMap}
          snapshotDisplayNames={importedBackupNames}
          managedSyncPendingNotice={managedSyncPendingNotice}
          restoreSyncGuard={restoreSyncGuard}
          onRecheckRestoreSyncGuard={() => void recheckRestoreSyncGuard()}
          onOpenRestoreDialog={(backupId, triggerEl) => {
            cancelManagedReview();
            backupListRestoreOpenerRef.current = backupId
              ? {
                  backupId,
                  element: triggerEl ?? (
                    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
                      ? document.activeElement
                      : null
                  ),
                }
              : null;
            void recheckRestoreSyncGuard();
          }}
          restoreBlockedNotice={restoreBlockedNotice}
          restoreBlockedNoticeSeq={restoreBlockedSeq}
          onDismissRestoreBlockedNotice={() => setRestoreBlockedNotice(null)}
          onRestoreBackup={restoreBackup}
          onExportZip={exportZip}
          onImportZip={importZip}
          backupProgress={backupProgress}
          isBackupRunning={isBackupRunning}
          onCancelBackup={cancelBackup}
          onCancelRestorePreflight={() => pendingPreflight.current?.abort()}
          cancelState={cancelState}
          currentJobOperation={currentJobOperation}
          resumableJobs={resumableJobs}
          onResumeJob={resumeJob}
          showRestartDialog={false}
          onRestartNow={() => undefined}
          showRestorePromptDialog={false}
          onRestoreNow={() => undefined}
          onRestoreLater={() => undefined}
          verifyResult={verifyResult}
          showVerifyDialog={showVerifyDialog}
          onCloseVerifyDialog={() => {
            setShowVerifyDialog(false);
            setVerifyResult(null);
          }}
        />
      </TabsContent>

      <TabsContent value="sync" forceMount tabIndex={-1} className="min-w-0">
        {verificationIssue && (
          <div
            role="alert"
            data-testid="sync-verification-warning"
            className="mb-3 flex min-w-0 flex-wrap items-center gap-2 rounded-xl bg-warning/10 p-3 text-sm text-foreground"
          >
            <Warning size={16} className="shrink-0 text-warning" aria-hidden="true" />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {t(verificationIssue === 'quarantine' ? 'data:governance.quarantine_read_error' : 'data:governance.presync_partial')}
            </span>
            <DsButton variant="outline" size="sm" disabled={syncLoading || globalSyncing} onClick={retryVerification}>
              {t(verificationIssue === 'quarantine' ? 'data:governance.quarantine_reload' : 'common:actions.refresh')}
            </DsButton>
          </div>
        )}
        {syncTabVisited ? (
          <SyncTab
            syncStatus={syncStatus}
            conflicts={conflicts}
            loading={syncLoading}
            statusLoading={syncStatusLoading}
            onRefresh={refreshSyncTab}
            onDetectConflicts={detectConflicts}
            unresolvedConflictCount={unresolvedConflictCount}
            hideConflictBanner
            externalConflictFocusSignal={externalConflictJumpSignal}
            cloudSyncConfigured={cloudSyncConfigured}
            cloudSyncSummary={cloudSyncSummary}
            syncRunning={isSyncRunning || globalSyncing}
            syncProgress={otherDestination ? null : syncProgress}
            syncCancelRequested={syncCancelRequested}
            onCancelSync={canCancelSync ? handleCancelSync : undefined}
            syncStrategy={syncStrategy}
            onSyncStrategyChange={setSyncStrategy}
            showCloudSettingsEditor={showCloudSettingsEditor}
            onToggleCloudSettingsEditor={toggleCloudStorageSettingsEditor}
            onSetCloudSettingsEditorOpen={setShowCloudSettingsEditor}
            onCloudConfigChanged={handleCloudConfigChanged}
            onRunSync={runCloudSync}
            onRetrySync={failedRequest?.target && !otherDestination &&
              failedRequest.direction !== 'initialize_empty' && failedRequest.direction !== 'upload_missing'
              ? () => runCloudSync(failedRequest.direction, syncStrategy, failedRequest.target) : undefined}
            onViewAuditLog={() => setActiveTab('audit')}
          />
        ) : null}
      </TabsContent>

      <TabsContent value="audit">
        <AuditTab
          logs={auditLogs}
          loading={auditLoading}
          loadError={auditLoadError}
          onRefresh={reloadAuditLogs}
          onFilterChange={loadAuditLogs}
          total={auditTotal}
          onLoadMore={loadMoreAuditLogs}
          hasMore={auditLogs.length < auditTotal}
        />
      </TabsContent>

      <TabsContent value="cache">
        <div className="space-y-8">
          <MediaCacheSection />
          {!isNativeMobile && <LanceOptimizationPanel />}
        </div>
      </TabsContent>

      {debugTabEnabled && (
        <TabsContent value="debug">
          <DebugTab />
        </TabsContent>
      )}

      {/* 提升至 Tabs 顶层：即使恢复/导入任务完成时用户已切换至其他页签，强制重启与恢复提示弹窗仍正常呈现 */}
      <DsAlertDialog
        open={restorePrompt !== null}
        onOpenChange={(open) => {
          if (open) return;
          if (checkingRestore) pendingPreflight.current?.abort();
          setRestorePrompt(null);
        }}
        title={t('data:governance.import_complete_title')}
        description={t('data:governance.import_complete_desc')}
        confirmText={t('data:governance.restore_now')}
        cancelText={t('data:governance.restore_later')}
        confirmVariant="warning"
        disabled={backupLoading || isBackupRunning || isAutoVerifying || !importReady || !canConfirmRestoreWithGuard(restoreSyncGuard, importPendingOverwriteAck)}
        onConfirm={() => {
          if (!importReady || !restorePrompt || !canConfirmRestoreWithGuard(restoreSyncGuard, importPendingOverwriteAck)) return;
          void restoreBackup(restorePrompt.id, { allowPendingOverwrite: importPendingOverwriteAck });
        }}
      >
        <div className="space-y-2 text-sm text-foreground">
          {checkingRestore && <p role="status">{t('data:governance.backup_stage_prepare')}</p>}
          {backupLoading && !checkingRestore ? <p role="status">{t('data:loading_backups')}</p>
            : !importReady || !importedSnapshot ? (
              <>
                {importedSnapshot && (
                  <p className="font-medium">{t('data:governance.restore_dialog_snapshot_info', {
                    name: formatSnapshotDisplayName(importedSnapshot.path, importedBackupNames[importedSnapshot.path]),
                    time: recoverySnapshotAriaLabels.get(importedSnapshot.path) ?? formatTimestamp(importedSnapshot.created_at),
                  })}</p>
                )}
                <p role="alert">{t(importedSnapshot && !isRestorableBackup(importedSnapshot)
                  ? 'data:governance.recovery_partial_archive_notice'
                  : 'data:backup_import.error_get_backup_info')}</p>
              </>
            ) : (
              <>
                <p className="font-medium">{t('data:governance.restore_dialog_snapshot_info', {
                  name: formatSnapshotDisplayName(importedSnapshot.path, importedBackupNames[importedSnapshot.path]),
                  time: recoverySnapshotAriaLabels.get(importedSnapshot.path),
                })}</p>
                <p>{t('data:governance.restore_dialog_covered_dbs', {
                  databases: importedSnapshot.databases.map(db => getDatabaseDisplayName(db, t))
                    .join(i18n?.language?.startsWith('zh') ? '、' : ', ') || t('data:governance.legacy_unknown'),
                })}</p>
                <RestoreSyncGuardNotice
                  guard={restoreSyncGuard}
                  pendingAckChecked={importPendingOverwriteAck}
                  onPendingAckChange={setImportPendingOverwriteAck}
                  onRecheck={() => void recheckRestoreSyncGuard()}
                />
                <p data-testid="restore-unconfirmed-and-managed-notice" className="text-warning font-medium">
                  {t('data:governance.restore_dialog_unconfirmed_edits_and_managed_notice')}
                </p>
                <p>{t('data:governance.restore_plugin_scope')} {t('data:governance.restore_plugin_guidance')}</p>
                <p>{t('data:governance.restore_dialog_safety_backup_notice')}</p>
                <p>{t('data:governance.restore_dialog_reload_notice')}</p>
              </>
            )}
          {restorePrompt?.legacyPartialEncryption && (
            <p className="font-medium">{t('data:governance.legacy_zip_partial_encryption')}</p>
          )}
          <p className="font-medium">{t('data:governance.restore_save_work_warning')}</p>
        </div>
      </DsAlertDialog>
      <DsAlertDialog
        open={Boolean(pendingManagedReview)}
        onExitComplete={restoreManagedReviewFocus}
        onOpenChange={(open) => {
          if (!open) cancelManagedReview({ restoreFocus: true });
        }}
        onCancel={() => cancelManagedReview({ restoreFocus: true })}
        title={<span ref={managedReviewTitleRef}>{t('data:governance.managed_restore_review_title')}</span>}
        description={t('data:governance.managed_restore_review_desc')}
        cancelText={t('data:governance.managed_restore_review_cancel')}
        confirmText={t('data:governance.managed_restore_review_confirm')}
        confirmVariant="danger"
        disabled={
          !pendingManagedReview
          || !managedReviewAckChecked
          || backupLoading
          || isBackupRunning
          || isAutoVerifying
          || !canConfirmRestoreWithGuard(restoreSyncGuard, pendingManagedReview.allowPendingOverwrite)
        }
        onConfirm={() => void confirmManagedRestoreReview()}
      >
        {pendingManagedReview && (
          <div data-testid="managed-restore-review-dialog-body" className="space-y-2 text-xs text-foreground">
            <p className="font-medium">
              {t('data:governance.restore_dialog_snapshot_info', {
                name: pendingManagedReview.snapshotName,
                time: pendingManagedReview.snapshotTime,
              })}
            </p>
            <p role="alert" data-testid="managed-restore-review-count-warning" className="font-medium text-destructive">
              {t('data:governance.managed_restore_review_replace_warning', {
                count: pendingManagedReview.managedRecordCount,
              })}
            </p>
            <p data-testid="managed-restore-review-safety-requirement">
              {t('data:governance.managed_restore_review_safety_requirement')}
            </p>
            {(restoreSyncGuard.kind === 'managed_pending'
              || restoreSyncGuard.kind === 'status_unknown'
              || restoreSyncGuard.kind === 'syncing') && (
              <RestoreSyncGuardNotice
                guard={restoreSyncGuard}
                pendingAckChecked={false}
                onPendingAckChange={() => undefined}
                onRecheck={() => void recheckRestoreSyncGuard()}
              />
            )}
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-foreground">
              <input
                type="checkbox"
                data-testid="managed-restore-review-ack"
                className="mt-0.5"
                disabled={
                  restoreSyncGuard.kind === 'managed_pending'
                  || restoreSyncGuard.kind === 'status_unknown'
                  || restoreSyncGuard.kind === 'syncing'
                }
                checked={managedReviewAckChecked}
                onChange={(e) => setManagedReviewAckChecked(e.target.checked)}
              />
              <span>
                {t('data:governance.managed_restore_review_ack_label', {
                  count: pendingManagedReview.managedRecordCount,
                })}
              </span>
            </label>
          </div>
        )}
      </DsAlertDialog>
      <DsDialog
        open={showRestartDialog}
        aria-label={t('data:governance.restore_complete_title')}
        onOpenChange={() => undefined}
        showClose={false}
        closeOnOverlay={false}
      >
        <DsDialogHeader>
          <DsDialogTitle>{t('data:governance.restore_complete_title')}</DsDialogTitle>
          <DsDialogDescription>{t('data:governance.restore_complete_desc')}</DsDialogDescription>
          {restoreRestartNotices.safetyState === 'incomplete' && (
            <div role="alert" className="space-y-1 text-sm font-medium text-warning">
              <p>
                {t('data:governance.pre_restore_incomplete')}
                {restoreRestartNotices.preRestoreSnapshotName ? ` (${restoreRestartNotices.preRestoreSnapshotName})` : ''}
              </p>
              <p className="font-normal text-foreground">
                {t('data:governance.restore_complete_safety_snapshot_incomplete_guidance')}
              </p>
            </div>
          )}
          {restoreRestartNotices.safetyState === 'ready' && (
            <p className="text-sm text-foreground">
              {t('data:governance.restore_complete_safety_snapshot_notice')}
              {restoreRestartNotices.preRestoreSnapshotName ? ` (${restoreRestartNotices.preRestoreSnapshotName})` : ''}
            </p>
          )}
          {restoreRestartNotices.safetyState === 'unconfirmed' && (
            <p role="alert" className="text-sm font-medium text-warning">
              {t('data:governance.restore_complete_safety_snapshot_unconfirmed')}
            </p>
          )}
          {restoreRestartNotices.cloudSetupRequired && (
            <p role="alert" className="text-sm font-medium text-warning">
              {t('data:governance.restore_complete_cloud_setup_required')}
            </p>
          )}
          {restoreRestartNotices.autoBackupPaused && (
            <p className="text-sm text-foreground">
              {t('data:governance.restore_complete_auto_backup_paused')}
            </p>
          )}
          <p className="text-sm font-medium text-warning">{t('data:governance.restore_save_work_warning')}</p>
        </DsDialogHeader>
        <DsDialogFooter>
          <DsButton
            variant="primary"
            size="sm"
            disabled={isRestarting}
            onClick={async () => {
              if (restartingRef.current) return;
              restartingRef.current = true;
              setIsRestarting(true);
              try {
                await TauriAPI.restartApp();
                clearPendingRestoreRestart();
                setShowRestartDialog(false);
                if (import.meta.env.DEV || isWebUiShell()) {
                  window.location.reload();
                }
              } catch (error: unknown) {
                console.error('重启应用失败:', error);
                showGlobalNotification('error', getErrorMessage(error));
              } finally {
                restartingRef.current = false;
                setIsRestarting(false);
              }
            }}
          >
            <ArrowCounterClockwise size={16} className="mr-2" />
            {t('data:governance.restart_now')}
          </DsButton>
        </DsDialogFooter>
      </DsDialog>
    </Tabs>
  );

  if (embedded) {
    return content;
  }

  return (
    <SettingSection
      title={t('data:governance.title')}
      description={t('data:governance.description')}
      hideHeader
    >
      {content}
    </SettingSection>
  );
};

export default DataGovernanceDashboard;

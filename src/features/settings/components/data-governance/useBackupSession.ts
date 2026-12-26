import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { DataGovernanceApi, type BackupJobEvent } from '@/api/dataGovernance';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useBackupJobListener } from '@/hooks/useBackupJobListener';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { getErrorMessage } from '@/utils/errorUtils';
import type { BackupJobOperation, BackupTabProps } from './BackupTab';
import {
  clearPendingRestoreRestart,
  extractRestoreRestartNotices,
  readPendingRestoreRestart,
  type RestoreRestartNotices,
  writePendingRestoreRestart,
} from './BackupImportDialog';

export const BACKUP_JOB_NOTIFICATION_KEY = 'data-governance:backup-job';

export interface BackupJobOutcome {
  success: boolean;
  cancelled?: boolean;
  error?: string;
  requiresRestart?: boolean;
}

interface Dispatch {
  operation: BackupJobOperation;
  maintenance: string;
  started: string;
  request: () => Promise<{ job_id: string }>;
  onRejected: (error: unknown) => string;
  waitForCompletion?: boolean;
  sourceName?: string;
}

interface Session {
  generation: number;
  jobId?: string;
  sourceName?: string;
  resolve?: (outcome: BackupJobOutcome) => void;
  cancelling?: boolean;
}

interface Handlers {
  logError: (message: string, error: unknown) => void;
  onResumableJobs: () => void;
  onStart: (op: BackupJobOperation, progress?: BackupJobEvent) => void;
  onIdle: () => void;
  onProgress: (event: BackupJobEvent) => void;
  onComplete: (event: BackupJobEvent, submitted: boolean, sourceName?: string) => BackupJobOutcome;
  onError: (event: BackupJobEvent) => BackupJobOutcome;
  onCancelled: (event?: BackupJobEvent) => BackupJobOutcome;
  onRestart: (notices: RestoreRestartNotices) => void;
}

const getStatus = useSystemStatusStore.getState;
const cancelled: BackupJobOutcome = { success: false, cancelled: true };

function sameGeneration(session: Session) {
  return session.generation === getStatus().maintenanceGeneration;
}

// A rejected dispatch may outlive its dashboard. Release an idle barrier only
// for the generation that submitted the command, even across the status read.
async function reconcile(
  session: Session,
  t: (key: string) => string,
  logError: Handlers['logError'],
) {
  if (!sameGeneration(session) || getStatus().maintenanceRequiresRestart) return;
  let maintenance: Awaited<ReturnType<typeof DataGovernanceApi.getMaintenanceStatus>> | undefined;
  try {
    maintenance = await DataGovernanceApi.getMaintenanceStatus();
  } catch (error) {
    logError('查询维护屏障聚合状态失败:', error);
  }
  if (!sameGeneration(session)) return;
  if (!maintenance?.is_in_maintenance_mode) {
    getStatus().exitMaintenanceMode();
    return;
  }
  const kind = maintenance.current_operation?.kind;
  if (!kind || kind === 'restore' || maintenance.component_issues?.length) {
    getStatus().requireMaintenanceRestart(t('common:maintenance.recovery_required'));
  } else {
    getStatus().enterMaintenanceMode(t('data:governance.maintenance_backup'));
  }
}

export function useBackupSession(handlers: Handlers) {
  const { t } = useTranslation(['data', 'common']);
  const active = useRef<Session | null>(null);
  const [cancelState, setCancelState] = useState<BackupTabProps['cancelState']>(null);

  const isCurrent = useCallback((job: Session) => active.current === job && sameGeneration(job), []);

  const finish = (event: BackupJobEvent, receive: Handlers['onComplete']) => {
    const job = active.current;
    active.current = null;
    setCancelState(null);
    const result = job && !sameGeneration(job)
      ? cancelled : receive(event, Boolean(job?.resolve), job?.sourceName);
    handlers.onIdle();
    job?.resolve?.(result);
    if (job && !result.requiresRestart) void reconcile(job, t, handlers.logError);
  };
  const { startListening, stopListening } = useBackupJobListener({
    onProgress: event => {
      if (active.current && sameGeneration(active.current)) handlers.onProgress(event);
    },
    onComplete: event => finish(event, handlers.onComplete),
    onError: event => finish(event, handlers.onError),
    onCancelled: event => finish(event, handlers.onCancelled),
  });

  // Reconnect once per mount, using the latest callbacks if the view rerenders
  // while the host is returning its list and maintenance snapshot.
  const view = useRef({ handlers, startListening, stopListening, t });
  view.current = { handlers, startListening, stopListening, t };

  const begin = useCallback((op: BackupJobOperation, reason: string, progress?: BackupJobEvent) => {
    getStatus().enterMaintenanceMode(reason);
    const job: Session = { generation: getStatus().maintenanceGeneration, jobId: progress?.job_id };
    active.current = job;
    setCancelState(null);
    view.current.handlers.onStart(op, progress);
    return job;
  }, []);

  const startJob = useCallback(async (command: Dispatch): Promise<BackupJobOutcome> => {
    if (active.current) return cancelled;
    const job = begin(command.operation, command.maintenance);
    const detach = () => {
      if (active.current !== job) return;
      active.current = null;
      view.current.handlers.onIdle();
    };
    try {
      const { job_id } = await command.request();
      if (!isCurrent(job)) {
        detach();
        return cancelled;
      }
      job.jobId = job_id;
      job.sourceName = command.sourceName;
      showGlobalNotification('info', command.started, undefined, { replaceKey: BACKUP_JOB_NOTIFICATION_KEY });
      // A terminal snapshot can arrive synchronously when listening starts.
      const outcome = command.waitForCompletion
        ? new Promise<BackupJobOutcome>(resolve => { job.resolve = resolve; })
        : { success: true };
      await view.current.startListening(job_id);
      return outcome;
    } catch (error) {
      const current = isCurrent(job);
      detach();
      void reconcile(job, view.current.t, view.current.handlers.logError);
      if (!current) return cancelled;
      return { success: false, error: command.onRejected(error) };
    }
  }, [begin, isCurrent]);

  const cancelBackup = useCallback(async () => {
    const job = active.current;
    if (!job?.jobId || job.cancelling || !isCurrent(job)) return;
    job.cancelling = true;
    setCancelState('requesting');
    const options = { replaceKey: BACKUP_JOB_NOTIFICATION_KEY };
    try {
      const accepted = await DataGovernanceApi.cancelBackup(job.jobId);
      if (!isCurrent(job)) return;
      job.cancelling = accepted;
      setCancelState(accepted ? 'requested' : 'failed');
      showGlobalNotification(accepted ? 'info' : 'warning', t(accepted
        ? 'data:governance.backup_cancel_requested' : 'data:governance.backup_cancel_failed'), undefined, options);
    } catch (error) {
      if (!isCurrent(job)) return;
      job.cancelling = false;
      setCancelState('failed');
      showGlobalNotification('error', getErrorMessage(error), undefined, options);
    }
  }, [isCurrent, t]);

  useEffect(() => {
    let mounted = true;
    let unsubscribe: (() => void) | undefined;
    const subscribe = async () => {
      try {
        const off = await listen<unknown[]>('backup-jobs-resumable', ({ payload }) => {
          if (!mounted) return;
          // Only the fresh list knows whether an archive requires a password.
          view.current.handlers.onResumableJobs();
          if (Array.isArray(payload) && payload.length) {
            showGlobalNotification('info', view.current.t('data:governance.resumable_jobs_found', { count: payload.length }));
          }
        });
        if (mounted) unsubscribe = off;
        else off?.();
      } catch {
        // The web shell can load the list without the optional desktop event.
      }
    };
    void subscribe();

    const generation = getStatus().maintenanceGeneration;
    const current = () => mounted && !active.current && generation === getStatus().maintenanceGeneration;
    const reconnect = async () => {
      const allJobs = await DataGovernanceApi.listBackupJobs();
      if (!current()) return;
      const maintenance = await DataGovernanceApi.getMaintenanceStatus();
      if (!current()) return;
      const { t, handlers, startListening } = view.current;
      const operation = maintenance?.current_operation;
      // Both imports and restores have kind "import". Prefer the exact host id.
      const jobs = allJobs.filter(j => j.status === 'running' || j.status === 'queued');
      const running = jobs.find(j => j.job_id === operation?.operation_id)
        ?? jobs.find(j => j.status === 'running') ?? jobs[0];
      if (running) {
        const kind = operation?.operation_id === running.job_id ? operation.kind : null;
        const op = kind === 'restore' || kind === 'zip_import' || kind === 'zip_export'
          ? kind : running.kind === 'import' ? 'zip_import' : 'backup';
        begin(op, t(op === 'restore' ? 'data:governance.maintenance_restore' : 'data:governance.maintenance_backup'), {
          ...running, processed_items: 0, total_items: 0, cancellable: running.cancellable ?? false,
        });
        await startListening(running.job_id);
        return;
      }
      if (!maintenance?.is_in_maintenance_mode) {
        if (!getStatus().maintenanceRequiresRestart) clearPendingRestoreRestart();
        if (!useGlobalSyncStore.getState().isSyncing) getStatus().exitMaintenanceMode();
        return;
      }
      const restore = operation?.kind === 'restore' || (!operation && maintenance.blocked_components?.length);
      if (!restore && !maintenance.component_issues?.length) return;
      getStatus().requireMaintenanceRestart(t('common:maintenance.recovery_required'));
      const completed = [...allJobs].reverse().find(j =>
        j.status === 'completed' && j.result?.success === true && j.result.requires_restart === true);
      if (completed) {
        const notices = extractRestoreRestartNotices(completed.result?.stats);
        writePendingRestoreRestart(notices);
        handlers.onRestart(notices);
      } else if (restore) {
        const cached = readPendingRestoreRestart();
        if (cached) handlers.onRestart(cached);
      }
    };
    void reconnect().catch(error => {
      if (!current()) return;
      view.current.handlers.logError('检查运行中的备份任务失败:', error);
      showGlobalNotification('warning', view.current.t('data:governance.reconnect_running_job_failed'));
    });
    return () => {
      mounted = false;
      unsubscribe?.();
      view.current.stopListening();
      active.current?.resolve?.(cancelled);
      active.current = null;
    };
  }, [begin]);

  return { startJob, cancelBackup, cancelState };
}

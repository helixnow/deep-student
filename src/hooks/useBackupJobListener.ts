import { useRef, useEffect, useCallback, useState } from 'react';
import {
  DataGovernanceApi,
  type BackupJobEvent,
  type BackupJobSummary,
  isBackupJobTerminal,
} from '../api/dataGovernance';
import { registerEventEntries } from './useEventRegistry';

interface UseBackupJobListenerOptions {
  onProgress?: (event: BackupJobEvent) => void;
  onComplete?: (event: BackupJobEvent) => void;
  onError?: (event: BackupJobEvent) => void;
  onCancelled?: (event: BackupJobEvent) => void;
}

interface UseBackupJobListenerReturn {
  startListening: (jobId: string) => Promise<void>;
  stopListening: () => void;
  isListening: boolean;
}

export function useBackupJobListener(
  options: UseBackupJobListenerOptions
): UseBackupJobListenerReturn {
  const unlistenRef = useRef<(() => void) | null>(null);
  const [isListening, setIsListening] = useState(false);
  const mountedRef = useRef(true);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (unlistenRef.current) {
        unlistenRef.current();
        unlistenRef.current = null;
      }
    };
  }, []);

  const stopListening = useCallback(() => {
    if (unlistenRef.current) {
      unlistenRef.current();
      unlistenRef.current = null;
    }
    setIsListening(false);
  }, []);

  const startListening = useCallback(
    async (jobId: string) => {
      stopListening();

      if (!mountedRef.current) return;

      setIsListening(true);

      let unsubscribe: (() => void) | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let revision = 0;
      let lastProgress: BackupJobEvent | undefined;
      const cleanup = () => {
        clearTimeout(idleTimer);
        removeReconnect();
        unsubscribe?.();
      };
      // A previous job's asynchronous registration or query can finish after
      // the next one started. Its late reply must not close the new listener.
      const active = () => mountedRef.current && unlistenRef.current === cleanup;
      // An accepted job keeps running even if the event stream fails. Query
      // only after a quiet period so normal progress needs no extra traffic.
      const checkWhenIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { void refresh(true); }, 5000);
      };
      const handleEvent = (event: BackupJobEvent) => {
        if (!active() || event.job_id !== jobId) return;
        revision++;
        lastProgress = event;
        if (!isBackupJobTerminal(event.status)) checkWhenIdle();

        optionsRef.current.onProgress?.(event);

        if (isBackupJobTerminal(event.status)) {
          stopListening();
          if (event.status === 'completed') {
            // Transport completion is not business success.  A job may reach the
            // completed state with result.success=false after a fail-close
            // validation error, and callers must never present that as success.
            if (event.result?.success === true) {
              optionsRef.current.onComplete?.(event);
            } else {
              optionsRef.current.onError?.({
                ...event,
                result: {
                  success: false,
                  requires_restart: false,
                  ...event.result,
                  error:
                    event.result?.error ||
                    event.result?.message ||
                    event.message ||
                    'Backup job completed without a successful result',
                },
              });
            }
          } else if (event.status === 'failed') {
            optionsRef.current.onError?.(event);
          } else if (event.status === 'cancelled') {
            optionsRef.current.onCancelled?.(event);
          }
        }
      };

      const refresh = async (followUp: boolean) => {
        if (!active()) return;
        clearTimeout(idleTimer);
        const request = ++revision;
        let job: BackupJobSummary | null;
        try {
          job = await DataGovernanceApi.getBackupJob(jobId);
        } catch {
          if (active() && request === revision) checkWhenIdle();
          return;
        }
        // A late snapshot must not re-enable cancellation after a newer event.
        if (!active() || request !== revision) return;
        if (job && (followUp || !unsubscribe || isBackupJobTerminal(job.status) || job.cancellable === true)) {
          // Desktop summaries omit counters and sometimes cancellability.
          // Do not discard richer live data for an unchanged phase.
          const previous = lastProgress?.status === job.status && lastProgress.phase === job.phase
            ? lastProgress : undefined;
          const cancellable = job.cancellable ?? previous?.cancellable ?? false;
          if (previous && previous.progress === job.progress && previous.cancellable === cancellable
            && previous.message === job.message) {
            checkWhenIdle();
            return;
          }
          handleEvent({ ...job, processed_items: 0, total_items: 0, cancellable });
        } else if (!job && followUp) {
          // An in-memory job may be gone after the same Host restarted.
          handleEvent({
            job_id: jobId, kind: 'export', status: 'failed', phase: 'failed',
            progress: 0, processed_items: 0, total_items: 0, cancellable: false,
            created_at: '', message: 'E_BACKUP_JOB_UNAVAILABLE',
          });
        } else {
          checkWhenIdle();
        }
      };
      const onReconnect = () => { void refresh(true); };
      unlistenRef.current = cleanup;
      const removeReconnect = registerEventEntries([
        { target: 'window', type: 'ds-webui-reconnected', listener: onReconnect },
      ]);
      try {
        unsubscribe = await DataGovernanceApi.listenBackupProgress(jobId, handleEvent);
      } catch {
        // Status polling below still owns the job until a terminal result.
      }
      if (!active()) {
        unsubscribe?.();
        return;
      }
      // A fast job can finish before the Host has acknowledged the listener.
      await refresh(false);
    },
    [stopListening]
  );

  return {
    startListening,
    stopListening,
    isListening,
  };
}

export default useBackupJobListener;

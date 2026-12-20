import { useRef, useEffect, useCallback, useState } from 'react';
import {
  DataGovernanceApi,
  type BackupJobEvent,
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
      const cleanup = () => {
        removeReconnect();
        unsubscribe?.();
      };
      // A previous job's asynchronous registration or query can finish after
      // the next one started. Its late reply must not close the new listener.
      const active = () => mountedRef.current && unlistenRef.current === cleanup;
      const handleEvent = (event: BackupJobEvent) => {
        if (!active() || event.job_id !== jobId) return;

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

      const refresh = async (reconnected: boolean) => {
        try {
          const job = await DataGovernanceApi.getBackupJob(jobId);
          if (!active()) return;
          if (job) {
            if (reconnected || isBackupJobTerminal(job.status) || job.cancellable === true) {
              handleEvent({ ...job, processed_items: 0, total_items: 0, cancellable: job.cancellable ?? false });
            }
          } else if (reconnected) {
            // An in-memory job may be gone after the same Host restarted.
            handleEvent({
              job_id: jobId, kind: 'export', status: 'failed', phase: 'failed',
              progress: 0, processed_items: 0, total_items: 0, cancellable: false,
              created_at: '', message: 'E_BACKUP_JOB_UNAVAILABLE',
            });
          }
        } catch {
          // Keep listening if the connection fails again during the query.
        }
      };
      const onReconnect = () => { void refresh(true); };
      unlistenRef.current = cleanup;
      const removeReconnect = registerEventEntries([
        { target: 'window', type: 'ds-webui-reconnected', listener: onReconnect },
      ]);
      try {
        unsubscribe = await DataGovernanceApi.listenBackupProgress(jobId, handleEvent);
      } catch (error) {
        if (!active()) return;
        stopListening();
        throw error;
      }
      if (!active()) {
        unsubscribe();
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

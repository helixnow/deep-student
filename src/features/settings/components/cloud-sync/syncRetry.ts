import { useCallback, useEffect, useRef } from 'react';
import {
  beginSyncPreflight,
  submitWithSyncStrategy,
  waitForSyncProgressRegistration,
  useGlobalSyncStore,
} from '@/stores/syncStatusStore';
import type { MergeStrategy, SyncExecutionResponse, SyncProgress, SyncProgressDirection } from '@/types/dataGovernance';
import {
  loadStoredCloudStorageConfigSafe,
  matchesCloudDestination,
  resolveCloudStorageConfig,
  type CloudStorageConfig,
  toSafeCloudStorageConfig,
  type SafeCloudStorageConfig,
} from '@/utils/cloudStorageApi';

export function readSyncDestination(): SafeCloudStorageConfig | undefined {
  try {
    const cached = loadStoredCloudStorageConfigSafe();
    return cached ? toSafeCloudStorageConfig(cached) : undefined;
  } catch {
    // The host may still resolve a configuration when browser storage is unavailable.
    return undefined;
  }
}

// Each view can abandon only its own read-only work. Host transfers remain
// visible and cancellable from the global progress UI across navigation.
export function useManualSyncPreflight(source: string) {
  const active = useRef<ReturnType<typeof beginSyncPreflight>>(null);
  useEffect(() => () => active.current?.cancelIfPending(), []);
  return useCallback(() => {
    const pending = beginSyncPreflight(source);
    if (pending) active.current = pending;
    return pending;
  }, [source]);
}

// Include the listener timeout in the guarded preflight. A cancelled
// or stale read must not republish its target into another window's cache.
export function confirmManualSync(
  config: CloudStorageConfig,
  changedMessage: string,
  stillCurrent: () => boolean,
  preflight: NonNullable<ReturnType<typeof beginSyncPreflight>>,
  onTargetChanged?: (next: SafeCloudStorageConfig | null) => void,
) {
  return async (command: (strategy: MergeStrategy) => Promise<SyncExecutionResponse>) => {
    const { signal, wait } = preflight;
    signal.throwIfAborted();
    await wait(waitForSyncProgressRegistration());
    const target = toSafeCloudStorageConfig(config);
    const strategy = await wait(useGlobalSyncStore.getState().hydrateSyncStrategy(true));
    const changed = new Error(changedMessage);
    const current = await wait(resolveCloudStorageConfig(null));
    signal.throwIfAborted();
    if (!stillCurrent()) throw changed;
    if (!matchesCloudDestination(current, target)) {
      onTargetChanged?.(current && toSafeCloudStorageConfig(current));
      throw changed;
    }
    return submitWithSyncStrategy(preflight, strategy, target, stillCurrent, changed, command, onTargetChanged);
  };
}

interface SyncRequest {
  direction: SyncProgressDirection;
  target?: SafeCloudStorageConfig;
}

// The progress object survives closing settings, but the dashboard's last
// request does not. Keep only public destination fields for this exact error.
const failedRequests = new WeakMap<SyncProgress, SyncRequest>();

export async function runWithSyncRequest(
  request: SyncRequest,
  run: () => void | boolean | Promise<void | boolean>,
): Promise<void | boolean> {
  const result = await run();
  if (result === false) {
    const { progress, isSyncing } = useGlobalSyncStore.getState();
    if (!isSyncing && progress?.phase === 'failed') failedRequests.set(progress, request);
  }
  return result;
}

export function getFailedSyncRequest(progress: (SyncProgress & { dashboardRequest?: SyncRequest }) | null) {
  // The dashboard may have resolved a previously uncached target after the
  // button was clicked. Never replace that binding with the empty click cache.
  return progress?.dashboardRequest ?? (progress ? failedRequests.get(progress) : undefined);
}

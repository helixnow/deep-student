import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import type { SyncProgress, SyncProgressDirection } from '@/types/dataGovernance';
import {
  loadStoredCloudStorageConfigSafe,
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

export function getFailedSyncRequest(progress: SyncProgress | null) {
  return progress ? failedRequests.get(progress) : undefined;
}

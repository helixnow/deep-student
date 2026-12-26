import { useSyncExternalStore } from 'react';
import { APP_EVENTS, dispatchAppEvent, dispatchTypedEvent } from '@/events';
import { DATA_GOVERNANCE_EVENTS } from '@/events/dataGovernance';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';

const subscribe = (listener: () => void): (() => void) =>
  typeof useGlobalSyncStore?.subscribe === 'function'
    ? useGlobalSyncStore.subscribe(listener)
    : () => {};

const readCount = (): number =>
  typeof useGlobalSyncStore?.getState === 'function'
    ? (useGlobalSyncStore.getState().unresolvedConflictCount ?? 0)
    : 0;

export function useSyncConflictCount(): number {
  return useSyncExternalStore(subscribe, readCount, () => 0);
}

/** Keep the route available while the shell opens Settings, then focus the conflict panel. */
export function openSyncConflicts(launchSettings?: () => void): void {
  const route = { tab: 'data-governance', dataGovernanceTab: 'sync' } as const;
  setPendingSettingsRoute(route);
  useSettingsShellStore.getState().applySettingsRoute(route);
  useGlobalSyncStore?.getState?.()?.requestJumpToConflicts?.();
  dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
  dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, route);
  launchSettings?.();
  dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.JUMP_TO_CONFLICTS);
}

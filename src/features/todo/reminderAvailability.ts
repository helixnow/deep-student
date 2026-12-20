import { useSyncExternalStore } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { isAndroidMobileShell } from '@/utils/platform';
import {
  getSystemNotificationPermissionState,
  getSystemNotificationPolicy,
} from '@/utils/systemNotification';

// One native permission read for the visible list, regardless of task count.
type Block = 'policy' | 'permission' | null;
let block: Block = null;
let pending: Promise<void> | undefined;
const listeners = new Set<() => void>();
let unregister: (() => void) | undefined;

export function refreshReminderAvailability(): Promise<void> {
  if (pending) return pending;
  pending = (async () => {
    const next = getSystemNotificationPolicy() === 'never' ? 'policy'
      : isAndroidMobileShell() && await getSystemNotificationPermissionState() !== 'granted'
        ? 'permission' : null;
    if (next === block) return;
    block = next;
    listeners.forEach(listener => listener());
  })().finally(() => { pending = undefined; });
  return pending;
}

function onVisible() {
  if (document.visibilityState === 'visible') void refreshReminderAvailability();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    unregister = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: onVisible },
      { target: 'window', type: 'focus', listener: onVisible },
      { target: 'window', type: 'notification-policy-change', listener: onVisible },
    ]);
    onVisible();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      unregister?.();
      unregister = undefined;
    }
  };
}

const snapshot = () => block;
export function useReminderBlock() {
  return useSyncExternalStore(subscribe, snapshot, () => null);
}

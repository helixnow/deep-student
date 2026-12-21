import { registerEventEntries } from '@/hooks/useEventRegistry';

/** A local editor preference. It never changes how existing Markdown is parsed. */
export type EditingProfile = 'markdown' | 'notion';

const key = 'deepstudent.notes.editing-profile.v1';
const listeners = new Set<() => void>();
let removeStorageListener: (() => void) | undefined;
let current: EditingProfile | undefined;

function read(): EditingProfile {
  try {
    return window.localStorage.getItem(key) === 'notion' ? 'notion' : 'markdown';
  } catch {
    return 'markdown';
  }
}

export function getEditingProfile(): EditingProfile {
  if (typeof window === 'undefined') return 'markdown';
  return current ??= read();
}
export const isNotionEditing = () => getEditingProfile() === 'notion';

function publish(next: EditingProfile) {
  if (current === next) return;
  current = next;
  listeners.forEach((listener) => listener());
}

export function setEditingProfile(next: EditingProfile) {
  try {
    window.localStorage.setItem(key, next);
  } catch {
    // Private webviews can deny storage. Keep this window usable.
  }
  publish(next);
}

function onStorage(event: StorageEvent) {
  if (event.key === key || event.key === null) publish(read());
}

export function subscribeEditingProfile(listener: () => void) {
  if (!listeners.size) {
    removeStorageListener = registerEventEntries([{
      target: 'window', type: 'storage', listener: onStorage as EventListener,
    }]);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      removeStorageListener?.();
      removeStorageListener = undefined;
    }
  };
}

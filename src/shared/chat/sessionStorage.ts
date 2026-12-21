import { clearComposerDraft, composerDraftStorageKey, queueDraftStorageKey } from './composerDraftStorage';

/**
 * Last active chat session persistence key.
 * Shared with desktop ModernSidebar initial highlight (`chat-v2-last-session-id`).
 */
export const LAST_ACTIVE_SESSION_KEY = 'chat-v2-last-session-id';

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readLastActiveSessionId(
  storageKey: string = LAST_ACTIVE_SESSION_KEY,
): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    const trimmed = raw?.trim() ?? '';
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function clearLastActiveSessionId(
  storageKey: string = LAST_ACTIVE_SESSION_KEY,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(storageKey);
  } catch {
    // ignore storage errors
  }
}

export function clearLastActiveSessionIdIfMatches(
  sessionId: string | null | undefined,
  storageKey: string = LAST_ACTIVE_SESSION_KEY,
): void {
  if (!sessionId) return;
  const current = readLastActiveSessionId(storageKey);
  if (current === sessionId) {
    clearLastActiveSessionId(storageKey);
  }
}

// Chat views own the in-memory session manager. The archive can also run in
// a cold settings window, where only the persisted entries need clearing.
interface SessionCache {
  has: (id: string) => boolean;
  release: (id: string) => void;
}

let cache: SessionCache | undefined;

export function registerSessionDeletionCleanup(sessionCache: SessionCache): void {
  cache = sessionCache;
}

/** Limit post-delete verification to rows with local state to release. */
export function hasLocalSessionData(id: string): boolean {
  const key = composerDraftStorageKey(id);
  if (!key) return false;
  if (cache?.has(id) || readLastActiveSessionId() === id) return true;
  try {
    return [key, key + '.pastes', queueDraftStorageKey(id)].some(k => sessionStorage.getItem(k) !== null);
  } catch {
    return false;
  }
}

/** Call only after the host confirms permanent deletion, never for an archive. */
export function forgetDeletedSession(id: string, lastActiveKey?: string): void {
  clearLastActiveSessionIdIfMatches(id, lastActiveKey);
  // Session shutdown can synchronously persist pending messages. Clear the
  // per-tab keys last, including when settings has no chat cache to release.
  try {
    cache?.release(id);
  } catch (error) {
    console.warn('[ChatV2] Failed to release deleted session', error);
  }
  clearComposerDraft(id);
  try {
    sessionStorage.removeItem(queueDraftStorageKey(id));
  } catch {
    // Storage may be unavailable in this window.
  }
}

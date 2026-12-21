import { sessionManager } from '../core/session/sessionManager';
import { cancelSessionHoverPrefetch } from '../core/session/sessionPrefetch';
import {
  clearLastActiveSessionIdIfMatches,
  forgetDeletedSession,
  registerSessionDeletionCleanup,
} from '@/shared/chat/sessionStorage';
import type { ChatSession } from '../types/session';
import { debugLog } from '@/debug-panel/debugMasterSwitch';

// The session cache outlives individual sidebars and chat pages.
function releaseCachedSession(id: string): void {
  // Removing the row does not deliver a pointer-leave event.
  cancelSessionHoverPrefetch(id);
  const store = sessionManager.get(id);
  if (store) {
    // The final save and adapter cleanup both skip an unloaded store. Its
    // backing row is gone, even if the view is mounted until the next render.
    store.setState({ isDataLoaded: false, inputValue: '' });
    void sessionManager.destroy(id).catch(error => debugLog.warn('[ChatV2] Could not release deleted chat', error));
    // Closing normally parks pending sends for recall. On permanent deletion
    // retire the queue now, before a late receipt or editor can restore it.
    store.getState().cancelDequeueBreather();
    store.setState({ queuedMessages: [], unsentDrafts: [], preparingQueuedMessage: null, dequeuing: false });
  }
  // Keep the composer dependency out of the sidebar's initial bundle.
  void import('../components/input-bar/composerDraftAndPaste')
    .then(({ globalSessionDraftLru }) => globalSessionDraftLru.deleteDraft(id))
    .catch(error => debugLog.warn('[ChatV2] Could not clear deleted draft', error));
}

registerSessionDeletionCleanup({
  has: id => sessionManager.has(id),
  release: releaseCachedSession,
});

/** Both sidebar surfaces commit only after their archive/delete IPC succeeds. */
export function commitSessionRemoval(
  id: string,
  operation: 'archive' | 'delete',
  setSessions: (update: (previous: ChatSession[]) => ChatSession[]) => void,
  lastActiveKey?: string,
): void {
  setSessions(previous => previous.filter(session => session.id !== id));
  if (operation === 'delete') forgetDeletedSession(id, lastActiveKey);
  else clearLastActiveSessionIdIfMatches(id, lastActiveKey);
}

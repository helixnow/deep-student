import { addTypedEventListener } from '@/events/registry';
import { findLibraryCard } from '../cardSource';
import { FSRS_LIBRARY_REFRESH_EVENT } from '../events';
import { toReviewContent } from '../library/libraryView';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';

/** Refresh only note cards in the current queue. A later edit supersedes a pending read of the same card. */
export function subscribeInlineReviewUpdates(): () => void {
  const pending = new Map<string, Promise<unknown>>();
  const off = addTypedEventListener<{ reason?: string; cardIds?: string[] }>(FSRS_LIBRARY_REFRESH_EVENT, detail => {
    if (detail?.reason !== 'inline-note-sync' || !Array.isArray(detail.cardIds)) return;
    const { queue, screen, sessionGeneration } = useFsrsReviewStore.getState();
    if (screen !== 'session') return;
    const changed = new Set(detail.cardIds);
    for (const { ankiCardId, id } of queue) {
      if (!ankiCardId || !changed.delete(ankiCardId)) continue;
      const read = findLibraryCard(ankiCardId);
      pending.set(ankiCardId, read);
      void read.then(card => {
        const state = useFsrsReviewStore.getState();
        if (pending.get(ankiCardId) !== read || state.sessionGeneration !== sessionGeneration
          || state.screen !== 'session' || !state.queue.some(item => item.id === id && item.ankiCardId === ankiCardId)) return;
        if (!card || card.suspended || (card.stateId && card.stateId !== id)) {
          // The note no longer owns this scheduled card. Remove it without rating, recreating or resuming it.
          state.reconcileExternalRate([id]);
        } else if (card.id === ankiCardId) {
          state.reconcileAgentCardContent([toReviewContent(card)]);
        }
      }).catch(error => {
        console.warn('[flashcards] Unable to refresh edited note card', error);
      }).finally(() => {
        if (pending.get(ankiCardId) === read) pending.delete(ankiCardId);
      });
    }
  });
  return () => {
    pending.clear();
    off();
  };
}

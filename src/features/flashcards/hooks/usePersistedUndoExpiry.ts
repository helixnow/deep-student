import { useEffect } from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { PERSISTED_UNDO_WINDOW_MS, useFsrsReviewStore } from '../store/fsrsReviewStore';

type Receipt = ReturnType<typeof useFsrsReviewStore.getState>['lastReview'];

/** A receipt restored on launch expires even if the same view stays mounted. */
export function usePersistedUndoExpiry(receipt: Receipt): void {
  useEffect(() => {
    if (!receipt?.persisted || receipt.reviewedAtMs == null) return;
    const expiresAt = receipt.reviewedAtMs + PERSISTED_UNDO_WINDOW_MS;
    const expire = () => {
      if (Date.now() < expiresAt) return;
      useFsrsReviewStore.setState(state => state.lastReview === receipt ? {
        lastReview: null,
        reviewHistory: state.reviewHistory.filter(entry => entry.logId !== receipt.logId),
      } : state);
    };
    const timer = window.setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    const unlisten = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: expire },
    ]);
    return () => {
      window.clearTimeout(timer);
      unlisten();
    };
  }, [receipt]);
}

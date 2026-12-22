import { showGlobalNotification } from '@/components/UnifiedNotification';
import { requestFlashcardsDueRefresh } from '@/events/flashcards';
import i18n from '@/i18n';
import { enqueueAnkiLibraryCard } from '@/utils/chatApi';

/** Only retry existing cards. A resolved enqueue (including enqueued: 0) confirms the ID. */
export async function queueSavedFlashcards(cardIds: readonly string[], onRetry?: () => Promise<void>) {
  const pending = new Set(cardIds.filter(id => id?.trim()));
  const replaceKey = `flashcard-queue:${[...pending].sort().join(',')}`;
  let inFlight = false;

  async function enqueue(isRetry: boolean) {
    if (inFlight || !pending.size) return;
    inFlight = true;
    try {
      await Promise.all([...pending].map(async id => {
        try {
          await enqueueAnkiLibraryCard(id);
          pending.delete(id);
        } catch {
          // The host may already have queued this card. Keep only unconfirmed IDs for retry.
        }
      }));
      if (pending.size) {
        showGlobalNotification('warning', i18n.t('flashcards:library.create.queueUnconfirmed'), undefined, {
          replaceKey,
          action: {
            label: i18n.t('common:retry'),
            onClick: onRetry ?? (() => enqueue(true)),
          },
        });
        return;
      }
      requestFlashcardsDueRefresh();
      if (isRetry) {
        showGlobalNotification('success', i18n.t('flashcards:library.create.queueConfirmed'), undefined, {
          replaceKey,
        });
      }
    } finally {
      inFlight = false;
    }
  }

  await enqueue(false);
  return { replaceKey, unconfirmedCardIds: [...pending] };
}

export async function queueSavedFlashcard(cardId: string, onRetry?: () => Promise<void>): Promise<boolean> {
  if (!cardId.trim()) return false;
  const { unconfirmedCardIds } = await queueSavedFlashcards([cardId], onRetry);
  return unconfirmedCardIds.length === 0;
}

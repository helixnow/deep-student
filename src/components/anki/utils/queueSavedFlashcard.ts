import { showGlobalNotification } from '@/components/UnifiedNotification';
import { requestFlashcardsDueRefresh } from '@/events/flashcards';
import i18n from '@/i18n';
import { enqueueAnkiLibraryCard } from '@/utils/chatApi';

// A retry keeps the original batch key and token, even as the pending set shrinks.
const notificationOwners = new Map<string, symbol>();

/** Only retry existing cards. A resolved enqueue (including enqueued: 0) confirms the ID. */
export async function queueSavedFlashcards(
  cardIds: readonly string[],
  onRetry?: () => Promise<void>,
  onInitialConfirmed?: (replaceKey: string) => void,
) {
  const pending = new Set(cardIds.map(id => id?.trim()).filter(Boolean));
  const replaceKey = `flashcard-queue:${[...pending].sort().join(',')}`;
  const token = Symbol();
  const ownsNotification = () => notificationOwners.get(replaceKey) === token;
  if (pending.size) notificationOwners.set(replaceKey, token);
  let inFlight = false;

  async function enqueue(isRetry: boolean) {
    if (inFlight || !pending.size || !ownsNotification()) return;
    inFlight = true;
    let refreshed = false;
    try {
      await Promise.all([...pending].map(async id => {
        try {
          await enqueueAnkiLibraryCard(id);
        } catch {
          // The host may already have queued this card. Keep only unconfirmed IDs for retry.
          return;
        }
        pending.delete(id);
        if (!refreshed) {
          refreshed = true;
          requestFlashcardsDueRefresh();
        }
      }));
      if (!ownsNotification()) return;
      if (pending.size) {
        showGlobalNotification('warning', i18n.t('flashcards:library.create.queueUnconfirmed'), undefined, {
          replaceKey,
          action: {
            label: i18n.t('common:retry'),
            onClick: () => {
              if (!ownsNotification()) return;
              return onRetry ? onRetry() : enqueue(true);
            },
          },
        });
        return;
      }
      if (isRetry) {
        showGlobalNotification('success', i18n.t('flashcards:library.create.queueConfirmed'), undefined, {
          replaceKey,
        });
      } else {
        onInitialConfirmed?.(replaceKey);
      }
    } finally {
      inFlight = false;
      if (!pending.size && ownsNotification()) notificationOwners.delete(replaceKey);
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

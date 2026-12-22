import { showGlobalNotification } from '@/components/UnifiedNotification';
import { requestFlashcardsDueRefresh } from '@/events/flashcards';
import i18n from '@/i18n';
import { enqueueAnkiLibraryCard } from '@/utils/chatApi';

// A retry keeps the original batch key and token, even as the pending set shrinks.
const MAX_NOTIFICATION_OWNERS = 128;
const notificationOwners = new Map<string, symbol>();

function claimNotificationOwner(replaceKey: string, token: symbol) {
  notificationOwners.delete(replaceKey);
  notificationOwners.set(replaceKey, token);
  while (notificationOwners.size > MAX_NOTIFICATION_OWNERS) {
    const oldestKey = notificationOwners.keys().next().value;
    if (oldestKey === undefined) break;
    notificationOwners.delete(oldestKey);
  }
}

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
  if (pending.size) claimNotificationOwner(replaceKey, token);
  let inFlight = false;
  let owned = false;

  async function enqueue(isRetry: boolean) {
    if (inFlight || !pending.size || !ownsNotification()) {
      owned = false;
      return;
    }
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
      owned = ownsNotification();
      if (!owned) return;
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
  return { replaceKey, unconfirmedCardIds: [...pending], owned };
}

export async function queueSavedFlashcard(cardId: string, onRetry?: () => Promise<void>): Promise<boolean> {
  if (!cardId.trim()) return false;
  const { unconfirmedCardIds, owned } = await queueSavedFlashcards([cardId], onRetry);
  return unconfirmedCardIds.length === 0 && owned;
}

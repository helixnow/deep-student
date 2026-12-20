import { showGlobalNotification } from '@/components/UnifiedNotification';
import { requestFlashcardsDueRefresh } from '@/events/flashcards';
import i18n from '@/i18n';
import { enqueueAnkiLibraryCard } from '@/utils/chatApi';

/** The card already exists. A retry must only enqueue that same card. */
export async function queueSavedFlashcard(cardId: string, onRetry?: () => Promise<void>): Promise<boolean> {
  try {
    await enqueueAnkiLibraryCard(cardId);
  } catch {
    showGlobalNotification('warning', i18n.t('flashcards:library.create.queueUnconfirmed'), undefined, {
      replaceKey: onRetry ? `flashcard-queue:${cardId}` : undefined,
      action: {
        label: i18n.t('common:retry'),
        onClick: onRetry ?? (async () => {
          if (await queueSavedFlashcard(cardId)) {
            showGlobalNotification('success', i18n.t('flashcards:library.create.queueConfirmed'));
          }
        }),
      },
    });
    return false;
  }
  requestFlashcardsDueRefresh();
  return true;
}

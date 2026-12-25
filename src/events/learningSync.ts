import { emitFlashcardsChanged } from './flashcards';
import { addTypedEventListener, dispatchTypedEvent } from './registry';

// A local answer already updates its own practice session. Only external
// changes need to re-read the questions, including in other open windows.
const refresh = 'learning-today:refresh';
const chatSyncRefresh = 'chat-v2:sync-refresh';

export function notifyLearningSync(database?: string): void {
  if (database === undefined || database === 'mistakes') emitFlashcardsChanged('sync');
  if (database === undefined || database === 'vfs') dispatchTypedEvent(refresh, { source: 'sync' });
  if (database === undefined || database === 'chat_v2') dispatchTypedEvent(chatSyncRefresh, { source: 'sync', database });
}

export function onLearningSync(listener: () => void): () => void {
  return addTypedEventListener<{ source?: string } | null>(refresh, detail => {
    if (detail?.source === 'sync') listener();
  });
}

export function onChatV2Sync(listener: () => void): () => void {
  return addTypedEventListener<{ source?: string } | null>(chatSyncRefresh, detail => {
    if (detail?.source === 'sync') listener();
  });
}

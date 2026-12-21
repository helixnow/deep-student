import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { ChatSession } from '../types/session';
import { pickFallbackResumableSessionId } from './lastActiveSession';

/** Deletion and archiving both leave the current space without an active chat. */
export async function replaceRemovedSession(options: {
  isCurrent: () => boolean;
  beginWaiting?: () => () => boolean;
  sessions: () => readonly ChatSession[];
  pendingRemoval: ReadonlySet<string>;
  getDraft: (groupId: string | null) => Promise<ChatSession>;
  select: (id: string | null) => void;
}): Promise<void> {
  let isCurrent = options.isCurrent;
  let beginWaiting = options.beginWaiting;
  while (isCurrent()) {
    const space = useStudySpaceStore.getState().activeSpaceId;
    let next = pickFallbackResumableSessionId(options.sessions(), space, options.pendingRemoval);
    if (!next) {
      // An archived or permanently deleted chat must not stay writable while
      // the new draft is loading. Keep the same intent across space changes.
      if (beginWaiting) {
        isCurrent = beginWaiting();
        beginWaiting = undefined;
      }
      try {
        next = (await options.getDraft(space)).id;
      } catch (error) {
        debugLog.warn('[ChatV2Page] Failed to create replacement draft session:', error);
      }
      // Switching spaces does not advance the chat selection epoch. A late
      // result, including a failure, belongs only to the original space.
      if (space !== useStudySpaceStore.getState().activeSpaceId) continue;
      if (!isCurrent()) return;
    }
    options.select(next);
    return;
  }
}

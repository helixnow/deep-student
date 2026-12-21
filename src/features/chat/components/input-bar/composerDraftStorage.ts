import { clearComposerDraft, readComposerDraft } from '@/shared/chat/composerDraftStorage';

/**
 * 仅在 idle 且输入框为空时恢复草稿。
 * streaming/sending 时若仍有草稿，视为发送后 remount 残留，直接丢弃。
 */
export function restoreComposerDraftIfSafe(
  sessionId: string | null | undefined,
  inputValue: string,
  sessionStatus: string,
): string | null {
  if (inputValue !== '') return null;
  const draft = readComposerDraft(sessionId);
  if (!draft) return null;
  if (sessionStatus !== 'idle') {
    clearComposerDraft(sessionId);
    return null;
  }
  return draft;
}

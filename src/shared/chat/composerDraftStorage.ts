/**
 * 会话级 composer 草稿（sessionStorage）。
 *
 * 首条消息发送后 ChatContainer 会从 empty 布局切到 docked，InputBarV2 会 remount。
 * 若草稿仍留在 sessionStorage，新实例会把已发送正文写回输入框。
 * 因此发送路径必须同步清草稿，恢复时也要避开非 idle 会话。
 */

const DRAFT_PREFIX = 'dstu.chatv2.draft.';
const QUEUE_SUFFIX = '.queue';

export function composerDraftStorageKey(sessionId: string | null | undefined): string | null {
  return sessionId ? DRAFT_PREFIX + sessionId : null;
}

// A normal send clears only the editor. Unsent queue entries have their own key.
export function queueDraftStorageKey(sessionId: string): string {
  return composerDraftStorageKey(sessionId) + QUEUE_SUFFIX;
}

export function queueDraftSessionId(key: string | null): string | undefined {
  return key?.startsWith(DRAFT_PREFIX) && key.endsWith(QUEUE_SUFFIX)
    ? key.slice(DRAFT_PREFIX.length, -QUEUE_SUFFIX.length) : undefined;
}

export function readComposerDraft(sessionId: string | null | undefined): string | null {
  const key = composerDraftStorageKey(sessionId);
  if (!key) return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeComposerDraft(sessionId: string | null | undefined, value: string): void {
  const key = composerDraftStorageKey(sessionId);
  if (!key) return;
  try {
    if (value) {
      sessionStorage.setItem(key, value);
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // 隐私模式等：草稿只是增强能力
  }
}

// Keep the legacy plain-text key compatible with older clients. Only paste
// operations write the large material payload, never individual keystrokes.
export function readPastedContents(sessionId: string): string[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(composerDraftStorageKey(sessionId) + '.pastes') ?? '[]');
    return Array.isArray(value) && value.every((text) => typeof text === 'string') ? value : [];
  } catch {
    return [];
  }
}

export function writePastedContents(sessionId: string, contents: string[]): boolean {
  const key = composerDraftStorageKey(sessionId) + '.pastes';
  try {
    if (contents.length) sessionStorage.setItem(key, JSON.stringify(contents));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function clearComposerDraft(sessionId: string | null | undefined): void {
  writeComposerDraft(sessionId, '');
  if (sessionId) writePastedContents(sessionId, []);
}

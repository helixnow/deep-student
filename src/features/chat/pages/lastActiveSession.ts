import type { ChatSession } from '../types/session';
import type { ChatStore } from '../core/types';
import { INBOX_SPACE_ID, type ActiveSpaceSelection } from '@/shared/study-space/types';
import { isSubagentSession, isSuperAgentSession, isVisibleHistorySession } from '@/shared/chat/sessionVisibility';
import {
  isHiddenDraftSessionId,
  isHiddenDraftSessionMetadata,
} from './draftSession';
import {
  LAST_ACTIVE_SESSION_KEY,
  clearLastActiveSessionIdIfMatches,
  readLastActiveSessionId,
} from '@/shared/chat/sessionStorage';

export interface ResumableSessionIdOptions {
  mode?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Checks whether a session ID represents a real persisted chat session
 * that should be persisted for auto-resume on reload.
 * Excludes hidden blank drafts, subagent/worker sessions, and demo drafts.
 */
export function isResumableSessionId(
  sessionId: string | null | undefined,
  options?: ResumableSessionIdOptions,
): sessionId is string {
  if (typeof sessionId !== 'string') return false;
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('demo-draft-')) return false;
  if (isHiddenDraftSessionId(trimmed)) return false;
  const session = { id: trimmed, mode: options?.mode ?? 'chat', metadata: options?.metadata ?? undefined };
  // The dedicated Super-agent entry may be restored explicitly. Other rows
  // follow history visibility, including older hidden drafts with no scope.
  if (isSuperAgentSession(session)) {
    return !isHiddenDraftSessionMetadata(session.metadata)
      && !isSubagentSession({ sessionId: trimmed, mode: session.mode, metadata: session.metadata });
  }
  return isVisibleHistorySession(session, false);
}

/**
 * Checks whether a loaded session record is eligible for startup auto-resume.
 * Must be active (not archived/deleted), not a hidden draft, and not a subagent.
 */
export function isResumableSession<
  T extends Pick<ChatSession, 'id' | 'mode' | 'persistStatus' | 'metadata'>,
>(session: T | null | undefined): session is T {
  if (!session) return false;
  if (session.persistStatus === 'archived' || session.persistStatus === 'deleted') {
    return false;
  }
  return isResumableSessionId(session.id, {
    mode: session.mode,
    metadata: session.metadata,
  });
}

/** Inbox is a space too. History rows omit groupId while cached stores use null. */
function isSessionInSpace(session: { groupId?: string | null }, spaceId: ActiveSpaceSelection): boolean {
  return (session.groupId ?? null) === spaceId;
}

type CachedDraft = Pick<
  ChatStore,
  'sessionId' | 'groupId' | 'sessionMetadata' | 'pendingContextRefs' | 'attachments' | 'inputValue' | 'messageOrder'
>;

/** An external reference can prepare a draft before startup finishes loading the list. */
export function pickPendingDraftSessionId(draft: CachedDraft | undefined, spaceId: ActiveSpaceSelection): string | null {
  if (!draft || !isSessionInSpace(draft, spaceId)) return null;
  if (!isHiddenDraftSessionMetadata(draft.sessionMetadata) && !isHiddenDraftSessionId(draft.sessionId)) return null;
  return draft.pendingContextRefs.length || draft.attachments.length || draft.inputValue.trim() || draft.messageOrder.length
    ? draft.sessionId
    : null;
}

export function pickStartupHistorySessionId(
  sessions: readonly ChatSession[],
  stored: ChatSession | undefined,
  initialSpaceId: ActiveSpaceSelection,
  activeSpaceId: ActiveSpaceSelection,
): string | null {
  // A cold start in Inbox can restore the last conversation from any space.
  // Switching into Inbox during startup instead requests its own history.
  if (initialSpaceId === INBOX_SPACE_ID && activeSpaceId === INBOX_SPACE_ID) {
    return stored?.id ?? null;
  }
  return stored && isSessionInSpace(stored, activeSpaceId)
    ? stored.id
    : pickFallbackResumableSessionId(sessions, activeSpaceId);
}

/** Stay in the selected Study Space when a conversation disappears or a draft cannot load. */
export function pickFallbackResumableSessionId(
  sessions: readonly ChatSession[],
  activeSpaceId: string | null,
  pendingRemoval?: ReadonlySet<string>,
): string | null {
  return sessions.find(session =>
    !pendingRemoval?.has(session.id)
    && isSessionInSpace(session, activeSpaceId)
    && !isSuperAgentSession(session)
    && isResumableSession(session)
  )?.id ?? null;
}

export function persistLastActiveSessionId(
  sessionId: string | null | undefined,
  storageKey: string = LAST_ACTIVE_SESSION_KEY,
  options?: ResumableSessionIdOptions,
): boolean {
  if (!isResumableSessionId(sessionId, options)) {
    return false;
  }
  try {
    window.localStorage.setItem(storageKey, sessionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the startup session to auto-resume from the loaded active session list.
 * If a stored session ID no longer exists in the active list (deleted/archived/stale draft),
 * cleans up the stale storage entry and returns null so startup falls back to a blank draft.
 */
export function resolveStartupResumableSessionId(
  allSessions: readonly ChatSession[],
  storageKey: string = LAST_ACTIVE_SESSION_KEY,
): string | null {
  const storedId = readLastActiveSessionId(storageKey);
  if (!storedId) return null;

  const matched = allSessions.find(
    (session) => session.id === storedId && isResumableSession(session),
  );
  if (matched) {
    return matched.id;
  }

  clearLastActiveSessionIdIfMatches(storedId, storageKey);
  return null;
}

import { isSuperAgentSession } from '@/shared/chat/sessionVisibility';
import type { ChatSession } from '../types/session';

type SessionMetadata = Record<string, unknown>;

function isRecord(value: unknown): value is SessionMetadata {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export { isSuperAgentSession } from '@/shared/chat/sessionVisibility';

export function isSessionPinned(session: Pick<ChatSession, 'metadata'> | null | undefined): boolean {
  return isRecord(session?.metadata) && session.metadata.pinned === true;
}

export function buildPinnedSessionMetadata(
  metadata: ChatSession['metadata'],
  pinned: boolean
): SessionMetadata | undefined {
  const base = isRecord(metadata) ? { ...metadata } : {};

  // Super-agent 会话始终置顶：忽略取消置顶请求
  if (pinned || isSuperAgentSession({ metadata: base })) {
    base.pinned = true;
    return base;
  }

  delete base.pinned;
  return Object.keys(base).length > 0 ? base : undefined;
}

export function compareSessionsForSidebar(left: ChatSession, right: ChatSession): number {
  // Super-agent 会话固定在最前，不与普通置顶会话按时间混排
  const superDelta = Number(isSuperAgentSession(right)) - Number(isSuperAgentSession(left));
  if (superDelta !== 0) return superDelta;
  const pinDelta = Number(isSessionPinned(right)) - Number(isSessionPinned(left));
  if (pinDelta !== 0) return pinDelta;
  return right.updatedAt.localeCompare(left.updatedAt);
}

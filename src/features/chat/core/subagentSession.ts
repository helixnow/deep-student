import { isSubagentSession } from '@/shared/chat/sessionVisibility';

export { isSubagentSession, isSubagentSessionId } from '@/shared/chat/sessionVisibility';

/**
 * 根据 Chat Store 中持久化的会话字段判定子代理会话。
 */
export function isStoreSubagentSession(state: {
  sessionId?: string | null;
  mode?: string | null;
  sessionMetadata?: Record<string, unknown> | null;
}): boolean {
  return isSubagentSession({
    sessionId: state.sessionId,
    mode: state.mode,
    metadata: state.sessionMetadata,
  });
}

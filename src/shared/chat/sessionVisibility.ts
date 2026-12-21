/**
 * 子代理会话判定（SSOT）
 *
 * 子代理会话由 subagent_call 在后端创建：
 * - 新格式：`subagent_{profile}_{ulid}`（subagent_executor.rs）
 * - 旧格式：`agent_` 前缀（早期 workspace worker 会话）
 *
 * 子代理会话在主界面以「只读」呈现：可查看完整触发指令与执行过程，
 * 但禁止编辑/重发/删除消息与继续输入——这些操作会绕过 workspace
 * 运行时（inbox / 任务状态机 / 完成信封），导致状态错乱。
 */
export function isSubagentSessionId(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return sessionId.startsWith('subagent_') || sessionId.startsWith('agent_');
}

/**
 * 判定完整会话记录是否属于子代理。
 *
 * ID 前缀兼容早期 worker；新会话以 mode 和 metadata 作为持久化语义，
 * 因此所有 UI/Store 调用方必须通过此函数而非自行猜测。
 */
export function isSubagentSession(opts: {
  sessionId?: string | null;
  mode?: string | null;
  metadata?: Record<string, unknown> | null;
}): boolean {
  return opts.metadata?.is_subagent === true || Boolean(opts.metadata?.workshopId && opts.metadata?.parentSessionId)
    || opts.mode === 'subagent'
    || isSubagentSessionId(opts.sessionId);
}

// Only the fields needed for visibility. No dependency on Chat UI or its store.
export interface HistorySession {
  id: string;
  mode: string;
  persistStatus?: string;
  metadata?: Record<string, unknown>;
}

type SessionMetadata = Record<string, unknown>;

function isRecord(value: unknown): value is SessionMetadata {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 活跃的 Super-agent 会话（metadata.super_agent.active === true）。
 *
 * Super-agent 会话不参与普通置顶逻辑：侧栏在置顶区最上面单独渲染它，
 * 普通置顶/取消置顶不会改变它的 pinned 标记（不可取消置顶）。
 * 与 features/chat/superSession/isSuperSession.ts 判定口径一致。
 */
export function isSuperAgentSession(session: Pick<HistorySession, 'metadata'> | null | undefined): boolean {
  const superAgent = isRecord(session?.metadata) ? session.metadata.super_agent : undefined;
  return isRecord(superAgent) && superAgent.active === true;
}

/** Content search can return sessions that the regular history query excludes. */
export function isVisibleHistorySession(session: HistorySession, showSubagentSessions: boolean): boolean {
  const { id, mode, metadata, persistStatus } = session;
  if (persistStatus === 'archived' || persistStatus === 'deleted' || mode === 'agent') return false;
  const draft = metadata?.chatV2Draft;
  const superAgent = metadata?.super_agent;
  if (metadata?.superagent != null || isSuperAgentSession(session)
    || (draft && typeof draft === 'object' && 'hidden' in draft && draft.hidden)
    || (superAgent && typeof superAgent === 'object' && 'hidden' in superAgent && superAgent.hidden)) {
    return false;
  }
  return showSubagentSessions || !isSubagentSession({ sessionId: id, mode, metadata });
}

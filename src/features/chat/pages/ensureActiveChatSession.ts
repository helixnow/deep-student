/**
 * 学习资料和聊天页共享同一空间的隐藏草稿。只共享准备过程；
 * 引用方可以先保留原来的窗口和会话，等用户选择跳转后再激活。
 */
import { invoke } from '@tauri-apps/api/core';
import type { ChatSession } from '../types/session';
import { sessionManager } from '../core/session/sessionManager';
import { restoreDraftSession } from '../adapters/restoreDraftSession';
import { getAdapterErrorFlag } from '../adapters/errors/adapterErrorChannel';
import { isTauriRuntimeAvailable } from '../adapters/tauri/runtime';
import { createSessionWithDefaults } from '../core/session/createSessionWithDefaults';
import { getErrorMessage } from '@/utils/errorUtils';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  buildHiddenDraftSessionMetadata,
  getDraftSessionScope,
  getHiddenDraftSessionScope,
  getStoredDraftSessionId,
  isLocalDraftPlaceholder,
  persistHiddenDraftSessionId,
  trackHiddenDraftSessionId,
  clearHiddenDraftSessionId,
} from './draftSession';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error'>;

const LOG_PREFIX = '[ensureActiveChatSession]';

const inFlight = new Map<string, Promise<ChatSession>>();

export function getOrCreateHiddenDraftSession(groupId?: string | null): Promise<ChatSession> {
  const scope = getDraftSessionScope('chat', groupId);
  const pending = inFlight.get(scope);
  if (pending) return pending;
  const result = resolveDraftSession(groupId ?? null, scope).finally(() => inFlight.delete(scope));
  inFlight.set(scope, result);
  return result;
}

async function resolveDraftSession(groupId: string | null, scope: string): Promise<ChatSession> {
  const storedDraftId = getStoredDraftSessionId(scope);
  if (storedDraftId) {
    // A failed read cannot prove that an unsent draft is gone. Only replace
    // the pointer after the host confirms it is missing or no longer a draft.
    const stored = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId: storedDraftId });
    if (stored?.persistStatus === 'active' && (stored.groupId ?? null) === groupId
      && getHiddenDraftSessionScope(stored.metadata) === scope) {
      trackHiddenDraftSessionId(stored.id);
      return stored;
    }
    clearHiddenDraftSessionId(scope, storedDraftId);
  }

  const session = await createSessionWithDefaults({
    mode: 'chat',
    title: null,
    metadata: buildHiddenDraftSessionMetadata(null, scope),
    groupId,
  });
  persistHiddenDraftSessionId(scope, session.id);
  return session;
}

export interface EnsureActiveChatSessionOptions {
  /**
   * 外部引用（如划词「引用到对话」、笔记推送）时，若当前会话已有真实历史消息，
   * 默认开启或复用一个干净的隐藏草稿，避免把无关文档塞进当前对话。
   */
  preferFreshDraft?: boolean;
  /** Prepare a draft without selecting it or broadcasting navigation. */
  deferActivation?: boolean;
  groupId?: string | null;
}

/**
 * 确保存在一个可注入上下文的活动会话，返回其 sessionId。
 * 创建/恢复失败时返回 null（调用方保留原「无会话」提示兜底）。
 */
export async function ensureActiveChatSession(
  options?: EnsureActiveChatSessionOptions,
): Promise<string | null> {
  const preferFreshDraft = options?.preferFreshDraft !== false;
  const currentId = sessionManager.getCurrentSessionId();
  const current = currentId ? sessionManager.peek(currentId)?.getState() : undefined;
  const currentGroup = current?.groupId ?? null;
  // Between closing an editor and loading its replacement, a selection from
  // the reader belongs to the selected space. Explicit Inbox still means null.
  const followsSpace = options?.groupId === undefined && !current;
  const groupId = followsSpace ? useStudySpaceStore.getState().activeSpaceId
    : options?.groupId === undefined ? currentGroup : options.groupId;
  const scope = getDraftSessionScope('chat', groupId);
  // An empty message list before restore does not mean a conversation is unused.
  const reusable = current && !isLocalDraftPlaceholder(currentId) && currentGroup === groupId && (!preferFreshDraft || (
    !current.messageOrder.length && (current.isDataLoaded || getHiddenDraftSessionScope(current.sessionMetadata) === scope)
  ));

  let id = currentId;
  try {
    const session = reusable ? null : await getOrCreateHiddenDraftSession(groupId);
    if (session) id = session.id;
    if (!id) return null;
    const store = sessionManager.getOrCreate(id, { mode: session?.mode ?? 'chat' });
    // A detached store has no load callback until an adapter is attached.
    if (!store.getState().isDataLoaded && isTauriRuntimeAvailable()) {
      await restoreDraftSession(store);
      if (!store.getState().isDataLoaded || sessionManager.peek(id) !== store) return null;
    }
    const ready = store.getState();
    if (getAdapterErrorFlag(id)?.code === 'session_load_failed'
      || (preferFreshDraft && ready.messageOrder.length > 0)
      || (ready.isDataLoaded && (ready.groupId ?? null) !== groupId)) return null;
    if (session && !ready.isDataLoaded) {
      store.setState({
        groupId: session.groupId ?? groupId,
        sessionMetadata: ready.sessionMetadata ?? session.metadata ?? null,
      });
    }
  } catch (error) {
    console.error(LOG_PREFIX, 'Failed to ensure active session:', getErrorMessage(error));
    return null;
  }
  if (followsSpace && useStudySpaceStore.getState().activeSpaceId !== groupId) return null;
  const selected = sessionManager.getCurrentSessionId();
  if (!options?.deferActivation && selected !== id) {
    if (selected !== currentId) return null;
    sessionManager.setCurrentSessionId(id);
    window.dispatchEvent(new CustomEvent('navigate-to-session', {
      detail: { sessionId: id, syncOnly: true },
    }));
  }
  return id;
}

export default ensureActiveChatSession;

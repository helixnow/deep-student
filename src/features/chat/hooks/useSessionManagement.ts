import { useState, useCallback, useRef, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useShallow } from 'zustand/react/shallow';
import { getErrorMessage } from '@/utils/errorUtils';
import { sessionManager } from '../core/session/sessionManager';
import { pickFallbackResumableSessionId } from '../pages/lastActiveSession';
import { exportSessionToFile } from '../components/session-browser/sessionExport';
import { commitSessionRemoval } from '../utils/sessionRemoval';
import { compareSessionsForSidebar } from '../utils/sessionPin';
import { LAST_ACTIVE_SESSION_KEY } from '@/shared/chat/sessionStorage';
import { SESSION_LIST_PAGE_SIZE } from '../core/constants';
import { createSessionWithDefaults } from '../core/session/createSessionWithDefaults';
import { retainSessionListStore, selectSessionListFailure, useSessionListStore } from '../stores/sessionListStore';
import type { ChatSession } from '../types/session';
import type { SessionGroup } from '../types/group';

export type { ChatSession } from '../types/session';

export type TimeGroup = 'today' | 'yesterday' | 'previous7Days' | 'previous30Days' | 'older';

// 使用日历运算（而非固定 86400000ms 偏移）计算本地日界，避免夏令时切换日产生 1 小时偏差
export const getTimeGroup = (isoString: string): TimeGroup => {
  const date = new Date(isoString);
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const startOfToday = new Date(year, month, day);
  const startOfYesterday = new Date(year, month, day - 1);
  const startOf7DaysAgo = new Date(year, month, day - 7);
  const startOf30DaysAgo = new Date(year, month, day - 30);

  if (date >= startOfToday) return 'today';
  if (date >= startOfYesterday) return 'yesterday';
  if (date >= startOf7DaysAgo) return 'previous7Days';
  if (date >= startOf30DaysAgo) return 'previous30Days';
  return 'older';
};

export const groupSessionsByTime = (sessions: ChatSession[]): Map<TimeGroup, ChatSession[]> => {
  const groups = new Map<TimeGroup, ChatSession[]>();
  const order: TimeGroup[] = ['today', 'yesterday', 'previous7Days', 'previous30Days', 'older'];
  order.forEach(g => groups.set(g, []));
  
  sessions.forEach(session => {
    const group = getTimeGroup(session.updatedAt);
    groups.get(group)?.push(session);
  });
  
  return groups;
};

// ============================================================================
// 侧栏共享会话列表数据源（桌面 ModernSidebar 与 ChatV2 移动侧栏统一策略）
//
// 与 useSessionLifecycle.loadSessions 相同的查询策略：
// - 已分组会话全量（groupId='*'）
// - 未分组会话分页（SESSION_LIST_PAGE_SIZE）
// 数据、刷新与全局事件监听由模块级 sessionListStore 持有，组件卸载不会丢失缓存，
// 多个侧栏实例也只会共享一套 IPC 刷新和事件订阅。
// ============================================================================

export interface SidebarSessionData {
  sessions: ChatSession[];
  groups: SessionGroup[];
  /** 未分组会话是否还有更多分页 */
  hasMoreUngrouped: boolean;
  isLoadingMore: boolean;
  listFailure: ReturnType<typeof selectSessionListFailure>;
  pageFailed: boolean;
  /** 是否已取得会话列表响应；首次全部失败时保留重试能力 */
  isLoaded: boolean;
  loadMoreUngrouped: () => Promise<void>;
  refresh: () => Promise<void>;
  exportSession: typeof exportSessionToFile;
  commitRemoval: typeof commitSidebarRemoval;
  findReplacement: typeof findSidebarReplacement;
  /** 供消费方做乐观更新（置顶/重命名/归档/删除后立即反映到 UI） */
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setGroups: React.Dispatch<React.SetStateAction<SessionGroup[]>>;
}

// Sidebar actions are fire-and-forget. The store logs failures and preserves
// cached data; the page calls the raw actions so it can also show a toast.
const loadMoreSidebarSessions = () => useSessionListStore.getState().loadMoreUngrouped().catch(() => {});
const refreshSidebarSessions = () => useSessionListStore.getState().refresh().catch(() => {});

function commitSidebarRemoval(id: string, operation: 'archive' | 'delete'): void {
  commitSessionRemoval(id, operation, useSessionListStore.getState().setSessions);
}

// Read the committed snapshot. Multiple removals can resolve in one render.
function findSidebarReplacement(spaceId: string | null, pending: ReadonlySet<string>, superId: string | null) {
  const candidates = useSessionListStore.getState().sessions
    .filter(session => session.id !== superId)
    .sort(compareSessionsForSidebar);
  return pickFallbackResumableSessionId(candidates, spaceId, pending);
}

export function useSidebarSessionData(): SidebarSessionData {
  const data = useSessionListStore(useShallow((state) => ({
    sessions: state.sessions,
    groups: state.groups,
    hasMoreUngrouped: state.hasMoreUngrouped,
    isLoadingMore: state.isLoadingMore,
    listFailure: selectSessionListFailure(state),
    pageFailed: state.loadMoreError !== null,
    isLoaded: state.isLoaded,
    loadMoreUngrouped: loadMoreSidebarSessions,
    refresh: refreshSidebarSessions,
    exportSession: exportSessionToFile,
    commitRemoval: commitSidebarRemoval,
    findReplacement: findSidebarReplacement,
    setSessions: state.setSessions,
    setGroups: state.setGroups,
  })));

  useEffect(() => {
    return retainSessionListStore();
  }, []);

  return data;
}

/**
 * @deprecated 遗留双轨 hook：无页面消费（仅 hooks/index.ts 再导出）。
 * 会话列表请使用 `useSidebarSessionData`（侧栏共享数据源）或
 * `pages/useSessionLifecycle`（ChatV2 页面编排）。保留导出仅为兼容。
 */
export function useSessionManagement() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [currentSessionId, setCurrentSessionIdState] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [hasMoreSessions, setHasMoreSessions] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const setCurrentSessionId = useCallback((sessionIdOrUpdater: string | null | ((prev: string | null) => string | null)) => {
    setCurrentSessionIdState((prev) => {
      const newId = typeof sessionIdOrUpdater === 'function' ? sessionIdOrUpdater(prev) : sessionIdOrUpdater;
      sessionManager.setCurrentSessionId(newId);
      if (newId) {
        try {
          localStorage.setItem(LAST_ACTIVE_SESSION_KEY, newId);
        } catch {
        }
      }
      return newId;
    });
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const result = await invoke<ChatSession[]>('chat_v2_list_sessions', {
        status: 'active',
        limit: SESSION_LIST_PAGE_SIZE,
        offset: 0,
      });
      setSessions(result);
      setHasMoreSessions(result.length >= SESSION_LIST_PAGE_SIZE);

      let sessionToSelect: string | null = null;
      try {
        const lastSessionId = localStorage.getItem(LAST_ACTIVE_SESSION_KEY);
        if (lastSessionId && result.some(s => s.id === lastSessionId)) {
          sessionToSelect = lastSessionId;
        } else if (lastSessionId) {
          localStorage.removeItem(LAST_ACTIVE_SESSION_KEY);
        }
      } catch {
      }

      if (!sessionToSelect && result.length > 0) {
        sessionToSelect = result[0].id;
      }

      setCurrentSessionId(sessionToSelect);
    } catch (error: unknown) {
      console.error('[useSessionManagement] Failed to load sessions:', getErrorMessage(error));
    }
  }, [setCurrentSessionId]);

  const loadMoreSessions = useCallback(async () => {
    if (isLoadingMore || !hasMoreSessions) return;

    setIsLoadingMore(true);
    try {
      const result = await invoke<ChatSession[]>('chat_v2_list_sessions', {
        status: 'active',
        limit: SESSION_LIST_PAGE_SIZE,
        offset: sessions.length,
      });

      if (result.length > 0) {
        setSessions(prev => [...prev, ...result]);
      }
      setHasMoreSessions(result.length >= SESSION_LIST_PAGE_SIZE);
    } catch (error: unknown) {
      console.error('[useSessionManagement] Failed to load more sessions:', getErrorMessage(error));
    } finally {
      setIsLoadingMore(false);
    }
  }, [sessions.length, isLoadingMore, hasMoreSessions]);

  const createSession = useCallback(async () => {
    setIsLoading(true);
    try {
      const session = await createSessionWithDefaults({
        mode: 'chat',
        title: null,
        metadata: null,
      });

      setSessions((prev) => [session, ...prev]);
      setCurrentSessionId(session.id);
    } catch (error: unknown) {
      console.error('[useSessionManagement] Failed to create session:', getErrorMessage(error));
    } finally {
      setIsLoading(false);
    }
  }, [setCurrentSessionId]);

  const deleteSession = useCallback(async (sessionId: string) => {
    try {
      await invoke('chat_v2_delete_session', { sessionId });
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));

      try {
        const lastSessionId = localStorage.getItem(LAST_ACTIVE_SESSION_KEY);
        if (lastSessionId === sessionId) {
          localStorage.removeItem(LAST_ACTIVE_SESSION_KEY);
        }
      } catch {
      }

      setCurrentSessionId((prevId) => {
        if (prevId === sessionId) {
          const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
          return remaining.length > 0 ? remaining[0].id : null;
        }
        return prevId;
      });
    } catch (error: unknown) {
      console.error('[useSessionManagement] Failed to delete session:', getErrorMessage(error));
    }
  }, [setCurrentSessionId]);

  const renameSession = useCallback(async (sessionId: string, newTitle: string) => {
    try {
      await invoke('chat_v2_update_session_settings', {
        sessionId,
        settings: { title: newTitle },
      });
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, title: newTitle } : s))
      );
    } catch (error: unknown) {
      console.error('[useSessionManagement] Failed to rename session:', getErrorMessage(error));
      throw error;
    }
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  return {
    sessions,
    setSessions,
    currentSessionId,
    setCurrentSessionId,
    isLoading,
    setIsLoading,
    hasMoreSessions,
    isLoadingMore,
    sessionsRef,
    loadSessions,
    loadMoreSessions,
    createSession,
    deleteSession,
    renameSession,
  };
}

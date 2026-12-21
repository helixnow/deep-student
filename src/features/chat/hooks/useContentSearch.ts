import { invoke } from '@tauri-apps/api/core';
import { useCallback } from 'react';
import type { ChatSession } from '../types/session';
import { isVisibleHistorySession } from './useSidebarFilterPrefs';
import { useHistorySearch } from './useHistorySearch';

export interface ContentSearchResult {
  sessionId: string;
  sessionTitle: string | null;
  messageId: string;
  blockId: string;
  role: string;
  snippet: string;
  updatedAt: string;
}

const searchContent = (query: string) =>
  invoke<ContentSearchResult[]>('chat_v2_search_content', { query, limit: 50 });

export function useContentSearch(
  query: string,
  debounceMs = 300,
  sessions?: readonly ChatSession[],
  showSubagentSessions = false,
) {
  const search = useCallback(async (term: string, signal: AbortSignal) => {
    const hits = await searchContent(term);
    if (signal.aborted) return [];
    if (!sessions || !hits?.length) return hits;
    const byId = new Map(sessions.map((session) => [session.id, session]));
    // A hit has no mode/metadata. Only look up distinct off-page IDs, never
    // infer visibility from a snippet or drop legitimate older history.
    const unknownIds = new Set(hits.map((hit) => hit.sessionId).filter((id) => !byId.has(id)));
    await Promise.all(Array.from(unknownIds, async (sessionId) => {
      const row = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId });
      if (row?.id === sessionId) byId.set(sessionId, row);
    }));
    return hits.filter(({ sessionId }) => {
      const row = byId.get(sessionId);
      return row && isVisibleHistorySession(row, showSubagentSessions);
    });
  }, [sessions, showSubagentSessions]);
  return useHistorySearch(query.trim(), search, debounceMs);
}

export default useContentSearch;

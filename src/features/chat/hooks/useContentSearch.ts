import { invoke } from '@tauri-apps/api/core';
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

export function useContentSearch(query: string, debounceMs = 300) {
  const trimmed = query.trim();
  return useHistorySearch(trimmed, searchContent, debounceMs);
}

export default useContentSearch;

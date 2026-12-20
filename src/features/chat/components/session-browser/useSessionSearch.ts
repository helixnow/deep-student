import { searchChatSessions } from '../../api/sessionBrowserApi';
import { useHistorySearch } from '../../hooks/useHistorySearch';

const searchMetadata = (query: string) => searchChatSessions({ query, limit: 100 });

/** 标题的本地即时过滤由 SessionBrowser 处理，异步补充描述和标签命中。 */
export function useSessionSearch(query: string, enabled: boolean, debounceMs = 300) {
  return useHistorySearch(enabled ? query.trim() : '', searchMetadata, debounceMs);
}

export default useSessionSearch;

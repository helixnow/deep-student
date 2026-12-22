/**
 * 命令面板资源搜索 Hook
 *
 * 在命令搜索之外，提供文件（DSTU 资源）与聊天会话的直达搜索：
 * - 文件：dstu_search（全库按名称匹配）
 * - 会话：chat_v2_search_content（FTS5 标题+内容全文搜索，按消息去重）
 *
 * 底层 fetch / 防抖取消与 Workbench Spotlight providers 共用
 *（`globalSearchProviders`），本 Hook 保持 legacy 导出签名不变。
 */

import { invoke } from '@tauri-apps/api/core';
import type { DstuNode } from '@/dstu/types';
import { useAbortableDebouncedQuery, type ReportSearchFailure, type SearchFailure } from '@/hooks/useAbortableDebouncedQuery';
import { useSearchInvalidation } from '@/hooks/useSearchInvalidation';
import { useSidebarFilterPrefs } from '@/stores/sidebarFilterPrefs';
import { isVisibleHistorySession, type HistorySession } from '@/shared/chat/sessionVisibility';
import { openResource, getOpenResourceHandler } from '@/dstu/openResource';
import { launchWorkbenchApp } from '@/shared/workbenchHost';
import {
  CHAT_RESULT_LIMIT,
  CHAT_SEARCH_MIN_CHARS,
  CONTENT_SEARCH_MIN_CHARS,
  GLOBAL_SEARCH_DEBOUNCE_MS,
  fetchChatSearchResults,
  fetchDstuSearchResults,
  fetchFlashcardSearchResults,
  formatDstuSearchSubtitle,
  formatFlashcardSearchSubtitle,
  isChatSearchResultAvailable,
  openChatInWorkbench,
  openDstuInWorkbench,
  openFlashcardInWorkbench,
  stripSnippetMarkers,
  type FlashcardSearchItem,
  type SessionSearchItem,
} from '@/features/workbench/search/globalSearchProviders';
import { selectedLocation } from '@/dstu/searchLocations';
import { requestChatSessionNavigation, type ChatSearchTarget } from '@/shared/pendingChatNavigation';
import type { DependencyResolver } from '../registry/types';

export type { FlashcardSearchItem, SessionSearchItem };
export { formatDstuSearchSubtitle, formatFlashcardSearchSubtitle, stripSnippetMarkers };

export interface ResourceSearchState {
  fileResults: DstuNode[];
  flashcardResults: FlashcardSearchItem[];
  sessionResults: SessionSearchItem[];
  loading: boolean;
  failures: SearchFailure[];
  retry: () => void;
}

const EMPTY_FILES: DstuNode[] = [];
const EMPTY_FLASHCARDS: FlashcardSearchItem[] = [];
const EMPTY_SESSIONS: SessionSearchItem[] = [];

async function searchPaletteSessions(
  query: string, signal: AbortSignal, reportFailure: ReportSearchFailure,
  showSubagentSessions: boolean | undefined,
): Promise<SessionSearchItem[]> {
  // Keep the provider's 30 body candidates until after sidebar filtering.
  // Resolve metadata one display page at a time, once per distinct session.
  const historyOnly = showSubagentSessions !== undefined;
  const items = await fetchChatSearchResults(query, signal, historyOnly ? 30 : CHAT_RESULT_LIMIT, reportFailure);
  const results: SessionSearchItem[] = [];
  const visible = new Map<string, boolean>();
  // Recheck untitled list fallbacks against the global scope. Sidebar
  // preferences apply only when the search was opened from history.
  for (let i = 0; i < items.length && results.length < CHAT_RESULT_LIMIT; i += CHAT_RESULT_LIMIT) {
    if (signal.aborted) return [];
    const batch = items.slice(i, i + CHAT_RESULT_LIMIT);
    const ids = new Set(batch.filter(item => historyOnly || (!item.title && !item.messageId)).map(item => item.sessionId));
    await Promise.all(Array.from(ids, async (sessionId) => {
      if (visible.has(sessionId)) return;
      try {
        if (historyOnly) {
          const row = await invoke<HistorySession | null>('chat_v2_get_session', { sessionId });
          visible.set(sessionId, row?.id === sessionId && isVisibleHistorySession(row, showSubagentSessions));
        } else {
          visible.set(sessionId, await isChatSearchResultAvailable(sessionId));
        }
      } catch {
        visible.set(sessionId, false);
        reportFailure('sessions');
      }
    }));
    results.push(...batch.filter(item => visible.get(item.sessionId) !== false));
  }
  return signal.aborted ? [] : results.slice(0, CHAT_RESULT_LIMIT);
}

/**
 * Legacy 命令面板资源搜索。签名保持 `{ fileResults, sessionResults, loading }` 并增补 `flashcardResults`。
 * dstu / flashcards / chat 各自独立 250ms 防抖与 AbortController 过期丢弃。
 */
export function useResourceSearch(
  query: string,
  enabled: boolean,
  scope: 'files' | 'flashcards' | 'sessions' | 'all' = 'all',
): ResourceSearchState {
  const length = enabled ? query.trim().length : 0;
  const searchFiles = (scope === 'all' || scope === 'files') && length >= CONTENT_SEARCH_MIN_CHARS;
  const searchCards = (scope === 'all' || scope === 'flashcards') && length >= CONTENT_SEARCH_MIN_CHARS;
  const searchSessions = (scope === 'all' || scope === 'sessions') && length >= CHAT_SEARCH_MIN_CHARS;
  const revision = useSearchInvalidation({ files: searchFiles, flashcards: searchCards, sessions: searchSessions });
  const showSubagents = useSidebarFilterPrefs(state =>
    searchSessions && scope === 'sessions' ? state.showSubagentSessions : undefined);

  const files = useAbortableDebouncedQuery(
    query,
    searchFiles,
    (q, signal) => fetchDstuSearchResults(q, signal),
    {
      source: 'files',
      scopeKey: revision.files,
      debounceMs: GLOBAL_SEARCH_DEBOUNCE_MS,
      minChars: CONTENT_SEARCH_MIN_CHARS,
      empty: EMPTY_FILES,
    },
  );

  const flashcards = useAbortableDebouncedQuery(
    query,
    searchCards,
    (q, signal) => fetchFlashcardSearchResults(q, signal),
    {
      source: 'flashcards',
      scopeKey: revision.flashcards,
      debounceMs: GLOBAL_SEARCH_DEBOUNCE_MS,
      minChars: CONTENT_SEARCH_MIN_CHARS,
      empty: EMPTY_FLASHCARDS,
    },
  );

  const sessions = useAbortableDebouncedQuery(
    query,
    searchSessions,
    (q, signal, reportFailure) => searchPaletteSessions(q, signal, reportFailure, showSubagents),
    {
      source: 'sessions',
      scopeKey: `${revision.sessions}:${showSubagents ?? 'global'}`,
      debounceMs: GLOBAL_SEARCH_DEBOUNCE_MS,
      minChars: CHAT_SEARCH_MIN_CHARS,
      empty: EMPTY_SESSIONS,
    },
  );

  return {
    fileResults: files.data,
    flashcardResults: flashcards.data,
    sessionResults: sessions.data,
    failures: [...files.failures, ...flashcards.failures, ...sessions.failures],
    retry: () => {
      for (const state of [files, flashcards, sessions]) {
        if (state.failures.length) state.retry();
      }
    },
    loading: files.loading || flashcards.loading || sessions.loading,
  };
}

// ============================================================================
// 资源打开动作
// ============================================================================

/**
 * 打开文件资源：跳转 Workbench 对应应用或 Learning Hub 并在标签页中打开聚焦。
 * Learning Hub 的 OpenResourceHandler 在页面挂载后才注册，因此需要等待。
 */
export async function openFileFromPalette(deps: DependencyResolver, node: DstuNode): Promise<void> {
  const targetId = (node.id || node.sourceId || '').trim();
  if (deps.signal?.aborted) return;
  if (!targetId) {
    deps.showNotification('error', deps.t('command_palette:error.open_resource_failed'));
    return;
  }

  if (deps.getCurrentView() === 'workbench') {
    // Notes and mind maps are routed through the shared Notes workspace by
    // workbenchBus when their resource type is used as the launch type. The
    // remaining resource types use the public app mapping.
    const typeId = node.type === 'note' || node.type === 'mindmap'
      ? node.type
      : (await import('@/features/workbench/apps/content/typeMap')).resourceTypeToAppTypeId(node.type);
    if (deps.signal?.aborted || deps.getCurrentView() !== 'workbench') return;
    if (!typeId) {
      deps.showNotification(
        'warning',
        deps.t(
          'command_palette:resource_not_openable_in_workbench',
          'This resource cannot be opened in the desktop.',
        ),
      );
      return;
    }
    if (node.type === 'note' || selectedLocation(node)?.kind === 'pdf') {
      openDstuInWorkbench({ ...node, id: targetId });
      return;
    }
    launchWorkbenchApp({ typeId, instanceKey: targetId, reason: 'command' });
    return;
  }

  const origin = deps.getCurrentView();
  deps.navigate('learning-hub');
  const deadline = Date.now() + 4000;
  let reachedHub = false;
  while (!deps.signal?.aborted) {
    const view = deps.getCurrentView();
    if (view === 'learning-hub') {
      reachedHub = true;
      if (getOpenResourceHandler('learning-hub')) {
        await openResource(node, { handlerNamespace: 'learning-hub' });
        return;
      }
    } else if (reachedHub || view !== origin) {
      return; // 已切页，延迟的处理器和笔记兜底都不能再抢回焦点。
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (deps.signal?.aborted || !reachedHub) return;
  if (node.type === 'note') {
    window.dispatchEvent(new CustomEvent('DSTU_OPEN_NOTE', {
      detail: { noteId: targetId, source: 'command-palette' },
    }));
  } else {
    deps.showNotification('error', deps.t('command_palette:error.open_resource_failed'));
  }
}

/**
 * 打开命中的闪卡：直接定位到卡片库中的该卡片、牌组与搜索词（非空白今日首页）。
 * 使用动态 import，不增加启动静态闭包。
 */
export async function openFlashcardFromPalette(
  deps: DependencyResolver,
  item: Pick<FlashcardSearchItem, 'cardId' | 'front' | 'deck'>,
  searchQuery?: string,
): Promise<void> {
  const origin = deps.getCurrentView();
  if (deps.signal?.aborted) return;
  if (origin === 'workbench') {
    await openFlashcardInWorkbench(item, searchQuery);
    return;
  }
  const focusQuery = (searchQuery?.trim() || item.front.trim()).slice(0, 120);
  const targetDeck = item.deck?.trim() || null;
  try {
    const {
      useFsrsReviewStore,
      useFlashcardsLibraryStore,
      requestLibraryCardFocus,
    } = await import('@/features/flashcards');
    if (deps.signal?.aborted || deps.getCurrentView() !== origin) return;
    requestLibraryCardFocus({
      cardId: item.cardId,
      query: focusQuery,
      deckFilter: targetDeck,
    });
    useFlashcardsLibraryStore.setState({
      statusFilter: 'all',
      deckFilter: targetDeck,
      sortKey: 'default',
      sortDir: 'asc',
      searchInput: focusQuery,
      query: focusQuery,
      page: 1,
      actionError: null,
    });
    useFsrsReviewStore.getState().setScreen('library');
    void useFlashcardsLibraryStore.getState().load(focusQuery, 1);
  } catch {
    // 经典壳的 navigate 只切视图，不能靠路由参数恢复失败的卡片定位。
    if (!deps.signal?.aborted && deps.getCurrentView() === origin) {
      deps.showNotification('error', deps.t('command_palette:error.open_resource_failed'));
    }
    return;
  }
  deps.navigate('flashcards', {
    screen: 'library',
    cardId: item.cardId,
    query: focusQuery,
    ...(targetDeck ? { deck: targetDeck } : {}),
  });
}

/**
 * 打开聊天会话：跳转 Chat V2 并切换到目标会话。
 * 同步提交给共享导航握手，避免延迟加载或定时重发覆盖用户的下一次选择。
 */
export function openSessionFromPalette(deps: DependencyResolver, sessionId: string, target?: ChatSearchTarget): void {
  if (deps.getCurrentView() === 'workbench') {
    openChatInWorkbench(sessionId, target);
    return;
  }
  deps.navigate('chat-v2');
  if (target) requestChatSessionNavigation(sessionId, target);
  else requestChatSessionNavigation(sessionId);
}

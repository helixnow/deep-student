import type { ChatStoreState, GetState, SetState } from '../types';

/**
 * 历史消息按需加载与压缩分页切片（Compaction & History Pagination Slice）
 */
export function createCompactionSlice(
  set: SetState,
  getState: GetState,
) {
  let pendingPage: Promise<void> | null = null;
  return {
    setLoadEarlierMessagesCallback: (callback: (() => Promise<void>) | null): void => {
      set({ _loadEarlierMessagesCallback: callback } as Partial<ChatStoreState>);
    },

    loadEarlierMessages: async (options?: { waitForPending?: boolean }): Promise<void> => {
      const state = getState() as ChatStoreState & {
        _loadEarlierMessagesCallback?: (() => Promise<void>) | null;
      };
      const callback = state._loadEarlierMessagesCallback;
      if (!callback) throw new Error('[ChatStore] History pagination callback is not configured');
      if (!state.hasMoreHistory) return;
      // 滚动事件可直接去重，消息定位则需要等到这页落入列表后再判定命中。
      if (state.isLoadingEarlier) {
        if (options?.waitForPending && pendingPage) await pendingPage;
        return;
      }
      const sessionIdAtStart = state.sessionId;
      const pending = Promise.resolve().then(callback).catch((error: unknown) => {
        if ((getState() as ChatStoreState).sessionId === sessionIdAtStart) {
          set({
            loadEarlierError: error instanceof Error ? error.message : String(error),
          } as Partial<ChatStoreState>);
        }
      }).finally(() => {
        if (pendingPage !== pending) return;
        pendingPage = null;
        if ((getState() as ChatStoreState).sessionId === sessionIdAtStart) {
          set({ isLoadingEarlier: false } as Partial<ChatStoreState>);
        }
      });
      pendingPage = pending;
      set({ isLoadingEarlier: true, loadEarlierError: null } as Partial<ChatStoreState>);
      return pending;
    },
  };
}

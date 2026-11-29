import type { ChatStoreState, GetState, SetState } from '../types';

/**
 * 历史消息按需加载与压缩分页切片（Compaction & History Pagination Slice）
 */
export function createCompactionSlice(
  set: SetState,
  getState: GetState,
) {
  return {
    setLoadEarlierMessagesCallback: (callback: (() => Promise<void>) | null): void => {
      set({ _loadEarlierMessagesCallback: callback } as Partial<ChatStoreState>);
    },

    loadEarlierMessages: async (): Promise<void> => {
      const state = getState() as ChatStoreState & {
        _loadEarlierMessagesCallback?: (() => Promise<void>) | null;
      };
      const callback = state._loadEarlierMessagesCallback;
      if (!callback) throw new Error('[ChatStore] History pagination callback is not configured');
      if (state.isLoadingEarlier || !state.hasMoreHistory) return;
      const sessionIdAtStart = state.sessionId;
      set({ isLoadingEarlier: true, loadEarlierError: null } as Partial<ChatStoreState>);
      try {
        await callback();
      } catch (error) {
        if ((getState() as ChatStoreState).sessionId === sessionIdAtStart) {
          set({
            loadEarlierError: error instanceof Error ? error.message : String(error),
          } as Partial<ChatStoreState>);
        }
      } finally {
        if ((getState() as ChatStoreState).sessionId === sessionIdAtStart) {
          set({ isLoadingEarlier: false } as Partial<ChatStoreState>);
        }
      }
    },
  };
}

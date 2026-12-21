import type { ChatStoreApi } from '../core/session/types';
import { adapterManager } from './AdapterManager';

/** 适配器先恢复草稿，随后才读取模型。预填与引用只依赖前一步。 */
export async function restoreDraftSession(store: ChatStoreApi, signal?: AbortSignal): Promise<void> {
  const { sessionId } = store.getState();
  if (store.getState().isDataLoaded || signal?.aborted) return;
  let restored!: () => void;
  const ready = new Promise<void>(resolve => { restored = resolve; });
  const unsubscribe = store.subscribe(state => {
    if (state.isDataLoaded) restored();
  });
  signal?.addEventListener('abort', restored, { once: true });
  try {
    // 即使草稿先就绪，也必须等自身的 lease 返回后释放，不能释放聊天页的 lease。
    const setup = adapterManager.getOrCreate(sessionId, store).then(({ lease }) => {
      adapterManager.release(sessionId, lease);
    });
    await Promise.race([ready, setup]);
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', restored);
  }
}

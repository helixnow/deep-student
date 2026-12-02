import { afterEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
  invoke,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => vi.fn()) }));
vi.mock('../tauri/runtime', () => ({ isTauriRuntimeAvailable: () => true }));

import { ChatV2TauriAdapter } from '../TauriAdapter';
import { createChatStore } from '../../core/store/createChatStore';

afterEach(() => invoke.mockReset());

describe('stream recovery after reload', () => {
  it('restores Stop and cancels the backend stream without a local message ID', async () => {
    const sessionId = 'sess_reload_stop';
    const store = createChatStore(sessionId);
    store.setState({ isDataLoaded: true });
    const adapter = new ChatV2TauriAdapter(sessionId, store.getState(), store);
    invoke.mockImplementation(async (command) => command === 'chat_v2_has_active_stream' ? true : null);

    try {
      await adapter.setup();
      expect(invoke).toHaveBeenCalledWith('chat_v2_has_active_stream', { sessionId });
      expect(store.getState().currentStreamingMessageId).toBeNull();
      expect(store.getState().canAbort()).toBe(true);

      await store.getState().abortStream();
      expect(invoke).toHaveBeenCalledWith('chat_v2_cancel_stream', { sessionId, messageId: '' });
      expect(store.getState().sessionStatus).toBe('idle');
    } finally {
      adapter.cleanup();
    }
  });
});

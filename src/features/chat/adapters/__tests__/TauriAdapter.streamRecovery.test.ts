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
import { listen } from '@tauri-apps/api/event';
import { clearAdapterErrorFlag, getAdapterErrorFlag } from '../errors/adapterErrorChannel';

afterEach(() => invoke.mockReset());

describe('unread chat drafts', () => {
  it('does not save an empty snapshot on a failed read, even during cleanup', async () => {
    const id = 'sess_unread';
    const store = createChatStore(id);
    const adapter = new ChatV2TauriAdapter(id, store.getState(), store);
    invoke.mockRejectedValue(new Error('storage busy'));
    try {
      const setup = adapter.setup();
      await store.getState().saveSession();
      await expect(setup).rejects.toThrow();
      expect(store.getState().isDataLoaded).toBe(false);
      expect(getAdapterErrorFlag(id)?.code).toBe('session_load_failed');
      await store.getState().saveSession();
    } finally {
      await adapter.cleanup();
      clearAdapterErrorFlag(id);
    }
    expect(invoke).not.toHaveBeenCalledWith('chat_v2_save_session', expect.anything());
  });

  it('releases failed listeners and restores the same draft on retry before saving', async () => {
    const id = 'sess_read_retry';
    const store = createChatStore(id);
    const adapter = new ChatV2TauriAdapter(id, store.getState(), store);
    const listenMock = vi.mocked(listen);
    listenMock.mockClear();
    const now = '2026-12-01T08:30:00Z';
    invoke.mockRejectedValueOnce(new Error('storage busy')).mockImplementation(async (command) =>
      command === 'chat_v2_load_session' ? {
        session: { id, mode: 'chat', persistStatus: 'active', createdAt: now, updatedAt: now },
        state: { sessionId: id, inputValue: 'first draft', updatedAt: now },
        messages: [],
        blocks: [],
      } : null);
    try {
      await expect(adapter.setup()).rejects.toThrow();
      const releases = await Promise.all(listenMock.mock.results.map(result => result.value));
      expect(releases.length).toBeGreaterThan(0);
      for (const release of releases) expect(release).toHaveBeenCalledOnce();
      await adapter.setup();
      expect(getAdapterErrorFlag(id)).toBeNull();
      expect(store.getState().inputValue).toBe('first draft');
      store.getState().setInputValue('first draft continued');
      await store.getState().saveSession();
      expect(invoke).toHaveBeenCalledWith('chat_v2_save_session', {
        sessionId: id,
        sessionState: expect.objectContaining({ inputValue: 'first draft continued' }),
      });
      for (const release of releases) expect(release).toHaveBeenCalledOnce();
    } finally {
      await adapter.cleanup();
      clearAdapterErrorFlag(id);
    }
  });
});

describe('stream recovery after reload', () => {
  it('does not resurrect a released adapter when the activity query returns late', async () => {
    const id = 'sess_detached_during_load';
    const store = createChatStore(id);
    store.setState({ isDataLoaded: true });
    const adapter = new ChatV2TauriAdapter(id, store.getState(), store);
    let finish!: () => void;
    invoke.mockImplementation(async command => command === 'chat_v2_has_active_stream'
      ? new Promise(resolve => { finish = () => resolve(true); }) : null);
    const loading = adapter.setup();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await adapter.cleanup();
    finish();
    await loading;
    expect(adapter.initialized).toBe(false);
    expect(store.getState().sessionStatus).toBe('idle');
  });

  it('stops only the observed generation and reads a missed success when the host is idle', async () => {
    const id = 'sess_detached_stop';
    const store = createChatStore(id);
    const message = { id: 'reply', sessionId: id, role: 'assistant' as const, blockIds: ['b'], timestamp: 2 };
    store.setState({ isDataLoaded: true, messageOrder: ['reply'], messageMap: new Map([['reply', message]]) });
    const adapter = new ChatV2TauriAdapter(id, store.getState(), store);
    invoke.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_has_active_stream') {
        return args?.includeDetails ? { streamGeneration: 17, messageId: 'reply' } : false;
      }
      if (command === 'chat_v2_cancel_stream') throw new Error('No active stream to cancel');
      if (command === 'chat_v2_load_messages_page') return {
        messages: [message], blocks: [{ id: 'b', messageId: 'reply', type: 'content', status: 'success', content: 'done' }],
      };
      return null;
    });
    try {
      await adapter.setup();
      await store.getState().abortStream();
      expect(invoke).toHaveBeenCalledWith('chat_v2_cancel_stream', { sessionId: id, messageId: 'reply', streamGeneration: 17 });
      expect(store.getState().sessionStatus).toBe('idle');
      expect(store.getState().lastStreamOutcome).toBe('success');
      expect(store.getState().blocks.get('b')?.content).toBe('done');
    } finally {
      await adapter.cleanup();
    }
  });

  it('reads the missed reply without replacing a cached draft or another message', async () => {
    const id = 'sess_missed_completion';
    const store = createChatStore(id);
    const message = { id: 'answer', role: 'assistant' as const, sessionId: id, timestamp: 2, blockIds: ['b'] };
    const block = { id: 'b', messageId: 'answer', type: 'content' as const, status: 'success' as const, content: 'partial' };
    store.getState().restoreFromBackend({
      session: { id, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
      messages: [{ id: 'q', sessionId: id, role: 'user', timestamp: 1, blockIds: [] }, message],
      blocks: [block],
    });
    const question = store.getState().getMessage('q');
    store.setState({ sessionStatus: 'streaming', currentStreamingMessageId: 'answer', inputValue: 'unsent' });
    const adapter = new ChatV2TauriAdapter(id, store.getState(), store);
    invoke.mockImplementation(async command => {
      if (command === 'chat_v2_has_active_stream') return false;
      if (command === 'chat_v2_load_messages_page') return { messages: [message], blocks: [{ ...block, content: 'partial done' }] };
      return null;
    });
    try {
      await adapter.setup();
      expect(store.getState().sessionStatus).toBe('idle');
      expect(store.getState().lastStreamOutcome).toBe('success');
      expect(store.getState().blocks.get('b')?.content).toBe('partial done');
      expect(store.getState().getMessage('q')).toBe(question);
      expect(store.getState().inputValue).toBe('unsent');
      expect(invoke).not.toHaveBeenCalledWith('chat_v2_load_session', expect.anything());
    } finally {
      await adapter.cleanup();
    }
  });

  it('restores Stop and cancels the backend stream without a local message ID', async () => {
    const sessionId = 'sess_reload_stop';
    const store = createChatStore(sessionId);
    store.setState({ isDataLoaded: true });
    const adapter = new ChatV2TauriAdapter(sessionId, store.getState(), store);
    invoke.mockImplementation(async (command) => command === 'chat_v2_has_active_stream' ? true : null);

    try {
      await adapter.setup();
      expect(invoke).toHaveBeenCalledWith('chat_v2_has_active_stream', { sessionId, includeDetails: true });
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

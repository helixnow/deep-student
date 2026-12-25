import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SYNC_PROGRESS_EVENT } from '@/types/dataGovernance';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    let set = mocks.listeners.get(eventName);
    if (!set) {
      set = new Set();
      mocks.listeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
}));

import { notifyLearningSync, onLearningSync } from '@/events/learningSync';
import { useSessionTags } from '../useSessionTags';

function emitHostEvent(eventName: string, payload: unknown) {
  const handlers = mocks.listeners.get(eventName);
  if (!handlers) return;
  for (const handler of Array.from(handlers)) {
    handler({ payload });
  }
}

describe('useSessionTags sync and conflict refresh (main 6acfe9326)', () => {
  let allTagsResponse: [string, number][];
  let batchTagsResponse: Record<string, string[]>;

  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.listeners.clear();
    allTagsResponse = [['math', 1], ['old-tag', 1]];
    batchTagsResponse = {
      'sess-1': ['math', 'old-tag'],
      'sess-2': ['physics'],
    };
    mocks.invoke.mockImplementation(async (command: string, args?: { sessionIds?: string[] }) => {
      if (command === 'chat_v2_list_all_tags') {
        return allTagsResponse;
      }
      if (command === 'chat_v2_get_tags_batch') {
        const result: Record<string, string[]> = {};
        for (const sid of args?.sessionIds ?? []) {
          if (sid in batchTagsResponse) {
            result[sid] = batchTagsResponse[sid];
          }
        }
        return result;
      }
      return undefined;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('refreshes on single-DB notifyLearningSync("chat_v2") without triggering vfs onLearningSync listeners', async () => {
    const vfsListener = vi.fn();
    const stopVfs = onLearningSync(vfsListener);
    try {
      const { result } = renderHook(() => useSessionTags());

      await act(async () => {
        await result.current.loadTagsForSessions(['sess-1', 'sess-2']);
      });
      expect(result.current.tagsBySession.get('sess-1')).toEqual(['math', 'old-tag']);
      expect(result.current.tagsBySession.get('sess-2')).toEqual(['physics']);

      // Cache hit preserved before invalidation.
      const batchCallsBefore = mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_tags_batch').length;
      await act(async () => {
        await result.current.loadTagsForSessions(['sess-1', 'sess-2']);
      });
      expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_tags_batch')).toHaveLength(batchCallsBefore);

      // Single-database chat_v2 recovery/rollback notification invalidates tags without firing vfs listeners.
      allTagsResponse = [['math', 1], ['recovered-tag', 1]];
      batchTagsResponse = { 'sess-1': ['math', 'recovered-tag'] };
      await act(async () => {
        notifyLearningSync('chat_v2');
      });

      await waitFor(() => {
        expect(result.current.tagsBySession.get('sess-1')).toEqual(['math', 'recovered-tag']);
        expect(result.current.tagsBySession.get('sess-2')).toEqual([]);
      });
      expect(vfsListener).not.toHaveBeenCalled();
    } finally {
      stopVfs();
    }
  });

  it('refreshes on terminal SYNC_PROGRESS_EVENT (completed/partial) and ignores non-terminal progress updates', async () => {
    const { result } = renderHook(() => useSessionTags());

    await act(async () => {
      await result.current.loadTagsForSessions(['sess-1']);
    });
    mocks.invoke.mockClear();

    // Non-terminal progress must NOT invalidate or refetch.
    await act(async () => {
      emitHostEvent(SYNC_PROGRESS_EVENT, { phase: 'downloading' });
      window.dispatchEvent(new CustomEvent(SYNC_PROGRESS_EVENT, { detail: { phase: 'uploading' } }));
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_tags_batch')).toHaveLength(0);

    // Terminal completed event from Tauri bridge refreshes tags directly even without syncStatusStore.
    allTagsResponse = [['completed-sync-tag', 1]];
    batchTagsResponse = { 'sess-1': ['completed-sync-tag'] };
    await act(async () => {
      emitHostEvent(SYNC_PROGRESS_EVENT, { phase: 'completed' });
    });
    await waitFor(() => {
      expect(result.current.tagsBySession.get('sess-1')).toEqual(['completed-sync-tag']);
    });

    // Partial outcome via window CustomEvent also refreshes tags.
    allTagsResponse = [['partial-sync-tag', 1]];
    batchTagsResponse = { 'sess-1': ['partial-sync-tag'] };
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SYNC_PROGRESS_EVENT, { detail: { phase: 'failed', outcome: 'partial' } }));
    });
    await waitFor(() => {
      expect(result.current.tagsBySession.get('sess-1')).toEqual(['partial-sync-tag']);
    });
  });

  it('coalesces simultaneous sync/progress/conflict notifications and discards stale in-flight responses', async () => {
    const { result } = renderHook(() => useSessionTags());

    await act(async () => {
      await result.current.loadTagsForSessions(['sess-1']);
    });
    mocks.invoke.mockClear();

    allTagsResponse = [['resolved-cloud-tag', 1]];
    batchTagsResponse = { 'sess-1': ['resolved-cloud-tag'] };

    await act(async () => {
      notifyLearningSync();
      notifyLearningSync('chat_v2');
      emitHostEvent(SYNC_PROGRESS_EVENT, { phase: 'completed' });
      window.dispatchEvent(new CustomEvent('data-governance:local-change'));
    });

    await waitFor(() => {
      expect(result.current.tagsBySession.get('sess-1')).toEqual(['resolved-cloud-tag']);
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_tags_batch')).toHaveLength(1);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_list_all_tags')).toHaveLength(1);

    // Stale in-flight response must not overwrite fresher post-invalidation data.
    let resolveStale!: (value: Record<string, string[]>) => void;
    let callCount = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'chat_v2_list_all_tags') return [['fresh-tag', 1]];
      if (command === 'chat_v2_get_tags_batch') {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<Record<string, string[]>>((resolve) => {
            resolveStale = resolve;
          });
        }
        return { 'sess-1': ['fresh-tag'], 'sess-3': ['fresh-3'] };
      }
      return undefined;
    });

    let firstLoad!: Promise<void>;
    act(() => {
      firstLoad = result.current.loadTagsForSessions(['sess-1', 'sess-3']);
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('data-governance:local-change'));
    });
    await waitFor(() => {
      expect(result.current.tagsBySession.get('sess-3')).toEqual(['fresh-3']);
    });
    await act(async () => {
      resolveStale({ 'sess-1': ['stale-tag'], 'sess-3': ['stale-3'] });
      await firstLoad;
    });
    expect(result.current.tagsBySession.get('sess-3')).toEqual(['fresh-3']);
  });
});

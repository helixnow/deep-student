import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitDstuFolderChange } from '@/dstu/folderEvents';
import { useSidebarFilterPrefs } from '@/features/chat/hooks/useSidebarFilterPrefs';
import { useResourceSearch } from '../hooks/useResourceSearch';

type Handler = (event: { payload: unknown }) => void;
const { events, search, invoke } = vi.hoisted(() => ({
  events: new Map<string, Set<Handler>>(),
  search: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock('@/dstu/api', () => ({ search }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: Handler) => {
    const listeners = events.get(name) ?? new Set<Handler>();
    listeners.add(handler);
    events.set(name, listeners);
    return () => listeners.delete(handler);
  },
}));

const files = (name: string) => ({ ok: true, value: [{ id: 'note_1', type: 'note', name, path: '/study/note_1' }] });
const worker = { sessionId: 'sess_worker', sessionTitle: '笔记', messageId: 'm_worker', snippet: '笔记' };
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
const emit = (name: string, payload: unknown) => events.get(name)?.forEach(listener => listener({ payload }));

beforeEach(() => {
  vi.useFakeTimers();
  search.mockReset().mockResolvedValue(files('笔记'));
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === 'chat_v2_search_content') return [worker];
    if (cmd === 'chat_v2_get_session') return {
      id: worker.sessionId, mode: 'chat', metadata: { workshopId: 'space_1', parentSessionId: 'sess_parent' },
    };
    if (cmd === 'list_anki_library_cards') return { items: [{ id: 'card_1', front: '笔记 card' }] };
    return [];
  });
  useSidebarFilterPrefs.getState().setShowSubagentSessions(false);
});

afterEach(() => {
  cleanup();
  events.clear();
  vi.useRealTimers();
});

describe('resource search invalidation', () => {
  it('keeps the global and sidebar visibility rules distinct for the same query', async () => {
    const { result, rerender } = renderHook((scope: 'all' | 'sessions') => useResourceSearch('笔记', true, scope),
      { initialProps: 'all' as 'all' | 'sessions' });
    await tick();
    expect(result.current.sessionResults[0]?.sessionId).toBe(worker.sessionId);
    rerender('sessions');
    expect(result.current.sessionResults).toEqual([]);
    await tick();
    expect(result.current.sessionResults).toEqual([]);
    act(() => useSidebarFilterPrefs.getState().setShowSubagentSessions(true));
    await tick();
    expect(result.current.sessionResults[0]?.sessionId).toBe(worker.sessionId);
    act(() => useSidebarFilterPrefs.getState().setShowSubagentSessions(false));
    expect(result.current.sessionResults).toEqual([]);
    await tick();
    expect(result.current.sessionResults).toEqual([]);
    rerender('all');
    await tick();
    expect(result.current.sessionResults[0]?.sessionId).toBe(worker.sessionId);
  });

  it('does not apply sidebar preferences to untitled global results or rerun global search on toggle', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_list_sessions') return [{ id: 'agent_legacy' }];
      if (cmd === 'chat_v2_get_session') return { id: 'agent_legacy', mode: 'subagent' };
      return [];
    });
    const { result } = renderHook(() => useResourceSearch('Untitled', true));
    await tick();
    expect(result.current.sessionResults[0]?.sessionId).toBe('agent_legacy');
    const count = invoke.mock.calls.length;
    act(() => useSidebarFilterPrefs.getState().setShowSubagentSessions(true));
    expect(result.current.loading).toBe(false);
    await tick();
    expect(invoke).toHaveBeenCalledTimes(count);
  });

  it('withdraws only affected sections and coalesces simultaneous native edits', async () => {
    const { result } = renderHook(() => useResourceSearch('笔记', true));
    await tick();
    const { sessionResults, flashcardResults } = result.current;
    expect(result.current.fileResults[0].name).toBe('笔记');
    search.mockResolvedValue(files('笔记 renamed'));
    act(() => emit('dstu:change', { type: 'updated', path: '/study/note_1' }));
    expect(result.current.fileResults).toEqual([]);
    expect(result.current.sessionResults).toBe(sessionResults);
    expect(result.current.flashcardResults).toBe(flashcardResults);
    await tick();
    expect(result.current.fileResults[0].name).toBe('笔记 renamed');
    act(() => {
      emit('fsrs://changed', { action: 'cards_persisted' });
      emitDstuFolderChange({ kind: 'folder-renamed', folderId: 'study' });
      emit('dstu:change', { type: 'moved' });
    });
    expect(result.current.fileResults).toEqual([]);
    expect(result.current.flashcardResults).toEqual([]);
    expect(result.current.sessionResults).toBe(sessionResults);
    await tick();
    expect(search).toHaveBeenCalledTimes(3);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'list_anki_library_cards')).toHaveLength(2);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'chat_v2_search_content')).toHaveLength(1);
  });

  it('rejects an older workspace response across clear, retype, folder mutation and unmount', async () => {
    let resolveOld!: (value: ReturnType<typeof files>) => void;
    search.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const { result, rerender, unmount } = renderHook((q: string) => useResourceSearch(q, !!q, 'files'),
      { initialProps: '笔记' });
    await tick();
    rerender('');
    rerender('笔记');
    await tick();
    await act(async () => { resolveOld(files('old workspace')); });
    expect(result.current.fileResults[0].name).toBe('笔记');
    search.mockResolvedValue({ ok: true, value: [] });
    act(() => emitDstuFolderChange({ kind: 'folder-deleted', folderId: 'study' }));
    expect(result.current.fileResults).toEqual([]);
    await tick();
    expect(result.current.fileResults).toEqual([]);
    unmount();
    await tick();
    expect(events.get('dstu:change')?.size).toBe(0);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it('withdraws a reread between rebuild start and the actual index purge', async () => {
    const { result } = renderHook(() => useResourceSearch('笔记', true));
    await tick();
    act(() => emit('vfs-index-progress', { type: 'started', resourceId: 'res_1' }));
    // Vector cleanup can outlast the debounce, so SQL still returns the old snippet.
    await tick();
    expect(result.current.fileResults).toHaveLength(1);
    search.mockResolvedValue({ ok: true, value: [] });
    act(() => emit('vfs-index-progress', { type: 'index_cleared', resourceId: 'res_1' }));
    expect(result.current.fileResults).toEqual([]);
    expect(result.current.sessionResults).toHaveLength(1);
    expect(result.current.flashcardResults).toHaveLength(1);
    await tick();
    expect(result.current.fileResults).toEqual([]);
  });

  it.each([
    ['started', 'embedding_progress', 'completed'],
    ['agent_rebuild_started', 'agent_rebuild_progress', 'agent_rebuild_failed'],
  ])('withdraws outdated segments on %s before a long embedding call', async (start, progress, end) => {
    const { result } = renderHook(() => useResourceSearch('笔记', true, 'files'));
    await tick();
    expect(result.current.fileResults).toHaveLength(1);
    search.mockResolvedValue({ ok: true, value: [] });
    act(() => emit('vfs-index-progress', { type: start }));
    expect(result.current.fileResults).toEqual([]);
    await tick();
    act(() => emit('vfs-index-progress', { type: progress, progress: 100 }));
    await tick();
    expect(search).toHaveBeenCalledTimes(2);
    search.mockResolvedValue(files('笔记 / available'));
    act(() => emit('vfs-index-progress', { type: end }));
    await tick();
    expect(result.current.fileResults[0].name).toBe('笔记 / available');
    expect(search).toHaveBeenCalledTimes(3);
  });
});

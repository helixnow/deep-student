import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionLifecycle, type UseSessionLifecycleDeps } from '@/features/chat/pages/useSessionLifecycle';
import { retainSessionListStore, useSessionListStore } from '@/features/chat/stores/sessionListStore';
import type { ChatSession } from '@/features/chat/types/session';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useSuperAgentEnabledStore } from '@/stores/superAgentEnabledStore';

const {
  createSessionWithDefaultsMock,
  invokeMock,
  sessionManagerGetMock,
  sessionManagerGetCurrentSessionIdMock,
  sessionManagerHasMock,
  sessionManagerPeekMock,
} = vi.hoisted(() => ({
  createSessionWithDefaultsMock: vi.fn(),
  invokeMock: vi.fn(),
  sessionManagerGetMock: vi.fn(),
  sessionManagerGetCurrentSessionIdMock: vi.fn<() => string | null>(() => null),
  sessionManagerHasMock: vi.fn<(id: string) => boolean>(() => false),
  sessionManagerPeekMock: vi.fn(),
}));

vi.mock('@/features/chat/core/session/createSessionWithDefaults', () => ({
  createSessionWithDefaults: createSessionWithDefaultsMock,
}));

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    get: sessionManagerGetMock,
    getCurrentSessionId: sessionManagerGetCurrentSessionIdMock,
    has: sessionManagerHasMock,
    peek: sessionManagerPeekMock,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}));

vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: {
    readFileAsBytes: vi.fn(),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

function buildDraftSession(id: string, groupId?: string): ChatSession {
  const scope = groupId ? `chat:group:${groupId}` : 'chat:ungrouped';

  return {
    id,
    mode: 'chat',
    title: null,
    metadata: {
      chatV2Draft: {
        hidden: true,
        scope,
        version: 1,
      },
    },
    groupId,
    persistStatus: 'active',
    createdAt: '2026-04-27T00:00:00.000Z',
    updatedAt: '2026-04-27T00:00:00.000Z',
  };
}

function cacheEmptyComposer(session: Pick<ChatSession, 'id' | 'metadata'>) {
  const state = {
    sessionMetadata: session.metadata ?? null,
    inputValue: '',
    attachments: [],
    pendingContextRefs: [],
    unsentDrafts: [],
  };
  const store = { getState: () => state };
  const lookup = (id: string) => id === session.id ? store : undefined;
  sessionManagerGetMock.mockImplementation(lookup);
  sessionManagerPeekMock.mockImplementation(lookup);
  sessionManagerHasMock.mockImplementation((id) => id === session.id);
}

function createStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

function createDeps(overrides: Partial<UseSessionLifecycleDeps> = {}): UseSessionLifecycleDeps {
  const sessionsRef = { current: [] as ChatSession[] };
  return {
    currentSessionId: null,
    setSessions: vi.fn(),
    setCurrentSessionId: vi.fn(),
    setIsLoading: vi.fn(),
    setTotalSessionCount: vi.fn(),
    setUngroupedSessionCount: vi.fn(),
    setIsInitialLoading: vi.fn(),
    sessionsRef,
    t: ((key: string, fallback?: string) => fallback ?? key) as UseSessionLifecycleDeps['t'],
    LAST_SESSION_KEY: 'chat-v2-last-session-id',
    ...overrides,
  };
}

describe('useSessionLifecycle hidden draft creation', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createStorage(),
      configurable: true,
    });
    createSessionWithDefaultsMock.mockReset();
    invokeMock.mockReset();
    sessionManagerGetMock.mockReset();
    sessionManagerGetCurrentSessionIdMock.mockReset().mockReturnValue(null);
    sessionManagerHasMock.mockReset().mockReturnValue(false);
    sessionManagerPeekMock.mockReset();
    useSessionListStore.getState().setSnapshot([], false);
  });

  it.each(['active', 'unmount', 'after-frame', 'switch', 'return', 'replace', 'other-focus'])(
    'owns both draft focus attempts across %s', async action => {
      vi.useFakeTimers();
      const epoch = { current: 0 };
      const deps = createDeps({ selectionEpochRef: epoch });
      const hook = renderHook((id: string) => useSessionLifecycle({ ...deps, currentSessionId: id }), {
        initialProps: 'initial',
      });
      const observed: unknown[] = [];
      const listen = (event: Event) => observed.push((event as CustomEvent).detail);
      window.addEventListener('CHAT_V2_FOCUS_INPUT', listen);
      const frame = vi.spyOn(window, 'requestAnimationFrame');
      const timer = vi.spyOn(window, 'setTimeout');
      const cancel = vi.spyOn(window, 'cancelAnimationFrame');
      const clear = vi.spyOn(window, 'clearTimeout');
      const button = document.body.appendChild(document.createElement('button'));
      const create = async (id: string) => {
        createSessionWithDefaultsMock.mockResolvedValueOnce(buildDraftSession(id, id));
        await act(async () => { await hook.result.current.createSession(id); });
        expect(deps.setCurrentSessionId).toHaveBeenLastCalledWith(id);
        sessionManagerGetCurrentSessionIdMock.mockReturnValue(id);
        hook.rerender(id);
      };
      try {
        await create('first');
        const frameId = frame.mock.results.at(-1)?.value;
        const timerId = timer.mock.results[timer.mock.calls.findIndex(([, ms]) => ms === 120)]?.value;
        expect(frameId).toBeDefined();
        expect(timerId).toBeDefined();
        if (action === 'after-frame' || action === 'other-focus') act(() => { vi.advanceTimersByTime(32); });
        if (action === 'other-focus') button.focus();
        if (action === 'unmount' || action === 'after-frame') hook.unmount();
        if (action === 'return') epoch.current += 2;
        if (action === 'switch') {
          hook.rerender('second');
          hook.rerender('first');
        }
        if (action === 'replace') await create('second');
        if (['unmount', 'after-frame', 'switch', 'replace'].includes(action)) {
          expect(cancel).toHaveBeenCalledWith(frameId);
          expect(clear).toHaveBeenCalledWith(timerId);
        }
        act(() => { vi.advanceTimersByTime(200); });
        const first = { sessionId: 'first', immediate: true };
        const second = { sessionId: 'second', immediate: true };
        if (action === 'active') expect(observed).toEqual([first, first]);
        else if (action === 'replace') expect(observed).toEqual([second, second]);
        else if (action === 'after-frame' || action === 'other-focus') expect(observed).toEqual([first]);
        else expect(observed).toEqual([]);
      } finally {
        hook.unmount();
        button.remove();
        window.removeEventListener('CHAT_V2_FOCUS_INPUT', listen);
        frame.mockRestore();
        timer.mockRestore();
        cancel.mockRestore();
        clear.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('does not create another session while the current session is a hidden draft', async () => {
    const deps = createDeps({ currentSessionId: 'sess_draft_1' });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;

    cacheEmptyComposer(buildDraftSession('sess_draft_1'));

    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }

    render(<Harness />);

    await act(async () => {
      await api!.createSession();
    });

    expect(sessionManagerPeekMock).toHaveBeenCalledWith('sess_draft_1');
    expect(sessionManagerGetMock).not.toHaveBeenCalled();
    expect(createSessionWithDefaultsMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith('chat_v2_get_session', expect.anything());
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
  });

  it('creates a hidden draft when the current session is already a normal session', async () => {
    const nextDraft = buildDraftSession('sess_draft_next');
    const deps = createDeps({ currentSessionId: 'sess_normal_1' });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;

    cacheEmptyComposer({ id: 'sess_normal_1' });
    createSessionWithDefaultsMock.mockResolvedValueOnce(nextDraft);

    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }

    render(<Harness />);

    await act(async () => {
      await api!.createSession();
    });

    expect(createSessionWithDefaultsMock).toHaveBeenCalledTimes(1);
    expect(deps.setCurrentSessionId).toHaveBeenCalledWith('sess_draft_next');
  });

  it('creates a group-scoped draft when the current hidden draft belongs to another scope', async () => {
    const nextDraft = buildDraftSession('sess_group_draft', 'group-114');
    const deps = createDeps({ currentSessionId: 'sess_ungrouped_draft' });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;

    cacheEmptyComposer(buildDraftSession('sess_ungrouped_draft'));
    createSessionWithDefaultsMock.mockResolvedValueOnce(nextDraft);

    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }

    render(<Harness />);

    await act(async () => {
      await api!.createSession('group-114');
    });

    expect(createSessionWithDefaultsMock).toHaveBeenCalledWith(expect.objectContaining({
      groupId: 'group-114',
      metadata: expect.objectContaining({
        chatV2Draft: expect.objectContaining({
          hidden: true,
          scope: 'chat:group:group-114',
        }),
      }),
    }));
    expect(deps.setCurrentSessionId).toHaveBeenCalledWith('sess_group_draft');
  });

  it('shares sidebar/page initial queries and keeps draft startup plus counts independent', async () => {
    let resolveRows!: (rows: ChatSession[]) => void;
    const rowsPromise = new Promise<ChatSession[]>((resolve) => { resolveRows = resolve; });
    const row: ChatSession = {
      id: 'sess_existing', mode: 'chat', title: 'Existing',
      persistStatus: 'active', createdAt: '2026-09-20', updatedAt: '2026-09-20',
      metadata: { workspaceId: 'workspace-1', branchedFrom: { sessionId: 'source' } },
    };
    invokeMock.mockImplementation((command: string, args: { groupId?: string }) => {
      if (command === 'chat_v2_list_sessions') return args.groupId === '*' ? Promise.resolve([]) : rowsPromise;
      if (command === 'chat_v2_list_groups') return Promise.resolve([]);
      if (command === 'chat_v2_count_sessions') return Promise.resolve(args.groupId === '' ? 7 : 11);
      return Promise.resolve(null);
    });
    useSessionListStore.setState({ isLoaded: false });
    createSessionWithDefaultsMock.mockResolvedValueOnce(buildDraftSession('sess_shared_draft'));
    const releaseSidebar = retainSessionListStore();
    const deps = createDeps({ setSessions: useSessionListStore.getState().setSessions });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;
    let renders = 0;
    function Harness() {
      useSessionListStore((state) => state.sessions);
      renders += 1;
      api = useSessionLifecycle(deps);
      return null;
    }
    const { unmount } = render(<Harness />);
    try {
      await act(async () => {
        const pageLoad = api!.loadSessions();
        expect(invokeMock.mock.calls.filter(([command]) => command === 'chat_v2_list_sessions')).toHaveLength(2);
        resolveRows([row]);
        await pageLoad;
      });
      expect(invokeMock.mock.calls.filter(([command]) => command === 'chat_v2_list_sessions')).toHaveLength(2);
      expect(deps.setTotalSessionCount).toHaveBeenCalledWith(11);
      expect(deps.setUngroupedSessionCount).toHaveBeenCalledWith(7);
      expect(deps.setCurrentSessionId).toHaveBeenCalledWith('sess_shared_draft');
      expect(useSessionListStore.getState().sessions[0].metadata).toEqual(row.metadata);
      const before = renders;
      await act(async () => { await useSessionListStore.getState().refresh(); });
      expect(renders).toBe(before);
    } finally {
      unmount();
      releaseSidebar();
    }
  });


  it('ignores the slow startup count after an ungrouped count refresh has finished', async () => {
    let finishStartup!: (count: number) => void;
    const startup = new Promise<number>((resolve) => { finishStartup = resolve; });
    const ungrouped = vi.fn().mockReturnValueOnce(startup).mockResolvedValueOnce(4);
    invokeMock.mockImplementation((command: string, args: { groupId?: string }) => {
      if (command === 'chat_v2_count_sessions') return args.groupId === '' ? ungrouped() : Promise.resolve(11);
      return Promise.resolve([]);
    });
    createSessionWithDefaultsMock.mockResolvedValueOnce(buildDraftSession('sess_count_draft'));
    const deps = createDeps();
    const { result } = renderHook(() => useSessionLifecycle(deps));
    await act(async () => {
      const loading = result.current.loadSessions();
      await result.current.loadUngroupedCount();
      expect(deps.setUngroupedSessionCount).toHaveBeenCalledWith(4);
      finishStartup(7);
      await loading;
    });
    expect(ungrouped).toHaveBeenCalledTimes(2);
    expect(deps.setUngroupedSessionCount).toHaveBeenCalledTimes(1);
    expect(deps.setTotalSessionCount).toHaveBeenCalledWith(11);
  });

  it('reports an initial list failure and leaves the shared list retryable', async () => {
    vi.mocked(showGlobalNotification).mockClear();
    invokeMock.mockImplementation((command: string) => command === 'chat_v2_list_sessions'
      ? Promise.reject(new Error('offline')) : Promise.resolve(command === 'chat_v2_list_groups' ? [] : 0));
    useSessionListStore.setState({ isLoaded: false });
    createSessionWithDefaultsMock.mockResolvedValueOnce(buildDraftSession('sess_failed_list_draft'));
    const deps = createDeps({ setSessions: useSessionListStore.getState().setSessions });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;
    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }
    render(<Harness />);
    await act(async () => { await api!.loadSessions(); });
    expect(showGlobalNotification).toHaveBeenCalledWith('error', 'page.loadSessionsFailed');
    expect(useSessionListStore.getState().isLoaded).toBe(false);
    expect(deps.setIsInitialLoading).toHaveBeenCalledWith(false);
  });

});

describe('useSessionLifecycle deleting the Super-agent session', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createStorage(),
      configurable: true,
    });
    invokeMock.mockReset();
    useSuperAgentEnabledStore.setState({ enabled: true, sessionId: 'sess_super', synced: true });
  });

  it('switches to the replacement Super-agent session the backend created', async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === 'super_session_get_state') {
        return Promise.resolve({ enabled: true, sessionId: 'sess_super_new', workspaceId: 'ws_2', pendingInbox: 0 });
      }
      return Promise.resolve(command === 'chat_v2_count_sessions' ? 0 : null);
    });
    const sessionsRef = { current: [{ id: 'sess_super' }, { id: 'sess_other' }] as ChatSession[] };
    const deps = createDeps({ currentSessionId: 'sess_super', sessionsRef });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;
    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }
    render(<Harness />);

    await act(async () => { await api!.deleteSession('sess_super'); });

    expect(invokeMock).toHaveBeenCalledWith('chat_v2_delete_session', { sessionId: 'sess_super' });
    const updater = vi.mocked(deps.setCurrentSessionId).mock.calls.at(-1)?.[0] as (prev: string | null) => string | null;
    expect(typeof updater).toBe('function');
    expect(updater('sess_super')).toBe('sess_super_new');
    // 不在 Super 会话上时保持当前会话
    expect(updater('sess_other')).toBe('sess_other');
    expect(useSuperAgentEnabledStore.getState().sessionId).toBe('sess_super_new');
  });

  it('keeps the regular fallback when deleting a normal session', async () => {
    invokeMock.mockImplementation((command: string) => Promise.resolve(command === 'chat_v2_count_sessions' ? 0 : null));
    const sessionsRef = { current: [{ id: 'sess_a' }, { id: 'sess_b' }] as ChatSession[] };
    const deps = createDeps({ currentSessionId: 'sess_a', sessionsRef });
    let api: ReturnType<typeof useSessionLifecycle> | null = null;
    function Harness() {
      api = useSessionLifecycle(deps);
      return null;
    }
    render(<Harness />);

    await act(async () => { await api!.deleteSession('sess_a'); });

    expect(invokeMock).not.toHaveBeenCalledWith('super_session_get_state');
    const updater = vi.mocked(deps.setCurrentSessionId).mock.calls.at(-1)?.[0] as (prev: string | null) => string | null;
    expect(updater('sess_a')).toBe('sess_b');
  });
});

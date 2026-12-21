import { act, renderHook } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { MouseEvent } from 'react';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { useSessionListStore, __resetSessionListStoreForTests } from '@/features/chat/stores/sessionListStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionEdit } from '@/features/chat/pages/useSessionEdit';
import { groupCache } from '@/features/chat/core/store/groupCache';
import type { UseSessionEditDeps } from '@/features/chat/pages/useSessionEdit';

const { setStateMock, getMock, getStateMock } = vi.hoisted(() => ({
  setStateMock: vi.fn(),
  getMock: vi.fn(),
  getStateMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    get: getMock,
  },
}));

function createDeps(overrides: Partial<UseSessionEditDeps> = {}): UseSessionEditDeps {
  return {
    resetDeleteConfirmation: vi.fn(),
    currentSessionId: null,
    setCurrentSessionId: vi.fn(),
    setEditingSessionId: vi.fn(),
    setEditingTitle: vi.fn(),
    setRenamingSessionId: vi.fn(),
    setRenameError: vi.fn(),
    setSessions: vi.fn(),
    setGroupEditorOpen: vi.fn(),
    setEditingGroup: vi.fn(),
    setGroupEditorAutoFocusField: vi.fn(),
    setViewMode: vi.fn(),
    setSessionSheetOpen: vi.fn(),
    setPendingArchiveGroup: vi.fn(),
    setGroupPinnedIds: vi.fn(),
    setMobileResourcePanelOpen: vi.fn(),
    editingTitle: '',
    editingGroup: null,
    pendingArchiveGroup: null,
    sessionsRef: { current: [] },
    groupPickerAddRef: { current: null },
    t: ((key: string) => key) as UseSessionEditDeps['t'],
    updateGroup: vi.fn(),
    createGroup: vi.fn(),
    archiveGroup: vi.fn(),
    reorderGroups: vi.fn(),
    loadUngroupedCount: vi.fn(),
    getOrCreateHiddenDraftSession: vi.fn(),
    visibleGroups: [],
    groupDragDisabled: false,
    ...overrides,
  };
}

describe('useSessionEdit groupDefaultRuntimeRootIdSnapshot', () => {
  beforeEach(() => {
    setStateMock.mockReset();
    getMock.mockReset();
    getStateMock.mockReset();
    groupCache.clear();

    getStateMock.mockReturnValue({
      sessionMetadata: {
        groupSystemPromptSnapshot: 'old prompt',
        groupDefaultRuntimeRootIdSnapshot: 'authorized_old_root',
        keep: true,
      },
    });
    getMock.mockReturnValue({
      getState: getStateMock,
      setState: setStateMock,
    });
  });

  it('updates runtime root snapshot when moving to a group with defaultRuntimeRootId', () => {
    groupCache.set('group-new', {
      id: 'group-new',
      name: 'New',
      systemPrompt: 'new prompt',
      defaultSkillIds: [],
      pinnedResourceIds: [],
      defaultRuntimeRootId: 'authorized_new_root',
      sortOrder: 0,
      persistStatus: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const { result } = renderHook(() => useSessionEdit(createDeps()));

    act(() => {
      result.current.applySessionGroupUpdate('sess_1', 'group-new');
    });

    expect(setStateMock).toHaveBeenCalledWith({
      groupId: 'group-new',
      sessionMetadata: {
        keep: true,
        groupSystemPromptSnapshot: 'new prompt',
        groupDefaultRuntimeRootIdSnapshot: 'authorized_new_root',
      },
    });
  });

  it('clears stale runtime root snapshot when target group has no binding', () => {
    groupCache.set('group-plain', {
      id: 'group-plain',
      name: 'Plain',
      defaultSkillIds: [],
      pinnedResourceIds: [],
      defaultRuntimeRootId: null,
      sortOrder: 0,
      persistStatus: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    const { result } = renderHook(() => useSessionEdit(createDeps()));

    act(() => {
      result.current.applySessionGroupUpdate('sess_1', 'group-plain');
    });

    expect(setStateMock).toHaveBeenCalledWith({
      groupId: 'group-plain',
      sessionMetadata: {
        keep: true,
      },
    });
  });

  it('clears both snapshots when moving to ungrouped', () => {
    const { result } = renderHook(() => useSessionEdit(createDeps()));

    act(() => {
      result.current.applySessionGroupUpdate('sess_1', null);
    });

    expect(setStateMock).toHaveBeenCalledWith({
      groupId: null,
      sessionMetadata: {
        keep: true,
      },
    });
  });
});

describe('useSessionEdit concurrent edits and archive', () => {
  const session = (id: string) => ({
    id, title: id, mode: 'chat', createdAt: '2026-11-01', updatedAt: '2026-11-01',
  });
  const event = { stopPropagation: vi.fn() } as unknown as MouseEvent;
  const ipc = vi.mocked(invoke);
  beforeEach(() => {
    __resetSessionListStoreForTests();
    ipc.mockReset();
    getMock.mockReset();
  });

  it.each([true, false])('a delayed rename (success=%s) leaves the next editor untouched', async (success) => {
    let finish!: () => void;
    ipc.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => success ? resolve(null) : reject(new Error('offline'));
    }));
    const deps = createDeps({ editingTitle: 'new A', sessionsRef: { current: [session('a'), session('b')] } });
    const { result } = renderHook(() => useSessionEdit(deps));
    act(() => result.current.startEditSession(session('a'), event));
    const save = result.current.saveSessionTitle('a');
    act(() => result.current.startEditSession(session('b'), event));
    deps.setEditingTitle('unsaved B');
    finish();
    await save;
    expect(deps.setEditingSessionId).toHaveBeenLastCalledWith('b');
    expect(deps.setEditingTitle).toHaveBeenLastCalledWith('unsaved B');
    expect(deps.setRenameError).toHaveBeenLastCalledWith(null);
  });

  it('coalesces double archive and never selects a hidden worker or replaces a later selection', async () => {
    let finish!: () => void;
    ipc.mockImplementation(() => new Promise((resolve) => { finish = () => resolve(null); }));
    const rows = [session('a'), session('subagent_worker'), session('b')];
    const store = useSessionListStore.getState();
    store.setSnapshot(rows);
    const deps = createDeps({ currentSessionId: 'a', sessionsRef: { current: rows }, setSessions: store.setSessions });
    const { result, rerender } = renderHook((currentSessionId: string) => useSessionEdit({ ...deps, currentSessionId }), {
      initialProps: 'a',
    });
    const first = result.current.archiveSession('a');
    const second = result.current.archiveSession('a');
    expect(ipc).toHaveBeenCalledTimes(1);
    rerender('b');
    finish();
    await Promise.all([first, second]);
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
    expect(useSessionListStore.getState().sessions.map((s) => s.id)).toEqual(['subagent_worker', 'b']);
  });

  it('skips a hidden worker when picking an archive replacement', async () => {
    const rows = [session('a'), session('subagent_worker'), session('b')];
    const store = useSessionListStore.getState();
    store.setSnapshot(rows);
    const deps = createDeps({ currentSessionId: 'a', sessionsRef: { current: rows }, setSessions: store.setSessions });
    const { result } = renderHook(() => useSessionEdit(deps));
    await result.current.archiveSession('a');
    expect(deps.setCurrentSessionId).toHaveBeenCalledWith('b');
  });

  it('keeps the active subject when archiving the last conversation in that space', async () => {
    const rows = [{ ...session('a'), groupId: 'math' }, { ...session('b'), groupId: 'art' }];
    const store = useSessionListStore.getState();
    store.setSnapshot(rows);
    useStudySpaceStore.getState().setActiveSpace('math');
    const draft = vi.fn().mockResolvedValue(session('math_draft'));
    const deps = createDeps({ currentSessionId: 'a', sessionsRef: { current: rows }, setSessions: store.setSessions,
      getOrCreateHiddenDraftSession: draft });
    try {
      const { result } = renderHook(() => useSessionEdit(deps));
      await result.current.archiveSession('a');
      expect(draft).toHaveBeenCalledWith('math');
      expect(deps.setCurrentSessionId).toHaveBeenCalledWith('math_draft');
    } finally {
      useStudySpaceStore.getState().resetForTests();
    }
  });

  it('opens a draft in the new space if the space changed while archiving the last chat', async () => {
    const rows = [{ ...session('a'), groupId: 'math' }];
    const store = useSessionListStore.getState();
    store.setSnapshot(rows);
    useStudySpaceStore.getState().setActiveSpace('math');
    let finish!: () => void;
    const draft = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(session('math_draft'));
    })).mockResolvedValueOnce(session('art_draft'));
    const deps = createDeps({
      currentSessionId: 'a', sessionsRef: { current: rows }, setSessions: store.setSessions,
      getOrCreateHiddenDraftSession: draft,
    });
    try {
      const { result } = renderHook(() => useSessionEdit(deps));
      const pending = result.current.archiveSession('a');
      await Promise.resolve();
      expect(draft).toHaveBeenCalledWith('math');
      useStudySpaceStore.getState().setActiveSpace('art');
      finish();
      await pending;
      expect(draft).toHaveBeenLastCalledWith('art');
      expect(deps.setCurrentSessionId).toHaveBeenCalledExactlyOnceWith('art_draft');
    } finally {
      useStudySpaceStore.getState().resetForTests();
    }
  });

  it('does not clear a newly created chat when the replacement draft arrives late', async () => {
    const rows = [session('a')];
    const store = useSessionListStore.getState();
    store.setSnapshot(rows);
    let finish!: () => void;
    const deps = createDeps({ currentSessionId: 'a', sessionsRef: { current: rows }, setSessions: store.setSessions,
      getOrCreateHiddenDraftSession: () => new Promise((resolve) => { finish = () => resolve(session('draft')); }),
    });
    const { result, rerender } = renderHook((currentSessionId: string) => useSessionEdit({ ...deps, currentSessionId }), {
      initialProps: 'a',
    });
    const pending = result.current.archiveSession('a');
    await Promise.resolve();
    store.setSnapshot([session('new')]);
    rerender('new');
    finish();
    await pending;
    expect(useSessionListStore.getState().sessions.map((s) => s.id)).toEqual(['new']);
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
  });

  it('does not interrupt a new chat request before the new chat renders', async () => {
    const current = session('old');
    const store = useSessionListStore.getState();
    store.setSnapshot([current]);
    const selectionEpochRef = { current: 0 };
    let finish!: () => void;
    const deps = createDeps({
      currentSessionId: current.id, selectionEpochRef, setSessions: store.setSessions,
      getOrCreateHiddenDraftSession: () => new Promise(resolve => { finish = () => resolve(session('draft')); }),
    });
    const { result } = renderHook(() => useSessionEdit(deps));
    const pending = result.current.archiveSession(current.id);
    await Promise.resolve();
    selectionEpochRef.current++;
    finish();
    await pending;
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
    expect(useSessionListStore.getState().sessions).toEqual([]);
  });

  it('serializes moves per session, allowing unrelated chats through while the first move is pending', async () => {
    let finish!: () => void;
    ipc.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(null); }));
    const deps = createDeps();
    const { result } = renderHook(() => useSessionEdit(deps));
    const first = result.current.moveSessionToGroup('a', 'one');
    const second = result.current.moveSessionToGroup('a', 'two');
    await result.current.moveSessionToGroup('b', 'three');
    expect(ipc.mock.calls.map(([, args]) => args)).toEqual([
      { sessionId: 'a', groupId: 'one' }, { sessionId: 'b', groupId: 'three' },
    ]);
    finish();
    await Promise.all([first, second]);
    expect(ipc).toHaveBeenLastCalledWith('chat_v2_move_session_to_group', { sessionId: 'a', groupId: 'two' });
  });
});

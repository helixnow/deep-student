/**
 * FilesAppWindow 测试（P8）
 *
 * - 双击/回车资源（LearningHubSidebar onOpenApp 回调）→ workbenchBus.launch
 *   （reason='files'，typeId 按映射表，instanceKey=resourceId）
 * - 不可开窗类型（'all'）不 launch
 * - 挂载时设置窗口标题
 */
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResourceListItem } from '@/features/learning-hub/types';
import { addTypedEventListener } from '@/events';
import {
  clearPendingNotesFindQueriesForTests, consumeNotesFindRequest, NOTES_FIND_QUERY_EVENT, type NotesFindQuery,
} from '@/events/notesFindQuery';

const sidebarProps: Array<Record<string, unknown>> = [];
const requestWorkspaceResource = vi.hoisted(() =>
  vi.fn<typeof import('../../notes/workspaceRegistry').requestWorkspaceResource>(async () => 'win_notes'));
const finderMocks = vi.hoisted(() => {
  const state = {
    currentPath: { viewKind: 'folder' as const, folderId: null as string | null, breadcrumbs: [], typeFilter: null },
    items: [] as Array<{ id: string }>,
    selectedIds: new Set<string>(),
    error: null as string | null,
    history: [] as unknown[],
    historyIndex: 0,
    searchQuery: '',
    viewMode: 'grid' as const,
    sortBy: 'updatedAt' as const,
    sortOrder: 'desc' as const,
  };
  return {
    state,
    enterFolder: vi.fn(async (folderId: string) => {
      state.currentPath = { ...state.currentPath, viewKind: 'folder', folderId };
      state.items = [];
    }),
    setCurrentPathWithoutHistory: vi.fn(async (folderId: string | null) => {
      state.currentPath = { ...state.currentPath, viewKind: 'folder', folderId };
      state.items = [];
    }),
    loadItems: vi.fn(async () => {
      state.items = [{ id: `loaded:${state.currentPath.folderId ?? 'root'}` }];
    }),
    setSelectedIds: vi.fn((ids: Set<string>) => {
      state.selectedIds = ids;
    }),
  };
});

vi.mock('../../notes/workspaceRegistry', () => ({ requestWorkspaceResource }));
vi.mock('@/dstu/api/pathApi', () => ({
  pathApi: {
    getResourceLocation: vi.fn(async () => ({ folderId: null })),
  },
}));
vi.mock('@/features/learning-hub/stores/finderStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/learning-hub/stores/finderStore')>();
  const getState = () => ({
    ...finderMocks.state,
    enterFolder: finderMocks.enterFolder,
    setCurrentPathWithoutHistory: finderMocks.setCurrentPathWithoutHistory,
    loadItems: finderMocks.loadItems,
    setSelectedIds: finderMocks.setSelectedIds,
  });
  const mockUseFinderStore = Object.assign(
    (selector?: (s: ReturnType<typeof getState>) => unknown) =>
      selector ? selector(getState()) : getState(),
    { getState },
  );
  return {
    ...actual,
    useFinderStore: mockUseFinderStore,
  };
});

// LearningHubSidebar 引用链很重（Tauri 插件/DSTU 适配器），单测只验证接线
vi.mock('@/features/learning-hub', () => ({
  LearningHubSidebar: (props: Record<string, unknown>) => {
    sidebarProps.push(props);
    return <div data-testid="learning-hub-sidebar" />;
  },
}));

import FilesAppWindow, { launchResourceItem } from '../FilesAppWindow';
import { handleFilesActivation } from '../filesActivation';
import '../../notes/register';
import { workbenchBus } from '../../../core/workbenchBus';
import { useWindowStore } from '../../../core/windowStore';
import type { AppWindowProps } from '../../../core/types';

function makeItem(overrides: Partial<ResourceListItem> = {}): ResourceListItem {
  return {
    id: 'note_1',
    title: '测试笔记',
    type: 'note',
    previewType: 'markdown',
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeWindowProps(): AppWindowProps {
  return {
    windowId: 'win_files',
    instanceKey: null,
    launchPayload: undefined,
    isActive: true,
    isVisible: true,
    onTitleChange: vi.fn(),
    requestClose: vi.fn(),
  };
}

function resetStore(): void {
  const state = useWindowStore.getState();
  for (const id of Object.keys(state.windows)) {
    state.closeWindow(id);
  }
}

describe('FilesAppWindow', () => {
  beforeEach(() => {
    sidebarProps.length = 0;
    workbenchBus.setEnabled(true);
    requestWorkspaceResource.mockClear();
    finderMocks.state.currentPath = { viewKind: 'folder', folderId: null, breadcrumbs: [], typeFilter: null };
    finderMocks.state.items = [];
    finderMocks.state.selectedIds = new Set();
    finderMocks.state.error = null;
    finderMocks.enterFolder.mockClear();
    finderMocks.setCurrentPathWithoutHistory.mockClear();
    finderMocks.loadItems.mockClear();
    finderMocks.setSelectedIds.mockClear();
    resetStore();
  });

  afterEach(() => {
    cleanup();
    clearPendingNotesFindQueriesForTests();
    workbenchBus.setEnabled(false);
    resetStore();
  });

  it('复用 LearningHubSidebar（fullscreen 模式）并设置标题', () => {
    const props = makeWindowProps();
    render(<FilesAppWindow {...props} />);

    expect(sidebarProps.length).toBeGreaterThan(0);
    const latestSidebarProps = sidebarProps.at(-1)!;
    expect(latestSidebarProps.mode).toBe('fullscreen');
    expect(latestSidebarProps.commandsEnabled).toBe(true);
    expect(latestSidebarProps.onOpenApp).toBeTypeOf('function');
    expect(props.onTitleChange).toHaveBeenCalledWith(expect.any(String));
  });

  it('onOpenApp 回调（双击资源）→ 按类型映射 launch 新窗', () => {
    render(<FilesAppWindow {...makeWindowProps()} />);
    const onOpenApp = sidebarProps[0].onOpenApp as (item: ResourceListItem) => void;

    onOpenApp(makeItem({ id: 'tb_1', type: 'textbook' }));
    onOpenApp(makeItem({ id: 'mm_1', type: 'mindmap' }));

    const windows = Object.values(useWindowStore.getState().windows);
    expect(windows).toHaveLength(2);
    expect(windows.map((w) => `${w.typeId}:${w.instanceKey}`).sort()).toEqual([
      'file-preview:tb_1',
      'notes:null',
    ]);
    expect(requestWorkspaceResource).toHaveBeenCalledWith({ type: 'mindmap', id: 'mm_1' });
  });

  it('连续打开不同知识资源复用单例并请求对应内部标签', () => {
    expect(launchResourceItem({ id: 'note_1', type: 'note' })).toBeTruthy();
    const first = Object.keys(useWindowStore.getState().windows);
    expect(launchResourceItem({ id: 'map_2', type: 'mindmap' })).toBe(first[0]);
    expect(Object.keys(useWindowStore.getState().windows)).toHaveLength(1);
    expect(requestWorkspaceResource).toHaveBeenNthCalledWith(1, { type: 'note', id: 'note_1' });
    expect(requestWorkspaceResource).toHaveBeenNthCalledWith(2, {
      type: 'mindmap',
      id: 'map_2',
    });
  });

  it.each(['onOpenApp', 'onOpenPreview'])('delivers %s body matches only after the note opens', async (entry) => {
    render(<FilesAppWindow {...makeWindowProps()} />);
    const open = sidebarProps.at(-1)![entry] as (item: ResourceListItem) => void;
    let resolve!: (id: string) => void;
    const opening = new Promise<string>(done => { resolve = done; });
    requestWorkspaceResource.mockReturnValueOnce(opening);
    const listener = vi.fn();
    const dispose = addTypedEventListener<NotesFindQuery>(NOTES_FIND_QUERY_EVENT, listener);
    try {
      open(makeItem({ snippetQuery: '  光合作用 ' }));
      expect(consumeNotesFindRequest('note_1')).toBeNull();
      resolve('win_notes');
      await waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      expect(listener.mock.calls[0][0]).toMatchObject({ noteId: 'note_1', query: '光合作用' });
      expect(consumeNotesFindRequest('note_1')).toMatchObject({ query: '光合作用' });
      expect(consumeNotesFindRequest('note_1')).toBeNull();
    } finally {
      dispose();
    }
  });

  it('ignores a late open of the same note, failed opens, title-only hits and mind maps', async () => {
    let resolve!: (id: string) => void;
    const first = new Promise<string>(done => { resolve = done; });
    requestWorkspaceResource.mockReturnValueOnce(first);
    launchResourceItem(makeItem({ snippetQuery: 'old' }));
    launchResourceItem(makeItem({ snippetQuery: 'new' }));
    await waitFor(() => expect(consumeNotesFindRequest('note_1')?.query).toBe('new'));
    resolve('win_notes');
    await first;
    requestWorkspaceResource.mockResolvedValueOnce(null);
    launchResourceItem(makeItem({ id: 'missing', snippetQuery: 'not opened' }));
    launchResourceItem(makeItem({ id: 'title-only' }));
    launchResourceItem(makeItem({ id: 'map', type: 'mindmap', snippetQuery: 'map hit' }));
    await Promise.resolve();
    for (const id of ['note_1', 'missing', 'title-only', 'map']) {
      expect(consumeNotesFindRequest(id)).toBeNull();
    }
  });

  it('waits for the real cold workspace registration and preserves touch reading mode on a warm reopen', async () => {
    const registry = await vi.importActual<typeof import('../../notes/workspaceRegistry')>('../../notes/workspaceRegistry');
    requestWorkspaceResource.mockImplementationOnce(registry.requestWorkspaceResource)
      .mockImplementationOnce(registry.requestWorkspaceResource);
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    let unregister: (() => void) | undefined;
    try {
      render(<FilesAppWindow {...makeWindowProps()} />);
      const open = sidebarProps.at(-1)!.onOpenApp as (item: ResourceListItem) => void;
      open(makeItem({ snippetQuery: 'first' }));
      expect(consumeNotesFindRequest('note_1')).toBeNull();
      const openResource = vi.fn();
      unregister = registry.registerWorkspaceHost('win_notes', { openResource });
      await waitFor(() => expect(consumeNotesFindRequest('note_1')).toMatchObject({ query: 'first', readFirst: true }));
      open(makeItem({ snippetQuery: 'second' }));
      await waitFor(() => expect(consumeNotesFindRequest('note_1')).toMatchObject({ query: 'second', readFirst: true }));
      expect(openResource).toHaveBeenCalledTimes(2);
    } finally {
      unregister?.();
      vi.unstubAllGlobals();
    }
  });

  it('does not queue a find when launch is disabled or the workspace rejects the request', async () => {
    const item = makeItem({ snippetQuery: 'discard' });
    workbenchBus.setEnabled(false);
    expect(launchResourceItem(item)).toBeNull();
    expect(requestWorkspaceResource).not.toHaveBeenCalled();
    workbenchBus.setEnabled(true);
    const failure = new Error('Open failed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      requestWorkspaceResource.mockRejectedValueOnce(failure);
      launchResourceItem(item);
      await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), failure));
      expect(consumeNotesFindRequest(item.id)).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('不可开窗类型不 launch', () => {
    expect(launchResourceItem({ id: 'x', type: 'all' })).toBeNull();
    expect(Object.keys(useWindowStore.getState().windows)).toHaveLength(0);
  });

  it('passes sessionActive={isVisible} while keeping commandsEnabled={isActive} and syncs launchPayload.folderId (DEFECT-6)', async () => {
    const props: AppWindowProps = {
      ...makeWindowProps(),
      isActive: false,
      isVisible: true,
      launchPayload: { folderId: 'fld_space_math' },
    };
    render(<FilesAppWindow {...props} />);

    const latestSidebarProps = sidebarProps.at(-1)!;
    expect(latestSidebarProps.sessionActive).toBe(true);
    expect(latestSidebarProps.commandsEnabled).toBe(false);

    await waitFor(() => {
      expect(finderMocks.enterFolder).toHaveBeenCalledWith('fld_space_math');
      expect(finderMocks.loadItems).toHaveBeenCalledTimes(1);
    });
  });

  it('refreshes items explicitly on handleFilesActivation openFolder and reveal even when unfocused (DEFECT-6)', async () => {
    const openResult = await handleFilesActivation({
      windowId: 'win_files',
      instanceKey: null,
      action: 'openFolder',
      payload: { folderId: 'fld_space_chem' },
    });
    expect(openResult).toEqual({ handled: true, acknowledged: true });
    expect(finderMocks.enterFolder).toHaveBeenCalledWith('fld_space_chem');
    expect(finderMocks.loadItems).toHaveBeenCalledTimes(1);
    expect(finderMocks.state.items).toEqual([{ id: 'loaded:fld_space_chem' }]);

    finderMocks.loadItems.mockClear();
    await handleFilesActivation({
      windowId: 'win_files',
      instanceKey: null,
      action: 'reveal',
      payload: { resourceId: 'res_root_1' },
    });
    expect(finderMocks.setCurrentPathWithoutHistory).toHaveBeenCalledWith(null);
    expect(finderMocks.loadItems).toHaveBeenCalledTimes(1);
    expect(finderMocks.state.items).toEqual([{ id: 'loaded:root' }]);
  });
});

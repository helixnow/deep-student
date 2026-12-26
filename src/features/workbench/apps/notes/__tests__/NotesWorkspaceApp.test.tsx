import React from 'react';
import { registerNoteEditor, unregisterNoteEditor } from '@/shared/notes/noteEditorRegistry';
import type { CrepeEditorApi } from '@/components/crepe/types';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppWindowProps } from '../../../core/types';

const nodes = [
  {
    id: 'note_1', sourceId: 'note_1', path: '/course/note_1', name: '课堂笔记', type: 'note',
    createdAt: 1, updatedAt: 1,
  },
  {
    id: 'mindmap_1', sourceId: 'mindmap_1', path: '/course/mindmap_1', name: '章节导图', type: 'mindmap',
    createdAt: 2, updatedAt: 2,
  },
] as const;

const extraNotes = [
  {
    id: 'note_2', sourceId: 'note_2', path: '/course/note_2', name: '第二笔记', type: 'note',
    createdAt: 3, updatedAt: 3,
  },
  {
    id: 'note_3', sourceId: 'note_3', path: '/course/note_3', name: '第三笔记', type: 'note',
    createdAt: 4, updatedAt: 4,
  },
] as const;

const panelProps: Array<Record<string, unknown>> = [];
const panelMountCounts: Record<string, number> = {};
const mindmapProps: Array<Record<string, unknown>> = [];

const { folderApi, trashApi, search, getContent, listTags, setFavorite } = vi.hoisted(() => ({
  folderApi: {
    listFolders: vi.fn(async () => ({ ok: true, value: [] })),
    createFolder: vi.fn(async () => ({ ok: true, value: { id: 'fld_new' } })),
    renameFolder: vi.fn(async () => ({ ok: true, value: undefined })),
    deleteFolder: vi.fn(async () => ({ ok: true, value: undefined })),
    moveItem: vi.fn(async () => ({ ok: true, value: undefined })),
    moveFolder: vi.fn(async () => ({ ok: true, value: undefined })),
    getFolderTree: vi.fn(async () => ({ ok: true, value: [] })),
  },
  trashApi: {
    listTrash: vi.fn(async () => ({ ok: true, value: [] })),
    restoreItem: vi.fn(async () => ({ ok: true, value: undefined })),
    permanentlyDelete: vi.fn(async () => ({ ok: true, value: undefined })),
    emptyTrash: vi.fn(async () => ({ ok: true, value: 0 })),
  },
  search: vi.fn(async () => ({ ok: true, value: [] })),
  getContent: vi.fn(async () => ({ ok: true, value: '' })),
  listTags: vi.fn(async () => []),
  setFavorite: vi.fn(async () => ({ ok: true, value: undefined })),
}));

const watchState = vi.hoisted(() => ({
  callback: null as ((event: { type: string; path: string; node?: typeof nodes[number] }) => void) | null,
}));

// 重命名后的双链回写是独立模块（有专属单测），这里只验证宿主的触发契约
const { syncWikiLinksAfterNoteRename, showGlobalNotification } = vi.hoisted(() => ({
  syncWikiLinksAfterNoteRename: vi.fn(),
  showGlobalNotification: vi.fn(),
}));

vi.mock('../wikilinkRenameSync', () => ({ syncWikiLinksAfterNoteRename }));

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification }));

vi.mock('@/utils/notesApi', () => ({
  NotesAPI: { listTags },
}));
vi.mock('@/features/notes/noteRelations', () => ({
  NOTE_RELATIONS_CHANGED: 'notes:relations-changed',
  isNoteRelationUsable: () => true,
  noteRelationsService: { list: async () => [], put: vi.fn(), delete: vi.fn(), referenceStatus: vi.fn() },
}));

vi.mock('@/dstu', () => ({
  dstu: {
    list: vi.fn(async () => ({ ok: true, value: nodes })),
    watch: vi.fn((_path: string, callback: typeof watchState.callback) => {
      watchState.callback = callback;
      return () => undefined;
    }),
    rename: vi.fn(async () => ({ ok: true, value: nodes[0] })),
    delete: vi.fn(async () => ({ ok: true, value: undefined })),
    search,
    getContent,
    setFavorite,
  },
  createEmpty: vi.fn(),
  folderApi,
  trashApi,
  updatedAtToVersionToken: (ms: number) => new Date(ms).toISOString(),
}));

const discardNoteDraft = vi.fn(() => true);
const resumeNoteDraft = vi.fn();

vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: function MockUnifiedAppPanel(props: Record<string, unknown>) {
    panelProps.push(props);
    const id = String(props.resourceId);
    React.useEffect(() => {
      panelMountCounts[id] = (panelMountCounts[id] ?? 0) + 1;
      const editor = {
        prepareToClose: () => ({ discard: discardNoteDraft, resume: resumeNoteDraft }),
      } as CrepeEditorApi;
      registerNoteEditor(id, editor, props.hostWindowId as string);
      return () => unregisterNoteEditor(id, editor, props.hostWindowId as string);
    }, [id, props.hostWindowId]);
    return <div data-testid={`note-editor-${id}`} />;
  },
}));

vi.mock('@/features/mindmap/MindMapContentView', () => ({
  MindMapContentView: React.forwardRef((props: Record<string, unknown>, _ref) => {
    mindmapProps.push(props);
    return <div data-testid={`mindmap-editor-${String(props.resourceId)}`} />;
  }),
}));

import { dstu } from '@/dstu';
import { addTypedEventListener, dispatchTypedEvent } from '@/events/registry';
import { DSTU_FOLDER_CHANGE_EVENT } from '@/dstu/folderEvents';
import { registerContentCloseConfirmationHandler } from '../../content/ContentCloseConfirmation';
import { __resetContentDirtyRegistry, registerContentDirtyChecker } from '../../content/contentDirtyRegistry';
import { requestWorkspaceResource, resetWorkspaceRegistryForTests } from '../workspaceRegistry';
import {
  listWorkspaceResources,
  NotesWorkspaceApp,
  RESOURCE_LIST_MAX_TOTAL,
  RESOURCE_LIST_PAGE_SIZE,
} from '../NotesWorkspaceApp';
import { WorkspaceTabs } from '../components/WorkspaceTabStrip';
import {
  NOTES_WORKSPACE_COMMAND_EVENT,
  type NotesWorkspaceCommandAction,
  type NotesWorkspaceCommandDetail,
} from '@/command-palette/modules/notes.commands';
import {
  clearPendingNotesFindQueriesForTests,
  consumeNotesFindQuery,
  consumeNotesFindRequest,
} from '@/events/notesFindQuery';

function props(overrides: Partial<AppWindowProps> = {}): AppWindowProps {
  return {
    windowId: 'notes-window',
    instanceKey: null,
    launchPayload: undefined,
    isActive: true,
    isVisible: true,
    onTitleChange: vi.fn(),
    requestClose: vi.fn(),
    ...overrides,
  };
}

function dispatchWorkspaceCommand(action: NotesWorkspaceCommandAction): void {
  act(() => {
    dispatchTypedEvent(NOTES_WORKSPACE_COMMAND_EVENT, { action } satisfies NotesWorkspaceCommandDetail);
  });
}

function openExplorerMenu(): HTMLButtonElement {
  const header = document.querySelector('[data-notes-explorer] header')! as HTMLElement;
  const trigger = within(header).getByRole('button', { name: /更多操作|More actions/ }) as HTMLButtonElement;
  fireEvent.click(trigger);
  return trigger;
}

function mockLibraryWithThreeNotes(): void {
  vi.mocked(dstu.list).mockImplementation((_path, options) => {
    if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
      return Promise.resolve({ ok: true, value: [] }) as never;
    }
    return Promise.resolve({
      ok: true,
      value: options?.typeFilter === 'mindmap' ? [nodes[1]] : [nodes[0], ...extraNotes],
    } as never);
  });
}

async function openThreeWorkspaceTabs(): Promise<void> {
  mockLibraryWithThreeNotes();
  render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
  await screen.findByTestId('note-editor-note_1');
  fireEvent.click(await screen.findByRole('treeitem', { name: /第二笔记/ }));
  await screen.findByTestId('note-editor-note_2');
  fireEvent.click(await screen.findByRole('treeitem', { name: /第三笔记/ }));
  await screen.findByTestId('note-editor-note_3');
}

describe('NotesWorkspaceApp', () => {
  beforeEach(() => {
    panelProps.length = 0;
    for (const key of Object.keys(panelMountCounts)) delete panelMountCounts[key];
    mindmapProps.length = 0;
    resetWorkspaceRegistryForTests();
    __resetContentDirtyRegistry();
    window.localStorage.clear();
    clearPendingNotesFindQueriesForTests();
    vi.mocked(dstu.list).mockReset();
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      return Promise.resolve({ ok: true, value: nodes }) as never;
    });
    vi.mocked(folderApi.listFolders).mockResolvedValue({ ok: true, value: [] });
    vi.mocked(folderApi.getFolderTree).mockResolvedValue({ ok: true, value: [] });
    vi.mocked(trashApi.listTrash).mockResolvedValue({ ok: true, value: [] });
    listTags.mockReset();
    listTags.mockResolvedValue([]);
    setFavorite.mockReset();
    setFavorite.mockResolvedValue({ ok: true, value: undefined });
    search.mockReset();
    search.mockResolvedValue({ ok: true, value: [] });
    getContent.mockReset();
    getContent.mockResolvedValue({ ok: true, value: '' });
    syncWikiLinksAfterNoteRename.mockReset();
    syncWikiLinksAfterNoteRename.mockResolvedValue({
      updatedSources: 0, rewrittenLinks: 0, skippedDirtySources: 0, failedSources: 0, scanFailed: false,
    });
    showGlobalNotification.mockReset();
    watchState.callback = null;
    // @tanstack/virtual-core 在清理时调用 observer.unobserve，stub 必须完整
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // jsdom 未实现 IntersectionObserver，提供含 observe/unobserve/disconnect 的局部 shim
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });
    const titlebarSlot = document.createElement('div');
    titlebarSlot.dataset.wbTitlebarSlot = '';
    titlebarSlot.dataset.windowId = 'notes-window';
    document.body.appendChild(titlebarSlot);
  });

  afterEach(() => {
    cleanup();
    document.querySelectorAll('[data-wb-titlebar-slot]').forEach((element) => element.remove());
    vi.unstubAllGlobals();
  });

  it('opens the cold-launch resource and exposes the  workspace selectors', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);

    expect(document.querySelector('[data-wb-notes-workspace]')).not.toBeNull();
    expect(document.querySelector('[data-notes-ribbon]')).toBeNull();
    expect(document.querySelector('[data-workbench-sidebar]')).not.toBeNull();
    expect(document.querySelector('[data-notes-explorer]')).not.toBeNull();
    expect(document.querySelector('[data-notes-statusbar]')).toBeNull();
    expect(document.querySelector('[data-wb-notes-workspace] [data-notes-tabstrip]')).toBeNull();
    expect(document.querySelector('[data-wb-titlebar-slot] [data-notes-tabstrip]')).not.toBeNull();
    expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
    expect(await screen.findByTestId('note-editor-note_1')).toBeInTheDocument();
    expect(document.querySelector('[data-notes-pane="main"]')?.getAttribute('data-resource-id')).toBe('note_1');
  });

  it('portals the open-files menu outside the clipped titlebar slot', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    fireEvent.click(screen.getByRole('button', { name: /显示全部文件|Show all open files/ }));
    const menu = screen.getByRole('menu');

    // 菜单本体是 CustomScrollArea 的 viewport；portal 落点断言看滚动壳的挂载父级
    expect(menu.closest('[data-wb-titlebar-slot]')).toBeNull();
    expect(menu.closest('.notes-tabs-overflow-menu')?.parentElement).toBe(document.body);
  });

  it('keeps note and mindmap types separate in one content area', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByText('章节导图');

    fireEvent.click(screen.getByText('章节导图'));
    expect(await screen.findByTestId('mindmap-editor-mindmap_1')).toBeInTheDocument();
    expect(mindmapProps.at(-1)?.storeInstanceId).toBe('notes-window:mindmap:mindmap_1');
    await waitFor(() => {
      expect(document.querySelector('[data-notes-pane="main"]')?.getAttribute('data-resource-id')).toBe('mindmap_1');
    });
    expect(mindmapProps.at(-1)?.focusOnActive).toBe(true);
    expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
    expect(panelProps.some((value) => value.type === 'note' && value.resourceId === 'note_1')).toBe(true);
    expect(mindmapProps.some((value) => value.resourceId === 'mindmap_1')).toBe(true);
  });

  it('writes editor title changes back to the internal tab', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    act(() => {
      (panelProps.at(-1)?.onTitleChange as (title: string) => void)('重命名后的笔记');
    });
    expect(screen.getByRole('tab', { name: /重命名后的笔记/ })).toBeInTheDocument();
  });

  it('deduplicates concurrent open requests for the same resource', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    await act(async () => {
      await Promise.all([
        requestWorkspaceResource({ type: 'note', id: 'note_1' }, 'notes-window'),
        requestWorkspaceResource({ type: 'note', id: 'note_1' }, 'notes-window'),
      ]);
    });

    expect(screen.getAllByRole('tab', { name: /未命名笔记|课堂笔记/ })).toHaveLength(1);
    expect(screen.getAllByTestId('note-editor-note_1')).toHaveLength(1);
  });

  it('keeps the standard desktop explorer visible', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    const workspace = document.querySelector('[data-wb-notes-workspace]');
    expect(workspace).toHaveAttribute('data-explorer-open', 'true');
    expect(document.querySelector('[data-notes-explorer]')).not.toHaveAttribute('aria-hidden');
  });

  it('really collapses the wide-window explorer via toggle-sidebar and moves the titlebar tabs', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    const workspace = document.querySelector('[data-wb-notes-workspace]')!;
    const split = document.querySelector('.wb-sys-split')!;
    const titlebarTabs = document.querySelector<HTMLElement>('.notes-titlebar-tabs')!;
    expect(workspace).toHaveAttribute('data-explorer-open', 'true');
    expect(split).toHaveAttribute('data-wb-sys-sidebar-collapsed', 'false');
    expect(titlebarTabs.style.getPropertyValue('--notes-titlebar-sidebar-width')).toBe('var(--wb-sidebar-width, 244px)');

    dispatchWorkspaceCommand('toggle-sidebar');

    expect(workspace).toHaveAttribute('data-explorer-open', 'false');
    expect(split).toHaveAttribute('data-wb-sys-sidebar-collapsed', 'true');
    expect(document.querySelector('.wb-sys-aside')).toHaveAttribute('aria-hidden', 'true');
    // 折叠后只保留 titlebar slot 自带的窗控件预留，不再重复添加左侧间距。
    expect(titlebarTabs.style.getPropertyValue('--notes-titlebar-sidebar-width')).toBe('0px');

    dispatchWorkspaceCommand('toggle-sidebar');

    expect(workspace).toHaveAttribute('data-explorer-open', 'true');
    expect(split).toHaveAttribute('data-wb-sys-sidebar-collapsed', 'false');
    expect(titlebarTabs.style.getPropertyValue('--notes-titlebar-sidebar-width')).toBe('var(--wb-sidebar-width, 244px)');
  });

  it('opens a mindmap for cold-launch instance keys with the real mm_ prefix', async () => {
    // 资源须存在于库中，否则 loadResources 会把冷启动 tab 当失效资源清掉
    const mmNode = {
      id: 'mm_42', sourceId: 'mm_42', path: '/course/mm_42', name: '前缀导图', type: 'mindmap',
      createdAt: 3, updatedAt: 3,
    };
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      return Promise.resolve({ ok: true, value: [...nodes, mmNode] }) as never;
    });

    render(<NotesWorkspaceApp {...props({ instanceKey: 'mm_42' })} />);

    expect(await screen.findByTestId('mindmap-editor-mm_42')).toBeInTheDocument();
  });

  it('opens a note for cold-launch instance keys without the mindmap prefix', async () => {
    render(<NotesWorkspaceApp {...props({ instanceKey: 'note_1' })} />);

    expect(await screen.findByTestId('note-editor-note_1')).toBeInTheDocument();
  });

  it('falls back to the mm_ instance key when the launch payload has no resourceId', async () => {
    // 回归（I8 补强）：payload 只带 resourceType 时 id 回退 instanceKey，
    // mm_ 前缀不得再被当成笔记打开
    const mmNode = {
      id: 'mm_42', sourceId: 'mm_42', path: '/course/mm_42', name: '前缀导图', type: 'mindmap',
      createdAt: 3, updatedAt: 3,
    };
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      return Promise.resolve({ ok: true, value: [...nodes, mmNode] }) as never;
    });

    render(<NotesWorkspaceApp {...props({
      instanceKey: 'mm_42',
      launchPayload: { resourceType: 'mindmap' },
    })} />);

    expect(await screen.findByTestId('mindmap-editor-mm_42')).toBeInTheDocument();
  });

  it('accepts the legacy `type` payload alias when opening a mindmap', async () => {
    render(<NotesWorkspaceApp {...props({
      launchPayload: { type: 'mindmap', resourceId: 'mindmap_1' },
    })} />);

    expect(await screen.findByTestId('mindmap-editor-mindmap_1')).toBeInTheDocument();
  });

  it('opens a mindmap requested from the resource library (requestWorkspaceResource)', async () => {
    // 回归：学习资源库通过 requestWorkspaceResource 打开导图的跨模块路径
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('章节导图');

    await act(async () => {
      await requestWorkspaceResource({ type: 'mindmap', id: 'mindmap_1' }, 'notes-window');
    });

    expect(await screen.findByTestId('mindmap-editor-mindmap_1')).toBeInTheDocument();
    expect(mindmapProps.at(-1)?.storeInstanceId).toBe('notes-window:mindmap:mindmap_1');
    await waitFor(() => {
      expect(document.querySelector('[data-notes-pane="main"]')?.getAttribute('data-resource-id')).toBe('mindmap_1');
    });
  });

  it('selects the closing tab neighbor and supports automatic keyboard tab navigation', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    fireEvent.click(await screen.findByText('章节导图'));

    const noteTab = screen.getByRole('tab', { name: /未命名笔记|课堂笔记/ });
    const mindmapTab = screen.getByRole('tab', { name: /章节导图/ });
    expect(mindmapTab).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(mindmapTab, { key: 'ArrowLeft' });
    expect(noteTab).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(noteTab.parentElement?.querySelector<HTMLButtonElement>('.notes-icon-button') as HTMLButtonElement);
    expect(screen.getByRole('tab', { name: /章节导图/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('reorders tabs by drag-and-drop without changing the active resource', async () => {
    await openThreeWorkspaceTabs();
    const firstTab = screen.getByRole('tab', { name: '课堂笔记' });
    const thirdTab = screen.getByRole('tab', { name: '第三笔记' });
    const firstTabItem = firstTab.parentElement as HTMLElement;
    const thirdTabItem = thirdTab.parentElement as HTMLElement;
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
    };
    vi.spyOn(firstTabItem, 'getBoundingClientRect').mockReturnValue({
      bottom: 40, height: 40, left: 100, right: 280, top: 0, width: 180, x: 100, y: 0,
      toJSON: () => ({}),
    });

    fireEvent.dragStart(thirdTabItem, { dataTransfer });
    fireEvent.dragOver(firstTabItem, { clientX: 101, dataTransfer });
    fireEvent.drop(firstTabItem, { clientX: 101, dataTransfer });

    await waitFor(() => {
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['第三笔记', '课堂笔记', '第二笔记']);
      expect(screen.getByRole('tab', { name: '第三笔记' })).toHaveAttribute('aria-selected', 'true');
    });
  });

  it('pins a tab persistently and leaves it open when closing other tabs from the context menu', async () => {
    await openThreeWorkspaceTabs();
    const firstTab = screen.getByRole('tab', { name: '课堂笔记' });
    const secondTab = screen.getByRole('tab', { name: '第二笔记' });

    fireEvent.contextMenu(secondTab);
    const pinAction = within(screen.getByRole('menu')).getByRole('menuitemcheckbox', { name: /固定|Pin/ });
    // 菜单项只写动作；资料名放在菜单的无障碍名上（长标题拼进菜单项会折行压住图标）
    expect(pinAction).not.toHaveTextContent('第二笔记');
    expect(screen.getByRole('menu')).toHaveAttribute('aria-label', '第二笔记');
    fireEvent.click(pinAction);
    expect(secondTab.parentElement).toHaveAttribute('data-pinned', 'true');
    expect(secondTab.getAttribute('aria-description')).toMatch(/已固定|Pinned/);
    await waitFor(() => {
      const persisted = JSON.parse(window.localStorage.getItem('workbench.notesWorkspace.state.v1') ?? '{}');
      expect(persisted.tabs.find((tab: { key: string }) => tab.key === 'note:note_2')?.pinned).toBe(true);
    });

    fireEvent.contextMenu(firstTab);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /关闭其他|Close other tabs/ }));

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '课堂笔记' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: '第二笔记' })).toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: '第三笔记' })).toBeNull();
    });
  });

  it('closes only unpinned tabs to the right from the tab context menu', async () => {
    await openThreeWorkspaceTabs();
    const firstTab = screen.getByRole('tab', { name: '课堂笔记' });
    const secondTab = screen.getByRole('tab', { name: '第二笔记' });

    fireEvent.contextMenu(secondTab);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemcheckbox', { name: /固定|Pin/ }));
    expect(secondTab.parentElement).toHaveAttribute('data-pinned', 'true');

    fireEvent.contextMenu(firstTab);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /关闭右侧|Close tabs to the right/ }));

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '课堂笔记' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: '第二笔记' })).toBeInTheDocument();
      expect(screen.queryByRole('tab', { name: '第三笔记' })).toBeNull();
    });
  });

  it('opens tab actions from the keyboard and dismisses a stale menu when another tab is selected', async () => {
    await openThreeWorkspaceTabs();
    const firstTab = screen.getByRole('tab', { name: '课堂笔记' });
    const secondTab = screen.getByRole('tab', { name: '第二笔记' });

    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: 'F10', shiftKey: true });
    const menu = await screen.findByRole('menu');
    expect(firstTab).toHaveAttribute('aria-expanded', 'true');
    // 菜单含多个 checkbox 项（钉住 / 右侧拆分）；实现聚焦第一个
    await waitFor(() => expect(within(menu).getAllByRole('menuitemcheckbox')[0]).toHaveFocus());

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
      expect(firstTab).toHaveFocus();
    });

    fireEvent.contextMenu(firstTab);
    await screen.findByRole('menu');
    secondTab.focus();
    fireEvent.click(secondTab);
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
      expect(secondTab).toHaveAttribute('aria-selected', 'true');
      expect(secondTab).toHaveFocus();
    });
  });

  it('returns focus to the originating tab on Escape inside a menu repositioned at the viewport edge', async () => {
    await openThreeWorkspaceTabs();
    const tab = screen.getByRole('tab', { name: '课堂笔记' });
    vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(window.innerWidth - 2, window.innerHeight - 32, 80, 30),
    );
    tab.focus();
    fireEvent.keyDown(tab, { key: 'F10', shiftKey: true });
    const menu = await screen.findByRole('menu');
    const pin = within(menu).getAllByRole('menuitemcheckbox')[0];
    await waitFor(() => expect(pin).toHaveFocus());
    expect(parseFloat(menu.style.left)).toBeLessThan(window.innerWidth - 2);
    fireEvent.keyDown(pin, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(tab).toHaveFocus();
  });

  it('stops closing other tabs when the first dirty-tab confirmation is cancelled', async () => {
    const requestConfirmation = vi.fn(async () => false);
    const unregisterConfirmation = registerContentCloseConfirmationHandler(requestConfirmation);
    const unregisterSecond = registerContentDirtyChecker('note', 'note_2', () => true);
    const unregisterThird = registerContentDirtyChecker('note', 'note_3', () => true);

    try {
      await openThreeWorkspaceTabs();
      fireEvent.contextMenu(screen.getByRole('tab', { name: '课堂笔记' }));
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /关闭其他|Close other tabs/ }));

      await waitFor(() => expect(requestConfirmation).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('tab', { name: /^第二笔记/ })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: /^第三笔记/ })).toBeInTheDocument();
    } finally {
      unregisterSecond();
      unregisterThird();
      unregisterConfirmation();
    }
  });

  it('collapses the split after closing all main tabs from the right-tab menu', async () => {
    await openThreeWorkspaceTabs();
    const secondTab = screen.getByRole('tab', { name: '第二笔记' });
    fireEvent.contextMenu(secondTab);
    fireEvent.click(within(screen.getByRole('menu'))
      .getByRole('menuitemcheckbox', { name: /右侧分屏|right split/ }));
    await waitFor(() => expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(2));

    fireEvent.contextMenu(secondTab);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /关闭其他|Close other tabs/ }));

    await waitFor(() => {
      expect(screen.getAllByRole('tab')).toHaveLength(1);
      expect(screen.getByRole('tab', { name: '第二笔记' })).toBeInTheDocument();
      expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
    });
  });

  it('guards dirty tabs through the Workbench confirmation layer and maps Cmd+W to the active tab', async () => {
    discardNoteDraft.mockClear();
    resumeNoteDraft.mockClear();
    let allowClose = false;
    const requestConfirmation = vi.fn(async () => allowClose);
    const unregisterConfirmation = registerContentCloseConfirmationHandler(requestConfirmation);
    const nativeConfirm = vi.spyOn(window, 'confirm');
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    const unregister = registerContentDirtyChecker('note', 'note_1', () => true);

    try {
      fireEvent.keyDown(window, { key: 'w', metaKey: true });
      await waitFor(() => expect(requestConfirmation).toHaveBeenCalledTimes(1));
      expect(nativeConfirm).not.toHaveBeenCalled();
      expect(screen.getByRole('tab', { name: /未命名笔记|课堂笔记/ })).toBeInTheDocument();

      expect(resumeNoteDraft).toHaveBeenCalledOnce();
      expect(discardNoteDraft).not.toHaveBeenCalled();
      allowClose = true;
      fireEvent.keyDown(window, { key: 'w', metaKey: true });
      await waitFor(() => {
        expect(requestConfirmation).toHaveBeenCalledTimes(2);
        expect(discardNoteDraft).toHaveBeenCalledOnce();
        expect(screen.queryByRole('tab', { name: /未命名笔记|课堂笔记/ })).toBeNull();
      });
    } finally {
      unregister();
      unregisterConfirmation();
      nativeConfirm.mockRestore();
    }
  });

  it('force-closes a dirty tab after the user confirms moving its resource to trash', async () => {
    const requestConfirmation = vi.fn(async () => false);
    const unregisterConfirmation = registerContentCloseConfirmationHandler(requestConfirmation);
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    const unregister = registerContentDirtyChecker('note', 'note_1', () => true);

    try {
      fireEvent.contextMenu(screen.getByRole('treeitem', { name: /课堂笔记/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: /删除|Delete/ }));
      // 删除确认是非模态内联确认条（role=group），不是 dialog
      const dialog = await screen.findByRole('group', { name: /移到回收站|Move to trash/ });
      fireEvent.click(within(dialog).getByRole('button', { name: /删除|Delete/ }));

      await waitFor(() => {
        expect(dstu.delete).toHaveBeenCalledWith('/course/note_1');
        expect(screen.queryByRole('tab', { name: /未命名笔记|课堂笔记/ })).toBeNull();
      });
      expect(requestConfirmation).not.toHaveBeenCalled();
    } finally {
      unregister();
      unregisterConfirmation();
    }
  });

  it('consumes Ctrl+W when the workspace has no active tab', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    const event = new KeyboardEvent('keydown', {
      key: 'w',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => window.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(true);
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('exposes distinct retry and empty-search states in the explorer', async () => {
    let noteLoadAttempts = 0;
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      if (options?.typeFilter === 'note') {
        noteLoadAttempts += 1;
        if (noteLoadAttempts === 1) {
          return Promise.resolve({
            ok: false,
            error: { toUserMessage: () => '读取失败' },
          }) as never;
        }
      }
      return Promise.resolve({ ok: true, value: nodes }) as never;
    });
    render(<NotesWorkspaceApp {...props()} />);

    expect(await screen.findByText(/文件列表加载失败|Could not load files/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }));
    await screen.findByText('课堂笔记');

    fireEvent.change(screen.getByRole('searchbox', { name: /搜索文件|Search files/ }), { target: { value: '不存在' } });
    expect(screen.getByText(/没有匹配|No files match/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /显示全部文件|Show all files/ }));
    expect(screen.getByText('课堂笔记')).toBeInTheDocument();
  });

  it('closes a clean tab with the standard middle-click gesture', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    const tab = screen.getByRole('tab', { name: /未命名笔记|课堂笔记/ });
    fireEvent(tab.parentElement as HTMLElement, new MouseEvent('auxclick', { bubbles: true, button: 1 }));

    expect(screen.queryByRole('tab', { name: /未命名笔记|课堂笔记/ })).toBeNull();
  });

  it('keeps the single-tab workspace as one pane instead of opening an empty split', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    const tab = screen.getByRole('tab', { name: /未命名笔记|课堂笔记/ });
    expect(within(tab.parentElement as HTMLElement).queryByRole('button', { name: /右侧分屏|right split/ })).toBeNull();
    fireEvent.contextMenu(tab);
    expect(within(screen.getByRole('menu'))
      .getByRole('menuitemcheckbox', { name: /右侧分屏|right split/ })).toBeDisabled();
    expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
  });

  it('mounts a right-split tab once and routes active editor state to the focused pane', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    fireEvent.click(await screen.findByText('章节导图'));
    await screen.findByTestId('mindmap-editor-mindmap_1');

    const noteTab = screen.getByRole('tab', { name: /未命名笔记|课堂笔记/ });
    fireEvent.contextMenu(noteTab);
    fireEvent.click(within(screen.getByRole('menu'))
      .getByRole('menuitemcheckbox', { name: /右侧分屏|right split/ }));

    await waitFor(() => expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(2));
    const mainPane = document.querySelector('[data-notes-pane="main"]');
    const rightPane = document.querySelector('[data-notes-pane="right"]');
    expect(mainPane).toHaveAttribute('data-resource-id', 'mindmap_1');
    expect(rightPane).toHaveAttribute('data-resource-id', 'note_1');
    expect(screen.getAllByTestId('note-editor-note_1')).toHaveLength(1);
    expect([...panelProps].reverse().find((value) => value.resourceId === 'note_1')).toMatchObject({ isActive: true });
    expect([...mindmapProps].reverse().find((value) => value.resourceId === 'mindmap_1')).toMatchObject({ isActive: false });

    fireEvent.click(screen.getByRole('tab', { name: /章节导图/ }));
    await waitFor(() => {
      expect(mainPane).toHaveAttribute('data-resource-id', 'mindmap_1');
      expect([...panelProps].reverse().find((value) => value.resourceId === 'note_1')).toMatchObject({ isActive: false });
      expect([...mindmapProps].reverse().find((value) => value.resourceId === 'mindmap_1')).toMatchObject({ isActive: true });
    });

    const mindmapTab = screen.getByRole('tab', { name: /章节导图/ });
    fireEvent.click(within(mindmapTab.parentElement as HTMLElement).getByRole('button', { name: /关闭|Close/ }));
    await waitFor(() => {
      expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
      expect(document.querySelector('[data-notes-pane="main"]')).toHaveAttribute('data-resource-id', 'note_1');
      expect(screen.getAllByTestId('note-editor-note_1')).toHaveLength(1);
    });
  });

  it('normalizes stale split state from workspace storage', async () => {
    window.localStorage.setItem('workbench.notesWorkspace.state.v1', JSON.stringify({
      tabs: [
        { key: 'note:note_1', type: 'note', id: 'note_1', title: '课堂笔记' },
        { key: 'mindmap:mindmap_1', type: 'mindmap', id: 'mindmap_1', title: '章节导图' },
      ],
      activeTabKey: 'note:note_1',
      rightTabKey: 'note:missing',
      focusedPane: 'right',
      splitLayout: [10, 90],
      explorerOpen: true,
      explorerWidth: 240,
      collapsedFolderPaths: [],
    }));

    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByTestId('note-editor-note_1');

    expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(1);
    expect(document.querySelector('[data-notes-pane="main"]')).toHaveAttribute('data-resource-id', 'note_1');
    await waitFor(() => {
      const persisted = JSON.parse(window.localStorage.getItem('workbench.notesWorkspace.state.v1') ?? '{}');
      expect(persisted.rightTabKey).toBeNull();
      expect(persisted.focusedPane).toBe('main');
      expect(persisted.splitLayout).toEqual([50, 50]);
    });
  });

  it('patches content-only watch updates without replacing the tree or losing collapsed state', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    const tree = screen.getByRole('tree');
    const folder = screen.getByText('course').closest('[role="treeitem"]') as HTMLElement;
    fireEvent.click(folder);
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    tree.scrollTop = 36;
    const listCallsBeforeUpdate = vi.mocked(dstu.list).mock.calls.length;

    act(() => {
      watchState.callback?.({
        type: 'updated',
        path: '/course/note_1',
        node: { ...nodes[0], updatedAt: 2 },
      });
    });

    expect(vi.mocked(dstu.list)).toHaveBeenCalledTimes(listCallsBeforeUpdate);
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    expect(tree.scrollTop).toBe(36);
    expect(screen.queryByLabelText(/正在读取文件|Loading files/)).toBeNull();
  });

  it('silently refreshes the tree when another surface changes folder structure', async () => {
    const externalFolder = {
      id: 'fld_external',
      parentId: null,
      title: 'External folder',
      isExpanded: true,
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    const tree = screen.getByRole('tree');
    const courseFolder = screen.getByText('course').closest('[role="treeitem"]') as HTMLElement;
    fireEvent.click(courseFolder);
    expect(courseFolder).toHaveAttribute('aria-expanded', 'false');
    tree.scrollTop = 24;
    const listCallsBeforeEvent = vi.mocked(dstu.list).mock.calls.length;

    vi.mocked(folderApi.listFolders).mockResolvedValue({ ok: true, value: [externalFolder] });
    vi.mocked(folderApi.getFolderTree).mockResolvedValue({
      ok: true,
      value: [{ folder: externalFolder, items: [], children: [] }],
    });
    act(() => window.dispatchEvent(new Event(DSTU_FOLDER_CHANGE_EVENT)));

    expect(screen.queryByLabelText(/正在读取文件|Loading files/)).toBeNull();
    expect(await screen.findByRole('treeitem', { name: /External folder/ })).toBeInTheDocument();
    expect(vi.mocked(dstu.list)).toHaveBeenCalledTimes(listCallsBeforeEvent + 2);
    expect(courseFolder).toHaveAttribute('aria-expanded', 'false');
    expect(tree.scrollTop).toBe(24);
    expect(tree).toHaveAttribute('aria-busy', 'false');
  });

  it('uses the shared drawer handle in compact mode', async () => {
    const resizeCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) { resizeCallbacks.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    act(() => resizeCallbacks.forEach((callback) => callback([{ contentRect: { width: 600 } } as ResizeObserverEntry])));
    expect(screen.getByRole('button', { name: /显示导航|Show navigation/ })).toHaveClass('wb-sys-drawer-handle');
  });

  it('cancels unchanged inline rename on Enter and ignores empty rename', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    const resource = await screen.findByRole('treeitem', { name: /课堂笔记/ });

    fireEvent.contextMenu(resource);
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名|Rename/ }));
    const input = await screen.findByRole('textbox', { name: /重命名/ });
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('textbox', { name: /重命名/ })).toBeNull();
    expect(dstu.rename).not.toHaveBeenCalled();

    fireEvent.contextMenu(resource);
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名|Rename/ }));
    const retryInput = await screen.findByRole('textbox', { name: /重命名/ });
    fireEvent.change(retryInput, { target: { value: '' } });
    fireEvent.keyDown(retryInput, { key: 'Enter' });
    expect(screen.queryByRole('textbox', { name: /重命名/ })).toBeNull();
    expect(dstu.rename).not.toHaveBeenCalled();
  });

  it('keeps the inline new-folder input open and focused after the tree context menu closes', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    const resource = await screen.findByRole('treeitem', { name: /课堂笔记/ });

    fireEvent.contextMenu(resource);
    const create = screen.getByRole('menuitem', { name: /^(新建|Create)$/ });
    fireEvent.click(create);
    expect(create).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(await screen.findByRole('menuitem', { name: /新建文件夹|New folder/ }));
    const input = await screen.findByRole('textbox', { name: /新建文件夹|New folder/ });
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });

    expect(screen.queryByRole('menu')).toBeNull();
    expect(input).toBeInTheDocument();
    expect(input).toHaveFocus();
  });

  it('bridges workbench note commands to workspace actions without routing to Learning Hub', async () => {
    const { createEmpty } = await import('@/dstu');
    vi.mocked(createEmpty).mockResolvedValueOnce({ ok: true, value: nodes[0] } as never);
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    dispatchWorkspaceCommand('create-note');

    await waitFor(() => expect(createEmpty).toHaveBeenCalledWith({ type: 'note', folderId: undefined }));
  });

  it('moves tree selection from the previous note on creation and tab changes, allowing explicit multi-selection', async () => {
    const { createEmpty } = await import('@/dstu');
    vi.mocked(createEmpty).mockResolvedValueOnce({ ok: true, value: extraNotes[0] } as never);
    render(<NotesWorkspaceApp {...props()} />);
    const first = await screen.findByRole('treeitem', { name: /课堂笔记/ });
    fireEvent.click(first);
    await screen.findByTestId('note-editor-note_1');
    expect(first).toHaveAttribute('aria-selected', 'true');

    mockLibraryWithThreeNotes();
    dispatchWorkspaceCommand('create-note');
    await screen.findByTestId('note-editor-note_2');
    const second = await screen.findByRole('treeitem', { name: /第二笔记/ });
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('aria-selected', 'false');

    fireEvent.click(screen.getByRole('tab', { name: '课堂笔记' }));
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(second).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(second, { ctrlKey: true });
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(second).toHaveAttribute('aria-selected', 'true');
  });

  it('creates a note in the active note parent folder', async () => {
    const folder = {
      id: 'fld_course', parentId: null, title: 'Course', isExpanded: true,
      sortOrder: 0, createdAt: 1, updatedAt: 1,
    };
    vi.mocked(folderApi.listFolders).mockResolvedValue({ ok: true, value: [folder] });
    // getFolderTree 的 items 是 VfsFolderItem（itemType/itemId），不是 DstuNode
    vi.mocked(folderApi.getFolderTree).mockResolvedValue({
      ok: true,
      value: [{
        folder,
        items: [{ id: 'fi_1', folderId: 'fld_course', itemType: 'note', itemId: 'note_1', sortOrder: 0, createdAt: 1 }],
        children: [],
      }],
    });
    const { createEmpty } = await import('@/dstu');
    vi.mocked(createEmpty).mockResolvedValueOnce({ ok: true, value: nodes[0] } as never);

    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    dispatchWorkspaceCommand('create-note');

    await waitFor(() => expect(createEmpty).toHaveBeenCalledWith({
      type: 'note',
      folderId: 'fld_course',
    }));
  });

  it('opens the quick switcher from a workspace command and opens its selected resource', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    dispatchWorkspaceCommand('quick-switch');

    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    expect(within(dialog).getByRole('button', { name: /Quick open|快速切换/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('option', { name: /课堂笔记/ }));

    expect(await screen.findByTestId('note-editor-note_1')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Search notes|搜索笔记/ })).toBeNull();
    });
  });

  it('opens a quick-search body hit in the background and locates it only on activation', async () => {
    mockLibraryWithThreeNotes();
    search.mockResolvedValue({ ok: true, value: [nodes[0], extraNotes[0]] });
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    dispatchWorkspaceCommand('quick-switch');
    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: '课堂' } });
    fireEvent.click(await within(dialog).findByRole('option', { name: /第二笔记/ }), { ctrlKey: true });
    const background = await screen.findByRole('tab', { name: '第二笔记' });
    expect(background).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: '课堂笔记' })).toHaveAttribute('aria-selected', 'true');
    expect(consumeNotesFindRequest('note_2')).toBeNull();
    fireEvent.click(background);
    await screen.findByTestId('note-editor-note_2');
    await waitFor(() => expect(consumeNotesFindRequest('note_2')).toEqual({ noteId: 'note_2', query: '课堂' }));
  });

  it('opens quick switch from Cmd+P while the workspace is active', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    fireEvent.keyDown(window, { key: 'p', metaKey: true });

    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    expect(within(dialog).getByRole('button', { name: /Quick open|快速切换/ }))
      .toHaveAttribute('aria-pressed', 'true');
  });

  it('opens full-text search from a workspace command and queries DSTU content', async () => {
    search.mockResolvedValue({
      ok: true,
      value: [{ ...nodes[0], name: '匹配笔记', metadata: { snippet: '命中 <b>内容</b>' } }],
    });
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    dispatchWorkspaceCommand('search-content');

    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    expect(within(dialog).getByRole('button', { name: /Search content|搜索内容/ })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: '内容' } });

    await waitFor(() => expect(search).toHaveBeenCalledWith('内容', expect.objectContaining({
      types: ['note', 'mindmap'],
    })));
    expect(await within(dialog).findByRole('option', { name: /匹配笔记/ })).toBeInTheDocument();
  });

  it('retains the full-text query until the opened note editor consumes it', async () => {
    search.mockResolvedValue({
      ok: true,
      value: [{ ...nodes[0], name: '匹配笔记', metadata: { snippet: '命中 <b>内容</b>' } }],
    });
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    dispatchWorkspaceCommand('search-content');
    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: '内容' } });
    fireEvent.click(await within(dialog).findByRole('option', { name: /匹配笔记/ }));

    await screen.findByTestId('note-editor-note_1');
    // publish 在 openResource await 之后的续体中落地，编辑器挂载可能先一步
    // 被 findByTestId 捕获 —— 用 waitFor 容忍这一微任务间隙（consume 读到
    // null 不删除 pending，重试安全）
    await waitFor(() => {
      expect(consumeNotesFindQuery('note_1')).toBe('内容');
    });
  });

  it('delivers a specific preview match to a cold note mount without raising its keyboard', async () => {
    search.mockResolvedValue({ ok: true, value: [nodes[0]] });
    getContent.mockResolvedValue({ ok: true, value: '第一段内容\n第二段内容待复习' });
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    dispatchWorkspaceCommand('search-content');
    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: '内容' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: /Show matches in this note|展开本篇匹配/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /第二段.*待复习/ }));
    await screen.findByTestId('note-editor-note_1');
    await waitFor(() => expect(consumeNotesFindRequest('note_1')).toEqual({
      noteId: 'note_1', query: '内容', readFirst: true,
      match: { index: 1, before: '第二段', after: '待复习', rendered: true },
    }));
  });

  it('delivers editor commands once to the active window and releases them on unmount', async () => {
    const first = props({ instanceKey: 'note_1' });
    const second = props({ instanceKey: 'note_1', windowId: 'second' });
    const windows = (firstActive: boolean) => (
      <>
        <NotesWorkspaceApp {...first} isActive={firstActive} />
        <NotesWorkspaceApp {...second} isActive={!firstActive} />
      </>
    );
    const { rerender, unmount } = render(windows(true));
    await waitFor(() => expect(screen.getAllByTestId('note-editor-note_1')).toHaveLength(2));

    const received: unknown[] = [];
    const stop = addTypedEventListener('notes:open-inline-copilot', detail => received.push(detail));
    try {
      dispatchWorkspaceCommand('open-inline-copilot');
      rerender(windows(false));
      dispatchWorkspaceCommand('open-inline-copilot');
      unmount();
      dispatchWorkspaceCommand('open-inline-copilot');
      expect(received).toEqual([
        { windowId: first.windowId, noteId: 'note_1', paneId: 'main' },
        { windowId: second.windowId, noteId: 'note_1', paneId: 'main' },
      ]);
    } finally {
      stop();
    }
  });

  it('applies inspector commands in order within one render batch', async () => {
    render(<NotesWorkspaceApp {...props({ instanceKey: 'note_1' })} />);
    await screen.findByTestId('note-editor-note_1');
    dispatchWorkspaceCommand('toggle-backlinks');
    const panel = await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ });
    act(() => {
      dispatchWorkspaceCommand('toggle-outline');
      dispatchWorkspaceCommand('toggle-outline');
    });
    expect(panel).not.toBeVisible();
  });

  it('toggles the backlinks panel from a workspace command', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    dispatchWorkspaceCommand('toggle-backlinks');

    expect(await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeInTheDocument();
    await waitFor(() => expect(getContent).toHaveBeenCalledWith('/course/note_1'));

    dispatchWorkspaceCommand('toggle-backlinks');
    expect(screen.queryByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeNull();
  });

  it.each([360, 430, 720, 1180])('opens a linked note and removes only the overlay at %i px', async (width) => {
    mockLibraryWithThreeNotes();
    getContent.mockResolvedValue({ ok: true, value: '[[第二笔记#导论]]' });
    const resizes: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(private receive: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target.hasAttribute('data-wb-notes-workspace')) {
          resizes.push(() => this.receive([{ target, contentRect: { width } } as ResizeObserverEntry], this));
        }
      }
      unobserve() {}
      disconnect() {}
    });
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');
    act(() => resizes.forEach((resize) => resize()));
    dispatchWorkspaceCommand('toggle-backlinks');
    const out = await screen.findByRole('region', { name: /出链|Outgoing/ });
    const overlay = document.querySelector('.notes-main-content')?.getAttribute('data-backlinks-overlay');
    expect(overlay).toBe(width === 1180 ? 'false' : 'true');
    fireEvent.click(within(out).getByRole('button', { name: /第二笔记/ }));
    await screen.findByTestId('note-editor-note_2');
    await waitFor(() => expect(Boolean(document.querySelector('[data-notes-backlinks-panel]'))).toBe(width === 1180));
  });

  it('auto-collapses the open Note info panel when resized from wide (>560px) to narrow split-screen (<=560px) without overriding manual narrow open', async () => {
    const observers: Array<{ callback: (entries: ResizeObserverEntry[]) => void; targets: Set<Element> }> = [];
    vi.stubGlobal('ResizeObserver', class {
      private record: { callback: (entries: ResizeObserverEntry[]) => void; targets: Set<Element> };
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        this.record = { callback, targets: new Set() };
        observers.push(this.record);
      }
      observe(target: Element) { this.record.targets.add(target); }
      unobserve(target: Element) { this.record.targets.delete(target); }
      disconnect() { this.record.targets.clear(); }
    });
    const emitWidth = (width: number) => {
      act(() => {
        for (const { callback, targets } of observers) {
          for (const target of targets) {
            if (target.hasAttribute('data-wb-notes-workspace')) {
              callback([{ target, contentRect: { width } } as unknown as ResizeObserverEntry]);
            }
          }
        }
      });
    };

    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    emitWidth(708);

    dispatchWorkspaceCommand('toggle-backlinks');
    expect(await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeInTheDocument();

    // Shrinking from 708px -> 480px auto-collapses the panel so narrow split-screen titles do not clip
    emitWidth(480);
    await waitFor(() => {
      expect(screen.queryByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeNull();
    });

    // Explicitly opening while already narrow (480px) stays open across subsequent narrow resize ticks
    dispatchWorkspaceCommand('toggle-backlinks');
    expect(await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeInTheDocument();
    emitWidth(478);
    expect(screen.getByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeInTheDocument();
  });

  it('routes toggle-outline to the Outline tab, syncs manual tab switches, and switches instead of closing on toggle-backlinks', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    dispatchWorkspaceCommand('toggle-outline');

    const panel = await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ });
    await waitFor(() => {
      expect(within(panel).getByRole('tab', { name: /Outline|大纲/ }))
        .toHaveAttribute('aria-selected', 'true');
    });

    // 面板已开且在大纲页时触发 toggle-backlinks：切到链接页而不关闭面板
    dispatchWorkspaceCommand('toggle-backlinks');
    await waitFor(() => {
      expect(within(panel).getByRole('tab', { name: /Links|链接/ }))
        .toHaveAttribute('aria-selected', 'true');
    });

    // 手动切回大纲页后触发 toggle-outline：因为真实激活页签已同步为 outline，应直接关闭面板
    fireEvent.click(within(panel).getByRole('tab', { name: /Outline|大纲/ }));
    await waitFor(() => {
      expect(within(panel).getByRole('tab', { name: /Outline|大纲/ }))
        .toHaveAttribute('aria-selected', 'true');
    });
    dispatchWorkspaceCommand('toggle-outline');
    await waitFor(() => {
      expect(screen.queryByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeNull();
    });
  });

  it('supports keyboard navigation in the tab context menu and marks both split tabs in strip and overflow menu', async () => {
    await openThreeWorkspaceTabs();
    const firstTab = screen.getByRole('tab', { name: '课堂笔记' });
    const secondTab = screen.getByRole('tab', { name: '第二笔记' });

    fireEvent.contextMenu(secondTab);
    const menu = await screen.findByRole('menu');
    const pinItem = within(menu).getByRole('menuitemcheckbox', { name: /固定|Pin/ });
    const splitItem = within(menu).getByRole('menuitemcheckbox', { name: /右侧分屏|right split/ });
    const closeItem = within(menu).getByRole('menuitem', { name: /^(关闭|Close)$/ });
    const closeRightItem = within(menu).getByRole('menuitem', { name: /关闭右侧|Close tabs to the right/ });

    pinItem.focus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(splitItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'End' });
    expect(closeRightItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(pinItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(closeRightItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(pinItem).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(closeItem).toHaveFocus();

    // 开启右侧分屏后，左右窗格打开的两个标签在标签栏与溢出菜单均有标记
    fireEvent.click(splitItem);
    await waitFor(() => expect(document.querySelectorAll('[data-notes-pane]')).toHaveLength(2));

    expect(secondTab.parentElement).toHaveAttribute('data-right-split', 'true');
    expect(secondTab.parentElement).toHaveAttribute('data-active', 'true');
    const mainTab = screen.getByRole('tab', { name: '第三笔记' });
    expect(mainTab.parentElement).toHaveAttribute('data-main-split', 'true');
    expect(firstTab.parentElement).toHaveAttribute('data-main-split', 'false');

    fireEvent.click(screen.getByRole('button', { name: /显示全部文件|Show all open files/ }));
    const overflowMenu = screen.getByRole('menu', { name: /显示全部文件|Show all open files/ });
    expect(overflowMenu.querySelector('[data-main-split="true"] .notes-tab-split-badge[data-pane="main"]')).not.toBeNull();
    expect(overflowMenu.querySelector('[data-right-split="true"] .notes-tab-split-badge[data-pane="right"]')).not.toBeNull();
  });

  it('clears active filters and expands ancestors when clicking a note breadcrumb folder', async () => {
    const parentFolder = {
      id: 'fld_parent', parentId: null, title: 'Parent', isExpanded: true,
      sortOrder: 0, createdAt: 1, updatedAt: 1,
    };
    const childFolder = {
      id: 'fld_child', parentId: 'fld_parent', title: 'Child', isExpanded: true,
      sortOrder: 0, createdAt: 1, updatedAt: 1,
    };
    vi.mocked(folderApi.listFolders).mockResolvedValue({ ok: true, value: [parentFolder, childFolder] });
    vi.mocked(folderApi.getFolderTree).mockResolvedValue({
      ok: true,
      value: [{
        folder: parentFolder,
        items: [],
        children: [{
          folder: childFolder,
          items: [{ id: 'fi_1', folderId: 'fld_child', itemType: 'note', itemId: 'note_1', sortOrder: 0, createdAt: 1 }],
          children: [],
        }],
      }],
    });

    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    // 先折叠父目录，再输入搜索词过滤文件树
    const parentRow = (await screen.findByText('Parent')).closest('[role="treeitem"]') as HTMLElement;
    fireEvent.click(parentRow);
    expect(parentRow).toHaveAttribute('aria-expanded', 'false');

    const searchBox = screen.getByRole('searchbox', { name: /搜索文件|Search files/ });
    fireEvent.change(searchBox, { target: { value: '不存在的过滤词' } });
    expect(searchBox).toHaveValue('不存在的过滤词');

    // 点击面包屑中的子目录：应清空过滤、展开祖先目录并选中目标文件夹
    const onBreadcrumbClick = panelProps.at(-1)?.onNoteBreadcrumbClick as
      | ((item: { id: string; label: string; type: 'folder' | 'note' }) => void)
      | undefined;
    expect(onBreadcrumbClick).toBeTypeOf('function');
    act(() => {
      onBreadcrumbClick?.({ id: 'fld_child', label: 'Child', type: 'folder' });
    });

    await waitFor(() => {
      expect(searchBox).toHaveValue('');
      const childRow = screen.getByText('Child').closest('[role="treeitem"]');
      expect(childRow).toHaveAttribute('data-selected', 'true');
    });
  });

  it('opens full-text search through the explorer menu', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    openExplorerMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Search notes|搜索笔记/ }));

    const dialog = await screen.findByRole('region', { name: /Search notes|搜索笔记/ });
    expect(within(dialog).getByRole('button', { name: /Search content|搜索内容/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('deduplicates backlinks from the explorer menu and toggles the panel via the titlebar action', async () => {
    render(<NotesWorkspaceApp {...props({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })} />);
    await screen.findByTestId('note-editor-note_1');

    openExplorerMenu();
    expect(screen.queryByRole('menuitemcheckbox', { name: /属性与链接|Linked notes|关联笔记/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /反向链接 \/ 图谱|Backlinks \/ Graph/i }));
    expect(await screen.findByRole('complementary', { name: /Note info panel|笔记信息面板|Linked notes|关联笔记/ })).toBeInTheDocument();
    await waitFor(() => expect(getContent).toHaveBeenCalledWith('/course/note_1'));
  });

  it('offers an in-workspace trash restore path', async () => {
    vi.mocked(trashApi.listTrash).mockResolvedValueOnce({ ok: true, value: [nodes[0]] } as never);
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    openExplorerMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /回收站|Trash/ }));
    expect(await screen.findByRole('region', { name: /回收站|Trash/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /恢复|Restore/ }));
    await waitFor(() => expect(trashApi.restoreItem).toHaveBeenCalledWith('note_1', 'note'));
  });

  it('lists and restores folders from the workspace trash', async () => {
    const deletedFolder = {
      id: 'fld_archived', sourceId: 'fld_archived', path: '/_trash/fld_archived', name: 'Archived', type: 'folder',
      createdAt: 1, updatedAt: 1,
    } as const;
    vi.mocked(trashApi.listTrash).mockResolvedValueOnce({ ok: true, value: [deletedFolder] } as never);
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    openExplorerMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /回收站|Trash/ }));
    expect(await screen.findByText('Archived')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /恢复 Archived|Restore Archived/ }));
    await waitFor(() => expect(trashApi.restoreItem).toHaveBeenCalledWith('fld_archived', 'folder'));
  });

  it('keeps the trash dialog keyboard-contained and closes it with Escape', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    const trigger = openExplorerMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /回收站|Trash/ }));
    const dialog = await screen.findByRole('region', { name: /回收站|Trash/ });
    // 非模态面板打开时把焦点送到面板容器本身（无焦点陷阱）
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('region', { name: /回收站|Trash/ })).toBeNull());
    expect(trigger).toHaveFocus();
  });

  it('omits the redundant library-root row and renders top-level folders directly at level 1', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    expect(await screen.findByRole('treeitem', { name: /课堂笔记/ })).toBeInTheDocument();
    expect(screen.queryByRole('treeitem', { name: /根目录|Library root|资料库/ })).toBeNull();
    const folder = screen.getByText('course').closest('[role="treeitem"]') as HTMLElement;
    expect(folder).toHaveAttribute('aria-level', '1');
  });

  it('supports keyboard navigation across top-level folders and notes without a fake root row', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');

    const folder = screen.getByText('course').closest('[role="treeitem"]') as HTMLElement;
    const childNote = screen.getByText('课堂笔记').closest('[role="treeitem"]') as HTMLElement;

    expect(folder).toHaveAttribute('aria-level', '1');
    expect(childNote).toHaveAttribute('aria-level', '2');

    folder.focus();
    fireEvent.keyDown(folder, { key: 'ArrowDown' });
    await waitFor(() => expect(childNote).toHaveFocus());

    fireEvent.keyDown(childNote, { key: 'ArrowLeft' });
    await waitFor(() => expect(folder).toHaveFocus());

    fireEvent.keyDown(folder, { key: 'ArrowLeft' });
    await waitFor(() => expect(folder).toHaveAttribute('aria-expanded', 'false'));
  });

  it('finishes the initial loading state when a silent refresh supersedes it', async () => {
    let resolveInitialNotes!: (value: unknown) => void;
    let resolveInitialMindmaps!: (value: unknown) => void;
    let resolveRefreshNotes!: (value: unknown) => void;
    let resolveRefreshMindmaps!: (value: unknown) => void;
    const pending = [
      new Promise((resolve) => { resolveInitialNotes = resolve; }),
      new Promise((resolve) => { resolveInitialMindmaps = resolve; }),
      new Promise((resolve) => { resolveRefreshNotes = resolve; }),
      new Promise((resolve) => { resolveRefreshMindmaps = resolve; }),
    ];
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      return pending.shift() as never;
    });

    render(<NotesWorkspaceApp {...props()} />);
    await waitFor(() => expect(dstu.list).toHaveBeenCalledTimes(3));
    act(() => window.dispatchEvent(new Event(DSTU_FOLDER_CHANGE_EVENT)));
    await waitFor(() => expect(dstu.list).toHaveBeenCalledTimes(5));

    await act(async () => {
      resolveRefreshNotes({ ok: true, value: [] });
      resolveRefreshMindmaps({ ok: true, value: [] });
    });
    expect(await screen.findByText(/还没有笔记|No notes yet/)).toBeInTheDocument();
    expect(screen.getByRole('tree')).toHaveAttribute('aria-busy', 'false');

    await act(async () => {
      resolveInitialNotes({ ok: true, value: [] });
      resolveInitialMindmaps({ ok: true, value: [] });
    });
  });

  it('routes the compact drawer handle to the fullscreen files subscreen (P0-5 去抽屉化)', async () => {
    const resizeCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    act(() => {
      for (const callback of resizeCallbacks) {
        callback([{ contentRect: { width: 600 } } as ResizeObserverEntry]);
      }
    });

    // 窄窗契约：共享抽屉常隐藏（sidebar 槽位为 null），把手改道全屏「文件」子屏
    const drawer = document.querySelector<HTMLElement>('[data-wb-sys-drawer]')!;
    await waitFor(() => expect(drawer).toHaveAttribute('aria-hidden', 'true'));
    expect(document.querySelector('[data-notes-files-subscreen]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /显示导航|Show navigation/ }));
    await waitFor(() => {
      expect(document.querySelector('[data-notes-files-subscreen]')).not.toBeNull();
    });
    expect(drawer).toHaveAttribute('aria-hidden', 'true');

    const menus = document.querySelector<HTMLElement>('[data-notes-files-subscreen] .notes-explorer-menus')!;
    const [create, more] = within(menus).getAllByRole('button');
    expect(create).toHaveAccessibleName(/新建|New/);
    expect(more).toHaveAccessibleName(/更多操作|More actions/);
    fireEvent.click(more);
    expect(within(menus).getByRole('menu')).toBeVisible();
    fireEvent.click(more);

    fireEvent.click(screen.getByRole('button', { name: /关闭文件|Close files/ }));
    await waitFor(() => {
      expect(document.querySelector('[data-notes-files-subscreen]')).toBeNull();
    });
  });

  it('keeps the create-folder input on blur while it has text or an IME composition', async () => {
    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByText('课堂笔记');
    fireEvent.click(screen.getByRole('button', { name: /^(新建|New)$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /新建文件夹|New folder/ }));
    const input = await screen.findByRole('textbox', { name: /新建文件夹|New folder/ });

    // 已有输入：失焦（点错地方）不得清空取消
    fireEvent.change(input, { target: { value: '半成品名字' } });
    fireEvent.blur(input);
    expect(screen.getByRole('textbox', { name: /新建文件夹|New folder/ })).toHaveValue('半成品名字');

    // IME 合成中：点候选词触发的 blur 也不得取消（即使值为空）
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.compositionStart(input);
    fireEvent.blur(input);
    expect(screen.getByRole('textbox', { name: /新建文件夹|New folder/ })).toBeInTheDocument();

    // 合成结束且没有内容：失焦才视为取消
    fireEvent.compositionEnd(input);
    fireEvent.blur(input);
    expect(screen.queryByRole('textbox', { name: /新建文件夹|New folder/ })).toBeNull();
    expect(folderApi.createFolder).not.toHaveBeenCalled();
  });

  it('syncs title-based wiki links after a note rename and reports the summary', async () => {
    syncWikiLinksAfterNoteRename.mockResolvedValue({
      updatedSources: 2, rewrittenLinks: 3, skippedDirtySources: 0, failedSources: 0, scanFailed: false,
    });
    render(<NotesWorkspaceApp {...props()} />);
    const resource = await screen.findByRole('treeitem', { name: /课堂笔记/ });
    fireEvent.contextMenu(resource);
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名|Rename/ }));
    const input = await screen.findByRole('textbox', { name: /重命名/ });
    fireEvent.change(input, { target: { value: '新课堂笔记' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(syncWikiLinksAfterNoteRename).toHaveBeenCalledTimes(1));
    // knownNotes 必须携带重命名前的标题快照，否则旧标题无从解析
    expect(syncWikiLinksAfterNoteRename).toHaveBeenCalledWith({
      noteId: 'note_1',
      oldTitle: '课堂笔记',
      newTitle: '新课堂笔记',
      knownNotes: [{ id: 'note_1', title: '课堂笔记', path: '/course/note_1' }],
    });
    await waitFor(() => {
      expect(showGlobalNotification).toHaveBeenCalledWith('success', expect.stringContaining('已同步更新 2 篇'));
    });
  });

  it('warns when some wiki links could not be synced after a rename', async () => {
    syncWikiLinksAfterNoteRename.mockResolvedValue({
      updatedSources: 0, rewrittenLinks: 0, skippedDirtySources: 1, failedSources: 1, scanFailed: false,
    });
    render(<NotesWorkspaceApp {...props()} />);
    const resource = await screen.findByRole('treeitem', { name: /课堂笔记/ });
    fireEvent.contextMenu(resource);
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名|Rename/ }));
    const input = await screen.findByRole('textbox', { name: /重命名/ });
    fireEvent.change(input, { target: { value: '新课堂笔记' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.stringContaining('2 篇笔记中的双链未同步'));
    });
  });

  it('does not run the wiki-link rename sync for mindmap renames', async () => {
    vi.mocked(dstu.rename).mockClear();
    render(<NotesWorkspaceApp {...props()} />);
    const resource = await screen.findByRole('treeitem', { name: /章节导图/ });
    fireEvent.contextMenu(resource);
    fireEvent.click(screen.getByRole('menuitem', { name: /重命名|Rename/ }));
    const input = await screen.findByRole('textbox', { name: /重命名/ });
    fireEvent.change(input, { target: { value: '新章节导图' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(dstu.rename).toHaveBeenCalledTimes(1));
    expect(syncWikiLinksAfterNoteRename).not.toHaveBeenCalled();
  });

  it('notifies once when the resource list is truncated instead of silently dropping files', async () => {
    // 首页整整一页 + 次页失败 = 保留已取到的部分并标记截断
    const fullPage = Array.from({ length: RESOURCE_LIST_PAGE_SIZE }, (_, index) => ({
      id: `note_page_${index}`,
      sourceId: `note_page_${index}`,
      path: `/bulk/note_page_${index}`,
      name: `批量笔记 ${index}`,
      type: 'note',
      createdAt: index,
      updatedAt: index,
    }));
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options && typeof options === 'object' && 'isFavorite' in options && options.isFavorite) {
        return Promise.resolve({ ok: true, value: [] }) as never;
      }
      if (options?.typeFilter === 'mindmap') {
        return Promise.resolve({ ok: true, value: [nodes[1]] }) as never;
      }
      if ((options?.offset ?? 0) === 0) {
        return Promise.resolve({ ok: true, value: fullPage }) as never;
      }
      return Promise.resolve({
        ok: false,
        error: { toUserMessage: () => '后续分页失败' },
      }) as never;
    });
    // 移除外部标题栏槽位以触发独立状态栏挂载，验证截断后仍完整保留首批 1001 个文件
    document.querySelectorAll('[data-wb-titlebar-slot]').forEach((element) => element.remove());
    render(<NotesWorkspaceApp {...props()} />);
    await waitFor(() => {
      expect(showGlobalNotification).toHaveBeenCalledWith('warning', expect.stringContaining('仅显示部分内容'));
    });
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    // 已取到的第一页（1000+1 个文件）仍然可用，而不是整树报错。
    // 树本体在千级节点时走虚拟化渲染（jsdom 视口高度为 0，只挂载首行），
    // 因此断言状态栏计数而非具体树节点文本。
    await screen.findByText(/1001 个文件/);
    expect(screen.queryByText(/加载失败|无法加载/)).toBeNull();
  });

  it('S5-02: re-hydrates clean persisted note tabs after sync completion without remounting dirty tabs', async () => {
    window.localStorage.setItem('workbench.notesWorkspace.state.v1', JSON.stringify({
      tabs: [{ key: 'note:note_1', type: 'note', id: 'note_1', title: '课堂笔记' }],
      activeTabKey: 'note:note_1',
      rightTabKey: null,
      focusedPane: 'main',
      splitLayout: [50, 50],
      explorerOpen: true,
      collapsedFolderPaths: [],
    }));

    render(<NotesWorkspaceApp {...props()} />);
    await screen.findByTestId('note-editor-note_1');
    await waitFor(() => expect(panelMountCounts.note_1).toBe(1));

    const listCallsBeforeSync = vi.mocked(dstu.list).mock.calls.length;
    vi.mocked(dstu.list).mockImplementation((_path, options) => {
      if (options?.typeFilter === 'mindmap') {
        return Promise.resolve({ ok: true, value: [nodes[1]] }) as never;
      }
      return Promise.resolve({
        ok: true,
        value: [{ ...nodes[0], name: 'S502_主力机跨端同步', updatedAt: 999 }],
      }) as never;
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('data-governance:local-change'));
    });

    await waitFor(() => {
      expect(vi.mocked(dstu.list).mock.calls.length).toBeGreaterThan(listCallsBeforeSync);
      expect(panelMountCounts.note_1).toBe(2);
    });
    expect(screen.getByRole('tab', { name: /S502_主力机跨端同步/ })).toBeInTheDocument();

    // Dirty tabs must keep their live unsaved editor instance across background sync events.
    const unregisterDirty = registerContentDirtyChecker('note', 'note_1', () => true);
    try {
      act(() => {
        window.dispatchEvent(new CustomEvent('data-governance-sync-progress', { detail: { phase: 'completed' } }));
      });
      await waitFor(() => {
        expect(vi.mocked(dstu.list).mock.calls.length).toBeGreaterThan(listCallsBeforeSync + 2);
      });
      expect(panelMountCounts.note_1).toBe(2);
    } finally {
      unregisterDirty();
    }
  });

  it('S5-02: defers mounting persisted note editors while window is suspended in background and hydrates once visible', async () => {
    window.localStorage.setItem('workbench.notesWorkspace.state.v1', JSON.stringify({
      tabs: [{ key: 'note:note_1', type: 'note', id: 'note_1', title: '课堂笔记' }],
      activeTabKey: 'note:note_1',
      rightTabKey: null,
      focusedPane: 'main',
      splitLayout: [50, 50],
      explorerOpen: true,
      collapsedFolderPaths: [],
    }));

    const { rerender } = render(<NotesWorkspaceApp {...props({ isActive: false, isVisible: false, isSuspended: true })} />);
    await screen.findByText('课堂笔记');
    expect(screen.queryByTestId('note-editor-note_1')).toBeNull();
    expect(panelMountCounts.note_1 ?? 0).toBe(0);

    rerender(<NotesWorkspaceApp {...props({ isActive: true, isVisible: true, isSuspended: false })} />);
    await screen.findByTestId('note-editor-note_1');
    await waitFor(() => expect(panelMountCounts.note_1).toBe(1));
  });

  it('S5-02: normalizes prefixed instanceKey on reload without creating a bogus duplicate tab', async () => {
    window.localStorage.setItem('workbench.notesWorkspace.state.v1', JSON.stringify({
      tabs: [{ key: 'note:note_1', type: 'note', id: 'note_1', title: '课堂笔记' }],
      activeTabKey: 'note:note_1',
      rightTabKey: null,
      focusedPane: 'main',
      splitLayout: [50, 50],
      explorerOpen: true,
      collapsedFolderPaths: [],
    }));

    render(<NotesWorkspaceApp {...props({ instanceKey: 'note:note_1', launchPayload: undefined })} />);
    await screen.findByTestId('note-editor-note_1');

    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(document.querySelector('[data-notes-pane="main"]')).toHaveAttribute('data-resource-id', 'note_1');
    expect(screen.queryByTestId('note-editor-note:note_1')).toBeNull();
  });
});

describe('listWorkspaceResources', () => {
  beforeEach(() => {
    vi.mocked(dstu.list).mockReset();
  });

  it('pages through the library with aligned offsets until a short page', async () => {
    const pageOne = Array.from({ length: RESOURCE_LIST_PAGE_SIZE }, (_, index) => ({ id: `note_${index}` }));
    const pageTwo = [{ id: 'note_last' }];
    vi.mocked(dstu.list)
      .mockResolvedValueOnce({ ok: true, value: pageOne } as never)
      .mockResolvedValueOnce({ ok: true, value: pageTwo } as never);

    const result = await listWorkspaceResources('note');

    expect(result.ok).toBe(true);
    expect(result.nodes).toHaveLength(RESOURCE_LIST_PAGE_SIZE + 1);
    expect(result.truncated).toBe(false);
    expect(dstu.list).toHaveBeenCalledTimes(2);
    expect(dstu.list).toHaveBeenNthCalledWith(1, '/', {
      typeFilter: 'note', sortBy: 'name', sortOrder: 'asc', limit: RESOURCE_LIST_PAGE_SIZE, offset: 0,
    });
    expect(dstu.list).toHaveBeenNthCalledWith(2, '/', {
      typeFilter: 'note', sortBy: 'name', sortOrder: 'asc', limit: RESOURCE_LIST_PAGE_SIZE, offset: RESOURCE_LIST_PAGE_SIZE,
    });
  });

  it('stops at the hard cap and reports truncation', async () => {
    const fullPage = Array.from({ length: RESOURCE_LIST_PAGE_SIZE }, (_, index) => ({ id: `note_${index}` }));
    vi.mocked(dstu.list).mockResolvedValue({ ok: true, value: fullPage } as never);

    const result = await listWorkspaceResources('note');

    expect(result.ok).toBe(true);
    expect(result.nodes).toHaveLength(RESOURCE_LIST_MAX_TOTAL);
    expect(result.truncated).toBe(true);
    expect(dstu.list).toHaveBeenCalledTimes(RESOURCE_LIST_MAX_TOTAL / RESOURCE_LIST_PAGE_SIZE);
  });

  it('keeps earlier pages and flags truncation when a follow-up page fails', async () => {
    const fullPage = Array.from({ length: RESOURCE_LIST_PAGE_SIZE }, (_, index) => ({ id: `note_${index}` }));
    vi.mocked(dstu.list)
      .mockResolvedValueOnce({ ok: true, value: fullPage } as never)
      .mockResolvedValueOnce({ ok: false, error: { toUserMessage: () => 'boom' } } as never);

    const result = await listWorkspaceResources('note');

    expect(result.ok).toBe(true);
    expect(result.nodes).toHaveLength(RESOURCE_LIST_PAGE_SIZE);
    expect(result.truncated).toBe(true);
  });

  it('propagates a first-page failure as a load error', async () => {
    vi.mocked(dstu.list).mockResolvedValue({ ok: false, error: { toUserMessage: () => 'boom' } } as never);

    const result = await listWorkspaceResources('note');

    expect(result.ok).toBe(false);
    expect(result.error?.toUserMessage()).toBe('boom');
  });
});

describe('WorkspaceTabs accessibility', () => {
  it('falls back to tabIndex=0 on the first tab when activeKey is not in tabs', () => {
    render(
      <WorkspaceTabs
        tabs={[
          { key: 'note:a', type: 'note', id: 'a', title: 'Alpha' },
          { key: 'note:b', type: 'note', id: 'b', title: 'Beta' },
        ]}
        activeKey="note:missing"
        rightTabKey={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        onOpenContextMenu={vi.fn()}
        contextMenuKey={null}
        sidebarWidth="0px"
        saveStates={new Map()}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveAttribute('tabindex', '0');
    expect(tabs[1]).toHaveAttribute('tabindex', '-1');
  });

  it('renders a direct top Backlinks / Graph toggle button when onToggleBacklinks is provided', () => {
    const onToggleBacklinks = vi.fn();
    const onParentPointerDown = vi.fn();
    const onParentDoubleClick = vi.fn();
    render(
      <div onPointerDown={onParentPointerDown} onDoubleClick={onParentDoubleClick}>
        <WorkspaceTabs
          tabs={[{ key: 'note:a', type: 'note', id: 'a', title: 'Alpha' }]}
          activeKey="note:a"
          rightTabKey={null}
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onReorder={vi.fn()}
          onOpenContextMenu={vi.fn()}
          contextMenuKey={null}
          sidebarWidth="0px"
          saveStates={new Map()}
          backlinksOpen={false}
          onToggleBacklinks={onToggleBacklinks}
        />
      </div>,
    );

    const toggleBtn = screen.getByRole('button', { name: /反向链接 \/ 图谱|Backlinks \/ Graph/i });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.pointerDown(toggleBtn);
    fireEvent.doubleClick(toggleBtn);
    expect(onParentPointerDown).not.toHaveBeenCalled();
    expect(onParentDoubleClick).not.toHaveBeenCalled();
    fireEvent.click(toggleBtn);
    expect(onToggleBacklinks).toHaveBeenCalledTimes(1);
  });
});

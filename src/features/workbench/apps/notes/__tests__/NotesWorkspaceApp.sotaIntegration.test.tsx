import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppWindowProps } from '../../../core/types';
import type { DstuNode } from '@/dstu/types';

interface MutableStore {
  nodes: Array<DstuNode & { tags?: string[] }>;
  contents: Record<string, string>;
}

const store = vi.hoisted<MutableStore>(() => ({
  nodes: [],
  contents: {},
}));

const watchState = vi.hoisted(() => ({
  callback: null as ((event: { type: string; path: string; node?: DstuNode }) => void) | null,
}));

const panelMountCounts = vi.hoisted<Record<string, number>>(() => ({}));

const {
  folderApi,
  trashApi,
  listTags,
  showGlobalNotification,
  syncWikiLinksAfterNoteRename,
  fetchBacklinksFromBackend,
  fetchOutgoingLinksFromBackend,
} = vi.hoisted(() => ({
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
  listTags: vi.fn(async () => []),
  showGlobalNotification: vi.fn(),
  syncWikiLinksAfterNoteRename: vi.fn(async () => ({
    updatedSources: 0,
    skippedDirtySources: 0,
    failedSources: 0,
    truncated: false,
    scanFailed: false,
  })),
  fetchBacklinksFromBackend: vi.fn(async () => []),
  fetchOutgoingLinksFromBackend: vi.fn(async () => []),
}));

vi.mock('../wikilinkRenameSync', () => ({ syncWikiLinksAfterNoteRename }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification }));
vi.mock('@/utils/notesApi', () => ({
  NotesAPI: { listTags },
}));
vi.mock('../backlinksBackend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backlinksBackend')>();
  return {
    ...actual,
    fetchBacklinksFromBackend,
    fetchOutgoingLinksFromBackend,
  };
});
vi.mock('@/features/notes/noteRelations', () => ({
  NOTE_RELATIONS_CHANGED: 'notes:relations-changed',
  isNoteRelationUsable: () => true,
  noteRelationsService: {
    list: async () => [],
    put: vi.fn(),
    delete: vi.fn(),
    referenceStatus: vi.fn(),
  },
}));

function findNodeByPathOrId(pathOrId: string): DstuNode | undefined {
  const normalized = pathOrId.replace(/^\/+/, '');
  return store.nodes.find(
    (item) => item.path === pathOrId || item.id === pathOrId || item.id === normalized,
  );
}

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: {
    listNotes: vi.fn(async (opts?: { limit?: number }) => {
      const notesOnly = store.nodes.filter((item) => item.type === 'note');
      return {
        ok: true as const,
        value: typeof opts?.limit === 'number' ? notesOnly.slice(0, opts.limit) : notesOnly,
      };
    }),
    searchNotes: vi.fn(async (query: string, limit = 40) => {
      const q = query.trim().toLocaleLowerCase();
      const notesOnly = store.nodes.filter((item) => {
        if (item.type !== 'note') return false;
        if (!q) return true;
        const body = store.contents[item.id] ?? '';
        return item.name.toLocaleLowerCase().includes(q) || body.toLocaleLowerCase().includes(q);
      });
      return {
        ok: true as const,
        value: notesOnly.slice(0, limit),
      };
    }),
    getNoteContent: vi.fn(async (idOrPath: string) => {
      const found = findNodeByPathOrId(idOrPath);
      const key = found?.id ?? idOrPath.replace(/^\/+/, '');
      return {
        ok: true as const,
        value: store.contents[key] ?? '',
      };
    }),
    importMarkdownContent: vi.fn(async () => ({
      ok: false as const,
      error: { toUserMessage: () => 'Not mocked' },
    })),
  },
}));

const dstuMock = vi.hoisted(() => ({
  list: vi.fn(async (_path?: string, options?: { typeFilter?: string; isFavorite?: boolean; offset?: number; limit?: number }) => {
    let items = [...store.nodes];
    if (options?.typeFilter) {
      items = items.filter((item) => item.type === options.typeFilter);
    }
    if (options?.isFavorite) {
      items = items.filter((item) => Boolean(item.metadata?.isFavorite));
    }
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? items.length;
    return { ok: true as const, value: items.slice(offset, offset + limit) };
  }),
  get: vi.fn(async (path: string) => {
    const found = findNodeByPathOrId(path);
    return { ok: true as const, value: found ?? null };
  }),
  getContent: vi.fn(async (path: string) => {
    const found = findNodeByPathOrId(path);
    const key = found?.id ?? path.replace(/^\/+/, '');
    return { ok: true as const, value: store.contents[key] ?? '' };
  }),
  create: vi.fn(async (
    _parentPath: string,
    payload: { type: 'note' | 'mindmap'; name: string; content?: string; metadata?: Record<string, unknown> },
  ) => {
    const id = `created_${store.nodes.length + 1}`;
    const now = Date.now();
    const created: DstuNode = {
      id,
      sourceId: id,
      path: `/${id}`,
      name: payload.name,
      type: payload.type,
      createdAt: now,
      updatedAt: now,
      metadata: payload.metadata ? { ...payload.metadata } : {},
    };
    store.nodes = [...store.nodes, created];
    store.contents[id] = payload.content ?? '';
    return { ok: true as const, value: created };
  }),
  update: vi.fn(async (path: string, content: string) => {
    const found = findNodeByPathOrId(path);
    if (!found) {
      return {
        ok: false as const,
        error: { toUserMessage: () => 'Not found' },
      };
    }
    const updated: DstuNode = {
      ...found,
      updatedAt: found.updatedAt + 10,
    };
    store.nodes = store.nodes.map((item) => (item.id === found.id ? updated : item));
    store.contents[found.id] = content;
    return { ok: true as const, value: updated };
  }),
  setMetadata: vi.fn(async (path: string, patch: Record<string, unknown>) => {
    const found = findNodeByPathOrId(path);
    if (!found) {
      return {
        ok: false as const,
        error: { toUserMessage: () => 'Not found' },
      };
    }
    const nextMeta = {
      ...(found.metadata ?? {}),
      ...patch,
      props: {
        ...((found.metadata?.props as Record<string, unknown> | undefined) ?? {}),
        ...((patch.props as Record<string, unknown> | undefined) ?? {}),
      },
    };
    const updated: DstuNode = {
      ...found,
      updatedAt: found.updatedAt + 10,
      metadata: nextMeta,
    };
    store.nodes = store.nodes.map((item) => (item.id === found.id ? updated : item));
    return { ok: true as const, value: updated };
  }),
  setFavorite: vi.fn(async (path: string, isFavorite: boolean) => {
    const found = findNodeByPathOrId(path);
    if (found) {
      const updated: DstuNode = {
        ...found,
        metadata: { ...(found.metadata ?? {}), isFavorite },
      };
      store.nodes = store.nodes.map((item) => (item.id === found.id ? updated : item));
    }
    return { ok: true as const, value: undefined };
  }),
  rename: vi.fn(async (path: string, newName: string) => {
    const found = findNodeByPathOrId(path);
    const updated: DstuNode = found
      ? { ...found, name: newName, updatedAt: found.updatedAt + 10 }
      : store.nodes[0];
    if (found) {
      store.nodes = store.nodes.map((item) => (item.id === found.id ? updated : item));
    }
    return { ok: true as const, value: updated };
  }),
  delete: vi.fn(async (path: string) => {
    const found = findNodeByPathOrId(path);
    if (found) {
      store.nodes = store.nodes.filter((item) => item.id !== found.id);
    }
    return { ok: true as const, value: undefined };
  }),
  search: vi.fn(async () => ({ ok: true as const, value: [] })),
  watch: vi.fn((_path: string, callback: typeof watchState.callback) => {
    watchState.callback = callback;
    return () => undefined;
  }),
}));

vi.mock('@/dstu', () => ({
  dstu: dstuMock,
  createEmpty: vi.fn(async (opts: { type: 'note' | 'mindmap'; name?: string }) => (
    dstuMock.create('/', { type: opts.type, name: opts.name ?? '未命名笔记' })
  )),
  folderApi,
  trashApi,
  updatedAtToVersionToken: (ms: number) => new Date(ms).toISOString(),
}));

vi.mock('@/features/learning-hub/apps/UnifiedAppPanel', () => ({
  default: function MockUnifiedAppPanel(panelProps: Record<string, unknown>) {
    const id = String(panelProps.resourceId);
    React.useEffect(() => {
      panelMountCounts[id] = (panelMountCounts[id] ?? 0) + 1;
    }, [id]);
    return <div data-testid={`note-editor-${id}`} data-resource-id={id} />;
  },
}));

vi.mock('@/features/mindmap/MindMapContentView', () => ({
  MindMapContentView: (mindmapProps: Record<string, unknown>) => (
    <div data-testid={`mindmap-editor-${String(mindmapProps.resourceId)}`} />
  ),
}));

import {
  MobileHeaderActiveViewSync,
  MobileHeaderProvider,
  UnifiedMobileHeader,
} from '@/components/layout';
import { __resetContentDirtyRegistry } from '@/shared/content/contentDirtyRegistry';
import { resetWorkspaceRegistryForTests } from '../workspaceRegistry';
import { NotesWorkspaceApp } from '../NotesWorkspaceApp';
import { clearPendingNotesFindQueriesForTests } from '@/events/notesFindQuery';
import { clearAmbientRelatedCache } from '@/shared/notes/ambientRelatedService';
import { notesCommands } from '@/command-palette/modules/notes.commands';
import type { DependencyResolver } from '@/command-palette/registry/types';
import { registerEventEntries } from '@/hooks/useEventRegistry';

function makeWindowProps(overrides: Partial<AppWindowProps> = {}): AppWindowProps {
  return {
    windowId: 'notes-sota-window',
    instanceKey: null,
    launchPayload: undefined,
    isActive: true,
    isVisible: true,
    onTitleChange: vi.fn(),
    requestClose: vi.fn(),
    ...overrides,
  };
}

describe('NotesWorkspaceApp Wave-2 SOTA Integration', () => {
  const resizeCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = [];

  function triggerResize(width: number): void {
    act(() => {
      resizeCallbacks.forEach((cb) => cb([{ contentRect: { width } } as ResizeObserverEntry]));
    });
  }

  beforeEach(() => {
    window.localStorage.clear();
    resetWorkspaceRegistryForTests();
    __resetContentDirtyRegistry();
    clearPendingNotesFindQueriesForTests();
    clearAmbientRelatedCache();
    document.querySelectorAll('[data-wb-titlebar-slot]').forEach((el) => el.remove());
    const slot = document.createElement('div');
    slot.setAttribute('data-wb-titlebar-slot', '');
    slot.setAttribute('data-window-id', 'notes-sota-window');
    document.body.appendChild(slot);
    resizeCallbacks.length = 0;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        resizeCallbacks.push(callback);
      }
      observe() {
        // Default desktop wide viewport unless overridden in test
      }
      unobserve() {}
      disconnect() {}
    });

    for (const key of Object.keys(panelMountCounts)) {
      delete panelMountCounts[key];
    }
    store.nodes = [
      {
        id: 'note_1',
        sourceId: 'note_1',
        path: '/course/note_1',
        name: '特征值与特征向量精讲',
        type: 'note',
        createdAt: 1000,
        updatedAt: 2000,
        tags: ['线性代数', '矩阵谱理论'],
        metadata: {
          courseName: '线性代数',
          tags: ['线性代数', '矩阵谱理论'],
          props: {
            courseName: '线性代数',
            mastery: 'learning',
            status: 'in_progress',
          },
        },
      },
      {
        id: 'note_2',
        sourceId: 'note_2',
        path: '/course/note_2',
        name: '实对称矩阵正交对角化错题',
        type: 'note',
        createdAt: 1100,
        updatedAt: 2100,
        tags: ['线性代数', '矩阵谱理论'],
        metadata: {
          courseName: '线性代数',
          tags: ['线性代数', '矩阵谱理论'],
          props: {
            courseName: '线性代数',
            mastery: 'weak',
            status: 'review',
          },
        },
      },
      {
        id: 'note_3',
        sourceId: 'note_3',
        path: '/course/note_3',
        name: '拉格朗日中值定理总结',
        type: 'note',
        createdAt: 1200,
        updatedAt: 2200,
        tags: ['高等数学'],
        metadata: {
          courseName: '高等数学',
          tags: ['高等数学'],
          props: {
            courseName: '高等数学',
            mastery: 'mastered',
            status: 'done',
          },
        },
      },
    ];
    store.contents = {
      note_1: '# 特征值与特征向量\n\n矩阵特征多项式与谱分解推导，关联实对称矩阵正交对角化定理。\n',
      note_2: '# 实对称矩阵正交对角化错题\n\n特征值重数与正交特征向量组施密特正交化步骤以及矩阵谱分解。\n',
      note_3: '# 拉格朗日中值定理\n\n闭区间连续开区间可导导数中值点存在性证明与[[特征值与特征向量精讲]]。\n',
    };
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    document.querySelectorAll('[data-wb-titlebar-slot]').forEach((el) => el.remove());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('toggles Course Knowledge Base view while keeping editor pane mounted and opens clicked note', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');
    await waitFor(() => expect(panelMountCounts.note_1).toBe(1));

    const courseBaseBtn = screen.getByTestId('notes-open-course-base-btn');
    fireEvent.click(courseBaseBtn);

    const host = await screen.findByTestId('notes-course-base-host');
    await waitFor(() => {
      expect(host.querySelector('[data-note-row="note_2"]')).not.toBeNull();
    });

    // Editor PanelGroup stays mounted (hidden via display:none) so state is never lost
    const panesEl = document.getElementById('notes-workspace-panes');
    expect(panesEl?.style.display).toBe('none');
    expect(panelMountCounts.note_1).toBe(1);

    // Single-toolbar contract: no stacked workspaceHeader bar above .ncb-toolbar, and duplicate todayNote action is hidden while sidebar is visible
    expect(within(host).queryByText('课程知识库视图')).toBeNull();
    const backBtn = screen.getByTestId('notes-course-base-back-btn');
    expect(backBtn.closest('.ncb-toolbar')).not.toBeNull();
    expect(within(host).queryByRole('button', { name: '今日笔记' })).toBeNull();

    // Return to editor via merged toolbar button
    fireEvent.click(backBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('notes-course-base-host')).toBeNull();
    });
    expect(panesEl?.style.display).not.toBe('none');

    // Also responds to global notes:open-course-base event and opens clicked note row
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:open-course-base'));
    });
    const reopenedHost = await screen.findByTestId('notes-course-base-host');
    await waitFor(() => {
      expect(reopenedHost.querySelector('[data-note-row="note_2"] .ncb-title-btn')).not.toBeNull();
    });
    const note2TitleBtn = reopenedHost.querySelector<HTMLElement>('[data-note-row="note_2"] .ncb-title-btn')!;
    fireEvent.click(note2TitleBtn);

    await screen.findByTestId('note-editor-note_2');
    expect(screen.queryByTestId('notes-course-base-host')).toBeNull();
  });

  it('idempotently creates and focuses today daily study note via quick button and global event', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');
    const dailyBtn = screen.getByTestId('notes-open-daily-note-btn');
    fireEvent.click(dailyBtn);

    await waitFor(() => {
      expect(dstuMock.create).toHaveBeenCalledTimes(1);
    });
    const createdCall = dstuMock.create.mock.calls[0]?.[1];
    expect(createdCall?.name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await screen.findByTestId('note-editor-created_4');

    // Triggering again via global event reuses today's daily note without duplicate creation
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:open-daily-note'));
    });
    await waitFor(() => {
      expect(dstuMock.create).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('note-editor-created_4')).toBeTruthy();
  });

  it('opens 5k Global Knowledge Graph via notes:open-global-graph and switches local/global scopes', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');

    act(() => {
      window.dispatchEvent(new CustomEvent('notes:open-global-graph'));
    });

    const inspector = await screen.findByTestId('notes-inspector-column');
    expect(inspector.style.display).not.toBe('none');

    const globalBtn = await screen.findByTestId('notes-graph-scope-global');
    const localBtn = await screen.findByTestId('notes-graph-scope-local');
    await waitFor(() => {
      expect(globalBtn.getAttribute('aria-pressed')).toBe('true');
    });

    const graphRoot = globalBtn.closest('.notes-graph-tab');
    expect(graphRoot?.getAttribute('data-graph-scope')).toBe('global');

    // Switch back to local scope cleanly
    fireEvent.click(localBtn);
    await waitFor(() => {
      expect(localBtn.getAttribute('aria-pressed')).toBe('true');
      expect(graphRoot?.getAttribute('data-graph-scope')).toBe('local');
    });
  });

  it('supports same-note side-by-side dual-pane split and cleans up #split mirror on close', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');
    expect(document.querySelectorAll('[data-notes-pane]').length).toBe(1);

    // Split the active note into right pane even when only 1 note tab is open
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:split-right'));
    });

    await waitFor(() => {
      const panes = document.querySelectorAll<HTMLElement>('[data-notes-pane]');
      expect(panes.length).toBe(2);
    });

    const editors = screen.getAllByTestId('note-editor-note_1');
    expect(editors.length).toBe(2);
    expect(document.querySelector('[data-notes-pane="main"]')?.getAttribute('data-resource-id')).toBe('note_1');
    expect(document.querySelector('[data-notes-pane="right"]')?.getAttribute('data-resource-id')).toBe('note_1');

    // Close the #split mirror tab via tab close button and verify single-pane restoration
    const matchingTabs = screen.getAllByRole('tab', { name: /特征值与特征向量精讲|未命名笔记/ });
    expect(matchingTabs.length).toBe(2);
    const mirrorCloseBtn = within(matchingTabs[1].parentElement as HTMLElement).getByRole('button', {
      name: /关闭|Close/i,
    });
    fireEvent.click(mirrorCloseBtn);

    await waitFor(() => {
      expect(document.querySelectorAll('[data-notes-pane]').length).toBe(1);
    });
    expect(screen.getAllByTestId('note-editor-note_1').length).toBe(1);
  });

  it('mounts Ambient Semantic Related Notes in links inspector, inserts wikilinks, and opens split compare', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');

    // Open right inspector on links tab
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:workspace-command', {
        detail: { action: 'toggle-backlinks' },
      }));
    });

    const ambientPanel = await screen.findByTestId('note-ambient-related-panel');
    expect(ambientPanel).toBeTruthy();

    // Desktop non-focus inspector hides redundant inner close button
    const inspector = screen.getByTestId('notes-inspector-column');
    expect(within(inspector).queryByRole('button', { name: /关闭面板|Close panel/i })).toBeNull();

    // Wait for related note_2 ("实对称矩阵正交对角化错题") to surface via TF-IDF/tag overlap
    const ambientItems = await within(ambientPanel).findAllByTestId('note-ambient-item', {}, { timeout: 2500 });
    expect(ambientItems.length).toBeGreaterThan(0);

    // Click "插入双链" and verify cancelable event + OCC fallback append
    const insertBtn = within(ambientItems[0]).getByRole('button', { name: /插入双链|Insert link/i });
    fireEvent.click(insertBtn);

    await waitFor(() => {
      expect(dstuMock.update).toHaveBeenCalled();
    });
    const updatedMarkdown = String(dstuMock.update.mock.calls[0]?.[1] ?? '');
    expect(updatedMarkdown).toContain('[[');

    // Click "打开对照" on related note -> opens right split pane while keeping note_1 on main pane
    const compareBtn = within(ambientItems[0]).getByRole('button', { name: /打开对照|Compare/i });
    fireEvent.click(compareBtn);

    await waitFor(() => {
      expect(document.querySelectorAll('[data-notes-pane]').length).toBe(2);
    });
    expect(screen.getByTestId('note-editor-note_1')).toBeTruthy();
    expect(screen.getByTestId('note-editor-note_2')).toBeTruthy();
  });

  it('prunes navHistory on note deletion and syncs favorite star toggle onto workspace resources', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);

    await screen.findByTestId('note-editor-note_1');

    // Navigate note_1 -> note_2 -> note_3
    fireEvent.click(await screen.findByRole('treeitem', { name: /实对称矩阵正交对角化错题/ }));
    await screen.findByTestId('note-editor-note_2');

    fireEvent.click(await screen.findByRole('treeitem', { name: /拉格朗日中值定理总结/ }));
    await screen.findByTestId('note-editor-note_3');

    // Favorite note_3 via tree context menu and verify setFavorite sync + FavoritesSection visibility
    const note3TreeItem = await screen.findByRole('treeitem', { name: /拉格朗日中值定理总结/ });
    fireEvent.contextMenu(note3TreeItem);
    const favMenuItem = await screen.findByRole('menuitem', { name: /收藏|Favorite/i });
    fireEvent.click(favMenuItem);
    await waitFor(() => {
      expect(dstuMock.setFavorite).toHaveBeenCalledWith(expect.stringMatching(/note_3$/), true);
    });

    // Delete note_2 via tree context menu -> confirm inline delete -> Back skips deleted note_2 and goes straight to note_1
    const note2TreeItem = await screen.findByRole('treeitem', { name: /实对称矩阵正交对角化错题/ });
    fireEvent.contextMenu(note2TreeItem);
    const deleteMenuItem = await screen.findByRole('menuitem', { name: /移入回收站|删除|Move to trash|Delete/i });
    fireEvent.click(deleteMenuItem);

    const explorer = document.querySelector('[data-notes-explorer]') as HTMLElement;
    const confirmBtn = await within(explorer).findByRole('button', { name: /移入回收站|删除|Move to trash|Delete/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(dstuMock.delete).toHaveBeenCalledWith('/course/note_2');
    });

    const backBtn = within(explorer).getByRole('button', { name: /后退|Back/i });
    fireEvent.click(backBtn);

    await screen.findByTestId('note-editor-note_1');
    expect(screen.queryByTestId('note-editor-note_2')).toBeNull();
  });

  it('hides WorkbenchSidebarLayout drawer handle in compact mode while files subscreen is open', async () => {
    render(<NotesWorkspaceApp {...makeWindowProps()} />);
    await screen.findByText('特征值与特征向量精讲');

    // Switch to compact width and open files subscreen via drawer handle
    triggerResize(520);
    const drawerHandle = screen.queryByRole('button', { name: /显示导航|Show navigation/i });
    if (drawerHandle) {
      fireEvent.click(drawerHandle);
    }

    const workspaceRoot = document.querySelector('[data-wb-notes-workspace]');
    await waitFor(() => {
      expect(workspaceRoot?.getAttribute('data-compact')).toBe('true');
      expect(workspaceRoot?.getAttribute('data-explorer-open')).toBe('true');
    });
    expect(document.querySelector('.wb-sys-drawer-handle')).toBeNull();
  });

  it('wires all 6 new command-palette notesCommands end-to-end into NotesWorkspaceApp and skips disk append when editor claims notes:insert-wikilink', async () => {
    render(
      <NotesWorkspaceApp
        {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
      />,
    );
    triggerResize(1360);
    await screen.findByTestId('note-editor-note_1');

    const mockDeps = {
      getCurrentView: () => 'workbench',
      getFocusedWorkbenchAppTypeId: () => 'notes',
    } as unknown as DependencyResolver;

    const runPaletteCommand = (id: string) => {
      const cmd = notesCommands.find((item) => item.id === id);
      expect(cmd, `Expected command ${id} to exist`).toBeDefined();
      act(() => {
        void cmd!.execute(mockDeps);
      });
    };

    // 1. notes.open-course-base -> opens Course Knowledge Base view
    runPaletteCommand('notes.open-course-base');
    expect(await screen.findByTestId('notes-course-base-host')).toBeTruthy();

    // 2. notes.open-daily -> exits course base and creates/opens today's daily study note
    runPaletteCommand('notes.open-daily');
    await waitFor(() => {
      expect(dstuMock.create).toHaveBeenCalledTimes(1);
    });
    await screen.findByTestId('note-editor-created_4');
    expect(screen.queryByTestId('notes-course-base-host')).toBeNull();

    // 3. notes.open-global-graph -> opens inspector on graph tab in global scope
    runPaletteCommand('notes.open-global-graph');
    const globalBtn = await screen.findByTestId('notes-graph-scope-global');
    await waitFor(() => {
      expect(globalBtn.getAttribute('aria-pressed')).toBe('true');
    });

    // 4. notes.toggle-split-pane -> opens right split pane on 1st call, closes back to 1 pane on 2nd call
    expect(document.querySelectorAll('[data-notes-pane]').length).toBe(1);
    runPaletteCommand('notes.toggle-split-pane');
    await waitFor(() => {
      expect(document.querySelectorAll('[data-notes-pane]').length).toBe(2);
    });
    runPaletteCommand('notes.toggle-split-pane');
    await waitFor(() => {
      expect(document.querySelectorAll('[data-notes-pane]').length).toBe(1);
    });

    // 5 & 6. notes.toggle-active-recall & notes.open-inline-copilot -> forward targeted host events
    const recallDetails: Array<{ noteId?: string; paneId?: string }> = [];
    const copilotDetails: Array<{ noteId?: string; paneId?: string }> = [];
    const unlistenCommands = registerEventEntries([
      {
        target: 'window',
        type: 'notes:toggle-active-recall',
        listener: (e: Event) => { recallDetails.push((e as CustomEvent).detail); },
      },
      {
        target: 'window',
        type: 'notes:open-inline-copilot',
        listener: (e: Event) => { copilotDetails.push((e as CustomEvent).detail); },
      },
    ]);
    try {
      runPaletteCommand('notes.toggle-active-recall');
      runPaletteCommand('notes.open-inline-copilot');
      expect(recallDetails).toEqual([{ noteId: 'created_4', paneId: 'main', windowId: 'notes-sota-window' }]);
      expect(copilotDetails).toEqual([{ noteId: 'created_4', paneId: 'main', windowId: 'notes-sota-window' }]);
    } finally {
      unlistenCommands();
    }

    // Switch back to note_1, open links inspector, and verify live editor preventDefault() stops dstu.update fallback
    fireEvent.click(await screen.findByRole('treeitem', { name: /特征值与特征向量精讲/ }));
    await screen.findByTestId('note-editor-note_1');
    act(() => {
      window.dispatchEvent(new CustomEvent('notes:workspace-command', {
        detail: { action: 'toggle-backlinks' },
      }));
    });
    const ambientPanel = await screen.findByTestId('note-ambient-related-panel');
    const ambientItems = await within(ambientPanel).findAllByTestId('note-ambient-item', {}, { timeout: 2500 });
    dstuMock.update.mockClear();

    const unlistenClaim = registerEventEntries([
      {
        target: 'window',
        type: 'notes:insert-wikilink',
        listener: (e: Event) => {
          const detail = (e as CustomEvent<{ noteId?: string; paneId?: string; windowId?: string }>).detail;
          if (detail?.noteId === 'note_1' && detail?.paneId === 'main' && detail.windowId === 'notes-sota-window') {
            e.preventDefault();
          }
        },
      },
    ]);
    try {
      const insertBtn = within(ambientItems[0]).getByRole('button', { name: /插入双链|Insert link/i });
      fireEvent.click(insertBtn);
      await new Promise((r) => setTimeout(r, 30));
      expect(dstuMock.update).not.toHaveBeenCalled();
    } finally {
      unlistenClaim();
    }
  });

  it('hands off compact Files subscreen header to UnifiedMobileHeader on < 768px viewports without double top bars', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 767') || query.includes('767.98'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(
        <MobileHeaderProvider>
          <MobileHeaderActiveViewSync activeView="learning-hub" />
          <UnifiedMobileHeader />
          <NotesWorkspaceApp {...makeWindowProps()} />
        </MobileHeaderProvider>,
      );

      await screen.findByText('特征值与特征向量精讲');
      triggerResize(390);

      const drawerHandle = screen.queryByRole('button', { name: /显示导航|Show navigation/i });
      if (drawerHandle) {
        fireEvent.click(drawerHandle);
      }

      const subscreen = await waitFor(() => {
        const el = document.querySelector('[data-notes-files-subscreen]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

      // Local subscreen header is suppressed because UnifiedMobileHeader hosts the single top bar
      expect(subscreen.querySelector('.notes-files-subscreen-header')).toBeNull();
      const mobileHeader = document.querySelector('[data-mobile-shell="header"]') as HTMLElement;
      expect(mobileHeader).not.toBeNull();
      await waitFor(() => {
        expect(mobileHeader.textContent).toMatch(/文件|Files/);
      });

      // Clicking UnifiedMobileHeader's back button closes the Files subscreen cleanly
      const headerBackBtn = within(mobileHeader).getByRole('button');
      fireEvent.click(headerBackBtn);
      await waitFor(() => {
        expect(document.querySelector('[data-notes-files-subscreen]')).toBeNull();
      });
    } finally {
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    }
  });

  it('isolates subview crashes inside local ErrorBoundary without unmounting or crashing the active note editor', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const poisonPropsMeta: Record<string, unknown> = {
      tags: ['线性代数'],
    };
    Object.defineProperty(poisonPropsMeta, 'props', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('模拟子视图渲染崩溃');
      },
    });
    store.nodes = [
      {
        ...store.nodes[0]!,
        metadata: poisonPropsMeta,
      },
    ];

    try {
      render(
        <NotesWorkspaceApp
          {...makeWindowProps({ launchPayload: { resourceType: 'note', resourceId: 'note_1' } })}
        />,
      );
      triggerResize(1360);
      await screen.findByTestId('note-editor-note_1');

      act(() => {
        window.dispatchEvent(new CustomEvent('notes:open-course-base'));
      });

      const host = await screen.findByTestId('notes-course-base-host');
      await waitFor(() => {
        expect(host.textContent).toMatch(/出错|error|重试|Retry/i);
      });

      // Main editor pane remains alive and mounted (panelMountCounts.note_1 === 1, never crashed!)
      expect(document.getElementById('notes-workspace-panes')).not.toBeNull();
      expect(panelMountCounts.note_1).toBe(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});

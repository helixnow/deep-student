import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';
import { useRecentStore } from '@/stores/recentStore';

const apiMocks = vi.hoisted(() => ({
  list: vi.fn(),
  search: vi.fn(),
  searchInFolder: vi.fn(),
  get: vi.fn(),
}));

vi.mock('@/dstu', () => ({
  folderApi: { getBreadcrumbs: vi.fn(async () => ({ ok: true, value: [] })) },
  trashApi: { listTrash: vi.fn(async () => ({ ok: true, value: [] })) },
}));

vi.mock('@/dstu/api', () => ({
  dstu: {
    list: apiMocks.list,
    search: apiMocks.search,
    searchInFolder: apiMocks.searchInFolder,
    listDeleted: vi.fn(),
    get: apiMocks.get,
  },
}));

vi.mock('@/shared/result', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/result')>(), reportError: vi.fn(),
}));
vi.mock('@/i18n', () => ({ default: { language: 'en-US', t: (key: string) => key } }));

import { createFinderPath, useFinderStore } from '../finderStore';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function node(id: string, size: number): DstuNode {
  return {
    id,
    sourceId: id,
    path: `/${id}`,
    name: id,
    type: 'file',
    size,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('finderStore result handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of Object.values(apiMocks)) mock.mockReset();
    useRecentStore.getState().clearRecent();
    useFinderStore.getState().reset();
    useFinderStore.setState({
      sortBy: 'updatedAt',
      sortOrder: 'desc',
      isLoading: false,
      error: null,
    });
  });

  it.each([
    { folderId: 'fld_science', typeFilter: null },
    { folderId: null, typeFilter: 'file' as const },
  ])('sorts and selects the entire folder across backend pages ($folderId, $typeFilter)', async (path) => {
    const files = Array.from({ length: 511 }, (_, index) => node('f' + index, index));
    files[12] = { ...files[12], name: '__memory_hard_rules__' };
    apiMocks.list.mockImplementation(async (_path, { offset = 0, limit = 50 }) =>
      ({ ok: true, value: files.slice(offset, offset + limit) }));
    useFinderStore.setState({
      currentPath: { viewKind: 'folder', breadcrumbs: [], ...path },
      sortBy: 'size', sortOrder: 'desc',
    });
    await useFinderStore.getState().loadItems();
    useFinderStore.getState().selectAll();
    const { items, selectedIds } = useFinderStore.getState();
    expect(items[0].id).toBe('f510');
    expect(selectedIds.size).toBe(510);
    expect(selectedIds.has('f12')).toBe(false);
    expect(apiMocks.list).toHaveBeenLastCalledWith('/', expect.objectContaining({
      ...(path.folderId ? { folderId: path.folderId } : { typeFilter: path.typeFilter }),
      offset: 500,
    }));
  });

  it('loads and searches trash beyond the first 100 rows before filtering by type', async () => {
    const { trashApi } = await import('@/dstu');
    const files = Array.from({ length: 503 }, (_, index) => node('f' + index, index));
    files[501] = { ...files[501], name: 'Target folder', type: 'folder' };
    files[502] = { ...files[502], name: 'Target file' };
    vi.mocked(trashApi.listTrash).mockImplementation(async (limit = 100, offset = 0) =>
      ({ ok: true, value: files.slice(offset, offset + limit) }));
    useFinderStore.setState({
      currentPath: { viewKind: 'trash', folderId: null, breadcrumbs: [], typeFilter: 'folder' },
    });
    await useFinderStore.getState().loadItems();
    expect(useFinderStore.getState().items.map(item => item.id)).toEqual(['f501']);
    useFinderStore.getState().setSearchQuery('target');
    await useFinderStore.getState().executeSearch();
    expect(useFinderStore.getState().items.map(item => item.id)).toEqual(['f501']);
    expect(useFinderStore.getState().searchMeta?.truncated).toBe(false);
  });

  it('loads notes beyond the first page before publishing the smart folder', async () => {
    const notes = Array.from({ length: 514 }, (_, index) => ({
      ...node('n' + index, 10),
      type: 'note' as const,
      metadata: index >= 512 ? { props: { study_review_date: '2026-12-01' } } : {},
    }));
    const tail = deferred<{ ok: boolean; value: DstuNode[] }>();
    apiMocks.list.mockResolvedValueOnce({ ok: true, value: notes.slice(0, 500) })
      .mockReturnValueOnce(tail.promise);
    useFinderStore.setState({ currentPath: { viewKind: 'folder', typeFilter: 'note', folderId: null, breadcrumbs: [] } });
    const pending = useFinderStore.getState().loadItems();
    await Promise.resolve();
    expect(useFinderStore.getState()).toMatchObject({ isLoading: true, items: [] });
    tail.resolve({ ok: true, value: notes.slice(500) });
    await pending;
    expect(apiMocks.list).toHaveBeenLastCalledWith('/', expect.objectContaining({
      typeFilter: 'note', limit: 500, offset: 500,
    }));
    const { items, isLoading } = useFinderStore.getState();
    expect(isLoading).toBe(false);
    expect(items).toHaveLength(514);
    expect(items.filter(item => item.metadata?.props)).toHaveLength(2);
    expect(items.find(item => item.id === 'n513')?.metadata).toMatchObject({
      props: { study_review_date: '2026-12-01' },
    });
  });

  it('reports second-page errors without publishing a partial review list', async () => {
    apiMocks.list
      .mockResolvedValueOnce({ ok: true, value: Array.from({ length: 500 }, (_, i) => node('n' + i, i)) })
      .mockResolvedValueOnce({ ok: false, error: { message: 'Page unavailable' } });
    useFinderStore.setState({ currentPath: { viewKind: 'folder', typeFilter: 'note', folderId: null, breadcrumbs: [] } });
    await useFinderStore.getState().loadItems();
    expect(useFinderStore.getState()).toMatchObject({ isLoading: false, items: [], error: 'Page unavailable' });
  });

  it('abandons old note pages when the user switches to a physical folder', async () => {
    const oldPage = deferred<{ ok: boolean; value: DstuNode[] }>();
    apiMocks.list.mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ ok: true, value: [node('inFolder', 10)] });
    useFinderStore.setState({ currentPath: { viewKind: 'folder', typeFilter: 'note', folderId: null, breadcrumbs: [] } });
    const pending = useFinderStore.getState().loadItems();
    useFinderStore.setState({ currentPath: { viewKind: 'folder', typeFilter: null, folderId: 'folder_1', breadcrumbs: [] } });
    await useFinderStore.getState().loadItems();
    oldPage.resolve({ ok: true, value: Array.from({ length: 500 }, (_, i) => node('old' + i, i)) });
    await pending;
    expect(apiMocks.list).toHaveBeenCalledTimes(2);
    expect(useFinderStore.getState().items.map(item => item.id)).toEqual(['inFolder']);
  });

  it('updates the matched sentence and target when consecutive queries hit the same note', async () => {
    for (const query of ['ATP', 'NADPH']) {
      const metadata = { snippet: '光反应产生 ATP 和 NADPH。' };
      apiMocks.search.mockResolvedValueOnce({ ok: true, value: [{ ...node('note_1', 10), type: 'note', metadata }] });
      useFinderStore.setState({ searchQuery: query });
      await useFinderStore.getState().executeSearch();
      expect(useFinderStore.getState().items[0]?.metadata).toEqual({ ...metadata, snippetQuery: query });
    }
  });

  it('does not start an empty in-note search when only the title matches', async () => {
    const metadata = { snippet: '光反应产生 ATP 和 NADPH。' };
    apiMocks.search.mockResolvedValueOnce({ ok: true, value: [{ ...node('note_2', 3), name: '课堂', type: 'note', metadata }] });
    useFinderStore.setState({ searchQuery: '课堂' });
    await useFinderStore.getState().executeSearch();
    expect(useFinderStore.getState().items[0]?.metadata).toEqual(metadata);
  });

  it('invalidates visible results, selection and in-flight responses as soon as the input changes', async () => {
    const { setSearchQuery, refresh, select } = useFinderStore.getState();
    const pending = deferred<{ ok: true; value: DstuNode[] }>();
    const old = node('old', 1);
    apiMocks.search.mockResolvedValueOnce({ ok: true, value: [old] }).mockReturnValueOnce(pending.promise);
    setSearchQuery('old');
    await refresh();
    select(old.id, 'single');
    const earlier = refresh({ silent: true });
    setSearchQuery('new');
    expect(useFinderStore.getState()).toMatchObject({
      items: [], selectedIds: new Set(), lastSelectedId: null, searchMeta: null, isLoading: true,
    });
    // The 300 ms debounce has not started the next request yet.
    pending.resolve({ ok: true, value: [old, node('older', 2)] });
    await earlier;
    expect(useFinderStore.getState()).toMatchObject({ items: [], isLoading: true, error: null });
    apiMocks.search.mockResolvedValueOnce({ ok: true, value: [node('new', 3)] });
    await refresh();
    expect(useFinderStore.getState().items.map(item => item.id)).toEqual(['new']);
  });

  it('rejects the first A after A → B → A and restores browsing when a search is cleared', async () => {
    const { setSearchQuery, refresh } = useFinderStore.getState();
    const first = deferred<{ ok: false; error: { message: string } }>();
    const second = deferred<{ ok: true; value: DstuNode[] }>();
    apiMocks.search.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    setSearchQuery('A');
    const old = refresh();
    setSearchQuery('B');
    setSearchQuery('A');
    first.resolve({ ok: false, error: { message: 'stale' } });
    await old;
    expect(useFinderStore.getState()).toMatchObject({ error: null, isLoading: true, searchQuery: 'A' });
    const pending = refresh({ silent: true });
    setSearchQuery('   ');
    second.resolve({ ok: true, value: [node('A', 1)] });
    await pending;
    expect(useFinderStore.getState()).toMatchObject({ isSearching: false, items: [], searchMeta: null });
    apiMocks.list.mockResolvedValueOnce({ ok: true, value: [node('folder member', 2)] });
    await refresh({ silent: true });
    expect(useFinderStore.getState()).toMatchObject({
      isLoading: false, isSearching: false, items: [{ id: 'folder member' }],
    });
  });

  it('searches the selected folder with a trimmed term and keeps a failed search retryable', async () => {
    const { setSearchQuery, refresh, enterFolder } = useFinderStore.getState();
    await enterFolder('fld_target', 'Target');
    apiMocks.searchInFolder.mockResolvedValueOnce({ ok: false, error: { message: 'offline' } })
      .mockResolvedValueOnce({ ok: true, value: [{
        ...node('note_target', 8), type: 'note', metadata: { snippet: '产生 ATP。' },
      }] });
    setSearchQuery('  ATP  ');
    await refresh();
    expect(apiMocks.searchInFolder).toHaveBeenCalledWith('fld_target', 'ATP', expect.objectContaining({ folderId: 'fld_target' }));
    expect(useFinderStore.getState()).toMatchObject({ error: 'offline', isLoading: false, searchQuery: '  ATP  ' });
    await refresh();
    expect(useFinderStore.getState()).toMatchObject({
      error: null, isLoading: false, items: [{ metadata: { snippetQuery: 'ATP' } }],
    });
    setSearchQuery('ATP');
    expect(useFinderStore.getState().items).toHaveLength(1);
  });

  it('refreshes membership, tags and source even without a note timestamp change and never targets stale index text', async () => {
    const { setSearchQuery, refresh } = useFinderStore.getState();
    setSearchQuery('ATP');
    for (const metadata of [
      { tags: [], isMemory: false },
      { tags: [], isMemory: true },
      { tags: ['_type:study'], isMemory: true },
      { tags: ['_type:study'], isMemory: true, matchSource: 'index' },
    ]) {
      apiMocks.search.mockResolvedValueOnce({ ok: true, value: [{
        ...node('same', 4), type: 'note', metadata: { ...metadata, snippet: '产生 ATP。' },
      }] });
      await refresh({ silent: true });
      const actual = useFinderStore.getState().items[0]?.metadata;
      expect(actual).toMatchObject(metadata);
      expect(actual?.snippetQuery).toBe(metadata.matchSource ? undefined : 'ATP');
    }
  });

  it.each(['', 'ATP'])('keeps recent visits on an outage, retries the current name and prunes only missing IDs (%s)', async term => {
    const { quickAccessNavigate, setSearchQuery, refresh } = useFinderStore.getState();
    useRecentStore.getState().addRecent({ id: 'file_x', type: 'file', path: '/old/x.txt', name: 'old' });
    quickAccessNavigate('recent');
    setSearchQuery(term);
    const missing = { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } };
    apiMocks.get.mockResolvedValueOnce(missing).mockResolvedValueOnce({ ok: false, error: { code: 'NETWORK', message: 'offline' } });
    await refresh();
    expect(useRecentStore.getState().getRecentItems()).toHaveLength(1);
    expect(useFinderStore.getState()).toMatchObject({ isLoading: false, error: 'offline', searchQuery: term });
    apiMocks.get.mockResolvedValueOnce(missing).mockResolvedValueOnce({ ok: true, value: { ...node('file_x', 8), name: 'ATP.txt' } });
    await refresh();
    expect(apiMocks.get).toHaveBeenLastCalledWith('/file_x');
    expect(useFinderStore.getState()).toMatchObject({ items: [{ name: 'ATP.txt' }], error: null });
    apiMocks.get.mockResolvedValue(missing);
    await refresh();
    expect(useRecentStore.getState().getRecentItems()).toEqual([]);
    expect(useFinderStore.getState()).toMatchObject({ items: [], error: null });
  });

  it('does not prune a recent resource from a superseded browse request during search', async () => {
    const { quickAccessNavigate, setSearchQuery, refresh } = useFinderStore.getState();
    useRecentStore.getState().addRecent({ id: 'file_x', type: 'file', path: '/file_x', name: 'ATP' });
    quickAccessNavigate('recent');
    const pending = deferred<{ ok: false; error: { code: string; message: string } }>();
    apiMocks.get.mockReturnValue(pending.promise);
    const request = refresh();
    await vi.waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
    setSearchQuery('ATP');
    pending.resolve({ ok: false, error: { code: 'NOT_FOUND', message: 'gone' } });
    await request;
    expect(useRecentStore.getState().getRecentItems()).toHaveLength(1);
    expect(useFinderStore.getState()).toMatchObject({ items: [], isLoading: true, searchQuery: 'ATP' });
  });

  it('preserves a newer visit to the same ID during a delayed lookup', async () => {
    const { quickAccessNavigate, setSearchQuery, refresh } = useFinderStore.getState();
    const item = { id: 'file_x', type: 'file' as const, path: '/file_x', name: 'old' };
    useRecentStore.getState().addRecent(item);
    quickAccessNavigate('recent');
    setSearchQuery('ATP');
    const pending = deferred<{ ok: false; error: { code: string; message: string } }>();
    apiMocks.get.mockReturnValueOnce(pending.promise);
    const request = refresh();
    await vi.waitFor(() => expect(apiMocks.get).toHaveBeenCalled());
    useRecentStore.getState().addRecent({ ...item, name: 'ATP' });
    pending.resolve({ ok: false, error: { code: 'NOT_FOUND', message: 'gone' } });
    await request;
    expect(useRecentStore.getState().getRecentItems()).toMatchObject([{ name: 'ATP' }]);
  });

  it('applies Finder front-end sorting to search results', async () => {
    apiMocks.search.mockResolvedValue({
      ok: true,
      value: [node('large', 300), node('small', 10), node('medium', 80)],
    });
    useFinderStore.setState({
      searchQuery: 'file',
      isSearching: true,
      sortBy: 'size',
      sortOrder: 'asc',
    });

    await useFinderStore.getState().executeSearch();

    expect(apiMocks.search).toHaveBeenCalledWith(
      'file',
      expect.objectContaining({ sortBy: 'name', sortOrder: 'asc' }),
    );
    expect(useFinderStore.getState().items.map((item) => item.id)).toEqual([
      'small',
      'medium',
      'large',
    ]);
  });

  it('keeps the in-flight list request and history when a shortcut is clicked twice', async () => {
    const page = deferred<{ ok: true; value: DstuNode[] }>();
    apiMocks.list.mockReturnValueOnce(page.promise);
    const { quickAccessNavigate, loadItems } = useFinderStore.getState();
    quickAccessNavigate('notes');
    const loading = loadItems();
    quickAccessNavigate('notes');
    page.resolve({ ok: true, value: [node('n1', 1)] });
    await loading;
    expect(useFinderStore.getState()).toMatchObject({
      isLoading: false, items: [node('n1', 1)], historyIndex: 1,
    });
  });

  it('drops obsolete search results during input debounce and clears search rows on same-view navigation', async () => {
    const old = deferred<{ ok: true; value: DstuNode[] }>();
    apiMocks.search.mockReturnValueOnce(old.promise);
    const { setSearchQuery, executeSearch, quickAccessNavigate } = useFinderStore.getState();
    setSearchQuery('old');
    const searching = executeSearch();
    setSearchQuery('fresh');
    old.resolve({ ok: true, value: [node('old', 1)] });
    await searching;
    expect(useFinderStore.getState().items).toEqual([]);
    apiMocks.search.mockResolvedValueOnce({ ok: true, value: [node('fresh', 1)] });
    await executeSearch();
    expect(useFinderStore.getState().items).toEqual([node('fresh', 1)]);
    quickAccessNavigate('allFiles');
    expect(useFinderStore.getState()).toMatchObject({ searchQuery: '', isSearching: false, items: [] });
  });

  it('ignores a stale load failure after a newer load has started', async () => {
    const staleLoad = deferred<{ ok: false; error: { message: string } }>();
    const currentLoad = deferred<{ ok: true; value: DstuNode[] }>();
    apiMocks.list
      .mockReturnValueOnce(staleLoad.promise)
      .mockReturnValueOnce(currentLoad.promise);

    const preserved = node('preserved', 1);
    useFinderStore.setState({ items: [preserved] });

    const stalePromise = useFinderStore.getState().loadItems();
    const currentPromise = useFinderStore.getState().loadItems();

    staleLoad.resolve({ ok: false, error: { message: 'stale failure' } });
    await stalePromise;

    expect(useFinderStore.getState()).toMatchObject({
      items: [preserved],
      error: null,
      isLoading: true,
    });

    const fresh = node('fresh', 2);
    currentLoad.resolve({ ok: true, value: [fresh] });
    await currentPromise;

    expect(useFinderStore.getState()).toMatchObject({
      items: [fresh],
      error: null,
      isLoading: false,
    });
  });

  it('filters out internal __*__ memory system nodes in Finder folders, search, and Trash while keeping legitimate user files', async () => {
    const { trashApi } = await import('@/dstu');
    const mixedNodes: DstuNode[] = [
      node('normal-note', 100),
      { ...node('py-init', 40), name: '__init__.py', path: '/代码/__init__.py' },
      { ...node('sys-rules', 50), name: '__memory_hard_rules__', path: '/记忆/__memory_hard_rules__' },
      { ...node('sys-profile', 60), name: '__learner_profile__.md', path: '/记忆/__learner_profile__.md' },
      { ...node('sys-user', 60), name: '# __user_profile__', path: '/记忆/__user_profile__' },
      { ...node('sys-folder', 0), name: '__system__', path: '/记忆/__system__', type: 'folder' },
      { ...node('sys-cat', 30), name: '__cat_path:math__', path: '/记忆/__cat_path:math__' },
      { ...node('nested-sys', 30), name: 'snapshot', path: '/记忆/__system__/snapshot' },
    ];

    apiMocks.list.mockResolvedValueOnce({ ok: true, value: mixedNodes });
    await useFinderStore.getState().loadItems();
    expect(useFinderStore.getState().items.map((item) => item.id).sort()).toEqual([
      'normal-note',
      'py-init',
    ]);

    apiMocks.search.mockResolvedValueOnce({ ok: true, value: mixedNodes });
    useFinderStore.setState({ searchQuery: 'profile', isSearching: true });
    await useFinderStore.getState().executeSearch();
    expect(useFinderStore.getState().items.map((item) => item.id).sort()).toEqual([
      'normal-note',
      'py-init',
    ]);

    vi.mocked(trashApi.listTrash).mockResolvedValueOnce({ ok: true, value: mixedNodes });
    useFinderStore.setState({
      searchQuery: '',
      isSearching: false,
      currentPath: createFinderPath({ viewKind: 'trash' }),
    });
    await useFinderStore.getState().loadItems();
    expect(useFinderStore.getState().items.map((item) => item.id).sort()).toEqual([
      'normal-note',
      'py-init',
    ]);
  });
});

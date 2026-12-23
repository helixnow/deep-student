import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AnkiLibraryCard, AnkiLibraryListResponse } from '@/types';

const mocks = vi.hoisted(() => ({
  deleteCard: vi.fn(),
  enqueueCard: vi.fn(),
  listCards: vi.fn(),
  requestDueRefresh: vi.fn(),
  resetProgress: vi.fn(),
  startBatchSession: vi.fn(),
  suspendCard: vi.fn(),
  undoLastReview: vi.fn(),
  unsuspendCard: vi.fn(),
  updateLibraryCard: vi.fn(),
  invoke: vi.fn(),
  pickSingleFile: vi.fn(),
  readTextFile: vi.fn(),
  saveTextFile: vi.fn(),
  saveAnkiCards: vi.fn(),
  showGlobalNotification: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (
        key === 'library.import.success'
        && typeof fallback === 'object'
        && fallback !== null
        && 'count' in fallback
      ) {
        return `成功导入 ${String(fallback.count)} 张卡片`;
      }
      return {
        'library.title': '卡片库',
        'library.loading': '加载中…',
        'library.total': '卡片总数',
        'library.refresh': '刷新',
        'library.searchLabel': '搜索卡片',
        'library.searchPlaceholder': '搜索正面 / 背面 / 标签',
        'library.search': '搜索',
        'library.dismiss': '关闭',
        'library.retry': '重试',
        'library.empty': '库中暂无卡片',
        'library.state.notEnqueued': '未入队',
        'library.state.new': '新卡',
        'library.state.review': '复习中',
        'library.startReview': '复习',
        'library.enqueue': '入队',
        'library.resume': '恢复',
        'library.suspend': '暂停',
        'library.delete': '删除',
        'library.previous': '上一页',
        'library.next': '下一页',
        'library.confirmDelete': '确定删除这张卡片吗？',
        'library.deck.label': '牌组',
        'library.deck.all': '全部牌组',
        'library.deck.ungrouped': '未分组',
        'common:cancel': '取消',
      }[key] ?? (typeof fallback === 'string' ? fallback : key);
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/utils/chatApi', () => ({
  deleteAnkiCard: mocks.deleteCard,
  enqueueAnkiLibraryCard: mocks.enqueueCard,
  listAnkiLibraryCards: mocks.listCards,
  resetFsrsCardProgress: mocks.resetProgress,
  suspendFsrsCard: mocks.suspendCard,
  undoFsrsLastReview: mocks.undoLastReview,
  unsuspendFsrsCard: mocks.unsuspendCard,
  updateAnkiLibraryCard: mocks.updateLibraryCard,
}));

vi.mock('@/features/flashcards/store/fsrsReviewStore', () => ({
  useFsrsReviewStore: (selector: (state: Record<string, unknown>) => unknown) => selector({
    startBatchSession: mocks.startBatchSession,
  }),
}));

vi.mock('@/features/flashcards/events', () => ({
  FSRS_LIBRARY_REFRESH_EVENT: 'fsrs:library-refresh',
  requestFlashcardsDueRefresh: mocks.requestDueRefresh,
}));

vi.mock('@/utils/fileManager', () => ({
  isVirtualUri: (path: string) => path.startsWith('content://'),
  extractFileName: (path: string) => path.split('/').pop() ?? '',
  usesAndroidSaf: () => false,
  fileManager: {
    pickSingleFile: mocks.pickSingleFile,
    readTextFile: mocks.readTextFile,
    saveTextFile: mocks.saveTextFile,
  },
}));

vi.mock('@/utils/urlOpener', () => ({
  isTauriEnvironment: () => true,
  openUrl: vi.fn(),
}));

vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: mocks.saveAnkiCards,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: mocks.showGlobalNotification,
}));

import { LibraryScreen } from '@/features/flashcards/screens/LibraryScreen';
import { useFlashcardsLibraryStore } from '@/features/flashcards/store/libraryStore';

function card(
  id: string,
  scheduling: Partial<Pick<
    AnkiLibraryCard,
    'stateId' | 'state' | 'dueMs' | 'suspended' | 'enqueued' | 'isDue'
  >> = {},
): AnkiLibraryCard {
  return {
    id,
    task_id: `task-${id}`,
    front: `front ${id}`,
    back: `back ${id}`,
    tags: [],
    images: [],
    created_at: '2026-07-14T00:00:00Z',
    updated_at: '2026-07-14T00:00:00Z',
    suspended: false,
    enqueued: false,
    isDue: false,
    ...scheduling,
  };
}

function response(items: AnkiLibraryCard[], total = items.length, page = 1): AnkiLibraryListResponse {
  return { items, total, page, pageSize: 20 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

describe('LibraryScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFlashcardsLibraryStore.getState().reset();
    mocks.deleteCard.mockResolvedValue(true);
    mocks.enqueueCard.mockResolvedValue({ enqueued: 1 });
    mocks.startBatchSession.mockResolvedValue(true);
    mocks.suspendCard.mockResolvedValue({ state: {}, changed: true });
    mocks.unsuspendCard.mockResolvedValue({ state: {}, changed: true });
    mocks.pickSingleFile.mockResolvedValue('/tmp/deck.apkg');
    mocks.invoke.mockResolvedValue({ importedCards: 12 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('refreshes both the due badge and the filter count at the next active card deadline', async () => {
    vi.useFakeTimers();
    try {
      const dueMs = Date.now() + 10_000;
      mocks.listCards.mockImplementation(async () => {
        const isDue = Date.now() >= dueMs;
        return {
          ...response([
            card('new', { enqueued: true, state: 0, dueMs: dueMs - 5000 }),
            card('paused', { enqueued: true, state: 2, suspended: true, dueMs: dueMs - 4000 }),
            card('step', { enqueued: true, state: 1, dueMs, isDue }),
          ]),
          statusCounts: { all: 3, new: 1, learning: 1, suspended: 1, review: 0, notEnqueued: 0, due: Number(isDue) },
        };
      });
      await act(async () => { render(<LibraryScreen />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(9999); });
      expect(mocks.listCards).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('library.state.due')).toBeNull();
      expect(screen.getByTestId('fc-lib-filter-due')).not.toHaveTextContent('1');
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getByText('library.state.due')).toHaveAttribute('data-status', 'due');
      expect(screen.getByTestId('fc-lib-filter-due')).toHaveTextContent('1');
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.listCards).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers deadline requests while hidden and catches up on return', async () => {
    vi.useFakeTimers();
    try {
      const dueMs = Date.now() + 5000;
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      mocks.listCards.mockImplementation(async () => response([
        card('review', { enqueued: true, state: 2, dueMs, isDue: Date.now() >= dueMs }),
      ]));
      await act(async () => { render(<LibraryScreen />); });
      hidden.mockReturnValue(true);
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(mocks.listCards).toHaveBeenCalledTimes(1);
      hidden.mockReturnValue(false);
      await act(async () => { fireEvent(document, new Event('visibilitychange')); });
      expect(mocks.listCards).toHaveBeenCalledTimes(2);
      expect(screen.getByText('library.state.due')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('paginates and resets to page one when a search is submitted', async () => {
    mocks.listCards.mockImplementation(async ({ page, search }: { page?: number; search?: string }) => {
      if (search === 'needle') return response([card('search-result')], 1, 1);
      if (page === 2) return response([card('page-two')], 21, 2);
      return response([card('page-one')], 21, 1);
    });

    render(<LibraryScreen />);
    expect(await screen.findByText('front page-one')).toBeInTheDocument();
    expect(mocks.listCards).toHaveBeenCalledWith({
      search: undefined,
      page: 1,
      page_size: 20,
      include_decks: true,
    });

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('front page-two')).toBeInTheDocument();
    expect(mocks.listCards).toHaveBeenLastCalledWith({
      search: undefined,
      page: 2,
      page_size: 20,
      include_decks: true,
    });

    fireEvent.change(screen.getByPlaceholderText('搜索正面 / 背面 / 标签'), {
      target: { value: ' needle ' },
    });
    fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索卡片' }), { key: 'Enter' });
    expect(await screen.findByText('front search-result')).toBeInTheDocument();
    expect(mocks.listCards).toHaveBeenLastCalledWith({
      search: 'needle',
      page: 1,
      page_size: 20,
      include_decks: true,
    });
  });

  it('filters by deck (subdecks included) once the library has more than one deck', async () => {
    const decks = [
      { name: '数学::极限', all: 3, due: 1, new: 1, notEnqueued: 1 },
      { name: '数学::导数', all: 2, due: 0, new: 2, notEnqueued: 0 },
      { name: '', all: 1, due: 0, new: 0, notEnqueued: 1 },
    ];
    mocks.listCards.mockImplementation(async ({ deck }: { deck?: string }) => ({
      ...response([card(deck === undefined ? 'any-deck' : `deck-${deck || 'none'}`)], 1, 1),
      decks,
    }));

    render(<LibraryScreen />);
    expect(await screen.findByText('front any-deck')).toBeInTheDocument();
    const select = screen.getByTestId('fc-lib-deck-select');
    fireEvent.click(select);
    // 父牌组默认折叠，仅展示根级牌组；展开后才显示子牌组
    expect(screen.getAllByRole('menuitem').map((option) => option.textContent)).toEqual([
      '全部牌组6',
      '数学5',
      '未分组1',
    ]);
    fireEvent.click(screen.getByTestId('fc-lib-deck-toggle-数学'));
    expect(screen.getAllByRole('menuitem').map((option) => option.textContent)).toEqual([
      '全部牌组6',
      '数学5',
      '导数2',
      '极限3',
      '未分组1',
    ]);

    fireEvent.click(screen.getByTestId('fc-lib-deck-option-数学'));
    expect(await screen.findByText('front deck-数学')).toBeInTheDocument();
    expect(mocks.listCards).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1, deck: '数学' }));

    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
    fireEvent.click(screen.getByTestId('fc-lib-deck-option-ungrouped'));
    expect(await screen.findByText('front deck-none')).toBeInTheDocument();
    expect(mocks.listCards).toHaveBeenLastCalledWith(expect.objectContaining({ deck: '' }));

    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
    fireEvent.click(screen.getByTestId('fc-lib-deck-option-all'));
    expect(await screen.findByText('front any-deck')).toBeInTheDocument();
    expect(useFlashcardsLibraryStore.getState().deckFilter).toBeNull();
  });

  it('ignores a stale page response that resolves after a newer search', async () => {
    const pageTwo = deferred<AnkiLibraryListResponse>();
    const searchResult = deferred<AnkiLibraryListResponse>();
    mocks.listCards.mockImplementation(({ page, search }: { page?: number; search?: string }) => {
      if (search === 'latest') return searchResult.promise;
      if (page === 2) return pageTwo.promise;
      return Promise.resolve(response([card('page-one')], 21, 1));
    });

    render(<LibraryScreen />);
    expect(await screen.findByText('front page-one')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));

    fireEvent.change(screen.getByPlaceholderText('搜索正面 / 背面 / 标签'), {
      target: { value: 'latest' },
    });
    fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索卡片' }), { key: 'Enter' });
    searchResult.resolve(response([card('latest')], 1, 1));
    expect(await screen.findByText('front latest')).toBeInTheDocument();

    pageTwo.resolve(response([card('stale-page-two')], 21, 2));
    await Promise.resolve();
    expect(screen.queryByText('front stale-page-two')).not.toBeInTheDocument();
    expect(screen.getByText('front latest')).toBeInTheDocument();
  });

  it('enqueues without opening a session, then starts review after refresh', async () => {
    const unqueued = card('queue-me');
    const enqueued = card('queue-me', {
      enqueued: true,
      stateId: 'state-queue-me',
      state: 0,
    });
    mocks.listCards
      .mockResolvedValueOnce(response([unqueued]))
      .mockResolvedValue(response([enqueued]));

    render(<LibraryScreen />);
    expect(await screen.findByTestId('schedule-state-queue-me')).toHaveTextContent('未入队');
    fireEvent.click(screen.getByRole('button', { name: '入队' }));

    await waitFor(() => expect(mocks.enqueueCard).toHaveBeenCalledWith('queue-me'));
    expect(mocks.requestDueRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.startBatchSession).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('schedule-state-queue-me')).toHaveTextContent('新卡'));

    fireEvent.click(screen.getByRole('button', { name: '复习' }));
    expect(mocks.startBatchSession).toHaveBeenCalledWith(
      ['queue-me'],
      [expect.objectContaining({ id: 'state-queue-me', ankiCardId: 'queue-me' })],
    );
  });

  it('pauses, resumes, and confirms deletion through row actions', async () => {
    const active = card('active', {
      enqueued: true,
      stateId: 'state-active',
      state: 2,
    });
    const paused = card('paused', {
      enqueued: true,
      stateId: 'state-paused',
      state: 2,
      suspended: true,
    });
    mocks.listCards.mockResolvedValue(response([active, paused]));

    render(<LibraryScreen />);
    expect(await screen.findByText('front active')).toBeInTheDocument();

    const activeRow = screen.getByText('front active').closest('li');
    const pausedRow = screen.getByText('front paused').closest('li');
    expect(activeRow).not.toBeNull();
    expect(pausedRow).not.toBeNull();

    fireEvent.click(within(activeRow as HTMLElement).getByRole('button', { name: '暂停' }));
    await waitFor(() => expect(mocks.suspendCard).toHaveBeenCalledWith('state-active'));

    const refreshedPausedRow = await waitFor(() => {
      const row = screen.getByText('front paused').closest('li');
      expect(row).not.toBeNull();
      expect(within(row as HTMLElement).getByRole('button', { name: '恢复' })).toBeEnabled();
      return row as HTMLElement;
    });
    fireEvent.click(within(refreshedPausedRow).getByRole('button', { name: '恢复' }));
    await waitFor(() => expect(mocks.unsuspendCard).toHaveBeenCalledWith('state-paused'));

    const refreshedActiveRow = await waitFor(() => {
      const row = screen.getByText('front active').closest('li');
      expect(row).not.toBeNull();
      expect(within(row as HTMLElement).getByRole('button', { name: '删除' })).toBeEnabled();
      return row as HTMLElement;
    });
    fireEvent.click(within(refreshedActiveRow).getByRole('button', { name: '删除' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(mocks.deleteCard).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(mocks.deleteCard).toHaveBeenCalledWith('active'));
  });

  it('imports an .apkg from the empty-library entry and refreshes the due queue', async () => {
    mocks.listCards.mockResolvedValue(response([]));

    render(<LibraryScreen />);
    expect(await screen.findByText('库中暂无卡片')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'library.import.apkg' }));
    expect(screen.getByTestId('fc-lib-import-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fc-lib-apkg-choose-btn'));

    await waitFor(() => {
      expect(mocks.pickSingleFile).toHaveBeenCalledWith({
        title: expect.stringContaining('.apkg'),
        filters: [{ name: 'Anki Deck', extensions: ['apkg'] }],
      });
      expect(mocks.invoke).toHaveBeenCalledWith('import_apkg_to_library', {
        path: '/tmp/deck.apkg',
      });
    });
    expect(mocks.requestDueRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.listCards).toHaveBeenCalledTimes(2);
    expect(mocks.showGlobalNotification).toHaveBeenCalledWith(
      'success',
      '成功导入 12 张卡片',
    );
  });

  it('exports the submitted search, with explicit selection taking precedence and no empty fallback', async () => {
    const matches = [card('stationary'), card('stationery')];
    mocks.listCards.mockImplementation(async ({ search }) => response(
      search === 'spelling' ? matches : search ? [] : [...matches, card('other')],
    ));
    mocks.saveTextFile.mockResolvedValue({ canceled: false, path: '/tmp/flashcards.csv' });
    render(<LibraryScreen />);
    await screen.findByText('front other');
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'spelling' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByText('front other')).toBeNull());
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    const csv = await screen.findByTestId('fc-lib-export-csv');
    expect(csv).toHaveTextContent('library.export.csvFiltered');
    expect(screen.getByTestId('fc-lib-export-apkg')).toHaveTextContent('library.export.filtered');
    fireEvent.click(csv);
    await waitFor(() => expect(mocks.saveTextFile).toHaveBeenCalledTimes(1));
    expect(mocks.listCards).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'spelling', page_size: 200 }));
    expect(mocks.saveTextFile.mock.calls[0][0].content).toContain('front stationery');
    expect(mocks.saveTextFile.mock.calls[0][0].content).toContain('front stationary');
    expect(mocks.saveTextFile.mock.calls[0][0].content).not.toContain('front other');

    const row = screen.getByText('front stationary').closest('li')!;
    fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    const selectedCsv = await screen.findByTestId('fc-lib-export-csv');
    expect(selectedCsv).toHaveTextContent('library.export.csvSelected');
    fireEvent.click(selectedCsv);
    await waitFor(() => expect(mocks.saveTextFile).toHaveBeenCalledTimes(2));
    expect(mocks.saveTextFile.mock.calls[1][0].content).toContain('front stationary');
    expect(mocks.saveTextFile.mock.calls[1][0].content).not.toContain('front stationery');

    fireEvent.change(search, { target: { value: 'missing' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await screen.findByText('library.noMatches');
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    const emptyCsv = await screen.findByTestId('fc-lib-export-csv');
    expect(emptyCsv).toBeDisabled();
    fireEvent.click(emptyCsv);
    expect(mocks.saveTextFile).toHaveBeenCalledTimes(2);
  });

  it('distinguishes requesting a CSV download from saving a local file', async () => {
    mocks.listCards.mockResolvedValue(response([card('c1')]));
    mocks.saveTextFile.mockResolvedValue({ canceled: false, path: 'flashcards.csv', downloadRequested: true });
    render(<LibraryScreen />);
    await screen.findByText('front c1');
    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(await screen.findByTestId('fc-lib-export-csv'));
    await waitFor(() => expect(mocks.showGlobalNotification).toHaveBeenLastCalledWith('info', 'common:downloadRequested'));
  });

  it('supports CSV import and CSV export directly on LibraryScreen without APKG invocation', async () => {
    mocks.listCards.mockResolvedValue(response([
      card('c1', { enqueued: true, state: 2 }),
    ]));
    mocks.saveTextFile.mockResolvedValue({ canceled: false, path: '/tmp/flashcards.csv' });

    render(<LibraryScreen />);
    await screen.findByText('front c1');

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(await screen.findByTestId('fc-lib-export-csv'));
    await waitFor(() => {
      expect(mocks.saveTextFile).toHaveBeenCalledWith(expect.objectContaining({
        defaultFileName: 'flashcards.csv',
        content: expect.stringContaining('\uFEFFFront,Back,Tags,Deck,Type\r\nfront c1,back c1,'),
      }));
    });
    expect(mocks.invoke).not.toHaveBeenCalled();

    mocks.pickSingleFile.mockResolvedValueOnce('/tmp/import.csv');
    mocks.readTextFile.mockResolvedValueOnce('Front,Back,Tags\r\nNew Front,New Back,t1');
    mocks.saveAnkiCards.mockResolvedValueOnce({ savedIds: ['new-1'], taskId: 'task-csv' });
    mocks.invoke.mockResolvedValueOnce({ states: [{ id: 'st-1' }] });

    fireEvent.click(screen.getByTestId('fc-lib-more-actions'));
    fireEvent.click(await screen.findByTestId('fc-lib-import-csv'));
    expect(screen.getByTestId('fc-lib-import-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('fc-lib-csv-choose-btn'));
    expect(await screen.findByTestId('fc-lib-csv-confirm-banner')).toBeInTheDocument();
    expect(mocks.saveAnkiCards).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('fc-lib-csv-confirm-btn'));
    await waitFor(() => {
      expect(mocks.saveAnkiCards).toHaveBeenCalledWith({
        cards: [{
          front: 'New Front',
          back: 'New Back',
          extra_fields: { _source_origin: 'csv_import' },
          tags: ['t1'],
          images: [],
        }],
      });
      expect(mocks.invoke).toHaveBeenCalledWith('fsrs_enqueue_cards', {
        ankiCardIds: ['new-1'],
      });
    });
    expect(mocks.requestDueRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.showGlobalNotification).toHaveBeenCalledWith('success', 'library.import.csvSuccess');
  });
});

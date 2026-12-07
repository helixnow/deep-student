import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const saveAnkiCardsMock = vi.hoisted(() => vi.fn());
const enqueueAnkiLibraryCardMock = vi.hoisted(() => vi.fn());
const listAnkiLibraryCardsMock = vi.hoisted(() => vi.fn());
const requestFlashcardsDueRefreshMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: saveAnkiCardsMock,
  },
}));
vi.mock('@/utils/chatApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/chatApi')>()),
  enqueueAnkiLibraryCard: enqueueAnkiLibraryCardMock,
  listAnkiLibraryCards: listAnkiLibraryCardsMock,
}));
vi.mock('../../events', () => ({
  requestFlashcardsDueRefresh: requestFlashcardsDueRefreshMock,
}));

import {
  resolveMobileDialogPickTarget,
  useFlashcardsLibraryStore,
} from '../libraryStore';

describe('libraryStore persistence & mobile dialog pick normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useFlashcardsLibraryStore.getState().reset();
    listAnkiLibraryCardsMock.mockResolvedValue({
      items: [],
      total: 0,
      statusCounts: { all: 0, due: 0, new: 0, learning: 0, review: 0, suspended: 0 },
      decks: [],
    });
  });

  it('normalizes file:// URIs and missing leading slash in resolveMobileDialogPickTarget', () => {
    expect(
      resolveMobileDialogPickTarget('file:///deep-student/tmp/dialog-picks/run1/deck.apkg'),
    ).toEqual({
      dirPath: '/deep-student/tmp/dialog-picks/run1',
      filePath: '/deep-student/tmp/dialog-picks/run1/deck.apkg',
    });
    expect(
      resolveMobileDialogPickTarget('file://localhost/deep-student/tmp/dialog-picks/run2/cards.csv'),
    ).toEqual({
      dirPath: '/deep-student/tmp/dialog-picks/run2',
      filePath: '/deep-student/tmp/dialog-picks/run2/cards.csv',
    });
    expect(
      resolveMobileDialogPickTarget('deep-student/tmp/dialog-picks/run3/cards.csv'),
    ).toEqual({
      dirPath: '/deep-student/tmp/dialog-picks/run3',
      filePath: '/deep-student/tmp/dialog-picks/run3/cards.csv',
    });
    expect(
      resolveMobileDialogPickTarget('file:///deep-student/tmp/dialog-picks/../escape.csv'),
    ).toBeNull();
    expect(resolveMobileDialogPickTarget('file:///tmp/other/deck.apkg')).toBeNull();
  });

  it('refreshes library and returns true with warning actionError when createCard persists but enqueue fails', async () => {
    saveAnkiCardsMock.mockResolvedValue({ savedIds: ['card_saved_1'] });
    enqueueAnkiLibraryCardMock.mockRejectedValue(new Error('queue busy'));

    const ok = await useFlashcardsLibraryStore.getState().createCard({
      front: '什么是死锁？',
      back: '多个进程因循环等待资源而永久阻塞。',
    });

    expect(ok).toBe(true);
    expect(requestFlashcardsDueRefreshMock).toHaveBeenCalledTimes(1);
    expect(listAnkiLibraryCardsMock).toHaveBeenCalledTimes(1);
    expect(useFlashcardsLibraryStore.getState().actionError).toContain('queue busy');
  });

  it('refreshes library in finally when importCsv persists cards before fsrs_enqueue_cards throws', async () => {
    saveAnkiCardsMock.mockResolvedValue({ savedIds: ['csv_card_1'] });
    invokeMock.mockRejectedValue(new Error('fsrs enqueue failed'));

    const outcome = await useFlashcardsLibraryStore.getState().importCsv({
      rawText: 'Front,Back\n什么是进程,资源分配基本单位\n',
    });

    expect(outcome.status).toBe('failed');
    expect(requestFlashcardsDueRefreshMock).toHaveBeenCalledTimes(1);
    expect(listAnkiLibraryCardsMock).toHaveBeenCalledTimes(1);
  });
});

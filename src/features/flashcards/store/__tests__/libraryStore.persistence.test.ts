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

  it('persists the selected template’s named fields on first save, without a manual edit', async () => {
    saveAnkiCardsMock.mockResolvedValue({ savedIds: ['seminar_1'] });
    const ok = await useFlashcardsLibraryStore.getState().createCard({
      front: '为什么按人数加权？', back: '每位同学的抽样机会相同。', deckName: '统计课',
      templateId: 'design-seminar', template: { fields: ['Question', 'Step1', 'Step2'], note_type: 'Basic' },
      enqueue: false,
    });
    expect(ok).toBe(true);
    expect(saveAnkiCardsMock.mock.calls[0][0].cards).toMatchObject([{
      template_id: 'design-seminar',
      extra_fields: { Question: '为什么按人数加权？', Step1: '每位同学的抽样机会相同。', _deck: '统计课' },
    }]);
  });

  it('moves the selected card without remapping a multi-cloze note or resetting its schedule', async () => {
    const fields = { _deck: '原牌组', Text: '{{c1::氧}} 和 {{c3::碳}}', AnkiCardOrd: '2', _note_key: 'note_1' };
    const card = {
      id: 'c3', task_id: 't', stateId: 'state_3', created_at: '', updated_at: '',
      front: '氧 和 {{c3::碳}}', text: '氧 和 {{c3::碳}}', back: '化学',
      tags: ['复习'], images: [], extra_fields: fields, template_id: 'design-exam',
      suspended: false, enqueued: true, isDue: true,
    };
    useFlashcardsLibraryStore.setState({ items: [card] });
    invokeMock.mockResolvedValue(undefined);
    expect(await useFlashcardsLibraryStore.getState().bulkMove([card.id], '  目标组  ')).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({
        id: card.id, text: card.text, front: card.front, back: card.back, template_id: card.template_id,
        extra_fields: { ...fields, _deck: '目标组' },
      }),
    });
    expect(fields._deck).toBe('原牌组');
    expect(enqueueAnkiLibraryCardMock).not.toHaveBeenCalled();
  });

  it('stores the same named fields on every sibling of a manual cloze note', async () => {
    saveAnkiCardsMock.mockResolvedValue({ savedIds: ['c1', 'c3'] });
    const text = '{{c1::氧}} 和 {{c3::碳}}';
    const ok = await useFlashcardsLibraryStore.getState().createCard({
      front: text, back: '化学', noteType: 'Cloze', templateId: 'custom',
      template: { fields: ['Text', 'Extra', '标题'], note_type: 'Cloze' },
      templateFields: { 标题: '元素' }, enqueue: false,
    });
    expect(ok).toBe(true);
    expect(saveAnkiCardsMock.mock.calls[0][0].cards).toMatchObject(['0', '2'].map(AnkiCardOrd => ({
      template_id: 'custom', extra_fields: { Text: text, Extra: '化学', 标题: '元素', AnkiCardOrd },
    })));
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

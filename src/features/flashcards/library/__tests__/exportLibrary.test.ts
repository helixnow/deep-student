import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/data/ankiTemplates', () => ({
  templateManager: {
    loadTemplates: async () => undefined,
    getAllTemplates: () => [{ id: 'design-footnote', fields: ['Question', 'Answer', 'Source'], note_type: 'Basic' }],
  },
}));
const listMock = vi.fn();
const exportMock = vi.fn();
vi.mock('@/utils/chatApi', () => ({ listAnkiLibraryCards: (...a: unknown[]) => listMock(...a) }));
vi.mock('@/features/chat/anki', () => ({ exportCardsAsApkg: (...a: unknown[]) => exportMock(...a) }));

import { exportLibraryApkg } from '../exportLibrary';

const card = (id: string) => ({ id, task_id: 't', front: id, back: '', tags: [], images: [], created_at: '', updated_at: '', suspended: false, enqueued: true, isDue: false, template_id: 'design-lab' });

describe('exportLibraryApkg', () => {
  beforeEach(() => {
    listMock.mockReset();
    exportMock.mockReset().mockResolvedValue({ success: true, filePath: '/x.apkg', skippedErrorCards: 0 });
  });

  it('exports older manual notes with the actual model fields populated', async () => {
    const item = { ...card('问题'), back: '答案', template_id: 'design-footnote', extra_fields: { _source_origin: 'manual' } };
    await exportLibraryApkg([item] as never, 'Deck');
    const [sent] = exportMock.mock.calls[0][0].cards;
    expect(sent.fields).toMatchObject({ Question: '问题', Answer: '答案' });
    expect(sent.extra_fields).toMatchObject({ Question: '问题', Answer: '答案' });
  });

  it('exports only the selection when cards are selected', async () => {
    const out = await exportLibraryApkg([card('a')] as never, 'Deck');
    expect(listMock).not.toHaveBeenCalled();
    expect(exportMock.mock.calls[0][0].cards.map((c: { id: string }) => c.id)).toEqual(['a']);
    expect(out).toEqual({ status: 'exported', count: 1, filePath: '/x.apkg', missingMedia: 0 });
  });

  it('pages through the whole library when nothing is selected and keeps template ids', async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => card(`p1-${i}`));
    listMock.mockResolvedValueOnce({ items: page1, total: 201 }).mockResolvedValueOnce({ items: [card('last')], total: 201 });
    const out = await exportLibraryApkg([], 'Deck');
    const sent = exportMock.mock.calls[0][0].cards;
    expect(sent).toHaveLength(201);
    expect(sent[0].template_id).toBe('design-lab');
    expect(out.status).toBe('exported');
  });

  it('keeps the same filters on every export page, including the empty deck name', async () => {
    const params = { search: 'spelling', deck: '', status: 'learning', sort: 'front', sort_desc: false };
    const page = Array.from({ length: 200 }, (_, i) => card(`match-${i}`));
    listMock.mockResolvedValueOnce({ items: page, total: 201 })
      .mockResolvedValueOnce({ items: [card('last')], total: 201 });
    await expect(exportLibraryApkg([], 'Deck', { params, total: 201 }))
      .resolves.toMatchObject({ status: 'exported', count: 201 });
    expect(listMock.mock.calls).toEqual([
      [{ ...params, page: 1, page_size: 200 }],
      [{ ...params, page: 2, page_size: 200 }],
    ]);
    expect(exportMock.mock.calls[0][0].cards.at(-1).id).toBe('last');
  });

  it('fails closed when the filtered total changed or a row reappears on the next page', async () => {
    const scope = { params: { search: 'spelling' }, total: 2 };
    listMock.mockResolvedValueOnce({ items: [card('a')], total: 1 })
      .mockResolvedValue({ items: [card('a')], total: 2 });
    await expect(exportLibraryApkg([], 'Deck', scope)).resolves.toEqual({ status: 'failed', reason: 'incomplete' });
    await expect(exportLibraryApkg([], 'Deck', scope)).resolves.toEqual({ status: 'failed', reason: 'incomplete' });
    expect(exportMock).not.toHaveBeenCalled();
  });

  it('exports the last page beyond 20,000 cards', async () => {
    listMock.mockImplementation(async ({ page, page_size }) => ({
      items: Array.from({ length: page === 101 ? 1 : page_size }, (_, i) => card(`${page}-${i}`)),
      total: 20_001,
    }));
    await expect(exportLibraryApkg([], 'Deck')).resolves.toMatchObject({ status: 'exported', count: 20_001 });
    expect(exportMock.mock.calls[0][0].cards.at(-1).id).toBe('101-0');
  });

  it('never saves an incomplete export if a page disappears', async () => {
    listMock.mockResolvedValueOnce({ items: [card('a')], total: 2 })
      .mockResolvedValueOnce({ items: [], total: 2 });
    await expect(exportLibraryApkg([], 'Deck')).resolves.toEqual({ status: 'failed', reason: 'incomplete' });
    expect(exportMock).not.toHaveBeenCalled();
  });

  it('passes through the conflict reason so users can correct the affected cards', async () => {
    const detail = '同一笔记的字段或标签不同。请统一后导出，或只选一张。';
    exportMock.mockResolvedValueOnce({ success: false, error: detail });
    await expect(exportLibraryApkg([card('a'), card('b')] as never, 'Deck'))
      .resolves.toEqual({ status: 'failed', detail });
  });

  it('reports cancel and empty library', async () => {
    exportMock.mockResolvedValueOnce({ success: false, cancelled: true });
    await expect(exportLibraryApkg([card('a')] as never, 'Deck')).resolves.toEqual({ status: 'cancelled' });
    listMock.mockResolvedValueOnce({ items: [], total: 0 });
    await expect(exportLibraryApkg([], 'Deck')).resolves.toEqual({ status: 'empty' });
  });
});

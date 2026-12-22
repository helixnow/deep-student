import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnchorRegistry } from '@/ui-kernel/services/anchors';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  saveAnkiCards: vi.fn(),
  deleteAnkiCards: vi.fn(),
  dispatchTypedEvent: vi.fn(),
  anchors: null as AnchorRegistry | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: mocks.saveAnkiCards,
    deleteAnkiCards: mocks.deleteAnkiCards,
  },
}));

vi.mock('@/events', () => ({ dispatchTypedEvent: mocks.dispatchTypedEvent }));

vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => (mocks.anchors ? { anchors: mocks.anchors } : null),
}));

import {
  resetInlineCardSyncCache,
  syncInlineCardsForNote,
} from '../inlineCardSyncService';

describe('inlineCardSyncService (Idempotent FSRS Sync & Edge Pruning)', () => {
  beforeEach(() => {
    resetInlineCardSyncCache();
    vi.clearAllMocks();
    mocks.anchors = new AnchorRegistry();
    mocks.invoke.mockResolvedValue({ enqueued: 1 });
    mocks.saveAnkiCards.mockImplementation(async ({ cards }) => ({
      savedIds: cards.map((c: { id: string }) => c.id),
      taskId: 'task_inline_1',
    }));
  });

  it('syncs once and skips unchanged subsequent runs via contentHash cache', async () => {
    const markdown = [
      '自由扩散 >> 顺浓度梯度、不需要载体和能量的跨膜运输 <!-- ds:block-id=blk_diff -->',
      '协助扩散需要 {{转运蛋白}}，但 {{不消耗}} 能量 <!-- ds:block-id=blk_fac -->',
    ].join('\n\n');

    const first = await syncInlineCardsForNote({
      noteId: 'note_membrane',
      noteTitle: '物质跨膜运输',
      markdown,
    });

    expect(first.skippedUnchanged).toBe(false);
    expect(first.changedCards).toHaveLength(2);
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('fsrs_enqueue_cards', {
      ankiCardIds: first.savedIds,
    });
    expect(mocks.dispatchTypedEvent).toHaveBeenCalledWith('ds:flashcards-changed', { reason: 'inline-note-sync' });

    const edges = await mocks.anchors!.queryAnchorEdgesByTarget({
      targetResourceIds: ['note_membrane'],
      targetKind: 'note',
    });
    expect(edges).toHaveLength(2);

    // Second sync with identical markdown is a zero-IPC no-op
    const second = await syncInlineCardsForNote({
      noteId: 'note_membrane',
      noteTitle: '物质跨膜运输',
      markdown,
    });
    expect(second.skippedUnchanged).toBe(true);
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
  });

  it('updates edited block in-place with identical cardId and documentId without re-enqueuing FSRS, and prunes deleted blocks', async () => {
    const v1 = [
      '光合作用光反应场所 >> 类囊体薄膜 <!-- ds:block-id=blk_1 -->',
      '暗反应场所 >> 叶绿体基质 <!-- ds:block-id=blk_2 -->',
    ].join('\n\n');

    const first = await syncInlineCardsForNote({
      noteId: 'note_photo',
      noteTitle: '光合作用',
      markdown: v1,
    });
    const originalCard1Id = first.dedupedCards[0].cardId;
    expect(mocks.invoke).toHaveBeenCalledTimes(1);

    // Edit blk_1's right-hand definition & delete blk_2
    const v2 = '光合作用光反应场所 >> 叶绿体类囊体薄膜（含光合色素与酶） <!-- ds:block-id=blk_1 -->';
    const second = await syncInlineCardsForNote({
      noteId: 'note_photo',
      noteTitle: '光合作用',
      markdown: v2,
    });

    expect(second.changedCards).toHaveLength(1);
    expect(second.changedCards[0].cardId).toBe(originalCard1Id);

    // Updated in-place under documentId === 'note_photo' with exact same cardId
    const secondSaveArg = mocks.saveAnkiCards.mock.calls[1][0];
    expect(secondSaveArg.documentId).toBe('note_photo');
    expect(secondSaveArg.cards).toHaveLength(1);
    expect(secondSaveArg.cards[0].id).toBe(originalCard1Id);
    expect(secondSaveArg.cards[0].back).toBe('叶绿体类囊体薄膜（含光合色素与酶）');

    // FSRS enqueue was NOT re-invoked for the already-enqueued card!
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_enqueue_cards'),
    ).toHaveLength(1);

    // Deleted blk_2's anchor edge was pruned cleanly
    expect(mocks.deleteAnkiCards).toHaveBeenCalledWith({ cardIds: [first.dedupedCards[1].cardId] });
    const remainingEdges = await mocks.anchors!.queryAnchorEdgesByTarget({
      targetResourceIds: ['note_photo'],
      targetKind: 'note',
    });
    expect(remainingEdges).toHaveLength(1);
    expect(remainingEdges[0].targetAnchorUri).toContain('block=blk_1');
  });

  it('deduplicates identical inline cards within the same note before invoking saveAnkiCards', async () => {
    const dupMarkdown = [
      '熵增原理 >> 孤立系统的熵永不减少 <!-- ds:block-id=blk_a -->',
      '熵增原理 >> 孤立系统的熵永不减少 <!-- ds:block-id=blk_b -->',
    ].join('\n\n');

    const res = await syncInlineCardsForNote({
      noteId: 'note_thermo',
      markdown: dupMarkdown,
    });

    expect(res.totalParsed).toBe(2);
    expect(res.dedupedCards).toHaveLength(1);
    expect(mocks.saveAnkiCards).toHaveBeenCalledTimes(1);
    expect(mocks.saveAnkiCards.mock.calls[0][0].cards).toHaveLength(1);
  });

  it('keeps distinct same-page regions through sync and refreshes the original card if only a link changes', async () => {
    const region = (x: number) => serializeSemanticAnchor({
      kind: 'pdf', resourceId: 'paper', page: 2, rect: { x, y: 0.1, w: 0.2, h: 0.2 },
    });
    const left = region(0.1);
    const right = region(0.7);
    const noteId = 'note_passengers';
    const base = '<!-- ds:block-id=counts -->\n\nHow many? >> 48';
    const first = await syncInlineCardsForNote({
      noteId, markdown: base + ' [↗](' + left + ') [↗](' + right + ') [↗](' + left + ')',
    });
    const saved = mocks.saveAnkiCards.mock.calls[0][0].cards[0];
    expect(saved.back).toBe('48');
    expect(saved.fields._source_anchor).toBe('ds-anchor://v1/note/note_passengers?block=counts');
    expect(JSON.parse(saved.fields._source_anchors_extra)).toEqual([left, right]);
    const edges = () => mocks.anchors!.queryAnchorEdgesByTarget({ targetResourceIds: ['paper'], targetKind: 'pdf' });
    expect(await edges()).toHaveLength(2);

    const next = await syncInlineCardsForNote({ noteId, markdown: base + ' [↗](' + right + ')' });
    expect(next.changedCards[0].cardId).toBe(first.savedIds[0]);
    expect(mocks.dispatchTypedEvent).toHaveBeenLastCalledWith('ds:flashcards-changed', { reason: 'inline-note-sync' });
    expect(mocks.dispatchTypedEvent).toHaveBeenCalledWith('fsrs:library-refresh', {
      reason: 'inline-note-sync', cardIds: [first.savedIds[0]],
    });
    expect(JSON.parse(mocks.saveAnkiCards.mock.calls[1][0].cards[0].fields._source_anchors_extra)).toEqual([right]);
    expect((await edges()).map(edge => edge.targetAnchorUri)).toEqual([right]);
    const edited = await syncInlineCardsForNote({ noteId, markdown: base.replace('How many?', 'Passengers at 16:00?') });
    expect(edited.changedCards[0].cardId).toBe(first.savedIds[0]);
    expect(mocks.saveAnkiCards.mock.calls[2][0].cards[0].fields._source_anchors_extra).toBeUndefined();
    expect(await edges()).toEqual([]);
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'fsrs_enqueue_cards')).toHaveLength(1);
  });

  it('deletes the last removed card and broadcasts the change even without a save batch', async () => {
    const first = await syncInlineCardsForNote({ noteId: 'note', markdown: '题目 >> 答案 <!-- ds:block-id=one -->' });
    mocks.dispatchTypedEvent.mockClear();
    await syncInlineCardsForNote({ noteId: 'note', markdown: '' });
    expect(mocks.deleteAnkiCards).toHaveBeenCalledWith({ cardIds: first.savedIds });
    expect(mocks.dispatchTypedEvent).toHaveBeenCalledWith('ds:flashcards-changed', { reason: 'inline-note-sync' });
    expect(await mocks.anchors!.queryAnchorEdgesByTarget({ targetResourceIds: ['note'], targetKind: 'note' })).toEqual([]);
  });

  it('recovers the per-note queue after a failed save', async () => {
    mocks.saveAnkiCards.mockRejectedValueOnce(new Error('保存失败'));
    const params = { noteId: 'note', markdown: '题目 >> 答案 <!-- ds:block-id=one -->' };
    await expect(syncInlineCardsForNote(params)).rejects.toThrow('保存失败');
    await expect(syncInlineCardsForNote(params)).resolves.toMatchObject({ skippedUnchanged: false });
  });

  it('suspends reviewed inline cards instead of deleting them, and unsuspends when restored', async () => {
    let storedCardId = '';
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'fsrs_enqueue_cards') {
        const ids = (args?.ankiCardIds as string[]) ?? [];
        storedCardId = ids[0]!;
        return {
          enqueued: 1,
          states: [{ id: 'state_reviewed_1', ankiCardId: storedCardId }],
        };
      }
      if (cmd === 'get_anki_library_card_content') {
        return {
          id: storedCardId,
          stateId: 'state_reviewed_1',
          state: 2,
          suspended: false,
        };
      }
      return { changed: true };
    });

    const line = '牛顿第二定律 >> F = ma <!-- ds:block-id=blk_newton -->';
    const first = await syncInlineCardsForNote({
      noteId: 'note_physics',
      markdown: line,
    });
    expect(first.savedIds).toHaveLength(1);
    const cardId = first.savedIds[0]!;

    // Remove the line from note -> card has state=2, so it must be suspended, NOT deleted
    await syncInlineCardsForNote({
      noteId: 'note_physics',
      markdown: '',
    });
    expect(mocks.deleteAnkiCards).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith('fsrs_suspend_card', {
      cardStateId: 'state_reviewed_1',
    });

    // Restore the line -> backend reports duplicatedIds and suspended=true -> must unsuspend
    mocks.saveAnkiCards.mockResolvedValueOnce({
      savedIds: [],
      duplicatedIds: [cardId],
      taskId: 'task_inline_1',
    });
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_anki_library_card_content') {
        return {
          id: cardId,
          stateId: 'state_reviewed_1',
          state: 2,
          suspended: true,
        };
      }
      return { changed: true };
    });

    await syncInlineCardsForNote({
      noteId: 'note_physics',
      markdown: line,
    });
    expect(mocks.invoke).toHaveBeenCalledWith('fsrs_unsuspend_card', {
      cardStateId: 'state_reviewed_1',
    });
  });

  it('keeps the card safely without deleting or suspending when get_anki_library_card_content errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_enqueue_cards') {
        return { enqueued: 1, states: [{ id: 'st_keep', ankiCardId: 'x' }] };
      }
      if (cmd === 'get_anki_library_card_content') {
        throw new Error('IPC unavailable');
      }
      return {};
    });

    await syncInlineCardsForNote({
      noteId: 'note_safe_keep',
      markdown: '问题 >> 答案 <!-- ds:block-id=blk_keep -->',
    });

    await syncInlineCardsForNote({
      noteId: 'note_safe_keep',
      markdown: '',
    });

    expect(mocks.deleteAnkiCards).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith('fsrs_suspend_card', expect.anything());
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

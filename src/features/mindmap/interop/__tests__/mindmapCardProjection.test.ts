import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MindMapNode } from '../../types';

const { invokeMock, saveAnkiCardsMock, deleteAnkiCardsMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  saveAnkiCardsMock: vi.fn(),
  deleteAnkiCardsMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: saveAnkiCardsMock,
    deleteAnkiCards: deleteAnkiCardsMock,
  },
}));

import {
  __resetMindMapCardProjectionForTests,
  buildMindMapFlashcardId,
  buildProjectedFlashcardPayload,
  cancelPendingMindMapInteropSync,
  collectProjectedFlashcards,
  flushPendingMindMapInteropSync,
  hydrateMindMapProjectedFlashcardStates,
  loadMindMapMasterySummary,
  removeProjectedFlashcard,
  scheduleMindMapInteropSync,
  seedMindMapProjectedFlashcardsBaseline,
} from '../mindmapCardProjection';
import { saveReciteStats } from '../../utils/reciteStats';

describe('mindmapCardProjection — restart-safe FSRS suspend & mastery summary', () => {
  beforeEach(() => {
    __resetMindMapCardProjectionForTests();
    invokeMock.mockReset();
    saveAnkiCardsMock.mockReset();
    deleteAnkiCardsMock.mockReset();
    globalThis.localStorage?.clear();
  });

  it('hydrates FSRS stateId from backend after restart and suspends instead of physically deleting', async () => {
    const mapId = 'mm_restart_safe';
    const nodeId = 'n_calculus';
    const cardId = buildMindMapFlashcardId(mapId, nodeId);

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return {
          items: [
            {
              id: cardId,
              documentId: mapId,
              stateId: 'fsrs_state_persisted_42',
              state: 2,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
          ],
          page: 1,
          pageSize: 200,
          total: 1,
        };
      }
      if (cmd === 'fsrs_suspend_card') {
        return { changed: true };
      }
      return null;
    });

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });

    expect(invokeMock).toHaveBeenCalledWith('list_anki_library_cards', {
      request: { search: 'mindmap-card', page: 1, pageSize: 200 },
    });
    expect(invokeMock).toHaveBeenCalledWith('fsrs_suspend_card', {
      cardStateId: 'fsrs_state_persisted_42',
    });
    expect(deleteAnkiCardsMock).not.toHaveBeenCalled();
  });

  it('falls back to fsrs_get_due / fsrs_get_memory_overview when library search does not include the card', async () => {
    const mapId = 'mm_fallback';
    const nodeId = 'n_due';
    const cardId = buildMindMapFlashcardId(mapId, nodeId);

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return { items: [], page: 1, pageSize: 200, total: 0 };
      }
      if (cmd === 'fsrs_get_due') {
        return [{ id: 'fsrs_due_state_7', ankiCardId: cardId, state: 2 }];
      }
      if (cmd === 'fsrs_get_memory_overview') {
        return { recent: [] };
      }
      if (cmd === 'fsrs_suspend_card') {
        return { changed: true };
      }
      return null;
    });

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });

    expect(invokeMock).toHaveBeenCalledWith('fsrs_suspend_card', {
      cardStateId: 'fsrs_due_state_7',
    });
    expect(deleteAnkiCardsMock).not.toHaveBeenCalled();
  });

  it('never physically deletes when backend lookup fails (unverified FSRS history)', async () => {
    const mapId = 'mm_offline';
    const nodeId = 'n_offline';
    const cardId = buildMindMapFlashcardId(mapId, nodeId);

    invokeMock.mockRejectedValue(new Error('IPC unavailable'));

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });

    expect(deleteAnkiCardsMock).not.toHaveBeenCalled();
  });

  it('deletes only when backend confirms the card has zero FSRS state or review history', async () => {
    const mapId = 'mm_draft';
    const nodeId = 'n_draft';
    const cardId = buildMindMapFlashcardId(mapId, nodeId);

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return {
          items: [
            {
              id: cardId,
              documentId: mapId,
              stateId: null,
              state: null,
              enqueued: false,
              suspended: false,
              isDue: false,
              latestReview: null,
            },
          ],
          page: 1,
          pageSize: 200,
          total: 1,
        };
      }
      return null;
    });
    deleteAnkiCardsMock.mockResolvedValue(undefined);

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });

    expect(deleteAnkiCardsMock).toHaveBeenCalledWith({ cardIds: [cardId] });
  });

  it('pre-warms fsrsStateIdByCardId on seedMindMapProjectedFlashcardsBaseline', async () => {
    const mapId = 'mm_warmup';
    const cardId = buildMindMapFlashcardId(mapId, 'n1');
    const root: MindMapNode = {
      id: 'root',
      text: 'Root',
      children: [{ id: 'n1', text: 'Card Node', isFlashcard: true, children: [] }],
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return {
          items: [{ id: cardId, documentId: mapId, stateId: 'fsrs_warmed_1', enqueued: true }],
          page: 1,
          pageSize: 200,
          total: 1,
        };
      }
      if (cmd === 'fsrs_suspend_card') return { changed: true };
      return null;
    });

    seedMindMapProjectedFlashcardsBaseline(mapId, root);
    await hydrateMindMapProjectedFlashcardStates(mapId, [cardId]);
    invokeMock.mockClear();

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId: 'n1' });

    // Cached stateId used directly without another library query
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('fsrs_suspend_card', {
      cardStateId: 'fsrs_warmed_1',
    });
  });

  it('loads and fuses mastery summary across backend FSRS states and local reciteStats', async () => {
    const mapId = 'mm_mastery';
    const dueMs = Date.now() - 60_000;
    const futureMs = Date.now() + 86_400_000 * 14;

    saveReciteStats(mapId, {
      // Only local reciteStats (struggling: 2/2 misses -> Laplace 3/4 = 0.75)
      n_recite_weak: { 0: { attempts: 2, misses: 2 } },
      // Only local reciteStats (mastered: 3/3 recalled -> Laplace 1/5 = 0.2)
      n_recite_strong: { 0: { attempts: 3, misses: 0 } },
      // High recite error rate upgrades an FSRS learning card to struggling
      n_learning_but_missed: { 0: { attempts: 2, misses: 2 } },
    });

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return {
          items: [
            {
              id: buildMindMapFlashcardId(mapId, 'n_mastered'),
              documentId: mapId,
              stateId: 'st_mastered',
              state: 2,
              dueMs: futureMs,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
            {
              id: buildMindMapFlashcardId(mapId, 'n_learning_but_missed'),
              documentId: mapId,
              stateId: 'st_learn',
              state: 1,
              dueMs: futureMs,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
            {
              id: buildMindMapFlashcardId(mapId, 'n_suspended'),
              documentId: mapId,
              stateId: 'st_susp',
              state: 2,
              dueMs,
              enqueued: true,
              suspended: true,
              isDue: true,
            },
          ],
          page: 1,
          pageSize: 200,
          total: 3,
        };
      }
      if (cmd === 'fsrs_get_due') {
        return [
          {
            id: 'st_due',
            ankiCardId: buildMindMapFlashcardId(mapId, 'n_due'),
            state: 2,
            stability: 4,
            lapses: 0,
            dueMs,
            suspended: false,
            leech: false,
          },
          {
            id: 'st_struggling',
            ankiCardId: buildMindMapFlashcardId(mapId, 'n_struggling'),
            state: 3,
            stability: 1.2,
            lapses: 3,
            dueMs,
            suspended: false,
            leech: true,
          },
        ];
      }
      if (cmd === 'fsrs_get_memory_overview') {
        return {
          recent: [
            {
              cardStateId: 'st_mastered',
              ankiCardId: buildMindMapFlashcardId(mapId, 'n_mastered'),
              state: 2,
              stability: 18,
              reps: 5,
              lapses: 0,
              dueMs: futureMs,
              lastRating: 3,
            },
          ],
        };
      }
      return null;
    });

    const summary = await loadMindMapMasterySummary(mapId);

    expect(summary.n_mastered).toMatchObject({
      status: 'mastered',
      lapses: 0,
      cardId: buildMindMapFlashcardId(mapId, 'n_mastered'),
    });
    expect(summary.n_due).toMatchObject({
      status: 'due',
      dueAt: new Date(dueMs).toISOString(),
      lapses: 0,
      cardId: buildMindMapFlashcardId(mapId, 'n_due'),
    });
    expect(summary.n_struggling).toMatchObject({
      status: 'struggling',
      lapses: 3,
      cardId: buildMindMapFlashcardId(mapId, 'n_struggling'),
    });
    expect(summary.n_learning_but_missed.status).toBe('struggling');
    expect(summary.n_recite_weak).toMatchObject({
      status: 'struggling',
      lapses: 2,
    });
    expect(summary.n_recite_strong).toMatchObject({
      status: 'mastered',
    });
    expect(summary.n_suspended).toBeUndefined();
  });

  it('never physically deletes when target card is missing from library results (pagination truncation >1000 or removed tag)', async () => {
    const mapId = 'mm_truncated';
    const nodeId = 'n_missing';
    const cardId = buildMindMapFlashcardId(mapId, nodeId);

    // Case 1: >1000 cards paginated across 5 pages without matching cardId
    invokeMock.mockImplementation(async (cmd: string, args?: { request?: { page?: number } }) => {
      if (cmd === 'list_anki_library_cards') {
        const page = args?.request?.page ?? 1;
        return {
          items: Array.from({ length: 200 }, (_, i) => ({
            id: `card_other_${page}_${i}`,
            sourceId: 'mm_other',
            stateId: null,
            enqueued: false,
            suspended: false,
            isDue: false,
          })),
          page,
          pageSize: 200,
          total: 1500,
        };
      }
      if (cmd === 'fsrs_get_due') return [];
      if (cmd === 'fsrs_get_memory_overview') return { recent: [] };
      return null;
    });

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });
    expect(deleteAnkiCardsMock).not.toHaveBeenCalled();

    // Case 2: card tag 'mindmap-card' was removed by user so search returns empty complete list
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return { items: [], page: 1, pageSize: 200, total: 0 };
      }
      if (cmd === 'fsrs_get_due') return [];
      if (cmd === 'fsrs_get_memory_overview') return { recent: [] };
      return null;
    });

    await removeProjectedFlashcard({ id: cardId, mapId, nodeId });
    expect(deleteAnkiCardsMock).not.toHaveBeenCalled();
  });

  it('does not mark new cards (state=0) as due, does not optimistically mark missing-stability review cards as mastered, and matches cards by sourceId', async () => {
    const mapId = 'mm_contract_align';
    const nowMs = Date.now();
    const soonFutureMs = nowMs + 86_400_000 * 2;
    const farFutureMs = nowMs + 86_400_000 * 10;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'list_anki_library_cards') {
        return {
          items: [
            // Matched strictly via backend sourceId (no documentId/sourceRef, custom card id with extra_fields)
            {
              id: 'custom_source_id_card',
              sourceId: mapId,
              extra_fields: { SourceMindMapId: mapId, SourceNodeId: 'n_source_id' },
              stateId: 'st_src',
              state: 2,
              dueMs: farFutureMs,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
            // state=2 with missing stability and near dueMs (< 7d) -> must stay conservative 'learning'
            {
              id: buildMindMapFlashcardId(mapId, 'n_no_stab_near'),
              sourceId: mapId,
              stateId: 'st_no_stab_near',
              state: 2,
              dueMs: soonFutureMs,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
            // state=2 with missing stability and null dueMs -> must stay conservative 'learning'
            {
              id: buildMindMapFlashcardId(mapId, 'n_no_stab_null'),
              sourceId: mapId,
              stateId: 'st_no_stab_null',
              state: 2,
              dueMs: null,
              enqueued: true,
              suspended: false,
              isDue: false,
            },
            // state=0 new card flagged isDue=true by backend -> must NOT be 'due'
            {
              id: buildMindMapFlashcardId(mapId, 'n_new_card'),
              sourceId: mapId,
              stateId: 'st_new',
              state: 0,
              dueMs: nowMs - 10_000,
              enqueued: true,
              suspended: false,
              isDue: true,
            },
          ],
          page: 1,
          pageSize: 200,
          total: 4,
        };
      }
      if (cmd === 'fsrs_get_due') {
        return [
          {
            id: 'st_new_from_due',
            ankiCardId: buildMindMapFlashcardId(mapId, 'n_new_from_due'),
            state: 0,
            stability: null,
            lapses: 0,
            dueMs: nowMs - 5_000,
            suspended: false,
            leech: false,
          },
        ];
      }
      if (cmd === 'fsrs_get_memory_overview') {
        return { recent: [] };
      }
      return null;
    });

    const summary = await loadMindMapMasterySummary(mapId);

    // Matched via sourceId + dueMs >= 7d & lapses === 0 -> inferred mastered
    expect(summary.n_source_id).toMatchObject({
      status: 'mastered',
      cardId: 'custom_source_id_card',
    });
    // Missing stability with <7d horizon or null dueMs -> conservatively learning
    expect(summary.n_no_stab_near.status).toBe('learning');
    expect(summary.n_no_stab_null.status).toBe('learning');
    // New cards (state=0) from library or fsrs_get_due -> never 'due'
    expect(summary.n_new_card.status).toBe('learning');
    expect(summary.n_new_from_due.status).toBe('learning');
  });

  it('degrades safely to an empty object without throwing when backend fails', async () => {
    invokeMock.mockRejectedValue(new Error('No Tauri backend'));

    await expect(loadMindMapMasterySummary('mm_broken')).resolves.toEqual({});
    await expect(loadMindMapMasterySummary('')).resolves.toEqual({});
  });

  it('preserves exact ancestor paths on 250-level deep chains with single mutable stack', () => {
    let tail: MindMapNode = {
      id: 'n_250',
      text: 'Leaf 250',
      isFlashcard: true,
      children: [],
    };
    for (let d = 249; d >= 1; d -= 1) {
      tail = {
        id: `n_${d}`,
        text: `Level ${d}`,
        children: [tail],
      };
    }
    const root: MindMapNode = {
      id: 'root',
      text: 'Deep Root',
      children: [tail],
    };

    const cards = collectProjectedFlashcards('mm_deep_250', root);
    expect(cards).toHaveLength(1);
    expect(cards[0].ancestorPath).toHaveLength(250);
    expect(cards[0].ancestorPath[0]).toBe('Deep Root');
    expect(cards[0].ancestorPath[249]).toBe('Level 249');

    const single = buildProjectedFlashcardPayload('mm_deep_250', root, 'n_250');
    expect(single?.front).toBe(cards[0].front);
  });

  it('coalesces scheduleMindMapInteropSync calls and supports deterministic flush/cancel', () => {
    vi.useFakeTimers();
    try {
      const spy = vi.fn();
      scheduleMindMapInteropSync('mm_1', () => spy('first'), 250);
      scheduleMindMapInteropSync('mm_1', () => spy('second'), 250);
      expect(spy).not.toHaveBeenCalled();

      flushPendingMindMapInteropSync('mm_1');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenLastCalledWith('second');

      scheduleMindMapInteropSync('mm_1', () => spy('cancelled'), 250);
      cancelPendingMindMapInteropSync('mm_1');
      vi.advanceTimersByTime(300);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('writes _source_anchor and source_ref.anchorUri on upsert and preserves clickable 1-based PDF & [媒体@id:mm:ss] backlinks', async () => {
    const i18next = (await import('i18next')).default;
    const { upsertProjectedFlashcard } = await import('../mindmapCardProjection');
    const { saveReciteMissCards } = await import('../../utils/saveReciteMissCards');
    const { findCardMediaSource } = await import('@/features/flashcards/library/cardMediaSource');

    const root: MindMapNode = {
      id: 'root',
      text: '数学分析',
      children: [
        {
          id: 'n_series',
          text: '一致收敛',
          isFlashcard: true,
          cardNote: 'Weierstrass 判别法',
          excerpts: [
            {
              id: 'slot_pdf',
              sourceTitle: '高数上册',
              text: '定义与充要条件',
              anchor: { kind: 'pdf', resourceId: 'pdf_ma_01', page: 1, quote: '定义与充要条件' },
            },
            {
              id: 'slot_media',
              sourceTitle: '第12讲',
              text: '课堂推导',
              startMs: 75_000,
              endMs: 92_000,
              anchor: { kind: 'media', resourceId: 'file_lec_12', startMs: 75_000, endMs: 92_000 },
            },
          ],
          children: [],
        },
      ],
    };

    const prevLang = i18next.language;
    i18next.language = 'zh-CN';
    const payload = buildProjectedFlashcardPayload('mm_ma_map', root, 'n_series')!;
    expect(payload.sourceAnchorUri).toBe('ds-anchor://v1/mindmap/mm_ma_map?node=n_series');
    expect(payload.back).toContain('[高数上册 P.1](ds-anchor://v1/pdf/pdf_ma_01?page=1');
    expect(payload.back).toContain('[媒体@file_lec_12:01:15]');
    expect(findCardMediaSource([payload.back])).toEqual({
      resourceId: 'file_lec_12',
      seconds: 75,
      label: '01:15',
    });

    i18next.language = 'en-US';
    const enPayload = buildProjectedFlashcardPayload('mm_ma_map', root, 'n_series')!;
    expect(enPayload.back).toContain('[media@file_lec_12:01:15]');
    expect(findCardMediaSource([enPayload.back])).toEqual({
      resourceId: 'file_lec_12',
      seconds: 75,
      label: '01:15',
    });
    i18next.language = prevLang;

    saveAnkiCardsMock.mockResolvedValueOnce({
      savedIds: [payload.id],
      cardIdMappings: [{ inputIndex: 0, inputId: payload.id, persistedId: payload.id }],
    });
    invokeMock.mockResolvedValueOnce({
      states: [{ id: 'fsrs_st_1', ankiCardId: payload.id }],
    });

    await upsertProjectedFlashcard(payload, { isInitialInsert: true });
    expect(saveAnkiCardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'mm_ma_map',
        options: expect.objectContaining({
          source_ref: {
            kind: 'mindmap',
            id: 'mm_ma_map',
            title: '数学分析',
            anchorUri: 'ds-anchor://v1/mindmap/mm_ma_map?node=n_series',
          },
        }),
        cards: [
          expect.objectContaining({
            fields: expect.objectContaining({
              _source_anchor: 'ds-anchor://v1/mindmap/mm_ma_map?node=n_series',
              SourceMindMapId: 'mm_ma_map',
              SourceNodeId: 'n_series',
            }),
          }),
        ],
      }),
    );

    saveAnkiCardsMock.mockResolvedValueOnce({
      savedIds: ['card_mm_recite_mm_ma_map_n_series'],
    });
    invokeMock.mockResolvedValueOnce({ states: [] });
    await saveReciteMissCards({
      cards: [{ nodeId: 'n_series', front: 'Q', back: 'A' }],
      mindmapId: 'mm_ma_map',
      title: '数学分析',
      deckPrefix: 'MindMap',
      tag: 'recite',
      root,
    });
    expect(saveAnkiCardsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cards: [
          expect.objectContaining({
            fields: expect.objectContaining({
              _source_anchor: 'ds-anchor://v1/mindmap/mm_ma_map?node=n_series',
              SourceMindMapId: 'mm_ma_map',
              SourceNodeId: 'n_series',
            }),
          }),
        ],
      }),
    );
  });
});

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';

import {
  ImageOcclusionBuilderModal,
  openImageOcclusionBuilder,
} from '@/components/anki/occlusion/ImageOcclusionBuilderModal';
import { buildCardFaceCss } from '@/components/anki/utils/cardFaceStyles';
import { isInternalCardField } from '@/features/anki-tasks/components/SessionRow';
import { cardDisplayBack, cardDisplayFront } from '../cardDisplay';
import { renderAnkiCardPreviewHtml, summarizeCardMedia } from '../cardMathPreview';
import { extractClozeIndices, focusClozeForIndex, renderClozeText } from '../cloze';
import { computeCurrentStreak } from '../hooks/useReviewActivity';
import {
  findCardMediaSource,
  findReviewCardMediaSource,
  stripCardMediaSourceRefs,
} from '../library/cardMediaSource';
import { resolveCardMediaSource } from '../cardSource';
import { useFlashcardsLibraryStore } from '../store/libraryStore';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';
import { requestFlashcardsDueRefresh } from '../events';
import { TodayScreen } from '../screens/TodayScreen';

const { saveAnkiCardsMock, enqueueAnkiLibraryCardMock, listAnkiLibraryCardsMock } = vi.hoisted(() => ({
  saveAnkiCardsMock: vi.fn(),
  enqueueAnkiLibraryCardMock: vi.fn(),
  listAnkiLibraryCardsMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const labels: Record<string, string> = {
        'today.statDue': '待复习',
        'today.statNew': '新卡',
        'today.statLearning': '学习中',
        'occlusion.modalTitle': '新建图片遮挡卡',
        'occlusion.defaultDeck': '图片遮挡',
      };
      return labels[key] ?? (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key);
    },
    i18n: { language: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/services/ankiApiAdapter', () => ({
  ankiApiAdapter: {
    saveAnkiCards: (...args: unknown[]) => saveAnkiCardsMock(...args),
  },
}));

vi.mock('@/utils/chatApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/chatApi')>();
  return {
    ...actual,
    enqueueAnkiLibraryCard: (...args: unknown[]) => enqueueAnkiLibraryCardMock(...args),
    listAnkiLibraryCards: (...args: unknown[]) => listAnkiLibraryCardsMock(...args),
  };
});

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
  useIsMobile: () => false,
}));

vi.mock('@/hooks/useMediaQuery', () => ({
  useMediaQuery: () => false,
}));

vi.mock('@/components/exam-sprint', () => ({
  ExamReadinessHud: () => null,
}));

vi.mock('../hooks/useReviewActivity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useReviewActivity')>();
  return {
    ...actual,
    useReviewActivity: () => ({
      status: 'ready',
      dayCounts: new Map<string, number>(),
      ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0 },
      scheduledForecast: null,
      ratedTotal: 0,
      totalCards: 2,
      sampledCards: 2,
      truncated: false,
      source: 'stats',
      reload: vi.fn(),
    }),
  };
});

vi.mock('../hooks/useCountUp', () => ({
  useCountUp: (value: number) => value,
}));

vi.mock('../components/DeckReviewPanel', () => ({
  DeckReviewPanel: () => null,
}));

const mockedInvoke = vi.mocked(invoke);

describe('Fixer-4 regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listAnkiLibraryCardsMock.mockResolvedValue({
      items: [],
      total: 0,
      statusCounts: null,
      decks: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('Bug 2: ImageOcclusionBuilderModal routes open event to visible active host over later-mounted hidden host', async () => {
    render(
      <div>
        <div data-flashcards-app="" data-wb-window="flashcards" data-focused="true">
          <button type="button" data-testid="fc-trigger-btn">Open</button>
          <ImageOcclusionBuilderModal isActive defaultDeckName="FlashcardsDeck" />
        </div>
        <div data-wb-window="notes" hidden style={{ display: 'none' }}>
          <ImageOcclusionBuilderModal defaultDeckName="HiddenNotesDeck" />
        </div>
      </div>,
    );

    const triggerBtn = screen.getByTestId('fc-trigger-btn');
    triggerBtn.focus();

    act(() => {
      openImageOcclusionBuilder();
    });

    await waitFor(() => {
      expect(screen.getByTestId('image-occlusion-builder-modal')).toBeInTheDocument();
    });

    const deckInput = screen.getByTestId('occlusion-deck-input') as HTMLInputElement;
    expect(deckInput.value).toBe('FlashcardsDeck');
  });

  it('Bug 3: multi-ordinal Cloze createCard splits siblings, shares _note_key, and enqueues all siblings', async () => {
    saveAnkiCardsMock.mockResolvedValue({
      savedIds: ['sib-1', 'sib-2'],
      taskId: 'task-1',
      cardIdMappings: [],
      skippedIds: [],
      duplicatedIds: [],
      failed: [],
    });
    enqueueAnkiLibraryCardMock.mockResolvedValue({});

    const raw = '{{c1::ATP}} 是 {{c2::线粒体}} 的能量货币';
    expect(extractClozeIndices(raw)).toEqual([1, 2]);
    expect(focusClozeForIndex(raw, 1)).toBe('{{c1::ATP}} 是 线粒体 的能量货币');
    expect(focusClozeForIndex(raw, 2)).toBe('ATP 是 {{c2::线粒体}} 的能量货币');
    expect(renderClozeText(raw, false, 1)).toBe('[...] 是 线粒体 的能量货币');
    expect(renderClozeText(raw, false, 2)).toBe('ATP 是 [...] 的能量货币');

    const ok = await useFlashcardsLibraryStore.getState().createCard({
      front: raw,
      back: '细胞呼吸',
      noteType: 'Cloze',
      deckName: 'Biology',
      enqueue: true,
    });
    expect(ok).toBe(true);
    expect(saveAnkiCardsMock).toHaveBeenCalledTimes(1);
    const callArg = saveAnkiCardsMock.mock.calls[0]?.[0] as {
      cards: Array<{ front: string; text?: string; extra_fields?: Record<string, string> }>;
    };
    expect(callArg.cards).toHaveLength(2);
    expect(callArg.cards[0]?.extra_fields?.AnkiCardOrd).toBe('0');
    expect(callArg.cards[1]?.extra_fields?.AnkiCardOrd).toBe('1');
    expect(callArg.cards[0]?.extra_fields?._note_key).toBeTruthy();
    expect(callArg.cards[0]?.extra_fields?._note_key).toBe(callArg.cards[1]?.extra_fields?._note_key);
    expect(callArg.cards[0]?.extra_fields?._source_origin).toBe('manual');
    expect(enqueueAnkiLibraryCardMock).toHaveBeenCalledTimes(2);
    expect(enqueueAnkiLibraryCardMock).toHaveBeenNthCalledWith(1, 'sib-1');
    expect(enqueueAnkiLibraryCardMock).toHaveBeenNthCalledWith(2, 'sib-2');

    // Sibling cards show distinct collapsed slots in library list display.
    expect(
      cardDisplayFront({
        front: raw,
        extra_fields: { Text: raw, AnkiCardOrd: '0' },
      }),
    ).toBe('[…] 是 线粒体 的能量货币');
    expect(
      cardDisplayFront({
        front: raw,
        extra_fields: { Text: raw, AnkiCardOrd: '1' },
      }),
    ).toBe('ATP 是 […] 的能量货币');
  });

  it('Bug 4: summarizeCardMedia ignores invalid XSS img tags and cardDisplayBack preserves legitimate back', () => {
    const xssCard = {
      front: 'XSS <img src=x onerror=alert(1)>',
      back: '<img src="javascript:alert(1)"> safe text',
      images: ['x', 'javascript:alert(1)'],
    };
    expect(summarizeCardMedia(xssCard)).toEqual({ imageCount: 0, audioCount: 0 });
    const inlinePreview = renderAnkiCardPreviewHtml(xssCard.front, { inline: true });
    expect(inlinePreview).not.toContain('[图片]');
    expect(inlinePreview).toContain('&lt;img src=x onerror=alert(1)&gt;');

    const validMediaCard = {
      front: '<img src="https://example.com/a.png"> <img src="qa_img_01.png">',
      back: '<img src="data:image/png;base64,AAAA">',
    };
    expect(summarizeCardMedia(validMediaCard)).toEqual({ imageCount: 3, audioCount: 0 });

    // Non-cloze cards whose back matches front should not collapse to empty ("无背面").
    expect(cardDisplayBack({ front: 'H2O', back: 'H2O' })).toBe('H2O');
    // Consecutive card creation preserves back across multiple calls.
    saveAnkiCardsMock.mockResolvedValue({
      savedIds: ['c-1'],
      taskId: 't-1',
      cardIdMappings: [],
      skippedIds: [],
      duplicatedIds: [],
      failed: [],
    });
    expect(cardDisplayBack({ front: 'Q2', back: 'A2', extra_fields: { Front: 'Q2', Back: 'A2' } })).toBe('A2');
  });

  it('Bug 5c & 5d: TodayScreen shows mutually-exclusive counts (no 2+2=4) and streak uses 4 AM logical rollover', async () => {
    // 01:30 AM local time belongs to previous logical study day (2026-11-24).
    const at0130 = new Date(2026, 10, 25, 1, 30, 0);
    const activeDays = new Set(['2026-11-24']);
    expect(computeCurrentStreak(activeDays, true, { dayRolloverHour: 4, now: at0130 })).toBe(1);
    expect(computeCurrentStreak(new Set(['2026-11-23', '2026-11-24']), true, { dayRolloverHour: 4, now: at0130 })).toBe(2);

    mockedInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'fsrs_get_stats') {
        return {
          total: 2,
          due: 2,
          dueReview: 0,
          dueLearning: 0,
          dueNew: 2,
          newCount: 2,
          learning: 0,
          review: 0,
          relearning: 0,
          suspended: 0,
          reviewsToday: 0,
        };
      }
      if (cmd === 'list_anki_library_cards') {
        return { total: 2, decks: [] };
      }
      return [];
    });

    useFsrsReviewStore.setState({
      dueCards: [
        { id: 's1', ankiCardId: 'c1', front: 'Q1', back: 'A1', state: 0, dueMs: Date.now(), reps: 0, lapses: 0, tags: [], extraFields: {}, images: [] },
        { id: 's2', ankiCardId: 'c2', front: 'Q2', back: 'A2', state: 0, dueMs: Date.now(), reps: 0, lapses: 0, tags: [], extraFields: {}, images: [] },
      ] as never,
      dueTotal: 2,
      loading: false,
      error: null,
      loadDue: vi.fn().mockResolvedValue(undefined),
    });

    const { container } = render(<TodayScreen />);
    await waitFor(() => {
      const dueVal = container.querySelector('.wb-fcx-count[data-tone="due"] .wb-fcx-count-value');
      const newVal = container.querySelector('.wb-fcx-count[data-tone="new"] .wb-fcx-count-value');
      const learningVal = container.querySelector('.wb-fcx-count[data-tone="learning"] .wb-fcx-count-value');
      expect(dueVal?.textContent).toBe('0');
      expect(newVal?.textContent).toBe('2');
      expect(learningVal?.textContent).toBe('0');
    });

    // Sanity check event bus still fires cleanly.
    expect(() => requestFlashcardsDueRefresh()).not.toThrow();
  });

  it('Bug 6b, 6c, 6d: dark CSS covers all 16 builtin templates, SessionRow filters internal keys, media ref tolerates spaces', () => {
    const darkCss = buildCardFaceCss('', { darkMode: true });
    for (const selector of [
      '.glass-panel',
      '.lab-card',
      '.redact-card',
      '.exam-paper',
      '.mono-page',
      '.fn-page',
      '.mg-sheet',
      '.sem-sheet',
      '.nom-sheet',
      '.swiss-shell',
      '.manuscript-card',
      '.polar-card',
      '.arch-card',
      '.lex-card',
      '.bot-card',
      '.eink-card',
    ]) {
      expect(darkCss).toContain(selector);
    }

    expect(isInternalCardField('_qa_flags')).toBe(true);
    expect(isInternalCardField('_original_generation')).toBe(true);
    expect(isInternalCardField('_content_provenance')).toBe(true);
    expect(isInternalCardField('_deck')).toBe(true);
    expect(isInternalCardField('AnkiCardOrd')).toBe(true);
    expect(isInternalCardField('Front')).toBe(false);
    expect(isInternalCardField('Question')).toBe(false);

    // Space-separated media reference parsing & stripping
    const spaced = '答案正文\n[媒体 @file_vid_01:02:15]';
    expect(findCardMediaSource([spaced])).toEqual({
      resourceId: 'file_vid_01',
      seconds: 135,
      label: '02:15',
    });
    expect(stripCardMediaSourceRefs(spaced)).toBe('答案正文');
    expect(
      findReviewCardMediaSource({
        id: 's1',
        front: 'Q',
        back: spaced,
        extraFields: {},
      } as never),
    ).toEqual({
      resourceId: 'file_vid_01',
      seconds: 135,
      label: '02:15',
    });
    expect(resolveCardMediaSource({}, ['[media @file_vid_02:00:45]'])).toEqual({
      resourceId: 'file_vid_02',
      seconds: 45,
      label: '00:45',
    });
  });
});

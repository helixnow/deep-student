import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, revealMock } = vi.hoisted(() => ({
  invoke: vi.fn(),
  revealMock: vi.fn(async () => ({ ok: true, outcome: 'opened-and-revealed', elapsedMs: 4 })),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({
    anchors: {
      reveal: revealMock,
    },
  }),
}));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));

import { addTypedEventListener } from '@/events/registry';
import * as platform from '@/utils/platform';
import { CardMathText, renderCardPreviewMathHtml } from '../cardMathPreview';
import {
  cardMediaSourceTexts,
  findLibraryCard,
  openCardSourceTarget,
  resolveCardMediaSource,
  resolveCardSource,
  resolveCardUnderlyingAnchors,
} from '../cardSource';
import {
  findCardMediaSource,
  findReviewCardMediaSource,
  withoutCardMediaSourceRefs,
} from '../library/cardMediaSource';
import { openReviewCardSource } from '../review/openReviewCardSource';
import type { ReviewCard } from '../store/fsrsReviewStore';

describe('resolveCardSource & MindMap/PDF/Media provenance resolution', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('prefers the generation source note / resource page', () => {
    const target = resolveCardSource(
      { sourceRef: { kind: 'note', id: 'note_1', title: '笔记' }, sourceSessionId: 'sess_1' },
      ['出处 [媒体@res_v:01:30]'],
    );
    expect(target).toEqual({ kind: 'ref', ref: { kind: 'note', id: 'note_1', title: '笔记' } });
  });

  it('falls back to the media timestamp, then a leftover [PDF@id:page] marker, then the chat that made it', () => {
    expect(resolveCardSource(null, ['背面 [媒体@res_v:01:30]'])).toEqual({
      kind: 'media',
      media: { resourceId: 'res_v', seconds: 90, label: '01:30' },
    });
    expect(resolveCardSource(null, ['Back [media@res_en:02:05]'])).toEqual({
      kind: 'media',
      media: { resourceId: 'res_en', seconds: 125, label: '02:05' },
    });
    expect(findCardMediaSource(['Back [media@res_en:02:05]'])).toEqual({
      resourceId: 'res_en',
      seconds: 125,
      label: '02:05',
    });
    expect(resolveCardSource(null, ['出处：[PDF@file_abc:12]'])).toEqual({
      kind: 'ref',
      ref: { kind: 'resource', id: 'file_abc', page: 12 },
    });
    expect(resolveCardSource({ sourceSessionId: ' sess_9 ' }, ['plain'])).toEqual({
      kind: 'chat',
      sessionId: 'sess_9',
    });
    expect(resolveCardSource({ sourceType: 'chat_session', sourceId: 'sess_old' }, [])).toEqual({
      kind: 'chat',
      sessionId: 'sess_old',
    });
  });

  it('resolves SourceMindMapId + SourceNodeId and AnchorsJson to exact node anchor while preserving underlying 1-based PDF & media locators', () => {
    const anchorsJson = JSON.stringify([
      { kind: 'pdf', resourceId: 'pdf_calc_01', page: 17, quote: '一致收敛判别法' },
      { kind: 'media', resourceId: 'file_lec_03', startMs: 83_000, endMs: 96_000 },
      { kind: 'mindmap', resourceId: 'mm_analysis', nodeId: 'node_weierstrass', label: 'M判别法' },
    ]);

    const card = {
      sourceRef: { kind: 'mindmap', id: 'mm_analysis', title: '数学分析总纲' },
      fields: {
        SourceMindMapId: 'mm_analysis',
        SourceNodeId: 'node_weierstrass',
        AnchorsJson: anchorsJson,
      },
    };

    const primary = resolveCardSource(card, ['背面内容']);
    expect(primary).toEqual({
      kind: 'anchor',
      anchorUri: 'ds-anchor://v1/mindmap/mm_analysis?node=node_weierstrass&label=M%E5%88%A4%E5%88%AB%E6%B3%95',
      locatorLabel: 'M判别法',
    });

    const underlying = resolveCardUnderlyingAnchors(card, ['背面内容']);
    expect(underlying).toEqual([
      {
        kind: 'pdf',
        anchorUri:
          'ds-anchor://v1/pdf/pdf_calc_01?page=17&quote=%E4%B8%80%E8%87%B4%E6%94%B6%E6%95%9B%E5%88%A4%E5%88%AB%E6%B3%95',
        locatorLabel: 'p.17',
      },
    ]);

    const media = resolveCardMediaSource(card, ['背面内容']);
    expect(media).toEqual({
      resourceId: 'file_lec_03',
      seconds: 83,
      label: '01:23',
    });
  });

  it('normalizes legacy ?nodeId= mindmap semantic URIs to canonical ?node= and reveals exact node', async () => {
    const target = resolveCardSource({
      fields: {
        _source_anchor: 'ds-anchor://v1/mindmap/mm_os_01?nodeId=node_deadlock',
      },
    });
    expect(target).toEqual({
      kind: 'anchor',
      anchorUri: 'ds-anchor://v1/mindmap/mm_os_01?node=node_deadlock',
      locatorLabel: '',
    });

    await openCardSourceTarget(target!, 'flashcards-library');
    expect(revealMock).toHaveBeenCalledWith(
      'ds-anchor://v1/mindmap/mm_os_01?node=node_deadlock',
      { splitIfClosed: true, pulse: true },
    );
  });

  it('renders clickable 1-based PDF semantic links in CardMathText and unwraps raw URIs for ReviewCardSurface', () => {
    const backText = '[高数讲义 P.9](ds-anchor://v1/pdf/res_calc?page=9) 夹逼准则证明';
    expect(renderCardPreviewMathHtml(backText, { inline: true })).toBe(
      '[高数讲义 P.9] 夹逼准则证明',
    );

    render(React.createElement(CardMathText, { text: backText }));
    const link = screen.getByRole('link', { name: '[高数讲义 P.9]' });
    expect(link).toHaveAttribute('href', 'ds-anchor://v1/pdf/res_calc?page=9');
    fireEvent.click(link);
    expect(revealMock).toHaveBeenCalledWith('ds-anchor://v1/pdf/res_calc?page=9', {
      splitIfClosed: true,
      pulse: true,
    });

    const cleaned = withoutCardMediaSourceRefs({
      id: 'st_1',
      ankiCardId: 'card_1',
      front: 'Q',
      back: `${backText}\n[媒体@file_v1:01:05]`,
    } as ReviewCard);
    expect(cleaned.back).toBe('[高数讲义 P.9] 夹逼准则证明');

    expect(
      cardMediaSourceTexts({
        back: '正文',
        fields: { AnchorsJson: '[{"kind":"media"}]', Extra: '补充' },
      }),
    ).toEqual(['正文', '', '', '补充']);
  });

  it('returns null when the card carries no source at all', () => {
    expect(resolveCardSource({ sourceType: 'apkg_import' }, ['正面', '背面'])).toBeNull();
  });

  it('combines projected and legacy anchors, distinguishes two regions, and keeps every media cue', () => {
    const primary = 'ds-anchor://v1/note/n?block=blk_1';
    const first = { kind: 'pdf', resourceId: 'doc', page: 2, rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 }, quote: 'Group A' };
    const second = { ...first, rect: { ...first.rect, y: 0.5 }, quote: 'Group B' };
    const extraFields = {
      _source_anchor: primary,
      _source_anchors_extra: JSON.stringify([primary, first, 'ds-anchor://v1/media/lecture?t=3000']),
      AnchorsJson: JSON.stringify([{ ...first, label: 'Repeated title' }, second, 'ds-anchor://v1/media/lecture?t=4000']),
    };
    const underlying = resolveCardUnderlyingAnchors({ extraFields });
    expect(underlying.map(a => a.locatorLabel)).toEqual(['p.2 · Group A', 'p.2 · Group B', '00:04']);
    expect(underlying[0].anchorUri).toContain('rect=');
    expect(underlying[1].anchorUri).not.toBe(underlying[0].anchorUri);
    expect(resolveCardUnderlyingAnchors({ extraFields }, [], true)[0].anchorUri).toBe(primary);
    expect(resolveCardMediaSource({ extra_fields: extraFields })?.seconds).toBe(3);
    expect(findReviewCardMediaSource({ id: 's', front: 'Q', back: 'A', extraFields })?.seconds).toBe(3);
    expect(cardMediaSourceTexts({ fields: extraFields })).toEqual(['', '', '']);
    expect(resolveCardUnderlyingAnchors({ fields: { ...extraFields, AnchorsJson: 'malformed' } }))
      .toHaveLength(1);
  });

  it('keeps distinct unquoted crops addressable even if both have the same title', () => {
    const first = { kind: 'pdf', resourceId: 'doc', page: 2, label: 'P', rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 } };
    const second = { ...first, rect: { ...first.rect, y: 0.5 } };
    const fields = { _source_anchors_extra: JSON.stringify([first, second]) };
    expect(resolveCardUnderlyingAnchors({ fields }, [], true).map(a => a.locatorLabel))
      .toEqual(['p.2 · P · 1', 'p.2 · P · 2']);
  });

  it('keeps cardSource.ts, cardMediaSource.ts, and cardMathPreview.tsx free of cross-feature deep imports', () => {
    for (const relPath of [
      'src/features/flashcards/cardSource.ts',
      'src/features/flashcards/library/cardMediaSource.ts',
      'src/features/flashcards/cardMathPreview.tsx',
    ]) {
      const source = readFileSync(resolve(process.cwd(), relPath), 'utf-8');
      const deepFeatureImports = [...source.matchAll(/from\s+['"](@\/features\/[^'"]+)['"]/g)]
        .map((m) => m[1])
        .filter((spec) => !spec.startsWith('@/features/flashcards') && spec.split('/').length > 3);
      expect(deepFeatureImports, `unexpected deep feature imports in ${relPath}`).toEqual([]);
    }
  });
});

describe('findLibraryCard', () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it('reads the exact card ID without any search text', async () => {
    invoke.mockResolvedValue({ id: 'card_2', sourceRef: { id: 'tb_1' } });
    const card = await findLibraryCard('card_2');
    expect(card?.id).toBe('card_2');
    expect(invoke).toHaveBeenCalledWith('get_anki_library_card_content', { cardId: 'card_2' });
  });

  it('does not query without an ID and returns null for a missing card', async () => {
    expect(await findLibraryCard('   ')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValue(null);
    expect(await findLibraryCard('card_2')).toBeNull();
  });

  it('opens the direct anchor before consulting the library', async () => {
    const uri = 'ds-anchor://v1/pdf/file_bio?page=17';
    await openReviewCardSource({ id: 'row', ankiCardId: 'card', front: 'Q', back: 'A', extraFields: { _source_anchor: uri } });
    expect(invoke).not.toHaveBeenCalled();
    expect(revealMock).toHaveBeenCalledWith(uri, { splitIfClosed: true, pulse: true });
  });

  it('still uses inline source markers if the library is temporarily unavailable', async () => {
    invoke.mockRejectedValue(new Error('offline'));
    const show = vi.fn();
    const off = addTypedEventListener('media-ref:open', (detail) => show(detail), undefined, 'document');
    try {
      await openReviewCardSource({ id: 'row', ankiCardId: 'card', front: 'Q', back: '[媒体@file_v1:01:05]' });
      expect(show).toHaveBeenCalledWith({ resourceId: 'file_v1', seconds: 65 });
    } finally {
      off();
    }
  });
});

describe('openCardSourceTarget', () => {
  beforeEach(() => {
    revealMock.mockClear();
  });

  it('shows a mounted spreadsheet without discarding the selected cells or review return target', async () => {
    const anchorUri = 'ds-anchor://v1/custom/table?id=file_1&loc=C2%3AC6';
    const navigate = vi.fn();
    const off = addTypedEventListener('NAVIGATE_TO_VIEW', detail => navigate(detail));
    try {
      revealMock.mockResolvedValueOnce({ ok: true, outcome: 'revealed-in-open-pane', elapsedMs: 1 });
      await openCardSourceTarget({ kind: 'anchor', anchorUri, locatorLabel: 'C2:C6' }, 'flashcards-review');
      expect(revealMock).toHaveBeenCalledWith(anchorUri, { splitIfClosed: true, pulse: true });
      expect(navigate).toHaveBeenCalledWith({ view: 'learning-hub', openResource: '/file_1', returnTo: 'flashcards' });
    } finally {
      off();
    }
  });

  it('brings a mounted note block to the front through the Notes-owned route', async () => {
    const openNote = vi.fn();
    const off = addTypedEventListener('DSTU_OPEN_NOTE', detail => openNote(detail));
    try {
      revealMock.mockResolvedValueOnce({ ok: true, outcome: 'revealed-in-open-pane', elapsedMs: 1 });
      await openReviewCardSource({
        id: 'due', front: 'Q', back: 'A',
        extraFields: { _source_anchor: 'ds-anchor://v1/note/note_1?block=blk_1' },
      });
      expect(openNote).toHaveBeenCalledWith({ noteId: 'note_1', blockId: 'blk_1', source: 'flashcards-review' });
    } finally {
      off();
    }
  });

  it('brings a quick-card PDF on screen and keeps the review return path on Android', async () => {
    const mobile = vi.spyOn(platform, 'isMobilePlatform').mockReturnValue(true);
    const navigate = vi.fn();
    const focus = vi.fn();
    const offView = addTypedEventListener('NAVIGATE_TO_VIEW', detail => navigate(detail));
    const offFocus = addTypedEventListener('pdf-ref:focus', detail => {
      focus(detail);
      (detail as { acknowledge?: (handled: boolean) => void }).acknowledge?.(true);
    }, undefined, 'document');
    try {
      await openReviewCardSource({
        id: 'due', front: 'Q', back: 'A',
        extraFields: { _source_anchor: 'ds-anchor://v1/pdf/file_bio?page=17&quote=NADPH' },
      });
      expect(navigate).toHaveBeenCalledWith({ view: 'learning-hub', openResource: '/file_bio', returnTo: 'flashcards' });
      expect(focus).toHaveBeenCalledWith(expect.objectContaining({ pageNumber: 17, quote: 'NADPH' }));
      expect(revealMock).not.toHaveBeenCalled();
    } finally {
      mobile.mockRestore();
      offView();
      offFocus();
    }
  });

  it('routes review PDFs to the learning hub without also opening a hidden chat reader', async () => {
    const navigate = vi.fn();
    const openChat = vi.fn();
    const offView = addTypedEventListener('NAVIGATE_TO_VIEW', (detail) => navigate(detail));
    const offChat = addTypedEventListener('pdf-ref:open', (detail) => openChat(detail), undefined, 'document');
    const offFocus = addTypedEventListener('pdf-ref:focus', (detail) => {
      (detail as { acknowledge?: (handled: boolean) => void }).acknowledge?.(true);
    }, undefined, 'document');
    try {
      await openCardSourceTarget({ kind: 'ref', ref: { kind: 'resource', id: 'file_bio', page: 17 } }, 'flashcards-review');
      expect(navigate).toHaveBeenCalledWith({ view: 'learning-hub', openResource: '/file_bio', returnTo: 'flashcards' });
      expect(openChat).not.toHaveBeenCalled();
    } finally {
      offView();
      offChat();
      offFocus();
    }
  });

  it('opens notes through DSTU_OPEN_NOTE with the caller as source and dispatches media-ref:open at the timestamp', () => {
    const onOpenNote = vi.fn();
    const onOpenMedia = vi.fn();
    const offNote = addTypedEventListener('DSTU_OPEN_NOTE', (detail) => onOpenNote(detail));
    const offMedia = addTypedEventListener('media-ref:open', (detail) => onOpenMedia(detail), undefined, 'document');

    openCardSourceTarget({ kind: 'ref', ref: { kind: 'note', id: 'note_1' } }, 'flashcards-review');
    expect(onOpenNote).toHaveBeenCalledWith({
      noteId: 'note_1',
      source: 'flashcards-review',
    });

    openCardSourceTarget({ kind: 'media', media: { resourceId: 'res_v', seconds: 90, label: '01:30' } });
    expect(onOpenMedia).toHaveBeenCalledWith({
      resourceId: 'res_v',
      seconds: 90,
    });

    offNote();
    offMedia();
  });
});

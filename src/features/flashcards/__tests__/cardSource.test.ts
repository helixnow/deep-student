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
  withoutCardMediaSourceRefs,
} from '../library/cardMediaSource';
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

  it('searches the library by a hint and matches the exact card id', async () => {
    invoke.mockResolvedValue({ items: [{ id: 'other' }, { id: 'card_2', sourceRef: { id: 'tb_1' } }], page: 1, pageSize: 200, total: 2 });
    const card = await findLibraryCard('card_2', '  什么是 极限  ');
    expect(card?.id).toBe('card_2');
    expect(invoke).toHaveBeenCalledWith('list_anki_library_cards', {
      request: expect.objectContaining({ search: '什么是 极限', page: 1, pageSize: 200 }),
    });
  });

  it('does not query without a hint and returns null when the id is not on the page', async () => {
    expect(await findLibraryCard('card_2', '   ')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockResolvedValue({ items: [{ id: 'other' }] });
    expect(await findLibraryCard('card_2', 'hint')).toBeNull();
  });
});

describe('openCardSourceTarget', () => {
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

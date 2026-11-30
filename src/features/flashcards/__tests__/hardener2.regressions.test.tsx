import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.defaultValue === 'string' ? opts.defaultValue : key,
    i18n: { language: 'zh-CN' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import {
  ImageOcclusionBuilderModal,
  openImageOcclusionBuilder,
} from '@/components/anki/occlusion/ImageOcclusionBuilderModal';
import { buildCardFaceCss } from '@/components/anki/utils/cardFaceStyles';
import { normalizeSingleLineDisplayMath } from '@/components/crepe/crepeMarkdownSanitizer';
import { promoteBlockquoteToCallout } from '@/components/crepe/plugins/callout/remark';
import { getVisibleCardTags } from '../cardDisplay';
import { useReviewActivity } from '../hooks/useReviewActivity';

describe('Hardener-2 regressions', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ImageOcclusionBuilderModal ignores hidden Notes/PDF hosts and routes event to the visible host', async () => {
    const onSavedHidden = vi.fn();
    const onSavedVisible = vi.fn();

    render(
      <div>
        <div data-wb-window="notes" hidden data-testid="hidden-notes-host">
          <ImageOcclusionBuilderModal onSaved={onSavedHidden} />
        </div>
        <div data-wb-window="pdf" aria-hidden="true" data-testid="aria-hidden-pdf-host">
          <ImageOcclusionBuilderModal onSaved={onSavedHidden} />
        </div>
        <div data-wb-window="flashcards" data-focused="true" data-testid="visible-flashcards-host">
          <ImageOcclusionBuilderModal onSaved={onSavedVisible} />
        </div>
        <div data-wb-window="later-hidden" data-window-minimized="true">
          <ImageOcclusionBuilderModal onSaved={onSavedHidden} />
        </div>
      </div>,
    );

    act(() => {
      openImageOcclusionBuilder({
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
        defaultDeckName: 'Anatomy',
      });
    });

    await waitFor(() => {
      const dialogs = screen.getAllByTestId('image-occlusion-builder-modal');
      expect(dialogs).toHaveLength(1);
    });
  });

  it('cardFaceStyles provides high-contrast dark mode rules for Monograph, Seminar, Architect, and Swiss', () => {
    const darkCss = buildCardFaceCss('', { darkMode: true });
    // Architect flipped back face must always be visible
    expect(darkCss).toContain('.arch-card.flipped .arch-content { display: block; }');
    // Monograph dark contrast
    expect(darkCss).toContain('body.nightMode .mono-q');
    expect(darkCss).toContain('body.nightMode .mono-rule');
    expect(darkCss).toContain('body.nightMode .mono-sep');
    // Seminar dark contrast
    expect(darkCss).toContain('body.nightMode .sem-head');
    expect(darkCss).toContain('body.nightMode .sem-q');
    expect(darkCss).toContain('body.nightMode .sem-num');
    // Architect dark contrast
    expect(darkCss).toContain('body.nightMode .arch-q');
    expect(darkCss).toContain('body.nightMode .arch-content');
    expect(darkCss).toContain('body.nightMode .arch-formula');
    // Swiss dark contrast
    expect(darkCss).toContain('body.nightMode .swiss-h1');
    expect(darkCss).toContain('body.nightMode .swiss-def-t');
    expect(darkCss).toContain('body.nightMode .swiss-def-p');
  });

  it('getVisibleCardTags filters technical mindmap-card and image-occlusion tags while keeping learner tags', () => {
    expect(
      getVisibleCardTags([
        'mindmap-card',
        'image-occlusion',
        'io-hide-one',
        'io-hide-all',
        'Biology',
        '  MINDMAP-CARD ',
        'Exam',
      ]),
    ).toEqual([
      'Biology',
      'Exam',
    ]);
    expect(getVisibleCardTags(['mindmap-card', 'image-occlusion', 'io-hide-one'])).toEqual([]);
    expect(getVisibleCardTags(undefined)).toEqual([]);
  });

  it('useReviewActivity respects custom dayRolloverHour in fallback approx aggregation', async () => {
    // 05:00 local time on 2026-05-10:
    // - with dayRolloverHour = 6 -> belongs to previous logical day 2026-05-09
    // - with dayRolloverHour = 2 -> belongs to same logical day 2026-05-10
    const localFiveAm = new Date(2026, 4, 10, 5, 0, 0, 0).toISOString();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'fsrs_get_review_statistics') {
        return Promise.reject(new Error('unavailable'));
      }
      if (cmd === 'list_anki_library_cards') {
        return Promise.resolve({
          total: 1,
          items: [
            {
              id: 'card-1',
              latestReview: { reviewedAt: localFiveAm, rating: 3 },
            },
          ],
        });
      }
      return Promise.resolve(null);
    });

    const Probe: React.FC<{ rollover: number }> = ({ rollover }) => {
      const activity = useReviewActivity({ dayRolloverHour: rollover });
      const keys = Array.from(activity.dayCounts.keys()).sort().join(',');
      return <div data-testid={`keys-${rollover}`} data-status={activity.status}>{keys}</div>;
    };

    const { rerender } = render(<Probe rollover={6} />);
    await waitFor(() => {
      expect(screen.getByTestId('keys-6').getAttribute('data-status')).toBe('ready');
    });
    expect(screen.getByTestId('keys-6').textContent).toBe('2026-05-09');

    rerender(<Probe rollover={2} />);
    await waitFor(() => {
      expect(screen.getByTestId('keys-2').getAttribute('data-status')).toBe('ready');
      expect(screen.getByTestId('keys-2').textContent).toBe('2026-05-10');
    });
  });

  it('normalizeSingleLineDisplayMath closes blockquote fences and ignores inline triple-backtick spans', () => {
    const quotedFenceThenMath = [
      '> ```ts',
      '> const x = 1;',
      '> ```',
      '> $$a^2 + b^2 = c^2$$',
    ].join('\n');
    expect(normalizeSingleLineDisplayMath(quotedFenceThenMath)).toBe(
      [
        '> ```ts',
        '> const x = 1;',
        '> ```',
        '> $$',
        '> a^2 + b^2 = c^2',
        '> $$',
      ].join('\n'),
    );

    const inlineBackticksThenMath = [
      '```inline``` code span at start of line',
      '$$E = mc^2$$',
    ].join('\n');
    expect(normalizeSingleLineDisplayMath(inlineBackticksThenMath)).toBe(
      [
        '```inline``` code span at start of line',
        '$$',
        'E = mc^2',
        '$$',
      ].join('\n'),
    );
  });

  it('promoteBlockquoteToCallout keeps only first line as title when body immediately follows without blank line', () => {
    const softBreakNode: Record<string, unknown> = {
      type: 'blockquote',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '[!important] 重点提示\n核心结论内容' },
          ],
        },
      ],
    };
    expect(promoteBlockquoteToCallout(softBreakNode as never)).toBe(true);
    expect(softBreakNode.type).toBe('callout');
    expect(softBreakNode.calloutType).toBe('important');
    expect(softBreakNode.calloutTitle).toBe('重点提示');
    expect(softBreakNode.children).toEqual([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: '核心结论内容' }],
      },
    ]);

    const hardBreakNode: Record<string, unknown> = {
      type: 'blockquote',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '[!important] 重点提示' },
            { type: 'break' },
            { type: 'text', value: '核心' },
            { type: 'strong', children: [{ type: 'text', value: '结论' }] },
          ],
        },
      ],
    };
    expect(promoteBlockquoteToCallout(hardBreakNode as never)).toBe(true);
    expect(hardBreakNode.calloutTitle).toBe('重点提示');
    expect(hardBreakNode.children).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: '核心' },
          { type: 'strong', children: [{ type: 'text', value: '结论' }] },
        ],
      },
    ]);
  });
});

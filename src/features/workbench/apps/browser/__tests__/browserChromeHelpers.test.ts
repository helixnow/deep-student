import { describe, expect, it } from 'vitest';
import type { BrowserTabInfo } from '@/features/browser';
import { computeTabCaptions } from '../BrowserTabStrip';
import { browserConnectionSecurity } from '../BrowserToolbar';
import {
  eventModifiers,
  mapScreencastPointerCoords,
  pointerButtonName,
} from '../RemoteScreencastViewport';
import { parseContextMenuLearningPayload } from '../useBrowserContextActions';

describe('RemoteScreencastViewport pure helpers', () => {
  it('maps pointer coordinates inside vertical and horizontal letterbox regions', () => {
    // 1000x500 frame inside 500x500 canvas -> rendered box is 500x250 at y=[125, 375]
    const squareRect = { left: 0, top: 0, width: 500, height: 500 };
    expect(mapScreencastPointerCoords(250, 100, 1000, 500, squareRect)).toBeNull();
    expect(mapScreencastPointerCoords(250, 400, 1000, 500, squareRect)).toBeNull();
    expect(mapScreencastPointerCoords(250, 250, 1000, 500, squareRect)).toEqual({ x: 500, y: 250 });
    expect(mapScreencastPointerCoords(0, 125, 1000, 500, squareRect)).toEqual({ x: 0, y: 0 });
    expect(mapScreencastPointerCoords(500, 375, 1000, 500, squareRect)).toEqual({
      x: 1000,
      y: 500,
    });

    // 400x800 tall frame inside 600x400 container -> rendered box is 200x400 at x=[210, 410]
    const offsetRect = { left: 10, top: 20, width: 600, height: 400 };
    expect(mapScreencastPointerCoords(150, 200, 400, 800, offsetRect)).toBeNull();
    expect(mapScreencastPointerCoords(450, 200, 400, 800, offsetRect)).toBeNull();
    expect(mapScreencastPointerCoords(310, 220, 400, 800, offsetRect)).toEqual({ x: 200, y: 400 });
  });

  it('rejects non-finite coordinates and zero-sized frames or rects', () => {
    const rect = { left: 0, top: 0, width: 500, height: 250 };
    expect(mapScreencastPointerCoords(Number.NaN, 100, 1000, 500, rect)).toBeNull();
    expect(mapScreencastPointerCoords(100, Number.POSITIVE_INFINITY, 1000, 500, rect)).toBeNull();
    expect(mapScreencastPointerCoords(100, 100, 0, 500, rect)).toBeNull();
    expect(mapScreencastPointerCoords(100, 100, 1000, 500, { left: 0, top: 0, width: 0, height: 250 })).toBeNull();
  });

  it('normalizes mouse button indices and modifier lists', () => {
    expect(pointerButtonName(0)).toBe('left');
    expect(pointerButtonName(1)).toBe('middle');
    expect(pointerButtonName(2)).toBe('right');
    expect(pointerButtonName(9)).toBe('left');

    expect(
      eventModifiers({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: true }),
    ).toEqual(['Alt', 'Meta', 'Shift']);
    expect(
      eventModifiers({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toEqual([]);
  });
});

describe('browserConnectionSecurity', () => {
  it('classifies https, http, and neutral/absent URLs accurately', () => {
    expect(browserConnectionSecurity('https://arxiv.org/abs/1706.03762', true)).toBe('secure');
    expect(browserConnectionSecurity('http://localhost:8888/lab', true)).toBe('insecure');
    expect(browserConnectionSecurity('about:blank', true)).toBe('neutral');
    expect(browserConnectionSecurity('not-a-valid-url', true)).toBe('neutral');
    expect(browserConnectionSecurity('https://arxiv.org', false)).toBe('neutral');
    expect(browserConnectionSecurity('', true)).toBe('neutral');
  });
});

describe('computeTabCaptions', () => {
  it('disambiguates tabs sharing opening prefixes via unique short segments', () => {
    const tabs: BrowserTabInfo[] = [
      {
        tabId: 'x',
        title: '热力学实验手记 · 第四章 · 课次 X · 本科讲义',
        url: 'https://example.com/x',
        active: false,
      },
      {
        tabId: 'y',
        title: '热力学实验手记 · 第四章 · 课次 Y · 本科讲义',
        url: 'https://example.com/y',
        active: true,
      },
      {
        tabId: 'z',
        title: 'Linear Algebra Notes',
        url: 'https://example.com/z',
        active: false,
      },
    ];
    const captions = computeTabCaptions(tabs, (tab) => tab.title);
    expect(captions.get('x')).toMatchObject({ caption: '课次 X', sameStart: true });
    expect(captions.get('y')).toMatchObject({ caption: '课次 Y', sameStart: true });
    expect(captions.get('z')).toMatchObject({ caption: 'Linear Algebra Notes', sameStart: false });
  });

  it('falls back to full title when colliding tabs have no unique short segment', () => {
    const tabs: BrowserTabInfo[] = [
      { tabId: 'a', title: 'SamePrefixVeryLongUniqueSuffixOne', url: 'https://a.test', active: true },
      { tabId: 'b', title: 'SamePrefixVeryLongUniqueSuffixTwo', url: 'https://b.test', active: false },
    ];
    const captions = computeTabCaptions(tabs, (tab) => tab.title);
    expect(captions.get('a')).toEqual({
      label: 'SamePrefixVeryLongUniqueSuffixOne',
      caption: 'SamePrefixVeryLongUniqueSuffixOne',
      sameStart: true,
    });
  });
});

describe('parseContextMenuLearningPayload', () => {
  it('normalizes snake_case and camelCase fields while preserving semantic metadata', () => {
    const parsed = parseContextMenuLearningPayload({
      action: 'explain',
      selection_text: '  Bayes theorem  ',
      selection_markdown: '  $$P(A|B) = \\frac{P(B|A)P(A)}{P(B)}$$  ',
      raw_tex_list: ['P(A|B)', 123],
      code_blocks: ['const x = 1;', null],
      node_summary: null,
      page_url: ' https://example.edu/prob ',
      page_title: ' Probability ',
      browserSessionId: 'bs_42',
      highlightUrl: 'https://example.edu/prob#:~:text=Bayes',
    });

    expect(parsed).toEqual({
      action: 'explain',
      selectionText: 'Bayes theorem',
      semanticMarkdown: '$$P(A|B) = \\frac{P(B|A)P(A)}{P(B)}$$',
      highlightUrl: 'https://example.edu/prob#:~:text=Bayes',
      rawTexList: ['P(A|B)'],
      codeBlocks: ['const x = 1;'],
      nodeSummary: null,
      pageUrl: 'https://example.edu/prob',
      pageTitle: 'Probability',
      sessionId: 'bs_42',
    });
  });

  it('rejects null, primitives, and unsupported actions', () => {
    expect(parseContextMenuLearningPayload(null)).toBeNull();
    expect(parseContextMenuLearningPayload('explain')).toBeNull();
    expect(parseContextMenuLearningPayload({ action: 'delete_everything' })).toBeNull();
  });
});

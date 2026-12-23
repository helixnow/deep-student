import { describe, expect, it } from 'vitest';
import { parseSemanticAnchor } from '@/ui-kernel/contracts/interop';

import {
  buildAnnotationSourceLine,
  buildAnnotationSummaryMarkdown,
  collectHighlightColors,
  filterHighlights,
  groupHighlightsByPage,
  resourceIdFromDstuPath,
  sortHighlightsForList,
  type AnnotationHighlight,
} from '../pdfAnnotationList';

const hl = (
  overrides: Partial<AnnotationHighlight> & Pick<AnnotationHighlight, 'id'>,
): AnnotationHighlight => ({
  pageIndex: 1,
  text: `text-${overrides.id}`,
  color: '#fef08a',
  rects: [{ x: 0.1, y: 0.5, width: 0.3, height: 0.02 }],
  createdAt: 0,
  coordVersion: 2,
  ...overrides,
});

describe('sortHighlightsForList', () => {
  it('orders by page, then in-page top, then createdAt', () => {
    const items = [
      hl({ id: 'p2-low', pageIndex: 2, rects: [{ x: 0, y: 0.8, width: 0.1, height: 0.02 }] }),
      hl({ id: 'p1-low', pageIndex: 1, rects: [{ x: 0, y: 0.9, width: 0.1, height: 0.02 }] }),
      hl({ id: 'p1-high', pageIndex: 1, rects: [{ x: 0, y: 0.1, width: 0.1, height: 0.02 }] }),
      hl({ id: 'p2-high', pageIndex: 2, rects: [{ x: 0, y: 0.2, width: 0.1, height: 0.02 }] }),
    ];
    expect(sortHighlightsForList(items).map((h) => h.id)).toEqual([
      'p1-high',
      'p1-low',
      'p2-high',
      'p2-low',
    ]);
  });

  it('falls back to createdAt when coord versions differ on the same page', () => {
    const legacy = hl({
      id: 'legacy',
      coordVersion: undefined,
      // 历史像素坐标：数值远大于 0–1 相对坐标，直接比较会永远排后
      rects: [{ x: 10, y: 40, width: 100, height: 14 }],
      createdAt: 1,
    });
    const v2 = hl({ id: 'v2', createdAt: 2, rects: [{ x: 0, y: 0.99, width: 0.1, height: 0.01 }] });
    expect(sortHighlightsForList([v2, legacy]).map((h) => h.id)).toEqual(['legacy', 'v2']);
  });

  it('sorts rect-less highlights to the end of the page (same coord space)', () => {
    // createdAt 反向设置：若错误落回 createdAt 兜底会把 no-rects 排前
    const noRects = hl({ id: 'no-rects', rects: [], createdAt: 1 });
    const normal = hl({ id: 'normal', createdAt: 2 });
    expect(sortHighlightsForList([noRects, normal]).map((h) => h.id)).toEqual([
      'normal',
      'no-rects',
    ]);
  });

  it('does not mutate the input array', () => {
    const items = [hl({ id: 'b', pageIndex: 2 }), hl({ id: 'a', pageIndex: 1 })];
    sortHighlightsForList(items);
    expect(items.map((h) => h.id)).toEqual(['b', 'a']);
  });
});

describe('groupHighlightsByPage', () => {
  it('groups consecutive items of the same page preserving order', () => {
    const sorted = sortHighlightsForList([
      hl({ id: 'a', pageIndex: 1 }),
      hl({ id: 'b', pageIndex: 3 }),
      hl({ id: 'c', pageIndex: 3, rects: [{ x: 0, y: 0.9, width: 0.1, height: 0.02 }] }),
    ]);
    const groups = groupHighlightsByPage(sorted);
    expect(groups.map((g) => g.page)).toEqual([1, 3]);
    expect(groups[1]!.items.map((h) => h.id)).toEqual(['b', 'c']);
  });

  it('returns empty array for empty input', () => {
    expect(groupHighlightsByPage([])).toEqual([]);
  });
});

describe('filterHighlights / collectHighlightColors', () => {
  const items = [
    hl({ id: 'y1', color: '#fef08a', text: '细胞膜的结构' }),
    hl({ id: 'g1', color: '#bbf7d0', text: '线粒体是动力工厂' }),
    hl({ id: 'y2', color: '#FEF08A', text: '细胞核内含遗传物质' }),
  ];

  it('collects distinct colors case-insensitively in first-seen order', () => {
    expect(collectHighlightColors(items)).toEqual(['#fef08a', '#bbf7d0']);
  });

  it('filters by color (case-insensitive) and by text query together', () => {
    expect(filterHighlights(items, { colors: ['#fef08a'] }).map((h) => h.id)).toEqual([
      'y1',
      'y2',
    ]);
    expect(filterHighlights(items, { query: '细胞' }).map((h) => h.id)).toEqual(['y1', 'y2']);
    expect(
      filterHighlights(items, { colors: ['#FEF08A'], query: '遗传' }).map((h) => h.id),
    ).toEqual(['y2']);
  });

  it('empty filter returns a copy of everything', () => {
    const result = filterHighlights(items, {});
    expect(result.map((h) => h.id)).toEqual(['y1', 'g1', 'y2']);
    expect(result).not.toBe(items);
  });

  it('matches query against highlight comment as well as quoted text', () => {
    const withNotes = [
      hl({ id: 'n1', text: 'KL divergence term', comment: '衡量策略偏离参考模型的正则项' }),
      hl({ id: 'n2', text: 'Reward clipping', comment: '防止极端奖励导致梯度爆炸' }),
    ];
    expect(filterHighlights(withNotes, { query: '正则项' }).map((h) => h.id)).toEqual(['n1']);
    expect(filterHighlights(withNotes, { query: 'clipping' }).map((h) => h.id)).toEqual(['n2']);
  });
});

describe('resourceIdFromDstuPath', () => {
  it('takes the last path segment', () => {
    expect(resourceIdFromDstuPath('/我的教材/tb_xyz789')).toBe('tb_xyz789');
    expect(resourceIdFromDstuPath('/file_1')).toBe('file_1');
  });

  it('returns null for empty/blank paths', () => {
    expect(resourceIdFromDstuPath(undefined)).toBeNull();
    expect(resourceIdFromDstuPath(null)).toBeNull();
    expect(resourceIdFromDstuPath('')).toBeNull();
    expect(resourceIdFromDstuPath('/')).toBeNull();
  });
});

describe('buildAnnotationSourceLine', () => {
  it('keeps a long quote with parentheses inside the parser budget', () => {
    const line = buildAnnotationSourceLine({
      sourceId: 'tb_12345678', page: 1, label: '出处',
      quote: '结论(1)及条件(2)的说明。' + '中'.repeat(250),
      highlight: hl({ id: 'long' }),
    });
    const href = line.slice('[出处]('.length, -1).replace(/^<|>$/g, '');
    expect(parseSemanticAnchor(href)).toMatchObject({
      kind: 'pdf', page: 1, resourceId: 'tb_12345678',
      rect: { x: 0.1, y: 0.5, w: 0.3, h: 0.02 },
    });
  });

  it('emits a pdfref:// markdown link when sourceId is known', () => {
    expect(
      buildAnnotationSourceLine({ label: '—— 摘自《x.pdf》第 3 页', sourceId: 'tb_1', page: 3 }),
    ).toBe('[—— 摘自《x.pdf》第 3 页](pdfref://tb_1?page=3)');
  });

  it('degrades to plain text without sourceId', () => {
    expect(
      buildAnnotationSourceLine({ label: '—— 摘自《x.pdf》第 3 页', sourceId: null, page: 3 }),
    ).toBe('—— 摘自《x.pdf》第 3 页');
  });
});

describe('buildAnnotationSummaryMarkdown', () => {
  const labels = {
    pageHeading: (page: number) => `第 ${page} 页`,
    sourceLine: (page: number) => `—— 摘自《x.pdf》第 ${page} 页`,
  };

  it('keeps legacy pixel and missing rectangles on page-and-quote links', () => {
    const md = buildAnnotationSummaryMarkdown({
      highlights: [
        hl({ id: 'b', pageIndex: 2, text: '第二页摘录', rects: [] }),
        hl({ id: 'a', pageIndex: 1, text: '首页摘录\n跨行', coordVersion: undefined }),
      ],
      sourceId: 'tb_1',
      labels,
    });
    expect(md).toBe(
      [
        '## 第 1 页',
        '',
        '> 首页摘录',
        '> 跨行',
        '',
        '[—— 摘自《x.pdf》第 1 页](pdfref://tb_1?page=1&quote=%E9%A6%96%E9%A1%B5%E6%91%98%E5%BD%95%20%E8%B7%A8%E8%A1%8C)',
        '',
        '## 第 2 页',
        '',
        '> 第二页摘录',
        '',
        '[—— 摘自《x.pdf》第 2 页](pdfref://tb_1?page=2&quote=%E7%AC%AC%E4%BA%8C%E9%A1%B5%E6%91%98%E5%BD%95)',
        '',
      ].join('\n'),
    );
  });

  it('distinguishes the same sentence at two positions on a page, starting at the first highlighted line', () => {
    const quote = 'Shade (see Fig. 1) lowers temperatures.';
    const md = buildAnnotationSummaryMarkdown({
      highlights: [0.55, 0.2].map(y => hl({
        id: String(y), text: quote, rects: [
          { x: 0.2, y, width: 0.6, height: 0.03 },
          { x: 0.2, y: y + 0.04, width: 0.3, height: 0.03 },
        ],
      })),
      sourceId: 'file_paper', labels,
    });
    const anchors = [...md.matchAll(/\]\((ds-anchor:[^)]+)\)/g)].map(match => parseSemanticAnchor(match[1]!));
    expect(anchors).toEqual([0.2, 0.55].map(y => ({
      kind: 'pdf', resourceId: 'file_paper', page: 1, quote, rect: { x: 0.2, y, w: 0.6, h: 0.03 },
    })));
  });

  it('degrades source lines to plain text without sourceId', () => {
    const md = buildAnnotationSummaryMarkdown({
      highlights: [hl({ id: 'a', pageIndex: 5, text: '摘录' })],
      sourceId: null,
      labels,
    });
    expect(md).toContain('—— 摘自《x.pdf》第 5 页');
    expect(md).not.toContain('pdfref://');
  });

  it('returns empty string for empty highlight list', () => {
    expect(buildAnnotationSummaryMarkdown({ highlights: [], sourceId: 'tb_1', labels })).toBe('');
  });

  it('exports highlight comments beneath the quote block when present', () => {
    const md = buildAnnotationSummaryMarkdown({
      highlights: [
        hl({
          id: 'c1',
          pageIndex: 4,
          text: 'Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V',
          comment: '除以 sqrt(d_k) 是为了避免大维度点积把 softmax 推入梯度极小的饱和区。',
        }),
      ],
      sourceId: 'tb_attn',
      labels: { ...labels, commentPrefix: '批注：' },
    });
    expect(md).toBe(
      [
        '## 第 4 页',
        '',
        '> Attention(Q, K, V) = softmax(QK^T / sqrt(d_k))V',
        '',
        '**批注：** 除以 sqrt(d_k) 是为了避免大维度点积把 softmax 推入梯度极小的饱和区。',
        '',
        '[—— 摘自《x.pdf》第 4 页](ds-anchor://v1/pdf/tb_attn?page=4&rect=0.1000,0.5000,0.3000,0.0200&quote=Attention%28Q%2C%20K%2C%20V%29%20%3D%20softmax%28QK%5ET%20%2F%20sqrt%28d_k%29%29V)',
        '',
      ].join('\n'),
    );
  });
});

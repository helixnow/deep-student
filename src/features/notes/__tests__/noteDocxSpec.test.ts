import { describe, expect, it } from 'vitest';
import {
  getDocxLocalizedLabels,
  markdownToDocxBlocks,
  markdownToDocxSpec,
  stripFrontMatter,
} from '../noteDocxSpec';
import { base64ToBytes, docxFileName } from '../noteDocxExport';
import { computePageGuideOffsets } from '../components/NotePrintPreviewDialog';
import { MAX_APPEARANCE_CACHE_ENTRIES } from '../noteAppearance';

const handoutMd = `---
title: x
---

# 机器学习讲义

概述段落。

## 一、梯度下降

[媒体@file_abc:01:05]

主旨 **加粗** 与 \`代码\`。

### 学习率

![图 1 损失曲面](notes_assets/_global/note_1/a.jpg)

*图 1 损失曲面*

**表 1 对比**

| 方法 | 特点 |
| --- | --- |
| SGD | 快 |

1. 第一
2. 第二
   - 子项

> 注意事项

\`\`\`python
print(1)
\`\`\`
`;

describe('markdownToDocxBlocks', () => {
  it('maps headings, rich paragraphs, figures with captions, captioned tables, nested lists, notes and code', () => {
    const blocks = markdownToDocxBlocks(handoutMd, { locale: 'zh-CN' });
    expect(blocks).toEqual([
      { type: 'heading', level: 1, text: '机器学习讲义' },
      { type: 'paragraph', text: '概述段落。' },
      { type: 'heading', level: 2, text: '一、梯度下降' },
      { type: 'paragraph', text: '[媒体来源：file_abc 01:05]' },
      {
        type: 'paragraph',
        text: '主旨 加粗 与 代码。',
        runs: [
          { text: '主旨 ' },
          { text: '加粗', bold: true },
          { text: ' 与 ' },
          { text: '代码', code: true },
          { text: '。' },
        ],
      },
      { type: 'heading', level: 3, text: '学习率' },
      {
        type: 'image',
        src: 'notes_assets/_global/note_1/a.jpg',
        alt: '图 1 损失曲面',
        caption: '图 1 损失曲面',
      },
      { type: 'table', header: true, caption: '表 1 对比', rows: [['方法', '特点'], ['SGD', '快']] },
      {
        type: 'list',
        ordered: true,
        items: ['第一', '第二', '    – 子项'],
        richItems: [
          { text: '第一', depth: 0, ordered: true, index: 1 },
          { text: '第二', depth: 0, ordered: true, index: 2 },
          { text: '子项', depth: 1, ordered: false },
        ],
      },
      { type: 'paragraph', role: 'note', text: '注意事项' },
      { type: 'code', lang: 'python', text: 'print(1)' },
    ]);
  });

  it('preserves bold, italic, strikethrough, inline code, ==highlight==, wikilinks, callouts, and column unwrapping', () => {
    const md = [
      '包含 **加粗**、*斜体*、~~删除线~~、`inline_fn()`、==荧光重点== 与 [[反向传播#链式法则|BP 推导]]。',
      '',
      '> [!WARNING] 易错边界',
      '> 当步长 $\\eta > \\frac{2}{L}$ 时**发散**，详见 [[凸优化]]。',
      '',
      ':::ds-columns',
      ':::column',
      '左栏要点',
      ':::column',
      '右栏要点',
      ':::',
    ].join('\n');

    const blocks = markdownToDocxBlocks(md, { locale: 'zh-CN' });
    expect(blocks[0]).toEqual({
      type: 'paragraph',
      text: '包含 加粗、斜体、删除线、inline_fn()、荧光重点 与 BP 推导。',
      runs: [
        { text: '包含 ' },
        { text: '加粗', bold: true },
        { text: '、' },
        { text: '斜体', italic: true },
        { text: '、' },
        { text: '删除线', strike: true },
        { text: '、' },
        { text: 'inline_fn()', code: true },
        { text: '、' },
        { text: '荧光重点', highlight: true },
        { text: ' 与 ' },
        { text: 'BP 推导', wikilink: '反向传播#链式法则' },
        { text: '。' },
      ],
    });
    expect(blocks[1]).toEqual({
      type: 'callout',
      calloutType: 'warning',
      title: '易错边界',
      text: '当步长 $\\eta > \\frac{2}{L}$ 时发散，详见 凸优化。',
      runs: [
        { text: '当步长 ' },
        { text: '\\eta > \\frac{2}{L}', math: true },
        { text: ' 时' },
        { text: '发散', bold: true },
        { text: '，详见 ' },
        { text: '凸优化', wikilink: '凸优化' },
        { text: '。' },
      ],
    });
    expect(blocks.slice(2)).toEqual([
      { type: 'paragraph', text: '左栏要点' },
      { type: 'paragraph', text: '右栏要点' },
    ]);
  });

  it('inlines data URLs and keeps text around inline images', () => {
    const blocks = markdownToDocxBlocks('前文 ![](data:image/png;base64,AAAA) 后文');
    expect(blocks).toEqual([
      { type: 'paragraph', text: '前文  后文' },
      { type: 'image', data: 'data:image/png;base64,AAAA' },
    ]);
  });

  it('strips YAML front matter', () => {
    expect(stripFrontMatter('---\na: 1\n---\nbody')).toBe('body');
  });

  it('keeps literal dollars in explicit text runs so the Word writer cannot pair them as math', () => {
    const blocks = markdownToDocxBlocks([
      '材料 \\$5，运费 \\$3。',
      '',
      '> 收入 \\$24 和 \\$14，净收入 \\$30。',
      '',
      '净收入 $R = 4x + 2y - 8$，即 \\$30。',
    ].join('\n'));

    expect(blocks).toMatchObject([
      { type: 'paragraph', runs: [{ text: '材料 $5，运费 $3。' }] },
      { type: 'paragraph', role: 'note', runs: [{ text: '收入 $24 和 $14，净收入 $30。' }] },
      {
        type: 'paragraph',
        runs: [
          { text: '净收入 ' },
          { text: 'R = 4x + 2y - 8', math: true },
          { text: '，即 $30。' },
        ],
      },
    ]);
  });

  it('keeps quotes and fenced code in list item runs alongside dollar amounts', () => {
    const [list] = markdownToDocxBlocks([
      '- 运费 \\$5',
      '  > 仅限首件',
      '- 材料 \\$3',
      '  > 数量 $x$',
      '  ```js',
      '  if (x === 1) {',
      '    print("$3");',
      '  }',
      '  ```',
      '  - 子项',
    ].join('\n'));

    const lineBreak = { text: '\n', break: true };
    expect(list).toMatchObject({
      type: 'list',
      richItems: [
        { depth: 0, runs: [{ text: '运费 $5' }, lineBreak, { text: '仅限首件' }] },
        {
          depth: 0,
          runs: [
            { text: '材料 $3' }, lineBreak,
            { text: '数量 ' }, { text: 'x', math: true }, lineBreak,
            { text: 'if (x === 1) {', code: true }, lineBreak,
            { text: '  print("$3");', code: true }, lineBreak,
            { text: '}', code: true },
          ],
        },
        { depth: 1, text: '子项' },
      ],
    });
  });

  it('emits dedicated math blocks for display equations and preserves inline math runs in lists and tables', () => {
    const md = [
      '当 $x > 0$ 时满足 $\\alpha + \\beta = 1$，价格 $50 不应误判。',
      '',
      '$$',
      '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
      '$$',
      '',
      '- 列表行内公式 $E = mc^2$',
      '',
      '| 符号 | 定义 |',
      '| --- | --- |',
      '| $\\nabla f$ | **梯度** |',
    ].join('\n');

    const blocks = markdownToDocxBlocks(md);
    expect(blocks[0]).toMatchObject({
      type: 'paragraph',
      text: '当 $x > 0$ 时满足 $\\alpha + \\beta = 1$，价格 $50 不应误判。',
      runs: [
        { text: '当 ' },
        { text: 'x > 0', math: true },
        { text: ' 时满足 ' },
        { text: '\\alpha + \\beta = 1', math: true },
        { text: '，价格 $50 不应误判。' },
      ],
    });
    expect(blocks[1]).toEqual({
      type: 'math',
      text: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}',
    });
    expect(blocks[2]).toMatchObject({
      type: 'list',
      ordered: false,
      items: ['列表行内公式 $E = mc^2$'],
      richItems: [
        {
          text: '列表行内公式 $E = mc^2$',
          depth: 0,
          ordered: false,
          runs: [{ text: '列表行内公式 ' }, { text: 'E = mc^2', math: true }],
        },
      ],
    });
    expect(blocks[3]).toMatchObject({
      type: 'table',
      header: true,
      rows: [['符号', '定义'], ['$\\nabla f$', '梯度']],
      richRows: [
        [{ text: '符号' }, { text: '定义' }],
        [
          { text: '$\\nabla f$', runs: [{ text: '\\nabla f', math: true }] },
          { text: '梯度', runs: [{ text: '梯度', bold: true }] },
        ],
      ],
    });
  });

  it('converts thematic breaks (---) to explicit pagebreak blocks without turning front matter into pagebreaks', () => {
    const md = [
      '---',
      'title: 重做卷',
      '---',
      '',
      '第一页题目内容',
      '',
      '---',
      '',
      '第二页答案解析',
    ].join('\n');

    const blocks = markdownToDocxBlocks(md);
    expect(blocks).toEqual([
      { type: 'paragraph', text: '第一页题目内容' },
      { type: 'pagebreak' },
      { type: 'paragraph', text: '第二页答案解析' },
    ]);
  });

  it('localizes provenance anchors and Cornell labels in both zh-CN and en-US', () => {
    const md = [
      '参考论文见 [Attention Is All You Need](https://arxiv.org/abs/1706.03762)。',
      '',
      '课堂讲解见 [媒体@file_lecture:05:07]，教材见 [微积分定理](pdfref://calculus_ch2?page=12) 与 [第 18 页](pdfref://calculus_ch2?page=18)。',
      '',
      '视频回看 [梯度推导](media://lecture_03?t=307)，讲义标注 [PDF@linalg_notes:8-10]。',
    ].join('\n');

    const zhBlocks = markdownToDocxBlocks(md, { locale: 'zh-CN' });
    expect(zhBlocks[0]).toMatchObject({
      type: 'paragraph',
      text: '参考论文见 [Attention Is All You Need](https://arxiv.org/abs/1706.03762)。',
      runs: [
        { text: '参考论文见 ' },
        { text: 'Attention Is All You Need', link: 'https://arxiv.org/abs/1706.03762' },
        { text: '。' },
      ],
    });
    expect(zhBlocks[1]).toEqual({
      type: 'paragraph',
      text: '课堂讲解见 [媒体来源：file_lecture 05:07]，教材见 微积分定理（来源：calculus_ch2 · 第 12 页） 与 第 18 页（来源：calculus_ch2）。',
    });
    expect(zhBlocks[2]).toEqual({
      type: 'paragraph',
      text: '视频回看 梯度推导（来源：lecture_03 · 05:07），讲义标注 [PDF来源：linalg_notes 第 8-10 页]。',
    });

    const enBlocks = markdownToDocxBlocks(md, { locale: 'en-US' });
    expect(enBlocks[1]).toEqual({
      type: 'paragraph',
      text: '课堂讲解见 [Media source: file_lecture 05:07]，教材见 微积分定理 (Source: calculus_ch2 · p. 12) 与 第 18 页 (Source: calculus_ch2)。',
    });
    expect(enBlocks[2]).toEqual({
      type: 'paragraph',
      text: '视频回看 梯度推导 (Source: lecture_03 · 05:07)，讲义标注 [PDF source: linalg_notes p. 8-10]。',
    });

    const enLabels = getDocxLocalizedLabels('en-US');
    expect(enLabels.cornellCuesHeader).toBe('Cues & Questions');
    expect(enLabels.cornellSummaryHeader).toBe('Key Summary & Review');
  });
});

describe('markdownToDocxSpec', () => {
  it('default template emits v2 standard spec and de-duplicates the leading H1 against the note title', () => {
    const spec = markdownToDocxSpec(handoutMd, { title: '机器学习讲义', template: 'default', locale: 'zh-CN' });
    expect(spec.title).toBe('机器学习讲义');
    expect(spec.formatVersion).toBe(2);
    expect(spec.layout).toBe('standard');
    expect(spec.template).toBeUndefined();
    expect(spec.blocks[0]).toEqual({ type: 'paragraph', text: '概述段落。' });
  });

  it('de-duplicates leading H1 when punctuation, brackets, underscores, or trailing version marker differ', () => {
    const md = '# 新版临床切点急救单（48h）\n\n正文第一段。';
    const spec = markdownToDocxSpec(md, { title: '新版临床切点急救单_48h版', template: 'default' });
    expect(spec.title).toBe('新版临床切点急救单_48h版');
    expect(spec.blocks).toEqual([{ type: 'paragraph', text: '正文第一段。' }]);

    const prefixMd = '# 新版临床切点急救单\n\n正文第一段。';
    const prefixSpec = markdownToDocxSpec(prefixMd, { title: '新版临床切点急救单_48h版', template: 'default' });
    expect(prefixSpec.blocks).toEqual([{ type: 'paragraph', text: '正文第一段。' }]);

    const distinctMd = '# 高数第一章：极限与连续\n\n正文第一段。';
    const distinctSpec = markdownToDocxSpec(distinctMd, { title: '高数', template: 'default' });
    expect(distinctSpec.blocks[0]).toEqual({ type: 'heading', level: 1, text: '高数第一章：极限与连续' });
  });

  it('handout template emits Cornell layout and promotes headings so sections become level 1 cue anchors', () => {
    const spec = markdownToDocxSpec(handoutMd, {
      title: '机器学习讲义',
      template: 'handout',
      date: '2026年12月6日',
      locale: 'zh-CN',
    });
    expect(spec.formatVersion).toBe(2);
    expect(spec.layout).toBe('cornell');
    expect(spec.template).toBe('handout');
    expect(spec.date).toBe('2026年12月6日');
    expect(spec.labels?.cornellCuesHeader).toBe('线索与疑问');
    const headings = spec.blocks.filter((b) => b.type === 'heading');
    expect(headings).toEqual([
      { type: 'heading', level: 1, text: '一、梯度下降' },
      { type: 'heading', level: 2, text: '学习率' },
    ]);
  });
});

describe('print preview guides & appearance cache contracts', () => {
  it('computes page guide offsets accurately across manual --- section breaks and overflow pages', () => {
    // Section 1 is 1200px (> 1000px page height -> guide at page 1), manual hr occupies 200..240,
    // Section 2 starts at 1240 and is 1300px tall (-> guide at page 3 because section 1 consumed pages 1..2).
    const guides = computePageGuideOffsets({
      pageHeightPx: 1000,
      paddingTopPx: 40,
      totalHeightPx: 2540,
      sectionHeightsPx: [1200, 1300],
      segmentRanges: [
        { start: 0, end: 1200 },
        { start: 1240, end: 2540 },
      ],
    });
    expect(guides).toEqual([
      { offsetPx: 1040, page: 1 },
      { offsetPx: 2280, page: 3 },
    ]);
  });

  it('caps noteAppearance cache entries with a bounded LRU limit', () => {
    expect(MAX_APPEARANCE_CACHE_ENTRIES).toBe(2000);
  });
});

describe('export helpers', () => {
  it('sanitises file names', () => {
    expect(docxFileName('a/b:c?')).toBe('a b c.docx');
    expect(docxFileName('复盘', 'handout')).toBe('复盘-Cornell.docx');
    expect(docxFileName('a'.repeat(79) + '📑more')).toBe('a'.repeat(79) + '📑.docx');
    expect(new TextEncoder().encode(docxFileName('📑'.repeat(80), 'handout')).length).toBeLessThanOrEqual(255);
    expect(docxFileName('  ')).toBe('note.docx');
  });
  it('decodes base64 to bytes', () => {
    expect(Array.from(base64ToBytes('AQID'))).toEqual([1, 2, 3]);
  });
});

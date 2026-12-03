import { describe, expect, it } from 'vitest';
import { markdownToDocxBlocks, markdownToDocxSpec, stripFrontMatter } from '../noteDocxSpec';
import { base64ToBytes, docxFileName } from '../noteDocxExport';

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
  it('maps headings, paragraphs, figures with captions, captioned tables, lists, notes and code', () => {
    const blocks = markdownToDocxBlocks(handoutMd);
    expect(blocks).toEqual([
      { type: 'heading', level: 1, text: '机器学习讲义' },
      { type: 'paragraph', text: '概述段落。' },
      { type: 'heading', level: 2, text: '一、梯度下降' },
      { type: 'paragraph', text: '[媒体来源：file_abc 01:05]' },
      { type: 'paragraph', text: '主旨 加粗 与 代码。' },
      { type: 'heading', level: 3, text: '学习率' },
      {
        type: 'image',
        src: 'notes_assets/_global/note_1/a.jpg',
        alt: '图 1 损失曲面',
        caption: '图 1 损失曲面',
      },
      { type: 'table', header: true, caption: '表 1 对比', rows: [['方法', '特点'], ['SGD', '快']] },
      { type: 'list', ordered: true, items: ['第一', '第二', '    – 子项'] },
      { type: 'paragraph', role: 'note', text: '注意事项' },
      { type: 'code', text: 'print(1)' },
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

  it('emits dedicated math blocks for display equations and preserves $...$ delimiters for inline math', () => {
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
      '| $\\nabla f$ | 梯度 |',
    ].join('\n');

    const blocks = markdownToDocxBlocks(md);
    expect(blocks).toEqual([
      { type: 'paragraph', text: '当 $x > 0$ 时满足 $\\alpha + \\beta = 1$，价格 $50 不应误判。' },
      { type: 'math', text: '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}' },
      { type: 'list', ordered: false, items: ['列表行内公式 $E = mc^2$'] },
      { type: 'table', header: true, rows: [['符号', '定义'], ['$\\nabla f$', '梯度']] },
    ]);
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

  it('preserves external markdown hyperlinks and renders human-readable provenance for media and local anchors', () => {
    const md = [
      '参考论文见 [Attention Is All You Need](https://arxiv.org/abs/1706.03762)。',
      '',
      '课堂讲解见 [媒体@file_lecture:05:07]，教材见 [微积分定理](pdfref://calculus_ch2?page=12) 与 [第 18 页](pdfref://calculus_ch2?page=18)。',
      '',
      '视频回看 [梯度推导](media://lecture_03?t=307)，讲义标注 [PDF@linalg_notes:8-10]。',
    ].join('\n');

    const blocks = markdownToDocxBlocks(md);
    expect(blocks).toEqual([
      {
        type: 'paragraph',
        text: '参考论文见 [Attention Is All You Need](https://arxiv.org/abs/1706.03762)。',
      },
      {
        type: 'paragraph',
        text: '课堂讲解见 [媒体来源：file_lecture 05:07]，教材见 微积分定理（来源：calculus_ch2 · 第 12 页） 与 第 18 页（来源：calculus_ch2）。',
      },
      {
        type: 'paragraph',
        text: '视频回看 梯度推导（来源：lecture_03 · 05:07），讲义标注 [PDF来源：linalg_notes 第 8-10 页]。',
      },
    ]);
  });
});

describe('markdownToDocxSpec', () => {
  it('default template de-duplicates the leading H1 against the note title', () => {
    const spec = markdownToDocxSpec(handoutMd, { title: '机器学习讲义', template: 'default' });
    expect(spec.title).toBe('机器学习讲义');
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

  it('handout template promotes headings so sections are level 1', () => {
    const spec = markdownToDocxSpec(handoutMd, { title: '机器学习讲义', template: 'handout', date: '2026年10月4日' });
    expect(spec.template).toBe('handout');
    expect(spec.date).toBe('2026年10月4日');
    const headings = spec.blocks.filter((b) => b.type === 'heading');
    expect(headings).toEqual([
      { type: 'heading', level: 1, text: '一、梯度下降' },
      { type: 'heading', level: 2, text: '学习率' },
    ]);
  });
});

describe('export helpers', () => {
  it('sanitises file names', () => {
    expect(docxFileName('a/b:c?')).toBe('a b c.docx');
    expect(docxFileName('  ')).toBe('note.docx');
  });
  it('decodes base64 to bytes', () => {
    expect(Array.from(base64ToBytes('AQID'))).toEqual([1, 2, 3]);
  });
});

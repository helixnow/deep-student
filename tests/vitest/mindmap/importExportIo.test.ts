/**
 * W08 导入导出增强测试：
 * - Markdown 文件导入与粘贴解析对齐（B5）
 * - .mm 大纲导入
 * - .xmind 导出（content.json 最小合法包）与导入往返
 * - 子树 Markdown 导出契约
 * - importFromFile 扩展名路由（B11）与 detectFormat 增强
 */
import { Blob as NodeBlob } from 'node:buffer';
import JSZip from 'jszip';
import katex from 'katex';
import { describe, expect, it, vi } from 'vitest';

// 让 i18n 文案确定可断言（合成根标题 / 空导图等）。
// 注意：exporters 经 fileManager/store 链会连带加载 src/i18n.ts，
// 因此 mock 需带上 isInitialized/on/addResourceBundle 等最小实例面，避免真实 init 崩溃。
vi.mock('i18next', () => {
  const t = (key: string, params?: Record<string, unknown>) =>
    params
      ? `${key} ${Object.entries(params).map(([, v]) => String(v)).join(' | ')}`
      : key;
  const mock = {
    t,
    isInitialized: true,
    language: 'zh-CN',
    use: () => mock,
    init: () => Promise.resolve(t),
    on: () => mock,
    off: () => mock,
    changeLanguage: () => Promise.resolve(t),
    addResourceBundle: () => mock,
  };
  return { default: mock };
});

import {
  createXmindImportReport,
  detectFormat,
  importFromFile,
  importFromMmOutline,
  importFromMmapZip,
  importFromMarkdown,
  importFromXmindZip,
  importMindMap,
} from '@/features/mindmap/utils/importers';
import {
  buildXmindContentJson,
  exportNodesToMarkdown,
  exportSubtreeToMarkdown,
  exportToMarkdown,
  exportToXmindZip,
} from '@/features/mindmap/utils/exporters';
import { looksLikeMarkdownList, markdownListToNodes } from '@/features/mindmap/utils/pasteMarkdown';
import { nodesToMarkdown, readMindMapClipboard } from '@/features/mindmap/utils/clipboardCodec';
import { buildMindmapFromNoteMarkdown } from '@/features/notes/noteToMindmap';
import type { MindMapDocument, MindMapNode } from '@/features/mindmap/types';

function doc(root: MindMapNode, associations?: MindMapDocument['associations']): MindMapDocument {
  return {
    version: '1.0',
    root,
    meta: { createdAt: '2026-01-01T00:00:00.000Z' },
    ...(associations ? { associations } : {}),
  };
}

async function readClipboardOutline(data: Record<string, string>) {
  const item = {
    types: Object.keys(data),
    getType: async (type: string) => new NodeBlob([data[type]], { type }),
  };
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('navigator', { clipboard: { read: async () => [item] } });
  try {
    const result = await readMindMapClipboard();
    if (result.kind !== 'markdown') throw new Error('Expected a Markdown outline');
    expect(result.text).toBe(data['text/plain']);
    return markdownListToNodes(result.markdown);
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('importFromMarkdown (aligned with paste parser, B5)', () => {
  it('parses ordered lists into hierarchy', () => {
    const document = importFromMarkdown('1. root\n   1. child\n   2. sibling');
    expect(document.root.id).toBe('root');
    expect(document.root.text).toBe('root');
    expect(document.root.children.map((n) => n.text)).toEqual(['child', 'sibling']);
  });

  it('parses • bullets', () => {
    const document = importFromMarkdown('• parent\n  • child');
    expect(document.root.text).toBe('parent');
    expect(document.root.children[0].text).toBe('child');
  });

  it('parses indentation-only outlines', () => {
    const document = importFromMarkdown('Parent\n  Child\n    Deep');
    expect(document.root.text).toBe('Parent');
    expect(document.root.children[0].text).toBe('Child');
    expect(document.root.children[0].children[0].text).toBe('Deep');
  });

  it('synthesizes a root for multi-root forests instead of forcing the first line', () => {
    const document = importFromMarkdown('- a\n- b');
    expect(document.root.id).toBe('root');
    expect(document.root.children.map((n) => n.text)).toEqual(['a', 'b']);
  });

  it('keeps heading + list structure as a single root', () => {
    const document = importFromMarkdown('# Title\n- item\n  - nested');
    expect(document.root.text).toBe('Title');
    expect(document.root.children[0].text).toBe('item');
    expect(document.root.children[0].children[0].text).toBe('nested');
  });

  it('parses GFM task markers into completed state', () => {
    const document = importFromMarkdown('- [ ] todo\n  - [x] done');
    expect(document.root.completed).toBe(false);
    expect(document.root.children[0].completed).toBe(true);
  });

  it('returns the empty-map placeholder for blank input', () => {
    const document = importFromMarkdown('   \n  ');
    expect(document.root.id).toBe('root');
    expect(document.root.children).toEqual([]);
  });

  it('round-trips exportToMarkdown output including escaped note lines', () => {
    const source = doc({
      id: 'root',
      text: 'Root',
      note: '- note that looks like a bullet\n> quoted note line',
      children: [
        { id: 'c1', text: 'Child', note: 'plain note', children: [], completed: true },
      ],
    });
    const markdown = exportToMarkdown(source);
    const imported = importFromMarkdown(markdown);

    expect(imported.root.text).toBe('Root');
    expect(imported.root.note).toBe('- note that looks like a bullet\n> quoted note line');
    expect(imported.root.children[0].text).toBe('Child');
    expect(imported.root.children[0].note).toBe('plain note');
    expect(imported.root.children[0].completed).toBe(true);
  });

  it('round-trips multiline headings and tasks without moving their siblings', () => {
    const root = {
      id: 'root', text: '函数\n# 图像', note: '公式与例题',
      children: [
        {
          id: 'a', text: '分段函数\n- 分界点 $x=0$\n1. 左右极限', completed: false,
          children: [{ id: 'left', text: '左极限', children: [] }],
        },
        { id: 'b', text: '例题\n- [ ] 检查 $\\frac{1}{x}$', completed: true, children: [] },
        { id: 'c', text: '例题', children: [] },
      ],
    };
    const imported = importFromMarkdown(exportToMarkdown(doc(root))).root;
    expect(imported).toMatchObject({ text: '函数 # 图像', note: root.note });
    expect(imported.children.map(node => node.text)).toEqual([
      '分段函数 - 分界点 $x=0$ 1. 左右极限', '例题 - [ ] 检查 $\\frac{1}{x}$', '例题',
    ]);
    expect(imported.children[0].children.map(node => node.text)).toEqual(['左极限']);
    expect(imported.children.map(node => node.completed)).toEqual([false, true, undefined]);
  });

  it('keeps indented bullets, tasks, numbering and quotes inside the original note', () => {
    const note = '## 要点\n先列条件\n  - 分界点 $x=0$\n  1) 核对\n    * [x] 代入\n  > 结论\n再核对';
    const source = doc({
      id: 'root', text: '图像', note,
      children: [
        { id: 'a', text: '例题', note, children: [{ id: 'b', text: '左极限', children: [] }] },
        { id: 'c', text: '例题', children: [] },
      ],
    });
    const { root } = importFromMarkdown(exportToMarkdown(source));
    expect(root.children.map(node => node.text)).toEqual(['例题', '例题']);
    expect(root.children[0].children.map(node => node.text)).toEqual(['左极限']);
    expect(root.note).toBe(note);
    expect(root.children[0].note).toBe(note);
  });

  it('distinguishes line breaks from literal references, backslashes and math in list titles', () => {
    const text = '字面 &#10; &amp;#10; &amp;amp;#10; &amp; \\n\r\n\r\n$\\sum_{i=1}^n i$\n> 注释';
    const [node] = markdownListToNodes(exportNodesToMarkdown([{ id: 'a', text, children: [] }]));
    expect(node.text).toBe('字面 &#10; &amp;#10; &amp;amp;#10; &amp; \\n  $\\sum_{i=1}^n i$ > 注释');
    expect(node.note).toBeUndefined();
  });

  it('keeps literal references in plain outlines and ordinary Markdown notes', () => {
    const plain = importFromMarkdown('实体 &#10;\n  示例 &amp;#10;');
    expect(plain.root.text).toBe('实体 &#10;');
    expect(plain.root.children[0].text).toBe('示例 &amp;#10;');
    const marked = importFromMarkdown('1. 条件\n   1) [x] 检查\n      字面 &#10;');
    expect(marked.root.children[0]).toMatchObject({ text: '检查', completed: true, note: '字面 &#10;' });
  });

  it('keeps literal task labels separate from completion state', () => {
    const labels = ['[x] \n正文', '[ ] \n正文', '[X] 计算 $x^2$', '[ ] 标记'];
    const children = labels.map((text, i) => ({ id: String(i), text, children: [] }));
    const root = importFromMarkdown(exportToMarkdown(doc({ id: 'root', text: '符号', children }))).root;
    expect(root.children.map(node => node.text)).toEqual(['[x]  正文', '[ ]  正文', '[X] 计算 $x^2$', '[ ] 标记']);
    expect(root.children.every(node => node.completed === undefined)).toBe(true);
    const plain = markdownListToNodes(nodesToMarkdown(children.slice(2)));
    expect(plain.map(node => node.text)).toEqual(labels.slice(2));
    expect(plain.every(node => node.completed === undefined)).toBe(true);
  });

  it('keeps indented marker-only notes free of escape characters', () => {
    const note = '  - \n   1) \n  +  \n  2.  \n  \\- 已转义';
    const { root } = importFromMarkdown(exportToMarkdown(doc({ id: 'root', text: '符号', note, children: [] })));
    expect(root.note).toBe('  -\n   1)\n  +\n  2.\n  \\- 已转义');
    expect(root.children).toEqual([]);
  });

  it('keeps entity examples literal after reading HTML and plain clipboard content', async () => {
    const title = '字符 &#10;';
    const html = '<h1>字符 &amp;#10;</h1><ul><li>字符 &amp;#10;</li></ul>' +
      '<p class="MsoListParagraph">• 字符 &amp;#10;</p>';
    const text = nodesToMarkdown([{ id: 'n', text: title, children: [] }]);
    const [heading] = await readClipboardOutline({ 'text/html': html, 'text/plain': title });
    expect([heading.text, ...heading.children.map(node => node.text)]).toEqual([title, title, title]);
    expect((await readClipboardOutline({ 'text/plain': text }))[0].text).toBe(title);
    expect((await readClipboardOutline({ 'text/plain': '# `&#10;`' }))[0].text).toBe('&#10;');
  });

  it('preserves literal backslashes across repeated plain clipboard and file round trips', async () => {
    const note = ['\\*', '\\+', '\\-', '\\\\- 文字', '  \\1) 文本', '\\> 引用', '- 项目'].join('\n');
    let nodes: MindMapNode[] = [{ id: 'a', text: '符号', note, children: [] }];
    const notes = [];
    for (let round = 0; round < 3; round++) {
      nodes = await readClipboardOutline({ 'text/plain': nodesToMarkdown(nodes) });
      expect(nodes).toHaveLength(1);
      expect(nodes[0].children).toEqual([]);
      notes.push(nodes[0].note);
      const [fromFile] = markdownListToNodes(exportNodesToMarkdown(nodes));
      expect(fromFile.note).toBe(nodes[0].note);
    }
    expect(notes).toEqual([note, note, note]);
  });

  it('retains empty headings, tasks and note-only items across files and plain clipboard copies', async () => {
    const note = '$$\nx + y\n$$';
    const children: MindMapNode[] = [
      { id: 'a', text: '', note, children: [{ id: 'a1', text: '子项', children: [] }] },
      { id: 'b', text: '', completed: true, note, children: [] },
      { id: 'c', text: '', completed: false, children: [] },
      { id: 'd', text: '   ', note, children: [] },
      { id: 'e', text: '[x]', children: [] },
      { id: 'f', text: '末题', children: [] },
    ];
    const outline = (nodes: MindMapNode[]) => nodes.map(node =>
      [node.text, node.completed, node.note, node.children.map(child => child.text)]);
    let file = doc({ id: 'root', text: '', children });
    let copied = children;
    for (let round = 0; round < 2; round++) {
      file = await importFromFile(makeFile([exportToMarkdown(file)], 'outline.md'));
      copied = await readClipboardOutline({ 'text/plain': nodesToMarkdown(copied) });
      expect(file.root.text).toBe('');
      expect(outline(file.root.children)).toEqual(outline(children));
      expect(outline(copied)).toEqual(outline(children));
    }
    const blank = await readClipboardOutline({ 'text/plain': '- ' });
    expect(blank.map(node => node.text)).toEqual(['']);
    expect(markdownListToNodes('- [x]\n- [ ]').map(node => node.text)).toEqual(['[x]', '[ ]']);
  });

  it.each(['+ [x] c &= d', '  - [X] c &= d', '+ [ ] c &= d', '1. 2 &= d'])(
    'preserves aligned rows, escaped spaces and the next task around %s', async row => {
      const note = ['$$', '\\begin{aligned}', 'u &= v \\\\  ', row + '\\ ', '\\end{aligned}', '$$'].join('\n');
      const source = ['# 复习', '- 公式', ...note.split('\n').map(line => '  ' + line), '- [x] 下一题'].join('\r\n');
      const expected = [{ text: '公式', note, children: [] }, { text: '下一题', completed: true }];
      expect(buildMindmapFromNoteMarkdown(source, '复习')?.root.children).toMatchObject(expected);
      let file = importFromMarkdown(source);
      for (let round = 0; round < 2; round++) {
        const copied = await readClipboardOutline({ 'text/plain': nodesToMarkdown(file.root.children) });
        expect(copied).toMatchObject(expected);
        file = await importFromFile(makeFile([exportToMarkdown(file)], 'outline.md'));
        expect(file.root.children).toMatchObject(expected);
      }
    },
  );

  const begin = '\\begin{aligned}';
  const end = '\\end{aligned}';

  async function expectFormula(lines: string[]) {
    const note = ['$$', ...lines, '$$'].join('\n');
    const source = ['- 公式', ...note.split('\n').map(line => '  ' + line), '- [x] 下一题'].join('\r\n');
    const expected = [{ text: '公式', note, children: [] }, { text: '下一题', completed: true }];
    const nodes = importFromMarkdown(source).root.children;
    expect(nodes).toMatchObject(expected);
    expect(await readClipboardOutline({ 'text/plain': source })).toMatchObject(expected);
    expect(markdownListToNodes(exportNodesToMarkdown(nodes))).toMatchObject(expected);
    expect(await readClipboardOutline({ 'text/plain': nodesToMarkdown(nodes) })).toMatchObject(expected);
  }

  async function expectChild(start: string, item: string, extra: string, text: string, note: unknown) {
    const lines = [
      '- 草稿', '  $$', '  ' + begin, '  u &= ' + start, '  ' + item,
      ...(extra ? extra.split('\n').map(line => '    ' + line) : []), '  $$', '  z', '  $$', '- 末项',
    ];
    const expected = [{ text: '草稿', children: [{ text, note, completed: true }] }, { text: '末项' }];
    for (const separator of ['\n', '\r\n']) {
      const source = lines.join(separator);
      expect(importFromMarkdown(source).root.children).toMatchObject(expected);
      expect(await readClipboardOutline({ 'text/plain': source })).toMatchObject(expected);
      expect(buildMindmapFromNoteMarkdown(source, '复习')?.root.children).toMatchObject(expected);
    }
  }

  it.each([
    [begin, 'u &= \\begin{aligned}\np &= q\n\\end{aligned}', '+ [x] c &= d', end],
    [begin, 'u &= \\begin{aligned}p &= q\\end{aligned}', '1. c &= d', '\\end{aligned}.'],
    [begin, 'u &= \\begin {aligned}p &= q\\end{aligned}', '+ [ ] c &= d', '\\end {aligned}'],
    [begin, 'u &= \\begin\n{aligned}p &= q\\end{aligned}', '+ [x] c &= d', end],
    [begin, 'u &= v', '+ [x] c &= d', '\\end\n{aligned}'],
    ['% a formula\n' + begin, 'u &= v', '+ [x] c &= d', end],
    ['\\displaystyle ' + begin, 'u &= v', '+ [x] c &= d', end],
    [begin, 'u &= v\n' + end + '\\quad ' + begin + '\na &= b', '+ [x] c &= d', end],
    [begin, 'u &= \\text{press the ` key}', '+ [x] c &= d', end],
    [begin, 'u &= v', '+ [x] c &= \\texttt{`}', end],
    [begin, 'u &= \\verb|`|', '+ [x] c &= d', end],
    [begin, 'u &= \\verb|\\end{aligned}|', '+ [x] c &= d', end],
    [begin, 'u &= \\verb*!\\begin{aligned}!', '+ [x] c &= d', end],
    [begin, 'u &= v', '+ [x] c &= d % `', end + ' \\text{`}'],
    [begin, 'u &= v', '+ [x] c &= d \\verb|`|', end + ' \\text{`}'],
    [begin, 'u &= v', '+ [x] c &= d \\text{\\`a}', end + ' \\text{`}'],
    ['\\begin{aligned% name\n}', 'u &= v', '+ [x] c &= d', end],
    [begin, 'u &= v', '+ [x] c &= d', '\\end{aligned% name\n}'],
    [begin, 'u &= \\begin{ali% name\ngned}a &= b\n' + end, '+ [x] c &= d', end],
    [begin, 'u &= \\frac{' + begin + 'v &= w' + end + '}{b}', '+ [x] c &= d', end],
  ])('keeps task-shaped rows in alignment %s %s %s %s', async (start, inner, row, close) => {
    await expectFormula([start, inner, '\\\\', row, close]);
  });

  it.each([
    '\\begin{aligned}\na &= b\n\\end{aligned}',
    '\\begin{aligned}a &= b\\end{aligned}',
    '\\begin {aligned}a &= b\\end{aligned}',
    '\\begin\n{aligned}\na &= b\n\\end{aligned}',
    '\\begin % continued\n{aligned}a &= b\\end{aligned}',
    '\\begin{aligned% name\n}a &= b\n\\end{aligned}',
    '\\begin{ali% name\ngned}a &= b\\end{aligned}',
    '% \\end{aligned}',
    '\\\\end{aligned}',
  ])('does not close an unfinished outer alignment with a child note containing %s', async inner => {
    await expectChild('v \\\\', '- [x] 子题', inner, '子题', inner + '\n$$\nz\n$$');
  });

  it.each([
    '\\frac{a}{\n+ [x] c}',
    '\\text{press\n+ [x] ` key}',
    '\\text{press\n+ [x] `x` key}',
    '\\text{press\n+ [x] ` key or `` key}',
    '\\text{press\n+ [x] ` key} % `',
    '\\text{press\n+ [x] ` key} + \\verb|`|',
    '\\text{press\n+ [x] ` key} + \\text{\\`a}',
  ])(
    'keeps a continued grouped formula in its note for %s', async expression => {
      await expectFormula([begin, 'u &= ' + expression, end]);
    },
  );

  const literal = '解释 `\\end{aligned}`';
  const placeholder = '解释占位符 {`\\end{aligned}`}';
  it('keeps a child inside an unfinished grouped formula when its example names the open environment', () => {
    const source = ['- 草稿', '  $$', '  {' + begin, '  u &= v \\\\', '  - [x] ' + literal, '  }', '  $$', '  z', '  $$'];
    expect(markdownListToNodes(source.join('\n'))[0].children).toMatchObject([
      { text: '解释 ' + end, completed: true, note: '}\n$$\nz\n$$' },
    ]);
  });

  it.each([
    ['- [x]', 'v \\\\', literal, '解释 ' + end],
    ['- [x]', 'v \\\\', 'Explain $\\verb|\\end{aligned}|$', 'Explain $\\verb|\\end{aligned}|$'],
    ['- [x]', 'v \\\\', '解释 $\\verb!\\end{aligned}!$', '解释 $\\verb!\\end{aligned}!$'],
    ['- [x]', '\\frac{a}{', literal, '解释 ' + end],
    ['- [x]', '\\sqrt{', literal, '解释 ' + end],
    ['- [x]', 'v \\\\', placeholder, '解释占位符 {' + end + '}'],
    ['- [x]', '\\frac{a}{', '补上 `b}' + end + '`', '补上 b}' + end],
    ['* [x]', '\\sqrt{', '补上 ``x}' + end + '``', '补上 `x}' + end + '`'],
    ['1. [X]', '\\frac{a}{\\sqrt{', '补上 `x}}' + end + '`', '补上 x}}' + end],
    ['1) [x]', '\\frac{a}{', '补上 `b}` 和 `' + end + '`', '补上 b} 和 ' + end],
  ])('ignores a literal in a child title or note after %s %s in %s', async (marker, start, code, plain) => {
    await expectChild(start, marker + ' ' + code, '', plain, '$$\nz\n$$');
    await expectChild(start, marker + ' 子题', code, '子题', plain + '\n$$\nz\n$$');
  });

  it('matches equal-width code spans across child note lines', () => {
    const source = [
      '- 草稿', '  $$', '  ' + begin, '  u &= \\frac{a}{', '  - [x] 子题',
      '    补上 ``b}`', '    ' + end + '``', '  $$', '  z', '  $$', '- 末项',
    ].join('\n');
    expect(markdownListToNodes(source)[0].children).toMatchObject([
      { text: '子题', completed: true, note: expect.stringContaining(end) },
    ]);
  });

  it.each([
    ['- [x]', 'v \\\\', '`' + end + ' % end`'],
    ['* [x]', '\\frac{a}{', '``b}' + end + '% end``'],
    ['1. [x]', 'v \\\\', '`' + end + ' \\`'],
    ['1) [X]', 'v \\\\', '`' + end + ' \\verb|`'],
    ['- [x]', 'v \\\\', '\\` then `' + end + ' % end`'],
    ['* [X]', 'v \\\\', '\\``' + end + '`'],
    ['- [x]', 'v \\\\', '`example\n' + end + ' % end`'],
  ])('keeps TeX syntax literal inside the code span %s %s %s', async (marker, start, code) => {
    await expectChild(start, marker + ' Proof #1', 'Add ' + code, 'Proof #1', expect.stringContaining(end));
  });

  it.each([
    ['- [x]', 'Proof #1', '`'],
    ['* [x]', 'Proof #2', ' % end`'],
    ['1. [X]', 'Proof #3', '`'],
    ['1) [x]', 'Proof #4', ' % end`'],
    ['- [x]', 'Proof \\` #5', '`'],
    ['- [x]', 'Proof \\badcontrol', '`'],
  ])('keeps a checked child when a percent sign precedes its multiline code span %s %s', async (marker, text, tail) => {
    const extra = 'Add 100% `example\n' + end + tail;
    await expectChild('v \\\\', marker + ' ' + text, extra, text, extra + '\n$$\nz\n$$');
  });

  it.each(['Proof', '证明', '\\#1', '\\verb|#1|', '\\def\\foo#1{#1}\\foo d'])(
    'preserves a supported formula when code and math overlap in %s', async text => {
      await expectFormula([begin, 'u &= v \\\\', '- [x] ' + text, '  Add 100% `example', '  ' + end + '`']);
    },
  );

  it.each([
    ['- [x]', 'Proof #1', 'Add ' + end],
    ['- [x]', 'Proof #1: add ' + end, ''],
    ['1. [X]', 'Proof #1', 'Add ' + end],
    ['- [x]', 'Proof #1', 'Add <code>' + end + '</code>'],
    ['- [x]', 'Proof #1', 'Add **' + end + '**'],
    ['- [x]', 'Proof #1', '> ' + end],
    ['- [x]', 'Proof #1', 'Add $' + end + '$'],
    ['- [x]', 'Proof #1', 'Complete `u` with ' + end],
    ['- [x]', '例题 #2 的推导还缺什么？', '在最后一行补上 ' + end + '。'],
    ['* [X]', 'Complete exercise #12', 'Missing closing command: ' + end],
    ['- [x]', 'Proof #1', 'Add `' + end],
    ['- [x]', 'Check step #2', 'Put the following line at the end:\n  ' + end],
    ['- [x]', 'Proof #1', 'Check 100% of the rows\nClose with ' + end],
  ])('keeps a task when its title or note completes an invalid alignment %s %s %s', async (marker, text, extra) => {
    await expectChild('v \\\\', marker + ' ' + text, extra, text, expect.stringContaining(extra ? end : '$$\nz\n$$'));
  });

  it('does not reuse validation across different macro parameters', () => {
    const block = (n: number) => [
      '- 公式', '  $$', '  ' + begin, '  u &= v \\\\', '  - [x] \\def\\foo#' + n + '{#' + n + '}\\foo d', '  ' + end, '  $$',
    ].join('\n');
    for (const order of [[1, 2], [2, 1]]) {
      const nodes = markdownListToNodes(order.map(block).join('\n'));
      expect(nodes.map(node => node.children[0]?.completed)).toEqual(order.map(n => n === 2 ? true : undefined));
    }
  });

  const revision = (id: number) => 'Revision ' + String(id).padStart(4, '0') + ' at';
  function conflictBody(index: number, valid: boolean, length: number) {
    const lines = [
      '  ' + begin, '  u &= v \\\\', '  - [x] Proof' + (valid ? '' : ' #1'),
      '    ' + revision(index) + ' 100% `example', '    ' + end + '`',
    ];
    lines[3] += 'x'.repeat(length - lines.join('\n').length - 1);
    return ['- 草稿' + index, '  $$', ...lines, '  $$', '  z', '  $$'].join('\n');
  }

  it.each([4095, 4096, 4097])('keeps tasks and formulas across the raw length threshold at %i', async length => {
    for (const valid of [false, true]) {
      const source = conflictBody(0, valid, length) + '\n- 末项';
      const children = valid ? [] : [{ text: 'Proof #1', completed: true, note: expect.stringContaining(end) }];
      const expected = [{ text: '草稿0', children }, { text: '末项' }];
      expect(importFromMarkdown(source).root.children).toMatchObject(expected);
      expect(await readClipboardOutline({ 'text/plain': source })).toMatchObject(expected);
      expect(buildMindmapFromNoteMarkdown(source, '复习')?.root.children).toMatchObject(expected);
    }
  });

  it.each([true, false])('keeps every item in either order in a large batch with valid math = %s', valid => {
    const render = vi.spyOn(katex, 'renderToString');
    try {
      const ids = Array.from({ length: 4096 }, (_, i) => i);
      for (let round = 0; round < 2; round++) {
        const nodes = markdownListToNodes(ids.map(id => conflictBody(id, valid, 159)).join('\n'));
        expect(nodes).toHaveLength(ids.length);
        expect(nodes.every(({ text, note, children }, i) => text === '草稿' + ids[i] && (valid
          ? !children.length && note?.includes(revision(ids[i]))
          : children[0]?.completed && children[0].note?.startsWith(revision(ids[i]))))).toBe(true);
        expect(render).toHaveBeenCalledTimes(round + 1);
        expect(render.mock.calls[round][0]).toContain(revision(ids[0]) + ' 100%');
        ids.reverse();
      }
    } finally {
      render.mockRestore();
    }
  });

  it('validates the entire formula unless it exceeds the available budget', () => {
    const render = vi.spyOn(katex, 'renderToString');
    try {
      const formula = [begin, '+ [x] c &= d', end].join('\n');
      const source = ['- 公式', '  $$', ...formula.split('\n').map(line => '  ' + line), '  $$'].join('\n');
      expect(markdownListToNodes(source)[0].children).toEqual([]);
      expect(render.mock.calls[0][0]).toBe(formula);
      render.mockImplementationOnce(() => { throw new Error('Unavailable'); });
      expect(markdownListToNodes(source)[0].children[0]?.completed).toBe(true);
      for (const long of ['x'.repeat(16384), '\\frac{1}{2}'.repeat(512)]) {
        expect(markdownListToNodes(source.replace('c &= d', long))[0].children[0]?.completed).toBe(true);
      }
      expect(render).toHaveBeenCalledTimes(2);
      render.mockClear();
      const items = Array.from({ length: 140 }, (_, i) => conflictBody(i, false, 4000).replace('Proof', '\\frac{a+1}{2}'));
      const nodes = markdownListToNodes(items.join('\n'));
      expect(nodes).toHaveLength(items.length);
      expect(nodes.every(node => node.children[0]?.completed)).toBe(true);
      expect(render.mock.calls.length).toBeLessThan(items.length);
      const checked = render.mock.calls.reduce((sum, [body]) => sum + body.length, 0);
      expect(checked).toBeGreaterThan(512 * 1024 - 4096);
      expect(checked).toBeLessThanOrEqual(512 * 1024);
    } finally {
      render.mockRestore();
    }
  });

  it.each([
    ['1) \n2) [x] 已做', [{ text: '' }, { text: '已做', completed: true }]],
    ['1. [x] 已做\n2. ', [{ text: '已做', completed: true }, { text: '' }]],
    ['# 复习\n1. \n2. [x] 已做', [{ text: '' }, { text: '已做', completed: true }]],
  ] as const)('pastes empty numbered items and tasks just like a file in %s', async (source, expected) => {
    expect(importFromMarkdown(source).root.children).toMatchObject(expected);
    const pasted = await readClipboardOutline({ 'text/plain': source });
    expect(pasted).toMatchObject(source.startsWith('#') ? [{ text: '复习', children: expected }] : expected);
  });

  it('keeps a real task after an incomplete alignment and a literal list inside a quoted equation', () => {
    const raw = ['- 草稿', '  $$', '  \\begin{aligned}', '  a &= b \\\\', '  - [x] 子题', '  $$', '  x', '  $$'];
    expect(markdownListToNodes(raw.join('\n'))[0].children).toMatchObject([
      { text: '子题', completed: true, note: '$$\nx\n$$' },
    ]);
    const note = ['$$', 'a \\\\', '+ [x] b', '$$'].join('\n');
    const nodes = [{ id: 'a', text: '公式', note, children: [] }];
    expect(markdownListToNodes(nodesToMarkdown(nodes))[0].note).toBe(note);
    expect(markdownListToNodes(exportNodesToMarkdown(nodes))[0].note).toBe(note);
  });

  it('preserves matrix rows through repeated file and plain clipboard round trips', async () => {
    const matrix = ['$$', '\\begin{bmatrix}', '  1 & 2 \\\\', '  3 & 4', '\\end{bmatrix}', '$$'].join('\n');
    const source = ['# 线性代数', '## 矩阵', matrix, '- [x] 核算', '## 练习'].join('\n');
    let doc = importFromMarkdown(source);
    for (let round = 0; round < 2; round++) {
      const [node, sibling] = doc.root.children;
      expect(node.note).toBe(matrix);
      expect(node.children).toMatchObject([{ text: '核算', completed: true }]);
      expect(sibling.text).toBe('练习');
      const [pasted] = await readClipboardOutline({ 'text/plain': nodesToMarkdown([node]) });
      expect(pasted.note).toBe(matrix);
      doc = importFromMarkdown(exportToMarkdown(doc));
    }
    expect(doc.root.children[0].note).toBe(matrix);
  });

  it('keeps signs in display math out of the outline without escaping them on export', () => {
    const math = ['$$', 'f(x) = x^2', '- 2x + 1', '+ 3', '$$'].join('\n');
    const source = ['# 多项式', math, '- [ ] 待做', '    1. 代入', '- 比较'].join('\n');
    const doc = importFromMarkdown(source);
    expect(doc.root.note).toBe(math);
    expect(doc.root.children).toMatchObject([
      { text: '待做', completed: false, children: [{ text: '代入' }] },
      { text: '比较' },
    ]);
    const exported = exportToMarkdown(doc);
    expect(exported).toContain('  - 2x + 1\n  + 3');
    expect(importFromMarkdown(exported).root.note).toBe(math);
    expect(looksLikeMarkdownList(math)).toBe(false);
  });

  it('ignores code, inline and unmatched delimiters when pairing display math', () => {
    const code = ['~~~~sh', '$$', '~~~', '- echo', '~~~~'].join('\n');
    const math = ['$$', 'a', '- b', '$$'].join('\n');
    const source = [
      '# 复习', '$$', code, '- 例题 $$x$$', math, '- 预算 $25', '\\$$', '$$', '- [x] 完成',
    ].join('\n');
    const { root } = importFromMarkdown(source);
    expect(root.note).toBe('$$\n' + code);
    expect(root.children).toMatchObject([
      { text: '例题 $$x$$', note: math },
      { text: '预算 $25', note: '\\$$\n$$' },
      { text: '完成', completed: true },
    ]);
  });

  it('does not pair an unfinished note with display math in the next branch', () => {
    const math = '$$\nx\n- y\n$$';
    const source = ['- 草稿', '  $$', '- 例题', '  $$', '  x', '  - y', '  $$'].join('\n');
    const nodes = markdownListToNodes(source);
    expect(nodes).toMatchObject([{ text: '草稿', note: '$$' }, { text: '例题', note: math }]);
    const [parent] = markdownListToNodes(exportNodesToMarkdown([
      { id: 'p', text: '草稿', note: '$$', children: [{ id: 'c', text: '例题', note: math, children: [] }] },
    ]));
    expect(parent).toMatchObject({ note: '$$', children: [{ text: '例题', note: math }] });
  });

  it('keeps TeX spacing inside math from opening an unclosed code fence', () => {
    const math = '$$\na\n~~~\n- b\n$$';
    const { root } = importFromMarkdown(['# 复习', math, '- [x] 完成'].join('\n'));
    expect(root.note).toBe(math);
    expect(root.children).toMatchObject([{ text: '完成', completed: true }]);
  });

  it.each([
    ['- 草稿', '- [x] 下一题', true],
    ['1. 草稿', '2. 下一题', undefined],
    ['  - 草稿', '  - [x] 下一题', true],
  ] as const)('stops unfinished math before a sibling of %s', (draft, next, completed) => {
    const indent = draft.startsWith('  ') ? '  ' : '';
    const math = '$$\nx\n- y\n$$';
    const source = [
      '- 复习', draft, indent + '$$', '', next, '',
      ...math.split('\n').map(line => indent + '  ' + line), '- 末尾',
    ].join('\n');
    const nodes = markdownListToNodes(source);
    const siblings = indent ? nodes[0].children : nodes.slice(1, -1);
    expect(siblings).toMatchObject([{ text: '草稿', note: '$$' }, { text: '下一题', note: math }]);
    expect(siblings[1].completed).toBe(completed);
    expect(nodes.at(-1)?.text).toBe('末尾');
  });

  it('retains a leading matrix with or without a following paragraph or task', () => {
    const matrix = ['$$', '\\begin{bmatrix}', '1 & 2 \\\\', '3 & 4', '\\end{bmatrix}', '$$'].join('\n');
    for (const tail of ['', '说明', '# 例题', '- [x] 核算']) {
      const { root } = importFromMarkdown(['', matrix, '', tail].join('\n'));
      const read = importFromMarkdown(exportToMarkdown(doc(root))).root;
      for (const node of [root, read]) {
        const notes = [node, ...node.children].map(child => child.note);
        expect(notes).toContain(matrix);
        if (tail === '说明' || tail === '# 例题') {
          expect(node.children.some(child => child.text === tail.replace(/^# /, ''))).toBe(true);
        }
        if (tail === '- [x] 核算') expect(node.children).toMatchObject([{ text: '核算', completed: true }]);
      }
    }
  });

  it('keeps a closed tilde code block after an unmatched math delimiter', () => {
    const code = ['~~~', '$$', '- [x] 字面示例', 'path\\\\', '~~~'].join('\n');
    const { root } = importFromMarkdown(['# 草稿', '$$', code, '- [x] 下一题'].join('\n'));
    expect(root.note).toBe('$$\n' + code);
    expect(root.children).toMatchObject([{ text: '下一题', completed: true }]);
  });

  it.each(['$$\na\n~~~\n- b\n$$', '~~~js\nconst n = 1\n~~~', '~~~\n未闭合', '  $$\n- b\n  $$'])(
    'keeps math spacing local when a later branch contains %s', async (note) => {
      const math = '$$\na\n~~~\n- b\n$$';
      const source = exportToMarkdown(doc({ id: 'root', text: '复习', children: [
        { id: 'a', text: '甲', note: math, children: [] },
        { id: 'b', text: '乙', note, completed: true, children: [] },
        { id: 'c', text: '丙', completed: false, children: [] },
      ] }));
      const read = (text: string) => importFromFile(makeFile([text], 'outline.md'));
      const first = await read(source);
      const second = await read(exportToMarkdown(first));
      const third = await read(exportToMarkdown(second));
      const fromNote = buildMindmapFromNoteMarkdown(source, '复习');
      const [pasted] = await readClipboardOutline({ 'text/plain': source });
      for (const root of [first.root, second.root, third.root, fromNote?.root, pasted]) {
        expect(root?.children).toMatchObject([
          { text: '甲', note: math }, { text: '乙', note, completed: true }, { text: '丙', completed: false },
        ]);
      }
    },
  );

  it.each(['2026 年习题', '2题', 'B'])('keeps the sibling %s after unfinished math', (title) => {
    const source = ['- 草稿', '  $$', '- ' + title, '  $$', '  x', '  $$', '- 末尾'].join('\n');
    expect(markdownListToNodes(source)).toMatchObject([
      { text: '草稿', note: '$$' }, { text: title, note: '$$\nx\n$$' }, { text: '末尾' },
    ]);
  });

  it('retains a plain child before its own indented equation', () => {
    const source = '- 草稿\n  $$\n  - 资料\n    $$\n    3\n    $$\n- 末尾';
    expect(markdownListToNodes(source)).toMatchObject([
      { text: '草稿', note: '$$', children: [{ text: '资料', note: '$$\n3\n$$' }] },
      { text: '末尾' },
    ]);
  });

  it('keeps tasks up to the node limit between math and an unrelated code block', () => {
    const tasks = Array.from({ length: 9997 }, (_, index) => '- [x] 练习 ' + index);
    const outline = ['# 复习', '$$', 'x', '~~~', '* y', '$$', ...tasks, '## 示例', '~~~js', '1', '~~~', '## 末尾'];
    const { root } = importFromMarkdown(outline.join('\n'));
    expect(root.note).toBe('$$\nx\n~~~\n* y\n$$');
    expect(root.children.filter(node => node.completed)).toHaveLength(tasks.length);
    expect(root.children.at(-1)?.text).toBe('末尾');
    expect(() => importFromMarkdown([...outline, '- 额外节点'].join('\n'))).toThrow(/10000/);
  });

  it('leaves fenced note code and following outline items intact', () => {
    const code = '```txt\n  - literal &#10;\n1. [x] example\n```';
    const text = exportSubtreeToMarkdown({
      id: 'a', text: '示例', note: code,
      children: [{ id: 'b', text: '练习', children: [] }],
    });
    const [node] = markdownListToNodes(text);
    expect(node.note?.split('\n').map(line => line.slice(2)).join('\n')).toBe(code);
    expect(node.children.map(child => child.text)).toEqual(['练习']);
  });
});

describe('importFromMmOutline', () => {
  const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
    <map version="1.0.1">
      <node ID="ID_root" TEXT="Biology">
        <node ID="ID_cell" TEXT="Cell">
          <icon BUILTIN="button_ok"/>
          <node ID="ID_nucleus" TEXT="Nucleus">
            <richcontent TYPE="NOTE"><html><body><p>Contains DNA</p></body></html></richcontent>
          </node>
        </node>
        <node ID="ID_wave" TEXT="Waves">
          <arrowlink DESTINATION="ID_cell"/>
        </node>
      </node>
    </map>`;

  it('imports text + note hierarchy with root promoted to id "root"', () => {
    const document = importFromMmOutline(SAMPLE);
    expect(document.root.id).toBe('root');
    expect(document.root.text).toBe('Biology');
    expect(document.root.children.map((n) => n.text)).toEqual(['Cell', 'Waves']);
    expect(document.root.children[0].children[0].note).toBe('Contains DNA');
  });

  it('maps button_ok icon to completed', () => {
    const document = importFromMmOutline(SAMPLE);
    expect(document.root.children[0].completed).toBe(true);
    expect(document.root.children[1].completed).toBeUndefined();
  });

  it('maps arrowlink to an association with remapped endpoints', () => {
    const document = importFromMmOutline(SAMPLE);
    expect(document.associations).toHaveLength(1);
    expect(document.associations?.[0]).toMatchObject({
      source: 'ID_wave',
      target: 'ID_cell',
    });
  });

  it('reads richcontent NODE body when TEXT attribute is missing', () => {
    const document = importFromMmOutline(`<map version="1.0.1">
      <node><richcontent TYPE="NODE"><html><body><p>Rich  title</p></body></html></richcontent></node>
    </map>`);
    expect(document.root.text).toBe('Rich title');
  });

  it('synthesizes a root for multiple top-level nodes', () => {
    const document = importFromMmOutline(
      '<map version="1.0.1"><node TEXT="A"/><node TEXT="B"/></map>',
    );
    expect(document.root.id).toBe('root');
    expect(document.root.children.map((n) => n.text)).toEqual(['A', 'B']);
  });

  it('rejects non-.mm XML and malformed input', () => {
    expect(() => importFromMmOutline('<opml version="2.0"><body/></opml>'))
      .toThrow('missing map element');
    expect(() => importFromMmOutline('<map version="1.0.1"></map>'))
      .toThrow('no node elements found');
  });
});

describe('.xmind export', () => {
  const source = doc(
    {
      id: 'root',
      text: 'Plan',
      note: 'root note',
      children: [
        { id: 'todo', text: 'Todo', children: [], completed: false },
        { id: 'done', text: 'Done', children: [], completed: true },
      ],
    },
    [{ id: 'assoc_1', source: 'todo', target: 'done', label: 'blocks' }],
  );

  it('builds a minimal valid content.json', () => {
    const [sheet] = buildXmindContentJson(source) as Array<Record<string, unknown>>;
    expect(sheet.class).toBe('sheet');
    expect(sheet.title).toBe('Plan');
    const rootTopic = sheet.rootTopic as Record<string, unknown>;
    expect(rootTopic.title).toBe('Plan');
    expect(rootTopic.notes).toEqual({ plain: { content: 'root note' } });
    const attached = (rootTopic.children as { attached: Array<Record<string, unknown>> }).attached;
    expect(attached.map((t) => t.markers)).toEqual([
      [{ markerId: 'task-start' }],
      [{ markerId: 'task-done' }],
    ]);
    expect(sheet.relationships).toEqual([
      { id: 'assoc_1', end1Id: 'todo', end2Id: 'done', title: 'blocks' },
    ]);
  });

  it('produces a zip archive containing content.json + metadata + manifest', async () => {
    const bytes = await exportToXmindZip(source);
    const zip = await JSZip.loadAsync(bytes);
    expect(zip.file('content.json')).toBeTruthy();
    expect(zip.file('metadata.json')).toBeTruthy();
    expect(zip.file('manifest.json')).toBeTruthy();
  });

  it('round-trips through .xmind import (titles, notes, completed, associations)', async () => {
    const bytes = await exportToXmindZip(source);
    const imported = await importFromXmindZip(bytes);

    expect(imported.root.text).toBe('Plan');
    expect(imported.root.note).toBe('root note');
    expect(imported.root.children.map((n) => [n.text, n.completed])).toEqual([
      ['Todo', false],
      ['Done', true],
    ]);
    expect(imported.associations).toHaveLength(1);
    expect(imported.associations?.[0]).toMatchObject({ label: 'blocks' });
  });

  it('maps node bgColor to topic fill (svg:fill), other styles omitted', () => {
    const styled = doc({
      id: 'root',
      text: 'Styled',
      children: [
        {
          id: 'c1',
          text: 'Colored',
          children: [],
          style: { bgColor: '#4FC3F7', fontWeight: 'bold' },
        },
        { id: 'c2', text: 'Plain', children: [] },
      ],
    });
    const [sheet] = buildXmindContentJson(styled) as Array<Record<string, unknown>>;
    const rootTopic = sheet.rootTopic as Record<string, unknown>;
    const attached = (rootTopic.children as { attached: Array<Record<string, unknown>> }).attached;
    expect(attached[0].style).toEqual({ properties: { 'svg:fill': '#4FC3F7' } });
    expect(attached[1].style).toBeUndefined();
    expect(rootTopic.style).toBeUndefined();
  });
});

describe('.xmind import report (P3, dropped items)', () => {
  it('counts dropped images and summaries from content.json', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{
      rootTopic: {
        id: 'r',
        title: 'Report',
        image: { src: 'xap:resources/pic.png' },
        summaries: [{ id: 's1' }],
        children: {
          attached: [
            { id: 'c1', title: 'child', image: { src: 'xap:resources/pic2.png' } },
          ],
          summary: [{ id: 'st1', title: 'summary topic' }],
        },
      },
    }]));
    const bytes = await zip.generateAsync({ type: 'uint8array' });

    const report = createXmindImportReport();
    const imported = await importFromXmindZip(bytes, report);

    expect(imported.root.text).toBe('Report');
    expect(report.droppedImages).toBe(2);
    // root 上 summaries 优先于 children.summary（同一份概要不重复计数）
    expect(report.droppedSummaries).toBe(1);
  });

  it('leaves report untouched when nothing is dropped', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{ rootTopic: { id: 'r', title: 'Clean' } }]));
    const bytes = await zip.generateAsync({ type: 'uint8array' });

    const report = createXmindImportReport();
    await importFromXmindZip(bytes, report);
    expect(report).toEqual({ droppedImages: 0, droppedSummaries: 0, embeddedImages: 0 });
  });
});

describe('subtree markdown export contract', () => {
  const subtree: MindMapNode = {
    id: 'n1',
    text: 'Parent',
    note: 'a note',
    children: [
      { id: 'n2', text: 'Done child', children: [], completed: true },
      { id: 'n3', text: 'Plain child', children: [] },
    ],
  };

  it('emits the root as a top-level list item by default', () => {
    const markdown = exportSubtreeToMarkdown(subtree);
    const lines = markdown.trimEnd().split('\n');
    expect(lines[0]).toBe('- Parent');
    expect(lines).toContain('  - [x] Done child');
    expect(lines).toContain('  - Plain child');
  });

  it('emits the root as a heading with rootAsHeading', () => {
    expect(exportSubtreeToMarkdown(subtree, { rootAsHeading: true }).startsWith('# Parent\n')).toBe(true);
  });

  it('round-trips through markdownListToNodes', () => {
    const forest = markdownListToNodes(exportSubtreeToMarkdown(subtree));
    expect(forest).toHaveLength(1);
    expect(forest[0].text).toBe('Parent');
    expect(forest[0].note).toBe('a note');
    expect(forest[0].children.map((n) => [n.text, n.completed])).toEqual([
      ['Done child', true],
      ['Plain child', undefined],
    ]);
  });

  it('exports a forest of top-level subtrees', () => {
    const markdown = exportNodesToMarkdown([
      { id: 'a', text: 'A', children: [] },
      { id: 'b', text: 'B', children: [] },
    ]);
    expect(markdown.trimEnd().split('\n')).toEqual(['- A', '- B']);
  });
});

describe('detectFormat / importMindMap routing', () => {
  it('detects opml, mm, json, markdown and zip magic', () => {
    expect(detectFormat('<?xml version="1.0"?><opml version="2.0"></opml>')).toBe('opml');
    expect(detectFormat('<map version="1.0.1"><node TEXT="a"/></map>')).toBe('mm');
    expect(detectFormat('{"version":"1.0"}')).toBe('json');
    expect(detectFormat('- item')).toBe('markdown');
    expect(detectFormat('PK\u0003\u0004rest-of-zip')).toBe('xmind');
  });

  it('importMindMap routes mm and rejects string xmind/mmap', () => {
    const document = importMindMap('<map version="1.0.1"><node TEXT="a"/></map>');
    expect(document.root.text).toBe('a');
    expect(() => importMindMap('anything', 'xmind')).toThrow('binary data');
    expect(() => importMindMap('anything', 'mmap')).toThrow('binary data');
  });

  it('classifies non-opml XML as unknown-xml instead of falling back to opml', () => {
    expect(detectFormat('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>')).toBe('unknown-xml');
    expect(detectFormat('<!DOCTYPE html><html><body>hi</body></html>')).toBe('unknown-xml');
    // 前置注释/声明不影响真实根元素识别
    expect(detectFormat('<?xml version="1.0"?><!-- exported --><opml version="2.0"><body/></opml>')).toBe('opml');
  });

  it('reports a clear error for unrecognized XML instead of "Invalid OPML"', () => {
    let message = '';
    try {
      importMindMap('<?xml version="1.0"?><workbook><sheet/></workbook>');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('Unrecognized XML');
    expect(message).not.toContain('Invalid OPML');
  });
});

describe('.mmap (MindManager) import', () => {
  const MMAP_DOCUMENT_XML = `<?xml version="1.0" encoding="UTF-8"?>
    <ap:Map xmlns:ap="http://schemas.mindjet.com/MindManager/Application/2003">
      <ap:OneTopic>
        <ap:Topic OId="r1">
          <ap:Text PlainText="MindManager Root"/>
          <ap:SubTopics>
            <ap:Topic OId="c1">
              <ap:Text PlainText="Child A"/>
              <ap:SubTopics>
                <ap:Topic OId="g1"><ap:Text PlainText="Grandchild"/></ap:Topic>
              </ap:SubTopics>
            </ap:Topic>
            <ap:Topic OId="c2"><ap:Text PlainText="Child B"/></ap:Topic>
          </ap:SubTopics>
        </ap:Topic>
      </ap:OneTopic>
    </ap:Map>`;

  async function buildMmapZip(documentXml: string = MMAP_DOCUMENT_XML): Promise<Uint8Array> {
    const zip = new JSZip();
    zip.file('Document.xml', documentXml);
    return zip.generateAsync({ type: 'uint8array' });
  }

  it('imports the OneTopic tree with the root promoted to id "root"', async () => {
    const document = await importFromMmapZip(await buildMmapZip());
    expect(document.root.id).toBe('root');
    expect(document.root.text).toBe('MindManager Root');
    expect(document.root.children.map((n) => n.text)).toEqual(['Child A', 'Child B']);
    expect(document.root.children[0].children[0].text).toBe('Grandchild');
  });

  it('rejects archives without Document.xml or OneTopic', async () => {
    const emptyZip = new JSZip();
    emptyZip.file('other.xml', '<x/>');
    await expect(importFromMmapZip(await emptyZip.generateAsync({ type: 'uint8array' })))
      .rejects.toThrow('Document.xml not found');

    await expect(importFromMmapZip(await buildMmapZip('<ap:Map xmlns:ap="urn:x"/>')))
      .rejects.toThrow('missing OneTopic');
  });

  it('routes .mmap files through importFromFile', async () => {
    const file = makeFile([await buildMmapZip()], 'plan.mmap');
    const document = await importFromFile(file);
    expect(document.root.text).toBe('MindManager Root');
  });

  it('falls back to .mmap parsing for extensionless zips that are not .xmind', async () => {
    const file = makeFile([await buildMmapZip()], 'exported-map-noext');
    const document = await importFromFile(file);
    expect(document.root.text).toBe('MindManager Root');
  });
});

describe('.xmind image placeholder + multi-sheet meta', () => {
  it('keeps a note placeholder for dropped images instead of silently discarding them', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{
      rootTopic: {
        id: 'r',
        title: 'WithImage',
        image: { src: 'xap:resources/pic.png' },
        notes: { plain: { content: 'existing note' } },
      },
    }]));
    const bytes = await zip.generateAsync({ type: 'uint8array' });

    const report = createXmindImportReport();
    const imported = await importFromXmindZip(bytes, report);
    expect(report.droppedImages).toBe(1);
    // mock t(key, params) => `${key} ${values}`：断言占位行进入备注且原备注保留
    expect(imported.root.note).toContain('existing note');
    expect(imported.root.note).toContain('mindmap:import.imagePlaceholderNote 1');
  });

  it('adds the image placeholder even without an import report', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{
      rootTopic: { id: 'r', title: 'NoReport', image: { src: 'xap:r.png' } },
    }]));
    const imported = await importFromXmindZip(await zip.generateAsync({ type: 'uint8array' }));
    expect(imported.root.note).toContain('mindmap:import.imagePlaceholderNote 1');
  });

  it('records per-sheet origins in meta.sheets when merging multi-sheet files', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([
      { title: 'Sheet One', rootTopic: { id: 's1', title: 'Alpha' } },
      { title: 'Sheet Two', rootTopic: { id: 's2', title: 'Beta' } },
    ]));
    const imported = await importFromXmindZip(await zip.generateAsync({ type: 'uint8array' }));

    expect(imported.root.children.map((n) => n.text)).toEqual(['Alpha', 'Beta']);
    expect(imported.meta.sheets).toHaveLength(2);
    expect(imported.meta.sheets?.map((sheet) => sheet.title)).toEqual(['Sheet One', 'Sheet Two']);
    // sheet → 虚拟根一级子节点的对应关系必须闭合
    expect(imported.meta.sheets?.map((sheet) => sheet.rootNodeId))
      .toEqual(imported.root.children.map((n) => n.id));
    expect(new Set(imported.meta.sheets?.map((sheet) => sheet.id)).size).toBe(2);
  });

  it('keeps meta.sheets absent for single-sheet imports (single-tree model untouched)', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{ rootTopic: { id: 'r', title: 'Solo' } }]));
    const imported = await importFromXmindZip(await zip.generateAsync({ type: 'uint8array' }));
    expect(imported.meta.sheets).toBeUndefined();
  });
});

// jsdom 的 File/Blob 未实现 text()/arrayBuffer()/slice().arrayBuffer()，
// Node 的 File 返回的 ArrayBuffer 又与 jsdom 全局不同 realm（JSZip instanceof 判定失败），
// 因此用当前测试 realm 的字节直接构造 File 形状的最小桩。
function makeFile(parts: Array<string | Uint8Array>, name: string): File {
  const chunks = parts.map((p) => (typeof p === 'string' ? new TextEncoder().encode(p) : p));
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const toArrayBuffer = (view: Uint8Array): ArrayBuffer => {
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
  };
  return {
    name,
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => toArrayBuffer(bytes),
    slice: (start = 0, end = bytes.byteLength) => ({
      arrayBuffer: async () => toArrayBuffer(bytes.subarray(start, end)),
    }),
  } as unknown as File;
}

describe('importFromFile routing (B11)', () => {
  it('routes .mm files to the mm outline importer', async () => {
    const file = makeFile(
      ['<map version="1.0.1"><node TEXT="FM Root"/></map>'],
      'notes.mm',
    );
    const document = await importFromFile(file);
    expect(document.root.text).toBe('FM Root');
  });

  it('routes .xmind files to the binary .xmind importer', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{ rootTopic: { id: 'r', title: 'From Zip' } }]));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const file = makeFile([bytes], 'map.xmind');

    const document = await importFromFile(file);
    expect(document.root.text).toBe('From Zip');
  });

  it('sniffs zip magic for extensionless files instead of corrupting bytes via text()', async () => {
    const zip = new JSZip();
    zip.file('content.json', JSON.stringify([{ rootTopic: { id: 'r', title: 'Sniffed' } }]));
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
    const file = makeFile([bytes], 'exported-map');

    const document = await importFromFile(file);
    expect(document.root.text).toBe('Sniffed');
  });

  it('keeps markdown extension routing', async () => {
    const file = makeFile(['- a\n  - b'], 'outline.md');
    const document = await importFromFile(file);
    expect(document.root.text).toBe('a');
    expect(document.root.children[0].text).toBe('b');
  });

  it('routes .txt files through the indentation-outline (markdown) parser', async () => {
    const file = makeFile(['Parent\n  Child\n    Deep'], 'outline.txt');
    const document = await importFromFile(file);
    expect(document.root.text).toBe('Parent');
    expect(document.root.children[0].text).toBe('Child');
    expect(document.root.children[0].children[0].text).toBe('Deep');
  });
});

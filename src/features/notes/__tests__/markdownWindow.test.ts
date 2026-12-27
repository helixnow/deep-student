import { describe, expect, it } from 'vitest';

import {
  composeWindowedSave,
  createMarkdownWindow,
  expandMarkdownWindow,
} from '../markdownWindow';

/**
 * N02（2026-09-07 审阅）：窗口投影 + 无修改合回必须保持原文——
 * 空行边界、CRLF、尾随空行、代码块/表格都不能因分窗而增减换行。
 * 窗口最小 100 行，夹具必须超过窗口才会真正分窗。
 */

/** 生成 1600 行夹具，并按需改写指定行（0-based）制造边界形态。 */
function makeLines(overrides: Record<number, string> = {}, total = 1600): string[] {
  const lines = Array.from({ length: total }, (_, i) => `line ${i + 1}`);
  for (const [index, value] of Object.entries(overrides)) {
    lines[Number(index)] = value;
  }
  return lines;
}

const WINDOW = 600; // 默认窗口；边界即第 600 行（index 599/600 之间）

const FIXTURES: Array<[string, string]> = [
  ['普通长文', makeLines().join('\n')],
  // 窗口末行为空行：loaded 以 '\n' 结尾——审阅主样本形态
  ['边界空行', makeLines({ 599: '' }).join('\n')],
  // 窗口末连续多个空行
  ['边界多个空行', makeLines({ 598: '', 599: '' }).join('\n')],
  // suffix 首行为空行
  ['suffix 首行空行', makeLines({ 600: '' }).join('\n')],
  // 尾随换行/空行
  ['尾随空行', makeLines({ 1597: '', 1598: '', 1599: '' }).join('\n')],
  // CRLF：\r 留在行尾，round-trip 不得增减
  ['CRLF 边界', makeLines({ 599: '' }).join('\r\n')],
  // 代码块跨边界（触发 adjustMarkdownBoundary 扩展，仍须 round-trip）
  [
    '代码块跨边界',
    makeLines({ 598: '```rust', 599: 'fn main() {}', 600: '```' }).join('\n'),
  ],
  // 表格跨边界
  [
    '表格跨边界',
    makeLines({ 598: '| a | b |', 599: '|---|---|', 600: '| 1 | 2 |' }).join('\n'),
  ],
];

describe('markdownWindow N02 无修改 round-trip 不变量', () => {
  it.each(['````', '~~~~'])('keeps an outer %s example intact across shorter literal fences', fence => {
    const source = makeLines({
      596: fence + 'markdown', 597: fence.slice(1) + 'js', 598: 'const n = 1;',
      599: fence.slice(1), 600: 'still literal', 601: fence + 'not a closer', 602: fence,
    }).join('\n');
    const window = createMarkdownWindow(source, WINDOW);
    expect(window.loadedLineCount).toBe(603);
    expect(window.loadedMarkdown.endsWith(fence)).toBe(true);
    const edit = window.loadedMarkdown.replace('const n = 1;', 'const n = 2;');
    expect(composeWindowedSave(edit, source, window.loadedLineCount, window.hasMore))
      .toBe(source.replace('const n = 1;', 'const n = 2;'));
  });

  it.each(['````', '~~~~'])('keeps literal dollars in %s code separate from display math across windows', fence => {
    const source = makeLines({
      0: '# Review', 2: fence + 'sh', 3: fence.slice(1), 4: '$$', 5: fence + 'example', 6: fence,
      7: 'Price: $25. Inline: $x$. Escaped: \\$\\$.', 8: '$$x + y$$',
      604: '$$', 605: '\\int_0^1 x \\,dx', 606: '$$',
    }).join('\r\n');
    const initial = createMarkdownWindow(source, WINDOW);
    expect(initial.loadedLineCount).toBe(WINDOW);
    const edited = initial.loadedMarkdown.replace('# Review', '# Exam');
    const expanded = expandMarkdownWindow(source, edited, initial.loadedLineCount, 5);
    expect(expanded.loadedLineCount).toBe(607);
    expect(composeWindowedSave(expanded.loadedMarkdown, source, expanded.loadedLineCount, expanded.hasMore))
      .toBe(source.replace('# Review', '# Exam'));
  });

  it('ends the window at the real closer when a block contains the other delimiter', () => {
    const code = makeLines({ 598: '```sh', 599: '$$', 600: '```', 601: 'Price: $25' }).join('\n');
    const math = makeLines({ 598: '$$', 599: '~~~', 600: 'x = y', 601: '$$' }).join('\n');
    expect(createMarkdownWindow(code, WINDOW).loadedLineCount).toBe(601);
    expect(createMarkdownWindow(math, WINDOW).loadedLineCount).toBe(602);
  });

  it.each(['    $$', '\t$$', '    ~~~sh', '    ```', '$$x+y$$', '$$ x $$ and $y$'])(
    'does not open a fence on indented code or inline math %j',
    line => {
      const source = makeLines({ 597: '', 598: line, 599: '' }).join('\n');
      expect(createMarkdownWindow(source, WINDOW).loadedLineCount).toBe(WINDOW);
    },
  );

  it('requires a closing math fence at least as long as its opener, with no metadata', () => {
    const source = makeLines({
      598: '   $$$formula', 599: 'x = 1', 600: '$$', 601: '    $$$',
      602: '$$$ example', 603: '  $$$$\t', 604: '# Next',
    }).join('\r\n');
    const initial = createMarkdownWindow(source, WINDOW);
    const prefix = createMarkdownWindow(source, WINDOW - 5);
    const expanded = expandMarkdownWindow(source, prefix.loadedMarkdown, prefix.loadedLineCount, 5);
    expect(initial.loadedLineCount).toBe(604);
    expect(expanded).toEqual(initial);
    expect(composeWindowedSave(initial.loadedMarkdown, source, initial.loadedLineCount, initial.hasMore)).toBe(source);
  });

  it.each([
    ['- $$', '  x=1', '  $$'],
    ['1. ~~~sh', '   $$', '   ~~~'],
    ['> ```sh', '> $$', '> ```'],
    ['<pre>', '$$', '</pre>'],
  ])('extends through a nested block beginning with %s', (opener, body, closer) => {
    const source = makeLines({
      597: '', 598: opener, 599: body, 600: closer, 601: '', 602: '# Next',
    }).join('\n');
    const prefix = createMarkdownWindow(source, 500);
    const expanded = expandMarkdownWindow(source, prefix.loadedMarkdown, prefix.loadedLineCount, 100);
    expect(expanded.loadedLineCount).toBe(601);
    expect(createMarkdownWindow(source, WINDOW)).toEqual(expanded);
    expect(composeWindowedSave(expanded.loadedMarkdown, source, expanded.loadedLineCount, expanded.hasMore)).toBe(source);
  });

  it.each([
    '\uFEFF- $$\n  x=1\n  $$',
    '\uFEFF$$\nx=1\n$$',
    '\uFEFF<pre>\n$$\n</pre>',
    'a\r~~~sh\n$$\n~~~',
    '> report\n\n10%\r20%\r30%',
    '\uFEFF- $$\n  x=1\n  $$\n\n💡\r20%\r30%',
    '\u00a0$$\n\u2007$$\n\u200b$$\n\t$$\n\u2028$$\u2029$$',
  ])('keeps the original LF slices for a shell block after %j', prefix => {
    for (const eol of ['\n', '\r\n']) {
      const lines = makeLines({ 597: '', 598: '~~~sh', 599: '$$', 600: 'echo hi', 601: '~~~', 602: '# Next' });
      const opening = [...prefix.split('\n'), ''];
      lines.splice(0, opening.length, ...opening);
      const source = lines.join(eol);
      const initial = createMarkdownWindow(source, WINDOW);
      const partial = createMarkdownWindow(source, 500);
      const expanded = expandMarkdownWindow(source, partial.loadedMarkdown, partial.loadedLineCount, 100);
      expect(initial.loadedLineCount).toBe(602);
      expect(expanded).toEqual(initial);
      expect(composeWindowedSave(initial.loadedMarkdown, source, initial.loadedLineCount, initial.hasMore)).toBe(source);
    }
  });

  it('resolves column markers after a leading BOM and mixed line endings', () => {
    const source = makeLines({
      0: '\uFEFF:::ds-columns{version=1 layout=equal}', 1: '', 2: ':::column', 3: '', 4: 'a\rb\rc',
      597: '', 598: ':::end-column', 599: '', 600: ':::end-ds-columns', 601: '', 602: '# Next',
    }).join('\r\n');
    const initial = createMarkdownWindow(source, WINDOW);
    expect(initial.loadedLineCount).toBe(601);
    expect(initial.loadedMarkdown).toContain(':::end-ds-columns');
    expect(composeWindowedSave(initial.loadedMarkdown, source, initial.loadedLineCount, initial.hasMore)).toBe(source);
  });

  it('follows a block past the next load chunk without swallowing the following heading', () => {
    const source = makeLines({
      1: '', 2: '- $$', 3: '  x=1', 4: '  $$', 5: '',
      598: '~~~sh', 599: '$$', 1250: '~~~', 1251: '# Next',
    }).join('\n');
    const initial = createMarkdownWindow(source, WINDOW);
    expect(initial.loadedLineCount).toBe(1251);
    expect(initial.loadedMarkdown.endsWith('~~~')).toBe(true);
    expect(composeWindowedSave(initial.loadedMarkdown, source, initial.loadedLineCount, initial.hasMore)).toBe(source);
  });

  it('keeps a block ID attached across more than one chunk of blank lines', () => {
    const lines = makeLines({ 598: '', 599: '<!-- ds:block-id=sample -->', 972: '# Next' });
    lines.fill('', 600, 972);
    const initial = createMarkdownWindow(lines.join('\n'), WINDOW);
    expect(initial.loadedLineCount).toBe(973);
    expect(initial.loadedMarkdown.endsWith('# Next')).toBe(true);
  });

  for (const [name, text] of FIXTURES) {
    it(`compose 保持原文：${name}`, () => {
      const w = createMarkdownWindow(text, WINDOW);
      expect(w.hasMore).toBe(true);
      const saved = composeWindowedSave(w.loadedMarkdown, text, w.loadedLineCount, w.hasMore);
      expect(saved).toBe(text);
    });

    it(`expand 链式加载到全文后等于原文：${name}`, () => {
      let w = createMarkdownWindow(text, WINDOW);
      let guard = 0;
      while (w.hasMore && guard < 100) {
        w = expandMarkdownWindow(text, w.loadedMarkdown, w.loadedLineCount, 300);
        guard += 1;
      }
      expect(w.hasMore).toBe(false);
      expect(w.loadedMarkdown).toBe(text);
    });
  }

  it('逐行 expand（最小步长）也保持原文', () => {
    const text = makeLines({ 599: '', 600: '' }).join('\n');
    let w = createMarkdownWindow(text, 100);
    let guard = 0;
    while (w.hasMore && guard < 2000) {
      w = expandMarkdownWindow(text, w.loadedMarkdown, w.loadedLineCount, 1);
      guard += 1;
    }
    expect(w.loadedMarkdown).toBe(text);
  });

  it('零行 expand 不改变已加载内容', () => {
    const text = makeLines({ 599: '' }).join('\n');
    const w = createMarkdownWindow(text, WINDOW);
    const expanded = expandMarkdownWindow(text, w.loadedMarkdown, w.loadedLineCount, 0);
    expect(expanded.loadedMarkdown).toBe(w.loadedMarkdown);
    expect(expanded.loadedLineCount).toBe(w.loadedLineCount);
  });

  it('编辑后的窗口内容与 suffix 之间恰好一个分隔换行', () => {
    const text = makeLines({ 599: '' }).join('\n');
    const w = createMarkdownWindow(text, WINDOW);
    // 用户把窗口内容改成 "edited"（无尾随换行）
    const saved = composeWindowedSave('edited', text, w.loadedLineCount, w.hasMore);
    const suffix = makeLines({ 599: '' }).slice(w.loadedLineCount).join('\n');
    expect(saved).toBe(`edited\n${suffix}`);
  });
});

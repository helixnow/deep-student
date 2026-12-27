import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import katex from 'katex';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(async () => true),
  mermaidInitialize: vi.fn(),
  mermaidRender: vi.fn(async (_id: string, code: string) => ({
    svg: `<svg aria-roledescription="flowchart-v2" viewBox="0 0 240 120"><g class="edgePath"><path class="flowchart-link" d="M0,0 L100,0" /></g><g class="node"><rect width="80" height="40" /><foreignObject width="80" height="24"><div>${code.slice(0, 12)}</div></foreignObject><text class="nodeLabel">${code.slice(0, 24)}</text></g></svg>`,
  })),
  renderAbc: vi.fn((host: HTMLElement) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 200 80');
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', 'M0 10 H200');
    const textEl = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    textEl.textContent = 'Twinkle';
    svg.appendChild(pathEl);
    svg.appendChild(textEl);
    host.appendChild(svg);
  }),
}));

vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: mocks.copyTextToClipboard,
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/lazyStyles', () => ({
  ensureKatexStyles: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: {
    initialize: mocks.mermaidInitialize,
    render: mocks.mermaidRender,
  },
}));

vi.mock('abcjs/src/api/abc_tunebook_svg.js', () => ({
  default: mocks.renderAbc,
}));

vi.mock('@/utils/lazyPrism', () => ({
  resolvePrismLanguage: () => null,
  getLoadedPrismGrammar: () => null,
  loadPrismLanguage: vi.fn(async () => null),
}));

vi.mock('../lazyKatex', () => ({
  getLoadedKatex: () => katex,
  ensureKatexLoaded: vi.fn(async () => katex),
  scheduleKatexIdlePrefetch: vi.fn(),
}));

import { SelectionToolbar } from '../../SelectionToolbar';
import { useTextSelection } from '../../../hooks/useTextSelection';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { StreamingBlockRenderer } from '../StreamingBlockRenderer';
import { CodeBlock, getMermaidThemeConfig, isDocumentDarkMode } from '../CodeBlock';
import { RichCodeRenderer } from '../RichCodeRenderer';
import {
  extractTextFromReactNode,
  readMarkdownQuote,
  serializeSelectionFragmentToMarkdown,
  setQuoteSource,
} from '../markdownCopyFidelity';

function makeWideTenColumnTable(): string {
  const headers = Array.from({ length: 10 }, (_, i) => `Column_${i + 1}`);
  const separator = headers.map(() => '---');
  const row1 = headers.map((_, i) => `Value_${i + 1}_LongContent`);
  const row2 = headers.map((_, i) => (i === 0 ? '$E = mc^2$' : `Row2_${i + 1}`));
  return [
    `| ${headers.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    `| ${row1.join(' | ')} |`,
    `| ${row2.join(' | ')} |`,
  ].join('\n');
}

function makeSixtyLineWideCode(): string {
  return Array.from(
    { length: 60 },
    (_, i) =>
      `export const line_${String(i + 1).padStart(2, '0')} = "extremely_wide_payload_segment_${i + 1}_".repeat(4);`,
  ).join('\n');
}

function dispatchCopyWithSelection(target: Element, range: Range) {
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);

  const written: Record<string, string> = {};
  const clipboardData = {
    setData: vi.fn((type: string, data: string) => {
      written[type] = data;
    }),
    getData: (type: string) => written[type] ?? '',
  };

  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    configurable: true,
    value: clipboardData,
  });

  target.dispatchEvent(event);
  return { event, written, setData: clipboardData.setData };
}

async function clickMermaidRunAndSettle(runButton: HTMLButtonElement) {
  await act(async () => {
    runButton.click();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      } else {
        setTimeout(resolve, 0);
      }
    });
    await Promise.resolve();
  });
}

describe('U04 Heavy Mixed Rich Content — Containment, Dark-Mode Readability & Copy-Paste Fidelity', () => {
  beforeEach(() => {
    mocks.copyTextToClipboard.mockClear();
    mocks.mermaidInitialize.mockClear();
    mocks.mermaidRender.mockClear();
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme');
    document.body.classList.remove('dark');
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    cleanup();
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme');
    document.body.classList.remove('dark');
    window.getSelection()?.removeAllRanges();
  });

  describe('Markdown quotes from the selection toolbar', () => {
    function Host({ content, quote, translate }: {
      content: string;
      quote: (text: string) => void;
      translate?: (text: string) => void;
    }) {
      const ref = React.useRef<HTMLDivElement>(null);
      const selection = useTextSelection(ref);
      return (
        <div ref={ref}>
          <StreamingBlockRenderer content={content} isStreaming={false} />
          <SelectionToolbar
            {...selection}
            containerRef={ref}
            dismissOnLeaveView={null}
            hideUnavailableActions
            onClear={selection.clear}
            onAddAsContext={quote}
            onTranslate={translate}
          />
        </div>
      );
    }

    function select(range: Range) {
      range.getBoundingClientRect = () => new DOMRect(10, 50, 70, 16);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      fireEvent.mouseUp(document, { button: 0 });
    }

    it('quotes a partial mixed selection across streamed blocks, even after focus leaves it', async () => {
      const content = [
        'Skip **bold** and $\\frac{x}{y}$ plus `z`.',
        '$$\nE=mc^2\n$$',
        '```ts\n  const value = 42;\nreturn value;\n```',
        'Skip this.',
      ].join('\n\n');
      const quote = vi.fn();
      const { container, findByRole } = render(<Host content={content} quote={quote} />);
      await waitFor(() => expect(container.querySelectorAll('.katex')).toHaveLength(2));
      const range = document.createRange();
      range.setStart(container.querySelector('strong')!.firstChild!, 1);
      range.setEnd(container.querySelector('pre code')!.firstChild!, '  const value = 42'.length);
      select(range);
      const action = await findByRole('button', { name: '引用到聊天' });
      window.getSelection()!.removeAllRanges();
      fireEvent.click(action);
      expect(quote).toHaveBeenCalledWith([
        '**old** and $\\frac{x}{y}$ plus `z`.',
        '$$E=mc^2$$',
        '```ts\n  const value = 42\n```',
      ].join('\n\n'));
    });

    it('recovers a single formula glyph from renderer metadata without duplicating TeX into attributes', async () => {
      const quote = vi.fn();
      const { container, findByRole, rerender } = render(<Host content="Value $x^2$." quote={quote} />);
      for (const latex of ['x^2', 'x^3']) {
        rerender(<Host content={`Value $${latex}$.`} quote={quote} />);
        await waitFor(() => expect(container.querySelector('annotation')?.textContent).toBe(latex));
        container.querySelector('.katex-mathml')!.remove();
        expect(container.innerHTML).not.toContain(latex);
        const range = document.createRange();
        range.selectNodeContents(container.querySelector('.katex-html .mathnormal')!);
        expect(range.toString()).toBe('x');
        select(range);
        fireEvent.click(await findByRole('button', { name: '引用到聊天' }));
        expect(quote).toHaveBeenLastCalledWith(`$${latex}$`);
      }
    });

    it.each([true, false])('quotes a fraction only when the range includes a glyph (MathML present: %s)', async (mathml) => {
      const quote = vi.fn();
      const { container, findByRole } = render(
        <Host content={'**Start** before $\\frac{x}{y}$ after `limit`.'} quote={quote} />,
      );
      const formula = '.math-inline-scroll .katex-html';
      await waitFor(() => expect(container.querySelectorAll(formula + ' .mathnormal')).toHaveLength(2));
      if (!mathml) container.querySelector('.katex-mathml')!.remove();
      const [first, last] = container.querySelectorAll(formula + ' .mathnormal');
      const before = container.querySelector('strong')!.firstChild!;
      const after = container.querySelector('code.inline-code')!.firstChild!;
      const range = document.createRange();
      range.setStart(before, 0);
      range.setEnd(first.firstChild!, 0);
      select(range);
      fireEvent.click(await findByRole('button', { name: '引用到聊天' }));
      expect(quote).toHaveBeenLastCalledWith('**Start** before');

      range.setStart(last.firstChild!, 1);
      range.setEnd(after, 5);
      select(range);
      fireEvent.click(await findByRole('button', { name: '引用到聊天' }));
      expect(quote).toHaveBeenLastCalledWith('after `limit`');
    });

    it.each(['katex-loading', 'katex-error'])('retains TeX when the %s fallback is selected', (className) => {
      const fallback = document.createElement('span');
      fallback.className = className;
      fallback.textContent = 'x^2';
      setQuoteSource(fallback, { type: 'math', latex: 'x^2', displayMode: false });
      const range = document.createRange();
      range.setStart(fallback.firstChild!, 0);
      range.setEnd(fallback.firstChild!, 1);
      expect(readMarkdownQuote(range)).toBe('$x^2$');
    });

    it('keeps indentation, blank lines and literal fences when only part of a code block is selected', async () => {
      const quote = vi.fn();
      const part = '  before  \n\n\n```\nafter';
      const { container, findByRole } = render(
        <Host content={'````c++\nexcluded\n' + part + '\nexcluded\n````'} quote={quote} />,
      );
      const code = container.querySelector('pre code')!.firstChild!;
      const range = document.createRange();
      range.setStart(code, 'excluded\n'.length);
      range.setEnd(code, 'excluded\n'.length + part.length);
      select(range);
      fireEvent.click(await findByRole('button', { name: '引用到聊天' }));
      expect(quote).toHaveBeenCalledWith('````c++\n' + part + '\n````');
    });

    it('preserves table math and omits adjacent code when the range stops at its first token', async () => {
      const quote = vi.fn();
      const content = [
        '## Title',
        '| Value | Unit |\n| --- | --- |\n| $x^2$ | *cm* |',
        '```js\nexcluded();\n```',
      ].join('\n\n');
      const { container, findByRole } = render(<Host content={content} quote={quote} />);
      await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull());
      const range = document.createRange();
      range.setStart(container.querySelector('h2')!.firstChild!, 0);
      range.setEnd(container.querySelector('pre code')!.firstChild!, 0);
      select(range);
      fireEvent.click(await findByRole('button', { name: '引用到聊天' }));
      expect(quote).toHaveBeenCalledWith('## Title\n\n| Value | Unit |\n| --- | --- |\n| $x^2$ | *cm* |');
    });

    it('leaves translation on the visible selection and rejects a single ordinary letter', async () => {
      const translate = vi.fn();
      const { container, findByRole } = render(<Host content="Text **bold**" quote={vi.fn()} translate={translate} />);
      const range = document.createRange();
      range.selectNodeContents(container.querySelector('strong')!);
      select(range);
      fireEvent.click(await findByRole('button', { name: '翻译' }));
      expect(translate).toHaveBeenCalledWith('bold');

      const first = container.querySelector('p')!.firstChild!;
      range.setStart(first, 0);
      range.setEnd(first, 1);
      select(range);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
      expect(container.querySelector('[data-selection-toolbar]')).toBeNull();
    });
  });

  describe('1. Wide Table, Long Code Block & Multi-Line KaTeX Containment', () => {
    it('wraps 10-column tables, 60-line wide code blocks, and multi-line KaTeX matrices in horizontal scroll containers', () => {
      const heavyMarkdown = [
        '## Mixed Heavy Content',
        '',
        makeWideTenColumnTable(),
        '',
        'Inline tall fraction $\\frac{a^{2^n} + b^{2^n}}{c_{i_k} + d_{j_m}}$ inside prose.',
        '',
        '$$',
        'A = \\begin{bmatrix} a_{11} & a_{12} & a_{13} & a_{14} \\\\ a_{21} & a_{22} & a_{23} & a_{24} \\\\ a_{31} & a_{32} & a_{33} & a_{34} \\end{bmatrix}',
        '$$',
        '',
        '```ts',
        makeSixtyLineWideCode(),
        '```',
      ].join('\n');

      const { container } = render(
        <div className="chat-v2" style={{ width: '460px' }}>
          <StreamingBlockRenderer content={heavyMarkdown} isStreaming={false} />
        </div>,
      );

      // 10-column table wrapped inside horizontal ScrollArea
      const tableWrapper = container.querySelector('.table-wrapper');
      const tableScrollArea = tableWrapper?.querySelector('.table-scroll-area');
      const table = tableScrollArea?.querySelector('table.markdown-table');
      expect(tableWrapper).not.toBeNull();
      expect(tableScrollArea).not.toBeNull();
      expect(tableScrollArea?.getAttribute('data-orientation')).toBe('horizontal');
      expect(tableScrollArea?.className).toContain('min-w-0');
      expect(table?.querySelectorAll('thead th')).toHaveLength(10);

      // Multi-line KaTeX matrix wrapped inside horizontal math ScrollArea
      const mathScrollArea = container.querySelector('.math-scroll-area');
      expect(mathScrollArea).not.toBeNull();
      expect(mathScrollArea?.getAttribute('data-orientation')).toBe('horizontal');
      expect(mathScrollArea?.className).toContain('min-w-0');
      expect(mathScrollArea?.querySelector('.katex-display')).not.toBeNull();

      // Inline tall fraction wrapped inside .math-inline-scroll
      const inlineMathScroll = container.querySelector('.math-inline-scroll');
      expect(inlineMathScroll).not.toBeNull();
      expect(inlineMathScroll?.querySelector('.katex')).not.toBeNull();

      // 60-line wide code block wrapped inside bidirectional scroll area with containment classes
      const codeScrollArea = container.querySelector('.code-block-scroll-area');
      expect(codeScrollArea).not.toBeNull();
      expect(codeScrollArea?.className).toContain('max-w-full');
      expect(codeScrollArea?.className).toContain('overflow-x-auto');
      expect(codeScrollArea?.className).toContain('min-w-0');
      expect(codeScrollArea?.querySelector('pre code')?.textContent).toContain('line_60');
    });

    it('declares CSS overflow containment and KaTeX vertical padding across chat stylesheets', () => {
      const markdownCss = fs.readFileSync(
        path.resolve(__dirname, '../../../styles/markdown.css'),
        'utf-8',
      );
      const streamingBlocksCss = fs.readFileSync(
        path.resolve(__dirname, '../streamingBlocks.css'),
        'utf-8',
      );
      const beautifyCss = fs.readFileSync(
        path.resolve(__dirname, '../../../styles/chat-beautify.css'),
        'utf-8',
      );

      // Table horizontal scroll container prevents bubble blowout
      const tableScrollRule = markdownCss.slice(
        markdownCss.indexOf('.markdown-content .table-scroll-area.scroll-area--native {'),
        markdownCss.indexOf('}', markdownCss.indexOf('.markdown-content .table-scroll-area.scroll-area--native {')) + 1,
      );
      expect(tableScrollRule).toContain('max-width: 100%;');
      expect(tableScrollRule).toContain('min-width: 0;');
      expect(tableScrollRule).toContain('overflow-x: auto;');

      // Display KaTeX container + standalone .katex-display containment & vertical breathing room
      const mathScrollRule = markdownCss.slice(
        markdownCss.indexOf('.chat-v2 .markdown-content .math-scroll-area.scroll-area--native {'),
        markdownCss.indexOf('}', markdownCss.indexOf('.chat-v2 .markdown-content .math-scroll-area.scroll-area--native {')) + 1,
      );
      expect(mathScrollRule).toContain('max-width: 100%;');
      expect(mathScrollRule).toContain('min-width: 0;');
      expect(mathScrollRule).toContain('overflow-x: auto;');
      expect(mathScrollRule).toContain('padding-top:');
      expect(mathScrollRule).toContain('padding-bottom:');

      const katexDisplayRule = markdownCss.slice(
        markdownCss.indexOf('.chat-v2 .markdown-content .katex-display {'),
        markdownCss.indexOf('}', markdownCss.indexOf('.chat-v2 .markdown-content .katex-display {')) + 1,
      );
      expect(katexDisplayRule).toContain('max-width: 100%;');
      expect(katexDisplayRule).toContain('overflow: auto hidden;');
      expect(katexDisplayRule).toContain('padding-top:');
      expect(katexDisplayRule).toContain('padding-bottom:');

      // Streaming blocks and user bubbles prevent flex min-content blowout
      expect(streamingBlocksCss).toContain('min-width: 0;');
      expect(streamingBlocksCss).toContain('max-width: 100%;');
      expect(beautifyCss).toContain('.chat-v2 .user-message-bubble {');
      expect(beautifyCss).toContain('min-width: 0;');
    });
  });

  describe('2. Dark-Mode Readability for Mermaid SVGs, Inline Diagrams & Tables', () => {
    it('selects high-contrast dark Mermaid theme variables in dark mode and light neutral variables in light mode', () => {
      expect(isDocumentDarkMode()).toBe(false);
      document.documentElement.classList.add('dark');
      expect(isDocumentDarkMode()).toBe(true);
      document.documentElement.classList.remove('dark');
      document.documentElement.setAttribute('data-theme', 'dark');
      expect(isDocumentDarkMode()).toBe(true);

      const darkConfig = getMermaidThemeConfig(true);
      expect(darkConfig.theme).toBe('dark');
      expect(darkConfig.themeVariables.darkMode).toBe(true);
      // Light text, edges, arrows, and sequence signals against dark surfaces (never dark/black)
      expect(darkConfig.themeVariables.primaryTextColor).toMatch(/^#[ef]/i);
      expect(darkConfig.themeVariables.textColor).toMatch(/^#[ef]/i);
      expect(darkConfig.themeVariables.nodeTextColor).toMatch(/^#[ef]/i);
      expect(darkConfig.themeVariables.lineColor).toMatch(/^#[cdef]/i);
      expect(darkConfig.themeVariables.signalColor).toMatch(/^#[cdef]/i);
      expect(darkConfig.themeVariables.signalTextColor).toMatch(/^#[ef]/i);
      expect(darkConfig.themeVariables.actorTextColor).toMatch(/^#[ef]/i);
      expect(darkConfig.themeVariables.edgeLabelBackground).toMatch(/^#[12]/i);

      const lightConfig = getMermaidThemeConfig(false);
      expect(lightConfig.theme).toBe('neutral');
      expect(lightConfig.themeVariables.darkMode).toBe(false);
      expect(lightConfig.themeVariables.textColor).toMatch(/^#[012]/i);
    });

    it('initializes Mermaid with dark theme variables in Dark Mode and live-rerenders when theme toggles', async () => {
      document.documentElement.classList.add('dark');
      const flowchartCode = 'flowchart TD\n  A[Start] --> B[End]';

      const { container } = render(
        <CodeBlock className="language-mermaid">{flowchartCode}</CodeBlock>,
      );

      const runBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('运行') && !btn.textContent?.includes('运行中'),
      ) as HTMLButtonElement;
      expect(runBtn).toBeDefined();

      await clickMermaidRunAndSettle(runBtn);

      expect(mocks.mermaidInitialize).toHaveBeenCalledTimes(1);
      const darkInitArg = mocks.mermaidInitialize.mock.calls[0][0];
      expect(darkInitArg.theme).toBe('dark');
      expect(darkInitArg.htmlLabels).toBe(false);
      expect(darkInitArg.flowchart).toMatchObject({ htmlLabels: false, useMaxWidth: true, padding: 16 });
      expect(darkInitArg.themeVariables.darkMode).toBe(true);
      expect(darkInitArg.themeVariables.primaryTextColor).toBe('#f3f4f6');
      expect(darkInitArg.themeVariables.lineColor).toBe('#cbd5e1');
      expect(container.querySelector('.mermaid-content')?.getAttribute('data-mermaid-diagram')).toBe('true');
      expect(container.querySelector('.mermaid-content foreignObject')?.getAttribute('overflow')).toBe('visible');

      // Flipping from dark to light live-rerenders Mermaid with light neutral theme
      await act(async () => {
        document.documentElement.classList.remove('dark');
        await Promise.resolve();
      });

      await waitFor(() => expect(mocks.mermaidInitialize).toHaveBeenCalledTimes(2));
      const lightInitArg = mocks.mermaidInitialize.mock.calls[1][0];
      expect(lightInitArg.theme).toBe('neutral');
      expect(lightInitArg.themeVariables.darkMode).toBe(false);
    });

    it('provides dark-mode CSS contrast rules for Mermaid SVGs, inline diagrams, and Markdown table headers/stripes/borders', () => {
      const markdownCss = fs.readFileSync(
        path.resolve(__dirname, '../../../styles/markdown.css'),
        'utf-8',
      );

      // Mermaid dark-mode contrast safety net
      expect(markdownCss).toContain(".dark .chat-v2 .mermaid-content[data-mermaid-diagram='true'] svg text");
      expect(markdownCss).toContain(".dark .chat-v2 .mermaid-content[data-mermaid-diagram='true'] svg .flowchart-link");
      expect(markdownCss).toContain(".dark .chat-v2 .mermaid-content[data-mermaid-diagram='true'] svg .messageLine0");
      expect(markdownCss).toContain(".dark .chat-v2 .mermaid-content[data-mermaid-diagram='true'] svg marker path");

      // Table headers, alternating row stripes, and dark-mode contrast borders
      expect(markdownCss).toContain('.chat-v2 .markdown-table thead {');
      expect(markdownCss).toContain('.chat-v2 .markdown-table tbody tr:nth-child(even) {');
      expect(markdownCss).toContain('.dark .chat-v2 .markdown-table thead,');
      expect(markdownCss).toContain('.dark .chat-v2 .markdown-table tbody tr:nth-child(even),');
      expect(markdownCss).toContain('border-top-color: hsl(var(--foreground) / 28%);');

      // Dark-mode inline diagrams (dot / abc / wavedrom / molecule-2d)
      expect(markdownCss).toContain('.dark .chat-v2 .markdown-content .rich-code-renderer--dot svg');
    });

    it('keeps ABC sheet music SVG crisp in dark mode using foreground currentColor without double-inverting', async () => {
      document.documentElement.classList.add('dark');
      const { container } = render(
        <RichCodeRenderer kind="abc" source={'X:1\nT:Twinkle\nM:4/4\nK:C\nC C G G|'} />,
      );

      await waitFor(() => expect(mocks.renderAbc).toHaveBeenCalled());
      const wrapper = container.querySelector('.rich-code-renderer--abc') as HTMLElement;
      const svg = container.querySelector('.rich-code-renderer--abc svg') as SVGSVGElement;
      expect(wrapper).not.toBeNull();
      expect(wrapper.className).toContain('text-foreground');
      expect(wrapper.className).toContain('[&_svg]:![filter:none]');
      expect(svg).not.toBeNull();
      expect(svg.getAttribute('fill')).toBe('currentColor');
      expect(svg.getAttribute('stroke')).toBe('currentColor');
      expect(svg.style.color).toBe('hsl(var(--foreground))');
      expect(svg.style.filter).toBe('none');
    });
  });

  describe('3. Copy-Paste Fidelity (Markdown / LaTeX / Code)', () => {
    it('copies clean raw LaTeX ($...$ and $$...$$) without KaTeX duplicate MathML/HTML noise', () => {
      const content = [
        'Einstein showed $E = mc^2$ in 1905.',
        '',
        '$$',
        '\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}',
        '$$',
      ].join('\n');

      const { container } = render(<MarkdownRenderer content={content} />);
      const root = container.querySelector('.markdown-content')!;

      // Sanity check: rendered DOM contains both MathML and visual HTML layers
      expect(root.querySelectorAll('.katex-mathml').length).toBeGreaterThanOrEqual(2);
      expect(root.querySelectorAll('.katex-html').length).toBeGreaterThanOrEqual(2);

      const range = document.createRange();
      range.selectNodeContents(root);
      const { event, written } = dispatchCopyWithSelection(root, range);

      expect(event.defaultPrevented).toBe(true);
      expect(written['text/plain']).toContain('Einstein showed $E = mc^2$ in 1905.');
      expect(written['text/plain']).toContain('$$\\begin{bmatrix}1&2 \\\\ 3&4\\end{bmatrix}$$');
      // Must NOT duplicate the rendered KaTeX output
      expect(written['text/plain'].match(/E\s*=\s*mc\^2/g)).toHaveLength(1);
      expect(written['text/plain']).not.toContain('E=mc2');
    });

    it('expands a partial selection inside a KaTeX formula to copy clean full LaTeX', () => {
      const { container } = render(<MarkdownRenderer content={'Formula $\\frac{a}{b}$ end.'} />);
      const root = container.querySelector('.markdown-content')!;
      const katexHtml = root.querySelector('.katex-html')!;
      expect(katexHtml).not.toBeNull();

      const range = document.createRange();
      range.selectNodeContents(katexHtml);
      const { event, written } = dispatchCopyWithSelection(katexHtml, range);

      expect(event.defaultPrevented).toBe(true);
      expect(written['text/plain']).toBe('$\\frac{a}{b}$');
    });

    it('copies multi-block AI responses (prose + KaTeX + table + fenced code block) cleanly without code header chrome', () => {
      const content = [
        'Summary with $\\alpha + \\beta$.',
        '',
        '| Name | Formula |',
        '| --- | --- |',
        '| Area | $A = \\pi r^2$ |',
        '',
        '```python',
        'def solve(x):',
        '    return x * 2',
        '```',
      ].join('\n');

      const { container } = render(
        <StreamingBlockRenderer content={content} isStreaming={false} />,
      );
      const root = container.querySelector('.streaming-block-renderer')!;

      const range = document.createRange();
      range.selectNodeContents(root);
      const { event, written } = dispatchCopyWithSelection(root, range);

      expect(event.defaultPrevented).toBe(true);
      const copied = written['text/plain'];
      expect(copied).toContain('Summary with $\\alpha + \\beta$.');
      expect(copied).toContain('| Name | Formula |');
      expect(copied).toContain('| Area | $A = \\pi r^2$ |');
      expect(copied).toContain('```python\ndef solve(x):\n    return x * 2\n```');
      // Must NOT leak code block header chrome buttons or duplicate KaTeX HTML
      expect(copied).not.toContain('复制');
      expect(copied).not.toContain('Copy');
      expect(copied).not.toContain('▶');
    });

    it('round-trips selected Markdown examples without flattening their whitespace or inner fences', () => {
      const code = ['line 1  ', '', '', '```ts', '  a = 1;\t', '  ```', 'after'].join('\n');
      const content = ['说明', '', '````md', code, '````', '', '结尾'].join('\n');
      const { container, rerender } = render(<StreamingBlockRenderer content={content} isStreaming={false} />);
      const root = container.querySelector('.streaming-block-renderer')!;
      const range = document.createRange();
      range.selectNodeContents(root);
      const { written } = dispatchCopyWithSelection(root, range);
      expect(written['text/plain']).toBe(content);
      rerender(<StreamingBlockRenderer content={written['text/plain']} isStreaming={false} />);
      expect(container.querySelector('pre code')?.textContent).toBe(code + '\n');
      expect(container.querySelectorAll('pre')).toHaveLength(1);
    });

    it('leaves plain prose copy unhandled so native browser selection copy works unchanged', () => {
      const { container } = render(<MarkdownRenderer content="Plain text without math or code." />);
      const paragraph = container.querySelector('p')!;
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const { event, setData } = dispatchCopyWithSelection(paragraph, range);

      expect(event.defaultPrevented).toBe(false);
      expect(setData).not.toHaveBeenCalled();
    });

    it('copies clean raw code from CodeBlock even when children contain search highlight <mark> elements', async () => {
      const highlightedChildren = [
        'const ',
        <mark key="m1" className="chat-search-match">answer</mark>,
        ' = 42;\n',
      ];
      expect(extractTextFromReactNode(highlightedChildren)).toBe('const answer = 42;\n');

      const { container } = render(
        <CodeBlock className="language-ts">{highlightedChildren}</CodeBlock>,
      );

      const copyButton = Array.from(container.querySelectorAll('.code-block-header button')).find((btn) =>
        /复制|Copy/i.test(btn.textContent ?? ''),
      ) as HTMLButtonElement;
      expect(copyButton).toBeDefined();

      await act(async () => {
        fireEvent.click(copyButton);
        await Promise.resolve();
      });

      expect(mocks.copyTextToClipboard).toHaveBeenCalledWith('const answer = 42;');
      expect(mocks.copyTextToClipboard.mock.calls[0][0]).not.toContain('[object Object]');
    });

    it('formats multiline display matrices with block $$ fences cleanly in serializer', () => {
      const alignedTex = '\\begin{aligned}\na &= b + c \\\\\nd &= e + f\n\\end{aligned}';
      const div = document.createElement('div');
      div.innerHTML = katex.renderToString(alignedTex, {
        displayMode: true,
        throwOnError: false,
      });
      const frag = document.createDocumentFragment();
      while (div.firstChild) frag.appendChild(div.firstChild);

      const { plainText } = serializeSelectionFragmentToMarkdown(frag);
      expect(plainText).toBe(`$$\n${alignedTex}\n$$`);
    });
  });
});

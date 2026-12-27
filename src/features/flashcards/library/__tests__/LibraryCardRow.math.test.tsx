/**
 * 卡片库列表摘要渲染公式：行内不再出现 `$f'(\xi)$` / `\frac{\pi}{2}` 源码。
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AnkiLibraryCard } from '@/types';
import { CardMathText, renderAnkiCardPreviewHtml, renderCardPreviewMathHtml, summarizeCardMedia } from '../../cardMathPreview';
import { cardDisplayFront } from '../../cardDisplay';
import { LibraryCardRow, type LibraryCardRowProps } from '../LibraryCardRow';

vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: () => ({ template: null }),
}));
vi.mock('@/components/anki/AnkiCardPreviewPanel', () => ({
  AnkiCardPreviewPanel: () => null,
}));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));

describe('renderCardPreviewMathHtml', () => {
  it.each([true, false])('keeps numeric percentages in the visual and accessible formula (inline=%s)', (inline) => {
    for (const text of ['漏报率 $15/50=0.30=30%$', '<b>漏报率</b> $15/50=0.30=30\\%$']) {
      const root = document.createElement('div');
      root.innerHTML = renderAnkiCardPreviewHtml(text, { inline })!;
      root.querySelector('annotation')?.remove();
      expect(root.querySelector('.katex-html')?.textContent).toBe('15/50=0.30=30%');
      expect(root.querySelector('math')?.textContent).toBe('15/50=0.30=30%');
    }
  });

  it.each([true, false])('formats study text safely, including bold equations (inline=%s)', (inline) => {
    const html = renderAnkiCardPreviewHtml('先找**分母**：**$20/200$**。`a**b**c`', { inline })!;
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('strong')?.textContent).toBe('分母');
    expect(root.querySelector('strong math')).not.toBeNull();
    expect(root.querySelector('code')?.textContent).toBe('a**b**c');
    expect(renderAnkiCardPreviewHtml('<code>**literal**</code>', { inline })).toContain('**literal**');
    expect(renderAnkiCardPreviewHtml('**&lt;strong&gt;**', { inline })).toBe('<strong>&lt;strong&gt;</strong>');
  });

  it('keeps the active cloze hidden and counts filenames containing spaces once across APKG media and fields', () => {
    const card = {
      front: '光反应生成{{c1::ATP}}和{{c2::NADPH}}<img src="呼吸 光.png" alt="呼吸 光.png">',
      back: '产物 [sound:光 反应.wav]',
      extra_fields: { AnkiCardOrd: '1' },
      images: ['/deep-student/anki_media/呼吸%20光.png', '/deep-student/anki_media/光 反应.wav'],
    };
    expect(summarizeCardMedia(card)).toEqual({ imageCount: 1, audioCount: 1 });
    expect(renderAnkiCardPreviewHtml(cardDisplayFront(card), { inline: true })).toBe('光反应生成ATP和[…]');
    expect(renderAnkiCardPreviewHtml(card.back, { inline: true })).toBe('产物');
    expect(renderAnkiCardPreviewHtml(cardDisplayFront(card))).toBe('光反应生成ATP和[…][图片]');
  });

  it('strips Anki document metadata and code wrappers while keeping the card text and math', () => {
    const front = '<!DOCTYPE html><!--metadata--><link href="neetcode.css" rel="stylesheet">'
      + '<head><style>.card { color: red; }</style><meta name="author"></head>'
      + '<h3 id="q">Find Target</h3><pre><code>def f(): pass</code></pre><script>ignored()</script> $x$';
    const html = renderAnkiCardPreviewHtml(front, { inline: true })!;
    expect(html).toContain('Find Target def f(): pass');
    expect(html).toContain('katex');
    expect(html).not.toMatch(/link|<h3|<pre|<code|ignored\(\)|stylesheet/);
    expect(renderAnkiCardPreviewHtml('<link rel="stylesheet">', { inline: true })).toBe('');
  });

  it('decodes hexadecimal and decimal numeric entities in a card preview', () => {
    const html = renderAnkiCardPreviewHtml('<p>It&#x27;s &#39;quoted&#39; &#233; &#x1D11E;</p>', { inline: true })!;
    const node = document.createElement('div');
    node.innerHTML = html;
    expect(node.textContent).toBe("It's 'quoted' é 𝄞");

    // Plain text without any HTML tags (e.g. APKG card "earn one&#x27;s living") must also decode cleanly
    const plainHex = renderAnkiCardPreviewHtml('earn one&#x27;s living', { inline: true })!;
    expect(plainHex).not.toBeNull();
    const hexNode = document.createElement('div');
    hexNode.innerHTML = plainHex;
    expect(hexNode.textContent).toBe("earn one's living");

    const plainApos = renderAnkiCardPreviewHtml('don&apos;t stop &#8212; keep going', { inline: true })!;
    const aposNode = document.createElement('div');
    aposNode.innerHTML = plainApos;
    expect(aposNode.textContent).toBe("don't stop — keep going");

    // Must not double-decode &amp;#x27;
    const doubleEncoded = renderAnkiCardPreviewHtml('literal &amp;#x27; entity', { inline: true })!;
    const doubleNode = document.createElement('div');
    doubleNode.innerHTML = doubleEncoded;
    expect(doubleNode.textContent).toBe('literal &#x27; entity');
  });

  it('returns null for plain text (zero-cost path)', () => {
    expect(renderCardPreviewMathHtml('拉格朗日中值定理的条件')).toBeNull();
    expect(renderCardPreviewMathHtml('价格 $5 到 $10')).toBeNull();
  });

  it('renders $…$ inline math and escapes the surrounding text', () => {
    const html = renderCardPreviewMathHtml("关键是选取合适的 $f$ 与 $[a,b]$，再对 $f'(\\xi)$ 放缩 <b>");
    expect(html).not.toBeNull();
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('$f$');
    expect(html).toContain('&lt;b&gt;');
    expect(html).not.toContain('<b>');
  });

  it('supports Anki \\( \\) / \\[ \\] delimiters', () => {
    const html = renderCardPreviewMathHtml('证明：\\(\\arcsin x+\\arccos x=\\frac{\\pi}{2}\\)');
    expect(html).toContain('class="katex"');
    expect(html).toContain('mfrac');
    expect(html).not.toContain('\\(');
    expect(renderCardPreviewMathHtml('\\[x^2\\]', { inline: true })).not.toContain('\\[');
  });

  it('inline mode demotes display math and collapses whitespace for one-line previews', () => {
    const html = renderCardPreviewMathHtml('结论：\n$$\\int_a^b f(x)\\,dx$$\n成立', { inline: true });
    expect(html).toContain('class="katex"');
    expect(html).not.toContain('katex-display');
    expect(html).not.toContain('\n');

    const block = renderCardPreviewMathHtml('结论：\n$$\\int_a^b f(x)\\,dx$$', { inline: false });
    expect(block).toContain('katex-display');
  });

  it('renders safe Anki HTML formatting and clean media placeholders without leaking raw filenames (U19 / S2-09 regression)', () => {
    const raw = '<b>Card #763</b>: $I_{763} = \\mathrm{tr}(A)$ <img src="qa_img_63.png"> [sound:qa_audio_01.mp3] <i>hint</i> <script>alert(1)</script>';
    const blockHtml = renderAnkiCardPreviewHtml(raw, { inline: false })!;
    expect(blockHtml).toContain('<b>Card #763</b>');
    expect(blockHtml).toContain('<i>hint</i>');
    expect(blockHtml).toContain('class="katex"');
    expect(blockHtml).toContain('[图片]');
    expect(blockHtml).toContain('[音频]');
    expect(blockHtml).not.toContain('qa_img_63.png');
    expect(blockHtml).not.toContain('qa_audio_01.mp3');
    expect(blockHtml).not.toContain('[sound:');
    expect(blockHtml).not.toContain('<img');
    expect(blockHtml).not.toContain('<script>');
    expect(blockHtml).not.toContain('&lt;script&gt;');

    const inlineHtml = renderAnkiCardPreviewHtml(raw, { inline: true })!;
    expect(inlineHtml).toContain('Card #763');
    expect(inlineHtml).not.toContain('<b>');
    expect(inlineHtml).not.toContain('qa_img_63.png');
    expect(inlineHtml).not.toContain('qa_audio_01.mp3');
    expect(inlineHtml).not.toContain('[sound:');

    // Media-only inline card falls back to clean neutral indicator (never raw filename)
    expect(renderAnkiCardPreviewHtml('<img src="qa_img_63.png">', { inline: true })).toBe('[图片]');
    expect(renderAnkiCardPreviewHtml('[sound:qa_audio_01.mp3]', { inline: true })).toBe('[音频]');
    expect(renderAnkiCardPreviewHtml('<img src="qa_img_63.png">[sound:qa_audio_01.mp3]', { inline: true })).toBe('[图片 · 音频]');

    // Pure HTML without LaTeX must NOT crash when renderLatexToHtml returns null
    const htmlOnly = renderAnkiCardPreviewHtml('<b>Amoxicillin</b><br><img src="rx.png" alt="Molecule diagram"> &lt;script&gt;x()&lt;/script&gt;', { inline: false })!;
    expect(htmlOnly).toContain('<b>Amoxicillin</b>');
    expect(htmlOnly).toContain('<br />');
    expect(htmlOnly).toContain('[图片: Molecule diagram]');
    expect(htmlOnly).not.toContain('rx.png');
    expect(htmlOnly).toContain('&lt;script&gt;');
    expect(renderAnkiCardPreviewHtml(null)).toBeNull();
  });
});

describe('CardMathText', () => {
  it('renders plain text untouched when there is no math', () => {
    const { container } = render(<CardMathText text="罗尔定理" inline />);
    expect(container.textContent).toBe('罗尔定理');
    expect(container.querySelector('.katex')).toBeNull();
  });
});

describe('LibraryCardRow preview', () => {
  const card = {
    id: 'card-1',
    front: '证明：$\\arcsin x+\\arccos x=\\frac{\\pi}{2}$',
    back: "关键是选取合适的 $f$ 与 $[a,b]$，再对 $f'(\\xi)$ 放缩",
    tags: [],
    images: [],
    fields: {},
    extra_fields: {},
    template_id: null,
    created_at: '2026-10-01T00:00:00Z',
    enqueued: false,
    suspended: false,
  } as unknown as AnkiLibraryCard;

  function renderRow(card: AnkiLibraryCard, props: Partial<LibraryCardRowProps> = {}) {
    const noop = () => {};
    return render(
      <ul>
        <LibraryCardRow
          card={card}
          busy={false}
          deleting={false}
          selected={false}
          expanded={false}
          confirmingDelete={false}
          onToggleSelect={noop}
          onToggleExpand={noop}
          onStartReview={noop}
          onEnqueue={noop}
          onToggleSuspended={noop}
          onRequestDelete={noop}
          onCancelDelete={noop}
          onConfirmDelete={noop}
          onSaveEdit={async () => true}
          onUndoReview={noop}
          onResetProgress={noop}
          onRowKeyDown={noop}
          rowRef={noop}
          {...props}
        />
      </ul>,
    );
  }

  function renderDeferredRow(front: string, props: Partial<LibraryCardRowProps> = {}) {
    const onToggleExpand = vi.fn();
    let reveal: () => void = () => {};
    const { container } = renderRow({ ...card, front }, {
      index: 99,
      rowWindow: {
        initialRows: 10,
        estimatedHeight: 114,
        observe: (_, listener) => {
          reveal = () => listener(null);
          return () => {};
        },
      },
      onToggleExpand,
      ...props,
    });
    const row = container.querySelector('li')!;
    const title = row.querySelector<HTMLElement>('.wb-fc-row-front')!;
    expect(row.querySelector('.fc-lib-row-main')).toBeNull();
    return { row, title, onToggleExpand, reveal: () => act(reveal) };
  }

  it.each(['touch', 'mouse', 'click'])('expands a deferred row exactly once on the first %s', async (input) => {
    const user = userEvent.setup();
    const { row, title, onToggleExpand } = renderDeferredRow('题目');
    if (input === 'touch') await user.pointer({ keys: '[TouchA]', target: title });
    if (input === 'mouse') await user.click(title);
    if (input === 'click') fireEvent.click(title);
    expect(onToggleExpand).toHaveBeenCalledExactlyOnceWith(card.id);
    if (input !== 'click') expect(row.querySelector('.fc-lib-row-main')).not.toBeNull();
  });

  it('keeps the activation target when a row becomes visible during a press', async () => {
    const user = userEvent.setup();
    const { title, reveal, onToggleExpand } = renderDeferredRow('题目');
    await user.pointer({ keys: '[TouchA>]', target: title });
    reveal();
    expect(onToggleExpand).not.toHaveBeenCalled();
    await user.pointer({ keys: '[/TouchA]', target: title });
    expect(onToggleExpand).toHaveBeenCalledExactlyOnceWith(card.id);
  });

  it('leaves scrolling, selection, and explicit actions independent from row activation', async () => {
    const user = userEvent.setup();
    const onToggleSelect = vi.fn();
    const { row, title, reveal, onToggleExpand } = renderDeferredRow('题目', { onToggleSelect });
    fireEvent.pointerDown(title, { pointerType: 'touch' });
    fireEvent.pointerMove(title, { pointerType: 'touch', clientY: 90 });
    fireEvent.pointerCancel(title, { pointerType: 'touch' });
    reveal();
    await user.click(row.querySelector<HTMLElement>('[role="checkbox"]')!);
    expect(onToggleSelect).toHaveBeenCalledOnce();
    expect(onToggleExpand).not.toHaveBeenCalled();
    await user.click(row.querySelector<HTMLElement>('button[aria-expanded]')!);
    expect(onToggleExpand).toHaveBeenCalledExactlyOnceWith(card.id);
  });

  it('keeps HTML and math questions readable before typesetting without exposing media or cloze answers', () => {
    const html = renderDeferredRow('<b>颜色 &amp; 光谱</b><script>hidden()</script> [sound:voice.wav] {{c1::蓝色}}');
    expect(html.title).toHaveTextContent('颜色 & 光谱');
    expect(html.title).not.toHaveTextContent(/hidden|voice|蓝色|<b>/);
    const formula = renderDeferredRow('$$x^2 + y^2 = 25$$');
    expect(formula.title).toHaveTextContent('x^2 + y^2 = 25');
    expect(formula.title).not.toHaveTextContent('$');
    expect(formula.row.querySelector('.katex')).toBeNull();
    expect(renderDeferredRow('\\(x < y\\)').title).toHaveTextContent('x < y');
    expect(renderDeferredRow('价格 $5 到 $10').title).toHaveTextContent('价格 $5 到 $10');
    const media = renderDeferredRow('<img src="figure.png"> [sound:voice.wav]');
    expect(media.title).not.toBeEmptyDOMElement();
    expect(media.title).not.toHaveTextContent(/figure|voice/);
    expect(media.row.querySelector('img, audio, iframe')).toBeNull();
  });

  it.each([
    ['$0<x<1$, 证明 $x^2>0$', '0<x<1, 证明 x^2>0'],
    ['$$x<y, z>t$$', 'x<y, z>t'],
    ['比较 x<y 和 z>t', '比较 x<y 和 z>t'],
    ['<b>数学</b>：若 $0<x<1$，则 $x^2>0$', '数学：若 0<x<1，则 x^2>0'],
    ['<em>比较</em> x<y 和 z>t &amp; a<b>c', '比较 x<y 和 z>t & a<b>c'],
    ['<b>比较</b> a<b 和 c>d', '比较 a<b 和 c>d'],
    ['<div>\\(a<b\\) 或 \\[c>d\\]</div><span hidden>答案</span>', 'a<b 或 c>d'],
  ])('preserves comparisons in the unrendered question %s', (front, expected) => {
    const { title } = renderDeferredRow(front);
    expect(title.textContent).toBe(expected);
  });

  it('parses markup only when the summary is shown and reuses it across scrolls', () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    try {
      let setHeight: (height: number | null) => void = () => {};
      const { container } = renderRow({ ...card, front: '<strong>题面</strong><span hidden>答案</span>' }, {
        index: 0,
        rowWindow: {
          initialRows: 10,
          estimatedHeight: 114,
          observe: (_, listener) => {
            setHeight = listener;
            return () => {};
          },
        },
      });
      expect(parse).not.toHaveBeenCalled();
      act(() => setHeight(114));
      expect(container.querySelector('.wb-fc-row-front')?.textContent).toBe('题面');
      expect(parse).toHaveBeenCalledOnce();
      act(() => setHeight(null));
      act(() => setHeight(114));
      expect(parse).toHaveBeenCalledOnce();
    } finally {
      parse.mockRestore();
    }
  });

  it('shows the existing footnote heading before a shared question without changing either card face', () => {
    const question = '志愿队抽查 600 次借阅记录，如何确定分母？';
    const { container } = renderRow({
      ...card, template_id: 'design-footnote',
      extra_fields: { Source: '漏报率', Question: question, Answer: '全部真实逾期借阅' },
    });
    expect(container.querySelector('.wb-fc-row-front')?.textContent).toBe(`漏报率 · ${question}`);
    expect(container.querySelector('.wb-fc-row-back')?.textContent).toBe('全部真实逾期借阅');
  });

  it('keeps cloze headings masked and omits duplicate titles and unrelated source metadata', () => {
    const { container } = renderRow({ ...card, fields: { Header: '核对{{c1::分母}}', Question: '这道题求什么？' } });
    expect(container.querySelector('.fc-lib-row-heading')?.textContent).toBe('核对[…]');
    const duplicate = renderRow({ ...card, fields: { Title: '漏报率', Question: '漏报率怎么算？' } });
    expect(duplicate.container.querySelector('.fc-lib-row-heading')).toBeNull();
    const plain = renderRow({ ...card, fields: { Source: '章节出处', Question: '何时到期？' } });
    expect(plain.container.querySelector('.wb-fc-row-front')?.textContent).toBe('何时到期？');
  });

  it('renders KaTeX in the front/back previews instead of raw TeX', () => {
    const { container } = renderRow(card);
    const front = container.querySelector('.wb-fc-row-front')!;
    const back = container.querySelector('.wb-fc-row-back')!;
    expect(front.querySelector('.katex')).not.toBeNull();
    expect(back.querySelectorAll('.katex').length).toBe(3);
    // 可见文本里不再有 TeX 源码（KaTeX 的 MathML annotation 除外）
    const visible = (el: Element) => {
      const clone = el.cloneNode(true) as Element;
      clone.querySelectorAll('.katex-mathml').forEach((node) => node.remove());
      return clone.textContent ?? '';
    };
    expect(visible(front)).not.toContain('\\frac');
    expect(visible(back)).not.toContain('$');
  });
});

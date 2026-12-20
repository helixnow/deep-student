import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { cardHtmlNeedsKatex, renderCardFaceLatexHtml, renderCardTemplateMath } from '../cardFaceLatex';
import { TemplateRenderService } from '@/services/templateRenderService';
import type { AnkiCard, CustomAnkiTemplate } from '@/types';

/** 用户报告的原文：背面 {{Expl}} 中的 $AB$、$x$ 原样露出 */
const REPORTED = '几何意义：连续曲线弧 $AB$ 除端点外处处有不垂直于 $x$ 轴的切线';

const countMath = (html: string) => (html.match(/<math\b/g) ?? []).length;
/** 去掉 KaTeX 的 <annotation>（内含 TeX 源码）后检查是否还有裸 $ */
const visibleText = (html: string) =>
  html.replace(/<annotation[\s\S]*?<\/annotation>/g, '').replace(/<[^>]+>/g, '');

describe('renderCardFaceLatexHtml：$...$ 行内公式', () => {
  it('渲染不含 LaTeX 特征字符的行内公式（紧邻中文与中文标点）', () => {
    const html = renderCardFaceLatexHtml(REPORTED, 'mathml');
    expect(html).not.toBeNull();
    expect(countMath(html!)).toBe(2);
    expect(visibleText(html!)).not.toContain('$');
    expect(visibleText(html!)).toContain('几何意义：连续曲线弧');
  });

  it.each([
    ['弧$AB$，', 1],
    ['（$x$）', 1],
    ['且 $f(a)=f(b)$。', 1],
    ['存在 $\\xi\\in(a,b)$ 使 $f\'(\\xi)=0$', 2],
    ['$ \\alpha $ 与 $\\beta$', 2],
  ])('%s → %i 个公式', (text, expected) => {
    const html = renderCardFaceLatexHtml(text, 'mathml');
    expect(countMath(html ?? '')).toBe(expected);
    expect(visibleText(html ?? '')).not.toContain('$');
  });

  it.each([
    '售价 $5 和 $10',
    '区间 $5-$10 不等',
    'US$5，优惠后 US$3',
    '转义的 \\$x\\$ 不是公式',
    '$ x $ 两侧留空的非 LaTeX 内容不是公式',
  ])('货币/转义写法不误判：%s', (text) => {
    expect(renderCardFaceLatexHtml(text, 'mathml')).toBeNull();
  });

  it('货币与公式混排时只渲染公式', () => {
    const html = renderCardFaceLatexHtml('花了 $5 买书，求 $x^2$ 的导数', 'mathml');
    expect(countMath(html!)).toBe(1);
    expect(visibleText(html!)).toContain('花了 $5 买书');
  });

  it('保留裸百分数及其后的运算，原有转义、普通正文、标签属性和代码保持原样', () => {
    const html = renderCardTemplateMath(
      '<p title="30%">漏报率 $15/50=0.30=30%$，正文 30%。</p>'
      + '<code>$30%$</code>\\[30%+32.5\\%=62.5%\\]', 'mathml',
    );
    expect(visibleText(html)).toBe('漏报率 15/50=0.30=30%，正文 30%。$30%$30%+32.5%=62.5%');
    expect(html).toContain('<p title="30%">');
    expect(html).toContain('<code>$30%$</code>');
  });

  it('其余定界符紧邻中文标点同样渲染', () => {
    const html = renderCardFaceLatexHtml('函数\\(f(x)\\)，积分$$\\int_0^1 f$$。及\\[a=b\\]！', 'mathml');
    expect(countMath(html!)).toBe(3);
    expect(visibleText(html!)).not.toMatch(/\\[()[\]]|\$/);
    expect(html!.startsWith('函数<span class="katex">')).toBe(true);
    expect(html!.endsWith('！')).toBe(true);
  });
});

describe('renderCardTemplateMath：模板 HTML', () => {
  it('只加粗正文和公式，保留代码、连续幂运算、转义星号和属性', () => {
    const html = renderCardTemplateMath(
      '<p title="**属性**">分母是**全部有问题的书**，漏检率为**$20/200$**。</p>'
      + '<p>`a**b**c + $x$` 与 x**2**3，\\**原文**</p>'
      + '<pre>**代码**</pre><code>**示例**</code>'
      + '<p>**&lt;b&gt;文本&lt;/b&gt;**</p>',
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect(root.querySelector('p')?.title).toBe('**属性**');
    expect(root.querySelectorAll('strong')).toHaveLength(3);
    expect(root.querySelector('strong')?.textContent).toBe('全部有问题的书');
    expect(root.querySelectorAll('strong math')).toHaveLength(1);
    expect(root.querySelector('p code')?.textContent).toBe('a**b**c + $x$');
    expect(root.textContent).toContain('x**2**3，\\**原文**');
    expect(root.textContent).toContain('**代码****示例**');
    expect(root.textContent).toContain('<b>文本</b>');
    expect(root.querySelector('b')).toBeNull();
  });

  it('保留 design-footnote 中紧挨变量的小于号、题目后半句和脚注', () => {
    const html = renderCardTemplateMath(
      '<div>拉格朗日中值公式对 $b<a$ 的情形是否成立？<sup>1</sup></div>',
    );
    expect(countMath(html)).toBe(1);
    expect(html).toContain('<annotation encoding="application/x-tex">b&lt;a</annotation>');
    expect(html).toContain(' 的情形是否成立？<sup>1</sup>');
  });

  it('不重复转义实体，保留链接、属性及填空模板的 HTML', () => {
    const html = renderCardTemplateMath(
      '<a href="/notes?a=1&amp;b=2" title="$x$">\\(0<x<y\\)</a>'
      + '<p>$$b&lt;a$$，\\[x<y\\]</p>'
      + '$<span class="cloze-revealed">b<a</span>$',
      'mathml',
    );
    expect(countMath(html)).toBe(4);
    expect(html).toContain('<a href="/notes?a=1&amp;b=2" title="$x$"><span class="katex">');
    expect(html).toContain('<span class="cloze-revealed"><span class="katex">');
    expect(html).not.toContain('&amp;lt;');
  });

  it('金额不与链接属性内的 $ 配对，链接正文的公式正常渲染', () => {
    const html = renderCardTemplateMath('售价 $5<a href="/note" title="$x$">条件 $x<y$</a>');
    expect(html).toContain('售价 $5<a href="/note" title="$x$">条件 ');
    expect(countMath(html)).toBe(1);
  });

  it('保留比较式中形似 HTML 标签的单字母，并保持代码和成对标签原样', () => {
    const html = renderCardTemplateMath(
      '<p>$x<y>z$、$$a<b>c$$、\\(u<i>v\\)、\\[u<a>v\\]</p>'
      + '<p>$<span class="cloze-revealed">x<y>z</span>$</p>'
      + '<i>斜体</i><b>粗体</b><a href="/a">链接</a>'
      + '<code>$x<y>z$</code><pre>$$a<b>c$$</pre>',
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect([...root.querySelectorAll('annotation')].map((node) => node.textContent))
      .toEqual(['x<y>z', 'a<b>c', 'u<i>v', 'u<a>v', 'x<y>z']);
    expect(root.querySelector('.cloze-revealed math')).not.toBeNull();
    expect(root.querySelector('i')?.textContent).toBe('斜体');
    expect(root.querySelector('b')?.textContent).toBe('粗体');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/a');
    expect(root.querySelector('code')?.textContent).toBe('$x<y>z$');
    expect(root.querySelector('pre')?.textContent).toBe('$$a<b>c$$');
  });

  it.each(['i', 'b', 'a'])('不把填空答案中配对的 %s 标签读成比较式', (tag) => {
    const html = renderCardTemplateMath(
      `$<span class="cloze-revealed">x<${tag}>y</${tag}></span>$`,
    );
    expect(html).toContain('<annotation encoding="application/x-tex">xy</annotation>');
  });

  it('保留连续比较、多字母项与跨行区块，填空答案和代码不丢变量', () => {
    const html = renderCardTemplateMath(
      '<p>$0<x<y>z>1$、$a<mn>b$、$a<b>c<d>e$、$$a<mn>\nb$$</p>'
      + '<p>$<span class="cloze-revealed">a<mn>b</span>$</p>'
      + '<code>$a<mn>b$</code><pre>$$a<b>c<d>e$$</pre>',
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect([...root.querySelectorAll('annotation')].map((node) => node.textContent))
      .toEqual(['0<x<y>z>1', 'a<mn>b', 'a<b>c<d>e', 'a<mn>\nb', 'a<mn>b']);
    expect(root.querySelector('.cloze-revealed math')).not.toBeNull();
    expect(root.querySelector('code')?.textContent).toBe('$a<mn>b$');
    expect(root.querySelector('pre')?.textContent).toBe('$$a<b>c<d>e$$');
  });

  it.each([
    '<div>$1<b>some<i>USD$</i></b></div>',
    '<p>$a<br>b$</p>',
    '<p>$x<img>y$</p>',
    'a<script>const text="$a<mn>b$";</script>',
  ])('保持 HTML 原样 %s', (html) => {
    expect(renderCardTemplateMath(html)).toBe(html);
  });

  it('公式 div 与说明 p 中的公式一并渲染，属性与代码不动', () => {
    const html = renderCardTemplateMath(
      `<div class="arch-formula">$f'(\\xi)=0$</div>`
      + `<p style="font-size:0.9rem; color:#dbeafe;" title="$x$">${REPORTED}</p>`
      + '<code>$y$</code>',
    );
    expect(countMath(html)).toBe(3);
    expect(html).toContain('title="$x$"');
    expect(html).toContain('<code>$y$</code>');
    expect(html).toContain('style="font-size:0.9rem; color:#dbeafe;"');
  });

  it('默认输出 htmlAndMathml：标识符由 KaTeX 字体排版，不只靠设备 MathML（#461）', () => {
    const html = renderCardTemplateMath('<p>$V=\\dfrac{q}{4\\pi\\varepsilon_0 R}$</p>');
    expect(html).toContain('class="katex-html"');
    expect(html).toMatch(/class="mord mathnormal"[^>]*>V</);
    expect(html).toMatch(/class="mord mathnormal"[^>]*>π</);
    expect(countMath(html)).toBe(1);
  });

  it('样式未就绪时可显式退回纯 MathML', () => {
    const html = renderCardTemplateMath('<p>$x$</p>', 'mathml');
    expect(html).not.toContain('katex-html');
    expect(countMath(html)).toBe(1);
  });
});

describe('cardHtmlNeedsKatex', () => {
  it.each([
    ['<p>$x$</p>', true],
    ['<p>\\(a\\)</p>', true],
    ['<span class="katex">…</span>', true],
    ['<p>售价 $5 和 $10</p>', false],
    ['<p>纯文本</p>', false],
    ['', false],
  ])('%s → %s', (html, expected) => {
    expect(cardHtmlNeedsKatex(html)).toBe(expected);
  });
});

describe('design-architect：正反面公式渲染一致', () => {
  const raw = (JSON.parse(
    readFileSync(path.resolve(__dirname, '../../../../data/anki/builtin-templates.json'), 'utf8'),
  ) as Array<Record<string, string>>).find((t) => t.id === 'design-architect')!;
  const template = { ...raw, fields: JSON.parse(raw.fields_json) } as unknown as CustomAnkiTemplate;
  const card = {
    front: '',
    back: '',
    text: '',
    tags: [],
    fields: {
      ID: '问题索引_02',
      Question: '拉格朗日中值定理的几何意义？',
      Formula: "$f'(\\xi) = \\frac{f(b)-f(a)}{b-a}$",
      Expl: REPORTED,
    },
  } as unknown as AnkiCard;

  it.each(['front', 'back'] as const)('%s 面 {{Expl}} 中的 $AB$、$x$ 已渲染', (side) => {
    const rendered = TemplateRenderService.renderCardDetailed(card, template)[side];
    const html = renderCardTemplateMath(rendered.html);
    // Formula 1 个 + Expl 2 个
    expect(countMath(html)).toBe(3);
    expect(visibleText(html)).not.toMatch(/\$[^$]+\$/);
  });
});

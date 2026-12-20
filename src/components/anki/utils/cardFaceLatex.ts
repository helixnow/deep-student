/**
 * 卡面纯文本回退视图的 LaTeX 渲染（KaTeX，已是项目依赖）。
 *
 * 支持 Anki/MathJax 常用定界符：
 * - \( ... \)（inline）与 \[ ... \]（display）
 * - $$...$$（display）与 $...$（inline，命中规则见 LATEX_SEGMENT_REGEX 注释）
 *
 * 模板卡面（隔离 iframe）同样输出 htmlAndMathml，KaTeX 样式与 data: 字体由
 * katexSandboxCss.ts 注入卡面文档；样式未就绪时才临时退回纯 MathML。
 * 不能长期只出 MathML：字形取自设备数学字体，部分 Android WebView 上标识符整段消失（#461）。
 */
import katex from 'katex';
import 'katex/contrib/mhchem';
import { ensureKatexStyles } from '@/utils/lazyStyles';

const KATEX_OPTIONS: katex.KatexOptions = {
  throwOnError: false,
  strict: false,
  trust: false,
};

/**
 * 分支：
 * 1. \[ ... \] display
 * 2. \( ... \) inline
 * 3. $$...$$ display
 * 4. $...$ inline：开 $ 前非 \ 转义，且满足其一——
 *    a. 内容含 \、^、_、{ 等 LaTeX 特征字符（允许首尾空格，如 `$ \alpha $`）；
 *    b. pandoc / remark-math 规则：开 $ 后紧跟非空白，闭 $ 前为非空白且非 \，
 *       闭 $ 后不紧跟数字。`$AB$`、`$x$`、`$f(a)=f(b)$` 这类不含特征字符的
 *       常见行内公式靠它命中——曾只有 a 分支，AI 生成卡片里的「弧 $AB$」
 *       「$x$ 轴」原样露出 $，同卡含 \frac 的公式却正常渲染。
 *       货币写法不会误中：`$5 和 $10` 闭 $ 前是空白，`$5-$10` 闭 $ 后紧跟数字。
 */
const LATEX_SEGMENT_REGEX =
  /(\\\[[\s\S]+?\\\])|(\\\([\s\S]+?\\\))|(\$\$[\s\S]+?\$\$)|(?<!\\)\$(?!\$)(?:([^$\n]*?[\\^_{][^$\n]*?)(?<!\\)\$|(?=[^\s$])([^$\n]*?[^\s$\\])\$(?!\d))/g;

// 只识别正文中的加粗和代码，不解析链接或 HTML。公式和代码先整体匹配，
// 避免将内部的 ** 当成排版符号；保留 x**2**3 这类连续幂运算。
const INLINE_CODE_RE = /(?<![\\`])(?<fence>`+)(?!`)(?<code>[\s\S]+?)(?<!`)\k<fence>(?!`)/;
const STRONG_RE = /(?<![\\*\w])\*\*(?![\s*])(?<strong>(?:[^*`\n]|\*(?!\*))+?)(?<![\s*\\])\*\*(?!\*)/;
const CARD_TEXT_RE = new RegExp(
  [LATEX_SEGMENT_REGEX, INLINE_CODE_RE, STRONG_RE].map((pattern) => pattern.source).join('|'),
  'g',
);

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 输入仅为纯文本。非公式部分始终转义，未命中任何格式时沿用纯文本路径。 */
export function renderCardInlineHtml(
  text: string,
  renderMath: (value: string) => string | null,
): string | null {
  if (!text.includes('**') && !text.includes('`')) return renderMath(text);
  const render = (value: string) => renderMath(value) ?? escapeHtml(value);
  let result = '';
  let start = 0;
  for (const match of text.matchAll(CARD_TEXT_RE)) {
    const { code, strong } = match.groups ?? {};
    if (!code && !strong) continue; // 公式交给原渲染器处理
    result += render(text.slice(start, match.index));
    result += code ? `<code>${escapeHtml(code)}</code>` : `<strong>${render(strong)}</strong>`;
    start = match.index! + match[0].length;
  }
  return start ? result + render(text.slice(start)) : renderMath(text);
}

export type CardFaceMathOutput = 'htmlAndMathml' | 'mathml';

function renderSegment(latex: string, displayMode: boolean, output: CardFaceMathOutput): string {
  try {
    // KaTeX 将裸 % 到行尾当作注释。只转义公式内数字后的百分号，保留已有的 \%。
    const source = latex.replace(/(\d[ \t]*)%/g, '$1\\%');
    const rendered = katex.renderToString(source, { ...KATEX_OPTIONS, displayMode, output });
    if (output === 'mathml') {
      // DOMPurify strips <semantics>/<annotation> tags while keeping their inner text,
      // which would leak raw TeX source beside MathML in sandbox iframes.
      return rendered
        .replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/gi, '')
        .replace(/<\/?semantics\b[^>]*>/gi, '');
    }
    return rendered;
  } catch {
    return `<span class="katex-error">${escapeHtml(latex)}</span>`;
  }
}

export function renderCardLatexText(text: string, output: CardFaceMathOutput = 'htmlAndMathml'): string | null {
  if (!text) return null;
  const regex = new RegExp(LATEX_SEGMENT_REGEX.source, LATEX_SEGMENT_REGEX.flags);

  let result = '';
  let lastIndex = 0;
  let matched = false;

  for (const match of text.matchAll(regex)) {
    const full = match[0];
    const start = match.index!;
    matched = true;
    if (start > lastIndex) {
      result += escapeHtml(text.slice(lastIndex, start));
    }
    if (match[1]) {
      result += renderSegment(match[1].slice(2, -2).trim(), true, output);
    } else if (match[2]) {
      result += renderSegment(match[2].slice(2, -2).trim(), false, output);
    } else if (match[3]) {
      result += renderSegment(match[3].slice(2, -2).trim(), true, output);
    } else {
      const inline = (match[4] ?? match[5] ?? full.replace(/^\$|\$$/g, '')).trim();
      result += renderSegment(inline, false, output);
    }
    lastIndex = start + full.length;
  }

  if (!matched) return null;
  if (lastIndex < text.length) {
    result += escapeHtml(text.slice(lastIndex));
  }
  return result;
}

/**
 * 将含 LaTeX 的纯文本渲染为 HTML（非公式部分做 HTML 转义）。
 * 文本不含任何 LaTeX 定界符时返回 null（调用方直接用纯文本，零成本）。
 * 返回非 null 且输出含 HTML 时已自动触发宿主文档的 KaTeX 样式懒加载。
 */
export function renderCardFaceLatexHtml(text: string, output: CardFaceMathOutput = 'htmlAndMathml'): string | null {
  const result = renderCardLatexText(text, output);
  if (result != null && output === 'htmlAndMathml') ensureKatexStyles();
  return result;
}

/**
 * 卡面 HTML 是否需要 KaTeX 样式：含公式定界符，或模板/字段里已有 KaTeX 产物。
 * 粗判即可（属性里的 $x$ 也算），误判只多注入一份样式。
 */
export function cardHtmlNeedsKatex(html: string): boolean {
  if (!html) return false;
  if (/class=["'][^"']*\bkatex\b/.test(html)) return true;
  return new RegExp(LATEX_SEGMENT_REGEX.source).test(html);
}

// 浏览器会把 $b<a$ 解析为 <a$ ...> 并吞掉后文，必须在 innerHTML 前保护小于号。
// 先隔开完整标签，避免金钱符号与链接属性或另一节点里的 $ 配成公式。
// $x<y>z$ 中的 <y> 不是标签。只在相邻操作数之后能直接读到公式或填空边界时保留，
// 成对的 x<i>y</i>、x<b>y</b> 等仍按原 HTML 分段。
const MIDDLE_VARIABLE = /(?<=[\w)}])<[a-z]>(?=[\w(\\{][^<]*(?:\$|\\[)\]]|<\/span>))/;
const HTML_TAG = /<\/?[a-z][\w:-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/;
const COMPARISON_TERM = /(?<=[\w)}])<([a-z]+)>(?=\s*[\w(\\{])/;
const CARD_HTML_TOKENS = new RegExp(
  `(?!${MIDDLE_VARIABLE.source})(?:${COMPARISON_TERM.source}|${HTML_TAG.source})`, 'gi',
);

function escapeMathComparisons(html: string): string {
  if (!html.includes('<')) return html;
  const closingTags = new Set(html.toLowerCase().match(/<\/[a-z]+>/g));
  const parts: string[] = [];
  let start = 0;
  for (const match of html.matchAll(CARD_HTML_TOKENS)) {
    const [tag, name] = match;
    // 连续比较与 mn 等多字母项留在同一段。配对标签、br、img 等 HTML 元素仍然分段。
    if (name && !closingTags.has(`</${name.toLowerCase()}>`)
        && (name.length === 1 || document.createElement(name) instanceof HTMLUnknownElement)) {
      continue;
    }
    parts.push(html.slice(start, match.index), tag);
    start = match.index! + tag.length;
  }
  parts.push(html.slice(start));
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i];
    if (!text.includes('<')) continue;
    const tag = parts[i - 1] ?? '';
    if (/^<(?:script|style)\b/i.test(tag)) continue;
    // 整条公式被挖空时，定界符在 cloze-revealed 元素的两侧。
    parts[i] = tag.includes('cloze-revealed')
      ? text.replace(/</g, '&lt;')
      : text.replace(LATEX_SEGMENT_REGEX, (formula) => formula.replace(/</g, '&lt;'));
  }
  return parts.join('');
}

/**
 * Render text nodes only: attributes, code samples and existing math stay intact.
 * 结果放进卡面 iframe，宿主样式在那里不可见，故不触发宿主的 ensureKatexStyles；
 * htmlAndMathml 输出须配合 KATEX_SANDBOX_CSS（katexSandboxCss.ts）一起注入卡面文档。
 */
export function renderCardTemplateMath(html: string, output: CardFaceMathOutput = 'htmlAndMathml'): string {
  const template = document.createElement('template');
  template.innerHTML = escapeMathComparisons(html);

  // Handle `$<span class="cloze-revealed">...</span>$` produced when a cloze wraps an entire formula.
  template.content.querySelectorAll('span.cloze-revealed').forEach((span) => {
    const prev = span.previousSibling;
    const next = span.nextSibling;
    if (prev?.nodeType === Node.TEXT_NODE && next?.nodeType === Node.TEXT_NODE) {
      const prevText = prev.textContent ?? '';
      const nextText = next.textContent ?? '';
      const inner = (span.textContent ?? '').trim();
      if (
        inner
        && !inner.includes('$')
        && /(?<!\\)\$$/.test(prevText)
        && /^\$(?!\$)/.test(nextText)
        && !span.querySelector('.katex, math')
      ) {
        prev.textContent = prevText.slice(0, -1);
        next.textContent = nextText.slice(1);
        span.innerHTML = renderSegment(inner, false, output);
      }
    }
  });

  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const replacements: Array<{ node: Node; html: string }> = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest('script, style, pre, code, textarea, math, .katex')) continue;
    const rendered = renderCardInlineHtml(node.textContent ?? '', (value) => renderCardLatexText(value, output));
    if (rendered) replacements.push({ node, html: rendered });
  }
  for (const replacement of replacements) {
    const fragment = document.createElement('template');
    fragment.innerHTML = replacement.html;
    replacement.node.parentNode?.replaceChild(fragment.content, replacement.node);
  }
  return template.innerHTML;
}

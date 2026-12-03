import { ExternalHyperlink, Math as DocxMath, MathRun, TextRun, type IRunOptions } from 'docx';
import { latexToMath } from 'docx/math';
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';

// TeX normally uses Latin lookalikes for these uppercase letters.
const greekAliases = new Map(Object.entries({
  Alpha: 'Α', Beta: 'Β', Epsilon: 'Ε', Zeta: 'Ζ', Eta: 'Η', Iota: 'Ι',
  Kappa: 'Κ', Mu: 'Μ', Nu: 'Ν', Omicron: 'Ο', Rho: 'Ρ', Tau: 'Τ', Chi: 'Χ',
}));

export function latexToDocxMath(latex: string): DocxMath {
  // Word's document XML must remain readable even when a formula falls back to literal text.
  // eslint-disable-next-line no-control-regex -- XML 1.0 character range
  const xmlSafe = latex.replace(/[^\u0009\u000a\u000d\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');
  try {
    const normalized = xmlSafe.replace(/\\(?:([A-Za-z]+)|[^])/gu, (command, name: string | undefined) => {
      if (name === 'operatorname') return '\\text';
      return name === undefined ? command : greekAliases.get(name) ?? command;
    });
    // Keep matrices, accents, binomials and limit annotations as native Office Math.
    return new DocxMath({ children: latexToMath(normalized) });
  } catch {
    return new DocxMath({ children: [new MathRun(xmlSafe)] });
  }
}

interface InlineLink {
  end: number;
  label: string;
  target: string;
}

function paragraphLinks(value: string): Map<number, InlineLink> {
  const links = new Map<number, InlineLink>();
  if (!value.includes('](')) return links;
  function visit(node: Nodes): void {
    if (node.type === 'link') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const labelEnd = node.children.at(-1)?.position?.end.offset;
      if (start === undefined || end === undefined || labelEnd === undefined || value[start] !== '[') return;
      // Require an explicit web authority before the URL parser can normalize the input.
      if (!/^https?:\/\/[^/\\?#\s]/iu.test(node.url) || !URL.canParse(node.url)) return;
      const target = new URL(node.url).href;
      const label = value.slice(start + 1, labelEnd);
      links.set(start, { end, label, target });
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  }
  visit(fromMarkdown(value));
  return links;
}

type RichChild = TextRun | DocxMath | ExternalHyperlink;

export function buildRichParagraphChildren(value: string, runOptions: IRunOptions): RichChild[] {
  const links = paragraphLinks(value);
  const spans: Array<{ start: number; end: number; child: RichChild }> = [];
  let openerStart = 0;
  let openerWidth = 0;
  let spansBeforeOpener = 0;
  // A backslash consumes the next character, including a dollar or another backslash.
  const tokens = /\\[\s\S]|\$+|\r?\n|\[/gu;
  let token;
  while ((token = tokens.exec(value)) !== null) {
    const delimiter = token[0];
    if (delimiter === '[') {
      const link = links.get(token.index);
      if (link) {
        spans.push({ start: token.index, end: link.end, child: new ExternalHyperlink({
          link: link.target,
          children: buildRichParagraphChildren(link.label, { ...runOptions, style: 'Hyperlink' }),
        }) });
        tokens.lastIndex = link.end;
      }
      continue;
    }
    if (delimiter.startsWith('\\')) continue;
    if (delimiter.endsWith('\n')) {
      if (openerWidth === 1) openerWidth = 0;
      continue;
    }
    const width = delimiter.length;
    if (width > 2) continue;
    const start = token.index;
    const end = start + width;
    const after = value.charAt(end);
    const closesInline = /\S/u.test(value.charAt(start - 1)) && !/\d/u.test(after);
    if (openerWidth === width && (width === 2 || closesInline)) {
      const latex = value.slice(openerStart + openerWidth, start);
      if (latex.trim() !== '') {
        // Markdown-looking text inside a complete equation belongs to LaTeX.
        spans.length = spansBeforeOpener;
        spans.push({ start: openerStart, end, child: latexToDocxMath(latex) });
        openerWidth = 0;
        continue;
      }
    }
    if (openerWidth === 2) continue;
    spansBeforeOpener = spans.length;
    openerStart = start;
    openerWidth = width === 2 || /\S/u.test(after) ? width : 0;
  }
  const children: RichChild[] = [];
  let textStart = 0;
  for (const span of spans) {
    if (textStart < span.start) children.push(new TextRun({ text: value.slice(textStart, span.start), ...runOptions }));
    children.push(span.child);
    textStart = span.end;
  }
  if (textStart < value.length || children.length === 0) {
    children.push(new TextRun({ text: value.slice(textStart), ...runOptions }));
  }
  return children;
}

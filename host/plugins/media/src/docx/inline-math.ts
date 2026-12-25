/**
 * Inline rich-text runs, fallback markdown link/math parsing, and LaTeX-to-OMML
 * conversion for v2 DOCX paragraphs and table cells.
 */
import {
  ExternalHyperlink, Math as DocxMath, MathRun, Paragraph, UnderlineType,
  type IParagraphOptions, type IRunOptions,
} from 'docx';
import { latexToMath } from 'docx/math';
import { asObject, field, sanitizeXml10Text, strField, type JsonObject, type RichChild } from './spec-utils.ts';
import { atLeastSpacing, BODY_FONT, clearShading, CODE_FONT, safeTextRun } from './styles.ts';

// TeX uppercase Greek lookalikes normalized for docx/math OMML generation.
const GREEK_ALIASES = new Map(Object.entries({
  Alpha: 'Α', Beta: 'Β', Epsilon: 'Ε', Zeta: 'Ζ', Eta: 'Η', Iota: 'Ι',
  Kappa: 'Κ', Mu: 'Μ', Nu: 'Ν', Omicron: 'Ο', Rho: 'Ρ', Tau: 'Τ', Chi: 'Χ',
}));

const LINK_STYLE = { color: '1D4ED8', underline: { type: UnderlineType.SINGLE, color: '1D4ED8' } } as const;

export function latexToOmMl(latex: string): DocxMath {
  const xmlSafe = sanitizeXml10Text(latex);
  try {
    const normalized = xmlSafe.replace(/\\(?:([A-Za-z]+)|[^])/gu, (command, name: string | undefined) => {
      if (name === 'operatorname') return '\\text';
      return name === undefined ? command : GREEK_ALIASES.get(name) ?? command;
    });
    return new DocxMath({ children: latexToMath(normalized) });
  } catch {
    return new DocxMath({ children: [new MathRun(xmlSafe)] });
  }
}

function buildExternalHyperlink(href: string, runOpts: IRunOptions): ExternalHyperlink {
  return new ExternalHyperlink({
    link: href,
    children: [safeTextRun({ ...runOpts, ...LINK_STYLE, style: 'Hyperlink' })],
  });
}

/** Parse inline `$...$` / `$$...$$` and `[label](https://...)` when a block has plain `text` without `runs`. */
export function buildFallbackInlineChildren(value: string, baseRun: IRunOptions): RichChild[] {
  if (value === '') return [safeTextRun({ text: '', ...baseRun })];
  const children: RichChild[] = [];
  const pattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\$\$([\s\S]+?)\$\$|\$([^\n$]+?)\$/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match.index > cursor) {
      children.push(safeTextRun({ text: value.slice(cursor, match.index), font: BODY_FONT, ...baseRun }));
    }
    if (match[1] !== undefined && match[2] !== undefined && URL.canParse(match[2])) {
      children.push(buildExternalHyperlink(new URL(match[2]).href, { text: match[1], font: BODY_FONT, ...baseRun }));
    } else {
      const latex = (match[3] ?? match[4] ?? '').trim();
      children.push(latex !== '' ? latexToOmMl(latex) : safeTextRun({ text: match[0], font: BODY_FONT, ...baseRun }));
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < value.length || children.length === 0) {
    children.push(safeTextRun({ text: value.slice(cursor), font: BODY_FONT, ...baseRun }));
  }
  return children;
}

export function buildRunsChildren(runs: unknown[], baseRun: IRunOptions): RichChild[] {
  const out: RichChild[] = [];
  const baseSize = typeof baseRun.size === 'number' ? baseRun.size : 22;

  for (const rawRun of runs) {
    const run = asObject(rawRun);
    if (run === null) continue;
    if (run.break === true) { out.push(safeTextRun({ break: 1 })); continue; }
    const text = strField(run, 'text');
    if (run.math === true) { if (text.trim() !== '') out.push(latexToOmMl(text)); continue; }

    const isCode = run.code === true;
    const isHighlight = run.highlight === true;
    const wikilink = strField(run, 'wikilink');
    const link = strField(run, 'link');
    const runOpts: IRunOptions = {
      font: isCode ? CODE_FONT : BODY_FONT,
      ...baseRun,
      text,
      size: isCode ? Math.max(18, baseSize - 2) : baseSize,
      bold: baseRun.bold === true || run.bold === true,
      italics: baseRun.italics === true || run.italic === true,
      strike: run.strike === true,
      ...(isHighlight
        ? { shading: clearShading('FEF08A') }
        : isCode
          ? { shading: clearShading('F4F4F5'), color: '18181B' }
          : {}),
      ...(wikilink !== '' ? LINK_STYLE : {}),
    };

    if (link !== '' && /^https?:\/\//iu.test(link) && URL.canParse(link)) {
      out.push(buildExternalHyperlink(new URL(link).href, runOpts));
    } else {
      out.push(safeTextRun(runOpts));
    }
  }
  return out.length > 0 ? out : [safeTextRun({ text: '', font: BODY_FONT, ...baseRun })];
}

export function renderRichParagraph(
  blockOrCell: JsonObject,
  baseRun: IRunOptions = {},
  paraOpts: IParagraphOptions = {},
): Paragraph {
  const runs = field(blockOrCell, 'runs');
  const children = Array.isArray(runs) && runs.length > 0
    ? buildRunsChildren(runs, baseRun)
    : buildFallbackInlineChildren(strField(blockOrCell, 'text'), baseRun);
  return new Paragraph({ spacing: atLeastSpacing(340, 120), ...paraOpts, children });
}

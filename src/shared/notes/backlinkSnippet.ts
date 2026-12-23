import { visibleNoteUnderscores } from '../../../contracts/markdown-code';

export interface ContextSnippet {
  before: string;
  match: string;
  after: string;
  truncatedStart: boolean;
  truncatedEnd: boolean;
}

// Summaries are plain text, never an HTML or math-rendering surface. Preserve
// simple expressions; omit complex TeX rather than guessing its meaning.
const mathText: Readonly<Record<string, string>> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', theta: 'θ', lambda: 'λ', pi: 'π',
  sigma: 'σ', mu: 'μ', omega: 'ω', times: '×', cdot: '·', pm: '±', infty: '∞',
  leq: '≤', geq: '≥', neq: '≠', in: '∈', to: '→', approx: '≈',
};

function summarizeMath(formula: string): string {
  const text = formula.trim()
    .replace(/\\(?:boldsymbol|mathbf|mathrm|mathit|text)\{([^{}]*)\}/g, '$1')
    .replace(/\\([A-Za-z]+)/g, (original: string, command: string) => (
      Object.hasOwn(mathText, command) ? mathText[command] : original
    ));
  return /[\\{}]/.test(text) || text.length > 48 ? '…' : text;
}

function cleanSnippetContext(
  raw: string,
  resolveTarget?: (target: string) => string | undefined,
): string {
  return visibleNoteUnderscores(raw)
    .replace(/<!--\s*ds:block-id=[A-Za-z0-9_-]+\s*-->/g, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, formula: string) => summarizeMath(formula))
    .replace(/(?<!\\)\$(?!\s)([^$\n]*?\S)\$(?!\d)/g, (_, formula: string) => summarizeMath(formula))
    .replace(/^[ \t]*(?:>[ \t]*)*(?:[-+*][ \t]+|\d+[.)][ \t]+)?\[[ xX]\][ \t]+/gm, ' ')
    .replace(/^\s*(?:>{1,3}\s+|[-+*]\s+|\d+[.)]\s+)/gm, ' ')
    .replace(/!?(?:\[([^\]\n]*)\])\((?:https?:\/\/|attachment:|ds-block:\/\/)[^)\n]*\)/gi, '$1')
    .replace(/(\*\*|__|~~|==)(?!\s)([^\n]*?\S)\1/g, '$2')
    .replace(/\*\*|`+/g, '')
    .replace(/(?:^|\n)\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*(?::?-{3,}:?\s*)?(?=\n|$)/g, ' ')
    .replace(/\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/g, ' ')
    .replace(/(?:^|\n)\s*#{1,6}\s+/g, ' ')
    .replace(/\[([^\]\n]+)\]\(note:\/\/([^)\s]+)\)/g, (_, label: string, noteId: string) => (
      label.trim() || resolveTarget?.(noteId.trim()) || noteId.trim()
    ))
    .replace(/\[\[([^\]\n]+)\]\]/g, (full: string, inner: string) => {
      const pipeIdx = inner.indexOf('|');
      const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
      const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
      if (alias) return alias;
      const hashIdx = rawTarget.indexOf('#');
      const baseTarget = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
      const heading = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : '';
      if (!baseTarget) return full;
      const resolved = resolveTarget?.(baseTarget);
      if (resolved) {
        return heading ? `${resolved}#${heading}` : resolved;
      }
      return rawTarget;
    })
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ');
}

/** Extract ~radius chars around a wiki-link occurrence for backlink context. */
export function extractContextSnippet(
  content: string,
  start: number,
  end: number,
  radius: number,
  resolveTarget?: (target: string) => string | undefined,
  beforeRadius = radius,
): ContextSnippet | null {
  if (!content || start < 0 || end <= start || start >= content.length) return null;
  const safeEnd = Math.min(end, content.length);
  // A short bounded lookaround avoids slicing a URL, formula, or wiki link
  // in half. Only shorten display text; navigation keeps raw source offsets.
  const lookaround = 160;
  const sliceStart = Math.max(0, start - beforeRadius - lookaround);
  const sliceEnd = Math.min(content.length, safeEnd + radius + lookaround);
  const before = Array.from(cleanSnippetContext(content.slice(sliceStart, start), resolveTarget));
  const after = Array.from(cleanSnippetContext(content.slice(safeEnd, sliceEnd), resolveTarget));
  return {
    before: before.slice(Math.max(0, before.length - beforeRadius)).join(''),
    match: content.slice(start, safeEnd),
    after: after.slice(0, radius).join(''),
    truncatedStart: sliceStart > 0 || before.length > beforeRadius,
    truncatedEnd: sliceEnd < content.length || after.length > radius,
  };
}

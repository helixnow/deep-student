import { rustTrim } from '../../util/portable.ts';
import { type XmlToken, xmlTokens } from '../../util/xml-tokens.ts';

const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const STRICT_MATH = 'http://purl.oclc.org/ooxml/officeDocument/math';
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
// These subtrees are consumed by the desktop run reader without emitting prose.
const SKIPPED_RUN_CONTENT = new Set(['mc:Fallback', 'v:shape', 'w:rPr', 'w:rPrChange', 'w:ptab']);
const MAX_DEPTH = 128;
const MAX_EQUATION_ELEMENTS = 32_768;
const MAX_TEXT_GROWTH = 16 * 1024 * 1024;
const operators: Record<string, string> = {
  '∫': '\\int', '∬': '\\iint', '∭': '\\iiint', '∮': '\\oint', '∑': '\\sum', '∏': '\\prod',
  '∐': '\\coprod', '⋃': '\\bigcup', '⋂': '\\bigcap', '⋁': '\\bigvee', '⋀': '\\bigwedge',
};

interface Part {
  name: string;
  value?: string;
  children: Part[];
  binomial?: boolean;
  text: string;
}

function literal(s: string): string {
  return s.replace(/[\\{}$#%&_~^ \u2009]/gu, c => {
    if (c === ' ') return '\\text{ }';
    if (c === '\u2009') return '\\,';
    if (c === '\\') return '\\backslash{}';
    if (c === '^') return '\\hat{}';
    if (c === '~') return '\\sim{}';
    return '\\' + c;
  });
}

// The writer rejects whitespace next to an inline dollar and skips it
// inside math. Keep ASCII spaces in generated TeX such as \text{ } intact.
function specFormula(latex: string): string {
  return latex.replace(/\r\n|[^\S ]/gu, space => {
    switch (space) {
      case '\u00a0': return '~';
      case '\u2002': return '\\enspace{}';
      case '\u2003': return '\\quad{}';
      case '\u2004': return '\\;';
      case '\u2005': return '\\:';
      default: return '\\text{ }';
    }
  });
}

// Only an explicit function name denotes an operator. An ordinary sequence
// of letters (even "lim") can be the product of several variables.
function functionName(name: string): string {
  if (/^(?:lim|sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|exp|min|max|det|gcd|sup|inf)$/u.test(name)) {
    return '\\' + name;
  }
  return /^[a-zA-Z]+$/u.test(name) ? '\\operatorname{' + name + '}' : name;
}

// Reduce each operand exactly once. Formatting nodes describe their parent
// and never contribute run text of their own.
function render(part: Part, parent?: string): string {
  const child = (name: string) => part.children.find(c => c.name === name);
  const text = (name: string) => child(name)?.text ?? '';
  const properties = child(part.name + 'Pr')?.children;
  const property = (name: string) => properties?.find(c => c.name === name)?.value;
  const hidden = (name: string) => properties?.some(c =>
    c.name === name && !['off', 'false', '0'].includes(c.value ?? ''));
  // Delimiter properties represent a single character, possibly absent.
  const character = (name: string, fallback: string) => {
    const value = property(name);
    return value !== undefined && /^.?$/u.test(value) ? value : fallback;
  };
  const elements = (name: string) => part.children.filter(c => c.name === name).map(c => c.text);
  const base = text('e');
  const isFunction = parent === 'fName';
  const scripts = (text('sub') && !hidden('subHide') ? '_{' + text('sub') + '}' : '')
    + (text('sup') && !hidden('supHide') ? '^{' + text('sup') + '}' : '');
  switch (part.name) {
    case 't': return literal(part.text);
    case 'f':
      part.binomial = property('type') === 'noBar';
      return (part.binomial ? '\\binom' : '\\frac') + '{' + text('num') + '}{' + text('den') + '}';
    case 'rad':
      return '\\sqrt' + (text('deg') && !hidden('degHide') ? '[' + text('deg') + ']' : '') + '{' + base + '}';
    case 'sSub': case 'sSup': case 'sSubSup':
      return (isFunction ? functionName(base) : /^.$/u.test(base) ? base : '{' + base + '}') + scripts;
    case 'sPre': return '{}' + scripts + '{' + base + '}';
    case 'nary': {
      const op = character('chr', '∫');
      return (Object.hasOwn(operators, op) ? operators[op]! : literal(op)) + scripts + '{' + base + '}';
    }
    case 'func': return text('fName') + '{' + base + '}';
    case 'fName': return functionName(part.children.map(c => c.text).join(''));
    case 'limLow': case 'limUpp': {
      const lower = part.name === 'limLow';
      const label = '{' + text('lim') + '}';
      if (isFunction) return functionName(base) + (lower ? '_' : '^') + label;
      return (lower ? '\\underset' : '\\overset') + label + '{' + base + '}';
    }
    case 'borderBox': return '\\boxed{' + base + '}';
    case 'phant': return ['0', 'off', 'false'].includes(property('show') ?? '') ? '' : base;
    case 'd':
      // A Word binomial already carries its parentheses as a delimiter around the no-bar fraction.
      if (part.children.find(c => c.name === 'e')?.binomial && elements('e').length === 1
        && character('begChr', '(') === '(' && character('endChr', ')') === ')') return base;
      return literal(character('begChr', '(')) + elements('e').join(literal(character('sepChr', '|')))
        + literal(character('endChr', ')'));
    case 'bar': return (property('pos') === 'bot' ? '\\underline{' : '\\overline{') + base + '}';
    case 'acc': {
      const mark = character('chr', '\u0302');
      const accent = new Map([['\u0302', 'hat'], ['\u0303', 'tilde'], ['\u0307', 'dot'], ['\u0308', 'ddot'],
        ['\u20d7', 'vec'], ['\u0305', 'bar']]).get(mark);
      return accent ? '\\' + accent + '{' + base + '}' : '\\overset{' + literal(mark) + '}{' + base + '}';
    }
    case 'm': return '\\begin{matrix}' + elements('mr').join('\\\\') + '\\end{matrix}';
    case 'mr': return elements('e').join('&');
    case 'eqArr': return '\\begin{aligned}' + elements('e').join('\\\\') + '\\end{aligned}';
    case 'oMathPara': return elements('oMath').join('\\quad ');
    default:
      if (part.name.endsWith('Pr')) return '';
      if (part.name === 'e' && part.children.length === 1) part.binomial = part.children[0]?.binomial;
      return part.children.map(c => c.text).join('');
  }
}

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Bound each replacement before it is charged to the shared growth budget.
// Treat a CRLF spanning two chunks as one break.
function* proseChunks(text: string, quote: RegExp | undefined, table: boolean, lineBreak: string): Generator<string> {
  for (let i = 0; i < text.length;) {
    let end = i + 16 * 1024;
    if (text[end - 1] === '\r' && text[end] === '\n') end++;
    let chunk = text.slice(i, end);
    if (quote) chunk = chunk.replace(quote, '\\$&');
    if (table) chunk = chunk.replaceAll('|', '\\|');
    yield escapeXml(chunk).replace(/\r\n?|\n/gu, lineBreak);
    i = end;
  }
}

function isMath(uri: string | undefined): boolean {
  return uri === MATH || uri === STRICT_MATH;
}

function mightHaveMath(xml: string): boolean {
  return xml.includes('oMath') && (xml.includes(MATH) || xml.includes(STRICT_MATH));
}

/** Rebuilding plain text can discard equation layout or replace variables. */
export function containsWordMath(xml: string): boolean {
  if (!mightHaveMath(xml)) return false;
  for (const token of xmlTokens(xml, true)) {
    if (token.kind === 'start' && token.local === 'oMath' && isMath(token.namespace)) return true;
  }
  return false;
}

export type WordMathFormat = 'text' | 'mobile' | 'tables' | 'images' | 'markdown' | 'spec';

export function rendersMarkdownTables(format: WordMathFormat): boolean {
  return format === 'text' || format === 'markdown' || format === 'images';
}

/** Adapt equations and in-cell separators in a reading copy of the document. */
export function wordMathText(xml: string, format: WordMathFormat = 'text'): string {
  const markdownTables = rendersMarkdownTables(format);
  const tableBreaks = markdownTables && xml.includes('<w:tc') && xml.includes('<w:br');
  // Plain tables can have native breaks too. Only quote prose when a real
  // equation is present, even if a comment mentions a math element.
  const math = tableBreaks ? containsWordMath(xml) : mightHaveMath(xml);
  if (!math && !tableBreaks) return xml;
  const parts: Part[] = [];
  const output: string[] = [];
  let growth = 0;
  let count = 0;
  let previous = 0;
  let start = 0;
  let inRun = false;
  let inParagraph = false;
  let textTag: string | undefined;
  let embeddedText: Part | undefined;
  let cells = 0;
  // The spec reader only needs to distinguish literal dollars from math.
  // Quote Word prose before the reader adds link syntax. A literal bang
  // can turn the next link into an image, and backticks can hide math in code.
  // A run or chunk boundary can split the :// or www. of an autolink.
  const quote = format === 'markdown' ? /[\\$[\]<!`]|:(?=\/|$)|(?<=www|^w{0,2})\./giu
    : format === 'spec' ? /[\\$]/gu : undefined;
  const singleLineCells = format === 'mobile' || markdownTables;
  // Mobile reads t by local name and omits deleted text. Desktop readers
  // recognize only the Word prefix inside a run and include tracked deletions.
  const readsText = (token: XmlToken) => token.local === 't' || (token.local === 'delText' && format !== 'mobile');
  const breakName = () => cells > 0 && singleLineCells ? 'tab' : 'br';
  let containsDrawing = false;
  let converted = false;
  let afterEquation = false;
  const embedded: XmlToken[] = [];
  // The desktop reader emits runs from the paragraph or a direct child.
  // Hyperlinks discard revisions, and insertions discard nested deletions.
  const readers: ('hyperlink' | 'ins' | 'del')[] = [];
  const emitsRuns = () => readers.length <= 1;
  let skippedDepth = 0;
  let inInstruction = false;
  let drawingHasTextBox = false;

  function replace(from: number, to: number, value: string | Iterable<string>) {
    output.push(xml.slice(previous, from));
    let delta = from - to;
    for (const piece of typeof value === 'string' ? [value] : value) {
      delta += piece.length;
      if (growth + delta > MAX_TEXT_GROWTH) throw new RangeError('Word equation text exceeds the supported size');
      output.push(piece);
    }
    growth += Math.max(0, delta);
    previous = to;
  }

  function runContent(token: XmlToken) {
    if (!emitsRuns()) return;
    if (!math && (cells === 0 || token.local !== 'br')) return;
    if (token.kind !== 'text' && format !== 'mobile' && !token.qname?.startsWith('w:')) return;
    if (token.kind === 'text') {
      if (!textTag || token.start === undefined || token.end === undefined) return;
      // An adjacent digit prevents closing an inline math span.
      if (afterEquation && (/^\d/u.test(token.text) || (!quote && token.text.startsWith('$')))) {
        replace(token.start, token.start, ' ');
      }
      const table = format === 'markdown' && cells > 0;
      if ((quote && token.text.search(quote) !== -1) || (table && token.text.includes('|')) || /[\r\n]/u.test(token.text)) {
        // Older exports can contain literal newlines in text. The desktop
        // engine drops them, so emit the same separator as a native break.
        const name = breakName();
        const lineBreak = format === 'mobile' ? (name === 'tab' ? '\t' : '\n')
          : '</w:' + textTag + '><w:' + name + '/><w:' + textTag + ' xml:space="preserve">';
        replace(token.start, token.end, proseChunks(token.text, quote, table, lineBreak));
      }
      afterEquation = false;
    } else if (readsText(token)) {
      textTag = token.kind === 'start' ? token.local : undefined;
    } else if (token.local === 'br' || token.local === 'cr') {
      // The desktop reader drops carriage returns. A physical newline
      // would also terminate a Markdown table row, even inside a cell.
      const name = breakName();
      if (token.local !== name && token.start! >= previous) {
        const from = token.start! + (token.kind === 'start' ? 1 : 2) + token.qname!.length - token.local.length;
        replace(from, from + token.local.length, name);
        if (!math) converted = true;
      }
      afterEquation = false;
    } else if (token.local === 'tab') {
      afterEquation = false;
    } else if (token.local === 'drawing') {
      // Only drawings that become visible markers separate equation spans.
      if (token.kind === 'start') drawingHasTextBox = false;
      else if ((format === 'images' && !drawingHasTextBox) || (format === 'markdown' && cells === 0)) {
        afterEquation = false;
      }
    }
  }

  for (const token of xmlTokens(xml, true)) {
    if (parts.length && ((token.end ?? 0) - start > 1024 * 1024 || token.text.length > 1024 * 1024)) {
      throw new RangeError('Word equation exceeds the supported size');
    }
    const ns = token.namespace;
    const word = ns === WORD || ns === STRICT_WORD;
    // Content skipped by the desktop reader must not change the enclosing
    // paragraph, run or equation boundary. Mobile reads the original text.
    if (format !== 'mobile' && !parts.length) {
      if (skippedDepth) {
        if (token.kind !== 'text') skippedDepth += token.kind === 'start' ? 1 : -1;
        continue;
      }
      if (inInstruction) {
        // Even an empty instruction consumes the next nonblank character
        // event in this run. Still process the run end if it arrives first.
        if (token.kind !== 'end' || token.local !== 'r') {
          if (token.kind === 'text' && !token.cdata && rustTrim(token.text)) inInstruction = false;
          continue;
        }
        inInstruction = false;
      }
      if (token.kind === 'start') {
        const textBox = word && token.local === 'txbxContent';
        if (textBox || (inRun && SKIPPED_RUN_CONTENT.has(token.qname!))) {
          if (textBox) drawingHasTextBox = true;
          skippedDepth = 1;
          continue;
        }
        if (inRun && token.qname === 'w:instrText') inInstruction = true;
      }
    }
    if (token.kind === 'text') {
      const current = parts.at(-1);
      if (!current) runContent(token);
      else if (current.name === 't') current.text += token.text;
      else if (embeddedText) {
        embedded.push(token);
        embeddedText.text += literal(token.text);
      }
      continue;
    }
    if (word) {
      if (parts.length) {
        if (token.kind === 'start' && ++count > MAX_EQUATION_ELEMENTS) {
          throw new RangeError('Word equation exceeds the supported complexity');
        }
        if (token.local === 'drawing') containsDrawing = true;
        if (readsText(token)) {
          embeddedText = token.kind === 'start' ? { name: 't', children: [], text: '' } : undefined;
          if (embeddedText) parts.at(-1)!.children.push(embeddedText);
        }
        embedded.push(token);
        continue;
      }
      const name = token.local;
      if (name === 'r') inRun = token.kind === 'start';
      if (format !== 'mobile' && inParagraph && !inRun && (name === 'hyperlink' || name === 'ins' || name === 'del')) {
        const parent = readers.at(-1);
        if (token.kind === 'end') {
          if (name === parent) readers.pop();
        } else if (!parent || (parent === 'hyperlink' && name !== 'hyperlink') || (parent === 'ins' && name === 'del')) {
          readers.push(name);
        }
      }
      if (name === 'tc') cells += token.kind === 'start' ? 1 : -1;
      if (name === 'p') {
        inParagraph = token.kind === 'start';
        afterEquation = false;
        readers.length = 0;
      }
      runContent(token);
      continue;
    }
    if (!isMath(ns)) continue;
    if (!parts.length) {
      if (token.kind !== 'start' || (token.local !== 'oMath' && token.local !== 'oMathPara')) continue;
      containsDrawing = false;
      embedded.length = 0;
      start = token.start!;
      count = 0;
    }
    if (token.kind === 'start') {
      if (parts.length >= MAX_DEPTH || ++count > MAX_EQUATION_ELEMENTS) {
        throw new RangeError('Word equation exceeds the supported complexity');
      }
      parts.push({ name: token.local, value: token.attrs.val, children: [], text: '' });
      continue;
    }
    const part = parts.pop()!;
    if (part.name !== token.local) return xml;
    part.text = render(part, parts.at(-1)?.name);
    if (parts.length) {
      if (!part.name.endsWith('Pr')) part.children.length = 0;
      parts.at(-1)!.children.push(part);
    } else if (containsDrawing) {
      // Keep the drawing and its operands in place. Word runs still reach
      // the prose reader and need the same quoting as surrounding text.
      converted = true;
      for (const item of embedded) runContent(item);
    } else if (part.text) {
      if (format === 'spec') part.text = specFormula(part.text);
      // Inline Markdown math can close on an escaped dollar. A wider
      // delimiter with padding also covers an equation ending in a dollar.
      const wide = format === 'markdown' && part.text.includes('$');
      const fence = part.name === 'oMathPara' || wide ? '$$' : '$';
      const formula = escapeXml(cells > 0 && singleLineCells ? part.text.replaceAll('|', '\\vert{}') : part.text);
      const body = wide ? ' ' + formula + ' ' : formula;
      converted = true;
      const declare = ' xmlns:w="' + (ns === STRICT_MATH ? STRICT_WORD : WORD) + '"';
      const text = '<w:t' + (inRun ? declare : '') + ' xml:space="preserve">'
        + (afterEquation ? ' ' : '') + fence + body + fence + '</w:t>';
      const run = inRun ? text : '<w:r' + (inParagraph ? declare : '') + '>' + text + '</w:r>';
      const replacement = inParagraph ? run : '<w:p' + declare + '>' + run + '</w:p>';
      replace(start, token.end!, replacement);
      if (emitsRuns()) afterEquation = true;
    }
  }
  if (!converted || parts.length) return xml;
  output.push(xml.slice(previous));
  return output.join('');
}

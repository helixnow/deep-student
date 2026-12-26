import type { CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { MATHML } from '../officeMath';
import { officeSelectionNote, officeSelectionSource } from './officeSelectionSource';

const SECTIONS = 'section.docx-preview, section.docx';

// Only accept the static MathML emitted by the Word viewer. Never interpolate
// document-provided TeX commands, and never flatten unsupported layout into text.
function mathTex(node: Element): string | undefined {
  if (node.namespaceURI !== MATHML || node.hasAttribute('data-office-unsupported')) return;
  if (!node.children.length) {
    if (!['mtext', 'mi', 'mn', 'mo'].includes(node.localName)) return;
    const value = node.textContent ?? '';
    // Unicode scripts (³, ₁, ⁿ, ᵢ) can replace an existing OMML exponent or
    // index in KaTeX. Keep decimal digits and ordinary letters only.
    if (!/^[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{Nd} +−\-*/=±×÷≤≥≠≈<>().,:;∑∫∞°\u2009]+$/u.test(value)) return;
    // TeX ignores bare spaces in math mode, turning the Word text “1 2” into 12.
    return value.replaceAll(' ', '\\text{ }').replaceAll('μ', '\\mu ').replaceAll('\u2009', '\\,');
  }
  if (['mover', 'munder', 'munderover'].includes(node.localName)) return stackedMathTex(node);
  const parts: string[] = [];
  for (const child of Array.from(node.children)) {
    const tex = mathTex(child);
    if (!tex) return;
    parts.push(tex);
  }
  const [first, second, third] = parts;
  const base = first.trim();
  const scriptBase = /^(?:[\p{L}\p{N}]|\\mu)$/u.test(base) ? base : '{' + base + '}';
  switch (node.localName) {
    case 'math': return parts.join('');
    case 'mrow': return node.hasAttribute('data-office-fraction')
      ? '\\frac{' + first + '}{' + third + '}' : parts.join('');
    case 'msqrt': return '\\sqrt{' + parts.join('') + '}';
    case 'mroot': return parts.length === 2 ? '\\sqrt[' + second + ']{' + first + '}' : undefined;
    case 'mfrac': return parts.length === 2 && !node.hasAttribute('linethickness')
      ? '\\frac{' + first + '}{' + second + '}' : undefined;
    case 'msub': return parts.length === 2 ? scriptBase + '_{' + second + '}' : undefined;
    case 'msup': return parts.length === 2 ? scriptBase + '^{' + second + '}' : undefined;
    case 'msubsup': return parts.length === 3 ? scriptBase + '_{' + second + '}^{' + third + '}' : undefined;
    default: return;
  }
}

// Word uses stacked MathML both for bars and for operator limits. Preserve
// their roles only when the viewer produced an unambiguous operator node.
function stackedMathTex(node: Element): string | undefined {
  const kind = node.localName;
  const both = kind === 'munderover';
  if (node.children.length !== (both ? 3 : 2)) return;
  const [base, script, upper] = Array.from(node.children);
  const operator = (part: Element) => part.namespaceURI === MATHML && part.localName === 'mo'
    && !part.hasAttribute('data-office-unsupported') && !part.children.length ? part.textContent : null;

  if (!both && operator(script) === '¯') {
    const body = mathTex(base);
    if (!body) return;
    return (kind === 'mover' ? '\\overline{' : '\\underline{') + body + '}';
  }

  const symbol = operator(base);
  if (symbol !== '∑' && symbol !== '∫') return;
  const command = symbol === '∑' ? '\\sum\\limits' : '\\int\\limits';
  const limit = mathTex(script);
  if (!limit) return;
  if (kind === 'mover') return command + '^{' + limit + '}';
  const lower = command + '_{' + limit + '}';
  if (!both) return lower;
  const top = mathTex(upper);
  return top ? lower + '^{' + top + '}' : undefined;
}

function parentElement(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}

export function wordSelectionText(range: Range, raw: string, warning: string) {
  // A browser range can start or end inside an exponent or denominator. Quote
  // each touched equation as a whole, without changing the user's selection.
  const expanded = range.cloneRange();
  const first = parentElement(range.startContainer)?.closest('math');
  const last = parentElement(range.endContainer)?.closest('math');
  if (first) {
    const tail = range.cloneRange();
    tail.setEndAfter(first);
    if (tail.toString()) expanded.setStartBefore(first);
    else expanded.setStartAfter(first);
  }
  if (last) {
    const head = range.cloneRange();
    head.setStartBefore(last);
    if (head.toString()) expanded.setEndAfter(last);
    else expanded.setEndBefore(last);
  }
  const fragment = expanded.cloneContents();
  const equations = fragment.querySelectorAll('math');
  if (!equations.length) return { text: raw, markdown: escapeMarkdown(raw) };
  const formulas = new Set<Node>();
  for (const equation of equations) {
    const tex = mathTex(equation)?.trim();
    const value = tex ? '$' + tex + '$' : warning;
    const token = document.createTextNode(value);
    formulas.add(token);
    equation.replaceWith(token);
  }
  for (const block of fragment.querySelectorAll('p, br, tr')) block.after('\n');
  let text = '';
  let markdown = '';
  let previousFormula = false;
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const formula = formulas.has(walker.currentNode);
    const value = walker.currentNode.textContent ?? '';
    if (previousFormula && (formula || /^\d/.test(value))) {
      text += ' ';
      markdown += ' ';
    }
    text += value;
    markdown += formula ? value : escapeMarkdown(value);
    if (value) previousFormula = formula;
  }
  return { text: text.trim(), markdown: markdown.trim() };
}

function escapeMarkdown(text: string) {
  return text.replace(/[\\$*_\x60[\]<>#|~=]/gu, '\\$&');
}

function quoteLine(line: string) {
  // Escape list markers and setext rules after joining runs. Word may split
  // the sign, number and following space across separate formatting spans.
  return '> ' + line.replace(/^([ \t]*)([+-])/u, '$1\\$2')
    .replace(/^([ \t]*\d+)([.)])(?=\s|$)/u, '$1\\$2');
}

function firstSelectedElement(range: Range) {
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  walker.currentNode = range.startContainer;
  do {
    const node = walker.currentNode;
    if (node.nodeType !== Node.TEXT_NODE) continue;
    if (range.comparePoint(node, 0) > 0) break;
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : undefined;
    if (node.textContent?.slice(start, end).trim()) return node.parentElement;
  } while (walker.nextNode());
  return parentElement(range.startContainer);
}

export function readWordSelection(
  range: Range, raw: string, resourceId: string, fileName: string,
  sectionLabel: (section: number) => string, warning: string,
) {
  const start = firstSelectedElement(range);
  const section = start?.closest(SECTIONS) ?? Array.from(start?.querySelectorAll(SECTIONS) ?? [])
    .find(node => range.intersectsNode(node));
  if (!section?.parentElement) return;
  const part = Array.from(section.parentElement.querySelectorAll(SECTIONS)).indexOf(section);
  const paragraphs = Array.from(section.querySelectorAll('p'));
  const paragraph = start?.closest('p') ?? paragraphs.find(node => range.intersectsNode(node));
  const index = paragraph ? paragraphs.indexOf(paragraph) : -1;
  const { text, markdown } = wordSelectionText(range, raw, warning);
  const input = {
    format: 'docx' as const, resourceId, fileName, selection: text, part, partName: sectionLabel(part + 1),
    params: { paragraph: String(index + 1) },
  };
  const quote = markdown.split(/\r\n?|\n/u).map(quoteLine).join('\n');
  return { text, source: officeSelectionSource(input), note: officeSelectionNote(input, quote) };
}

export function wordSelectionTarget(root: Element, anchor: CustomSemanticAnchor) {
  const match = /^docx:([1-9]\d*)$/.exec(anchor.locator);
  if (!match) return;
  const section = root.querySelectorAll(SECTIONS)[Number(match[1]) - 1];
  if (!section) return;
  const paragraph = Number(anchor.params?.paragraph);
  return section.querySelectorAll('p')[paragraph - 1] ?? section;
}

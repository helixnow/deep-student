import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { parseBlockLink } from './note-block-link.ts';

export interface MarkdownTextRange {
  start: number;
  end: number;
}

export function isEscaped(markdown: string, start: number): boolean {
  let slashCount = 0;
  for (let cursor = start - 1; cursor >= 0 && markdown[cursor] === '\\'; cursor -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

const codeMarker = /[`\t]|~{3}| {4}/;

function labelText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'break') return ' ';
  if (node.type === 'image') return node.alt ?? '';
  return 'children' in node ? node.children.map(labelText).join('') : '';
}

/** Use one CommonMark tree for nested code boundaries and actual links.
 * Positions are JS offsets. The repository converts them to UTF-8 bytes. */
export function markdownLinkContext(
  markdown: string,
  onQuotedLink?: (url: string, label: string, start: number, quoteStart: number) => void,
) {
  const codeRanges: MarkdownTextRange[] = [];
  const blockLinks: Array<MarkdownTextRange & { raw: string; target: string; heading: string; label: string }> = [];
  if (!onQuotedLink && !codeMarker.test(markdown) && !markdown.includes('ds-block://')) return { codeRanges, blockLinks };
  const collect = (node: Nodes, quoteStart?: number) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === 'code' || node.type === 'inlineCode') {
        codeRanges.push({ start, end });
      } else if (node.type === 'link') {
        if (onQuotedLink && quoteStart !== undefined) onQuotedLink(node.url, labelText(node), start, quoteStart);
        const target = parseBlockLink(node.url);
        if (target) blockLinks.push({
          start, end, raw: markdown.slice(start, end), target: target.noteId,
          heading: '^' + target.blockId, label: labelText(node).trim() || node.url,
        });
      }
    }
    if ('children' in node) {
      for (const child of node.children) collect(child, node.type === 'blockquote' ? start : quoteStart);
    }
  };
  collect(fromMarkdown(markdown));
  return { codeRanges, blockLinks };
}

export function markdownCodeRanges(markdown: string): MarkdownTextRange[] {
  return codeMarker.test(markdown) ? markdownLinkContext(markdown).codeRanges : [];
}

/** A run of backslashes before an underscore displays one slash per pair.
 * Inside code the source is already literal. Never rewrite other paths. */
export function visibleNoteUnderscores(text: string): string {
  if (!text.includes('\\_')) return text;
  return projectUnderscores(text, markdownCodeRanges(text));
}

function projectUnderscores(text: string, code: MarkdownTextRange[]): string {
  let index = 0;
  return text.replace(/(\\+)_/g, (raw, slashes: string, offset: number) => {
    while (index < code.length && code[index]!.end <= offset) index++;
    const range = code[index];
    return range && range.start <= offset
      ? raw : '\\'.repeat(Math.floor(slashes.length / 2)) + '_';
  });
}

/** Resolve links on the complete source, before either side of a search hit
 * can cut off a destination. CommonMark leaves literal links in code alone. */
export function noteSearchSource(markdown: string): string {
  if (!markdown.includes('](')) return visibleNoteUnderscores(markdown);
  let text = '';
  let cursor = 0;
  const collect = (node: Nodes) => {
    const literal = node.type === 'code' || node.type === 'inlineCode';
    if (literal || node.type === 'link' || node.type === 'image') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      // A slice following a link can begin with four spaces in the middle of a line.
      // Only the complete document can tell us which spans are literal code.
      text += projectUnderscores(markdown.slice(cursor, start), []);
      text += literal ? markdown.slice(start, end) : labelText(node);
      cursor = end;
    } else if ('children' in node) {
      for (const child of node.children) collect(child);
    }
  };
  collect(fromMarkdown(markdown));
  return text + projectUnderscores(markdown.slice(cursor), []);
}

/** Prefer a literal hit, including backslashes in code or actual filenames.
 * A query pasted from Markdown may instead point at a rendered underscore. */
export function noteQueryForText(text: string, query: string): string {
  return query.includes('\\_') && !text.toLowerCase().includes(query.toLowerCase())
    ? visibleNoteUnderscores(query) : query;
}

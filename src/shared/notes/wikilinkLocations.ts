import { markdownLinkContext, visibleNoteUnderscores } from '../../../contracts/markdown-code';

/** The note graph stores UTF-8 offsets, while DOM and JS ranges use UTF-16. */
export function utf8ByteToCharIndex(content: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  let bytes = 0;
  let index = 0;
  while (index < content.length) {
    const code = content.codePointAt(index)!;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + size > byteOffset) return index;
    bytes += size;
    index += code > 0xffff ? 2 : 1;
    if (bytes === byteOffset) return index;
  }
  return content.length;
}

/** A Markdown mention points at the URI, an embed points at the exclamation mark. */
export function storedNoteLinkRange(content: string, position: number) {
  let start = utf8ByteToCharIndex(content, position);
  if (content.startsWith('note://', start)) {
    const uri = /^note:\/\/[\w-]+(?:\?[^\s)#]*)?(?:#[^\s)]*)?/.exec(content.slice(start))?.[0];
    if (!uri) return null;
    const end = start + uri.length;
    if (start >= 2 && content.startsWith('](', start - 2) && content[end] === ')') {
      const open = content.lastIndexOf('[', start - 2);
      if (open >= 0 && !/[\]\r\n]/.test(content.slice(open + 1, start - 2))) {
        return { start: open, end: end + 1 };
      }
    }
    return { start, end };
  }
  if (content[start] === '!' || content[start] === '！') start++;
  const token = /^(?:\[\[[^[\]\r\n]+\]\]|【【[^【】\r\n]+】】|\[[^\]\r\n]+\]\((?:note|ds-block):\/\/[^\s)]+\)|<ds-block:\/\/[^>\s]+>)/.exec(content.slice(start));
  if (token) return { start, end: start + token[0].length };
  // Escaped brackets, nested formatting and optional titles can span multiple lines.
  if (content[start] !== '[' || !content.includes('ds-block://', start)) return null;
  const link = markdownLinkContext(content).blockLinks.find(item => item.start === start);
  return link ? { start, end: link.end } : null;
}

export interface StoredOutgoingLink {
  targetId: string | null;
  targetTitle: string;
  heading: string | null;
  alias: string | null;
  position: number;
  linkType: string;
  resolved: boolean;
}

/** Match the graph to this exact saved body, without counting multibyte prefixes per link. */
export function outgoingByStart(markdown: string, rows: readonly StoredOutgoingLink[]) {
  const byStart = new Map<number, StoredOutgoingLink>();
  let cursor = 0;
  let previousByte = 0;
  for (const row of rows) {
    if (row.position < previousByte) continue;
    cursor += utf8ByteToCharIndex(markdown.slice(cursor), row.position - previousByte);
    previousByte = row.position;
    let start = cursor;
    if (markdown[start] === '!' || markdown[start] === '！') start++;
    if (start >= 2 && markdown.startsWith('](note://', start - 2)) {
      start = markdown.lastIndexOf('[', start - 2);
    }
    if (start >= 0) byStart.set(start, row);
  }
  return byStart;
}

/** A saved target's heading belongs to the destination. Locate incoming links in the source by visible text. */
export function noteOccurrenceMatch(markdown: string, start: number, end: number, query: string) {
  if (end <= start || !query) return undefined;
  const display = (text: string) => visibleNoteUnderscores(text)
    .replace(/<!--\s*ds:block-id=[A-Za-z0-9_-]+\s*-->/g, '')
    .replace(/\[([^\]\n]+)\]\((?:note|ds-block):\/\/[^)\s]+\)/g, '$1')
    .replace(/\[\[([^\]\n]+)\]\]/g, (_, inner: string) => {
      const separator = inner.indexOf('|');
      return (separator < 0 ? inner : inner.slice(separator + 1)).trim();
    });
  const before = display(markdown.slice(0, start));
  const after = display(markdown.slice(end));
  const needle = query.toLowerCase();
  const index = before.toLowerCase().split(needle).length - 1;
  if (!index && !after.toLowerCase().includes(needle)) return undefined;
  return {
    index,
    before: before.slice(Math.max(before.lastIndexOf('\n') + 1, before.length - 32)),
    after: after.slice(0, 32).split('\n')[0] ?? '',
  };
}

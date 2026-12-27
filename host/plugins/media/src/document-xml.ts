import { xmlTokens } from '../../../platform/util/xml-tokens.ts';
export { xmlTokens, decodeXmlEntities, type XmlToken } from '../../../platform/util/xml-tokens.ts';

const BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
  'tr', 'table', 'blockquote', 'section', 'article', 'header', 'footer', 'pre', 'hr',
]);

/**
 * EPUB 章节 HTML → 纯文本。Rust 侧用 `html2text::from_read(_, 80)`；这里保留
 * 块级换行与实体解码，不做 80 列折行（章节文本只用于索引/展示，不构成线协议）。
 */
export function htmlToText(html: string): string {
  const parts: string[] = [];
  let skipDepth = 0;
  let skipTag: string | null = null;
  for (const token of xmlTokens(html)) {
    if (token.kind === 'start') {
      if (skipTag !== null) {
        if (token.local === skipTag) skipDepth += 1;
        continue;
      }
      if (token.local === 'head' || token.local === 'script' || token.local === 'style') {
        skipTag = token.local;
        skipDepth = 1;
        continue;
      }
      if (token.local === 'br') parts.push('\n');
      else if (token.local === 'li') parts.push('\n- ');
      else if (BLOCK_TAGS.has(token.local)) parts.push('\n');
    } else if (token.kind === 'end') {
      if (skipTag !== null) {
        if (token.local === skipTag) {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = null;
        }
        continue;
      }
      if (BLOCK_TAGS.has(token.local)) parts.push('\n');
    } else if (skipTag === null) {
      parts.push(token.text);
    }
  }
  return parts.join('')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .filter(line => line !== '')
    .join('\n');
}

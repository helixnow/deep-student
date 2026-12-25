// Pure HTML/Markdown visible-content sanitizer & clipping formatter for browser learning capture.
// Removes hidden/invisible DOM subtrees while preserving fenced code blocks,
// GFM tables, and KaTeX/MathJax LaTeX annotations.

import { decodeHtmlEntities } from '../academic-metadata.ts';
import { yamlScalar } from '../index-webpage.ts';

const HTML5_VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img',
  'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const HIDDEN_STYLE_PATTERNS: readonly RegExp[] = [
  /display\s*:\s*none\b/i,
  /visibility\s*:\s*(?:hidden|collapse)\b/i,
  /opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)/i,
  /font-size\s*:\s*0(?:px|em|rem|%)?(?:\s*;|\s*$)/i,
  /clip-path\s*:\s*inset\(\s*100%\s*\)/i,
  /text-indent\s*:\s*-\d{3,}px/i,
];

function isHiddenAttributeList(attrText: string): boolean {
  for (const match of attrText.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const key = match[1]!.toLowerCase();
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
    const decodedVal = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '');
    if (key === 'hidden') {
      if (!hasValue || decodedVal.trim().toLowerCase() !== 'false') return true;
    } else if (key === 'aria-hidden') {
      if (decodedVal.trim().toLowerCase() === 'true') return true;
    } else if (key === 'style') {
      if (HIDDEN_STYLE_PATTERNS.some(pattern => pattern.test(decodedVal))) return true;
      const zeroW = /\bwidth\s*:\s*0(?:px)?(?:\s*;|\s*$)/i.test(decodedVal);
      const zeroH = /\bheight\s*:\s*0(?:px)?(?:\s*;|\s*$)/i.test(decodedVal);
      if (zeroW && zeroH) return true;
    }
  }
  return false;
}

export function stripHiddenHtmlBlocks(html: string): string {
  const out = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  // Stack-aware removal of any element whose opening tag carries hidden
  // computed-style / aria-hidden / hidden attributes (handles arbitrary nesting).
  const openTagRegex = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let result = '';
  let cursor = 0;

  while (cursor < out.length) {
    openTagRegex.lastIndex = cursor;
    const match = openTagRegex.exec(out);
    if (match === null) {
      result += out.slice(cursor);
      break;
    }
    const tagName = match[1]!;
    const attrs = match[2] ?? '';
    const matchStart = match.index;
    const matchEnd = openTagRegex.lastIndex;

    if (!isHiddenAttributeList(attrs)) {
      result += out.slice(cursor, matchEnd);
      cursor = matchEnd;
      continue;
    }

    result += out.slice(cursor, matchStart);
    if (attrs.trimEnd().endsWith('/') || HTML5_VOID_ELEMENTS.has(tagName.toLowerCase())) {
      cursor = matchEnd;
      continue;
    }

    const nestedRegex = new RegExp(`<(\\/?)${tagName}\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, 'gi');
    nestedRegex.lastIndex = matchEnd;
    let depth = 1;
    let scanEnd = out.length;
    let nestedMatch: RegExpExecArray | null;
    while ((nestedMatch = nestedRegex.exec(out)) !== null) {
      if (nestedMatch[1] === '/') {
        depth -= 1;
        if (depth === 0) {
          scanEnd = nestedRegex.lastIndex;
          break;
        }
      } else if (!nestedMatch[0].endsWith('/>')) {
        depth += 1;
      }
    }
    cursor = scanEnd;
  }

  return result;
}

function formatTableCellMath(rawTex: string): string {
  const collapsed = rawTex.replace(/\s*\r?\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (collapsed === '') return '';
  const escapedPipes = collapsed
    .replace(/\\\|(?=[a-zA-Z])/g, '\\Vert ')
    .replace(/\\\|/g, '\\Vert')
    .replace(/\|(?=[a-zA-Z])/g, '\\vert ')
    .replace(/\|/g, '\\vert');
  return `$${escapedPipes}$`;
}

/**
 * Cleans HTML or Markdown by removing hidden/invisible DOM nodes
 * while preserving fenced code blocks, GFM tables, and KaTeX/MathJax LaTeX formulas.
 */
export function sanitizeVisibleMarkdown(input: {
  readonly html?: string | null;
  readonly markdown?: string | null;
}): string {
  if (typeof input.html === 'string' && input.html.trim() !== '') {
    let cleaned = stripHiddenHtmlBlocks(input.html);

    const codePlaceholders: string[] = [];
    cleaned = cleaned.replace(
      /<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
      (_, attrs: string, body: string) => {
        const lang = /class\s*=\s*["'][^"']*language-([a-zA-Z0-9_+-]+)/i.exec(attrs)?.[1] ?? '';
        const idx = codePlaceholders.length;
        codePlaceholders.push(`\n\`\`\`${lang}\n${decodeHtmlEntities(body).replace(/\n+$/, '')}\n\`\`\`\n`);
        return `@@DS_CODE_${idx}@@`;
      },
    );

    const mathEntries: Array<{ tex: string; display: boolean }> = [];
    const stashMath = (tex: string, display: boolean): string => {
      const idx = mathEntries.length;
      mathEntries.push({ tex: decodeHtmlEntities(tex).trim(), display });
      return `@@DS_MATH_${idx}@@`;
    };

    cleaned = cleaned
      .replace(
        /<span\b[^>]*class\s*=\s*["'][^"']*katex-display[^"']*["'][^>]*>[\s\S]*?<annotation\b[^>]*encoding\s*=\s*["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/span>/gi,
        (_, tex: string) => stashMath(tex, true),
      )
      .replace(
        /<math\b([^>]*)>[\s\S]*?<annotation\b[^>]*encoding\s*=\s*["']application\/x-tex["'][^>]*>([\s\S]*?)<\/annotation>[\s\S]*?<\/math>/gi,
        (_, attrs: string, tex: string) => stashMath(tex, /display\s*=\s*["']block["']/i.test(attrs)),
      )
      .replace(
        /<math\b([^>]*\balttext\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*)>[\s\S]*?<\/math>/gi,
        (_, attrs: string, dq: string | undefined, sq: string | undefined) => (
          stashMath(dq ?? sq ?? '', /display\s*=\s*["']block["']/i.test(attrs))
        ),
      )
      .replace(
        /<([a-zA-Z0-9-]+)\b[^>]*\b(?:data-tex|data-latex)\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>[\s\S]*?<\/\1>/gi,
        (_, _tag: string, dq: string | undefined, sq: string | undefined) => stashMath(dq ?? sq ?? '', false),
      );

    const tablePlaceholders: string[] = [];
    cleaned = cleaned.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, tableInner: string) => {
      const rows: string[][] = [];
      for (const rowMatch of tableInner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells: string[] = [];
        for (const cellMatch of rowMatch[1]!.matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
          const baseCellText = decodeHtmlEntities(cellMatch[1]!.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ''))
            .replace(/\s+/g, ' ')
            .replace(/\|/g, '\\|')
            .trim();
          cells.push(baseCellText.replace(/@@DS_MATH_(\d+)@@/g, (full, idxStr: string) => {
            const entry = mathEntries[Number(idxStr)];
            return entry ? formatTableCellMath(entry.tex) : full;
          }));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length === 0) return tableInner;
      const colCount = Math.max(...rows.map(r => r.length));
      const pad = (r: string[]): string[] => Array.from({ length: colCount }, (__, idx) => r[idx] ?? '');
      const header = `| ${pad(rows[0]!).join(' | ')} |`;
      const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
      const bodyRows = rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`);
      const idx = tablePlaceholders.length;
      tablePlaceholders.push(`\n${[header, sep, ...bodyRows].join('\n')}\n`);
      return `@@DS_TABLE_${idx}@@`;
    });

    cleaned = cleaned
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, body: string) => (
        `\n${'#'.repeat(Number(level))} ${body.replace(/<[^>]+>/g, '').trim()}\n`
      ))
      .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, body: string) => `\`${decodeHtmlEntities(body)}\``)
      .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs: string, body: string) => {
        const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const href = hrefMatch ? decodeHtmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? '') : '';
        const text = body.replace(/<[^>]+>/g, '').trim();
        return href !== '' && /^https?:\/\//i.test(href) && text !== '' ? `[${text}](${href})` : text;
      })
      .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, body: string) => `\n- ${body.replace(/<[^>]+>/g, '').trim()}`)
      .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, body: string) => (
        `\n> ${body.replace(/<[^>]+>/g, '').trim()}\n`
      ))
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|section|article|tr|ul|ol|table)>/gi, '\n\n')
      .replace(/<[^>]+>/g, '');

    cleaned = decodeHtmlEntities(cleaned);
    for (let i = 0; i < tablePlaceholders.length; i += 1) {
      const value = tablePlaceholders[i]!;
      cleaned = cleaned.replaceAll(`@@DS_TABLE_${i}@@`, () => value);
    }
    for (let i = 0; i < mathEntries.length; i += 1) {
      const entry = mathEntries[i]!;
      const rendered = entry.display ? `\n$$\n${entry.tex}\n$$\n` : `$${entry.tex}$`;
      cleaned = cleaned.replaceAll(`@@DS_MATH_${i}@@`, () => rendered);
    }
    for (let i = 0; i < codePlaceholders.length; i += 1) {
      const value = codePlaceholders[i]!;
      cleaned = cleaned.replaceAll(`@@DS_CODE_${i}@@`, () => value);
    }
    return cleaned.replace(/\n{3,}/g, '\n\n').trim();
  }

  const rawMarkdown = input.markdown ?? '';
  const fencedBlocks: string[] = [];
  let sanitized = rawMarkdown.replace(/```[\s\S]*?```/g, block => {
    const idx = fencedBlocks.length;
    fencedBlocks.push(block);
    return `@@DS_FENCE_${idx}@@`;
  });
  sanitized = stripHiddenHtmlBlocks(sanitized);
  for (let i = 0; i < fencedBlocks.length; i += 1) {
    const value = fencedBlocks[i]!;
    sanitized = sanitized.replaceAll(`@@DS_FENCE_${i}@@`, () => value);
  }
  return sanitized.replace(/\n{3,}/g, '\n\n').trim();
}

export function formatLearningWebpageMarkdown(
  title: string,
  url: string,
  content: string,
  trustOrigin: string,
): string {
  const safeHeading = [...title].map(ch => (/\p{Cc}/u.test(ch) ? ' ' : ch)).join('').trim();
  return [
    '---',
    `title: ${yamlScalar(title)}`,
    `source: ${yamlScalar(url)}`,
    `trust_origin: ${yamlScalar(trustOrigin)}`,
    '---',
    '',
    `# ${safeHeading}`,
    '',
    `Source: <${url}>`,
    '',
    content.trim(),
    '',
  ].join('\n');
}

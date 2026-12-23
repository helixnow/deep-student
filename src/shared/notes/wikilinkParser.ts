import { isEscaped, markdownCodeRanges, markdownLinkContext } from '../../../contracts/markdown-code';
export { markdownCodeRanges, type MarkdownTextRange } from '../../../contracts/markdown-code';

export interface WikiLink {
  /** The complete source text, including the surrounding brackets. */
  raw: string;
  /** The trimmed note ID or note title used as the link target. */
  target: string;
  /** Optional in-note heading from a `Note#Heading` destination. */
  heading?: string;
  /** The optional, trimmed display label after the first `|`. */
  label: string | undefined;
  /** Zero-based, inclusive character offset in the source markdown. */
  start: number;
  /** Zero-based, exclusive character offset in the source markdown. */
  end: number;
}

const WIKI_LINK_PATTERN = /\[\[([^[\]\r\n]+?)\]\]|【【([^【】\r\n]+?)】】/g;
const STATIC_EMBED_MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?|heic|heif|pdf|mp3|wav|m4a|ogg|flac|aac|opus|mp4|webm|mov|mkv)$/i;
/**
 * `[label](note://id?query#heading)`：id 不吃 `?` / `#`，heading 捕获进第 3 组，
 * 供 `WikiLink.heading` 使用（B10：此前 hash 被并入 id，导致解析失败且丢失 heading）。
 */
const NOTE_MENTION_PATTERN = /\[([^\]\r\n]+)\]\(note:\/\/([^\s)?#]+)(?:\?[^\s)#]*)?(?:#([^\s)]*))?\)/g;

const codeRanges = markdownCodeRanges;

/**
 * Parses inline wiki links while leaving Markdown code alone: both fenced
 * blocks and inline code spans are skipped, matching the editor's remark
 * layer (which only visits plain text nodes) and behaviour.
 */
export function parseWikiLinks(markdown: string, skippedRanges = codeRanges(markdown)): WikiLink[] {
  const links: WikiLink[] = [];
  let rangeIndex = 0;

  WIKI_LINK_PATTERN.lastIndex = 0;
  for (let match = WIKI_LINK_PATTERN.exec(markdown); match; match = WIKI_LINK_PATTERN.exec(markdown)) {
    const start = match.index;
    while (rangeIndex < skippedRanges.length && skippedRanges[rangeIndex].end <= start) {
      rangeIndex += 1;
    }
    if (
      isEscaped(markdown, start)
      || (rangeIndex < skippedRanges.length
        && start >= skippedRanges[rangeIndex].start
        && start < skippedRanges[rangeIndex].end)
    ) {
      continue;
    }

    const source = match[1] ?? match[2];
    const separator = source.search(/[|｜]/);
    const destination = (separator === -1 ? source : source.slice(0, separator)).trim();
    const headingSeparator = destination.search(/[#＃]/);
    const target = (headingSeparator < 0 ? destination : destination.slice(0, headingSeparator)).trim();
    const heading = headingSeparator < 0 ? '' : destination.slice(headingSeparator + 1).trim();
    if (!target) continue;
    if (/[!！]/.test(markdown[start - 1] ?? '') && STATIC_EMBED_MEDIA_EXT_RE.test(target.split('?')[0])) continue;

    links.push({
      raw: match[0],
      target,
      ...(heading ? { heading } : {}),
      label: separator === -1 ? undefined : source.slice(separator + 1).trim(),
      start,
      end: start + match[0].length,
    });
  }

  return links;
}

/**
 * Parse the Markdown representation produced by the `@` note mention menu.
 * Returning the same shape as wiki links keeps backlinks and snippets on one
 * product-level link index even though the editor uses a regular link mark.
 */
export function parseNoteMentions(markdown: string, skippedRanges = codeRanges(markdown)): WikiLink[] {
  const links: WikiLink[] = [];
  let rangeIndex = 0;

  NOTE_MENTION_PATTERN.lastIndex = 0;
  for (let match = NOTE_MENTION_PATTERN.exec(markdown); match; match = NOTE_MENTION_PATTERN.exec(markdown)) {
    const start = match.index;
    while (rangeIndex < skippedRanges.length && skippedRanges[rangeIndex].end <= start) rangeIndex += 1;
    if (
      isEscaped(markdown, start)
      || (rangeIndex < skippedRanges.length
        && start >= skippedRanges[rangeIndex].start
        && start < skippedRanges[rangeIndex].end)
    ) continue;

    const target = match[2]?.trim();
    if (!target) continue;
    const heading = decodeMentionHeading(match[3]);
    links.push({
      raw: match[0],
      target,
      ...(heading ? { heading } : {}),
      label: match[1]?.trim() || undefined,
      start,
      end: start + match[0].length,
    });
  }
  return links;
}

/** URL fragments may arrive percent-encoded; fall back to the raw text. */
function decodeMentionHeading(fragment: string | undefined): string {
  const trimmed = fragment?.trim() ?? '';
  if (!trimmed) return '';
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

/** All first-class note references, ordered by their source position. */
export function parseNoteLinks(markdown: string): WikiLink[] {
  const { codeRanges: skipped, blockLinks } = markdownLinkContext(markdown);
  const wikiLinks = parseWikiLinks(markdown, skipped);
  const links = [...wikiLinks, ...parseNoteMentions(markdown, skipped)];
  for (const link of blockLinks) {
    if (wikiLinks.some(other => link.start >= other.start && link.start < other.end)) continue;
    links.push(link);
  }
  return links.sort((left, right) => left.start - right.start);
}

// Pure Markdown heading outline & section slicing/appending helpers for canvas tools.
import { charCount, rustTrim, rustTrimEnd } from '../../../../platform/util/index.ts';
import { MAX_HEADING_OUTLINE_ITEMS } from './args.ts';

export interface MarkdownHeadingSummary {
  level: number;
  text: string;
  line: number;
  charOffset: number;
}

/** Rust str::lines(): split on LF, strip one trailing CR, no trailing empty item. */
function rustLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (content.endsWith('\n')) lines.pop();
  return lines;
}

function markdownHeadingLevel(line: string): number | null {
  const trimmed = rustTrim(line);
  let level = 0;
  while (level < trimmed.length && trimmed[level] === '#') level += 1;
  if (level === 0 || level > 6) return null;
  const rest = trimmed.slice(level);
  return rest.length === 0 || rest.startsWith(' ') ? level : null;
}

function stripAtxClosing(text: string): string {
  const trimmed = rustTrimEnd(text);
  const stripped = trimmed.replace(/#+$/, '');
  if (stripped.length !== trimmed.length) {
    const beforeHashes = rustTrimEnd(stripped);
    if (beforeHashes.length < stripped.length && beforeHashes !== '') return beforeHashes;
  }
  return trimmed;
}

function updateFenceState(rawLine: string, fence: string | null): { fence: string | null; isFenceLine: boolean } {
  const trimmedStart = rawLine.replace(/^[\t ]+/, '');
  const marker = trimmedStart.startsWith('```') ? '```' : trimmedStart.startsWith('~~~') ? '~~~' : null;
  if (marker === null) return { fence, isFenceLine: false };
  if (fence === marker) return { fence: null, isFenceLine: true };
  if (fence === null) return { fence: marker, isFenceLine: true };
  return { fence, isFenceLine: true };
}

export function extractMarkdownHeadings(content: string): MarkdownHeadingSummary[] {
  if (content.length === 0) return [];
  const headings: MarkdownHeadingSummary[] = [];
  let fence: string | null = null;
  let pos = 0;
  let codepointOffset = 0;
  let lineNum = 1;

  while (pos <= content.length && headings.length < MAX_HEADING_OUTLINE_ITEMS) {
    const nl = content.indexOf('\n', pos);
    const lineSlice = nl === -1 ? content.slice(pos) : content.slice(pos, nl + 1);
    const rawLine = nl === -1
      ? lineSlice
      : (lineSlice.endsWith('\r\n') ? lineSlice.slice(0, -2) : lineSlice.slice(0, -1));
    const fenceState = updateFenceState(rawLine, fence);
    fence = fenceState.fence;
    if (!fenceState.isFenceLine && fence === null) {
      const trimmed = rustTrim(rawLine);
      const level = markdownHeadingLevel(trimmed);
      if (level !== null) {
        const text = stripAtxClosing(rustTrim(trimmed.slice(level)));
        if (text.length > 0) {
          headings.push({ level, text, line: lineNum, charOffset: codepointOffset });
        }
      }
    }
    if (nl === -1) break;
    codepointOffset += charCount(lineSlice);
    lineNum += 1;
    pos = nl + 1;
  }
  return headings;
}

function markdownSectionBounds(content: string, sectionTitle: string): [number, number] | null {
  const lines = rustLines(content);
  const query = rustTrim(sectionTitle);
  if (query.length === 0) return null;
  const queryHashes = /^#+/.exec(query)?.[0].length ?? 0;
  const wantLevel = queryHashes > 0 && queryHashes <= 6 ? queryHashes : null;
  const wanted = (wantLevel === null ? query : rustTrim(query.slice(wantLevel))).toLowerCase();
  if (wanted.length === 0) return null;

  let fence: string | null = null;
  let start = -1;
  let level = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] as string;
    const fenceState = updateFenceState(rawLine, fence);
    fence = fenceState.fence;
    if (fenceState.isFenceLine || fence !== null) continue;
    const trimmed = rustTrim(rawLine);
    const current = markdownHeadingLevel(trimmed);
    if (current === null) continue;
    if (start >= 0) {
      if (current <= level) {
        return [start, index];
      }
      continue;
    }
    if (wantLevel !== null && wantLevel !== current) continue;
    const title = stripAtxClosing(rustTrim(trimmed.slice(current))).toLowerCase();
    if (title === wanted || trimmed.toLowerCase() === query.toLowerCase()) {
      start = index;
      level = current;
    }
  }
  if (start < 0) return null;
  return [start, lines.length];
}

export function readMarkdownSection(content: string, sectionTitle: string): string | null {
  const lines = rustLines(content);
  const bounds = markdownSectionBounds(content, sectionTitle);
  if (bounds === null) return null;
  const [start, end] = bounds;
  return rustTrim(lines.slice(start + 1, end).join('\n'));
}

export function appendMarkdownContent(
  content: string,
  appendContent: string,
  section?: string | null,
  position?: 'section_end' | 'after_heading' | null,
): string {
  const sectionTitle = section !== undefined && section !== null && rustTrim(section).length > 0
    ? section : null;
  if (sectionTitle !== null) {
    const lines = rustLines(content);
    const bounds = markdownSectionBounds(content, sectionTitle);
    if (bounds === null) throw new Error(`章节 '${sectionTitle}' 未找到`);
    const [start, end] = bounds;
    if (position === 'after_heading') {
      return [
        ...lines.slice(0, start + 1),
        '',
        appendContent,
        ...lines.slice(start + 1),
      ].join('\n');
    }
    return [
      ...lines.slice(0, end),
      '',
      appendContent,
      ...lines.slice(end),
    ].join('\n');
  }
  return rustTrim(content).length === 0 ? appendContent : `${rustTrimEnd(content)}\n\n${appendContent}`;
}

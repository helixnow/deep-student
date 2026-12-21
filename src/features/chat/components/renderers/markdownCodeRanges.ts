/** Share the same fence rules between block splitting, streaming repair and literal-code protection. */
export function parseCodeFenceOpen(line: string): string | null {
  const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const fence = match[1];
  // Backticks in the info string make this an inline span, not an opening fence.
  if (fence[0] === '`' && line.includes('`', match[0].length)) return null;
  return fence;
}

export function isCodeFenceClose(line: string, fence: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= fence.length && trimmed[0] === fence[0] &&
    (fence[0] === '`' ? /^`+$/.test(trimmed) : /^~+$/.test(trimmed));
}

interface CodeRange {
  start: number;
  end: number;
  /** Missing delimiter at the end of the input, including its required line break. */
  closeWith?: string;
}

export function findMarkdownCodeRanges(content: string, includeOpenSpan = false): CodeRange[] {
  if (!content.includes('`') && !content.includes('~~~')) return [];
  const ranges: CodeRange[] = [];
  let open: { start: number; fence: string } | undefined;
  let start = 0;
  for (const line of content.split('\n')) {
    const end = start + line.length;
    if (open) {
      if (isCodeFenceClose(line, open.fence)) {
        ranges.push({ start: open.start, end });
        open = undefined;
      }
    } else {
      const fence = parseCodeFenceOpen(line);
      if (fence) {
        open = { start, fence };
      } else if (line.includes('`')) {
        // A shorter run inside a multi-backtick span is literal.
        let span: RegExpExecArray | null = null;
        const ticks = /`+/g;
        let run: RegExpExecArray | null;
        while ((run = ticks.exec(line))) {
          if (!span) {
            if (line[run.index - 1] !== '\\') span = run;
          } else if (run[0].length === span[0].length) {
            ranges.push({ start: start + span.index, end: start + ticks.lastIndex });
            span = null;
          }
        }
        if (includeOpenSpan && span && end === content.length) {
          ranges.push({ start: start + span.index, end, closeWith: span[0] });
        }
      }
    }
    start = end + 1;
  }
  if (open) ranges.push({ start: open.start, end: content.length, closeWith: '\n' + open.fence });
  return ranges;
}

/** Hide code before interpreting Markdown extensions, restoring only the original source. */
export function maskMarkdownCode(content: string, closeFences = false) {
  const ranges = findMarkdownCodeRanges(content);
  const parts: string[] = [];
  let cursor = 0;
  for (const [index, range] of ranges.entries()) {
    parts.push(content.slice(cursor, range.start), `\x00CB${index}\x00`);
    cursor = range.end;
  }
  parts.push(content.slice(cursor));
  return {
    text: parts.join(''),
    restore(text: string, transformInline?: (source: string) => string): string {
      if (!ranges.length) return text;
      // eslint-disable-next-line no-control-regex
      return text.replace(/\x00CB(\d+)\x00/g, (match, index) => {
        const range = ranges[Number(index)];
        if (!range) return match;
        const source = content.slice(range.start, range.end);
        if (transformInline && !range.closeWith && !source.includes('\n')) return transformInline(source);
        return closeFences && range.closeWith ? source + range.closeWith : source;
      });
    },
  };
}

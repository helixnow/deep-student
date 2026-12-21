export interface FactEdit { before: string; after: string }

/** Resolve every span on the same original line. Replacements cannot create
 * new matches or change offsets for another edit in the same decision. */
export function editFactLine(line: string, edits: readonly FactEdit[]): string | null {
  if (!edits.length) return null;
  const spans = edits.map(({ before, after }) => {
    const start = line.indexOf(before);
    return { start, end: start + before.length, unique: start === line.lastIndexOf(before), after };
  }).sort((a, b) => a.start - b.start);
  let cursor = 0;
  let result = '';
  for (const { start, end, unique, after } of spans) {
    if (!unique || start < cursor) return null;
    result += line.slice(cursor, start) + after;
    cursor = end;
  }
  return result + line.slice(cursor);
}

/**
 * The model identifies the changed assertion. The host checks a unique,
 * exact line against the version re-read in the commit transaction. Never
 * turn DELETE into an inferred UPDATE or rewrite unrelated lines.
 */
export function reviseFactLines(current: string, proposed: string | undefined, replaceLine?: string | null,
  appendLines: readonly string[] = []): string | null {
  if (!replaceLine?.trim() || !proposed?.trim() || /[\r\n]/u.test(proposed)) return null;
  const pieces = current.split(/(\r?\n)/u);
  const index = pieces.indexOf(replaceLine);
  if (index < 0 || index !== pieces.lastIndexOf(replaceLine)) return null;
  pieces[index] = proposed;
  const newline = pieces[1] ?? '\n';
  for (const line of appendLines) pieces.push(newline, line);
  return pieces.join('');
}

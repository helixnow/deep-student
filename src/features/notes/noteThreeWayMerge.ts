import { diffLines } from 'diff';

export interface LineEditHunk {
  /** Inclusive 0-based start line index in `base`. */
  baseStart: number;
  /** Exclusive 0-based end line index in `base` (`baseEnd === baseStart` for pure insertions). */
  baseEnd: number;
  /** Replacement lines produced on this side. */
  replacementLines: string[];
}

export type ThreeWayMergeHunk =
  | {
      type: 'unchanged';
      baseStart: number;
      baseEnd: number;
      lines: string[];
    }
  | {
      type: 'ours';
      baseStart: number;
      baseEnd: number;
      baseLines: string[];
      lines: string[];
    }
  | {
      type: 'theirs';
      baseStart: number;
      baseEnd: number;
      baseLines: string[];
      lines: string[];
    }
  | {
      type: 'both-identical';
      baseStart: number;
      baseEnd: number;
      baseLines: string[];
      lines: string[];
    }
  | {
      type: 'conflict';
      baseStart: number;
      baseEnd: number;
      baseLines: string[];
      oursLines: string[];
      theirsLines: string[];
    };

export type ThreeWayMergeConflictReason =
  | 'overlapping_edits'
  | 'unbalanced_block_delimiters';

export type ThreeWayMergeResult =
  | {
      status: 'clean';
      merged: string;
      appliedOursHunks: number;
      appliedTheirsHunks: number;
    }
  | {
      status: 'conflict';
      mergedWithMarkers: string;
      hunks: ThreeWayMergeHunk[];
      reason?: ThreeWayMergeConflictReason;
    };

interface NormalizedLines {
  /** Document normalized to `\n` with a trailing `\n` when non-empty (for stable `diffLines`). */
  terminated: string;
  lines: string[];
  hasTrailingNewline: boolean;
}

function normalizeToLines(raw: string): NormalizedLines {
  const lf = raw.replace(/\r\n/g, '\n');
  if (lf.length === 0) {
    return { terminated: '', lines: [], hasTrailingNewline: false };
  }
  const hasTrailingNewline = lf.endsWith('\n');
  const terminated = hasTrailingNewline ? lf : `${lf}\n`;
  const lines = terminated.slice(0, -1).split('\n');
  return { terminated, lines, hasTrailingNewline };
}

function splitTerminatedChunk(chunk: string): string[] {
  if (!chunk) return [];
  const trimmed = chunk.endsWith('\n') ? chunk.slice(0, -1) : chunk;
  return trimmed.split('\n');
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Extracts contiguous line-level edit hunks relative to `base` using `diffLines`.
 */
export function extractLineEditHunks(
  baseTerminated: string,
  sideTerminated: string,
): LineEditHunk[] {
  if (baseTerminated === sideTerminated) return [];
  const changes = diffLines(baseTerminated, sideTerminated);
  const hunks: LineEditHunk[] = [];
  let baseCursor = 0;
  let index = 0;

  while (index < changes.length) {
    const current = changes[index]!;
    if (!current.added && !current.removed) {
      baseCursor += splitTerminatedChunk(current.value).length;
      index += 1;
      continue;
    }

    let removedCount = 0;
    const replacementLines: string[] = [];
    while (index < changes.length && (changes[index]!.added || changes[index]!.removed)) {
      const part = changes[index]!;
      const partLines = splitTerminatedChunk(part.value);
      if (part.removed) {
        removedCount += partLines.length;
      } else if (part.added) {
        replacementLines.push(...partLines);
      }
      index += 1;
    }

    hunks.push({
      baseStart: baseCursor,
      baseEnd: baseCursor + removedCount,
      replacementLines,
    });
    baseCursor += removedCount;
  }

  return hunks;
}

function applyHunksToSlice(
  baseLines: readonly string[],
  sliceStart: number,
  sliceEnd: number,
  hunks: readonly LineEditHunk[],
): string[] {
  const out: string[] = [];
  let cursor = sliceStart;
  for (const hunk of hunks) {
    if (hunk.baseStart > cursor) {
      out.push(...baseLines.slice(cursor, hunk.baseStart));
    }
    out.push(...hunk.replacementLines);
    cursor = hunk.baseEnd;
  }
  if (cursor < sliceEnd) {
    out.push(...baseLines.slice(cursor, sliceEnd));
  }
  return out;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let pos = index - 1; pos >= 0 && text[pos] === '\\'; pos -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Verifies that fenced code blocks (``` / ~~~) and `$$` display math delimiters
 * remain properly paired in a Markdown document.
 */
export function hasBalancedMarkdownBlockDelimiters(markdown: string): boolean {
  const lf = markdown.replace(/\r\n/g, '\n');
  const lines = lf.split('\n');
  let openFence: { marker: '`' | '~'; length: number } | null = null;
  const nonCodeChunks: string[] = [];

  for (const line of lines) {
    if (openFence) {
      const markerChar = openFence.marker === '`' ? '`' : '~';
      const closer = new RegExp(`^ {0,3}(${markerChar}{${openFence.length},})[ \\t]*$`);
      if (closer.test(line)) {
        openFence = null;
      }
      continue;
    }

    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opener) {
      openFence = {
        marker: opener[1]![0] as '`' | '~',
        length: opener[1]!.length,
      };
      continue;
    }

    nonCodeChunks.push(line);
  }

  if (openFence !== null) {
    return false;
  }

  const prose = nonCodeChunks.join('\n');
  let mathDelimiterCount = 0;
  let cursor = 0;

  while (cursor < prose.length) {
    const ch = prose[cursor];
    if (ch === '`' && !isEscapedAt(prose, cursor)) {
      let openerEnd = cursor;
      while (openerEnd < prose.length && prose[openerEnd] === '`') openerEnd += 1;
      const runLength = openerEnd - cursor;
      const blankMatch = prose.slice(openerEnd).search(/\n[ \t]*\n/);
      const limit = blankMatch >= 0 ? openerEnd + blankMatch : prose.length;
      let probe = openerEnd;
      let closerEnd = -1;
      while (probe < limit) {
        if (prose[probe] !== '`') {
          probe += 1;
          continue;
        }
        let runEnd = probe;
        while (runEnd < limit && prose[runEnd] === '`') runEnd += 1;
        if (runEnd - probe === runLength) {
          closerEnd = runEnd;
          break;
        }
        probe = runEnd;
      }
      cursor = closerEnd >= 0 ? closerEnd : openerEnd;
      continue;
    }

    if (ch === '$' && prose[cursor + 1] === '$' && !isEscapedAt(prose, cursor)) {
      mathDelimiterCount += 1;
      cursor += 2;
      continue;
    }

    cursor += 1;
  }

  return mathDelimiterCount % 2 === 0;
}

function joinLinesWithTrailingNewline(lines: readonly string[], hasTrailingNewline: boolean): string {
  if (lines.length === 0) return '';
  const body = lines.join('\n');
  return hasTrailingNewline ? `${body}\n` : body;
}

function resolveMergedTrailingNewline(
  base: NormalizedLines,
  ours: NormalizedLines,
  theirs: NormalizedLines,
): boolean {
  if (ours.terminated === base.terminated && ours.hasTrailingNewline === base.hasTrailingNewline) {
    return theirs.hasTrailingNewline;
  }
  if (theirs.terminated === base.terminated && theirs.hasTrailingNewline === base.hasTrailingNewline) {
    return ours.hasTrailingNewline;
  }
  if (ours.hasTrailingNewline !== base.hasTrailingNewline) {
    return ours.hasTrailingNewline;
  }
  if (theirs.hasTrailingNewline !== base.hasTrailingNewline) {
    return theirs.hasTrailingNewline;
  }
  return base.hasTrailingNewline;
}

function formatHunksWithConflictMarkers(
  hunks: readonly ThreeWayMergeHunk[],
  hasTrailingNewline: boolean,
): string {
  const lines: string[] = [];
  for (const hunk of hunks) {
    if (hunk.type === 'conflict') {
      lines.push('<<<<<<< OURS');
      lines.push(...hunk.oursLines);
      lines.push('=======');
      lines.push(...hunk.theirsLines);
      lines.push('>>>>>>> THEIRS');
    } else {
      lines.push(...hunk.lines);
    }
  }
  return joinLinesWithTrailingNewline(lines, hasTrailingNewline || lines.length > 0);
}

/**
 * Line-level three-way Markdown merge (`diff3`) relative to a common `base`.
 *
 * - Automatically merges when `ours` and `theirs` modify mutually non-overlapping
 *   and non-adjacent line ranges (`hunkA.baseEnd < hunkB.baseStart`) or make identical edits.
 * - Conservatively downgrades to `'conflict'` if the merged document breaks
 *   fenced code block (``` / ~~~) or display math (`$$`) delimiter balance.
 */
export function threeWayMergeMarkdown(
  base: string,
  ours: string,
  theirs: string,
): ThreeWayMergeResult {
  const baseNorm = normalizeToLines(base);
  const oursNorm = normalizeToLines(ours);
  const theirsNorm = normalizeToLines(theirs);
  const trailingNewline = resolveMergedTrailingNewline(baseNorm, oursNorm, theirsNorm);

  const oursHunks = extractLineEditHunks(baseNorm.terminated, oursNorm.terminated);
  const theirsHunks = extractLineEditHunks(baseNorm.terminated, theirsNorm.terminated);

  const hunks: ThreeWayMergeHunk[] = [];
  let cursor = 0;
  let i = 0;
  let j = 0;
  let appliedOursHunks = 0;
  let appliedTheirsHunks = 0;
  let hasConflict = false;

  const pushUnchanged = (to: number) => {
    if (to > cursor) {
      hunks.push({
        type: 'unchanged',
        baseStart: cursor,
        baseEnd: to,
        lines: baseNorm.lines.slice(cursor, to),
      });
      cursor = to;
    }
  };

  while (i < oursHunks.length || j < theirsHunks.length) {
    const o = i < oursHunks.length ? oursHunks[i]! : null;
    const t = j < theirsHunks.length ? theirsHunks[j]! : null;

    // Strictly non-overlapping & non-adjacent: at least one unchanged base line separates o and t
    if (o && (!t || o.baseEnd < t.baseStart)) {
      pushUnchanged(o.baseStart);
      hunks.push({
        type: 'ours',
        baseStart: o.baseStart,
        baseEnd: o.baseEnd,
        baseLines: baseNorm.lines.slice(o.baseStart, o.baseEnd),
        lines: o.replacementLines.slice(),
      });
      cursor = o.baseEnd;
      appliedOursHunks += 1;
      i += 1;
      continue;
    }

    if (t && (!o || t.baseEnd < o.baseStart)) {
      pushUnchanged(t.baseStart);
      hunks.push({
        type: 'theirs',
        baseStart: t.baseStart,
        baseEnd: t.baseEnd,
        baseLines: baseNorm.lines.slice(t.baseStart, t.baseEnd),
        lines: t.replacementLines.slice(),
      });
      cursor = t.baseEnd;
      appliedTheirsHunks += 1;
      j += 1;
      continue;
    }

    // Overlapping or adjacent cluster: expand transitive closure
    const clusterStart = Math.min(o!.baseStart, t!.baseStart);
    let clusterEnd = Math.max(o!.baseEnd, t!.baseEnd);
    const clusterOurs: LineEditHunk[] = [];
    const clusterTheirs: LineEditHunk[] = [];

    let advanced = true;
    while (advanced) {
      advanced = false;
      while (i < oursHunks.length && oursHunks[i]!.baseStart <= clusterEnd) {
        // Guard pure insertion collision at clusterStart when clusterEnd === clusterStart
        const nextO = oursHunks[i]!;
        clusterOurs.push(nextO);
        if (nextO.baseEnd > clusterEnd) {
          clusterEnd = nextO.baseEnd;
          advanced = true;
        }
        i += 1;
        if (clusterOurs.length > 0 && clusterTheirs.length > 0 && clusterEnd === clusterStart) {
          // Pure insertions at exact same line index stay in this cluster without swallowing later edits
          break;
        }
      }
      while (j < theirsHunks.length && theirsHunks[j]!.baseStart <= clusterEnd) {
        const nextT = theirsHunks[j]!;
        clusterTheirs.push(nextT);
        if (nextT.baseEnd > clusterEnd) {
          clusterEnd = nextT.baseEnd;
          advanced = true;
        }
        j += 1;
        if (clusterOurs.length > 0 && clusterTheirs.length > 0 && clusterEnd === clusterStart) {
          break;
        }
      }
    }

    pushUnchanged(clusterStart);
    const baseSlice = baseNorm.lines.slice(clusterStart, clusterEnd);
    const oursClusterLines = applyHunksToSlice(baseNorm.lines, clusterStart, clusterEnd, clusterOurs);
    const theirsClusterLines = applyHunksToSlice(baseNorm.lines, clusterStart, clusterEnd, clusterTheirs);

    if (arraysEqual(oursClusterLines, theirsClusterLines)) {
      hunks.push({
        type: 'both-identical',
        baseStart: clusterStart,
        baseEnd: clusterEnd,
        baseLines: baseSlice,
        lines: oursClusterLines,
      });
      appliedOursHunks += clusterOurs.length;
      appliedTheirsHunks += clusterTheirs.length;
    } else {
      hasConflict = true;
      hunks.push({
        type: 'conflict',
        baseStart: clusterStart,
        baseEnd: clusterEnd,
        baseLines: baseSlice,
        oursLines: oursClusterLines,
        theirsLines: theirsClusterLines,
      });
    }
    cursor = clusterEnd;
  }

  pushUnchanged(baseNorm.lines.length);

  if (hasConflict) {
    return {
      status: 'conflict',
      reason: 'overlapping_edits',
      mergedWithMarkers: formatHunksWithConflictMarkers(hunks, trailingNewline),
      hunks,
    };
  }

  const mergedLines: string[] = [];
  for (const hunk of hunks) {
    if (hunk.type !== 'conflict') {
      mergedLines.push(...hunk.lines);
    }
  }
  const merged = joinLinesWithTrailingNewline(mergedLines, trailingNewline);

  if (!hasBalancedMarkdownBlockDelimiters(merged)) {
    const fullConflictHunk: ThreeWayMergeHunk = {
      type: 'conflict',
      baseStart: 0,
      baseEnd: baseNorm.lines.length,
      baseLines: baseNorm.lines.slice(),
      oursLines: oursNorm.lines.slice(),
      theirsLines: theirsNorm.lines.slice(),
    };
    return {
      status: 'conflict',
      reason: 'unbalanced_block_delimiters',
      mergedWithMarkers: formatHunksWithConflictMarkers([fullConflictHunk], trailingNewline),
      hunks: [fullConflictHunk],
    };
  }

  return {
    status: 'clean',
    merged,
    appliedOursHunks,
    appliedTheirsHunks,
  };
}

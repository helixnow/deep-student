// Focused unit tests for the decomposed pure modules under `src/canvas/`.
import { describe, expect, it } from 'vitest';
import {
  booleanFlagArg,
  canvasPageSize,
  canvasSensitivityLevel,
  companionImplicitWriteDenied,
  firstStringArg,
  managesCanvasCancellation,
  noteCasError,
  noteTruncatedReadGuard,
  optionalFolderId,
  parseAppendPosition,
  parseReplaceAll,
  requireExpectedRevision,
  stripToolNamespace,
  trimmedStringArg,
} from '../src/canvas/args.ts';
import {
  appendMarkdownContent,
  extractMarkdownHeadings,
  readMarkdownSection,
} from '../src/canvas/markdown-sections.ts';
import { ReadCoverageTracker } from '../src/canvas/read-actions.ts';
import {
  indexMindmapNodesForReview,
  locateQuoteRangeInMarkdown,
  normalizeReviewFindingInput,
} from '../src/canvas/review-action.ts';

describe('canvas/args helpers', () => {
  it('strips tool namespaces and maps sensitivity & cancellation flags', () => {
    expect(stripToolNamespace('builtin-note_set')).toBe('note_set');
    expect(stripToolNamespace('mcp_note_read')).toBe('note_read');
    expect(stripToolNamespace('note_links')).toBe('note_links');
    expect(canvasSensitivityLevel('builtin-note_set')).toBe('high');
    expect(canvasSensitivityLevel('mcp_note_create')).toBe('medium');
    expect(canvasSensitivityLevel('note_read')).toBe('low');
    expect(managesCanvasCancellation('builtin-note_append')).toBe(true);
    expect(managesCanvasCancellation('note_delete')).toBe(false);
  });

  it('resolves alias arguments and validates pagination/position/replace_all', () => {
    expect(trimmedStringArg({ note_id: '  n1  ' }, 'noteId', 'note_id')).toBe('n1');
    expect(trimmedStringArg({ noteId: '   ', note_id: 'n2' }, 'noteId', 'note_id')).toBe('n2');
    expect(firstStringArg({ quotedText: '  keep spaces  ' }, 'quoted_text', 'quotedText')).toBe('  keep spaces  ');
    expect(booleanFlagArg({ include_links: false, includeLinks: true }, 'include_links', 'includeLinks')).toBe(false);
    expect(booleanFlagArg({ includeLinks: true }, 'include_links', 'includeLinks')).toBe(true);
    expect(booleanFlagArg({ isRegex: null, is_regex: true }, 'isRegex', 'is_regex')).toBe(true);
    expect(booleanFlagArg({ include_unresolved: null, includeUnresolved: true }, 'include_unresolved', 'includeUnresolved')).toBe(true);
    expect(booleanFlagArg({ include_links: null, includeLinks: true }, 'include_links', 'includeLinks')).toBe(true);
    expect(booleanFlagArg({ favoritesOnly: null, favorites_only: true }, 'favoritesOnly', 'favorites_only')).toBe(true);
    expect(booleanFlagArg({ isRegex: null, is_regex: null }, 'isRegex', 'is_regex')).toBe(false);
    expect(optionalFolderId({ folder_id: '  fld_1  ' }, false)).toBe('fld_1');
    expect(optionalFolderId({ folderId: '  fld_2  ', folder_id: 'fld_1' }, true)).toBe('fld_2');
    expect(optionalFolderId({ folder_id: null, folderId: 'fld_1' }, false)).toBe('fld_1');
    expect(optionalFolderId({ folderId: null, folder_id: 'fld_2' }, true)).toBe('fld_2');
    expect(optionalFolderId({ folder_id: null, folderId: null }, false)).toBeUndefined();
    expect(optionalFolderId({ folder_id: '   ', folderId: 'fld_1' }, false)).toBeUndefined();

    expect(canvasPageSize({ page_size: 0 }, 10)).toBe(1);
    expect(canvasPageSize({ page_size: 999 }, 10)).toBe(20);
    expect(canvasPageSize({ limit: 7 }, 10)).toBe(7);
    expect(canvasPageSize({ page_size: 'bad' }, 10)).toBe(10);

    expect(parseAppendPosition({})).toBeNull();
    expect(parseAppendPosition({ position: 'after_heading' })).toBe('after_heading');
    expect(() => parseAppendPosition({ position: 'top' })).toThrow('无效的 position 参数');

    expect(parseReplaceAll({})).toBeUndefined();
    expect(parseReplaceAll({ replaceAll: false })).toBe(false);
    expect(() => parseReplaceAll({ replace_all: 'yes' })).toThrow('replace_all 必须是布尔值');

    expect(() => requireExpectedRevision({}, 'missing occ')).toThrow('NOTE_OCC_REQUIRED');
    expect(requireExpectedRevision({ expectedUpdatedAt: ' 2026-01-01T00:00:00Z ' }, 'req')).toBe('2026-01-01T00:00:00Z');
  });

  it('formats structured guard & CAS error JSON payloads', () => {
    const truncated = JSON.parse(noteTruncatedReadGuard('n1', 20_000, 12_000)) as Record<string, unknown>;
    expect(truncated.code).toBe('NOTE_TRUNCATED_READ_GUARD');
    expect(truncated.readCoverageChars).toBe(12_000);
    expect(truncated.retryable).toBe(false);

    const companion = JSON.parse(companionImplicitWriteDenied('note_set', 'n_comp')) as Record<string, unknown>;
    expect(companion.code).toBe('COMPANION_READ_ONLY');
    expect(companion.inferredNoteId).toBe('n_comp');

    const conflictErr = JSON.parse(noteCasError('op', 'boom', true)) as Record<string, unknown>;
    expect(conflictErr.code).toBe('NOTE_CONFLICT');
    const writeErr = JSON.parse(noteCasError('op', 'disk full', false)) as Record<string, unknown>;
    expect(writeErr.code).toBe('NOTE_WRITE_FAILED');
  });
});

describe('canvas/markdown-sections helpers', () => {
  it('extracts headings while ignoring fenced code blocks and closing ATX hashes', () => {
    const doc = [
      '# Title ###',
      '```md',
      '## Not A Heading',
      '```',
      '~~~',
      '### Also Ignored',
      '~~~',
      '## Section 😀',
      'body',
    ].join('\n');

    const headings = extractMarkdownHeadings(doc);
    expect(headings).toEqual([
      { level: 1, text: 'Title', line: 1, charOffset: 0 },
      { level: 2, text: 'Section 😀', line: 8, charOffset: Array.from(doc.slice(0, doc.indexOf('## Section'))).length },
    ]);
  });

  it('reads and appends to sections cleanly at section_end and after_heading', () => {
    const doc = '# Top\n\n## Alpha\nline 1\n\n## Beta\nline 2';
    expect(readMarkdownSection(doc, 'Alpha')).toBe('line 1');
    expect(readMarkdownSection(doc, '## Beta')).toBe('line 2');
    expect(readMarkdownSection(doc, 'Missing')).toBeNull();

    const afterHeading = appendMarkdownContent(doc, 'inserted', 'Alpha', 'after_heading');
    expect(afterHeading).toContain('## Alpha\n\ninserted\nline 1');

    const atEnd = appendMarkdownContent(doc, 'tail', 'Alpha', 'section_end');
    expect(atEnd).toContain('line 1\n\n\ntail\n## Beta');

    expect(appendMarkdownContent('', 'first')).toBe('first');
    expect(() => appendMarkdownContent(doc, 'x', 'Nope')).toThrow("章节 'Nope' 未找到");
  });
});

describe('canvas/read-actions ReadCoverageTracker', () => {
  it('coalesces contiguous and out-of-order intervals and evicts oldest entry at cap', () => {
    const tracker = new ReadCoverageTracker(2);
    tracker.record('s1', 'n1', 'v1', 12_000, 20_000);
    expect(tracker.contiguousPrefix('s1', 'n1', 'v1')).toBe(0);

    tracker.record('s1', 'n1', 'v1', 0, 12_000);
    expect(tracker.contiguousPrefix('s1', 'n1', 'v1')).toBe(20_000);

    tracker.record('', 'n2', 'v1', 0, 5_000);
    expect(tracker.contiguousPrefix('', 'n2', 'v1')).toBe(5_000);

    // Adding a 3rd key evicts the oldest key ('s1::n1::v1')
    tracker.record('s2', 'n3', 'v1', 0, 3_000);
    expect(tracker.contiguousPrefix('s1', 'n1', 'v1')).toBe(0);
    expect(tracker.contiguousPrefix('', 'n2', 'v1')).toBe(5_000);
    expect(tracker.contiguousPrefix('s2', 'n3', 'v1')).toBe(3_000);
  });
});

describe('canvas/review-action pure helpers', () => {
  it('normalizes review findings and validates required anchor fields', () => {
    const noteFinding = normalizeReviewFindingInput({
      severity: 'WARNING',
      section: 'Intro',
      quoted_text: 'old phrase',
      explanation: 'clarify wording',
      suggestedReplacement: 'new phrase',
    }, 0, 'note');
    expect(noteFinding).toEqual({
      id: 'finding_1',
      severity: 'warning',
      blockId: null,
      section: 'Intro',
      quotedText: 'old phrase',
      nodeId: null,
      explanation: 'clarify wording',
      suggestedReplacement: 'new phrase',
    });

    expect(() => normalizeReviewFindingInput({ explanation: 'no anchor' }, 0, 'note')).toThrow('quoted_text');
    expect(() => normalizeReviewFindingInput({ explanation: 'no anchor' }, 0, 'mindmap')).toThrow('node_id');
  });

  it('locates quotes inside a section body and falls back to heading lines starting with #', () => {
    const md = '# Root\n\n## Alpha\nalpha quote\n\n## Beta\nalpha quote';
    const betaRange = locateQuoteRangeInMarkdown(md, 'Beta', 'alpha quote');
    expect(betaRange).not.toBeNull();
    expect(betaRange!.start).toBeGreaterThan(md.indexOf('## Beta'));

    const headingRange = locateQuoteRangeInMarkdown(md, 'Alpha', '## Alpha');
    expect(headingRange).toEqual({ start: md.indexOf('## Alpha'), end: md.indexOf('## Alpha') + '## Alpha'.length });
  });

  it('indexes mindmap trees with bounded ancestry and ignores malformed JSON safely', () => {
    expect(indexMindmapNodesForReview('{bad json').size).toBe(0);

    // Build a 12-level deep chain to verify ancestry is bounded to 8 items ([root, ...last7])
    let current: Record<string, unknown> = { id: 'n11', text: 'Leaf', children: [] };
    for (let i = 10; i >= 0; i -= 1) {
      current = { id: `n${i}`, text: `Node ${i}`, children: [current] };
    }
    const index = indexMindmapNodesForReview(JSON.stringify({ root: current }));
    expect(index.size).toBe(12);
    const leaf = index.get('n11');
    expect(leaf).toBeDefined();
    expect(leaf!.ancestry).toHaveLength(8);
    expect(leaf!.ancestry[0]!.id).toBe('n0');
    expect(leaf!.ancestry[7]!.id).toBe('n10');
  });
});

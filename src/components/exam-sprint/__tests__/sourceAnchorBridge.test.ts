import { describe, expect, it } from 'vitest';
import { normalizeSprintAnchorInput, resolveItemSourceAnchors } from '../sourceAnchorBridge';
import type { SprintCompoundQueueItem } from '../sprintContracts';

describe('Sprint source links', () => {
  it.each([
    'pdf/book?page=0', 'pdf/book?p=-1', 'pdf/book?page=2.5', 'pdf/book?page=2&page=5',
    'pdf/book?p=1&page=2', 'media/m?t=1000&startMs=2000', 'media/m?ms=-1',
    'media/m?t=1.5', 'media/m?t=0&end=-1', 'media/m?t=1&endMs=0.5', 'media/m?t=2&end=1',
    'media/m?startMs=2&endMs=1', 'note/n?block=a&blockId=b', 'qbank/e?q=1&question=2',
    'pdf/book?page=2&rect=0,0,,1', 'pdf/book?page=2&rect=0,0,1', 'pdf/book?p=1&rect=0,0,1.2,1',
    'pdf/book?page=1&rect=0.4,0.4,0.8,0.8', 'pdf/book?page=1&rect=0,0,0,1',
    'note/', 'note//n', 'note/n/extra', 'note/n/', 'note/n#fragment', 'note/%20n', 'note/n%20',
    'note/.', 'note/%2E%2e', 'note/..%2Fn', 'note/n%2Fother', 'note/n%5Cother', 'note/n\\other',
    'note/%E0%A4', 'note/n?block=%zz', 'note/n?heading=%E0%A4', 'note/n?label=a&label=b',
    'note/n??alias=other&blockId=b', 'note/n?alias=other&?alias=other', 'pdf/book??page=2', 'note/n??',
  ])('rejects malformed links even inside a usable envelope (%s)', path => {
    const anchorUri = 'ds-anchor://v1/' + path;
    expect(normalizeSprintAnchorInput(anchorUri)).toBeNull();
    expect(normalizeSprintAnchorInput({ kind: 'note', resourceId: 'valid', anchorUri })).toBeNull();
  });

  it('normalizes documented aliases before semantic parsing and preserves exact positions', () => {
    expect(normalizeSprintAnchorInput('ds-anchor://v1/pdf/f?p=2&page=2&rect=0,0,0.5,0.5')?.semanticAnchor)
      .toMatchObject({ page: 2, rect: { x: 0, y: 0, w: 0.5, h: 0.5 } });
    expect(normalizeSprintAnchorInput('ds-anchor://v1/media/m?ms=12&startMs=12&endMs=19'))
      .toMatchObject({ startMs: 12, endMs: 19, canonicalUri: 'ds-anchor://v1/media/m?t=12&end=19' });
    expect(normalizeSprintAnchorInput('ds-anchor://v1/note/n?blockId=b&heading=Intro')?.semanticAnchor)
      .toMatchObject({ blockId: 'b', heading: 'Intro' });
    expect(normalizeSprintAnchorInput('ds-anchor://v1/mindmap/m?nodeId=n')?.nodeId).toBe('n');
    expect(normalizeSprintAnchorInput('ds-anchor://v1/qbank/e?question=Q&questionId=Q')?.questionId).toBe('Q');
  });

  it('orders validated card locations ahead of supplementary lists', () => {
    const item = {
      kind: 'fsrs_card',
      fields: {
        _source_anchor: 'ds-anchor://v1/note/n?block=b&quote=Intro',
        SourceAnchorUri: 'ds-anchor://v1/pdf/book?page=3',
        SourceAnchors: JSON.stringify(['ds-anchor://v1/media/m?t=200']),
      },
    } as SprintCompoundQueueItem;
    const anchors = resolveItemSourceAnchors(item);
    expect(anchors.map(anchor => anchor.resourceId)).toEqual(['n', 'book', 'm']);
    expect(anchors[0]?.quote).toBe('Intro');
  });

  it('skips invalid primary, supplemental and excerpt links independently', () => {
    const invalid = 'ds-anchor://v1/pdf/..%2Fbook?page=2';
    const item = {
      kind: 'fsrs_card',
      sourceAnchor: { kind: 'pdf', resourceId: 'book', page: 2, anchorUri: invalid },
      fields: {
        _source_anchor: invalid, SourceAnchorUri: 'ds-anchor://v1/note/n?blockId=b',
        source_anchor_uri: 'ds-anchor://v1/mindmap/m?nodeId=leaf',
        _source_anchors_extra: JSON.stringify([invalid, 'ds-anchor://v1/pdf/book?p=2']),
        AnchorsJson: JSON.stringify(['ds-anchor://v1/media/m?t=5&end=4', 'ds-anchor://v1/media/m?ms=8']),
        Excerpts: JSON.stringify([{ anchorUri: invalid }, { anchor: { kind: 'note', resourceId: 'a/b' } }]),
      },
    } as SprintCompoundQueueItem;
    const anchors = resolveItemSourceAnchors(item);
    expect(anchors.map(anchor => anchor.semanticAnchor)).toEqual([
      { kind: 'note', resourceId: 'n', blockId: 'b' },
      { kind: 'mindmap', resourceId: 'm', nodeId: 'leaf' },
      { kind: 'pdf', resourceId: 'book', page: 2 },
      { kind: 'media', resourceId: 'm', startMs: 8 },
    ]);
  });

  it('rejects reversed structured media ranges and invalid structured pages before sanitization', () => {
    expect(normalizeSprintAnchorInput({ kind: 'media', resourceId: 'm1', startMs: 2200, endMs: 1000 })).toBeNull();
    expect(normalizeSprintAnchorInput({ kind: 'media', resourceId: 'm1', startMs: -1, endMs: 500 })).toBeNull();
    expect(normalizeSprintAnchorInput({ kind: 'pdf', resourceId: 'book', page: 0 })).toBeNull();
    expect(normalizeSprintAnchorInput({
      kind: 'media', resourceId: 'm1', startMs: 2200, endMs: 1000,
      anchorUri: 'ds-anchor://v1/media/m1?t=2200',
    })?.semanticAnchor).toEqual({ kind: 'media', resourceId: 'm1', startMs: 2200 });
  });
});

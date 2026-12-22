import { expect, describe, it, vi } from 'vitest';
import type { DstuNode } from '@/dstu/types';
import { bindSearchQuery, pageSummary, searchLocations, selectedLocation, restoredLocationIndex } from '@/dstu/searchLocations';
import { receiveLibraryPdfSearch, requestLibraryPdfSearch } from '@/events/libraryPdfSearch';
import { findLibraryPdfHit } from '@/features/pdf/pdfSearch';
import { handleFinderKeyDown, type FinderKeyDownContext } from '@/features/learning-hub/sidebar/finderKeyboardShortcuts';

const pdf = {
  id: 'file_1', sourceId: 'file_1', path: '/file_1', type: 'textbook', name: 'lesson.pdf',
  createdAt: 1, updatedAt: 1,
  metadata: {
    snippet: 'fair coin entropy', matchSource: 'index', searchLocations: [
      { page: 8, snippet: 'fair coin entropy' },
      { page: 63, snippet: 'loaded coin entropy below' },
      { page: -1, snippet: 'entropy' }, { page: 9, snippet: 'obsolete' },
    ],
  },
} as const;
const ready = bindSearchQuery(pdf, ' entropy ');

describe('library location handoff', () => {
  it('retains a selected page, rejects malformed or mismatched hits and never treats stale index notes as live', () => {
    expect(pageSummary(ready)).toBe('p. 8, 63');
    expect(selectedLocation(ready)).toMatchObject({ page: 8 });
    expect(selectedLocation({ ...ready, metadata: { ...ready.metadata, locationIndex: 1 } })).toMatchObject({ page: 63 });
    expect(searchLocations(bindSearchQuery(pdf, 'nothing'))).toEqual([]);
    expect(searchLocations(bindSearchQuery({ ...pdf, type: 'note' }, 'entropy'))).toEqual([]);
    const note: DstuNode = { ...pdf, type: 'note', metadata: { snippet: 'coin entropy', searchLocations: [
      { snippet: 'coin entropy', offset: 5, before: 'coin ', after: '' },
      { snippet: 'loaded entropy!', offset: 7, before: 'loaded ', after: '!' },
    ] } };
    expect(searchLocations(bindSearchQuery(note, 'entropy'))[1]).toMatchObject({
      kind: 'note', match: { index: 1, before: 'loaded ', after: '!' },
    });
  });

  it('restores a PDF excerpt after a silent progress update only if identity, query, page and content still agree', () => {
    const location = searchLocations(ready)[1]!;
    const saved = { id: ready.id, location };
    const fresh = { ...ready, updatedAt: 4, metadata: { ...ready.metadata } };
    expect(restoredLocationIndex(fresh, saved)).toBe(1);
    expect(restoredLocationIndex({ ...fresh, id: 'other' }, saved)).toBe(-1);
    expect(restoredLocationIndex(bindSearchQuery(fresh, 'coin'), saved)).toBe(-1);
    for (const change of [{ page: 9 }, { snippet: 'new entropy' }]) {
      const metadata = { ...fresh.metadata, searchLocations: [{ ...pdf.metadata.searchLocations[1], ...change }] };
      expect(restoredLocationIndex({ ...fresh, metadata }, saved)).toBe(-1);
    }
  });

  it('checks the current page and context, including multiple occurrences on one page', () => {
    const target = { page: 63, query: 'entropy', snippet: 'loaded coin entropy below' };
    const hits = [
      { pageIndex: 8, text: target.snippet, offset: 12 },
      { pageIndex: 63, text: 'fair coin entropy', offset: 10 },
    ];
    expect(findLibraryPdfHit(hits, target)).toBe(-1);
    expect(findLibraryPdfHit([...hits, { pageIndex: 63, text: 'loaded coin entropy\nbelow', offset: 12 }], target)).toBe(2);
  });

  it('distinguishes repeated exercises by the full excerpt and rejects ambiguous matches', () => {
    const common = 'same 123456789012 entropy below in the notes.';
    const text = `Course A: ${common} Course B: ${common}`;
    const hits = [...text.matchAll(/entropy/g)].map(m => ({ pageIndex: 2, text, offset: m.index }));
    const target = { page: 2, query: 'entropy', snippet: `…Course B: ${common}` };
    expect(findLibraryPdfHit(hits, target)).toBe(1);
    expect(findLibraryPdfHit(hits, { ...target, snippet: common })).toBe(-1);
  });

  it('only delivers the latest request, once, to the intended PDF in the intended window', () => {
    const target = { kind: 'pdf', page: 8, query: 'coin', snippet: 'fair coin' } as const;
    const onTarget = vi.fn();
    requestLibraryPdfSearch('win', pdf.id, target);
    requestLibraryPdfSearch('win', pdf.id, { ...target, page: 63 });
    receiveLibraryPdfSearch('other', [pdf.id], onTarget)();
    receiveLibraryPdfSearch('win', ['file_2'], onTarget)();
    expect(onTarget).not.toHaveBeenCalled();
    receiveLibraryPdfSearch('win', [pdf.id], onTarget)();
    receiveLibraryPdfSearch('win', [pdf.id], onTarget)();
    expect(onTarget).toHaveBeenCalledTimes(1);
    expect(onTarget.mock.calls[0][0].page).toBe(63);
  });

  it('ignores a palette shortcut forwarded to Window while an unrelated Finder remains mounted', () => {
    const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true });
    window.dispatchEvent(event);
    const context = { containerRef: { current: document.createElement('div') } } as FinderKeyDownContext;
    expect(() => handleFinderKeyDown(context, event)).not.toThrow();
    expect(event.defaultPrevented).toBe(false);
  });
});

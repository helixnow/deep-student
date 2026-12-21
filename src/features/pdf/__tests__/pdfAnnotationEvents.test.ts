import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listen: vi.fn(),
  callback: undefined as undefined | ((event: { payload: Record<string, unknown> }) => void),
  unlisten: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

import {
  PDF_ANNOTATIONS_CHANGED_EVENT,
  matchesPdfAnnotationResource,
  mergePdfHighlightChanges,
  resolvePdfAnnotationSaveBaseline,
  subscribePdfAnnotationChanges,
} from '../pdfAnnotationEvents';

describe('PDF annotation refresh events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.callback = undefined;
    mocks.listen.mockImplementation(async (_event: string, callback: typeof mocks.callback) => {
      mocks.callback = callback;
      return mocks.unlisten;
    });
  });

  it('matches both canonical paths and textbook ids without cross-resource refreshes', () => {
    expect(matchesPdfAnnotationResource('/folder/file_123', { resource_path: '/folder/file_123' })).toBe(true);
    expect(matchesPdfAnnotationResource('/folder/file_123', { textbook_id: 'file_123' })).toBe(true);
    expect(matchesPdfAnnotationResource('/folder/file_123', { textbook_id: 'file_999' })).toBe(false);
  });

  it('subscribes to the real event and forwards only matching committed changes', async () => {
    const onChange = vi.fn();
    const unlisten = await subscribePdfAnnotationChanges('/folder/file_123', onChange);

    expect(mocks.listen).toHaveBeenCalledWith(PDF_ANNOTATIONS_CHANGED_EVENT, expect.any(Function));
    mocks.callback?.({ payload: { textbook_id: 'file_other', updated_at: 'rev-1' } });
    expect(onChange).not.toHaveBeenCalled();

    const payload = { textbook_id: 'file_123', kind: 'highlights', updated_at: 'rev-2' };
    mocks.callback?.({ payload });
    expect(onChange).toHaveBeenCalledWith(payload);

    unlisten();
    expect(mocks.unlisten).toHaveBeenCalledOnce();
  });

  it('recovers OCC conflicts while allowing unrelated textbook revisions', () => {
    const committed = [{ id: 'hl-1', text: 'old' }];
    expect(
      resolvePdfAnnotationSaveBaseline('rev-1', JSON.stringify(committed), 'rev-2', committed),
    ).toEqual({ status: 'save', expectedRevision: 'rev-2' });

    const external = [{ id: 'hl-1', text: 'external edit' }];
    expect(
      resolvePdfAnnotationSaveBaseline('rev-1', JSON.stringify(committed), 'rev-2', external),
    ).toEqual({ status: 'reload', revision: 'rev-2', highlights: external });

    expect(resolvePdfAnnotationSaveBaseline(null, '[]', 'rev-2', [])).toEqual({
      status: 'missing_revision',
    });
  });
});

describe('merging simultaneous PDF edits', () => {
  const original = {
    id: 'hl-reader', pageIndex: 2, text: 'A repeated quote', color: '#fef08a',
    rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }],
    createdAt: 1, coordVersion: 2, comment: 'Before', updatedAt: 2,
  };
  const recolored = {
    ...original, color: '#bbf7d0',
    rects: [{ width: 0.3, height: 0.04, y: 0.2, x: 0.1 }],
  };
  const edited = { ...original, comment: 'After', updatedAt: 5 };

  it.each([true, false])('keeps independent color and note changes in either order (local note %s)', localNote => {
    const remote = localNote ? recolored : edited;
    const local = localNote ? edited : recolored;
    const removed = { ...original, id: 'removed' };
    const added = { ...original, id: 'added' };
    const result = mergePdfHighlightChanges([original, removed], [local, removed], [added, remote]);
    expect(result).toEqual({
      highlights: [added, { ...edited, color: recolored.color }],
      conflicts: new Set(),
    });
  });

  it('preserves an explicit clear and does not treat matching comments as a conflict over their timestamps', () => {
    const cleared = { ...edited, comment: undefined };
    const result = mergePdfHighlightChanges([original], [cleared], [recolored]);
    expect(result?.highlights).toEqual([{ ...cleared, color: recolored.color }]);
    expect(result?.conflicts.size).toBe(0);

    const later = { ...edited, updatedAt: 10 };
    expect(mergePdfHighlightChanges([original], [edited], [later]))
      .toEqual({ highlights: [later], conflicts: new Set() });
  });

  it('retains remote deletes, competing notes, and changed anchors, while saving other edits', () => {
    for (const remote of [
      [], [{ ...original, comment: 'Other writer', updatedAt: 3 }],
      [{ ...recolored, pageIndex: 3 }], [{ ...recolored, text: 'Another quote' }],
      [{ ...recolored, rects: [{ ...original.rects[0]!, y: 0.3 }] }],
      [{ ...recolored, coordVersion: 1 }], [{ ...recolored, createdAt: 42 }],
    ]) {
      const added = { ...original, id: 'new' };
      expect(mergePdfHighlightChanges([original], [edited, added], remote))
        .toEqual({ highlights: [...remote, added], conflicts: new Set([original.id]) });
    }
    expect(mergePdfHighlightChanges([original], [], [edited]))
      .toEqual({ highlights: [edited], conflicts: new Set([original.id]) });
    expect(mergePdfHighlightChanges([original], [recolored], [{ ...original, color: '#fecaca' }])?.conflicts)
      .toEqual(new Set([original.id]));
  });

  it('never guesses which duplicate annotation to edit or remove', () => {
    expect(mergePdfHighlightChanges([original], [edited], [original, recolored])).toBeNull();
    expect(mergePdfHighlightChanges([original, recolored], [edited], [original])).toBeNull();
    expect(mergePdfHighlightChanges([original], [edited, recolored], [original])).toBeNull();
  });
});

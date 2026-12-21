import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePdfProcessingStore } from '../pdfProcessingStore';

const store = () => usePdfProcessingStore.getState();
const file = 'file_scan';

describe('PDF progress and completion ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store().clear();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the page and modes when old progress arrives and ignores duplicates', () => {
    const progress = { stage: 'ocr_processing' as const, currentPage: 3, percent: 70, readyModes: ['image' as const] };
    store().update(file, progress);
    const first = store().get(file);
    store().update(file, { ...progress, currentPage: 2, percent: 45, readyModes: [] });
    expect(store().get(file)).toBe(first);
    store().update(file, progress);
    expect(store().get(file)).toBe(first);
    store().update(file, { stage: 'vector_indexing', percent: 75 });
    expect(store().get(file)?.currentPage).toBeUndefined();
  });

  it('preserves failure details on both completion channels and rejects late pending or success', () => {
    store().update(file, { stage: 'completed_with_issues', error: '1 page failed', readyModes: ['ocr'], percent: 100 });
    const first = store().get(file);
    store().setCompleted(file, ['ocr'], 'completed_with_issues');
    store().setCompleted(file, [], 'completed');
    store().update(file, { stage: 'pending', percent: 0 });
    expect(store().get(file)).toBe(first);
  });

  it('does not let an old cleanup or late error remove a successful retry', () => {
    store().setCompleted(file, ['image'], 'completed_with_issues');
    vi.advanceTimersByTime(50_000);
    store().setFullStatus(file, { stage: 'pending', readyModes: ['image'], percent: 0 });
    store().setCompleted(file, ['image', 'ocr']);
    store().setError(file, 'obsolete');
    vi.advanceTimersByTime(10_000);
    expect(store().get(file)).toMatchObject({ stage: 'completed', readyModes: ['image', 'ocr'] });
    vi.advanceTimersByTime(50_000);
    expect(store().get(file)).toBeUndefined();
  });

  it('does not expire an unresolved partial result while the viewer is open', () => {
    store().setCompleted(file, ['image'], 'completed_with_issues');
    vi.advanceTimersByTime(70_000);
    expect(store().get(file)?.stage).toBe('completed_with_issues');
  });
});

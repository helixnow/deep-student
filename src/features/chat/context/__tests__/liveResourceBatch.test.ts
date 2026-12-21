import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { batchGetResources, makeCacheKey, resolveCache } from '../vfsRefApiEnhancements';
import type { VfsResourceRef } from '../vfsRefTypes';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const note: VfsResourceRef = { sourceId: 'note_a', resourceHash: 'a'.repeat(64), name: 'A', type: 'note' };
const current = { ...note, found: true, path: '/A', content: 'edited' };
const removed = { ...note, found: false, path: '' };

afterEach(() => {
  resolveCache.clear();
  vi.clearAllMocks();
});

describe('live references at send time', () => {
  it('reads edited, trashed and restored content even with a warm preview cache', async () => {
    resolveCache.set(makeCacheKey(note.sourceId, note.resourceHash), { ...current, content: 'old' });
    vi.mocked(invoke).mockResolvedValueOnce([current]).mockResolvedValueOnce([removed]).mockResolvedValueOnce([current]);
    for (const expected of [current, removed, current]) {
      expect(await batchGetResources([note])).toMatchObject({ ok: true, value: [expected] });
    }
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('keeps distinct selections of one source in their original positions in one call', async () => {
    const refs: VfsResourceRef[] = [
      { ...note, type: 'retrieval', snippet: 'one' }, note,
      { ...note, type: 'retrieval', snippet: 'two' },
    ];
    const rows = [
      { ...current, type: 'retrieval', content: 'one' }, removed,
      { ...current, type: 'retrieval', content: 'two' },
    ];
    vi.mocked(invoke).mockResolvedValueOnce(rows);
    expect(await batchGetResources(refs)).toMatchObject({ ok: true, value: rows });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('vfs_resolve_resource_refs', { refs });
  });
});

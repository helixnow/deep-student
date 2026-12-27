import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('restores only unbroken undo chains and stops writing after the first user edit', async () => {
  const storage = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key), setItem, removeItem: (key: string) => storage.delete(key) });
  const edits = await import('../composerEdits');
  const a = edits.composerUndoChain('a');
  const b = edits.composerUndoChain('b');
  vi.resetModules();
  const restored = await import('../composerEdits');
  expect(restored.matchesComposerUndo('a', a)).toBe(true);
  restored.recordComposerEdit('a');
  setItem.mockClear();
  for (let i = 0; i < 100; i++) restored.recordComposerEdit('a');
  expect(setItem).not.toHaveBeenCalled();
  vi.resetModules();
  const reloaded = await import('../composerEdits');
  expect(reloaded.matchesComposerUndo('a', a)).toBe(false);
  expect(reloaded.matchesComposerUndo('b', b)).toBe(true);
  expect(reloaded.composerUndoChain('a')).not.toBe(a);
});

it('bounds undo identities while retaining the recently used chain', async () => {
  vi.stubGlobal('sessionStorage', undefined);
  const edits = await import('../composerEdits');
  const recent = edits.composerUndoChain('recent');
  const oldest = edits.composerUndoChain('oldest');
  for (let i = 0; i < 18; i++) edits.composerUndoChain(String(i));
  expect(edits.composerUndoChain('recent')).toBe(recent);
  edits.composerUndoChain('new');
  expect(edits.matchesComposerUndo('oldest', oldest)).toBe(false);
  expect(edits.matchesComposerUndo('recent', recent)).toBe(true);
  vi.resetModules();
  expect((await import('../composerEdits')).matchesComposerUndo('recent', recent)).toBe(false);
});

it('discards the stale snapshot if storage fills while invalidating a draft', async () => {
  const storage = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key), setItem, removeItem: (key: string) => storage.delete(key) });
  const edits = await import('../composerEdits');
  const a = edits.composerUndoChain('a');
  const b = edits.composerUndoChain('b');
  setItem.mockImplementationOnce(() => { throw new Error('Storage full'); });
  edits.recordComposerEdit('a');
  expect(edits.matchesComposerUndo('a', a)).toBe(false);
  expect(edits.matchesComposerUndo('b', b)).toBe(true);
  vi.resetModules();
  expect((await import('../composerEdits')).matchesComposerUndo('a', a)).toBe(false);
});

it('keeps legacy inverses limited to untouched sessions, including after reload and eviction', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('sessionStorage', undefined);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const edits = await import('../composerEdits');
  edits.recordComposerEdit('a');
  expect(edits.matchesComposerUndo('a', '')).toBe(false);
  vi.resetModules();
  const restored = await import('../composerEdits');
  expect(restored.allowsLegacyComposerUndo('a')).toBe(false);
  expect(restored.allowsLegacyComposerUndo('b')).toBe(true);
  for (let i = 0; i < 21; i++) restored.recordComposerEdit(String(i));
  vi.resetModules();
  expect((await import('../composerEdits')).allowsLegacyComposerUndo('a')).toBe(false);
});

it('refuses legacy undo after a quota error, but keeps modern writes usable', async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => {
      if (value.length > 4) throw new Error('quota');
      storage.set(key, value);
    },
  });
  const edits = await import('../composerEdits');
  edits.recordComposerEdit('same');
  vi.resetModules();
  const reopened = await import('../composerEdits');
  expect(reopened.allowsLegacyComposerUndo('same')).toBe(false);
  const { current } = reopened.commitComposerUndo('same');
  expect(reopened.matchesComposerUndo('same', current)).toBe(true);
});

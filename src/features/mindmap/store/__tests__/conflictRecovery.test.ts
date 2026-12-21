import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../api/mindmapApi';
import type { MindMapDocument, VfsMindMap } from '../../types';
import { createMindMapStore, type MindMapStoreApi } from '../mindmapStore';
import {
  readConflictSnapshot, readDraft, removeConflictSnapshot, removeDraftFromStorage,
} from '../mindmapDraftStorage';

vi.mock('../../api/mindmapApi', () => ({
  getMindMap: vi.fn(), getMindMapContent: vi.fn(), updateMindMap: vi.fn(), createMindMap: vi.fn(),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const id = 'mm_conflict_recovery';
const metadata = (revision: number): VfsMindMap => ({
  id, title: 'Test', resourceId: 'res_test', isFavorite: false, defaultView: 'mindmap',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: `2026-01-01T00:00:0${revision}.000Z`,
});
const doc = (text: string): MindMapDocument => ({
  version: '1.0', root: { id: 'root', text, children: [] },
  meta: { createdAt: metadata(1).createdAt },
});
let store: MindMapStoreApi;
const get = () => store.getState();

function remote(text: string, revision: number) {
  vi.mocked(api.getMindMap).mockResolvedValue(metadata(revision));
  vi.mocked(api.getMindMapContent).mockResolvedValue(JSON.stringify(doc(text)));
}

async function reopen() {
  get().destroy();
  store = createMindMapStore();
  await get().loadMindMap(id);
}

async function openStaleDraft() {
  get().updateNode('root', { text: 'Local' });
  get().saveDraftSync();
  remote('Remote', 2);
  await reopen();
  expect(get().document.root.text).toBe('Remote');
  expect(get().conflictSnapshot?.document.root.text).toBe('Local');
}

function limitStorage(maxLength = 0) {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    const storage = window[key];
    vi.stubGlobal(key, {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem: (name: string, value: string) => {
        if (value.length > maxLength) throw new Error('Quota exceeded');
        storage.setItem(name, value);
      },
    });
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  store = createMindMapStore();
  remote('Original', 1);
  await get().loadMindMap(id);
});
afterEach(() => {
  vi.unstubAllGlobals();
  get().destroy();
  removeConflictSnapshot(id);
  removeDraftFromStorage(id);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('mind map conflict recovery', () => {
  it.each(['load', 'create'])('retains the previous document when %s finishes before the draft timer', async action => {
    get().updateNode('root', { text: '切换前的最后一行' });
    const other = { ...metadata(2), id: 'mm_other' };
    if (action === 'load') {
      vi.mocked(api.getMindMap).mockResolvedValueOnce(other);
      await get().loadMindMap(other.id);
    } else {
      vi.mocked(api.createMindMap).mockResolvedValueOnce(other);
      await get().createNewMindMap('New');
    }
    expect(get().mindmapId).toBe(other.id);
    await reopen();
    expect(get().document.root.text).toBe('切换前的最后一行');
    expect(get().isDirty).toBe(true);
    expect(get().canUndo()).toBe(false);
  });

  it('continues autosaving the current document when switching fails', async () => {
    get().updateNode('root', { text: '未切走' });
    vi.mocked(api.getMindMap).mockRejectedValueOnce(new Error('Offline'));
    vi.mocked(api.updateMindMap).mockResolvedValueOnce(metadata(2));
    await expect(get().loadMindMap('mm_other')).rejects.toThrow('Offline');
    await vi.advanceTimersByTimeAsync(1500);
    expect(api.updateMindMap).toHaveBeenCalledWith(id, expect.objectContaining({
      content: expect.stringContaining('未切走'), versionSource: 'auto',
    }));
    expect(get().isDirty).toBe(false);
  });

  it('keeps the original editable if neither local storage nor the server can save before a switch', async () => {
    get().updateNode('root', { text: 'Only in memory' });
    limitStorage();
    vi.mocked(api.getMindMap).mockResolvedValueOnce({ ...metadata(2), id: 'mm_other' });
    vi.mocked(api.updateMindMap).mockRejectedValueOnce(new Error('Offline'));
    await expect(get().loadMindMap('mm_other')).rejects.toThrow();
    expect(get().mindmapId).toBe(id);
    expect(get().document.root.text).toBe('Only in memory');
    expect(get().isDirty).toBe(true);
    vi.unstubAllGlobals();
    get().saveDraftSync();
    expect(readDraft(id)?.document.root.text).toBe('Only in memory');
  });

  it('retires a matching draft after conflict reload while keeping the conflict available', async () => {
    get().updateNode('root', { text: 'Local' });
    get().saveDraftSync();
    remote('Remote', 2);
    vi.mocked(api.updateMindMap).mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'));
    expect(await get().save()).toBe(false);
    expect(readConflictSnapshot(id)?.document.root.text).toBe('Local');
    expect(readDraft(id)).toBeNull();
  });

  it('keeps the latest draft on an immediate background failure and retries as an autosave', async () => {
    get().updateNode('root', { text: '后台编辑' });
    vi.mocked(api.updateMindMap)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(metadata(2));
    expect(await get().save({ source: 'auto' })).toBe(false);
    expect(readDraft(id)?.document.root.text).toBe('后台编辑');
    await vi.advanceTimersByTimeAsync(5000);
    expect(api.updateMindMap).toHaveBeenLastCalledWith(id, expect.objectContaining({ versionSource: 'auto' }));
    expect(get().isDirty).toBe(false);
    expect(readDraft(id)).toBeNull();
  });

  it('does not erase a second pane’s unsaved input when the first pane finishes saving', async () => {
    const second = createMindMapStore();
    await second.getState().loadMindMap(id);
    get().updateNode('root', { text: 'Pane A' });
    get().saveDraftSync();
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.updateMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const saving = get().save();
    second.getState().updateNode('root', { text: 'Pane B' });
    second.getState().saveDraftSync();
    second.getState().destroy();
    finish(metadata(2));
    expect(await saving).toBe(true);
    remote('Pane A', 2);
    await reopen();
    expect(get().document.root.text).toBe('Pane A');
    expect(get().conflictSnapshot?.document.root.text).toBe('Pane B');
  });

  it('only clears the exact recovered draft if its original pane keeps editing', async () => {
    get().updateNode('root', { text: 'Shared' });
    get().saveDraftSync();
    const recovered = createMindMapStore();
    await recovered.getState().loadMindMap(id);
    expect(recovered.getState().document.root.text).toBe('Shared');
    get().updateNode('root', { text: 'Typed later' });
    get().saveDraftSync();
    vi.mocked(api.updateMindMap).mockResolvedValueOnce(metadata(2));
    await recovered.getState().save();
    recovered.getState().destroy();
    expect(readDraft(id)?.document.root.text).toBe('Typed later');
  });

  it('does not autosave a quota-reduced draft over an original document with images', async () => {
    const original = doc('Original');
    original.root.images = [{ id: 'img', src: 'data:image/png;base64,' + 'a'.repeat(9000), width: 100 }];
    vi.mocked(api.getMindMapContent).mockResolvedValue(JSON.stringify(original));
    await get().loadMindMap(id);
    get().updateNode('root', { text: 'Text to recover' });
    limitStorage(2000);
    get().saveDraftSync();
    vi.unstubAllGlobals();
    await reopen();
    expect(get().document.root.images).toEqual(original.root.images);
    expect(get().conflictSnapshot?.document.root.text).toBe('Text to recover');
    await vi.advanceTimersByTimeAsync(2000);
    expect(api.updateMindMap).not.toHaveBeenCalled();
  });

  it('reads the latest fallback even when both storage writes landed in the same millisecond', () => {
    get().updateNode('root', { text: 'First' });
    get().saveDraftSync();
    const local = window.localStorage;
    vi.stubGlobal('localStorage', {
      getItem: local.getItem.bind(local),
      setItem: () => { throw new Error('Quota exceeded'); },
    });
    get().updateNode('root', { text: 'Second' });
    get().saveDraftSync();
    expect(readDraft(id)?.document.root.text).toBe('Second');
  });

  it('uses draft display settings after undo restored a document with earlier metadata', async () => {
    get().setSpacingTier('spacious');
    get().updateNode('root', { text: 'Undo this' });
    get().setSpacingTier('compact');
    get().setTaperedEdges(false);
    get().undo();
    get().saveDraftSync();
    await reopen();
    expect(get().spacingTier).toBe('compact');
    expect(get().taperedEdges).toBe(false);
  });

  it('retries writing the same draft version after storage becomes available', () => {
    get().updateNode('root', { text: 'Local' });
    limitStorage();
    get().saveDraftSync();
    expect(readDraft(id)).toBeNull();
    vi.unstubAllGlobals();
    get().saveDraftSync();
    expect(readDraft(id)?.document.root.text).toBe('Local');
  });

  it('retains the only durable copy on a failed draft write until the restored version is saved', async () => {
    await openStaleDraft();
    limitStorage();
    get().restoreConflictSnapshot();
    expect(readConflictSnapshot(id)?.document.root.text).toBe('Local');
    vi.unstubAllGlobals();
    vi.mocked(api.updateMindMap).mockResolvedValueOnce(metadata(3));
    expect(await get().save()).toBe(true);
    expect(readConflictSnapshot(id)).toBeNull();
    expect(get().conflictSnapshot).toBeNull();
  });

  it('keeps inline images available for recovery when only a compact snapshot fits on disk', async () => {
    const image = { id: 'img', src: 'data:image/png;base64,' + 'a'.repeat(9000), width: 100 };
    const local = doc('Image draft');
    local.root.images = [image];
    get().setDocument(local);
    limitStorage(2000);
    remote('Remote', 2);
    vi.mocked(api.updateMindMap).mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'));
    expect(await get().save()).toBe(false);
    expect(get().document.root.text).toBe('Remote');
    expect(get().conflictSnapshot?.document.root.images).toEqual([image]);
    get().restoreConflictSnapshot();
    expect(get().document.root.images).toEqual([image]);
    expect(readConflictSnapshot(id)?.document.root.images).toEqual([image]);
    vi.unstubAllGlobals();
    get().saveDraftSync();
    expect(readDraft(id)?.document.root.images).toEqual([image]);
  });

  it('allows retrying a failed reload without an intervening dismissal', async () => {
    get().updateNode('root', { text: 'Local' });
    vi.mocked(api.updateMindMap)
      .mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'))
      .mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'));
    remote('Remote', 2);
    vi.mocked(api.getMindMap).mockRejectedValueOnce(new Error('Offline'));
    expect(await get().save()).toBe(false);
    expect(get().isDirty).toBe(true);
    expect(await get().save()).toBe(false);
    expect(get().document.root.text).toBe('Remote');
    expect(get().conflictSnapshot?.document.root.text).toBe('Local');
    expect(get().isDirty).toBe(false);
  });

  it('does not interrupt opening another map when a previous save returns a conflict', async () => {
    get().updateNode('root', { text: 'Local' });
    let reject!: (reason: Error) => void;
    vi.mocked(api.updateMindMap).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const save = get().save();
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.getMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const load = get().loadMindMap('mm_other');
    reject(new Error('MINDMAP_UPDATE_CONFLICT'));
    expect(await save).toBe(false);
    finish({ ...metadata(2), id: 'mm_other' });
    await load;
    expect(get().mindmapId).toBe('mm_other');
    expect(readDraft(id)?.document.root.text).toBe('Local');
    expect(api.getMindMap).toHaveBeenCalledTimes(2);
  });

  it.each(['title', 'note'] as const)('resumes a deferred conflict refresh when the %s editor closes unchanged', async editor => {
    get().updateNode('root', { text: 'Local' });
    const setEditor = editor === 'title' ? get().setEditingNodeId : get().setEditingNoteNodeId;
    setEditor('root');
    remote('Remote', 2);
    vi.mocked(api.updateMindMap)
      .mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'))
      .mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'));
    expect(await get().save()).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.updateMindMap).toHaveBeenCalledTimes(1);
    expect(get().document.root.text).toBe('Local');
    setEditor(null);
    await vi.advanceTimersByTimeAsync(1500);
    expect(get().document.root.text).toBe('Remote');
    expect(get().conflictSnapshot?.document.root.text).toBe('Local');
  });

  it('keeps an unresolved local version across edits, draft recovery and autosave', async () => {
    await openStaleDraft();
    get().updateNode('root', { text: 'Edited remote' });
    get().saveDraftSync();
    await reopen();
    expect(get().document.root.text).toBe('Edited remote');
    expect(get().conflictSnapshot?.document.root.text).toBe('Local');
    vi.mocked(api.updateMindMap).mockResolvedValueOnce(metadata(3));
    await vi.advanceTimersByTimeAsync(1500);
    expect(get().isDirty).toBe(false);
    expect(readConflictSnapshot(id)?.document.root.text).toBe('Local');
    expect(get().conflictSnapshot?.document.root.text).toBe('Local');
    get().restoreConflictSnapshot();
    expect(get().document.root.text).toBe('Local');
    get().undo();
    expect(get().document.root.text).toBe('Edited remote');
  });

  it('does not recreate a dismissed conflict when the original stale draft is reopened', async () => {
    await openStaleDraft();
    get().dismissConflictSnapshot();
    await reopen();
    expect(get().conflictSnapshot).toBeNull();
    expect(readDraft(id)).toBeNull();
  });

  it('preserves newer local edits when dismissing an older snapshot', async () => {
    await openStaleDraft();
    get().updateNode('root', { text: 'New draft' });
    get().saveDraftSync();
    get().dismissConflictSnapshot();
    await reopen();
    expect(get().document.root.text).toBe('New draft');
    expect(get().conflictSnapshot).toBeNull();
  });

  it('does not let a delayed copy of an older conflict discard a new one for the same map', async () => {
    await openStaleDraft();
    let finish!: (copy: VfsMindMap) => void;
    vi.mocked(api.createMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const copy = get().saveConflictAsCopy();
    get().dismissConflictSnapshot();
    get().updateNode('root', { text: 'Second conflict' });
    get().saveDraftSync();
    remote('Remote 2', 3);
    await get().loadMindMap(id);
    expect(get().conflictSnapshot?.document.root.text).toBe('Second conflict');
    finish({ ...metadata(3), id: 'mm_copy' });
    expect(await copy).toBe('mm_copy');
    expect(get().conflictSnapshot?.document.root.text).toBe('Second conflict');
    expect(readConflictSnapshot(id)?.document.root.text).toBe('Second conflict');
  });

  it.each(['edit', 'title', 'note'] as const)('protects a pending %s during a save conflict reload', async action => {
    get().updateNode('root', { text: 'Local' });
    vi.mocked(api.updateMindMap).mockRejectedValueOnce(new Error('MINDMAP_UPDATE_CONFLICT'));
    remote('Remote', 2);
    let finish!: (value: VfsMindMap) => void;
    vi.mocked(api.getMindMap).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const save = get().save();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.getMindMap).toHaveBeenCalledTimes(2);
    if (action === 'edit') get().updateNode('root', { text: 'New edit' });
    if (action === 'title') get().setEditingNodeId('root');
    if (action === 'note') get().setEditingNoteNodeId('root');
    finish(metadata(2));
    expect(await save).toBe(false);
    const expected = action === 'edit' ? 'New edit' : 'Local';
    expect(get().document.root.text).toBe(expected);
    expect(get().isDirty).toBe(true);
    expect(get().isSaving).toBe(false);
    expect(get().canUndo()).toBe(true);
    expect(readDraft(id)?.document.root.text).toBe(expected);
    if (action === 'title') expect(get().editingNodeId).toBe('root');
    if (action === 'note') expect(get().editingNoteNodeId).toBe('root');
    await reopen();
    expect(get().conflictSnapshot?.document.root.text).toBe(expected);
  });
});

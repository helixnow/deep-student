import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addTypedEventListener } from '@/events';
import type { SessionGroup } from '@/features/chat/types/group';
import { synthesizeDefaultProfile } from '../api/studySpaceApi';
import { ACTIVE_STUDY_SPACE_STORAGE_KEY, useStudySpaceStore } from '../store/studySpaceStore';
import {
  INBOX_FOLDER_ID,
  INBOX_SPACE_FILTER_KEY,
  STUDY_SPACE_CHANGED_EVENT,
  STUDY_SPACE_IPC_COMMANDS as ipc,
  type StudySpaceChangedEventDetail,
  type StudySpaceMount,
  type StudySpaceProfile,
} from '../types';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

function group(id: string): SessionGroup {
  return {
    id, name: id, rootFolderId: `fld_${id}`, pinnedResourceIds: [], defaultSkillIds: [],
    sortOrder: 0, persistStatus: 'active', createdAt: '2026-12-20', updatedAt: '2026-12-20',
  };
}

function mount(space: SessionGroup, note: string): StudySpaceMount {
  return {
    id: `mnt_${note}`, spaceId: space.id, itemId: note, itemType: 'note',
    targetFolderId: space.rootFolderId!, createdAt: '2026-12-20',
  };
}

const store = useStudySpaceStore.getState;
const a = group('a');
const b = group('b');
const plan = { ...synthesizeDefaultProfile(a), dailyBudgetMinutes: 75, defaultDeckId: 'A::Deck' };
const original = mount(a, 'original');
const extra = mount(a, 'extra');

describe('study space reads during user actions', () => {
  beforeEach(() => {
    invoke.mockReset();
    store().resetForTests();
  });

  it('preserves the last successful mounts on a partial failure but accepts an empty retry', async () => {
    invoke.mockResolvedValueOnce([plan]).mockResolvedValueOnce([original]);
    await store().hydrateFromGroups([a]);
    invoke.mockResolvedValueOnce([{ ...plan, dailyBudgetMinutes: 90 }])
      .mockRejectedValueOnce(new Error('offline'));
    await store().hydrateFromGroups([a]);
    expect(store().loading).toBe(false);
    expect(store().getStudySpace(a.id)).toMatchObject({ dailyBudgetMinutes: 90, mounts: [original] });
    invoke.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    await store().refreshStudySpace(a.id, a);
    expect(store().getStudySpace(a.id)).toMatchObject({ dailyBudgetMinutes: 90, mounts: [original] });
    invoke.mockResolvedValueOnce(plan).mockResolvedValueOnce([]);
    expect(await store().refreshStudySpace(a.id, a)).toMatchObject({ dailyBudgetMinutes: 75, mounts: [] });
  });

  it('keeps both unseen mounts and local edits when a second sidebar joins the startup read', async () => {
    const profiles = deferred<StudySpaceProfile[]>();
    const mounts = deferred<StudySpaceMount[]>();
    const added = mount(a, 'added');
    const edited = { ...plan, dailyBudgetMinutes: 120 };
    invoke.mockReturnValueOnce(profiles.promise).mockReturnValueOnce(mounts.promise)
      .mockResolvedValueOnce(edited).mockResolvedValueOnce(added).mockResolvedValueOnce(true);
    const first = store().hydrateFromGroups([a, b]);
    await store().saveSpaceProfile(edited);
    await store().mountItemToSpace(added);
    // Learning Hub has the mount ID before it can map it to a space.
    await store().unmountItemFromSpace('', { mountId: original.id });
    const second = store().hydrateFromGroups([a, b]);
    profiles.resolve([plan]);
    mounts.resolve([original, extra, mount(b, 'other')]);
    await Promise.all([first, second]);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === ipc.listProfiles)).toHaveLength(1);
    expect(store().getStudySpace(a.id)).toMatchObject({ dailyBudgetMinutes: 120, mounts: [extra, added] });
    expect(store().getStudySpace(b.id)?.mountedResourceIds).toEqual(['other']);
  });

  it('merges a cold unmount into only the matching rows, including a still unread bucket', async () => {
    const pending = deferred<StudySpaceMount[]>();
    invoke.mockResolvedValueOnce([]).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true);
    const hydration = store().hydrateFromGroups([a, b]);
    await store().unmountItemFromSpace('', { mountId: original.id });
    pending.resolve([original, extra, mount(b, 'elsewhere')]);
    await hydration;
    expect(store().getStudySpace(a.id)?.mounts).toEqual([extra]);
    expect(store().getStudySpace(b.id)?.mountedResourceIds).toEqual(['elsewhere']);
  });

  it('retains a complete plan and unseen mounts when a group is renamed during startup', async () => {
    const pending = deferred<StudySpaceProfile[]>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([original]);
    const hydration = store().hydrateFromGroups([a]);
    store().upsertGroupInState({ ...a, name: 'Renamed', pinnedResourceIds: ['note_reading'] });
    pending.resolve([plan]);
    await hydration;
    expect(store().getStudySpace(a.id)).toMatchObject({
      name: 'Renamed', pinnedResourceIds: ['note_reading'], dailyBudgetMinutes: 75, mounts: [original],
    });
  });

  it('uses the editor read started after an older list, even when the list resolves first', async () => {
    const pending = deferred<StudySpaceProfile>();
    invoke.mockResolvedValueOnce([plan]).mockResolvedValueOnce([original])
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce([extra]);
    const hydration = store().hydrateFromGroups([a]);
    const refresh = store().refreshStudySpace(a.id, a);
    await hydration;
    pending.resolve({ ...plan, dailyBudgetMinutes: 130 });
    expect(await refresh).toMatchObject({ dailyBudgetMinutes: 130, mounts: [extra] });
  });

  it('does not join an obsolete editor read after archive and restore of the same ID', async () => {
    const old = deferred<StudySpaceProfile>();
    invoke.mockReturnValueOnce(old.promise).mockResolvedValueOnce([original])
      .mockResolvedValueOnce({ ...plan, dailyBudgetMinutes: 105 }).mockResolvedValueOnce([extra]);
    const first = store().refreshStudySpace(a.id, a);
    store().removeGroupFromState(a.id);
    store().upsertGroupInState(a);
    const restored = store().refreshStudySpace(a.id, a);
    old.resolve(plan);
    await Promise.all([first, restored]);
    expect(store().getStudySpace(a.id)).toMatchObject({ dailyBudgetMinutes: 105, mounts: [extra] });
  });

  it('does not undo another window’s explicit selection when this window falls back to Inbox', async () => {
    store().upsertGroupInState(a);
    store().setActiveSpace(a.id);
    localStorage.setItem(ACTIVE_STUDY_SPACE_STORAGE_KEY, b.id);
    const events: StudySpaceChangedEventDetail[] = [];
    const dispose = addTypedEventListener<StudySpaceChangedEventDetail>(
      STUDY_SPACE_CHANGED_EVENT, (detail) => events.push(detail),
    );
    try {
      store().removeGroupFromState(a.id);
      expect(store().activeSpaceId).toBeNull();
      expect(events).toMatchObject([{ spaceId: null, rootFolderId: INBOX_FOLDER_ID }]);
      expect(localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY)).toBe(b.id);
      store().setActiveSpace(a.id); // stale sidebar callback
      expect(store().activeSpaceId).toBeNull();
      store().setActiveSpace(null); // explicit selection is still persisted
      expect(localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY)).toBe(INBOX_SPACE_FILTER_KEY);
    } finally {
      dispose();
    }
  });

  it('publishes late metadata for the current space only and leaves Inbox as the final choice', async () => {
    const profiles = deferred<StudySpaceProfile[]>();
    const events: StudySpaceChangedEventDetail[] = [];
    const dispose = addTypedEventListener<StudySpaceChangedEventDetail>(
      STUDY_SPACE_CHANGED_EVENT, (detail) => events.push(detail),
    );
    try {
      invoke.mockReturnValueOnce(profiles.promise).mockResolvedValueOnce([]);
      const hydration = store().hydrateFromGroups([a, b]);
      store().setActiveSpace(a.id);
      store().setActiveSpace(b.id);
      profiles.resolve([plan, { ...synthesizeDefaultProfile(b), defaultDeckId: 'B::Deck' }]);
      await hydration;
      expect(events.at(-1)).toMatchObject({ spaceId: b.id, defaultDeckId: 'B::Deck' });
      const update = deferred<StudySpaceProfile>();
      invoke.mockReturnValueOnce(update.promise);
      const saving = store().saveSpaceProfile(plan);
      store().setActiveSpace(null);
      update.resolve(plan);
      await saving;
      expect(events.map((event) => event.spaceId)).toEqual([a.id, b.id, b.id, null]);
      expect(store().activeSpaceId).toBeNull();
      expect(localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY)).toBe(INBOX_SPACE_FILTER_KEY);
    } finally {
      dispose();
    }
  });
});

describe('study space ownership after a host mutation', () => {
  beforeEach(() => {
    invoke.mockReset();
    store().resetForTests();
  });

  it('moves only root mounts with the host when an edit races an older directory read', async () => {
    const nested = { ...extra, targetFolderId: 'fld_subfolder' };
    const moved = { ...original, targetFolderId: 'fld_relocated' };
    const updated = { ...a, rootFolderId: moved.targetFolderId };
    invoke.mockResolvedValueOnce([plan]).mockResolvedValueOnce([original, nested]);
    await store().hydrateFromGroups([a]);
    const pending = deferred<StudySpaceProfile>();
    invoke.mockReturnValueOnce(pending.promise).mockResolvedValueOnce([original, nested]);
    const refresh = store().refreshStudySpace(a.id, a);
    store().upsertGroupInState(updated);
    expect(store().getStudySpace(a.id)?.mounts).toEqual([moved, nested]);
    pending.resolve(plan);
    expect(await refresh).toMatchObject({
      rootFolderId: updated.rootFolderId, dailyBudgetMinutes: 75, mounts: [moved, nested],
    });
  });

  it('does not reuse a pre-archive list or save for a restored space with the same timestamp', async () => {
    const stale = deferred<StudySpaceProfile[]>();
    const writing = deferred<StudySpaceProfile>();
    let archived = false;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === ipc.listProfiles) return archived ? [plan] : stale.promise;
      if (cmd === ipc.listMounts) return archived ? [extra] : [original];
      if (cmd === ipc.upsertProfile) return archived ? { ...plan, dailyBudgetMinutes: 100 } : writing.promise;
    });
    const loading = store().hydrateFromGroups([a]);
    const saving = store().saveSpaceProfile(plan);
    store().removeGroupFromState(a.id);
    archived = true;
    const reloading = store().hydrateFromGroups([a]);
    await store().saveSpaceProfile({ ...plan, dailyBudgetMinutes: 100 });
    writing.resolve(plan);
    stale.resolve([plan]);
    await Promise.all([loading, saving, reloading]);
    expect(store().getStudySpace(a.id)).toMatchObject({ dailyBudgetMinutes: 100, mounts: [extra] });
  });

  it('refuses stale editor and picker writes before IPC can reactivate an archived profile', async () => {
    store().upsertGroupInState(a);
    store().removeGroupFromState(a.id);
    await expect(store().saveSpaceProfile(plan)).rejects.toThrow();
    await expect(store().mountItemToSpace(original)).rejects.toThrow();
    await expect(store().unmountItemFromSpace(a.id, { mountId: original.id })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    store().upsertGroupInState(a);
    invoke.mockResolvedValueOnce(original);
    await expect(store().mountItemToSpace(original)).resolves.toEqual(original);
  });

  it('restores legacy persisted selection and publishes its root on first hydration', async () => {
    localStorage.setItem(ACTIVE_STUDY_SPACE_STORAGE_KEY, JSON.stringify({ spaceId: a.id }));
    vi.resetModules();
    const { useStudySpaceStore: freshStore } = await import('../store/studySpaceStore');
    expect(freshStore.getState().activeSpaceId).toBe(a.id);
    const events: StudySpaceChangedEventDetail[] = [];
    const dispose = addTypedEventListener<StudySpaceChangedEventDetail>(
      STUDY_SPACE_CHANGED_EVENT, (detail) => events.push(detail),
    );
    try {
      invoke.mockResolvedValueOnce([synthesizeDefaultProfile(a)]).mockResolvedValueOnce([]);
      await freshStore.getState().hydrateFromGroups([a]);
      expect(events.at(-1)).toMatchObject({ spaceId: a.id, rootFolderId: a.rootFolderId });
    } finally {
      dispose();
      freshStore.getState().resetForTests();
    }
  });

  it('normalizes Inbox aliases and refuses to combine another group with a space plan', () => {
    store().upsertGroupInState(a);
    store().setActiveSpace(a.id);
    expect(store().getStudySpace(a.id, b)).toBeNull();
    for (const value of ['  __inbox__ ', '  fld_inbox ', 'ungrouped', '__all__', 'null', ' ']) {
      store().setActiveSpace(value);
      expect(store().activeSpaceId).toBeNull();
      expect(localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY)).toBe(INBOX_SPACE_FILTER_KEY);
    }
  });
});

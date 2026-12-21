import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { dispatchTypedEvent } from '@/events';
import i18n from '@/i18n';
import { groupCache, setGroupsCache } from '@/shared/study-space/groupCache';
import type { SessionGroup } from '@/features/chat/types/group';
import {
  ALL_SPACES_FILTER_KEY,
  INBOX_FOLDER_ID,
  INBOX_SPACE_FILTER_KEY,
  INBOX_SPACE_ID,
  STUDY_SPACE_CHANGED_EVENT,
  STUDY_SPACE_DEFAULTS,
  STUDY_SPACE_IPC_COMMANDS,
  inferLegacyRootFolderId,
  type ActiveSpaceSelection,
  type CreateSpaceMountInput,
  type RemoveSpaceMountInput,
  type StudySpace,
  type StudySpaceChangedEventDetail,
  type StudySpaceMount,
  type StudySpaceProfile,
  type UpsertStudySpaceProfileInput,
} from '@/shared/study-space/types';
import {
  addSpaceMount,
  getStudySpaceProfile,
  listStudySpaceProfiles,
  removeSpaceMount,
  synthesizeDefaultProfile,
  upsertStudySpaceProfile,
} from '@/shared/study-space/studySpaceApi';

export const ACTIVE_STUDY_SPACE_STORAGE_KEY = 'ds.studySpace.activeId.v1';

export type StudySpaceViewFilter = 'all' | 'inbox' | string;

type MountUpdate = (mounts: StudySpaceMount[]) => StudySpaceMount[];
interface PendingRead {
  profileSaved: boolean;
  rootFolderId?: string;
  mountUpdates: MountUpdate[];
}
const pendingReads = new Map<string, PendingRead>();
let inFlightHydrationFetch: {
  signature: string | null;
  promise: Promise<void>;
} | null = null;
const inFlightSpaceRefresh = new Map<string, Promise<StudySpace | null>>();
const removedSpaceIds = new Set<string>();
const profileSaveGeneration = new Map<string, symbol>();

export type StagedCreateSpaceProfileDraft = Omit<
  UpsertStudySpaceProfileInput,
  'spaceId' | 'rootFolderId'
>;

function normalizeActiveSpaceId(value: unknown): ActiveSpaceSelection {
  const id = typeof value === 'string' ? value.trim() : '';
  return !id || id === 'null' || id === 'ungrouped' || id === INBOX_FOLDER_ID ||
    id === INBOX_SPACE_FILTER_KEY || id === ALL_SPACES_FILTER_KEY ? INBOX_SPACE_ID : id;
}

function readPersistedActiveSpaceId(): ActiveSpaceSelection {
  if (typeof window === 'undefined') return INBOX_SPACE_ID;
  try {
    const raw = window.localStorage.getItem(ACTIVE_STUDY_SPACE_STORAGE_KEY)?.trim();
    // Older workbench and sprint snapshots also accept a JSON string or { spaceId }.
    if (raw?.startsWith('"') || raw?.startsWith('{')) {
      const parsed: unknown = JSON.parse(raw);
      return normalizeActiveSpaceId(
        parsed && typeof parsed === 'object' && 'spaceId' in parsed ? parsed.spaceId : parsed,
      );
    }
    return normalizeActiveSpaceId(raw);
  } catch {
    return INBOX_SPACE_ID;
  }
}

function writePersistedActiveSpaceId(spaceId: ActiveSpaceSelection): void {
  if (typeof window === 'undefined') return;
  try {
    const serialized =
      spaceId === INBOX_SPACE_ID ? INBOX_SPACE_FILTER_KEY : spaceId;
    window.localStorage.setItem(ACTIVE_STUDY_SPACE_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function projectStudySpace(
  group: SessionGroup,
  profile: StudySpaceProfile | undefined,
  mounts: StudySpaceMount[] | undefined,
): StudySpace {
  const effectiveProfile = profile ?? synthesizeDefaultProfile(group);
  const effectiveMounts = mounts ?? [];
  const rootFolderId =
    effectiveProfile.rootFolderId.trim() ||
    inferLegacyRootFolderId(group) ||
    '';
  const mountedResourceIds = Array.from(
    new Set(effectiveMounts.map((mount) => mount.itemId)),
  );

  return {
    spaceId: group.id,
    name: group.name,
    description: group.description,
    icon: group.icon,
    color: group.color,
    systemPrompt: group.systemPrompt,
    defaultSkillIds: group.defaultSkillIds ?? [],
    pinnedResourceIds: group.pinnedResourceIds ?? [],
    defaultRuntimeRootId: group.defaultRuntimeRootId,
    preferredProjectRootPath: group.preferredProjectRootPath,
    sortOrder: group.sortOrder,
    persistStatus: group.persistStatus,
    rootFolderId,
    examDate: effectiveProfile.examDate,
    dailyBudgetMinutes: effectiveProfile.dailyBudgetMinutes,
    targetRetention: effectiveProfile.targetRetention,
    workbenchLayoutPreset: effectiveProfile.workbenchLayoutPreset,
    mountedResourceIds,
    mounts: effectiveMounts,
    defaultDeckId: effectiveProfile.defaultDeckId,
    memoryScope: effectiveProfile.memoryScope,
    createdAt: group.createdAt,
    updatedAt:
      effectiveProfile.updatedAt > group.updatedAt
        ? effectiveProfile.updatedAt
        : group.updatedAt,
  };
}

export interface StudySpaceStoreState {
  activeSpaceId: ActiveSpaceSelection;
  viewFilter: StudySpaceViewFilter;
  groupsById: Record<string, SessionGroup>;
  profilesBySpaceId: Record<string, StudySpaceProfile>;
  mountsBySpaceId: Record<string, StudySpaceMount[]>;
  loading: boolean;
  stagedCreateProfileDraft: StagedCreateSpaceProfileDraft | null;

  hydrateFromGroups: (groups: SessionGroup[]) => Promise<void>;
  getStudySpace: (spaceId: string, group?: SessionGroup) => StudySpace | null;
  refreshStudySpace: (spaceId: string, group?: SessionGroup) => Promise<StudySpace | null>;
  setActiveSpace: (
    spaceId: ActiveSpaceSelection,
    options?: { applyWorkbenchPreset?: boolean },
  ) => void;
  setViewFilter: (filter: StudySpaceViewFilter) => void;
  stageCreateProfileDraft: (draft: StagedCreateSpaceProfileDraft | null) => void;
  consumeStagedCreateProfileDraft: () => StagedCreateSpaceProfileDraft | null;
  upsertGroupInState: (group: SessionGroup) => void;
  removeGroupFromState: (spaceId: string) => void;
  saveSpaceProfile: (input: UpsertStudySpaceProfileInput) => Promise<StudySpaceProfile>;
  mountItemToSpace: (input: CreateSpaceMountInput) => Promise<StudySpaceMount>;
  unmountItemFromSpace: (
    spaceId: string,
    input: RemoveSpaceMountInput,
  ) => Promise<void>;
  resetForTests: () => void;
}

function activeSpaceDetail(
  state: StudySpaceStoreState,
  fallbackGroup?: SessionGroup,
): StudySpaceChangedEventDetail {
  const spaceId = state.activeSpaceId;
  const group = spaceId ? state.groupsById[spaceId] ?? fallbackGroup : undefined;
  const profile = spaceId ? state.profilesBySpaceId[spaceId] : undefined;
  return {
    spaceId,
    rootFolderId: spaceId === INBOX_SPACE_ID
      ? INBOX_FOLDER_ID
      : profile?.rootFolderId.trim() || (group && inferLegacyRootFolderId(group)) || '',
    defaultDeckId: profile?.defaultDeckId ?? null,
    targetRetention: profile?.targetRetention ?? STUDY_SPACE_DEFAULTS.targetRetention,
    memoryScope: profile?.memoryScope ?? STUDY_SPACE_DEFAULTS.memoryScope,
    workbenchLayoutPreset: profile?.workbenchLayoutPreset ?? STUDY_SPACE_DEFAULTS.workbenchLayoutPreset,
  };
}

function notifyInboxFallback(previous: string): void {
  // A different window may have explicitly chosen a different space since we opened.
  if (readPersistedActiveSpaceId() === previous) writePersistedActiveSpaceId(INBOX_SPACE_ID);
  const state = useStudySpaceStore.getState();
  if (state.activeSpaceId === INBOX_SPACE_ID) {
    dispatchTypedEvent(STUDY_SPACE_CHANGED_EVENT, activeSpaceDetail(state));
  }
}

// A stale dialog can outlive an archive. The profile upsert revives soft-deleted
// rows, so checking only after the write would already be too late.
function writableSpaceId(value: string): string {
  const id = normalizeActiveSpaceId(value);
  if (!id || removedSpaceIds.has(id)) throw new Error(i18n.t('common:messages.error.not_found'));
  return id;
}

function invalidateSpace(spaceId: string): void {
  removedSpaceIds.add(spaceId);
  pendingReads.delete(spaceId);
  inFlightSpaceRefresh.delete(spaceId);
  profileSaveGeneration.delete(spaceId);
  if (inFlightHydrationFetch) inFlightHydrationFetch.signature = null;
}

// The host moves direct root mounts when a group changes folders. Nested
// mounts stay in their original subfolders.
function moveRootMounts(
  id: string, rows: StudySpaceMount[], previous: string | undefined, next: string,
): StudySpaceMount[] {
  if (!previous || !next || previous === next) return rows;
  const move: MountUpdate = (mounts) => mounts.map((mount) =>
    mount.targetFolderId === previous ? { ...mount, targetFolderId: next } : mount,
  );
  const read = pendingReads.get(id);
  if (read) {
    read.rootFolderId = next;
    read.mountUpdates.push(move);
  }
  return move(rows);
}

async function readMounts(spaceId?: string): Promise<StudySpaceMount[] | null> {
  // The shared best-effort list helper turns a failed read into an authoritative [].
  // Keep the previous bucket on failure, but do clear it on a real empty response.
  try {
    const rows = await invoke<StudySpaceMount[]>(STUDY_SPACE_IPC_COMMANDS.listMounts, { spaceId });
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

/** Only the newest read for a given space can publish. Replay confirmed local changes
 * on that snapshot so a single add/remove never drops other, still-unread mounts. */
async function readSpaces(ids: string[], singleId?: string): Promise<void> {
  const reads = new Map<string, PendingRead>();
  for (const id of ids) {
    const read = { profileSaved: false, mountUpdates: [] };
    reads.set(id, read);
    pendingReads.set(id, read);
    inFlightSpaceRefresh.delete(id);
  }
  const [profiles, mounts] = await Promise.all([
    singleId
      ? getStudySpaceProfile(singleId).then((profile) => profile ? [profile] : [])
      : listStudySpaceProfiles(),
    readMounts(singleId),
  ]);
  const profileMap = new Map(profiles.map((profile) => [profile.spaceId, profile]));
  const mountMap = new Map<string, StudySpaceMount[]>();
  for (const mount of mounts ?? []) {
    if (!reads.has(mount.spaceId)) continue;
    const bucket = mountMap.get(mount.spaceId) ?? [];
    bucket.push(mount);
    mountMap.set(mount.spaceId, bucket);
  }
  const state = useStudySpaceStore.getState();
  const profilesBySpaceId = { ...state.profilesBySpaceId };
  const mountsBySpaceId = { ...state.mountsBySpaceId };
  let changed = false;
  for (const [id, read] of reads) {
    if (pendingReads.get(id) !== read) continue;
    pendingReads.delete(id);
    const group = state.groupsById[id];
    if (!group) continue;
    changed = true;
    const existing = (read.profileSaved ? undefined : profileMap.get(id)) ?? profilesBySpaceId[id];
    const profile = existing ?? synthesizeDefaultProfile(group);
    const root = read.rootFolderId ?? (profile.rootFolderId || inferLegacyRootFolderId(group));
    profilesBySpaceId[id] = root && root !== profile.rootFolderId
      ? { ...profile, rootFolderId: root }
      : profile;
    if (mounts) {
      mountsBySpaceId[id] = read.mountUpdates.reduce(
        (rows, update) => update(rows), mountMap.get(id) ?? [],
      );
    }
  }
  if (changed) useStudySpaceStore.setState({ profilesBySpaceId, mountsBySpaceId });
}

export const useStudySpaceStore = create<StudySpaceStoreState>((set, get) => ({
  activeSpaceId: readPersistedActiveSpaceId(),
  viewFilter: 'all',
  groupsById: {},
  profilesBySpaceId: {},
  mountsBySpaceId: {},
  loading: false,
  stagedCreateProfileDraft: null,

  hydrateFromGroups: async (groups) => {
    const activeGroups = groups.filter((group) => group.persistStatus === 'active');
    setGroupsCache(activeGroups);
    const groupsById: Record<string, SessionGroup> = {};
    for (const group of activeGroups) {
      groupsById[group.id] = group;
      removedSpaceIds.delete(group.id);
    }
    const before = get();
    const profilesBySpaceId = { ...before.profilesBySpaceId };
    const mountsBySpaceId = { ...before.mountsBySpaceId };
    for (const id of Object.keys(before.groupsById)) {
      if (groupsById[id]) continue;
      invalidateSpace(id);
      delete profilesBySpaceId[id];
      delete mountsBySpaceId[id];
    }
    for (const group of groups) {
      if (group.persistStatus !== 'active' && !groupsById[group.id]) invalidateSpace(group.id);
    }
    const previous = before.activeSpaceId;
    const fallback = previous !== null && !groupsById[previous];
    // Publish the authoritative group list before awaiting IPC.
    set({
      loading: true, groupsById, profilesBySpaceId, mountsBySpaceId,
      activeSpaceId: fallback ? INBOX_SPACE_ID : previous,
    });
    if (fallback) notifyInboxFallback(previous);

    const signature = activeGroups.map((group) => `${group.id}:${group.updatedAt}`).sort().join('|');
    if (inFlightHydrationFetch?.signature === signature) return inFlightHydrationFetch.promise;
    const entry = {
      signature,
      promise: readSpaces(Object.keys(groupsById)).finally(() => {
        if (inFlightHydrationFetch !== entry) return;
        inFlightHydrationFetch = null;
        set({ loading: false });
      }),
    };
    inFlightHydrationFetch = entry;
    return entry.promise;
  },

  getStudySpace: (spaceId, group) => {
    if (!spaceId || (group && group.id !== spaceId)) return null;
    const state = get();
    const resolvedGroup =
      group ?? state.groupsById[spaceId] ?? groupCache.get(spaceId);
    if (!resolvedGroup || resolvedGroup.persistStatus !== 'active' || removedSpaceIds.has(spaceId)) return null;
    return projectStudySpace(
      resolvedGroup,
      state.profilesBySpaceId[spaceId],
      state.mountsBySpaceId[spaceId],
    );
  },

  refreshStudySpace: async (spaceId, group) => {
    if (!spaceId || removedSpaceIds.has(spaceId) || (group && group.id !== spaceId)) return null;
    if (!get().groupsById[spaceId] && group) get().upsertGroupInState(group);
    const pending = inFlightSpaceRefresh.get(spaceId);
    if (pending) return pending;
    const task = readSpaces([spaceId], spaceId)
      .then(() => get().getStudySpace(spaceId))
      .finally(() => {
        if (inFlightSpaceRefresh.get(spaceId) === task) inFlightSpaceRefresh.delete(spaceId);
      });
    inFlightSpaceRefresh.set(spaceId, task);
    return task;
  },

  setActiveSpace: (spaceId, _options) => {
    const normalizedId = normalizeActiveSpaceId(spaceId);
    if (normalizedId && removedSpaceIds.has(normalizedId)) return;
    if (get().activeSpaceId !== normalizedId) set({ activeSpaceId: normalizedId });
    const state = get();
    if (state.activeSpaceId !== normalizedId) return;
    writePersistedActiveSpaceId(normalizedId);
    if (normalizedId && state.groupsById[normalizedId] && !groupCache.has(normalizedId)) {
      groupCache.set(normalizedId, state.groupsById[normalizedId]);
    }
    // WorkbenchDesktop is the sole layout owner.
    const cached = normalizedId ? groupCache.get(normalizedId) : undefined;
    dispatchTypedEvent(STUDY_SPACE_CHANGED_EVENT, activeSpaceDetail(state, cached));
  },

  setViewFilter: (viewFilter) => {
    set({ viewFilter });
  },

  stageCreateProfileDraft: (draft) => {
    set({ stagedCreateProfileDraft: draft });
  },

  consumeStagedCreateProfileDraft: () => {
    const current = get().stagedCreateProfileDraft;
    if (current) {
      set({ stagedCreateProfileDraft: null });
    }
    return current;
  },

  upsertGroupInState: (group) => {
    if (group.persistStatus !== 'active') {
      get().removeGroupFromState(group.id);
      return;
    }
    removedSpaceIds.delete(group.id);
    groupCache.set(group.id, group);
    set((state) => {
      const nextGroupsById = { ...state.groupsById, [group.id]: group };
      const existingProfile = state.profilesBySpaceId[group.id];
      const inferredRoot = group.rootFolderId?.trim() || existingProfile?.rootFolderId ||
        inferLegacyRootFolderId(group) || '';
      const nextProfile = existingProfile
        ? inferredRoot && existingProfile.rootFolderId !== inferredRoot
          ? { ...existingProfile, rootFolderId: inferredRoot }
          : existingProfile
        : synthesizeDefaultProfile(group);
      return {
        groupsById: nextGroupsById,
        profilesBySpaceId: {
          ...state.profilesBySpaceId,
          [group.id]: nextProfile,
        },
        mountsBySpaceId: {
          ...state.mountsBySpaceId,
          [group.id]: moveRootMounts(
            group.id, state.mountsBySpaceId[group.id] ?? [],
            existingProfile?.rootFolderId ?? state.groupsById[group.id]?.rootFolderId ?? undefined,
            nextProfile.rootFolderId,
          ),
        },
      };
    });
  },

  removeGroupFromState: (spaceId) => {
    invalidateSpace(spaceId);
    groupCache.delete(spaceId);
    const wasActive = get().activeSpaceId === spaceId;
    set((state) => {
      const { [spaceId]: _g, ...nextGroupsById } = state.groupsById;
      const { [spaceId]: _p, ...nextProfilesBySpaceId } = state.profilesBySpaceId;
      const { [spaceId]: _m, ...nextMountsBySpaceId } = state.mountsBySpaceId;
      const nextActiveSpaceId =
        state.activeSpaceId === spaceId ? INBOX_SPACE_ID : state.activeSpaceId;
      return {
        groupsById: nextGroupsById,
        profilesBySpaceId: nextProfilesBySpaceId,
        mountsBySpaceId: nextMountsBySpaceId,
        activeSpaceId: nextActiveSpaceId,
      };
    });
    if (wasActive) notifyInboxFallback(spaceId);
  },

  saveSpaceProfile: async (input) => {
    const spaceId = writableSpaceId(input.spaceId);
    const generation = Symbol();
    profileSaveGeneration.set(spaceId, generation);
    const existing = get().profilesBySpaceId[spaceId];
    const effectiveRootFolderId =
      input.rootFolderId.trim() ||
      existing?.rootFolderId ||
      (() => {
        const group =
          get().groupsById[spaceId] ?? groupCache.get(spaceId);
        return group ? inferLegacyRootFolderId(group) ?? '' : '';
      })();

    const saved = await upsertStudySpaceProfile({
      ...input,
      rootFolderId: effectiveRootFolderId,
    });
    if (removedSpaceIds.has(spaceId) || profileSaveGeneration.get(spaceId) !== generation) return saved;
    const read = pendingReads.get(saved.spaceId);
    if (read) read.profileSaved = true;
    set((state) => {
      const rows = state.mountsBySpaceId[saved.spaceId] ?? [];
      const moved = moveRootMounts(
        saved.spaceId, rows, state.profilesBySpaceId[saved.spaceId]?.rootFolderId, saved.rootFolderId,
      );
      return {
        profilesBySpaceId: { ...state.profilesBySpaceId, [saved.spaceId]: saved },
        mountsBySpaceId: moved === rows
          ? state.mountsBySpaceId : { ...state.mountsBySpaceId, [saved.spaceId]: moved },
      };
    });
    return saved;
  },

  mountItemToSpace: async (input) => {
    const spaceId = writableSpaceId(input.spaceId);
    const created = await addSpaceMount(input);
    if (removedSpaceIds.has(spaceId)) return created;
    const add: MountUpdate = (rows) => [
      ...rows.filter((mount) => mount.id !== created.id && !(
        mount.targetFolderId === created.targetFolderId &&
        mount.itemType === created.itemType && mount.itemId === created.itemId
      )),
      created,
    ];
    pendingReads.get(created.spaceId)?.mountUpdates.push(add);
    set((state) => ({
      mountsBySpaceId: {
        ...state.mountsBySpaceId,
        [created.spaceId]: add(state.mountsBySpaceId[created.spaceId] ?? []),
      },
    }));
    return created;
  },

  unmountItemFromSpace: async (spaceId, input) => {
    if (spaceId) writableSpaceId(spaceId);
    await removeSpaceMount(input);
    if (removedSpaceIds.has(spaceId)) return;
    const remove: MountUpdate = (rows) => rows.filter((mount) => input.mountId
      ? mount.id !== input.mountId
      : mount.targetFolderId !== input.targetFolderId ||
        mount.itemType !== input.itemType || mount.itemId !== input.itemId,
    );
    // Learning Hub can have a mount ID before it knows the owning space.
    for (const [id, read] of pendingReads) {
      if (!spaceId || id === spaceId) read.mountUpdates.push(remove);
    }
    const mountsBySpaceId = { ...get().mountsBySpaceId };
    for (const id of spaceId ? [spaceId] : Object.keys(mountsBySpaceId)) {
      const rows = mountsBySpaceId[id];
      if (rows) mountsBySpaceId[id] = remove(rows);
    }
    set({ mountsBySpaceId });
  },

  resetForTests: () => {
    pendingReads.clear();
    inFlightHydrationFetch = null;
    inFlightSpaceRefresh.clear();
    removedSpaceIds.clear();
    profileSaveGeneration.clear();
    groupCache.clear();
    writePersistedActiveSpaceId(INBOX_SPACE_ID);
    set({
      activeSpaceId: INBOX_SPACE_ID,
      viewFilter: 'all',
      groupsById: {},
      profilesBySpaceId: {},
      mountsBySpaceId: {},
      loading: false,
      stagedCreateProfileDraft: null,
    });
  },
}));

// The initial selection may precede its deck, retention or memory settings. Keep
// consumers in this window current without persisting another window's selection.
useStudySpaceStore.subscribe((state, before) => {
  const id = state.activeSpaceId;
  if (!id || id !== before.activeSpaceId ||
    (state.profilesBySpaceId[id] === before.profilesBySpaceId[id] &&
      state.groupsById[id] === before.groupsById[id])) return;
  const previous = activeSpaceDetail(before);
  const next = activeSpaceDetail(state);
  if (previous.rootFolderId !== next.rootFolderId || previous.defaultDeckId !== next.defaultDeckId ||
    previous.targetRetention !== next.targetRetention || previous.memoryScope !== next.memoryScope ||
    previous.workbenchLayoutPreset !== next.workbenchLayoutPreset) {
    dispatchTypedEvent(STUDY_SPACE_CHANGED_EVENT, next);
  }
});

export function resetStudySpaceStoreForTests(): void {
  useStudySpaceStore.getState().resetForTests();
}

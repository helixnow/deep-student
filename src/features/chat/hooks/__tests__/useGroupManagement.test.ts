import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useGroupManagement } from '../useGroupManagement';
import {
  __resetSessionListStoreForTests,
  useSessionListStore,
} from '../../stores/sessionListStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import type { SessionGroup } from '../../types/group';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

function makeGroup(id: string, name: string, sortOrder: number): SessionGroup {
  return {
    id,
    name,
    defaultSkillIds: [],
    pinnedResourceIds: [],
    sortOrder,
    persistStatus: 'active',
    createdAt: '2026-11-01T08:00:00Z',
    updatedAt: '2026-11-01T08:00:00Z',
  };
}

describe('useGroupManagement initial seeding and groupsLoaded state', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    __resetSessionListStoreForTests();
    useStudySpaceStore.getState().resetForTests();
  });

  it('starts with groupsLoaded=false when sessionListStore is not loaded, then transitions to true once loadGroups finishes', async () => {
    const g1 = makeGroup('grp_1', 'Calculus', 0);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_list_sessions') return [];
      if (cmd === 'chat_v2_list_groups') return [g1];
      return [];
    });

    const { result } = renderHook(() => useGroupManagement());
    expect(result.current.groups).toEqual([]);
    expect(result.current.groupsLoaded).toBe(false);

    await act(async () => {
      await result.current.loadGroups();
    });

    expect(result.current.groupsLoaded).toBe(true);
    expect(result.current.groups.map((g) => g.id)).toEqual(['grp_1']);
  });

  it('seeds initial groups and groupsLoaded=true immediately from an already-loaded sessionListStore', () => {
    const g2 = makeGroup('grp_2', 'Physics', 1);
    const g1 = makeGroup('grp_1', 'Calculus', 0);
    useSessionListStore.setState({
      isLoaded: true,
      groupsLoaded: true,
      groups: [g2, g1],
    });

    const { result } = renderHook(() => useGroupManagement());
    expect(result.current.groupsLoaded).toBe(true);
    expect(result.current.groups.map((g) => g.id)).toEqual(['grp_1', 'grp_2']);
  });

  it('does not replace an active space on a failed group read, and follows sidebar retries', async () => {
    const group = makeGroup('grp_1', 'Calculus', 0);
    const space = useStudySpaceStore.getState();
    space.upsertGroupInState(group);
    space.setActiveSpace(group.id);
    let offline = true;
    let rows = [group];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd !== 'chat_v2_list_groups') return [];
      if (offline) throw new Error('offline');
      return rows;
    });

    const { result } = renderHook(() => useGroupManagement());
    await act(async () => { await result.current.loadGroups(); });
    expect(useSessionListStore.getState().isLoaded).toBe(true);
    expect(result.current.groupsLoaded).toBe(false);
    expect(useStudySpaceStore.getState().activeSpaceId).toBe(group.id);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_list_groups')).toHaveLength(1);

    offline = false;
    await act(async () => { await useSessionListStore.getState().refresh(); });
    expect(result.current.groupsLoaded).toBe(true);
    expect(result.current.groups).toEqual([group]);
    expect(useStudySpaceStore.getState().getStudySpace(group.id)?.name).toBe(group.name);

    offline = true;
    await act(async () => { await result.current.loadGroups(); });
    expect(result.current.groups).toEqual([group]);
    expect(useStudySpaceStore.getState().activeSpaceId).toBe(group.id);

    offline = false;
    rows = [];
    await act(async () => { await useSessionListStore.getState().refresh(); });
    expect(result.current.groups).toEqual([]);
    expect(result.current.groupsLoaded).toBe(true);
    expect(useStudySpaceStore.getState().activeSpaceId).toBeNull();
  });

  it('accepts a valid empty group list even if both session reads failed', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_list_sessions') throw new Error('offline');
      return [];
    });
    const { result } = renderHook(() => useGroupManagement());
    await act(async () => { await result.current.loadGroups(); });
    expect(useSessionListStore.getState().isLoaded).toBe(false);
    expect(result.current.groupsLoaded).toBe(true);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_v2_list_groups')).toHaveLength(1);
  });

  it('keeps one row if a sidebar refresh sees the group before the create response arrives', async () => {
    const group = makeGroup('grp_new', 'Geometry', 0);
    let finish!: (created: SessionGroup) => void;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_v2_create_group') return new Promise<SessionGroup>((resolve) => { finish = resolve; });
      if (cmd === 'chat_v2_list_groups') return [group];
      return [];
    });
    const { result } = renderHook(() => useGroupManagement());
    const creation = result.current.createGroup({ name: group.name });
    await act(async () => { await useSessionListStore.getState().refresh(); });
    expect(result.current.groups).toEqual([group]);
    await act(async () => { finish(group); await creation; });
    expect(result.current.groups).toEqual([group]);
  });
});

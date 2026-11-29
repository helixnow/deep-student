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
      groups: [g2, g1],
    });

    const { result } = renderHook(() => useGroupManagement());
    expect(result.current.groupsLoaded).toBe(true);
    expect(result.current.groups.map((g) => g.id)).toEqual(['grp_1', 'grp_2']);
  });
});

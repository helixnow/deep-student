import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import type { CreateGroupRequest, SessionGroup, UpdateGroupRequest } from '../types/group';
import { setGroupsCache } from '../core/store/groupCache';
import { useSessionListStore } from '../stores/sessionListStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';

const emitGroupListUpdated = () => {
  if (typeof window === 'undefined') return;
  dispatchAppEvent(APP_EVENTS.CHAT_GROUPS_UPDATED);
};

function sortGroups(groups: SessionGroup[]): SessionGroup[] {
  return [...groups].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function useGroupManagement(workspaceId?: string) {
  const [groups, setGroups] = useState<SessionGroup[]>(() => {
    if (workspaceId !== undefined) return [];
    const storeState = useSessionListStore.getState();
    return storeState.groupsLoaded ? sortGroups(storeState.groups) : [];
  });
  const [groupsLoaded, setGroupsLoaded] = useState<boolean>(() =>
    workspaceId === undefined ? useSessionListStore.getState().groupsLoaded : false,
  );
  const [isLoading, setIsLoading] = useState(false);

  const applyGroups = useCallback((next: SessionGroup[]) => {
    const sorted = sortGroups(next);
    setGroups(sorted);
    setGroupsLoaded(true);
    setGroupsCache(sorted);
    void useStudySpaceStore.getState().hydrateFromGroups(sorted);
    // Loading is a read, not a mutation: broadcasting here causes another
    // session-list request while the initial sidebar/page load is in flight.
  }, []);

  // A successful session refresh says nothing about the group partition.
  // Also follow retries started from the sidebar, including a real empty list.
  const sharedGroups = useSessionListStore((state) =>
    workspaceId === undefined && state.groupsLoaded && state.groupLoadError === null
      ? state.groups
      : null,
  );
  useEffect(() => {
    if (sharedGroups) applyGroups(sharedGroups);
  }, [applyGroups, sharedGroups]);

  const loadGroups = useCallback(async () => {
    setIsLoading(true);
    try {
      if (workspaceId === undefined) {
        // The store publishes group results even when both session reads fail.
        await useSessionListStore.getState().refresh().catch(() => undefined);
        return;
      }
      const result = await invoke<SessionGroup[]>('chat_v2_list_groups', {
        status: 'active',
        workspaceId,
      });
      applyGroups(result);
    } catch (error: unknown) {
      console.error('[useGroupManagement] Failed to load groups:', getErrorMessage(error));
    } finally {
      setIsLoading(false);
    }
  }, [applyGroups, workspaceId]);

  const createGroup = useCallback(async (request: CreateGroupRequest) => {
    try {
      const group = await invoke<SessionGroup>('chat_v2_create_group', {
        request: {
          ...request,
          workspaceId: request.workspaceId ?? workspaceId,
        },
      });
      setGroups((prev) => {
        const next = sortGroups([group, ...prev.filter((row) => row.id !== group.id)]);
        setGroupsCache(next);
        return next;
      });
      // Return the committed ID before the editor attempts its separate plan
      // write. A failed plan can then be retried without creating another group.
      useStudySpaceStore.getState().upsertGroupInState(group);
      emitGroupListUpdated();
      return group;
    } catch (error: unknown) {
      console.error('[useGroupManagement] Failed to create group:', getErrorMessage(error));
      throw error;
    }
  }, [workspaceId]);

  const updateGroup = useCallback(async (groupId: string, request: UpdateGroupRequest) => {
    try {
      const group = await invoke<SessionGroup>('chat_v2_update_group', {
        groupId,
        request: {
          ...request,
          workspaceId: request.workspaceId ?? workspaceId,
        },
      });
      setGroups((prev) => {
        const next = sortGroups(prev.map((g) => (g.id === group.id ? group : g)));
        setGroupsCache(next);
        return next;
      });
      useStudySpaceStore.getState().upsertGroupInState(group);
      emitGroupListUpdated();
      return group;
    } catch (error: unknown) {
      console.error('[useGroupManagement] Failed to update group:', getErrorMessage(error));
      throw error;
    }
  }, [workspaceId]);

  const archiveGroup = useCallback(async (groupId: string) => {
    try {
      await invoke<SessionGroup>('chat_v2_update_group', {
        groupId,
        request: {
          persistStatus: 'archived',
          workspaceId,
        },
      });
      setGroups((prev) => {
        const next = sortGroups(prev.filter((g) => g.id !== groupId));
        setGroupsCache(next);
        return next;
      });
      useStudySpaceStore.getState().removeGroupFromState(groupId);
      emitGroupListUpdated();
    } catch (error: unknown) {
      console.error('[useGroupManagement] Failed to archive group:', getErrorMessage(error));
      throw error;
    }
  }, [workspaceId]);

  const reorderGroups = useCallback(async (groupIds: string[]) => {
    setGroups((prev) => {
      const map = new Map(prev.map((group) => [group.id, group]));
      const used = new Set<string>();
      const reordered = groupIds
        .map((id, index) => {
          const group = map.get(id);
          if (!group) return null;
          used.add(id);
          return { ...group, sortOrder: index };
        })
        .filter((group): group is SessionGroup => group !== null);

      prev.forEach((group) => {
        if (!used.has(group.id)) {
          reordered.push(group);
        }
      });

      setGroupsCache(reordered);
      return reordered;
    });

    try {
      await invoke('chat_v2_reorder_groups', { groupIds });
      emitGroupListUpdated();
    } catch (error: unknown) {
      console.error('[useGroupManagement] Failed to reorder groups:', getErrorMessage(error));
      // An unchanged refresh reuses the very same array and won't rerun the effect.
      const snapshot = useSessionListStore.getState();
      if (workspaceId === undefined && snapshot.groupsLoaded) {
        applyGroups(snapshot.groups);
      }
      await loadGroups();
    }
  }, [applyGroups, loadGroups, workspaceId]);

  return {
    groups,
    groupsLoaded,
    isLoading,
    loadGroups,
    createGroup,
    updateGroup,
    archiveGroup,
    reorderGroups,
  };
}

/**
 * 会话标签管理 Hook
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { onChatV2Sync, onLearningSync } from '@/events/learningSync';
import { SYNC_PROGRESS_EVENT } from '@/types/dataGovernance';

interface TagInfo {
  tag: string;
  count: number;
}

interface UseSessionTagsReturn {
  /** 所有标签（去重 + 使用次数） */
  allTags: TagInfo[];
  /** 按 sessionId 索引的标签 map */
  tagsBySession: Map<string, string[]>;
  /** 正在加载 */
  loading: boolean;
  /** 加载所有标签 */
  loadAllTags: () => Promise<void>;
  /** 批量加载会话标签 */
  loadTagsForSessions: (sessionIds: string[]) => Promise<void>;
  /** 添加手动标签 */
  addTag: (sessionId: string, tag: string) => Promise<void>;
  /** 删除标签 */
  removeTag: (sessionId: string, tag: string) => Promise<void>;
  /** 当前选中的过滤标签 */
  selectedFilterTags: Set<string>;
  /** 切换过滤标签 */
  toggleFilterTag: (tag: string) => void;
  /** 清除所有过滤 */
  clearFilter: () => void;
}

export function useSessionTags(): UseSessionTagsReturn {
  const [allTags, setAllTags] = useState<TagInfo[]>([]);
  const [tagsBySession, setTagsBySession] = useState<Map<string, string[]>>(new Map());
  const [loading, setLoading] = useState(false);
  const [selectedFilterTags, setSelectedFilterTags] = useState<Set<string>>(new Set());
  // 同步镜像：会话列表每次变化（新建/删除/改序）都会重跑 loadTagsForSessions，
  // 已取过的会话不应再走一次 IPC——公网 RTT 150–250ms 下这是纯等待。
  // 跨端同步或冲突裁决修改标签时，通过同步/治理事件清空镜像并对当前关注会话重拉。
  const tagsBySessionRef = useRef<Map<string, string[]>>(tagsBySession);
  const trackedSessionIdsRef = useRef<string[]>([]);
  const refreshEpochRef = useRef(0);
  const refreshScheduledRef = useRef(false);
  const mountedRef = useRef(true);

  const applyTagsBySession = useCallback((updater: (prev: Map<string, string[]>) => Map<string, string[]>) => {
    setTagsBySession((prev) => {
      const next = updater(prev);
      tagsBySessionRef.current = next;
      return next;
    });
  }, []);

  const loadAllTags = useCallback(async () => {
    const epoch = refreshEpochRef.current;
    try {
      const data = await invoke<[string, number][]>('chat_v2_list_all_tags');
      if (!mountedRef.current || epoch !== refreshEpochRef.current) return;
      setAllTags((data || []).map(([tag, count]) => ({ tag, count })));
    } catch (err) {
      console.error('[useSessionTags] Failed to load all tags:', err);
    }
  }, []);

  const fetchTagsBatch = useCallback(async (sessionIds: string[], replace: boolean) => {
    if (sessionIds.length === 0) return;
    const epoch = refreshEpochRef.current;
    try {
      setLoading(true);
      const data = await invoke<Record<string, string[]>>('chat_v2_get_tags_batch', {
        sessionIds,
      });
      if (!mountedRef.current || epoch !== refreshEpochRef.current) return;
      applyTagsBySession((prev) => {
        const next = replace ? new Map(tagsBySessionRef.current) : new Map(prev);
        for (const sid of sessionIds) {
          next.set(sid, data?.[sid] ?? []);
        }
        for (const [sid, tags] of Object.entries(data || {})) {
          next.set(sid, tags);
        }
        return next;
      });
    } catch (err) {
      console.error('[useSessionTags] Failed to load tags batch:', err);
    } finally {
      if (mountedRef.current && epoch === refreshEpochRef.current) {
        setLoading(false);
      }
    }
  }, [applyTagsBySession]);

  const loadTagsForSessions = useCallback(async (sessionIds: string[]) => {
    const uniqueIds = Array.from(new Set(sessionIds));
    trackedSessionIdsRef.current = uniqueIds;
    const known = tagsBySessionRef.current;
    const missing = uniqueIds.filter((id) => !known.has(id));
    if (missing.length === 0) return;
    await fetchTagsBatch(missing, false);
  }, [fetchTagsBatch]);

  const invalidateAndReload = useCallback(() => {
    refreshEpochRef.current += 1;
    tagsBySessionRef.current = new Map();
    if (refreshScheduledRef.current) return;
    refreshScheduledRef.current = true;
    queueMicrotask(() => {
      refreshScheduledRef.current = false;
      if (!mountedRef.current) return;
      void loadAllTags();
      const tracked = trackedSessionIdsRef.current;
      if (tracked.length === 0) {
        applyTagsBySession(() => new Map());
        return;
      }
      void fetchTagsBatch(tracked, true);
    });
  }, [applyTagsBySession, fetchTagsBatch, loadAllTags]);

  const addTag = useCallback(async (sessionId: string, tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) return;
    try {
      await invoke('chat_v2_add_tag', { sessionId, tag: trimmed });
      applyTagsBySession((prev) => {
        const next = new Map(prev);
        const existing = next.get(sessionId) || [];
        if (!existing.includes(trimmed)) {
          next.set(sessionId, [...existing, trimmed]);
        }
        return next;
      });
      void loadAllTags();
    } catch (err) {
      console.error('[useSessionTags] Failed to add tag:', err);
    }
  }, [applyTagsBySession, loadAllTags]);

  const removeTag = useCallback(async (sessionId: string, tag: string) => {
    try {
      await invoke('chat_v2_remove_tag', { sessionId, tag });
      applyTagsBySession((prev) => {
        const next = new Map(prev);
        const existing = next.get(sessionId) || [];
        next.set(sessionId, existing.filter((t) => t !== tag));
        return next;
      });
      void loadAllTags();
    } catch (err) {
      console.error('[useSessionTags] Failed to remove tag:', err);
    }
  }, [applyTagsBySession, loadAllTags]);

  const toggleFilterTag = useCallback((tag: string) => {
    setSelectedFilterTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) {
        next.delete(tag);
      } else {
        next.add(tag);
      }
      return next;
    });
  }, []);

  const clearFilter = useCallback(() => {
    setSelectedFilterTags(new Set());
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadAllTags();
    return () => {
      mountedRef.current = false;
    };
  }, [loadAllTags]);

  useEffect(() => {
    let disposed = false;
    const stopLearningSync = onLearningSync(invalidateAndReload);
    const stopChatV2Sync = onChatV2Sync(invalidateAndReload);
    const onConflictOrLocalGovernanceChange = () => {
      invalidateAndReload();
    };
    const handleSyncProgress = (payload?: { phase?: string; outcome?: string } | null) => {
      if (payload?.phase === 'completed' || payload?.outcome === 'partial') {
        invalidateAndReload();
      }
    };
    const onWindowSyncProgress = (event: Event) => {
      handleSyncProgress((event as CustomEvent<{ phase?: string; outcome?: string } | null>).detail);
    };
    window.addEventListener('data-governance:local-change', onConflictOrLocalGovernanceChange);
    window.addEventListener(SYNC_PROGRESS_EVENT, onWindowSyncProgress);
    const unlistenSyncProgress = listen<{ phase?: string; outcome?: string }>(
      SYNC_PROGRESS_EVENT,
      (event) => {
        if (!disposed) handleSyncProgress(event.payload);
      },
    ).catch(() => undefined);
    return () => {
      disposed = true;
      stopLearningSync();
      stopChatV2Sync();
      window.removeEventListener('data-governance:local-change', onConflictOrLocalGovernanceChange);
      window.removeEventListener(SYNC_PROGRESS_EVENT, onWindowSyncProgress);
      void unlistenSyncProgress.then((unlisten) => unlisten?.());
    };
  }, [invalidateAndReload]);

  return {
    allTags,
    tagsBySession,
    loading,
    loadAllTags,
    loadTagsForSessions,
    addTag,
    removeTag,
    selectedFilterTags,
    toggleFilterTag,
    clearFilter,
  };
}

export default useSessionTags;

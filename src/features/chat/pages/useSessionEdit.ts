import React, { useCallback, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { sessionManager } from '../core/session/sessionManager';
import { groupCache } from '../core/store/groupCache';
import { getSessionTitleText } from '../utils/sessionTitle';
import { buildPinnedSessionMetadata, isSuperAgentSession } from '../utils/sessionPin';
import type { CreateGroupRequest, SessionGroup, UpdateGroupRequest } from '../types/group';
import type { ChatSession } from '../types/session';
import type { DragEndEvent } from '@dnd-kit/core';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { showArchiveSessionToast } from '../utils/archiveSessionToast';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { useSessionListStore } from '../stores/sessionListStore';
import { commitSessionRemoval } from '../utils/sessionRemoval';
import { replaceRemovedSession } from './replaceRemovedSession';
import { hasPendingSidebarMove, moveSidebarSession } from '@/api/moveSidebarSession';
import i18n, { type TFunction } from 'i18next';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;

const emitSessionListUpdated = () => {
  window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
};

export interface UseSessionEditDeps {
  resetDeleteConfirmation: () => void;
  currentSessionId: string | null;
  selectionEpochRef?: React.RefObject<number>;
  setCurrentSessionId: (id: string | null | ((prev: string | null) => string | null)) => void;
  setEditingSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setEditingTitle: React.Dispatch<React.SetStateAction<string>>;
  setRenamingSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setRenameError: React.Dispatch<React.SetStateAction<string | null>>;
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setGroupEditorOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setEditingGroup: React.Dispatch<React.SetStateAction<SessionGroup | null>>;
  setGroupEditorAutoFocusField: React.Dispatch<React.SetStateAction<'name' | null>>;
  setViewMode: React.Dispatch<React.SetStateAction<'sidebar' | 'browser'>>;
  setSessionSheetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setPendingArchiveGroup: React.Dispatch<React.SetStateAction<SessionGroup | null>>;
  setGroupPinnedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setMobileResourcePanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  editingTitle: string;
  editingGroup: SessionGroup | null;
  pendingArchiveGroup: SessionGroup | null;
  sessionsRef: React.MutableRefObject<ChatSession[]>;
  groupPickerAddRef: React.MutableRefObject<((sourceId: string) => 'added' | 'removed' | false) | null>;
  t: TFunction<any, any>;
  updateGroup: (id: string, payload: UpdateGroupRequest) => Promise<SessionGroup | void>;
  createGroup: (payload: CreateGroupRequest) => Promise<SessionGroup | void>;
  archiveGroup: (id: string) => Promise<void>;
  reorderGroups: (ids: string[]) => void;
  loadUngroupedCount: () => Promise<void>;
  getOrCreateHiddenDraftSession: (groupId?: string | null) => Promise<ChatSession>;
  beginSessionReplacement?: () => () => boolean;
  setTotalSessionCount?: React.Dispatch<React.SetStateAction<number | null>>;
  groupDragDisabled: boolean;
  visibleGroups: SessionGroup[];
}

export function useSessionEdit(deps: UseSessionEditDeps) {
  const {
    resetDeleteConfirmation, currentSessionId, selectionEpochRef, setCurrentSessionId, setEditingSessionId, setEditingTitle,
    setRenamingSessionId, setRenameError, setSessions,
    setGroupEditorOpen, setEditingGroup, setGroupEditorAutoFocusField,
    setViewMode, setSessionSheetOpen, setPendingArchiveGroup,
    setGroupPinnedIds, setMobileResourcePanelOpen,
    editingTitle, editingGroup, pendingArchiveGroup, sessionsRef,
    groupPickerAddRef, t,
    updateGroup, createGroup, archiveGroup, reorderGroups,
    loadUngroupedCount, getOrCreateHiddenDraftSession, beginSessionReplacement, setTotalSessionCount, groupDragDisabled, visibleGroups,
  } = deps;
  // 分组拖拽排序已收敛到桌面 ModernSidebar 的 HTML5 DnD（dnd-kit 路径随 SortableGroupItem 移除）
  void reorderGroups;
  void groupDragDisabled;
  void visibleGroups;

  const activeId = useRef(currentSessionId);
  React.useLayoutEffect(() => {
    activeId.current = currentSessionId;
    return () => { activeId.current = null; };
  }, [currentSessionId]);
  const archiving = useRef(new Set<string>());
  const renameRevision = useRef(0);

  // 开始编辑会话名称
  const startEditSession = useCallback((session: ChatSession, e: React.MouseEvent) => {
    e.stopPropagation();
    renameRevision.current += 1;
    setRenamingSessionId(null);
    setRenameError(null);
    setEditingSessionId(session.id);
    setEditingTitle(getSessionTitleText(session.title, ''));
    resetDeleteConfirmation();
  }, [resetDeleteConfirmation, setEditingSessionId, setEditingTitle, setRenameError, setRenamingSessionId]);

  // 保存会话名称
  const saveSessionTitle = useCallback(async (sessionId: string) => {
    const trimmedTitle = editingTitle.trim();
    if (!trimmedTitle) {
      setRenameError(t('page.renameEmptyError'));
      return;
    }

    const currentSession = sessionsRef.current.find((s) => s.id === sessionId);
    const currentTitle = getSessionTitleText(currentSession?.title, '');

    if (currentTitle === trimmedTitle) {
      setRenameError(null);
      setEditingSessionId(null);
      return;
    }

    const revision = ++renameRevision.current;
    try {
      setRenameError(null);
      setRenamingSessionId(sessionId);
      await invoke('chat_v2_update_session_settings', {
        sessionId,
        settings: { title: trimmedTitle },
      });
      
      // 更新本地状态
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId ? { ...s, title: trimmedTitle, titleLocked: true } : s
        )
      );
      sessionManager.get(sessionId)?.setState({ title: trimmedTitle });
      emitSessionListUpdated();
      if (revision !== renameRevision.current) return;
      setEditingSessionId(null);
      setEditingTitle('');
    } catch (error) {
      const message = getErrorMessage(error);
      console.error('[ChatV2Page] Failed to rename session:', message);
      if (revision === renameRevision.current) setRenameError(t('page.renameFailed'));
    } finally {
      if (revision === renameRevision.current) setRenamingSessionId(null);
    }
  }, [editingTitle, sessionsRef, setEditingSessionId, setEditingTitle, setRenameError, setRenamingSessionId, setSessions, t]);

  // 取消编辑
  const cancelEditSession = useCallback(() => {
    renameRevision.current += 1;
    setRenamingSessionId(null);
    setRenameError(null);
    setEditingSessionId(null);
    setEditingTitle('');
  }, [setEditingSessionId, setEditingTitle, setRenameError, setRenamingSessionId]);

  const togglePinSession = useCallback(async (sessionId: string, pinned: boolean, metadata?: ChatSession['metadata']) => {
    try {
      const effectivePinned = pinned || isSuperAgentSession({ metadata });
      const updated = await invoke<ChatSession | undefined>('chat_v2_update_session_settings', {
        sessionId,
        settings: { metadataPatch: { pinned: effectivePinned ? true : null } },
      });

      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? {
                ...session,
                metadata: updated?.metadata ?? buildPinnedSessionMetadata(session.metadata, effectivePinned),
              }
            : session
        )
      );
      emitSessionListUpdated();
    } catch (error) {
      console.error('[ChatV2Page] Failed to toggle session pin:', getErrorMessage(error));
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [setSessions]);

  const archiveSession = useCallback(async (sessionId: string) => {
    if (archiving.current.has(sessionId)) return;
    archiving.current.add(sessionId);
    const epoch = selectionEpochRef?.current;
    try {
      await invoke('chat_v2_archive_session', { sessionId });

      commitSessionRemoval(sessionId, 'archive', setSessions);
      setTotalSessionCount?.((prev) => (prev !== null ? Math.max(0, prev - 1) : null));
      emitSessionListUpdated();
      void loadUngroupedCount();

      await replaceRemovedSession({
        isCurrent: () => activeId.current === sessionId && selectionEpochRef?.current === epoch,
        beginWaiting: beginSessionReplacement,
        sessions: () => useSessionListStore.getState().sessions,
        pendingRemoval: archiving.current,
        getDraft: getOrCreateHiddenDraftSession,
        select: setCurrentSessionId,
      });

      showArchiveSessionToast(t);
    } catch (error) {
      console.error('[ChatV2Page] Failed to archive session:', getErrorMessage(error));
      showGlobalNotification('error', t('page.archiveSessionFailed'), getErrorMessage(error));
      emitSessionListUpdated();
    } finally {
      archiving.current.delete(sessionId);
    }
  }, [selectionEpochRef, setCurrentSessionId, setSessions, t, getOrCreateHiddenDraftSession, beginSessionReplacement, loadUngroupedCount, setTotalSessionCount]);

  // ===== 分组管理 =====
  const openCreateGroup = useCallback(() => {
    setEditingGroup(null);
    setGroupEditorAutoFocusField('name');
    setGroupEditorOpen(true);
    setViewMode('sidebar');
    setSessionSheetOpen(false);
  }, [setEditingGroup, setGroupEditorAutoFocusField, setGroupEditorOpen, setSessionSheetOpen, setViewMode]);

  const openEditGroup = useCallback((group: SessionGroup) => {
    setEditingGroup(group);
    setGroupEditorAutoFocusField(null);
    setGroupEditorOpen(true);
    setViewMode('sidebar');
    setSessionSheetOpen(false);
  }, [setEditingGroup, setGroupEditorAutoFocusField, setGroupEditorOpen, setSessionSheetOpen, setViewMode]);

  const openRenameGroup = useCallback((group: SessionGroup) => {
    setEditingGroup(group);
    setGroupEditorAutoFocusField('name');
    setGroupEditorOpen(true);
    setViewMode('sidebar');
    setSessionSheetOpen(false);
  }, [setEditingGroup, setGroupEditorAutoFocusField, setGroupEditorOpen, setSessionSheetOpen, setViewMode]);

  const closeGroupEditor = useCallback(() => {
    setGroupEditorOpen(false);
    setEditingGroup(null);
    setGroupEditorAutoFocusField(null);
    // 清理分组资源选择器状态
    groupPickerAddRef.current = null;
    setGroupPinnedIds(new Set());
    setMobileResourcePanelOpen(false);
  }, [groupPickerAddRef, setEditingGroup, setGroupEditorAutoFocusField, setGroupEditorOpen, setGroupPinnedIds, setMobileResourcePanelOpen]);

  const handleSubmitGroup = useCallback(async (payload: CreateGroupRequest | UpdateGroupRequest) => {
    try {
      if (editingGroup) {
        return await updateGroup(editingGroup.id, payload as UpdateGroupRequest);
      }
      return await createGroup(payload as CreateGroupRequest);
    } catch (error) {
      console.error('[ChatV2Page] Failed to save group:', getErrorMessage(error));
      // 向上抛出，让 GroupEditorPanel 展示保存失败提示并保持编辑器打开
      throw error;
    }
  }, [createGroup, editingGroup, updateGroup]);

  const applySessionGroupUpdate = useCallback((sessionId: string, groupId: string | null) => {
    setSessions((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, groupId: groupId ?? undefined } : s))
    );
    const store = sessionManager.get(sessionId);
    if (store) {
      // Update groupId in store
      const storeUpdate: Record<string, unknown> = { groupId: groupId ?? null };

      // P0-3 fix: Update group snapshots in metadata when moving between groups
      // (groupSystemPromptSnapshot + groupDefaultRuntimeRootIdSnapshot)
      const currentMetadata = store.getState().sessionMetadata;
      if (groupId) {
        const group = groupCache.get(groupId);
        let nextMetadata: Record<string, unknown> | null = currentMetadata
          ? { ...currentMetadata }
          : null;
        let changed = false;

        if (group?.systemPrompt) {
          nextMetadata = {
            ...(nextMetadata ?? {}),
            groupSystemPromptSnapshot: group.systemPrompt,
          };
          changed = true;
        } else if (nextMetadata?.groupSystemPromptSnapshot) {
          const { groupSystemPromptSnapshot: _, ...rest } = nextMetadata;
          nextMetadata = Object.keys(rest).length > 0 ? rest : null;
          changed = true;
        }

        if (group?.defaultRuntimeRootId) {
          nextMetadata = {
            ...(nextMetadata ?? {}),
            groupDefaultRuntimeRootIdSnapshot: group.defaultRuntimeRootId,
          };
          changed = true;
        } else if (nextMetadata?.groupDefaultRuntimeRootIdSnapshot) {
          const { groupDefaultRuntimeRootIdSnapshot: _, ...rest } = nextMetadata;
          nextMetadata = Object.keys(rest).length > 0 ? rest : null;
          changed = true;
        }

        if (changed) {
          storeUpdate.sessionMetadata = nextMetadata;
        }
      } else if (
        currentMetadata?.groupSystemPromptSnapshot ||
        currentMetadata?.groupDefaultRuntimeRootIdSnapshot
      ) {
        // Moved to ungrouped — remove stale snapshots
        const {
          groupSystemPromptSnapshot: _sp,
          groupDefaultRuntimeRootIdSnapshot: _rr,
          ...rest
        } = currentMetadata;
        storeUpdate.sessionMetadata = Object.keys(rest).length > 0 ? rest : null;
      }

      store.setState(storeUpdate);
    }
  }, [setSessions]);

  const confirmArchiveGroup = useCallback(async () => {
    if (!pendingArchiveGroup) return;
    try {
      await archiveGroup(pendingArchiveGroup.id);
      setPendingArchiveGroup(null);
    } catch (error) {
      console.error('[ChatV2Page] Failed to archive group:', getErrorMessage(error));
    }
  }, [archiveGroup, pendingArchiveGroup, setPendingArchiveGroup]);

  // 归档分组（直接执行版）：供侧栏等已自带行内二次确认的表面使用
  const archiveGroupDirect = useCallback(async (group: SessionGroup) => {
    try {
      await archiveGroup(group.id);
    } catch (error) {
      console.error('[ChatV2Page] Failed to archive group:', getErrorMessage(error));
    }
  }, [archiveGroup]);

  const moveSessionToGroup = useCallback(async (sessionId: string, groupId?: string) => {
    try {
      await moveSidebarSession(sessionId, groupId ?? null);
      applySessionGroupUpdate(sessionId, groupId ?? null);
      emitSessionListUpdated();
      void loadUngroupedCount();
    } catch (error) {
      console.error('[ChatV2Page] Failed to move session to group:', getErrorMessage(error));
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [applySessionGroupUpdate, loadUngroupedCount]);

  // dnd-kit DragEndEvent：over.id 为目标 droppable（session-group:<id> / session-ungrouped），
  // 源容器 id 由 DraggableSessionRow 经 active.data.sourceDroppableId 传入
  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (!over) return;

    // SESSION-level drag only（分组排序走桌面 ModernSidebar 的 HTML5 拖拽）
    const destDroppableId = String(over.id);
    const sourceDroppableId = (active.data.current as { sourceDroppableId?: string } | undefined)
      ?.sourceDroppableId;
    const sessionId = String(active.id).replace(/^session:/, '');
    if (destDroppableId === sourceDroppableId && !hasPendingSidebarMove(sessionId)) return;
    if (destDroppableId === 'session-ungrouped') {
      moveSessionToGroup(sessionId, undefined);
      return;
    }
    if (destDroppableId.startsWith('session-group:')) {
      const destGroupId = destDroppableId.replace('session-group:', '');
      moveSessionToGroup(sessionId, destGroupId);
    }
  }, [moveSessionToGroup]);

  // 格式化时间
  const formatTime = useCallback((isoString: string): string => {
    const date = new Date(isoString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return t('common.justNow') as string;
    if (diffMins < 60) return t('common.minutesAgo', { count: diffMins } as any) as string;
    if (diffHours < 24) return t('common.hoursAgo', { count: diffHours } as any) as string;
    if (diffDays < 7) return t('common.daysAgo', { count: diffDays } as any) as string;
    return date.toLocaleDateString(i18n.resolvedLanguage ?? i18n.language);
  }, [t]);

  return {
    startEditSession,
    saveSessionTitle,
    cancelEditSession,
    archiveSession,
    togglePinSession,
    openCreateGroup,
    openEditGroup,
    openRenameGroup,
    closeGroupEditor,
    handleSubmitGroup,
    applySessionGroupUpdate,
    confirmArchiveGroup,
    archiveGroupDirect,
    moveSessionToGroup,
    handleDragEnd,
    formatTime,
  };
}

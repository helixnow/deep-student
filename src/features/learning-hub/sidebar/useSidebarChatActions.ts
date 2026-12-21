import type React from 'react';
import { useCallback } from 'react';
import { folderApi, pathApi, type DstuNode } from '@/dstu';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { pLimit } from '@/utils/concurrency';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import type { VfsResourceType } from '@/features/chat/context/types';
import type { ContextMenuTarget } from '../components/LearningHubContextMenu';
import type { UseVfsContextInjectReturn } from '../hooks';
import type { LearningHubSidebarProps } from '../types';
import type { SidebarT } from './sidebarConstants';

type ReferenceOptions = { openAttachmentPanel?: boolean; draftPrompt?: string };

type ReferenceToChat = (
  target: ContextMenuTarget,
  options?: ReferenceOptions,
) => Promise<boolean>;

export async function resolveReferenceGroupId(folderId: string | null | undefined): Promise<string | null> {
  const spaces = useStudySpaceStore.getState();
  if (!folderId) return null;
  const roots = new Map(Object.keys(spaces.groupsById).flatMap(id => {
    const root = spaces.getStudySpace(id)?.rootFolderId;
    return root ? [[root, id] as const] : [];
  }));
  const directGroup = roots.get(folderId);
  if (directGroup) return directGroup;
  const breadcrumbs = await folderApi.getBreadcrumbs(folderId);
  if (!breadcrumbs.ok) throw breadcrumbs.error;
  for (const ancestor of [...breadcrumbs.value].reverse()) {
    const group = roots.get(ancestor.id);
    if (group) return group;
  }
  return null;
}

/** 右键「引用到对话」→ injectToChat */
export function useSidebarReferenceToChat({
  folderId,
  isSmallScreen = false,
  injectToChat,
  onReferenceToChat,
  t,
}: {
  folderId?: string | null;
  isSmallScreen?: boolean;
  injectToChat: UseVfsContextInjectReturn['injectToChat'];
  onReferenceToChat: LearningHubSidebarProps['onReferenceToChat'];
  t: SidebarT;
}) {
  // ★ 右键「引用到对话」→ injectToChat（对齐批量注入契约）
  const handleReferenceToChat = useCallback(async (
    target: ContextMenuTarget,
    options?: ReferenceOptions,
  ): Promise<boolean> => {
    // Keep the pre-refactor map semantics; changing inherited-key behaviour is
    // a separate behaviour change, not part of the switch migration.
    const typeMap: Record<string, VfsResourceType> = {
      note: 'note', textbook: 'textbook', exam: 'exam', translation: 'translation',
      essay: 'essay', image: 'image', file: 'file', mindmap: 'mindmap',
    };
    let sourceId: string | null = null;
    let sourceType: VfsResourceType | null = null;
    let name = '';

    if (target.type === 'resource') {
      const resource = target.resource;
      sourceType = typeMap[resource.type] ?? null;
      sourceId = resource.id;
      name = resource.title;
    } else if (target.type === 'folderItem') {
      const item = target.item;
      sourceType = typeMap[item.itemType] ?? null;
      sourceId = item.itemId || item.id;
      name = item.itemId || item.id;
    } else {
      return false;
    }

    if (!sourceId || !sourceType) {
      showGlobalNotification('warning', t('error.unsupportedResourceType', { type: 'unknown' }));
      return false;
    }

    const initialSessionId = sessionManager.getCurrentSessionId();
    const initialStore = initialSessionId && sessionManager.peek(initialSessionId);
    let groupId: string | null;
    let chat: typeof import('@/features/chat');
    try {
      const targetFolderId = target.type === 'folderItem' ? target.item.folderId : folderId;
      const sourceFolderId = targetFolderId ?? (await pathApi.getResourceLocation(sourceId)).folderId;
      groupId = await resolveReferenceGroupId(sourceFolderId);
      chat = await import('@/features/chat');
    } catch {
      showGlobalNotification('error', t('notes:reference.to_chat_failed'));
      return false;
    }
    // A folder lookup or cold chat load must not retarget this action to a newer draft.
    if (sessionManager.getCurrentSessionId() !== initialSessionId
      || (initialStore && sessionManager.peek(initialSessionId) !== initialStore)) {
      showGlobalNotification('warning', t('notes:reference.to_chat_failed'));
      return false;
    }
    const { ensureActiveChatSession, requestChatSessionNavigation, appendToChatDraft } = chat;
    const deferActivation = isSmallScreen && sourceType === 'note' && options?.openAttachmentPanel !== false;
    const sessionId = await ensureActiveChatSession({ groupId, ...(deferActivation && { deferActivation: true }) });
    if (!sessionId) {
      showGlobalNotification('warning', t('finder.multiSelect.noChatSession'));
      return false;
    }

    const recipient = sessionManager.peek(sessionId);
    const selected = sessionManager.getCurrentSessionId();
    const result = await injectToChat({
      sessionId,
      sourceId,
      sourceType,
      name,
      metadata: { title: name },
      openAttachmentPanel: options?.openAttachmentPanel,
    });
    if (result.success) {
      if (options?.draftPrompt && recipient && sessionManager.peek(sessionId) === recipient) {
        appendToChatDraft(recipient.getState(), options.draftPrompt);
      }
      if (!result.navigationOffered && sessionManager.getCurrentSessionId() === selected) {
        const spaces = useStudySpaceStore.getState();
        if (spaces.activeSpaceId !== groupId) spaces.setActiveSpace(groupId);
        requestChatSessionNavigation(sessionId);
      }
      if (result.contextRef) onReferenceToChat?.(result.contextRef);
    }
    return result.success;
  }, [folderId, injectToChat, isSmallScreen, onReferenceToChat, t]);

  return handleReferenceToChat;
}

/** 资料 → 闪卡一步入口 */
export function useMakeCardsAction({
  handleReferenceToChat,
  t,
}: {
  handleReferenceToChat: ReferenceToChat;
  t: SidebarT;
}) {
  // 资料 → 闪卡一步入口：新开一个对话（不混进正在进行的话题）→ 引用这份资料 →
  // 切到聊天并预填制卡指令（不自动发送，便于改数量/模板）。
  const handleMakeCards = useCallback(async (target: ContextMenuTarget) => {
    const name = target.type === 'resource'
      ? target.resource.title
      : target.type === 'folderItem' ? (target.item.itemId || target.item.id) : '';
    await handleReferenceToChat(target, {
      openAttachmentPanel: false,
      draftPrompt: t('contextMenu.makeCardsPrompt', { name }),
    });
  }, [handleReferenceToChat, t]);

  return handleMakeCards;
}

export interface BatchAddToChatContext {
  selectedIds: Set<string>;
  canAddToChatInCurrentView: boolean;
  canInject: UseVfsContextInjectReturn['canInject'];
  sessionId?: string;
  t: SidebarT;
  setIsBatchProcessing: React.Dispatch<React.SetStateAction<boolean>>;
  items: DstuNode[];
  injectToChat: UseVfsContextInjectReturn['injectToChat'];
  isMountedRef: React.MutableRefObject<boolean>;
  clearSelection: () => void;
  setSelectedIds: (ids: Set<string>) => void;
}

// ★ 批量添加到对话（将选中的文件引用发送到 Chat V2 附件区域）
export async function batchAddSelectionToChat({
  selectedIds,
  canAddToChatInCurrentView,
  canInject,
  sessionId,
  t,
  setIsBatchProcessing,
  items,
  injectToChat,
  isMountedRef,
  clearSelection,
  setSelectedIds,
}: BatchAddToChatContext): Promise<void> {
  if (selectedIds.size === 0 || !canAddToChatInCurrentView) return;
  if (!canInject()) {
    showGlobalNotification('warning', t('finder.multiSelect.noChatSession'));
    return;
  }

  setIsBatchProcessing(true);

  try {
    const idsArray = Array.from(selectedIds);
    const limit = pLimit(3);

    const injectResults = await Promise.all(idsArray.map((id) =>
      limit(async () => {
        const item = items.find(i => i.id === id);
        if (!item) {
          return { id, ok: false, error: t('error.itemNotFound') };
        }

        // 文件夹不支持添加到对话
        if (item.type === 'folder') {
          return { id, ok: false, error: t('error.folderCannotAddToChat') };
        }

        // 映射 DstuNodeType 到 VfsResourceType
        const typeMap: Record<string, VfsResourceType> = {
          note: 'note', textbook: 'textbook', exam: 'exam', translation: 'translation',
          essay: 'essay', image: 'image', file: 'file', mindmap: 'mindmap',
        };
        const sourceType = typeMap[item.type];
        if (!sourceType) {
          return { id, ok: false, error: t('error.unsupportedResourceType', { type: item.type }) };
        }

        const result = await injectToChat({
          ...(sessionId && { sessionId }),
          sourceId: item.sourceId || item.id,
          sourceType,
          name: item.name,
          metadata: { title: item.name },
          resourceHash: item.resourceHash,
          openAttachmentPanel: false,
        });

        return { id, ok: result.success, error: result.error };
      })
    ));

    if (!isMountedRef.current) return;

    const failedResults = injectResults.filter(r => !r.ok);
    const succeeded = injectResults.length - failedResults.length;
    const failed = failedResults.length;

    if (succeeded > 0) {
      window.dispatchEvent(new CustomEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL', { detail: sessionId ? { sessionId } : undefined }));
    }

    if (failed === 0) {
      showGlobalNotification('success', t('finder.multiSelect.addToChatSuccess', { count: succeeded }));
      clearSelection();
    } else if (succeeded > 0) {
      showGlobalNotification('warning',
        t('finder.multiSelect.addToChatPartial', { succeeded, failed })
      );
      // 保留失败项的选择状态
      const failedIds = failedResults.map(r => r.id);
      setSelectedIds(new Set(failedIds));
    } else {
      showGlobalNotification('error', t('finder.multiSelect.addToChatFailed'));
    }
  } catch (err) {
    debugLog.error('[LearningHub] 批量添加到对话失败:', err);
    showGlobalNotification('error', t('finder.multiSelect.addToChatFailed'));
  } finally {
    if (isMountedRef.current) {
      setIsBatchProcessing(false);
    }
  }
}

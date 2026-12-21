/**
 * useVfsContextInject Hook
 *
 * 将 VFS 资源通过引用模式注入到 Chat V2 对话上下文中。
 *
 * ★ 核心设计原则（文档 24）：
 * - 只存储引用（sourceId + resourceHash），不存储内容
 * - 发送时实时解析获取当前路径和内容
 * - 文件移动后引用仍然有效
 *
 * @module features/learning-hub/hooks/useVfsContextInject
 * @see 24-LRFS统一入口模型与访达式资源管理器.md - Prompt 10
 */

import { invoke } from '@tauri-apps/api/core';
import type { ChatSession } from '@/features/chat/types/session';
import { isContentDirty, saveContentNow } from '@/shared/content/contentDirtyRegistry';
import { mimeTypeFromFileName } from '@/hooks/useTauriDragAndDrop';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import type { TFunction } from 'i18next';
import { dispatchTypedEvent } from '@/events';
import { requestChatSessionNavigation } from '@/shared/pendingChatNavigation';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { resourceStoreApi } from '@/features/chat/resources';
import { getResourceRefsV2 } from '@/features/chat/context/vfsRefApi';
import type { VfsContextRefData, VfsResourceType } from '@/features/chat/context/types';
import type { ContextRef } from '@/features/chat/resources/types';
import type { AttachmentMeta, ChatStore } from '@/features/chat';
import {
  getAttachmentMediaType,
  buildDefaultInjectModes,
} from '@/features/chat/components/input-bar/injectModeUtils';
import { isCurrentChatModelMultimodal } from '@/features/chat/hooks/useAvailableModels';
import { fetchLibraryAttachmentProcessing } from '@/features/chat/components/input-bar/libraryAttachmentProcessing';
import { getErrorMessage } from '@/utils/errorUtils';
import { VfsErrorCode } from '@/shared/result';
import { debugLog } from '@/debug-panel/debugMasterSwitch';


// ============================================================================
// 类型定义
// ============================================================================

/**
 * 注入参数
 */
export interface VfsInjectParams {
  /** 资源 ID（note_xxx, tb_xxx, tr_xxx, essay_xxx, exam_xxx） */
  sourceId: string;
  /** 资源类型 */
  sourceType: VfsResourceType;
  /** 资源名称（用于显示） */
  name: string;
  fileCue?: string;
  /** 元数据 */
  metadata?: Record<string, unknown>;
  /** 资源 hash（可选，如果已知） */
  resourceHash?: string;
  /** 添加后是否展开附件面板（默认展开） */
  openAttachmentPanel?: boolean;
  sessionId?: string;
}

/**
 * 注入结果
 */
export interface VfsInjectResult {
  success: boolean;
  contextRef?: ContextRef;
  /** A mobile notification lets the user decide when to leave the library. */
  navigationOffered?: boolean;
  error?: string;
}

/**
 * Hook 返回值
 */
export interface UseVfsContextInjectReturn {
  /** 将资源注入到对话上下文 */
  injectToChat: (params: VfsInjectParams) => Promise<VfsInjectResult>;
  getReferenceTarget: typeof getReferenceTarget;
  /** 检查是否可以注入（有活跃会话） */
  canInject: () => boolean;
  /** 是否正在注入 */
  isInjecting: boolean;
}

// ============================================================================
// 日志前缀
// ============================================================================

const LOG_PREFIX = '[useVfsContextInject]';

// ============================================================================
// Hook 实现
// ============================================================================

export async function prepareMobileNoteReference(sessionId: string, sourceId: string, t: TFunction) {
  const store = sessionManager.get(sessionId);
  if (!store) throw new Error(t('notes:reference.session_not_found'));
  const signal = store.getState().getSendSignal?.();
  if (isContentDirty('note', sourceId) && !(await saveContentNow('note', sourceId))) {
    throw new Error(t('notes:host.save_before_attach'));
  }
  const { restoreDraftSession, isChatDraftReady } = await import('@/features/chat');
  if (signal?.aborted || sessionManager.peek(sessionId) !== store) throw new Error(t('notes:reference.session_not_found'));
  // Restore the selected draft's refs without waiting for model metadata or selecting another session.
  if (!store.getState().isDataLoaded) await restoreDraftSession(store, signal);
  if (signal?.aborted || !isChatDraftReady(store)) {
    throw new Error(signal?.aborted || sessionManager.peek(sessionId) !== store
      ? t('notes:reference.session_not_found')
      : t('chatV2:error.sessionLoadFailedMessage'));
  }
}

/** Both reference entry points commit to the same composer. Only navigation is deferred. */
export async function commitChatReference({
  state, contextRef, attachment, isSmallScreen, openAttachmentPanel = true, onOpenChat, t,
}: {
  state: ChatStore;
  contextRef: ContextRef;
  attachment: AttachmentMeta;
  isSmallScreen: boolean;
  openAttachmentPanel?: boolean;
  onOpenChat?: () => void;
  t: TFunction;
}) {
  const { sessionId } = state;
  const isNote = contextRef.typeId === 'note';
  const { sourceId } = attachment;
  const restoredIds = new Set<string>();
  if (isNote && sourceId) {
    // Restored notes have a pending ref but no attachment. Match the VFS source, never the title.
    const restored = state.pendingContextRefs?.filter(ref => ref.typeId === 'note'
      && !ref.autoLoaded && !ref.isSticky && ref.resourceId !== contextRef.resourceId
      && !state.attachments.some(item => item.resourceId === ref.resourceId)) ?? [];
    if (restored.length) {
      const store = sessionManager.get(sessionId);
      await Promise.all(restored.map(async ref => {
        const resource = await resourceStoreApi.get(ref.resourceId);
        if (resource?.sourceId === sourceId) restoredIds.add(ref.resourceId);
      }));
      if (!store || sessionManager.peek(sessionId) !== store) throw new Error(t('notes:reference.session_not_found'));
      state = store.getState();
    }
    if (isSmallScreen && isContentDirty('note', sourceId)) throw new Error(t('notes:host.save_before_attach'));
  }
  // The removed store can stay cached until its last save finishes.
  if (state.getSendSignal?.().aborted) throw new Error(t('notes:reference.session_not_found'));
  const protectedIds = new Set(state.pendingContextRefs?.filter(ref => ref.autoLoaded || ref.isSticky)
    .map(ref => ref.resourceId));
  const previous = isNote && sourceId
    ? state.attachments.filter(item => item.sourceId === sourceId && item.resourceId
      && item.resourceId !== contextRef.resourceId && !protectedIds.has(item.resourceId))
    : [];
  for (const item of previous) state.removeAttachment(item.id);
  for (const id of restoredIds) {
    if (!protectedIds.has(id)) state.removeContextRef(id);
  }
  const replaced = previous.length > 0 || restoredIds.size > 0;
  state.addContextRef(contextRef);
  if (!state.attachments.some(item => item.resourceId === contextRef.resourceId)) {
    state.addAttachment(attachment);
  }

  // Batch selection and “make cards” own their feedback/navigation.
  const navigationOffered = isNote && isSmallScreen && openAttachmentPanel;
  if (navigationOffered) {
    const title = (typeof state.title === 'string' && state.title.trim()) || (state.messageOrder?.length
      ? t('notes:reference.untitled_chat')
      : t('notes:reference.new_chat'));
    const message = replaced
      ? t('notes:reference.updated_in_chat', { title })
      : t('notes:reference.added_to_chat', { title });
    showGlobalNotification('success', message, undefined, {
      replaceKey: 'learning-hub-note-reference',
      action: {
        label: t('notes:reference.go_ask'),
        onClick: async () => {
          if (sourceId && isContentDirty('note', sourceId) && !(await saveContentNow('note', sourceId))) {
            showGlobalNotification('error', t('notes:host.save_before_attach'));
            return;
          }
          // Deletion can leave a cached store. Check persistence before closing the editor.
          const target = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId }).catch(() => null);
          if (!target || target.id !== sessionId || (target.persistStatus && target.persistStatus !== 'active')) {
            showGlobalNotification('warning', t('notes:reference.session_not_found'));
            return;
          }
          if (sourceId && isContentDirty('note', sourceId)) {
            showGlobalNotification('error', t('notes:host.save_before_attach'));
            return;
          }
          const groupId = target.groupId ?? null;
          const spaces = useStudySpaceStore.getState();
          if (spaces.activeSpaceId !== groupId) spaces.setActiveSpace(groupId);
          onOpenChat?.();
          requestChatSessionNavigation(sessionId);
        },
      },
    });
  } else {
    showGlobalNotification('success', replaced
      ? t('notes:host.replaced_reference')
      : t('notes:reference.to_chat_success'));
    if (openAttachmentPanel) dispatchTypedEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL', { sessionId });
  }
  return { navigationOffered };
}

/** Capture the destination before a note save can yield to a session switch. */
function getReferenceTarget() {
  const sessionId = sessionManager.getCurrentSessionId();
  const state = sessionId && sessionManager.get(sessionId)?.getState();
  return state ? { sessionId: state.sessionId, spaceId: state.groupId } : null;
}

/**
 * VFS 引用模式上下文注入 Hook
 *
 * 提供将 VFS 资源（笔记、教材、题目集、翻译、作文）注入到对话上下文的能力。
 * 使用引用模式，只存储 sourceId + resourceHash，不存储实际内容。
 */
export function useVfsContextInject({ onOpenChat }: { onOpenChat?: () => void } = {}): UseVfsContextInjectReturn {
  const { isSmallScreen } = useBreakpoint();
  const { t } = useTranslation(['learningHub', 'notes', 'chat_module']);
  const [isInjecting, setIsInjecting] = useState(false);

  /**
   * 检查是否可以注入
   * 仅当前活跃会话存在时才允许注入，避免资源进入不可见的旧会话。
   */
  const canInject = useCallback((): boolean => {
    const currentId = sessionManager.getCurrentSessionId();
    return Boolean(currentId && sessionManager.has(currentId));
  }, []);

  /**
   * 将资源注入到对话上下文
   */
  const injectToChat = useCallback(
    async (params: VfsInjectParams): Promise<VfsInjectResult> => {
      const {
        sourceId, sourceType, name, metadata, resourceHash, openAttachmentPanel = true,
      } = params;

      debugLog.log(LOG_PREFIX, 'injectToChat:', { sourceId, sourceType, name });

      // 1. 检查是否有活跃会话
      const activeSessionId = params.sessionId ?? sessionManager.getCurrentSessionId();
      const store = activeSessionId ? sessionManager.get(activeSessionId) : undefined;
      if (!activeSessionId || !store) {
        const errorMsg = t('notes:reference.no_active_session');
        showGlobalNotification('warning', errorMsg);
        return { success: false, error: errorMsg };
      }

      setIsInjecting(true);

      try {
        if (sourceType === 'note' && isSmallScreen) {
          await prepareMobileNoteReference(activeSessionId, sourceId, t);
        }
        // 2. 获取资源引用（只有 sourceId + resourceHash）
        const result = await getResourceRefsV2([sourceId], false, 1);

        if (!result.ok) {
          // 根据错误类型显示不同提示
          let errorMsg = t('learningHub:context.resourceNotFound');
          const vfsError = result.error;

          if (vfsError.code === VfsErrorCode.NOT_FOUND) {
            errorMsg = t('chat_module:vfs_inject.resource_not_found', {
              defaultValue: '资源 {{sourceId}} 未找到',
              sourceId,
            });
          } else if (vfsError.code === VfsErrorCode.NETWORK) {
            errorMsg = t('chat_module:vfs_inject.network_error', {
              defaultValue: '网络错误，无法获取资源引用',
            });
          } else if (vfsError.code === VfsErrorCode.PERMISSION) {
            errorMsg = t('chat_module:vfs_inject.permission_denied', {
              defaultValue: '权限不足，无法访问资源',
            });
          } else {
            errorMsg = vfsError.toUserMessage();
          }

          debugLog.error(LOG_PREFIX, 'getResourceRefsV2 failed:', vfsError.code, errorMsg);
          showGlobalNotification('error', errorMsg);
          return { success: false, error: errorMsg };
        }

        const refData = result.value;

        // 如果提供了 resourceHash，覆盖后端返回的值
        if (resourceHash && refData.refs.length > 0) {
          refData.refs[0].resourceHash = resourceHash;
        }
        // 使用传入的名称和类型
        if (refData.refs.length > 0) {
          refData.refs[0].name = name;
          refData.refs[0].type = sourceType;
        }

        if (refData.refs.length === 0) {
          const errorMsg = t('learningHub:context.resourceNotFound');
          debugLog.error(LOG_PREFIX, 'No refs returned for sourceId:', sourceId);
          showGlobalNotification('error', errorMsg);
          return { success: false, error: errorMsg };
        }

        // 3. ★ 只存储引用，不存储内容
        // ★ 2026-07-08：resources.ResourceType 已补 mindmap，VfsResourceType 全量可直传
        const createResult = await resourceStoreApi.createOrReuse({
          type: sourceType,
          data: JSON.stringify(refData), // ★ 只存引用数据！
          sourceId,
          metadata: {
            name,
            refCount: refData.refs.length,
            truncated: refData.truncated,
            ...metadata,
          },
        });

        debugLog.log(LOG_PREFIX, 'Resource created/reused:', createResult);

        // 4. 构建 ContextRef 并添加到 Store
        // ★ P1 物质化补全：真实 mime/type、sourceId、显式 injectModes、可用的预览 URL
        const vfsMimeTypes: Record<string, string> = {
          note: 'text/markdown', textbook: 'application/pdf', exam: 'application/json',
          translation: 'text/markdown', essay: 'text/markdown', image: 'image/png',
          file: 'application/octet-stream', mindmap: 'application/json',
        };
        // 优先使用资源元数据中的真实 MIME，兜底走类型映射
        // 「导入资料」统一归为 textbook 类型，PPTX/DOCX/EPUB 也在其中：先看扩展名，
        // 否则全被当成 PDF，默认选中不存在的「图片」注入模式、附件一直「未就绪」
        const realMimeType = (typeof metadata?.mimeType === 'string' && metadata.mimeType)
          || mimeTypeFromFileName(name)
          || vfsMimeTypes[sourceType]
          || 'application/octet-stream';
        // SSOT 媒体识别：MIME OR 扩展名（覆盖空 mime 的 .png 等）
        const mediaType = getAttachmentMediaType(realMimeType, name);
        // ★ P0 契约：PDF/图片引用创建时显式写入 UI 默认注入模式，
        // 后端「缺省 text+image 双开」兜底逻辑不再触发
        // ★ P1（2026-09-07）：默认模式由当前会话模型能力驱动
        // ★ #449：引用路径（vfs_create_or_reuse）不带处理状态，按 VFS 文件 ID 补查真实
        // processingStatus/readyModes；否则已处理完的 PDF 以空 readyModes 入列被拦发送
        const [isMultimodal, processingPatch] = await Promise.all([
          mediaType === 'pdf' ? isCurrentChatModelMultimodal() : false,
          fetchLibraryAttachmentProcessing({ mimeType: realMimeType, name, sourceId }),
        ]);
        const injectModes = buildDefaultInjectModes(mediaType, {
          multimodal: isMultimodal, readyModes: processingPatch?.processingStatus?.readyModes,
        });
        const previewUrl = typeof metadata?.previewUrl === 'string' ? metadata.previewUrl : undefined;

        const contextRef: ContextRef = {
          resourceId: createResult.resourceId,
          hash: createResult.hash,
          typeId: sourceType,
          displayName: name,
          ...(injectModes ? { injectModes } : {}),
        };

        const attachmentMeta: AttachmentMeta = {
          id: `vfs-${sourceId}-${Date.now()}`,
          name,
          ...(params.fileCue ? { fileCue: params.fileCue } : {}),
          type: mediaType === 'image' || sourceType === 'image' ? 'image' : 'document',
          mimeType: realMimeType,
          size: typeof metadata?.size === 'number' ? metadata.size : 0,
          status: 'ready',
          resourceId: createResult.resourceId,
          sourceId,
          ...(previewUrl ? { previewUrl } : {}),
          ...(injectModes ? { injectModes } : {}),
          ...(processingPatch ?? {}),
          ...(mediaType === 'pdf' && processingPatch?.status === 'processing'
            ? { autoSelectPdfMode: true } : {}),
        };
        if (sessionManager.peek(activeSessionId) !== store) {
          const errorMsg = t('notes:reference.session_not_found');
          showGlobalNotification('error', errorMsg);
          return { success: false, error: errorMsg };
        }
        const { navigationOffered } = await commitChatReference({
          state: store.getState(), contextRef, attachment: attachmentMeta, isSmallScreen, openAttachmentPanel, onOpenChat, t,
        });

        debugLog.log(LOG_PREFIX, 'Context ref added:', contextRef);

        return {
          success: true,
          ...(navigationOffered ? { navigationOffered } : {}),
          contextRef,
        };
      } catch (error) {
        const errorMsg = getErrorMessage(error);
        debugLog.error(LOG_PREFIX, 'injectToChat failed:', errorMsg);
        showGlobalNotification('error', t('notes:reference.to_chat_failed'), errorMsg);
        return { success: false, error: errorMsg };
      } finally {
        setIsInjecting(false);
      }
    },
    [isSmallScreen, onOpenChat, t]
  );

  return {
    injectToChat,
    getReferenceTarget,
    canInject,
    isInjecting,
  };
}

export default useVfsContextInject;

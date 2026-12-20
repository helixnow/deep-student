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

import { mimeTypeFromFileName } from '@/hooks/useTauriDragAndDrop';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { resourceStoreApi } from '@/features/chat/resources';
import { getResourceRefsV2 } from '@/features/chat/context/vfsRefApi';
import type { VfsContextRefData, VfsResourceType } from '@/features/chat/context/types';
import type { ContextRef } from '@/features/chat/resources/types';
import type { AttachmentMeta } from '@/features/chat/core/types/common';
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
  error?: string;
}

/**
 * Hook 返回值
 */
export interface UseVfsContextInjectReturn {
  /** 将资源注入到对话上下文 */
  injectToChat: (params: VfsInjectParams) => Promise<VfsInjectResult>;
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

/**
 * VFS 引用模式上下文注入 Hook
 *
 * 提供将 VFS 资源（笔记、教材、题目集、翻译、作文）注入到对话上下文的能力。
 * 使用引用模式，只存储 sourceId + resourceHash，不存储实际内容。
 */
export function useVfsContextInject(): UseVfsContextInjectReturn {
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
      if (!activeSessionId || !sessionManager.has(activeSessionId)) {
        const errorMsg = t('notes:reference.no_active_session');
        showGlobalNotification('warning', errorMsg);
        return { success: false, error: errorMsg };
      }

      const store = sessionManager.get(activeSessionId);
      if (!store) {
        const errorMsg = t('notes:reference.session_not_found');
        showGlobalNotification('error', errorMsg);
        return { success: false, error: errorMsg };
      }

      setIsInjecting(true);

      try {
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
          isCurrentChatModelMultimodal(),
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

        // A note's content revision changes its resourceId. Re-attaching from the
        // editor should replace this source's pending reference, never a namesake.
        const previous = sourceType === 'note'
          ? store.getState().attachments.filter(item => item.sourceId === sourceId && item.resourceId !== contextRef.resourceId)
          : [];
        for (const item of previous) store.getState().removeAttachment(item.id);
        store.getState().addContextRef(contextRef);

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
        store.getState().addAttachment(attachmentMeta);

        // 新建/复用上下文引用是内部细节，对学习者只说结果
        showGlobalNotification('success', previous.length
          ? t('notes:host.replaced_reference')
          : t('notes:reference.to_chat_success'));

        // ★ Bug2 修复：通知 InputBar 打开附件面板，让用户看到已添加的资源
        // 注意：批量注入时由调用方统一派发一次，避免 N 次事件
        if (openAttachmentPanel) {
          window.dispatchEvent(new CustomEvent('CHAT_V2_OPEN_ATTACHMENT_PANEL'));
        }

        debugLog.log(LOG_PREFIX, 'Context ref added:', contextRef);

        return {
          success: true,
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
    [t]
  );

  return {
    injectToChat,
    canInject,
    isInjecting,
  };
}

export default useVfsContextInject;

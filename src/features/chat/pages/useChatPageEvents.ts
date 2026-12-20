import React, { useEffect, useRef, useState, useCallback, startTransition } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { extractMessageContentFromBlocks } from '../components/message/messageItemUtils';
import { pageLifecycleTracker } from '@/debug-panel/hooks/usePageLifecycle';
import { sessionManager } from '../core/session/sessionManager';
import { getChatMessageListScrollHandle, whenChatMessageListReady } from '../components/messageListScrollRegistry';
import type { SelectionRefData } from '../context/selectionRef';
import { registerOpenResourceHandler } from '@/dstu/openResource';
import type { DstuNode } from '@/dstu/types';
import { mapDstuNodeToLearningHubItem } from './openResourceMapping';
import { RESOURCE_ID_PREFIX_MAP } from '@/dstu/types/path';
import type { ResourceListItem, ResourceType } from '@/features/learning-hub/types';
import { useCommandEvents, COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { addTypedEventListener } from '@/events';
import type { ChatSession } from '../types/session';
import { useViewStore } from '@/stores/viewStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { APP_EVENTS } from '@/events/app';
import { CHAT_PANEL_PDF_FOCUS_SCOPE, requestPdfFocusUntilHandled } from './chatPdfFocus';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { TFunction } from 'i18next';
import {
  resolveClassicShellOpenNoteTarget,
  shouldChatHandleOpenNote,
  type DstuOpenNoteDetail,
} from '@/features/notes/openNoteEvent';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { requestLearningHubIntent } from '@/features/learning-hub/navigation/pendingLearningHubIntent';
import {
  type ChatSearchTarget,
  invalidatePendingChatNavigation,
  invalidatePendingChatPrefill,
  markChatPageReady,
} from '../navigation/pendingChatNavigation';
import { isHiddenDraftSession } from './draftSession';
import {
  MEDIA_REF_OPEN_EVENT,
  requestMediaFocusUntilHandled,
  type MediaRefOpenDetail,
} from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { resolveMediaResourceName } from '../components/MediaCitationBadge';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;
const WORKBENCH_HANDLED_ATTACHMENT_TYPES = new Set(['note', 'file', 'textbook', 'mindmap']);

async function checkChatVfsFileDeletedOrMissing(id: string): Promise<boolean> {
  if (!id.startsWith('file_') && !id.startsWith('tb_')) return false;
  try {
    const fileRecord = await invoke<{
      status?: string | null;
      deleted_at?: string | null;
      deletedAt?: string | null;
    } | null | undefined>('vfs_get_file', { fileId: id });
    if (fileRecord === undefined) return false;
    if (fileRecord === null) return true;
    return fileRecord.status === 'deleted' || Boolean(fileRecord.deleted_at || fileRecord.deletedAt);
  } catch (err) {
    console.debug('[ChatV2Page] vfs_get_file check skipped:', err);
    return false;
  }
}

export interface UseChatPageEventsDeps {
  notesContext: { openCanvasWithNote?: (noteId: string) => void } | null;
  t: TFunction<any, any>;
  loadSessions: () => Promise<void>;
  isInitialLoading: boolean;
  currentSessionId: string | null;
  createSession: (groupId?: string) => Promise<void>;
  createAnalysisSession: () => Promise<void>;
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setCurrentSessionId: (id: string | null | ((prev: string | null) => string | null), target?: ChatSearchTarget) => void;
  canvasSidebarOpen: boolean;
  toggleCanvasSidebar: () => void;
  setPendingOpenResource: React.Dispatch<React.SetStateAction<ResourceListItem | null>>;
  setOpenApp: React.Dispatch<React.SetStateAction<{ type: ResourceType; id: string; title: string; filePath?: string } | null>>;
  isSmallScreen: boolean;
  setMobileResourcePanelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  toggleRightPanel: () => void;
  showAttachment: () => void;
  sidebarCollapsed: boolean;
  handleSidebarCollapsedChange: (collapsed: boolean) => void;
  /** 冷启动加载期间收到显式新建会话意图（如跨功能 PREFILL_CHAT_INPUT newSession），避免自动恢复旧会话 */
  onEarlyNewSessionIntent?: () => void;
  /** 导航或新建会话前调用，用于关闭未修改的分组编辑器以立即呈现对话区 */
  onBeforeSessionReveal?: () => void;
}

export function useChatPageEvents(deps: UseChatPageEventsDeps) {
  const {
    notesContext, t, loadSessions, isInitialLoading, currentSessionId,
    createSession, createAnalysisSession,
    setSessions, setCurrentSessionId,
    canvasSidebarOpen, toggleCanvasSidebar, setPendingOpenResource,
    setOpenApp, isSmallScreen, setMobileResourcePanelOpen,
    toggleRightPanel, showAttachment,
    sidebarCollapsed, handleSidebarCollapsedChange,
    onEarlyNewSessionIntent, onBeforeSessionReveal,
  } = deps;
  // 导航事件监听器保持稳定，ready effect 重放事件时读取本次 render 的加载态。
  // 若把 isInitialLoading 放进监听器依赖，React 会先移除旧监听器，再由前面的
  // ready effect 派发，导致重放落在无监听器的间隙。
  const isInitialLoadingRef = useRef(isInitialLoading);
  isInitialLoadingRef.current = isInitialLoading;
  // navigate-to-session 存在性校验是异步的：只让最新一次请求生效
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;
  const navigateRequestSeqRef = useRef(0);
  const [messageTarget, setMessageTarget] = useState<(ChatSearchTarget & { sessionId: string }) | null>(null);

  useEffect(() => {
    if (!messageTarget || messageTarget.sessionId !== currentSessionId) return;
    const { messageId, query, sessionId } = messageTarget;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      showGlobalNotification('warning', t('chatV2:searchTarget.unavailable', { query }));
      setMessageTarget(null);
    }, 10000);
    const cancel = whenChatMessageListReady(sessionId, async (handle) => {
      window.clearTimeout(timer);
      const result = await handle.scrollToMessage(messageId, controller.signal)
        .catch(() => ({ status: 'view_not_ready' as const }));
      if (controller.signal.aborted) return;
      if (result.status === 'scrolled') {
        const flash = await import('@/shared/utils/agentFlash').catch(() => null);
        if (controller.signal.aborted) return;
        flash?.agentFlash('chat', messageId, { scroll: false, scope: result.element?.parentElement });
      } else {
        handle.openSearch?.(query);
        showGlobalNotification('warning', t(
          result.status === 'message_not_found' ? 'chatV2:searchTarget.missing' : 'chatV2:searchTarget.unavailable',
          { query },
        ));
      }
      setMessageTarget(null);
    });
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      cancel();
    };
  }, [currentSessionId, messageTarget, t]);

  useEffect(() => {
    return addTypedEventListener<DstuOpenNoteDetail>('DSTU_OPEN_NOTE', (detail) => {
      if (!shouldChatHandleOpenNote(detail)) return;
      const { noteId, source } = detail;

      // 经典壳下聊天页不是当前视图（学习资源页 PDF 划词「保存为笔记」、卡片库来源、
      // 周报等）：聊天页保活隐藏或已被淘汰，开进聊天画布等于没反应——
      // 由 App 的经典壳 DSTU_OPEN_NOTE 宿主在学习资源页以标签打开（同一落点规则）。
      if (
        !workbenchBus.isEnabled()
        && resolveClassicShellOpenNoteTarget(detail, useViewStore.getState().currentView) !== 'chat'
      ) {
        return;
      }

      // 方案1: 使用 openCanvasWithNote 打开笔记并显示侧边栏
      if (notesContext?.openCanvasWithNote) {
        try {
          notesContext.openCanvasWithNote(noteId);
        } catch (error) {
          console.error('[ChatV2Page] Failed to open note in canvas:', error);
          showGlobalNotification('error', t('page.openNoteFailed'));
        }
      } else {
        // 方案2: 备选 - 发送全局事件请求导航到 Learning Hub
        window.dispatchEvent(new CustomEvent('navigateToNote', {
          detail: { noteId, source }
        }));
      }
    });
  }, [notesContext, t]);

  // 导航握手：初始加载完成（loadSessions 已选定启动会话，不会再覆盖导航）后
  // 进入就绪态并消费挂起的 navigate-to-session / CHAT_NEW_SESSION 意图。
  // 卸载或重新进入加载态时解除就绪。
  useEffect(() => {
    if (isInitialLoading) return;
    return markChatPageReady();
  }, [isInitialLoading]);

  // 只在挂载时加载一次：loadSessions 的身份会随语言切换（t）变化，
  // 若直接依赖会导致切换语言时重新加载并把当前会话重置回启动 draft
  const hasLoadedSessionsRef = useRef(false);
  useEffect(() => {
    if (hasLoadedSessionsRef.current) return;
    hasLoadedSessionsRef.current = true;
    pageLifecycleTracker.log('chat-v2', 'ChatV2Page', 'data_load', 'loadSessions');
    const start = Date.now();
    loadSessions().then(() => {
      pageLifecycleTracker.log('chat-v2', 'ChatV2Page', 'data_ready', undefined, { duration: Date.now() - start });
    });
  }, [loadSessions]);

  // 🔧 保底：初始加载完成后如果仍然没有会话（如 loadSessions 中自动创建失败），再次尝试创建
  const hasTriedAutoCreate = useRef(false);
  useEffect(() => {
    if (!isInitialLoading && !currentSessionId && !hasTriedAutoCreate.current) {
      hasTriedAutoCreate.current = true;
      console.log('[ChatV2Page] No session after initial load, auto-creating...');
      createSession();
    }
  }, [isInitialLoading, currentSessionId, createSession]);

  // ★ 调试插件：允许程序化切换会话（附件流水线测试插件使用）
  useEffect(() => {
    return addTypedEventListener<{ sessionId?: string }>('PIPELINE_TEST_SWITCH_SESSION', (detail) => {
      const sid = detail?.sessionId;
      if (sid && typeof sid === 'string') {
        console.log('[ChatV2Page] PIPELINE_TEST_SWITCH_SESSION:', sid);
        setCurrentSessionId(sid);
      }
    });
  }, [setCurrentSessionId]);

  const handleNavigateToSession = useCallback(async (e: Event) => {
    const { sessionId: sid, target } = (e as CustomEvent<{ sessionId?: string; target?: ChatSearchTarget }>).detail ?? {};
    // 未就绪时，标准事件只供 WorkbenchEventBridge 开窗；导航意图仍保留在
    // pendingChatNavigation，待 loadSessions 完成后重放，避免被启动 draft 覆盖。
    if (!sid || isInitialLoadingRef.current) return;

    // 本次事件已被直接消费：作废更早挂起的导航意图（最新意图生效）
    invalidatePendingChatNavigation();
    setMessageTarget(null);
    const requestSeq = ++navigateRequestSeqRef.current;
    const reveal = () => {
      onBeforeSessionReveal?.();
      // 切换会话时把目标与新视图一起提交。原地定位则等待当前列表就绪，
      // 保留查找词和失败回退，避免两个入口重复滚动。
      if (target?.messageId && sid !== currentSessionIdRef.current) {
        setCurrentSessionId(sid, target);
      } else {
        setCurrentSessionId(sid);
        if (target?.messageId) setMessageTarget({ ...target, sessionId: sid });
      }
    };
    const isLatest = () => requestSeq === navigateRequestSeqRef.current;

    // 内存里已有 store 的会话（已打开过 / 刚建的 draft）必然存在：立即切换，保持同步语义
    const knownInMemory = sessionManager.has(sid);
    if (knownInMemory) {
      reveal();
    }

    let session: ChatSession | null;
    try {
      session = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId: sid });
    } catch (error) {
      // 查询失败（IPC 异常 / 非标准 id）不代表会话不存在：保持旧行为照常切换
      console.warn('[ChatV2Page] Failed to verify navigation target session:', getErrorMessage(error));
      if (!knownInMemory && isLatest()) {
        reveal();
      }
      return;
    }

    if (!knownInMemory) {
      // 等待期间又来了更新的导航请求：本次作废，最新意图生效
      if (!isLatest()) return;
      // 先确认会话存在再切换：此前先切换再查库，目标会话已被删除/不存在时不回退——
      // 停在空会话上，且 ChatV2Page 会把失效的 sess_* 写进 LAST_SESSION_KEY，下次启动继续落空
      if (!session) {
        console.warn('[ChatV2Page] navigate-to-session target does not exist:', sid);
        showGlobalNotification('warning', t('notes:reference.session_not_found', { defaultValue: 'Session not found' }));
        return;
      }
      reveal();
    }

    // 隐藏 draft 会话不进入左侧列表（外部 ensureActiveChatSession 激活 draft 时也会派发本事件）
    if (!session || isHiddenDraftSession(session)) return;
    const found = session;
    setSessions((prev) => (prev.some((item) => item.id === found.id) ? prev : [found, ...prev]));
  }, [onBeforeSessionReveal, setCurrentSessionId, setSessions, t]);

  useEventRegistry([
    {
      target: 'window',
      type: 'navigate-to-session',
      listener: handleNavigateToSession as EventListener,
    },
  ], [handleNavigateToSession]);

  // ★ 注册 OpenResourceHandler，让 openResource() 可以在 Chat V2 中工作
  useEffect(() => {
    const handler = {
      openInPanel: (path: string, node: DstuNode, _mode: 'view' | 'edit') => {
        console.log('[ChatV2Page] OpenResourceHandler.openInPanel:', path, node);
        const resourceItem = mapDstuNodeToLearningHubItem(node);
        if (!resourceItem) {
          console.warn('[ChatV2Page] Unsupported openResource node type:', node.type, node);
          showGlobalNotification('warning', t('page.resourceUnsupported'));
          return;
        }
        // 打开 Learning Hub 侧边栏（如果还没打开）
        if (isSmallScreen) {
          setMobileResourcePanelOpen(true);
        } else if (!canvasSidebarOpen) {
          toggleCanvasSidebar();
        }
        // 设置待打开的资源
        setPendingOpenResource(resourceItem);
      },
      openInPage: (path: string, node: DstuNode, mode: 'view' | 'edit') => {
        handler.openInPanel(path, node, mode);
      },
      openInFullscreen: (path: string, node: DstuNode, mode: 'view' | 'edit') => {
        handler.openInPanel(path, node, mode);
      },
      openInModal: (path: string, node: DstuNode, mode: 'view' | 'edit') => {
        handler.openInPanel(path, node, mode);
      },
    };

    // 🔧 P0-28 修复：使用命名空间注册，避免覆盖其他处理器
    const unregister = registerOpenResourceHandler(handler, 'chat-v2');
    return unregister;
  }, [canvasSidebarOpen, isSmallScreen, setMobileResourcePanelOpen, setPendingOpenResource, t, toggleCanvasSidebar]);

  // ★ 当 Learning Hub 侧边栏打开后，处理待打开的资源
  // 直接设置 openApp 状态，复用 UnifiedAppPanel 显示资源

  const handleAttachmentPreview = useCallback((event: Event) => {
    const customEvent = event as CustomEvent<{
      id: string;
      type: string;
      title: string;
    }>;

    const { id, type, title } = customEvent.detail ?? {};
    if (!id) return;
    // Workbench 下这些资源由 WorkbenchEventBridge 在对应桌面应用窗中打开（如 NotesWorkspaceApp），
    // 对话侧若再打开右侧面板会挂载重复的编辑器/阅读器实例。
    if (workbenchBus.isEnabled() && WORKBENCH_HANDLED_ATTACHMENT_TYPES.has(type)) {
      return;
    }
    console.log('[ChatV2Page] CHAT_OPEN_ATTACHMENT_PREVIEW received:', customEvent.detail);

    // 同一份资料再次打开（如点正文里的「第4页」徽章）时调用方只给通用标题「PDF」，
    // 面板不会重挂载、不再回报真实文件名——保留已知标题
    setOpenApp((prev) =>
      prev && prev.id === id && prev.title
        ? { ...prev, type: type as ResourceType }
        : { type: type as ResourceType, id, title },
    );

    if (isSmallScreen) {
      // 📱 移动端：向右滑动打开附件预览（MobileSlidingLayout rightPanel）
      setMobileResourcePanelOpen(true);
    } else {
      showAttachment();
    }
  }, [isSmallScreen, showAttachment, setMobileResourcePanelOpen, setOpenApp]);

  useEventRegistry([
    {
      target: 'window',
      type: 'CHAT_OPEN_ATTACHMENT_PREVIEW',
      listener: handleAttachmentPreview as EventListener,
    },
  ], [handleAttachmentPreview]);

  // 🆕 监听上下文引用预览事件，处理跳转到 Learning Hub
  // ★ 2026-02-09 修复：使用各资源类型的专用导航事件，避免 openResource 处理器竞态

  /**
   * P0 选区即上下文：selection 引用的回链跳转。
   * retrieval 快照资源的 data 是 serializeSelectionRefData 产出的 JSON 字符串，
   * 解析出 source（kind/sourceId/locator/title）后按来源类型路由：
   * - pdf：打开对应面板/资源窗 + pdf-ref:focus 三连发跳页（复用 pdf-ref:open 链路）
   * - mindmap / note：右侧附件面板打开；导图 locator `node:<id>` 经 nodeTargetBridge
   *   定位到节点（展开祖先/居中/高亮），节点已删除时退化为按选区原文匹配
   * - message：当前会话内 scrollToMessage 定位
   */
  const handleSelectionRefPreview = useCallback(async (rawData: unknown) => {
    let parsed: SelectionRefData | null = null;
    try {
      parsed = (typeof rawData === 'string' ? JSON.parse(rawData) : rawData) as SelectionRefData;
    } catch {
      parsed = null;
    }
    const source = parsed?.source;
    if (!source?.kind) {
      console.warn('[ChatV2Page] selection ref: missing source in snapshot data');
      showGlobalNotification('warning', t('contextRef.previewFailedDesc'), t('contextRef.previewFailedTitle'));
      return;
    }

    if (source.kind === 'message') {
      const messageId = source.messageId || source.sourceId;
      const sessionId = sessionManager.getCurrentSessionId();
      const handle = sessionId ? getChatMessageListScrollHandle(sessionId) : null;
      if (!messageId || !handle) {
        console.warn('[ChatV2Page] selection ref: no messageId or scroll handle', { messageId, sessionId });
        return;
      }
      const result = await handle.scrollToMessage(messageId);
      if (result.status !== 'scrolled') {
        console.warn('[ChatV2Page] selection ref: message scroll failed', result.status);
      }
      return;
    }

    if (!source.sourceId) {
      console.warn('[ChatV2Page] selection ref: missing sourceId', source.kind);
      showGlobalNotification('warning', t('contextRef.previewFailedDesc'), t('contextRef.previewFailedTitle'));
      return;
    }

    if (source.kind === 'pdf') {
      // 桌面工作台由 WorkbenchEventBridge 给前台阅读器传递页码和原句。
      // 此处再派发会创建第二个预览，并把高亮请求发往隐藏的聊天侧栏。
      if (workbenchBus.isEnabled()) return;
      const pageMatch = /^page:(\d+)$/.exec(source.locator ?? '');
      const pageNumber = pageMatch ? Number(pageMatch[1]) : undefined;
      const sourceId = source.sourceId;
      if (await checkChatVfsFileDeletedOrMissing(sourceId)) {
        showGlobalNotification(
          'warning',
          t('pdfRef.fileDeletedOrMissing', {
            defaultValue: '原文件已删除或移入回收站，无法打开',
          }),
        );
        return;
      }
      const dstuPath = sourceId.startsWith('/') ? sourceId : `/${sourceId}`;
      const isAttachmentLike = sourceId.startsWith('att_') || sourceId.startsWith('file_');
      const isTextbook = sourceId.startsWith('tb_') || sourceId.startsWith('file_');
      // 回链高亮选区原文本身（不只是跳到那一页）
      const quote = typeof parsed?.text === 'string' && parsed.text.trim() ? parsed.text : undefined;
      const inChatPanel = isAttachmentLike || isTextbook;
      if (isAttachmentLike || isTextbook) {
        // 教材同样留在聊天右侧面板（旧实现跳去学习中心）
        window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
          detail: { id: sourceId, type: isTextbook ? 'textbook' : 'file', title: source.title || 'PDF' },
        }));
      } else {
        window.dispatchEvent(new CustomEvent('NAVIGATE_TO_VIEW', {
          detail: { view: 'learning-hub', openResource: dstuPath },
        }));
      }
      if (pageNumber) {
        requestPdfFocusUntilHandled({
          sourceId,
          pageNumber,
          quote,
          targetScopeId: inChatPanel ? CHAT_PANEL_PDF_FOCUS_SCOPE : undefined,
        });
      }
      return;
    }

    // mindmap / note：右侧附件面板打开
    if (source.kind === 'mindmap') {
      const nodeMatch = /^node:(.+)$/s.exec(source.locator ?? '');
      const quote = typeof parsed?.text === 'string' ? parsed.text : undefined;
      if (nodeMatch || quote?.trim()) {
        const mindmapId = source.sourceId;
        void import('@/features/mindmap/nodeTargetBridge').then(({ publishMindmapNodeTarget }) =>
          publishMindmapNodeTarget({ mindmapId, nodeId: nodeMatch?.[1], text: quote }));
      }
    }
    window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
      detail: {
        id: source.sourceId,
        // EPUB 是文件资源（file_），面板按文件类型打开
        type: source.kind === 'epub' || source.kind === 'document' ? 'file' : source.kind,
        title: source.title || source.sourceId,
      },
    }));
    // 笔记选区带「所在小节」：打开后滚到该标题（编辑器挂载时消费挂起请求）
    const headingMatch = source.kind === 'note' ? /^heading:(.+)$/s.exec(source.locator ?? '') : null;
    if (headingMatch && source.sourceId) {
      const noteId = source.sourceId;
      const heading = headingMatch[1];
      void import('@/features/notes/headingTargetBridge').then(({ publishNotesHeadingTarget }) =>
        publishNotesHeadingTarget({ noteId, heading }));
    }
  }, [t]);

  const handleContextRefPreview = useCallback(async (event: Event) => {
    const customEvent = event as CustomEvent<{
      resourceId: string;
      hash: string;
      typeId: string;
      path?: string;
    }>;

    const { resourceId, typeId } = customEvent.detail;
    console.log('[ChatV2Page] context-ref:preview event received:', customEvent.detail);

    try {
      // 1. 获取资源的真实 sourceId（resourceId 是 chat_v2 的 res_xxx，不是 VFS sourceId）
      const resource = await invoke<{
        id: string;
        sourceId?: string;
        sourceTable?: string;
        resourceType: string;
        metadata?: { title?: string; name?: string };
        data?: unknown;
      } | null>('vfs_get_resource', { resourceId });

      if (!resource) {
        console.warn('[ChatV2Page] Resource not found:', resourceId);
        showGlobalNotification('warning', t('contextRef.previewFailedDesc'), t('contextRef.previewFailedTitle'));
        return;
      }

      // P0 选区即上下文：selection 引用的 resourceId 指向 retrieval 快照资源，
      // 真实回链目标在 data.source（kind/sourceId/locator）里，按来源类型路由。
      if (typeId === 'selection') {
        await handleSelectionRefPreview(resource.data);
        return;
      }

      const sourceId = resource.sourceId;
      if (!sourceId) {
        console.warn('[ChatV2Page] Resource has no sourceId:', resourceId);
        showGlobalNotification('warning', t('contextRef.previewFailedDesc'), t('contextRef.previewFailedTitle'));
        return;
      }
      if (await checkChatVfsFileDeletedOrMissing(sourceId)) {
        showGlobalNotification(
          'warning',
          t('pdfRef.fileDeletedOrMissing', {
            defaultValue: '原文件已删除或移入回收站，无法打开',
          }),
        );
        return;
      }

      const displayName = resource.metadata?.title || resource.metadata?.name || '';
      console.log('[ChatV2Page] Navigating to resource:', { typeId, sourceId, displayName });

      // 2. 统一在右侧面板打开预览（不再跳转离开聊天页面）
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: {
          id: sourceId,
          type: typeId,
          title: displayName || sourceId,
        },
      }));
      console.log('[ChatV2Page] context-ref:preview -> opened in right panel:', { typeId, sourceId });
    } catch (error) {
      console.error('[ChatV2Page] Failed to handle context-ref:preview:', getErrorMessage(error));
      showGlobalNotification('error', getErrorMessage(error), t('contextRef.previewFailedTitle'));
    }
  }, [t, handleSelectionRefPreview]);

  useEventRegistry([
    {
      target: 'document',
      type: 'context-ref:preview',
      listener: handleContextRefPreview as EventListener,
    },
  ], [handleContextRefPreview]);

  // 🆕 监听 PDF 页面引用事件，打开 PDF 并跳转到指定页
  useEffect(() => {
    const isPdfByMeta = (name?: string, mimeType?: string) => {
      const safeName = (name || '').toLowerCase();
      const safeMime = (mimeType || '').toLowerCase();
      return safeMime.includes('pdf') || safeName.endsWith('.pdf');
    };

    const isKnownResourceId = (id?: string) => {
      if (!id) return false;
      return Object.keys(RESOURCE_ID_PREFIX_MAP).some((prefix) => id.startsWith(prefix));
    };

    const shouldDebugPdfRefClick = import.meta.env.DEV && Boolean((window as any).__chatV2DebugPdfRefClick);
    const debugClick = (event: MouseEvent) => {
      const rawTarget = event.target as EventTarget | null;
      const elementTarget = (rawTarget instanceof Element ? rawTarget : null);
      const target = elementTarget?.closest?.('[data-pdf-ref="true"]') as HTMLElement | null;
      if (!target) return;
      console.log('[ChatV2Page] document click pdf-ref:', {
        sourceId: target.dataset.pdfSource,
        pageNumber: target.dataset.pdfPage,
      });
    };
    const offDebugClick = shouldDebugPdfRefClick
      ? addTypedEventListener('click', (_detail, event) => debugClick(event as unknown as MouseEvent), true, 'document')
      : null;
    const handlePdfRefOpen = async (event: Event) => {
      const customEvent = event as CustomEvent<{
        sourceId?: string;
        pageNumber: number;
        /** 被引用的原文片段：跳页后在文本层高亮 */
        quote?: string;
      }>;

      const { sourceId: rawSourceId, pageNumber, quote } = customEvent.detail || {};
      console.log('[ChatV2Page] pdf-ref:open received:', customEvent.detail);
      if (!Number.isFinite(pageNumber) || pageNumber <= 0) return;

      // 工作台模式下带已知资源 ID 前缀的 PDF 引用由 WorkbenchEventBridge 独占打开
      // （在来源窗旁打开一扇 FilePreviewAppWindow 并带回执跳页），避免再派发
      // CHAT_OPEN_ATTACHMENT_PREVIEW 重复弹出第二扇浮动预览窗。
      if (workbenchBus.isEnabled() && rawSourceId && isKnownResourceId(rawSourceId)) {
        return;
      }

      // 用户在学习资源页（笔记来源行「摘自《…》第 N 页」等）：聊天页此时保活隐藏，
      // 开进聊天右侧面板等于没反应——先校验文件未删除，再就地以标签打开资料并跳页
      if (
        rawSourceId &&
        isKnownResourceId(rawSourceId) &&
        useViewStore.getState().currentView === 'learning-hub'
      ) {
        if (await checkChatVfsFileDeletedOrMissing(rawSourceId)) {
          showGlobalNotification(
            'warning',
            t('pdfRef.fileDeletedOrMissing', {
              defaultValue: '原文件已删除或移入回收站，无法打开',
            }),
          );
          return;
        }
        requestLearningHubIntent(APP_EVENTS.LEARNING_HUB_OPEN_RESOURCE, { dstuPath: `/${rawSourceId}` });
        requestPdfFocusUntilHandled({ sourceId: rawSourceId, pageNumber, quote });
        return;
      }

      const resolvePdfSourceId = async (requestedSourceId?: string): Promise<string | null> => {
        // 若已是可识别的资源 ID，直接使用（无需额外解析）
        if (requestedSourceId && isKnownResourceId(requestedSourceId)) {
          return requestedSourceId;
        }

        const sessionId = sessionManager.getCurrentSessionId();
        if (!sessionId) {
          console.log('[ChatV2Page] resolvePdfSourceId: no sessionId');
          return null;
        }
        const store = sessionManager.get(sessionId);
        if (!store) {
          console.log('[ChatV2Page] resolvePdfSourceId: no store');
          return null;
        }
        const state = store.getState();

        const candidates: Array<{ sourceId: string; score: number; origin: string }> = [];
        const pushCandidate = (sourceId?: string, score = 0, origin = '') => {
          if (!sourceId) return;
          candidates.push({ sourceId, score, origin });
        };

        // 遍历所有消息，查找 PDF 附件
        for (const messageId of state.messageOrder) {
          const message = state.messageMap.get(messageId);
          if (!message) continue;

          // 1. 先检查 message.attachments（用户上传的附件）
          const attachments = message.attachments || [];
          for (const att of attachments) {
            const name = att.name || '';
            const mimeType = att.mimeType || '';
            const isPdf = isPdfByMeta(name, mimeType);
            if (!isPdf) continue;

            if (requestedSourceId && att.sourceId === requestedSourceId) {
              console.log('[ChatV2Page] resolvePdfSourceId: matched attachment sourceId', att.sourceId);
              return att.sourceId;
            }
            pushCandidate(att.sourceId, 20, 'attachments');
          }

          // 2. 检查 contextSnapshot.userRefs
          const contextSnapshot = message._meta?.contextSnapshot;
          const userRefs = contextSnapshot?.userRefs || [];
          const fileRefs = userRefs.filter((r: any) => r.typeId === 'file');

          for (const ref of fileRefs) {
            // 若引用 id 与请求 id 一致（例如 [PDF@res_xxx]），优先解析
            if (requestedSourceId && ref.resourceId === requestedSourceId) {
              try {
                const resource = await invoke<{
                  id: string;
                  sourceId?: string;
                  resourceType: string;
                  metadata?: { mimeType?: string; name?: string };
                } | null>('vfs_get_resource', { resourceId: ref.resourceId });
                if (resource && isPdfByMeta(resource.metadata?.name, resource.metadata?.mimeType)) {
                  console.log('[ChatV2Page] resolvePdfSourceId: matched userRef resourceId -> sourceId', resource.sourceId);
                  pushCandidate(resource.sourceId, 90, 'userRefs:resourceId');
                }
              } catch {
                // ignore
              }
            }

            try {
              const resource = await invoke<{
                id: string;
                sourceId?: string;
                resourceType: string;
                metadata?: { mimeType?: string; name?: string };
              } | null>('vfs_get_resource', { resourceId: ref.resourceId });
              if (!resource) continue;

              const isPdf = isPdfByMeta(resource.metadata?.name, resource.metadata?.mimeType);
              if (!isPdf) continue;

              if (requestedSourceId && resource.sourceId === requestedSourceId) {
                console.log('[ChatV2Page] resolvePdfSourceId: matched userRef sourceId', resource.sourceId);
                pushCandidate(resource.sourceId, 95, 'userRefs:sourceId');
                continue;
              }

              pushCandidate(resource.sourceId, 10, 'userRefs');
            } catch {
              // ignore
            }
          }
        }

        const sorted = candidates.sort((a, b) => b.score - a.score);
        if (sorted.length > 0) {
          console.log('[ChatV2Page] resolvePdfSourceId: picked candidate', sorted[0]);
          return sorted[0].sourceId;
        }

        console.log('[ChatV2Page] resolvePdfSourceId: no PDF found');
        return null;
      };

      // Defer preview state changes until after the citation click handler releases the main thread.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      const sourceId = (await resolvePdfSourceId(rawSourceId)) || undefined;
      if (!sourceId) {
        showGlobalNotification(
          'warning',
          t('pdfRef.openFailedTitle'),
          t('pdfRef.openFailedDesc')
        );
        return;
      }

      try {
        if (await checkChatVfsFileDeletedOrMissing(sourceId)) {
          showGlobalNotification(
            'warning',
            t('pdfRef.fileDeletedOrMissing', {
              defaultValue: '原文件已删除或移入回收站，无法打开',
            }),
          );
          return;
        }
        const dstuPath = sourceId.startsWith('/') ? sourceId : `/${sourceId}`;
        const isAttachmentLike = sourceId.startsWith('att_') || sourceId.startsWith('file_');
        // 教材同样在聊天右侧面板打开：旧实现派发 NAVIGATE_TO_VIEW 把学习者踢出聊天页
        //（且 openResource 延迟 150ms 才打开，冷启动时跳页事件可能落空）
        const isTextbook = sourceId.startsWith('tb_');


        if (isAttachmentLike || isTextbook) {
          // 走附件预览通道（与"点击附件"一致），留在聊天页
          startTransition(() => {
            window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
              detail: {
                id: sourceId,
                type: isTextbook ? 'textbook' : 'file',
                title: 'PDF',
              },
            }));
          });
          requestPdfFocusUntilHandled({
            sourceId,
            pageNumber,
            quote,
            targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE,
          });
          return;
        }

        const navEvent = new CustomEvent('NAVIGATE_TO_VIEW', {
          detail: { view: 'learning-hub', openResource: dstuPath },
        });
        window.dispatchEvent(navEvent);
        console.log('[ChatV2Page] Dispatched NAVIGATE_TO_VIEW to learning-hub (pdf-ref)');
        requestPdfFocusUntilHandled({ sourceId, pageNumber, quote });
      } catch (error) {
        console.error('[ChatV2Page] Failed to handle pdf-ref:open:', getErrorMessage(error));
        showGlobalNotification('error', getErrorMessage(error), t('pdfRef.openFailedTitle'));
      }
    };

    const offPdfRefOpen = addTypedEventListener(
      'pdf-ref:open',
      (_detail, event) => { void handlePdfRefOpen(event); },
      undefined,
      'document',
    );
    return () => {
      offDebugClick?.();
      offPdfRefOpen();
    };
  }, [t]);

  // 🆕 媒体时间戳引用 [媒体@id:mm:ss]（聊天徽章 / 笔记锚点）→ 打开音视频并跳到该时间
  // 工作台壳由 WorkbenchEventBridge 独占处理（开 file 资源窗）：两边都处理会让
  // 聊天面板与资源窗两个播放器同时 seek + 出声。
  useEffect(() => {
    const handleMediaRefOpen = async (detail: MediaRefOpenDetail | undefined) => {
      if (workbenchBus.isEnabled()) return;
      const { resourceId, seconds } = detail ?? {};
      if (!resourceId || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        return;
      }
      // 仅在聊天页时由这里处理；其它视图（学习资源页、闪卡、笔记等）由 App 统一在
      // 学习资源页以标签打开（不依赖聊天页是否仍挂载）
      if (useViewStore.getState().currentView !== 'chat-v2') return;
      // 聊天页：右侧附件面板打开（与 PDF 引用同一通道），面板实例带专属 focusScopeId。
      // 文件名通常已被徽章解析并缓存，这里取到即用于面板标题。
      const title = (await resolveMediaResourceName(resourceId)) || t('learningHub:mediaRef.unknownMedia');
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: { id: resourceId, type: 'file', title },
      }));
      requestMediaFocusUntilHandled({
        resourceId,
        seconds,
        targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE,
      });
    };
    return addTypedEventListener<MediaRefOpenDetail>(
      MEDIA_REF_OPEN_EVENT,
      (detail) => { void handleMediaRefOpen(detail); },
      undefined,
      'document',
    );
  }, [t]);

  // ========== P1-07: 命令面板 CHAT_* 事件监听 ==========
  // 获取当前会话 store 的辅助函数
  const getCurrentStore = useCallback(() => {
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return null;
    return sessionManager.get(sessionId);
  }, []);

  // 注册命令面板事件监听
  useCommandEvents(
    {
      // 新建会话
      [COMMAND_EVENTS.CHAT_NEW_SESSION]: () => {
        console.log('[ChatV2Page] CHAT_NEW_SESSION triggered');
        // 冷启动早到事件只用于壳层开窗；ready 后由导航握手重放并创建一次。
        // 同时标记显式新建意图，避免 loadSessions 在 ready 前自动恢复旧会话。
        if (isInitialLoadingRef.current) {
          onEarlyNewSessionIntent?.();
          return;
        }
        // 事件已被直接消费：清掉握手挂起意图，避免就绪后重复创建
        invalidatePendingChatNavigation();
        onBeforeSessionReveal?.();
        createSession(useStudySpaceStore.getState().activeSpaceId ?? undefined);
      },
      // P1-06: 新建分析会话
      [COMMAND_EVENTS.CHAT_NEW_ANALYSIS_SESSION]: () => {
        console.log('[ChatV2Page] CHAT_NEW_ANALYSIS_SESSION triggered');
        createAnalysisSession();
      },
      // 切换侧边栏
      [COMMAND_EVENTS.CHAT_TOGGLE_SIDEBAR]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_SIDEBAR triggered');
        handleSidebarCollapsedChange(!sidebarCollapsed);
      },
      [COMMAND_EVENTS.CHAT_TOGGLE_PANEL]: toggleRightPanel,
      // 停止生成
      [COMMAND_EVENTS.CHAT_STOP_GENERATION]: () => {
        console.log('[ChatV2Page] CHAT_STOP_GENERATION triggered');
        const store = getCurrentStore();
        if (store) {
          const state = store.getState();
          if (state.canAbort()) {
            state.abortStream().catch(console.error);
          }
        }
      },
      // 切换 RAG 模式
      // 🔧 P0 修复：feature key 与 buildSendOptions 读取端对齐（使用短 key）
      [COMMAND_EVENTS.CHAT_TOGGLE_RAG]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_RAG triggered');
        const store = getCurrentStore();
        if (store) {
          store.getState().toggleFeature('rag');
        }
      },
      // 切换图谱模式（已废弃，保留命令但使用对齐的 key）
      [COMMAND_EVENTS.CHAT_TOGGLE_GRAPH]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_GRAPH triggered');
        const store = getCurrentStore();
        if (store) {
          store.getState().toggleFeature('graphRag');
        }
      },
      // 切换联网搜索
      [COMMAND_EVENTS.CHAT_TOGGLE_WEB_SEARCH]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_WEB_SEARCH triggered');
        const store = getCurrentStore();
        if (store) {
          store.getState().toggleFeature('webSearch');
        }
      },
      // 切换 MCP 工具
      [COMMAND_EVENTS.CHAT_TOGGLE_MCP]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_MCP triggered');
        const store = getCurrentStore();
        if (store) {
          store.getState().toggleFeature('mcp');
        }
      },
      // 切换学习模式
      [COMMAND_EVENTS.CHAT_TOGGLE_LEARN_MODE]: () => {
        console.log('[ChatV2Page] CHAT_TOGGLE_LEARN_MODE triggered');
        const store = getCurrentStore();
        if (store) {
          store.getState().toggleFeature('learnMode');
        }
      },
      // 收藏/置顶当前对话（保留已有 metadata 字段，支持切换取消置顶，并广播刷新列表）
      [COMMAND_EVENTS.CHAT_BOOKMARK_SESSION]: async () => {
        console.log('[ChatV2Page] CHAT_BOOKMARK_SESSION triggered');
        const sessionId = currentSessionIdRef.current;
        if (sessionId) {
          try {
            const currentSession = await invoke<{ metadata?: Record<string, unknown> } | null>(
              'chat_v2_get_session',
              { sessionId },
            );
            const existingMeta = currentSession?.metadata && typeof currentSession.metadata === 'object'
              ? currentSession.metadata
              : {};
            const nextPinned = !existingMeta.pinned;
            await invoke('chat_v2_update_session_settings', {
              sessionId,
              settings: { metadata: { ...existingMeta, pinned: nextPinned } },
            });
            window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
            showGlobalNotification(
              'success',
              nextPinned
                ? t('sidebar.pinned', { defaultValue: '已置顶当前对话' })
                : t('sidebar.unpinned', { defaultValue: '已取消置顶' }),
            );
          } catch (error) {
            console.error('[ChatV2Page] Failed to bookmark session:', getErrorMessage(error));
            showGlobalNotification('error', getErrorMessage(error));
          }
        }
      },
      // 复制最后一条 AI 回复（幽灵命令补活：chat.copy-last-response）
      [COMMAND_EVENTS.CHAT_COPY_LAST_RESPONSE]: async () => {
        console.log('[ChatV2Page] CHAT_COPY_LAST_RESPONSE triggered');
        const store = getCurrentStore();
        if (!store) return;
        const state = store.getState();
        const lastAssistantId = [...state.messageOrder]
          .reverse()
          .find((id) => state.messageMap.get(id)?.role === 'assistant');
        if (!lastAssistantId) {
          showGlobalNotification('info', t('commands.copyLastEmpty'));
          return;
        }
        // 与消息级复制一致：取显示中的变体块，content 优先、thinking/mcp_tool 兜底
        const blocks = state
          .getDisplayBlockIds(lastAssistantId)
          .map((blockId) => state.blocks.get(blockId))
          .filter((block): block is NonNullable<typeof block> => Boolean(block));
        const text = extractMessageContentFromBlocks(blocks);
        if (!text) {
          showGlobalNotification('info', t('commands.copyLastEmpty'));
          return;
        }
        try {
          await copyTextToClipboard(text);
          showGlobalNotification('success', t('messageItem.actions.copySuccess'));
        } catch (error) {
          console.error('[ChatV2Page] Copy last response failed:', getErrorMessage(error));
          showGlobalNotification('error', t('common:copy_failed'), t('messageItem.actions.copyFailed'));
        }
      },
      // AI 继续（幽灵命令补活：chat.ai-continue）——继续最后一条 AI 回复，
      // 复用消息级 continueMessage，沿用原消息
      [COMMAND_EVENTS.CHAT_AI_CONTINUE]: async () => {
        console.log('[ChatV2Page] CHAT_AI_CONTINUE triggered');
        const store = getCurrentStore();
        if (!store) return;
        const state = store.getState();
        const isLocked = state.sessionStatus === 'sending'
          || state.sessionStatus === 'streaming'
          || state.sessionStatus === 'aborting'
          || state.activeBlockIds.size > 0;
        if (isLocked) {
          showGlobalNotification('info', t('commands.continueBusy'));
          return;
        }
        const lastAssistantId = [...state.messageOrder]
          .reverse()
          .find((id) => state.messageMap.get(id)?.role === 'assistant');
        if (!lastAssistantId) {
          showGlobalNotification('info', t('commands.continueEmpty'));
          return;
        }
        try {
          await state.continueMessage(lastAssistantId);
        } catch (error) {
          console.error('[ChatV2Page] AI continue failed:', getErrorMessage(error));
          showGlobalNotification('error', getErrorMessage(error), t('messageItem.actions.continueFailed'));
        }
      },
    },
    true // 始终启用监听
  );

  // 监听外部预填充输入框事件
  useEffect(() => {
    return addTypedEventListener<{ content: string; autoSend?: boolean; handoff?: unknown }>('CHAT_V2_SET_INPUT', (detail) => {
      const { content, handoff } = detail ?? {};
      if (!content || handoff) return;

      const store = getCurrentStore();
      if (store) {
        invalidatePendingChatPrefill();
        store.getState().setInputValue(content);
        console.log('[ChatV2Page] Input bar content pre-filled');
      }
    });
  }, [getCurrentStore]);
}

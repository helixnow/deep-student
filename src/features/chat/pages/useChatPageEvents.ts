import React, { useEffect, useRef, useState, useCallback, startTransition } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getErrorMessage } from '@/utils/errorUtils';
import { invalidateComposerUndo, reserveComposerWrite, watchComposerEdits } from '@/shared/chat/composerEdits';
import { appendToChatDraft } from '../utils/appendToChatDraft';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { openArchivedSessionsSettings } from '@/utils/pendingSettingsTab';
import { extractMessageContentFromBlocks } from '../components/message/messageItemUtils';
import { pageLifecycleTracker } from '@/debug-panel/hooks/usePageLifecycle';
import { sessionManager } from '../core/session/sessionManager';
import { getChatMessageListScrollHandle, whenChatMessageListReady } from '../components/messageListScrollRegistry';
import { checkPreviewSource } from '@/dstu/previewFile';
import { normalizeResourceInstanceKey } from '@/shared/content/resourceIdentity';
import { registerOpenResourceHandler } from '@/dstu/openResource';
import { resolveContextRefPreview, type ContextRefPreviewDetail } from '@/dstu/contextRefPreview';
import { createPreviewController, watchPreviewFinderNavigation } from '@/events/previewLifetime';
import { requestPdfFocusUntilHandled, type PdfRefOpenEvent } from '@/events/pdfFocus';
import { FINDER_HOST_IDS, getFinderStore } from '@/features/learning-hub/stores/finderStore';
import type { DstuNode } from '@/dstu/types';
import { mapDstuNodeToLearningHubItem } from './openResourceMapping';
import { RESOURCE_ID_PREFIX_MAP } from '@/dstu/types/path';
import { dispatchOpenPdfRef } from '@/components/crepe/plugins/pdfRef/types';
import type { ResourceListItem, ResourceType } from '@/features/learning-hub/types';
import { useCommandEvents, COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { addTypedEventListener } from '@/events';
import type { ChatSession } from '../types/session';
import { useViewStore } from '@/stores/viewStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { publishNotesHeadingTarget } from '@/features/notes/headingTargetBridge';
import { publishMindmapNodeTarget } from '@/features/mindmap/nodeTargetBridge';
import { MOBILE_MINDMAP_HOST_ID } from '../components/mobileMindmapHost';
import { APP_EVENTS, type ChatV2SetInputDetail } from '@/events/app';
import { isTauriRuntimeAvailable } from '../adapters/tauri/runtime';
import { getAdapterErrorFlag } from '../adapters/errors/adapterErrorChannel';
import { CHAT_PANEL_PDF_FOCUS_SCOPE } from './chatPdfFocus';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';
import type { OpenApp } from './useChatReaderTabs';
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
  claimNavigationPrefill,
  getNavigationPrefillWrite,
  invalidatePendingChatNavigation,
  invalidatePendingChatPrefill,
  markChatPageReady,
  takeNewSessionPrefill,
  type NewSessionPrefill,
} from '../navigation/pendingChatNavigation';
import {
  getHiddenDraftSessionScope,
  getStoredDraftSessionId,
  isHiddenDraftSession,
  isLocalDraftPlaceholder,
} from './draftSession';
import {
  MEDIA_REF_OPEN_EVENT,
  clearPendingMediaFocus,
  rememberPendingMediaFocus,
  requestMediaFocusUntilHandled,
  type MediaRefOpenDetail,
} from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { resolveMediaResourceName } from '../components/MediaCitationBadge';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;
function previewOrigin(detail?: ChatPreviewSource): ChatPreviewSource {
  if (!detail?.sourceMessageId) return {};
  const { sourceMessageId, sourceSessionId, sourceWindowId } = detail;
  return { sourceMessageId, sourceSessionId, sourceWindowId };
}

// Keep excerpts separate from a pending replacement. An edit in either
// window cancels the replacement, but excerpts still belong after the draft.
type DraftInput = {
  replacement?: string;
  write?: ReturnType<typeof getNavigationPrefillWrite>;
  excerpts?: string;
};

function mergeDraftInput(previous: DraftInput | undefined, next: DraftInput): DraftInput {
  if (!previous || next.replacement) return next;
  return {
    ...previous,
    // A replacement and its excerpts are one write. Pure appends keep the last excerpt's order.
    write: previous.replacement ? previous.write : next.write,
    excerpts: [previous.excerpts, next.excerpts].filter(Boolean).join('\n\n'),
  };
}

function deferDraftInput(sessionId: string, input: DraftInput) {
  const edits = input.replacement ? watchComposerEdits(input.write) : undefined;
  return (): DraftInput => {
    const edited = edits?.has(sessionId);
    edits?.dispose();
    return edited ? { excerpts: input.excerpts, write: input.write } : input;
  };
}

export interface UseChatPageEventsDeps {
  notesContext: { openCanvasWithNote?: (noteId: string) => void } | null;
  t: TFunction<any, any>;
  loadSessions: () => Promise<void>;
  isInitialLoading: boolean;
  currentSessionId: string | null;
  selectionEpochRef?: React.RefObject<number>;
  createSession: (groupId?: string, prefill?: NewSessionPrefill) => Promise<void>;
  createAnalysisSession: () => Promise<void>;
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setCurrentSessionId: (id: string | null | ((prev: string | null) => string | null), target?: ChatSearchTarget) => void;
  canvasSidebarOpen: boolean;
  toggleCanvasSidebar: () => void;
  setPendingOpenResource: React.Dispatch<React.SetStateAction<ResourceListItem | null>>;
  setOpenApp: React.Dispatch<React.SetStateAction<OpenApp | null>>;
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
    onEarlyNewSessionIntent, onBeforeSessionReveal, selectionEpochRef,
  } = deps;
  // 导航事件监听器保持稳定，ready effect 重放事件时读取本次 render 的加载态。
  // 若把 isInitialLoading 放进监听器依赖，React 会先移除旧监听器，再由前面的
  // ready effect 派发，导致重放落在无监听器的间隙。
  const isInitialLoadingRef = useRef(isInitialLoading);
  isInitialLoadingRef.current = isInitialLoading;
  // navigate-to-session 存在性校验是异步的：只让最新一次请求生效
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const currentSessionIdRef = useRef(currentSessionId);
  currentSessionIdRef.current = currentSessionId;
  // This page can reveal a destination before React commits it. The manager's
  // selection alone cannot identify a replacement sent to this page.
  const revealedInputSession = useRef<{ id: string; mode?: string; epoch?: number } | null>(null);
  React.useLayoutEffect(() => { revealedInputSession.current = null; }, [currentSessionId]);
  const contextPreview = useRef<AbortController | null>(null);
  const pendingNavigation = useRef<{
    sessionId: string;
    epoch: number | undefined;
    takeInput?: () => DraftInput;
  } | null>(null);
  const finishNavigation = useCallback(() => {
    const pending = pendingNavigation.current;
    pendingNavigation.current = null;
    return pending?.takeInput?.();
  }, []);
  useEffect(() => () => { finishNavigation(); }, [finishNavigation]);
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

  // 获取当前会话 store 的辅助函数
  const getCurrentStore = useCallback(() => {
    const sessionId = currentSessionIdRef.current;
    if (!sessionId) return null;
    return sessionManager.get(sessionId);
  }, []);

  // 会话管理器先于 React 切换。等待恢复的资料只跟随其目标会话。
  const waitingForDraft = useRef<{
    sessionId: string;
    takeInput: () => DraftInput;
    placeholderScope?: string | null;
    unsubscribe?: () => void;
  } | null>(null);
  const stopWaiting = useCallback(() => {
    const pending = waitingForDraft.current;
    waitingForDraft.current = null;
    pending?.unsubscribe?.();
    return pending?.takeInput();
  }, []);
  // Switching away permanently retires a delayed write, even on a round trip.
  // A local placeholder has no subscription and still hands off to its real draft.
  useEffect(() => sessionManager.subscribe(event => {
    const waiting = waitingForDraft.current;
    if (event.type === 'current-session-changed' && waiting?.unsubscribe && waiting.sessionId !== event.sessionId) {
      stopWaiting();
    }
  }), [stopWaiting]);
  const deliverInput = useCallback((input: DraftInput, verified?: { id: string; mode?: string }) => {
    if ((!input.replacement && !input.excerpts) || isInitialLoadingRef.current) return;

    if (!input.write) input = { ...input, write: reserveComposerWrite() };
    const selectedId = input.replacement ? null : sessionManager.getCurrentSessionId();
    const store = verified
      ? sessionManager.getOrCreate(verified.id, { mode: verified.mode })
      : selectedId ? sessionManager.get(selectedId) : getCurrentStore();
    if (!store) return;
    invalidatePendingChatPrefill();
    const { sessionId, sessionMetadata } = store.getState();
    if (input.replacement && input.write?.wasEdited?.(sessionId)) {
      if (!input.excerpts) return;
      input = { excerpts: input.excerpts, write: input.write };
    }
    const waiting = waitingForDraft.current;
    const restoring = waiting?.sessionId === sessionId && !!waiting.unsubscribe;
    const previous = stopWaiting();
    const next = mergeDraftInput(waiting?.sessionId === sessionId ? previous : undefined, input);
    if (!next.replacement && isLocalDraftPlaceholder(sessionId)) {
      // A failed startup has no adapter. Only the real draft in the same
      // space can take over this request after retry or a late create.
      waitingForDraft.current = {
        sessionId, takeInput: deferDraftInput(sessionId, next),
        placeholderScope: getHiddenDraftSessionScope(sessionMetadata),
      };
      return;
    }
    const apply = ({ replacement, write, excerpts }: DraftInput) => {
      const state = store.getState();
      if (replacement) {
        state.setInputValue(excerpts ? [replacement, excerpts].join('\n\n') : replacement);
      } else if (excerpts) {
        appendToChatDraft(state, excerpts);
      }
      if (replacement || store.getState().inputValue !== state.inputValue) {
        write?.notifyWrite(sessionId);
        invalidateComposerUndo(sessionId);
      }
    };
    // On retry the store publishes the restored data just before it clears
    // the load error. Keep the request until both updates have arrived.
    const ready = () => store.getState().isDataLoaded && getAdapterErrorFlag(sessionId)?.code !== 'session_load_failed';
    if ((input.excerpts || verified || restoring) && isTauriRuntimeAvailable() && !ready()) {
      const takeInput = deferDraftInput(sessionId, next);
      waitingForDraft.current = {
        sessionId,
        takeInput,
        unsubscribe: store.subscribe(() => {
          if (waitingForDraft.current?.takeInput !== takeInput || !ready()) return;
          const draft = stopWaiting();
          if (draft && sessionManager.getCurrentSessionId() === sessionId && sessionManager.peek(sessionId) === store) {
            apply(draft);
          }
        }),
      };
    } else {
      apply(next);
    }
  }, [getCurrentStore, stopWaiting]);

  const handleSetInput = useCallback((detail: ChatV2SetInputDetail, event?: Event, inheritedWrite?: DraftInput['write']) => {
    if (typeof detail?.content !== 'string' || !detail.content || detail.handoff || isInitialLoadingRef.current) return;
    const write = inheritedWrite ?? (event && getNavigationPrefillWrite(event)) ?? reserveComposerWrite();
    const input = detail.appendToDraft ? { excerpts: detail.content, write } : { replacement: detail.content, write };
    // 验证期间 React 和 sessionManager 仍指向旧会话。仅在同一次导航通过后交付选文。
    const pending = pendingNavigation.current;
    if (pending && pending.epoch === selectionEpochRef?.current) {
      if (event) claimNavigationPrefill(event);
      pending.takeInput = deferDraftInput(pending.sessionId, mergeDraftInput(pending.takeInput?.(), input));
      invalidatePendingChatPrefill();
      return;
    }
    const revealed = revealedInputSession.current;
    const verified = revealed && revealed.epoch === selectionEpochRef?.current ? revealed : undefined;
    if (event) {
      const pageId = currentSessionIdRef.current;
      if (verified || waitingForDraft.current || (pageId && pageId !== sessionManager.getCurrentSessionId())) {
        claimNavigationPrefill(event);
      }
    }
    deliverInput(input, verified);
  }, [deliverInput, selectionEpochRef]);

  const handleNavigateToSession = useCallback(async (e: Event) => {
    const { sessionId: sid, target, syncOnly } = (e as CustomEvent<{
      sessionId?: string;
      target?: ChatSearchTarget;
      syncOnly?: boolean;
    }>).detail ?? {};
    // 未就绪时，标准事件只供 WorkbenchEventBridge 开窗；导航意图仍保留在
    // pendingChatNavigation，待 loadSessions 完成后重放，避免被启动 draft 覆盖。
    if (!sid || isInitialLoadingRef.current) return;
    // 用户已经要求切换，验证期间仍会显示原会话，旧引用不能在此时打开侧栏。
    if (!syncOnly) contextPreview.current?.abort();

    // 本次事件已被直接消费：作废更早挂起的导航意图（最新意图生效）
    invalidatePendingChatNavigation();
    setMessageTarget(null);
    const previous = pendingNavigation.current;
    const epoch = selectionEpochRef?.current;
    const request = {
      sessionId: sid,
      epoch,
      takeInput: previous?.sessionId === sid && previous.epoch === epoch ? previous.takeInput : undefined,
    };
    if (!request.takeInput) finishNavigation();
    pendingNavigation.current = request;
    const reveal = (mode?: string) => {
      onBeforeSessionReveal?.();
      // 切换会话时把目标与新视图一起提交。原地定位则等待当前列表就绪，
      // 保留查找词和失败回退，避免两个入口重复滚动。
      if (target?.messageId && sid !== currentSessionIdRef.current) {
        setCurrentSessionId(sid, target);
      } else {
        setCurrentSessionId(sid);
        if (target?.messageId) setMessageTarget({ ...target, sessionId: sid });
      }
      revealedInputSession.current = currentSessionIdRef.current === sid
        ? null
        : { id: sid, mode, epoch: selectionEpochRef?.current };
    };
    // ensureActiveChatSession 已完成读取与选中，这个事件只同步现有视图。
    if (syncOnly && sessionManager.getCurrentSessionId() === sid && sessionManager.has(sid)) {
      const input = finishNavigation();
      reveal();
      if (input) deliverInput(input, { id: sid });
      return;
    }

    // 缓存中的会话也可能已在另一个窗口归档，或经同步删除。
    let session: ChatSession | null;
    try {
      session = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId: sid });
    } catch (error) {
      if (pendingNavigation.current !== request) return;
      finishNavigation();
      if (request.epoch !== selectionEpochRef?.current) return;
      console.warn('[ChatV2Page] Failed to verify navigation target session:', getErrorMessage(error));
      showGlobalNotification('error', t('page.openSessionFailed'));
      return;
    }
    if (pendingNavigation.current !== request) return;
    const input = finishNavigation();
    if (request.epoch !== selectionEpochRef?.current) return;
    if (!session || session.id !== sid || session.persistStatus === 'deleted') {
      showGlobalNotification('warning', t('notes:reference.session_not_found', { defaultValue: 'Session not found' }));
      return;
    }
    if (session.persistStatus === 'archived') {
      showGlobalNotification('info', t('page.sessionAlreadyArchived'), undefined, {
        action: { label: t('data:governance.archive_title'), onClick: openArchivedSessionsSettings },
      });
      return;
    }
    reveal(session.mode);
    if (input) deliverInput(input, session);
    if (isHiddenDraftSession(session)) return;
    const found = session;
    setSessions((prev) => (prev.some((item) => item.id === found.id) ? prev : [found, ...prev]));
  }, [deliverInput, finishNavigation, onBeforeSessionReveal, selectionEpochRef, setCurrentSessionId, setSessions, t]);

  useEventRegistry([
    {
      target: 'window',
      type: 'navigate-to-session',
      listener: handleNavigateToSession as EventListener,
    },
    {
      target: 'window',
      type: 'modern-sidebar:session-action',
      listener: (event: Event) => {
        const { action, sessionId } = (event as CustomEvent).detail ?? {};
        if (!sessionId || (action !== 'session-deleted' && action !== 'session-archived')) return;
        if (pendingNavigation.current?.sessionId === sessionId) finishNavigation();
        if (sessionManager.getCurrentSessionId() !== sessionId) return;

        // The sidebar may already be verifying the next conversation. Close
        // the removed editor now, without invalidating that specific request.
        const pending = pendingNavigation.current;
        const epoch = selectionEpochRef?.current;
        setCurrentSessionId(null);
        if (pending && pending.epoch === epoch) pending.epoch = selectionEpochRef?.current;
      },
    },
  ], [finishNavigation, handleNavigateToSession, selectionEpochRef, setCurrentSessionId]);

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
        contextPreview.current?.abort();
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

  // All citations use one panel. A later preview, a new conversation or
  // leaving the view invalidates both the lookup and any delayed seek.
  const beginPreview = useCallback((sourceId?: string) => {
    contextPreview.current?.abort();
    const preview = createPreviewController(workbenchBus, sessionManager);
    contextPreview.current = preview.controller;
    if (sourceId) preview.watchSource(sourceId);
    return preview;
  }, []);
  const canOpenFile = useCallback(async (id: string, controller: AbortController) => {
    const status = await checkPreviewSource(id, { includeAttachments: true });
    if (controller.signal.aborted) return false;
    if (status === null || status === 'available') return true;
    controller.abort();
    if (status === 'missing') showGlobalNotification('warning', t('pdfRef.fileDeletedOrMissing'));
    else showGlobalNotification('error', t('filePreview.loadFailed'));
    return false;
  }, [t]);
  useEffect(() => {
    const off = useViewStore.subscribe((view, previous) => {
      if (view.currentView !== previous.currentView) contextPreview.current?.abort();
    });
    return () => {
      off();
      contextPreview.current?.abort();
    };
  }, [currentSessionId]);

  const handleAttachmentPreview = useCallback((event: Event) => {
    const customEvent = event as CustomEvent<ChatPreviewSource & {
      id: string;
      type: string;
      title: string;
    }>;

    const { id, type, title } = customEvent.detail ?? {};
    if (!id) return;
    const origin = previewOrigin(customEvent.detail);
    if (origin.sourceSessionId && origin.sourceSessionId !== currentSessionIdRef.current) return;
    // Workbench 下这些资源由 WorkbenchEventBridge 在对应桌面应用窗中打开（如 NotesWorkspaceApp），
    // 对话侧若再打开右侧面板会挂载重复的编辑器/阅读器实例。
    if (workbenchBus.isEnabled()) {
      return;
    }
    contextPreview.current?.abort();
    console.log('[ChatV2Page] CHAT_OPEN_ATTACHMENT_PREVIEW received:', customEvent.detail);

    // 同一份资料再次打开（如点正文里的「第4页」徽章）时调用方只给通用标题「PDF」，
    // 面板不会重挂载、不再回报真实文件名——保留已知标题
    setOpenApp((prev) =>
      prev && prev.id === id && prev.title
        ? { ...prev, type: type as ResourceType, ...origin }
        : { type: type as ResourceType, id, title, ...origin },
    );

    // Close an active interactive page before exposing the reader, including on mobile.
    showAttachment();
    if (isSmallScreen) setMobileResourcePanelOpen(true);
  }, [isSmallScreen, showAttachment, setMobileResourcePanelOpen, setOpenApp]);

  useEventRegistry([
    {
      target: 'window',
      type: 'CHAT_OPEN_ATTACHMENT_PREVIEW',
      listener: handleAttachmentPreview as EventListener,
    },
  ], [handleAttachmentPreview]);

  // 文件校验期间可能旋转屏幕或手动打开资料栏，提交时使用最新布局。
  const contextPanel = useRef({ isSmallScreen, canvasSidebarOpen });
  contextPanel.current = { isSmallScreen, canvasSidebarOpen };
  // 横竖屏切换后，只跟随新布局正在显示的资料栏。隐藏栏的变化不撤销引用。
  useEffect(() => {
    const finder = getFinderStore(isSmallScreen ? FINDER_HOST_IDS.canvasMobile : FINDER_HOST_IDS.canvas);
    return watchPreviewFinderNavigation(finder, () => contextPreview.current?.abort());
  }, [isSmallScreen]);

  const handleContextRefPreview = useCallback(async (event: Event) => {
    const detail = (event as CustomEvent<ContextRefPreviewDetail>).detail;
    if (!detail?.resourceId) return;
    const { typeId } = detail;
    if (typeId === 'folder' && workbenchBus.isEnabled()) return;
    const { controller, watchSource } = beginPreview();
    const isStale = () => controller.signal.aborted || workbenchBus.isEnabled();

    try {
      const target = await resolveContextRefPreview(detail, isStale, watchSource);
      if (!target || isStale()) return;
      if (target.kind === 'error') {
        if (target.reason === 'missing') showGlobalNotification('warning', t('pdfRef.fileDeletedOrMissing'));
        else if (target.reason === 'failed') showGlobalNotification('error', t('filePreview.loadFailed'), t('contextRef.previewFailedTitle'));
        else showGlobalNotification('warning', t('contextRef.previewFailedDesc'), t('contextRef.previewFailedTitle'));
        return;
      }

      if (target.kind === 'folder') {
        const panel = contextPanel.current;
        const host = panel.isSmallScreen ? FINDER_HOST_IDS.canvasMobile : FINDER_HOST_IDS.canvas;
        void getFinderStore(host).getState().enterFolder(target.id, target.title);
        setOpenApp(null);
        if (panel.isSmallScreen) setMobileResourcePanelOpen(true);
        else if (!panel.canvasSidebarOpen) toggleCanvasSidebar();
        return;
      }

      if (target.kind === 'message') {
        const sessionId = sessionManager.getCurrentSessionId();
        const handle = sessionId ? getChatMessageListScrollHandle(sessionId) : null;
        if (!handle) {
          showGlobalNotification('warning', t('contextRef.previewFailedTitle'));
          return;
        }
        const result = await handle.scrollToMessage(target.messageId, controller.signal);
        if (!isStale() && result.status !== 'scrolled') {
          showGlobalNotification('warning', t(result.status === 'message_not_found'
            ? 'store.messageNotFound' : 'contextRef.previewFailedTitle'));
        }
        return;
      }

      const { id, type, title, pdf, pageNumber, quote, heading, nodeId } = target;
      const inChatPanel = !pdf || id.startsWith('tb_') || id.startsWith('file_') || id.startsWith('att_');
      if (inChatPanel) {
        window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
          detail: { id, type, title: title || (pdf ? 'PDF' : id), ...previewOrigin(detail) },
        }));
      } else {
        window.dispatchEvent(new CustomEvent('NAVIGATE_TO_VIEW', {
          detail: { view: 'learning-hub', openResource: `/${id}` },
        }));
      }
      // 面板的打开事件会结束原查询。翻页与节点定位从此绑定新面板。
      if (inChatPanel && target.anchorUri) {
        const focus = beginPreview(id);
        const { getAppKernel } = await import('@/ui-kernel/bootstrap');
        if (focus.isStale()) return;
        const result = await getAppKernel().anchors.reveal(target.anchorUri, {
          targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE,
          signal: focus.controller.signal,
        });
        if (focus.isStale() || result.ok) return;
        showGlobalNotification('warning', t('studyScope.locateFailed'));
      }
      if (pageNumber) {
        requestPdfFocusUntilHandled({
          sourceId: id, pageNumber, quote,
          targetScopeId: inChatPanel ? CHAT_PANEL_PDF_FOCUS_SCOPE : undefined,
          isStale: inChatPanel ? beginPreview(id).isStale : undefined,
        });
      } else if (heading) {
        publishNotesHeadingTarget({ noteId: id, heading });
      } else if (type === 'mindmap' && (nodeId || quote)) {
        const host = contextPanel.current.isSmallScreen ? MOBILE_MINDMAP_HOST_ID : 'learning-hub';
        const cancel = publishMindmapNodeTarget({
          mindmapId: id, storeInstanceId: `${host}:${id}`, nodeId, text: quote,
        });
        beginPreview(id).controller.signal.addEventListener('abort', cancel, { once: true });
      }
    } catch (error) {
      if (isStale()) return;
      console.error('[ChatV2Page] Failed to handle context-ref:preview:', getErrorMessage(error));
      const message = typeId === 'folder' ? t('dstu:api.folder.getFailed') : t('vfsRef.getRefsFailed');
      showGlobalNotification('error', message, t('contextRef.previewFailedTitle'));
    } finally {
      controller.abort();
      if (contextPreview.current === controller) contextPreview.current = null;
    }
  }, [t, beginPreview, setOpenApp, setMobileResourcePanelOpen, toggleCanvasSidebar]);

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
      const customEvent = event as PdfRefOpenEvent;
      const { sourceId: rawSourceId, pageNumber, quote } = customEvent.detail || {};
      console.log('[ChatV2Page] pdf-ref:open received:', customEvent.detail);
      if (!Number.isFinite(pageNumber) || pageNumber <= 0) return;
      // 工作台模式下带已知资源 ID 前缀的 PDF 引用由 WorkbenchEventBridge 独占打开
      // （在来源窗旁打开一扇 FilePreviewAppWindow 并带回执跳页），避免再派发
      // CHAT_OPEN_ATTACHMENT_PREVIEW 重复弹出第二扇浮动预览窗。
      if (workbenchBus.isEnabled() && rawSourceId && isKnownResourceId(rawSourceId)) {
        contextPreview.current?.abort();
        return;
      }
      const { controller, isStale, watchSource } = customEvent.sourceLookup ?? beginPreview();

      const resolvePdfSourceId = async (requested?: string): Promise<string | null> => {
        if (requested && isKnownResourceId(requested)) return requested;

        // An indexed citation can point to a VFS resource that was never
        // attached to a message. Never substitute a different PDF for its ID.
        const sessionId = customEvent.sourceLookup
          ? customEvent.sourceLookup.sessionId : sessionManager.getCurrentSessionId();
        const state = sessionId ? sessionManager.peek(sessionId)?.getState() : undefined;
        const sources = new Set<string>();
        const resourceIds = new Set<string>();
        if (requested) resourceIds.add(requested);
        for (const messageId of state?.messageOrder ?? []) {
          const message = state?.messageMap.get(messageId);
          if (!message) continue;
          for (const file of message.attachments ?? []) {
            if (!isPdfByMeta(file.name, file.mimeType)) continue;
            if (requested && (file.sourceId === requested || file.resourceId === requested || file.id === requested)
              && file.sourceId) return file.sourceId;
            if (!requested && file.sourceId) sources.add(file.sourceId);
          }
          if (requested) continue;
          for (const ref of message._meta?.contextSnapshot?.userRefs ?? []) {
            if (ref.typeId === 'file' || ref.typeId === 'textbook') resourceIds.add(ref.resourceId);
          }
        }

        // Older [PDF:N] links omit the source. Only a unique document can
        // identify the page, even if it appears in several messages.
        if (sources.size > 1) return null;
        for (const resourceId of resourceIds) {
          if (isStale()) return null;
          try {
            const resource = await invoke<{
              sourceId?: string;
              type?: string;
              metadata?: { mimeType?: string; name?: string };
            } | null>('vfs_get_resource', { resourceId });
            if (resource?.sourceId && (resource.type === 'textbook' || resource.type === 'pdf'
              || isPdfByMeta(resource.metadata?.name, resource.metadata?.mimeType)
              || (requested && resource.type === 'file' && !resource.metadata?.mimeType))) {
              sources.add(resource.sourceId);
            }
          } catch (error) {
            console.warn('[ChatV2Page] Failed to resolve PDF:', getErrorMessage(error));
            return null;
          }
          if (sources.size > 1) return null;
        }
        return sources.values().next().value ?? null;
      };

      // Defer preview state changes until after the citation click handler releases the main thread.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (isStale()) return controller.abort();
      const sourceId = (await resolvePdfSourceId(rawSourceId)) || undefined;
      if (isStale()) return controller.abort();
      if (!sourceId) {
        controller.abort();
        showGlobalNotification(
          'warning',
          t('pdfRef.openFailedTitle'),
          t('pdfRef.openFailedDesc')
        );
        return;
      }

      if (workbenchBus.isEnabled() && isKnownResourceId(sourceId)) {
        // Give the workbench its normal file-opening event with the resolved
        // source, preserving the originating window and text highlight.
        controller.abort();
        dispatchOpenPdfRef(sourceId, pageNumber, quote, customEvent.detail.sourceWindowId, previewOrigin(customEvent.detail));
        return;
      }

      try {
        watchSource(sourceId);
        if (!await canOpenFile(sourceId, controller) || isStale()) return;
        if (useViewStore.getState().currentView === 'learning-hub') {
          requestLearningHubIntent(APP_EVENTS.LEARNING_HUB_OPEN_RESOURCE, { dstuPath: `/${sourceId}` });
          requestPdfFocusUntilHandled({ sourceId, pageNumber, quote, isStale });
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
                ...previewOrigin(customEvent.detail),
              },
            }));
          });
          requestPdfFocusUntilHandled({
            sourceId,
            pageNumber,
            quote,
            targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE,
            isStale: beginPreview(sourceId).isStale,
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
  }, [t, beginPreview, canOpenFile]);

  // 🆕 媒体时间戳引用 [媒体@id:mm:ss]（聊天徽章 / 笔记锚点）→ 打开音视频并跳到该时间
  // 工作台壳由 WorkbenchEventBridge 独占处理（开 file 资源窗）：两边都处理会让
  // 聊天面板与资源窗两个播放器同时 seek + 出声。
  useEffect(() => {
    const handleMediaRefOpen = async (detail: MediaRefOpenDetail | undefined) => {
      if (workbenchBus.isEnabled()) return;
      const { resourceId: rawId, seconds } = detail ?? {};
      const resourceId = normalizeResourceInstanceKey(rawId);
      if (!rawId || !resourceId || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        return;
      }
      // 仅在聊天页时由这里处理；其它视图（学习资源页、闪卡、笔记等）由 App 统一在
      // 学习资源页以标签打开（不依赖聊天页是否仍挂载）
      if (useViewStore.getState().currentView !== 'chat-v2') return;
      // 聊天页：右侧附件面板打开（与 PDF 引用同一通道），面板实例带专属 focusScopeId。
      // 文件名通常已被徽章解析并缓存，这里取到即用于面板标题。
      const { controller, isStale } = beginPreview(resourceId);
      // The generic cold-start request must not be claimed by another player
      // while we resolve the title. Rebind it to the chat panel once opened.
      clearPendingMediaFocus(rawId);
      const title = (await resolveMediaResourceName(resourceId)) || t('learningHub:mediaRef.unknownMedia');
      if (isStale()) return;
      if (!await canOpenFile(resourceId, controller) || isStale()) return;
      window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
        detail: { id: resourceId, type: 'file', title, ...previewOrigin(detail) },
      }));
      const focus = { targetScopeId: CHAT_PANEL_PDF_FOCUS_SCOPE, isStale: beginPreview(resourceId).isStale };
      rememberPendingMediaFocus(resourceId, seconds, focus);
      requestMediaFocusUntilHandled({ resourceId, seconds, ...focus });
    };
    return addTypedEventListener<MediaRefOpenDetail>(
      MEDIA_REF_OPEN_EVENT,
      (detail) => { void handleMediaRefOpen(detail); },
      undefined,
      'document',
    );
  }, [t, beginPreview, canOpenFile]);

  // ========== P1-07: 命令面板 CHAT_* 事件监听 ==========
  const hasTriedAutoCreate = useRef(false);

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
        const prefill = takeNewSessionPrefill();
        if (!prefill) invalidatePendingChatNavigation();
        finishNavigation();
        hasTriedAutoCreate.current = true;
        onBeforeSessionReveal?.();
        if (prefill) return createSession(useStudySpaceStore.getState().activeSpaceId ?? undefined, prefill);
        return createSession(useStudySpaceStore.getState().activeSpaceId ?? undefined);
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
          const isCurrent = () => mounted.current && currentSessionIdRef.current === sessionId
            && useViewStore.getState().currentView === 'chat-v2';
          try {
            const updated = await invoke<ChatSession>('chat_v2_update_session_settings', {
              sessionId,
              settings: { togglePinned: true },
            });
            window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
            if (!isCurrent()) return;
            const nextPinned = updated.metadata?.pinned;
            showGlobalNotification(
              'success',
              nextPinned
                ? t('sidebar.pinned', { defaultValue: '已置顶当前对话' })
                : t('sidebar.unpinned', { defaultValue: '已取消置顶' }),
            );
          } catch (error) {
            console.error('[ChatV2Page] Failed to bookmark session:', getErrorMessage(error));
            if (!isCurrent()) return;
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
        // 只复制当前显示变体的正文，思考和工具调用不作为回复内容。
        const blocks = state
          .getDisplayBlockIds(lastAssistantId)
          .map((blockId) => state.blocks.get(blockId))
          .filter((block): block is NonNullable<typeof block> => block?.messageId === lastAssistantId);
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

  useEffect(() => {
    const pending = waitingForDraft.current;
    if (!pending || pending.sessionId === currentSessionId) return;
    const input = stopWaiting();
    if (input?.excerpts && pending.placeholderScope && currentSessionId
      && sessionManager.getCurrentSessionId() === currentSessionId
      && getStoredDraftSessionId(pending.placeholderScope) === currentSessionId) {
      handleSetInput({ content: input.excerpts, appendToDraft: true }, undefined, input.write);
    }
  }, [currentSessionId, handleSetInput, stopWaiting]);

  useEffect(() => {
    // Claim before the workbench's bubble listener, regardless of mount order.
    const unsubscribe = addTypedEventListener<ChatV2SetInputDetail>('CHAT_V2_SET_INPUT', handleSetInput, true);
    return () => {
      stopWaiting();
      unsubscribe();
    };
  }, [handleSetInput, stopWaiting]);

  // 首次挂载即就绪时也要先注册所有监听，再重放导航，最后才尝试自动新建。
  useEffect(() => {
    if (isInitialLoading) return;
    return markChatPageReady();
  }, [isInitialLoading]);

  // 🔧 保底：初始加载完成后如果仍然没有会话（如 loadSessions 中自动创建失败），再次尝试创建
  useEffect(() => {
    if (isInitialLoading || hasTriedAutoCreate.current) return;
    // Only the first settled startup state needs this fallback. Clearing a
    // removed conversation later already has a replacement request in flight.
    hasTriedAutoCreate.current = true;
    if (!currentSessionId) {
      console.log('[ChatV2Page] No session after initial load, auto-creating...');
      createSession();
    }
  }, [isInitialLoading, currentSessionId, createSession]);
}

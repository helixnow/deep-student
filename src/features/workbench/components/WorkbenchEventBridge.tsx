/**
 * WorkbenchEventBridge（P11）— 桌面层一次性事件宿主
 *
 * legacy 下这些全局事件由 ChatV2Page / App.tsx 视图切换链路消费；
 * workbench 模式下本桥负责确保目标应用窗口已打开。Chat 自身的会话切换与
 * 新建逻辑继续由单例窗口内的 ChatV2Page 消费。
 *
 * 覆盖事件：
 * - navigate-to-session      → 打开/聚焦 Chat 单例（ChatV2Page 同时完成会话切换）
 * - CHAT_V2_SET_INPUT        → activate 最近聚焦 chat 窗 setInput（无窗则先建会话）
 * - CHAT_NEW_SESSION         → launchNewChatSession（标题栏新建按钮 / 命令面板）
 * - CHAT_OPEN_ATTACHMENT_PREVIEW → launch 对应资源窗
 * - context-ref:preview      → 解析引用，在来源会话定位消息或打开对应应用
 * - pdf-ref:open             → launch textbook/file 窗 + 延迟派发 pdf-ref:focus
 * - media-ref:open           → launch file 窗 + media-ref:focus 带回执重发（seek + 播放）
 * - navigateToNote / navigateToTranslation / navigateToEssay → launch 内容窗
 * - navigateToExamSheet      → launch 题目集窗
 * - NAVIGATE_TO_VIEW{openResource} → launch 对应资源窗（聊天「在学习中心打开」、导图嵌入、快捷助手资源）
 * - NAVIGATE_TO_VIEW{view=社区插件视图 key} → launch plugin-view.<key> 应用（插件管理 / 工坊卡片「打开」）
 * - OPEN_NOTES               → launch/聚焦笔记工作区
 * - DSTU_NAVIGATE_TO_KNOWLEDGE_BASE → 知识库来源：打开该文档；记忆来源：文件应用 › 记忆视图
 *   （这三类在经典壳由 App 视图切换消费；工作台下无人处理，点击毫无反应）
 *
 * 注：旧版 Anki 面板事件桥接已拆除。
 */
import React, { Suspense, useEffect, useRef, useState } from 'react';
import { getChatMessageListScrollHandle, whenChatMessageListReady } from '@/features/chat/components/messageListScrollRegistry';
import type { ChatPreviewSource } from '@/utils/sourceWindowId';
import { resolveContextRefPreview, type ContextRefPreviewDetail } from '@/dstu/contextRefPreview';
import { checkPreviewSource } from '@/dstu/previewFile';
import { requestPdfFocusUntilHandled, type PdfRefOpenEvent } from '@/events/pdfFocus';
import { createPreviewController, watchPreviewFinderNavigation } from '@/events/previewLifetime';
import i18n from 'i18next';
import { addTypedEventListener } from '@/events';
import { APP_EVENTS, addAppEventListener, type ChatV2SetInputDetail, type SettingsNavigateTabDetail } from '@/events/app';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { deferPrefillToChatPage, retainChatSessionNavigation, type ChatSearchTarget } from '@/shared/pendingChatNavigation';
import { subscribeWorkbenchHost } from '@/shared/workbenchHost';
import { appRegistry } from '../core/appRegistry';
import { hubListen } from '../core/eventHub';
import { workbenchBus } from '../core/workbenchBus';
import type { LaunchPlacement } from '../core/types';
import { useWindowStore } from '../core/windowStore';
import { clearChatPreviewOrigin, useChatPreviewOrigins } from '../core/chatPreviewOrigin';
import { exitImmersive, isWindowImmersive } from '../core/immersiveMode';
import { recomputeLifecycles } from '../core/scheduler';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import {
  isNotesWorkspaceResourceType,
  resourceTypeToAppTypeId,
} from '../apps/content/typeMap';
import {
  getNotesWorkspaceState,
  requestWorkspaceResource,
  subscribeWorkspaceState,
  type NotesWorkspaceState,
} from '../apps/notes/workspaceRegistry';
import { launchNewChatSession, openChatSession } from '../apps/chat/newSession';
import { CHAT_APP_TYPE_ID, CHAT_SESSION_APP_TYPE_ID } from '../apps/chat/register';
import { resolvePluginViewAppTypeId } from '../apps/plugin-views/register';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { KB_SCOPE_PICKER_EVENT } from '@/components/study-space/kbScope';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { announceWorkbench } from '../hooks/useWorkbenchA11y';
import { RESOURCE_ID_PREFIX_MAP } from '@/dstu/types/path';
import { normalizeResourceInstanceKey } from '@/shared/content/resourceIdentity';
import { publishNotesHeadingTarget } from '@/features/notes/headingTargetBridge';
import {
  shouldWorkbenchHandleOpenNote,
  type DstuOpenNoteDetail,
} from '@/features/notes/openNoteEvent';
import {
  clearPendingMediaFocus,
  MEDIA_REF_OPEN_EVENT,
  PENDING_MEDIA_FOCUS_TTL_MS,
  rememberPendingMediaFocus,
  requestMediaFocusUntilHandled,
  type MediaRefOpenDetail,
} from '@/features/learning-hub/apps/views/media/mediaRefEvents';

const LazyKbScopePickerHost = React.lazy(() =>
  import('@/features/chat').then((m) => ({ default: m.KbScopePickerHost })),
);

/** 笔记工作区应用 typeId（同 apps/notes/register 的 NOTES_APP_TYPE_ID；不引入该注册模块以免拉起整个工作区依赖）。 */
const NOTES_WORKSPACE_APP_TYPE_ID = 'notes';
/** 统一文件预览应用 typeId（同 apps/content/typeMap 的 FILE_PREVIEW_APP_TYPE_ID）。 */
const FILE_PREVIEW_APP_TYPE_ID = 'file-preview';
/**
 * 经典壳视图名 → 学习桌面内置应用 typeId。
 * 注意：故意不映射 'data-management'（由 pluginViewApps.test.tsx 约束忽略）
 * 与无 openResource 的 'learning-hub'（由 WorkbenchEventBridge.navigation.test.tsx 约束忽略）。
 */
const BUILTIN_VIEW_TYPE_MAP: Readonly<Record<string, string>> = {
  settings: 'settings',
  'sandbox-workbench': 'sandbox',
  'task-dashboard': 'taskDashboard',
  'chat-v2': 'chat',
  flashcards: 'flashcards',
  todo: 'todo',
  media: 'media',
  'skills-management': 'skills',
  'template-management': 'templates',
  dashboard: 'aiDashboard',
};

/** 失败路径：可见 toast + assertive 公告（勿仅 console.warn） */
function announceBridgeFailure(message: string): void {
  showGlobalNotification('warning', message);
  announceWorkbench(message, 'assertive');
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Chat 单例当前选中的业务会话。 */
function findRecentChatSessionId(): string | null {
  const currentSessionId = sessionManager.getCurrentSessionId();
  if (currentSessionId) return currentSessionId;
  const s = useWindowStore.getState();
  for (let i = s.focusStack.length - 1; i >= 0; i--) {
    const win = s.windows[s.focusStack[i]];
    if (win?.typeId === CHAT_APP_TYPE_ID && win.instanceKey) return win.instanceKey;
  }
  const candidates = Object.values(s.windows)
    .filter((w) => w.typeId === CHAT_APP_TYPE_ID && w.instanceKey)
    .sort((a, b) => b.lastFocusedAt - a.lastFocusedAt);
  return candidates[0]?.instanceKey ?? null;
}

/** 资源 id 前缀 → workbench typeId（未知/附件类回退 'file'） */
function resourceIdToResourceType(resourceId: string): string {
  for (const [prefix, type] of Object.entries(RESOURCE_ID_PREFIX_MAP)) {
    if (resourceId.startsWith(prefix)) {
      return type;
    }
  }
  return 'file';
}

/** 带已知资源前缀（tb_ / file_ / note_ …）的 id；附件 hash 等旧引用不算 */
function isKnownResourceId(id: string): boolean {
  return Object.keys(RESOURCE_ID_PREFIX_MAP).some((prefix) => id.startsWith(prefix));
}

function warnDeletedFileInWorkbench(): void {
  announceBridgeFailure(
    i18n.t('workbench:bridge.fileDeletedOrMissing', {
      defaultValue: '原文件已删除或移入回收站，无法打开',
    }),
  );
}

function launchResourceWindow(
  resourceId: string,
  preferredType?: string,
  title?: string,
  placement?: LaunchPlacement,
): string | null {
  const rawResourceType = preferredType || resourceIdToResourceType(resourceId);
  const resourceType = rawResourceType === 'attachment' ? 'file' : rawResourceType;
  const typeId = resourceTypeToAppTypeId(resourceType) ?? FILE_PREVIEW_APP_TYPE_ID;
  const opensInWorkspace = isNotesWorkspaceResourceType(resourceType);
  if (opensInWorkspace) {
    void requestWorkspaceResource({ type: resourceType, id: resourceId });
  }
  return workbenchBus.launch({
    typeId,
    instanceKey: opensInWorkspace ? undefined : resourceId,
    payload: opensInWorkspace
      ? { resourceType, resourceId, ...(title ? { title } : {}) }
      : title
        ? { title }
        : undefined,
    ...(placement ? { placement } : {}),
    reason: 'api',
  });
}

/** 引用跳转（L1）：阅读器开在来源窗（点击所在窗口）旁边，不盖住刚点的回答 */
function besidePlacement(sourceWindowId: unknown): LaunchPlacement {
  return {
    mode: 'beside',
    anchorWindowId: typeof sourceWindowId === 'string' && sourceWindowId ? sourceWindowId : null,
  };
}

function chatSessionForWindow(windowId: string): string | null {
  const { windows, transientPhases } = useWindowStore.getState();
  const owner = windows[windowId];
  if (!owner || transientPhases?.[windowId] === 'closing') return null;
  if (owner.typeId === CHAT_APP_TYPE_ID) return sessionManager.getCurrentSessionId();
  return owner.typeId === CHAT_SESSION_APP_TYPE_ID ? owner.instanceKey : null;
}

/** 等待文件检查时跟随来源，开窗后改为跟随阅读器。切走再切回也不能续用旧跳转。 */
function previewOwnerChanged(windowId?: string | null): () => boolean {
  const initial = useWindowStore.getState();
  const focusedId = initial.focusStack.at(-1);
  const ownerId = windowId || focusedId;
  const owner = ownerId ? initial.windows[ownerId] : undefined;
  const isChat = owner?.typeId === CHAT_APP_TYPE_ID;
  const sessionId = isChat ? sessionManager.getCurrentSessionId() : null;
  return () => {
    const state = useWindowStore.getState();
    if (state.focusStack.at(-1) !== focusedId) return true;
    if (!ownerId) return false;
    const current = state.windows[ownerId];
    const phase = state.transientPhases?.[ownerId];
    return !current || current.minimized || phase === 'closing' || phase === 'minimizing'
      || current.zIndex !== owner?.zIndex || current.instanceKey !== owner?.instanceKey
      || (isChat && sessionManager.getCurrentSessionId() !== sessionId);
  };
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

export const WorkbenchEventBridge: React.FC = () => {
  const [lazyKbScopeSessionId, setLazyKbScopeSessionId] = useState<string | null>(null);
  const kbScopeHostRequestedRef = useRef(false);

  useEffect(() => {
    const onKbScopeOpen = (e: Event) => {
      if (kbScopeHostRequestedRef.current) return;
      const id = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (!id) return;
      kbScopeHostRequestedRef.current = true;
      setLazyKbScopeSessionId(id);
    };
    window.addEventListener(KB_SCOPE_PICKER_EVENT, onKbScopeOpen);
    return () => window.removeEventListener(KB_SCOPE_PICKER_EVENT, onKbScopeOpen);
  }, []);

  useEffect(() => {
    const onNavigateToSession = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId?: string; syncOnly?: boolean; target?: ChatSearchTarget }>).detail;
      const sessionId = detail?.sessionId;
      // 仅同步当前会话（如外部引用前确保有活动会话）：不打开 / 聚焦对话窗口
      if (!sessionId || detail?.syncOnly) return;
      retainChatSessionNavigation(sessionId, detail.target);
      workbenchBus.launch({ typeId: CHAT_APP_TYPE_ID, instanceKey: sessionId, reason: 'api' });
    };

    const onSetInput = (e: Event) => {
      const { content, handoff, appendToDraft, autoSend } = (e as CustomEvent<ChatV2SetInputDetail>).detail ?? {};
      // The cross-feature launcher has already opened Chat. Its ChatV2Page
      // restores the draft and appends once. A second setInput would replace it.
      if (!content || handoff || appendToDraft || deferPrefillToChatPage(e, { content, autoSend })) return;
      const sessionId = findRecentChatSessionId();
      if (sessionId) {
        const hasChatWindow = Object.values(useWindowStore.getState().windows)
          .some((win) => win.typeId === CHAT_APP_TYPE_ID);
        if (!hasChatWindow) {
          openChatSession(sessionId, 'api');
        }
        void workbenchBus.activate({
          typeId: CHAT_APP_TYPE_ID,
          instanceKey: sessionId,
          action: 'setInput',
          payload: { content, focus: true, sessionId },
          fallbackLaunch: { typeId: CHAT_APP_TYPE_ID, instanceKey: sessionId, reason: 'api' },
        });
        return;
      }
      void launchNewChatSession({ reason: 'api' }).then((result) => {
        void workbenchBus.activate({
          typeId: CHAT_APP_TYPE_ID,
          instanceKey: result.sessionId,
          action: 'setInput',
          payload: { content, focus: true, sessionId: result.sessionId },
          fallbackLaunch: { typeId: CHAT_APP_TYPE_ID, instanceKey: result.sessionId, reason: 'api' },
        });
      });
    };

    const onNewSession = (e: Event) => {
      const action = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (action && action !== 'create-session' && action !== 'create-group') return;
      const existing = Object.values(useWindowStore.getState().windows)
        .find((win) => win.typeId === CHAT_APP_TYPE_ID);
      if (existing) {
        useWindowStore.getState().focusWindow(existing.id);
        return;
      }
      void launchNewChatSession({ reason: 'command' });
    };

    // 直开、时间戳和历史选区共用同一次预览。离开再返回也不能恢复旧请求。
    let currentPreview: AbortController | undefined;
    const beginPreview = (sourceWindowId?: string | null) => {
      currentPreview?.abort();
      const state = useWindowStore.getState();
      const source = sourceWindowId || state.focusStack.at(-1);
      const mainChat = source && state.windows[source]?.typeId === CHAT_APP_TYPE_ID;
      const { controller, watchSource } = createPreviewController(
        workbenchBus, mainChat ? sessionManager : undefined, hubListen,
      );
      currentPreview = controller;
      controller.signal.addEventListener('abort', () => {
        if (currentPreview === controller) currentPreview = undefined;
      }, { once: true });
      const startedAt = Date.now();
      let ownerChanged = previewOwnerChanged(source);
      return {
        controller,
        watchSource,
        isStale: () => controller.signal.aborted || !workbenchBus.isEnabled() || ownerChanged()
          || Date.now() - startedAt > PENDING_MEDIA_FOCUS_TTL_MS,
        bindReader: (windowId: string) => { ownerChanged = previewOwnerChanged(windowId); },
      };
    };

    // Preserve the exact conversation across foreground switches, but never carry a
    // destination across a closed window, a changed conversation, or a space switch.
    const pruneOrigins = () => {
      const { windows } = useWindowStore.getState();
      for (const [id, source] of Object.entries(useChatPreviewOrigins.getState())) {
        if (!windows[id] || chatSessionForWindow(source.windowId) !== source.sessionId) {
          clearChatPreviewOrigin(id);
        }
      }
    };
    const resetOrigins = () => useChatPreviewOrigins.setState({}, true);
    const offWindows = useWindowStore.subscribe?.(pruneOrigins);
    const offSessions = sessionManager.subscribe?.(e => {
      if (e.type === 'current-session-changed') pruneOrigins();
    });
    const offSpace = useStudySpaceStore.subscribe((next, prev) => {
      if (next.activeSpaceId !== prev.activeSpaceId) resetOrigins();
    });

    const bindChatOrigin = (readerId: string, resourceId: string, source?: ChatPreviewSource) => {
      // A window id alone is a placement hint (e.g. a citation in a note).
      if (!source?.sourceWindowId || !source.sourceSessionId || source.sourceWindowId === readerId) return;
      const windowId = source.sourceWindowId;
      const sessionId = source.sourceSessionId;
      if (chatSessionForWindow(windowId) !== sessionId) return;
      if (!useWindowStore.getState().windows[readerId]) return;
      const messageId = source.sourceMessageId;
      const returnToChat = () => {
        if (useChatPreviewOrigins.getState()[readerId]?.returnToChat !== returnToChat
          || chatSessionForWindow(windowId) !== sessionId) return;
        currentPreview?.abort();
        if (isWindowImmersive(readerId)) exitImmersive();
        useWindowStore.getState().focusWindow(windowId);
        recomputeLifecycles();
        if (!messageId) return;
        const { controller, isStale } = beginPreview(windowId);
        const cancel = useWindowStore.subscribe(() => {
          if (isStale()) controller.abort();
        });
        const missing = () => {
          if (!isStale()) announceBridgeFailure(i18n.t('workbench:bridge.questionLocationMissing'));
          controller.abort();
        };
        const timeout = window.setTimeout(missing, 10000);
        const off = whenChatMessageListReady(sessionId, async handle => {
          if (isStale()) return controller.abort();
          const result = await handle.scrollToMessage(messageId, controller.signal)
            .catch(() => ({ status: 'view_not_ready' as const }));
          if (isStale()) return controller.abort();
          if (result.status !== 'scrolled') return missing();
          if (result.element?.parentElement) {
            const flash = await import('@/shared/utils/agentFlash').catch(() => null);
            if (!isStale()) flash?.agentFlash('chat', messageId, { scroll: false, scope: result.element.parentElement });
          }
          controller.abort();
        }, windowId);
        const cleanup = () => { cancel(); off(); window.clearTimeout(timeout); };
        if (controller.signal.aborted) cleanup();
        else controller.signal.addEventListener('abort', cleanup, { once: true });
      };
      useChatPreviewOrigins.setState({ [readerId]: { resourceId, windowId, sessionId, messageId, returnToChat } });
    };

    const launchCheckedResource = async (rawId: string, {
      type, title, placement, pageNumber, quote, seconds, source,
    }: {
      type?: string;
      title?: string;
      placement?: LaunchPlacement;
      pageNumber?: number;
      quote?: string;
      seconds?: number;
      source?: ChatPreviewSource;
    } = {}) => {
      const id = normalizeResourceInstanceKey(rawId);
      if (!id) return;
      // A deferred attachment lookup may outlive the chat that initiated it.
      if (source?.sourceWindowId && source.sourceSessionId
        && chatSessionForWindow(source.sourceWindowId) !== source.sourceSessionId) return;
      const preview = beginPreview(placement?.anchorWindowId);
      const { controller, isStale, watchSource } = preview;
      if (isStale()) return controller.abort();
      // 附件首次打开由阅读器读取。已缓存的窗口不会重读元数据，复用前需核对回收站状态。
      const cachedAttachment = id.startsWith('att_') && Object.values(useWindowStore.getState().windows)
        .some(win => win.typeId === FILE_PREVIEW_APP_TYPE_ID && win.instanceKey === id);
      watchSource(id);
      const check = checkPreviewSource(id, { includeAttachments: cachedAttachment });
      if (check) {
        const status = await check;
        if (isStale()) return controller.abort();
        if (status !== 'available') {
          controller.abort();
          if (status === 'missing') warnDeletedFileInWorkbench();
          else announceBridgeFailure(i18n.t('workbench:a11y.previewFailed'));
          return;
        }
      }

      const launch = () => {
        if (isStale()) return controller.abort();
        const targetScopeId = launchResourceWindow(id, type, title, placement);
        if (!targetScopeId) {
          controller.abort();
          announceBridgeFailure(i18n.t('workbench:a11y.previewFailed'));
          return;
        }
        bindChatOrigin(targetScopeId, id, source);
        if (seconds === undefined && !pageNumber) return controller.abort();
        preview.bindReader(targetScopeId);
        const focus = { targetScopeId, isStale };
        if (seconds !== undefined) {
          rememberPendingMediaFocus(id, seconds, focus);
          requestMediaFocusUntilHandled({ resourceId: id, seconds, ...focus });
        } else if (pageNumber) {
          requestPdfFocusUntilHandled({ sourceId: id, pageNumber, quote, ...focus });
        }
      };
      // 页码点击沿用推迟一轮开窗的策略，执行时需再次验证来源。
      if (pageNumber && placement) window.setTimeout(launch, 0);
      else launch();
    };

    const onAttachmentPreview = (e: Event) => {
      const source = (e as CustomEvent<ChatPreviewSource & { id?: string; type?: string; title?: string }>).detail;
      const { id, type, title } = source ?? {};
      if (!id) return;
      void launchCheckedResource(id, {
        type, title, source,
        placement: source.sourceWindowId ? besidePlacement(source.sourceWindowId) : undefined,
      });
    };

    const onContextRefPreview = async (detail: ContextRefPreviewDetail, event: CustomEvent<ContextRefPreviewDetail>) => {
      if (!detail?.resourceId || !workbenchBus.isEnabled()) return;
      // 在 document 的捕获阶段接管，避免主聊天页也查询同一引用、打开第二份预览。
      event.stopPropagation();
      const state = useWindowStore.getState();
      const windowId = detail.sourceWindowId || state.focusStack.at(-1);
      const owner = windowId ? state.windows[windowId] : undefined;
      const mainChat = owner?.typeId === CHAT_APP_TYPE_ID;
      const sessionId = mainChat ? sessionManager.getCurrentSessionId() : owner?.instanceKey;
      if (detail.sourceSessionId && detail.sourceSessionId !== sessionId) return;
      const preview = beginPreview(windowId);
      const { controller, isStale } = preview;
      const failed = () => announceBridgeFailure(i18n.t('workbench:a11y.previewFailed'));
      // 消息补页和导图定位会在各自的异步回调内提交，需要在失焦时主动中止。
      const cancelOnWindowChange = () => {
        const off = useWindowStore.subscribe(() => {
          if (isStale()) controller.abort();
        });
        controller.signal.addEventListener('abort', off, { once: true });
      };
      let pendingFocus = false;
      try {
        const target = await resolveContextRefPreview(detail, isStale, preview.watchSource);
        if (!target || isStale()) return;
        if (target.kind === 'error') {
          if (target.reason === 'missing') warnDeletedFileInWorkbench();
          else failed();
          return;
        }

        if (target.kind === 'folder') {
          const { getFinderStore, FINDER_HOST_IDS } = await import('@/features/learning-hub/stores/finderStore');
          if (isStale()) return;
          // activate 先聚焦，Files 挂载后才从同一个 payload 读取目录。用户在等待期间
          // 导航时撤回目标，让 openFolder 的空目标保护生效，避免覆盖新目录。
          const payload: { folderId?: string } = { folderId: target.id };
          const withdraw = () => { payload.folderId = undefined; };
          controller.signal.addEventListener('abort', withdraw, { once: true });
          const offFinder = watchPreviewFinderNavigation(
            getFinderStore(FINDER_HOST_IDS.files), () => controller.abort(), target.id,
          );
          controller.signal.addEventListener('abort', offFinder, { once: true });
          const opening = workbenchBus.activate({
            typeId: 'files', instanceKey: '', action: 'openFolder', payload,
            fallbackLaunch: { typeId: 'files', reason: 'api' },
          });
          const focused = useWindowStore.getState();
          const filesId = focused.focusStack.at(-1);
          if (filesId && focused.windows[filesId]?.typeId === 'files') preview.bindReader(filesId);
          cancelOnWindowChange();
          const opened = await opening;
          controller.signal.removeEventListener('abort', withdraw);
          if (!opened && !isStale()) failed();
          return;
        }

        if (target.kind === 'message') {
          // 同一会话可以同时出现在主窗和独立窗，不能回退到另一个列表。
          if (!windowId || !sessionId || (!mainChat && owner?.typeId !== CHAT_SESSION_APP_TYPE_ID)) return failed();
          const handle = getChatMessageListScrollHandle(sessionId, windowId);
          if (!handle) return failed();
          cancelOnWindowChange();
          const result = await handle.scrollToMessage(target.messageId, controller.signal);
          if (!isStale() && result.status !== 'scrolled') {
            announceBridgeFailure(i18n.t(result.status === 'message_not_found'
              ? 'chatV2:store.messageNotFound' : 'workbench:a11y.previewFailed'));
          }
          return;
        }

        const { id, type, title, pageNumber, quote, heading, nodeId } = target;
        const targetScopeId = launchResourceWindow(id, type, title,
          detail.sourceWindowId ? besidePlacement(detail.sourceWindowId) : undefined);
        if (!targetScopeId) return failed();
        bindChatOrigin(targetScopeId, id, detail);
        preview.bindReader(targetScopeId);
        if (target.anchorUri) {
          cancelOnWindowChange();
          const { getAppKernel } = await import('@/ui-kernel/bootstrap');
          if (isStale()) return;
          const result = await getAppKernel().anchors.reveal(target.anchorUri, {
            targetScopeId, signal: controller.signal,
          });
          if (!result.ok && !isStale()) {
            announceBridgeFailure(i18n.t('workbench:bridge.readerLocationMissing'));
          }
        } else if (pageNumber) {
          requestPdfFocusUntilHandled({ sourceId: id, pageNumber, quote, targetScopeId, isStale });
          pendingFocus = true;
        } else if (heading) {
          publishNotesHeadingTarget({ noteId: id, heading });
        } else if (type === 'mindmap' && (nodeId || quote)) {
          // Notes 切换内部标签不会改变窗口焦点。先等本次目标激活，再监听用户离开。
          let selected = false;
          const followTab = ({ activeByWindow }: NotesWorkspaceState) => {
            const tab = activeByWindow.get(targetScopeId);
            if (tab?.type === 'mindmap' && tab.id === id) selected = true;
            else if (selected) controller.abort();
          };
          followTab(getNotesWorkspaceState());
          controller.signal.addEventListener('abort', subscribeWorkspaceState(followTab), { once: true });
          const { publishMindmapNodeTarget } = await import('@/features/mindmap');
          if (isStale()) return;
          cancelOnWindowChange();
          const cancel = publishMindmapNodeTarget({
            mindmapId: id, nodeId, text: quote, storeInstanceId: `${targetScopeId}:mindmap:${id}`,
          });
          controller.signal.addEventListener('abort', cancel, { once: true });
          pendingFocus = true;
        }
      } catch (error) {
        if (isStale()) return;
        console.warn('[workbench] context-ref:preview failed:', error);
        failed();
      } finally {
        if (!pendingFocus) controller.abort();
      }
    };

    const onPdfRefOpen = (e: Event) => {
      const event = e as PdfRefOpenEvent;
      const { sourceId, pageNumber, quote, sourceWindowId } = event.detail ?? {};
      if (!Number.isFinite(pageNumber) || pageNumber <= 0) return;
      if (!sourceId || !isKnownResourceId(sourceId)) {
        if (!workbenchBus.isEnabled()) return;
        // 仍由聊天页查附件/索引。查询期间用户可能已经切窗或点了另一种引用。
        const state = useWindowStore.getState();
        const windowId = sourceWindowId || state.focusStack.at(-1);
        const owner = windowId ? state.windows[windowId] : undefined;
        const sessionId = owner?.typeId === CHAT_SESSION_APP_TYPE_ID
          ? owner.instanceKey : sessionManager.getCurrentSessionId();
        event.sourceLookup = { ...beginPreview(windowId), sessionId };
        return;
      }
      void launchCheckedResource(sourceId, {
        pageNumber, quote, source: event.detail, placement: besidePlacement(sourceWindowId),
      });
    };

    const onMediaRefOpen = (e: Event) => {
      const source = (e as CustomEvent<MediaRefOpenDetail>).detail;
      const { resourceId, seconds, sourceWindowId } = source ?? {};
      if (typeof resourceId !== 'string' || !resourceId || !Number.isFinite(seconds) || seconds < 0) return;
      // 未完成校验或开窗前，任何保活播放器都不能领取这一笔。
      clearPendingMediaFocus(resourceId);
      void launchCheckedResource(resourceId, { type: 'file', seconds, source, placement: besidePlacement(sourceWindowId) });
    };

    const onNavigateToNote = (e: Event) => {
      const noteId = (e as CustomEvent<{ noteId?: string }>).detail?.noteId;
      if (noteId) launchResourceWindow(noteId, 'note');
    };
    const onDstuOpenNote = (e: Event) => {
      const detail = (e as CustomEvent<DstuOpenNoteDetail>).detail;
      if (!shouldWorkbenchHandleOpenNote(detail)) return;
      const noteId = detail?.noteId;
      if (noteId && detail?.heading) {
        publishNotesHeadingTarget({ noteId, heading: detail.heading });
      }
      if (noteId) launchResourceWindow(noteId, 'note');
    };
    const onNavigateToTranslation = (e: Event) => {
      const translationId = (e as CustomEvent<{ translationId?: string }>).detail?.translationId;
      if (translationId) launchResourceWindow(translationId, 'translation');
    };
    const onNavigateToEssay = (e: Event) => {
      const essayId = (e as CustomEvent<{ essayId?: string }>).detail?.essayId;
      if (essayId) launchResourceWindow(essayId, 'essay');
    };

    const onNavigateToExamSheet = (e: Event) => {
      const sessionId = (e as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (sessionId) launchResourceWindow(sessionId, 'exam');
    };

    const onNavigateToView = (e: Event) => {
      const detail = (e as CustomEvent<{ view?: string; openResource?: string }>).detail;
      const openResource = detail?.openResource;
      if (typeof openResource !== 'string' || !openResource.trim()) {
        const view = detail?.view;
        if (typeof view === 'string' && Object.prototype.hasOwnProperty.call(BUILTIN_VIEW_TYPE_MAP, view)) {
          workbenchBus.launch({ typeId: BUILTIN_VIEW_TYPE_MAP[view], reason: 'api' });
          return;
        }
        // 社区插件视图（ctx.ui.navigate / kernel.navigation.navigate(viewKey)）→ 对应插件应用窗口
        const pluginAppTypeId = resolvePluginViewAppTypeId(view);
        if (pluginAppTypeId) workbenchBus.launch({ typeId: pluginAppTypeId, reason: 'api' });
        return;
      }
      const resourceId = openResource.trim().replace(/^\/+/, '');
      if (resourceId) void launchCheckedResource(resourceId);
    };

    // 设置直达事件（欢迎引导、维护模式横幅、模型就绪提示、快捷键 ⌘, 等）：
    // 先写入 pendingSettingsRoute 供设置窗冷挂载消费，再确保设置单例窗打开/聚焦。
    const onSettingsNavigateTab = (detail: SettingsNavigateTabDetail) => {
      if (detail?.tab) {
        const route = {
          tab: detail.tab,
          ...(detail.dataGovernanceTab ? { dataGovernanceTab: detail.dataGovernanceTab } : {}),
        };
        setPendingSettingsRoute(route);
        useSettingsShellStore.getState().applySettingsRoute(route);
      }
      workbenchBus.launch({ typeId: 'settings', reason: 'api' });
    };

    const onNavigateToTab = (detail: { tabName?: string }) => {
      const tabName = detail?.tabName;
      if (tabName === 'settings') {
        workbenchBus.launch({ typeId: 'settings', reason: 'api' });
      }
    };

    // PWA 主屏快捷入口（/?shortcut=chat|library|review）在学习桌面启动时直接打开对应应用。
    // LazyAgentBridge 与 LazyWorkbenchDesktop 拆在不同 chunk：WorkbenchEventBridge 挂载时
    // workbenchBus 可能尚未 setEnabled(true)；仅在 bus 就绪且 launch 返回有效窗口 id 后才消费并清理 URL。
    let disposeShortcutHostWatch: (() => void) | null = null;
    const tryConsumePendingPwaShortcut = (): boolean => {
      try {
        const params = new URLSearchParams(window.location.search);
        const shortcut = params.get('shortcut');
        if (shortcut !== 'chat' && shortcut !== 'library' && shortcut !== 'review') {
          return true;
        }
        const typeId = shortcut === 'chat' ? 'chat' : shortcut === 'library' ? 'files' : 'flashcards';
        if (!workbenchBus.isEnabled() || !appRegistry.get(typeId)) {
          return false;
        }
        const launchedId = workbenchBus.launch({ typeId, reason: 'api' });
        if (!launchedId) {
          return false;
        }
        params.delete('shortcut');
        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
        window.history.replaceState(window.history.state, '', nextUrl);
        return true;
      } catch {
        /* 忽略受限 URL 环境 */
        return true;
      }
    };
    if (!tryConsumePendingPwaShortcut()) {
      disposeShortcutHostWatch = subscribeWorkbenchHost(() => {
        if (tryConsumePendingPwaShortcut() && disposeShortcutHostWatch) {
          disposeShortcutHostWatch();
          disposeShortcutHostWatch = null;
        }
      });
    }

    // OPEN_NOTES（如插件卡片「去笔记里试试」）：经典壳切到资源库，学习桌面打开/聚焦笔记工作区
    const onOpenNotes = () => {
      workbenchBus.launch({ typeId: NOTES_WORKSPACE_APP_TYPE_ID, reason: 'api' });
    };

    const onNavigateToKnowledgeBase = (e: Event) => {
      const detail = (e as CustomEvent<{
        preferTab?: string;
        locator?: { sourceId?: string; resourceId?: string; resourceType?: string; title?: string };
      }>).detail ?? {};
      if (detail.preferTab === 'memory') {
        // 记忆定位 id 已由派发方写入 pendingMemoryLocate，记忆视图挂载后消费
        void workbenchBus.activate({
          typeId: 'files',
          instanceKey: '',
          action: 'openQuickAccess',
          payload: { type: 'memory' },
          fallbackLaunch: { typeId: 'files', reason: 'api' },
        });
        return;
      }
      const id = detail.locator?.sourceId || detail.locator?.resourceId;
      if (id) {
        void launchCheckedResource(id, { type: detail.locator?.resourceType, title: detail.locator?.title });
        return;
      }
      announceBridgeFailure(i18n.t('workbench:bridge.knowledgeLocateFailed', { defaultValue: '无法定位该知识来源' }));
    };

    window.addEventListener('navigate-to-session', onNavigateToSession);
    window.addEventListener('CHAT_V2_SET_INPUT', onSetInput);
    window.addEventListener('CHAT_NEW_SESSION', onNewSession);
    window.addEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', onAttachmentPreview);
    const disposeContextPreview = addTypedEventListener('context-ref:preview', onContextRefPreview, true, 'document');
    const disposePdfRef = addTypedEventListener('pdf-ref:open', (_, event) => onPdfRefOpen(event), true, 'document');
    document.addEventListener(MEDIA_REF_OPEN_EVENT, onMediaRefOpen);
    window.addEventListener('navigateToNote', onNavigateToNote);
    window.addEventListener('DSTU_OPEN_NOTE', onDstuOpenNote);
    window.addEventListener('navigateToTranslation', onNavigateToTranslation);
    window.addEventListener('navigateToEssay', onNavigateToEssay);
    window.addEventListener('navigateToExamSheet', onNavigateToExamSheet);
    window.addEventListener('NAVIGATE_TO_VIEW', onNavigateToView);
    const disposeSettingsNavigateTab = addAppEventListener(APP_EVENTS.SETTINGS_NAVIGATE_TAB, onSettingsNavigateTab);
    const disposeNavigateToTab = addAppEventListener(APP_EVENTS.NAVIGATE_TO_TAB, onNavigateToTab);
    const disposeOpenNotes = addAppEventListener(APP_EVENTS.OPEN_NOTES, onOpenNotes);
    window.addEventListener('DSTU_NAVIGATE_TO_KNOWLEDGE_BASE', onNavigateToKnowledgeBase);
    return () => {
      currentPreview?.abort();
      offWindows?.();
      offSessions?.();
      offSpace();
      resetOrigins();
      window.removeEventListener('navigate-to-session', onNavigateToSession);
      window.removeEventListener('CHAT_V2_SET_INPUT', onSetInput);
      window.removeEventListener('CHAT_NEW_SESSION', onNewSession);
      window.removeEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', onAttachmentPreview);
      disposeContextPreview();
      disposePdfRef();
      document.removeEventListener(MEDIA_REF_OPEN_EVENT, onMediaRefOpen);
      window.removeEventListener('navigateToNote', onNavigateToNote);
      window.removeEventListener('DSTU_OPEN_NOTE', onDstuOpenNote);
      window.removeEventListener('navigateToTranslation', onNavigateToTranslation);
      window.removeEventListener('navigateToEssay', onNavigateToEssay);
      window.removeEventListener('navigateToExamSheet', onNavigateToExamSheet);
      window.removeEventListener('NAVIGATE_TO_VIEW', onNavigateToView);
      disposeSettingsNavigateTab();
      disposeNavigateToTab();
      disposeOpenNotes();
      disposeShortcutHostWatch?.();
      window.removeEventListener('DSTU_NAVIGATE_TO_KNOWLEDGE_BASE', onNavigateToKnowledgeBase);
    };
  }, []);

  if (!lazyKbScopeSessionId) return null;
  return (
    <Suspense fallback={null}>
      <LazyKbScopePickerHost initialSessionId={lazyKbScopeSessionId} />
    </Suspense>
  );
};

export default WorkbenchEventBridge;

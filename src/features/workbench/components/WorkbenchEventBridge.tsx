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
 * - context-ref:preview      → vfs 解析 sourceId 后走 CHAT_OPEN_ATTACHMENT_PREVIEW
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
import type { SelectionRefData } from '@/features/chat/context/selectionRef';
import { invoke } from '@tauri-apps/api/core';
import i18n from 'i18next';
import { APP_EVENTS, addAppEventListener, type SettingsNavigateTabDetail } from '@/events/app';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { useSettingsShellStore } from '@/stores/settingsShellStore';
import { subscribeWorkbenchHost } from '@/shared/workbenchHost';
import { appRegistry } from '../core/appRegistry';
import { workbenchBus } from '../core/workbenchBus';
import type { LaunchPlacement } from '../core/types';
import { useWindowStore } from '../core/windowStore';
import {
  isNotesWorkspaceResourceType,
  resourceTypeToAppTypeId,
} from '../apps/content/typeMap';
import { requestWorkspaceResource } from '../apps/notes/workspaceRegistry';
import { launchNewChatSession, openChatSession } from '../apps/chat/newSession';
import { CHAT_APP_TYPE_ID } from '../apps/chat/register';
import { resolvePluginViewAppTypeId } from '../apps/plugin-views/register';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { KB_SCOPE_PICKER_EVENT } from '@/components/study-space/kbScope';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { announceWorkbench } from '../hooks/useWorkbenchA11y';
import { RESOURCE_ID_PREFIX_MAP } from '@/dstu/types/path';
import { publishNotesHeadingTarget } from '@/features/notes/headingTargetBridge';
import {
  shouldWorkbenchHandleOpenNote,
  type DstuOpenNoteDetail,
} from '@/features/notes/openNoteEvent';
import {
  MEDIA_REF_OPEN_EVENT,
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

function isVfsFileBackedId(id: string): boolean {
  return id.startsWith('file_') || id.startsWith('tb_');
}

type VfsFileStatusSnapshot = {
  status?: string | null;
  deleted_at?: string | null;
  deletedAt?: string | null;
} | null | undefined;

function isFileSnapshotDeleted(file: VfsFileStatusSnapshot): boolean {
  if (file === undefined) return false;
  if (file === null) return true;
  return file.status === 'deleted' || Boolean(file.deleted_at || file.deletedAt);
}

/** 检查 VFS 文件/教材是否已被删除或不存在；同步无返回值的测试桩同步放行，异步 IPC 等待校验。 */
function checkVfsFileDeletedOrMissing(id: string): boolean | Promise<boolean> {
  if (!isVfsFileBackedId(id)) return false;
  try {
    const res = invoke<VfsFileStatusSnapshot>('vfs_get_file', { fileId: id }) as
      | VfsFileStatusSnapshot
      | Promise<VfsFileStatusSnapshot>;
    if (res && typeof (res as PromiseLike<unknown>).then === 'function') {
      return (res as Promise<VfsFileStatusSnapshot>).then(isFileSnapshotDeleted, (err) => {
        console.warn('[workbench] vfs_get_file check skipped:', err);
        return false;
      });
    }
    return isFileSnapshotDeleted(res as VfsFileStatusSnapshot);
  } catch (err) {
    console.warn('[workbench] vfs_get_file check skipped:', err);
    return false;
  }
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
): void {
  const rawResourceType = preferredType || resourceIdToResourceType(resourceId);
  const resourceType = rawResourceType === 'attachment' ? 'file' : rawResourceType;
  const typeId = resourceTypeToAppTypeId(resourceType) ?? FILE_PREVIEW_APP_TYPE_ID;
  const opensInWorkspace = isNotesWorkspaceResourceType(resourceType);
  if (opensInWorkspace) {
    void requestWorkspaceResource({ type: resourceType, id: resourceId });
  }
  workbenchBus.launch({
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

/** 与对话页右侧面板同一套重发节奏（features/chat/pages/chatPdfFocus.ts） */
const PDF_FOCUS_RETRY_DELAYS_MS = [0, 250, 800, 1600, 3000, 5000];

/**
 * 带回执重发 pdf-ref:focus，直到有阅读器确认已跳页。
 * 资源窗冷开时监听还没挂上，固定三连发（dispatchPdfFocus）会全部落空、停在第 1 页。
 */
function dispatchPdfFocusUntilHandled(sourceId: string, pageNumber: number, quote?: string): void {
  const path = sourceId.startsWith('/') ? sourceId : `/${sourceId}`;
  let handled = false;
  for (const delay of PDF_FOCUS_RETRY_DELAYS_MS) {
    window.setTimeout(() => {
      if (handled) return;
      document.dispatchEvent(
        new CustomEvent('pdf-ref:focus', {
          detail: {
            sourceId,
            pageNumber,
            quote,
            path,
            acknowledge: (ok: boolean) => {
              if (ok) handled = true;
            },
          },
        }),
      );
    }, delay);
  }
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
      const detail = (e as CustomEvent<{ sessionId?: string; syncOnly?: boolean }>).detail;
      const sessionId = detail?.sessionId;
      // 仅同步当前会话（如外部引用前确保有活动会话）：不打开 / 聚焦对话窗口
      if (!sessionId || detail?.syncOnly) return;
      workbenchBus.launch({ typeId: CHAT_APP_TYPE_ID, instanceKey: sessionId, reason: 'api' });
    };

    const onSetInput = (e: Event) => {
      const { content, handoff } = (e as CustomEvent<{ content?: string; handoff?: unknown }>).detail ?? {};
      if (!content || handoff) return;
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

    let previewGuardSeq = 0;
    const launchCheckedResource = (
      id: string,
      preferredType?: string,
      title?: string,
      placement?: LaunchPlacement,
      afterLaunch?: () => void,
    ) => {
      const check = checkVfsFileDeletedOrMissing(id);
      if (typeof check === 'boolean') {
        if (check) {
          warnDeletedFileInWorkbench();
          return;
        }
        launchResourceWindow(id, preferredType, title, placement);
        afterLaunch?.();
        return;
      }
      const seq = ++previewGuardSeq;
      void check.then((missing) => {
        if (seq !== previewGuardSeq) return;
        if (missing) {
          warnDeletedFileInWorkbench();
          return;
        }
        launchResourceWindow(id, preferredType, title, placement);
        afterLaunch?.();
      });
    };

    const onAttachmentPreview = (e: Event) => {
      const { id, type, title } = (e as CustomEvent<{ id?: string; type?: string; title?: string }>)
        .detail ?? {};
      if (!id) return;
      launchCheckedResource(id, type, title);
    };

    const onContextRefPreview = (e: Event) => {
      const { resourceId, typeId } = (e as CustomEvent<{ resourceId?: string; typeId?: string }>)
        .detail ?? {};
      if (!resourceId) return;
      void (async () => {
        try {
          const resource = await invoke<{
            sourceId?: string;
            metadata?: { title?: string; name?: string };
            data?: unknown;
          } | null>('vfs_get_resource', { resourceId });

          if (typeId === 'selection') {
            let parsed: SelectionRefData | null = null;
            try {
              const raw = resource?.data;
              parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as SelectionRefData | null;
            } catch {
              parsed = null;
            }
            const source = parsed?.source;
            if (!source?.kind || source.kind === 'message') return;
            if (!source.sourceId) return;
            if (source.kind === 'pdf') {
              const targetId = source.sourceId;
              const pageMatch = /^page:(\d+)$/.exec(source.locator ?? '');
              const quote = typeof parsed?.text === 'string' && parsed.text.trim() ? parsed.text : undefined;
              launchCheckedResource(targetId, undefined, source.title, undefined, () => {
                if (pageMatch) dispatchPdfFocusUntilHandled(targetId, Number(pageMatch[1]), quote);
              });
              return;
            }
            if (source.kind === 'mindmap' || source.kind === 'note') {
              launchResourceWindow(source.sourceId, undefined, source.title);
            }
            return;
          }

          const sourceId = resource?.sourceId;
          if (!sourceId) {
            console.warn('[workbench] context-ref:preview resource has no sourceId:', resourceId);
            announceBridgeFailure(
              i18n.t('workbench:a11y.previewFailed'),
            );
            return;
          }
          const title = resource?.metadata?.title || resource?.metadata?.name || sourceId;
          launchCheckedResource(sourceId, typeId, title);
        } catch (error) {
          console.warn('[workbench] context-ref:preview failed:', error);
          announceBridgeFailure(
            i18n.t('workbench:a11y.previewFailed'),
          );
        }
      })();
    };

    const onPdfRefOpen = (e: Event) => {
      const { sourceId, pageNumber, quote, sourceWindowId } = (e as CustomEvent<{
        sourceId?: string;
        pageNumber?: number;
        quote?: string;
        sourceWindowId?: string;
      }>).detail ?? {};
      if (!Number.isFinite(pageNumber) || (pageNumber as number) <= 0) return;
      if (!sourceId || !isKnownResourceId(sourceId)) return;
      const placement = besidePlacement(sourceWindowId);
      const openPdf = () => {
        setTimeout(() => {
          launchResourceWindow(sourceId, undefined, undefined, placement);
          dispatchPdfFocusUntilHandled(sourceId, pageNumber as number, quote);
        }, 0);
      };
      const check = checkVfsFileDeletedOrMissing(sourceId);
      if (typeof check === 'boolean') {
        if (check) {
          warnDeletedFileInWorkbench();
          return;
        }
        openPdf();
        return;
      }
      const seq = ++previewGuardSeq;
      void check.then((missing) => {
        if (seq !== previewGuardSeq) return;
        if (missing) {
          warnDeletedFileInWorkbench();
          return;
        }
        openPdf();
      });
    };

    const onMediaRefOpen = (e: Event) => {
      const { resourceId, seconds, sourceWindowId } = (e as CustomEvent<MediaRefOpenDetail>).detail ?? {};
      if (!resourceId || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        return;
      }
      launchResourceWindow(resourceId, 'file', undefined, besidePlacement(sourceWindowId));
      requestMediaFocusUntilHandled({ resourceId, seconds });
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
      if (resourceId) launchCheckedResource(resourceId);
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
        launchCheckedResource(id, detail.locator?.resourceType, detail.locator?.title);
        return;
      }
      announceBridgeFailure(i18n.t('workbench:bridge.knowledgeLocateFailed', { defaultValue: '无法定位该知识来源' }));
    };

    window.addEventListener('navigate-to-session', onNavigateToSession);
    window.addEventListener('CHAT_V2_SET_INPUT', onSetInput);
    window.addEventListener('CHAT_NEW_SESSION', onNewSession);
    window.addEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', onAttachmentPreview);
    document.addEventListener('context-ref:preview', onContextRefPreview);
    document.addEventListener('pdf-ref:open', onPdfRefOpen);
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
      window.removeEventListener('navigate-to-session', onNavigateToSession);
      window.removeEventListener('CHAT_V2_SET_INPUT', onSetInput);
      window.removeEventListener('CHAT_NEW_SESSION', onNewSession);
      window.removeEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', onAttachmentPreview);
      document.removeEventListener('context-ref:preview', onContextRefPreview);
      document.removeEventListener('pdf-ref:open', onPdfRefOpen);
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

/**
 * Learning Hub 全屏页面
 *
 * 统一的资源访达 + 应用启动器。
 *
 * 设计原则：
 * - Learning Hub 负责管理所有类型资源的文件层级
 * - 点击资源时，打开对应的“原生应用”（笔记编辑器、教材查看器、题目集识别等）
 * - 原生应用只包含编辑/查看功能，不包含自己的文件管理侧边栏
 * - 侧边栏与应用面板之间支持拖拽调整大小
 *
 * 移动端适配：
 * - ★ 三屏滑动布局：左侧应用入口 ← 中间文件视图 → 右侧应用内容
 * - 手势滑动切换三屏，支持轴向锁定防止与竖直滚动冲突
 * - 打开资源时自动切换到右侧应用视图
 *
 * ★ Wave2-B r2（P4）：标签关闭统一走 contentDirtyRegistry 异步 close gate
 * （gate 本体在 ./closeTabGate.ts）。十四入口对照表（编号沿用
 * docs/dev/wave2-B-r1-anchor-hub.md §1）：
 *
 * | #     | 入口                          | 现落点（本轮后）                                  |
 * |-------|-------------------------------|---------------------------------------------------|
 * | 1-4   | TabBar 关钮/中键/键盘/右键关闭 | onClose=closeTabWithSplit → requestCloseTab（gate）|
 * | 5     | Cmd/Ctrl+W                    | closeTabWithSplit（gate + 分屏清理，不再裸 closeTab）|
 * | 6     | Finder 工具栏 handleCloseApp   | closeTabWithSplit（同上）                          |
 * | 7     | 右键「关闭其他」               | closeOtherTabs → requestCloseTabs（脏标签逐个确认，取消后不再弹框且脏标签保留；干净标签互不拖累）|
 * | 8     | 右键「关闭右侧」               | closeTabsToRight → 同上                            |
 * | 9     | openTab LRU 淘汰（MAX_TABS）   | 脏标签跳过淘汰（不弹框、不静默丢草稿，可暂超上限） |
 * | 10    | 保活实例淘汰（Container）      | TabPanelContainer keepAlive 集合豁免脏标签         |
 * | 11    | dstu deleted/purged 事件       | 豁免 gate（实体已删，保留原直删逻辑）              |
 * | 12    | 恢复后失效校验                 | r3 P8：按稳定 resourceId 校验，仅 NOT_FOUND 删标签 |
 * | 13    | 路由切走（Page unmount）       | 无法异步拦截；对注册了 save handler 的脏标签尽力 flush |
 * | 14    | 窗口关闭（beforeunload）       | 任一脏标签 → preventDefault（补齐非笔记类型）      |
 *
 * gate 语义：dirty → 三态确认（保存并关闭 / 丢弃 / 取消）；保存失败或取消
 * 一律保留标签与草稿（fail-closed）。确认对话框复用 workbench 的
 * ContentCloseConfirmationHost（本页自行挂载一份，portal 渲染）。
 */

import { consumeIntentionalRemoval } from './dragDropRouting';
import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { type ImperativePanelHandle } from 'react-resizable-panels';
import { selectedLocation } from '@/dstu/searchLocations';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { requestLibraryPdfSearch } from '@/events/libraryPdfSearch';
import { publishNotesFindQuery } from '@/events/notesFindQuery';
import { registerOpenResourceHandler, type OpenResourceHandler } from '@/dstu/openResource';
import type { DstuNode } from '@/dstu/types';
import { createEmpty, dstu, type CreatableResourceType } from '@/dstu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { VfsErrorCode } from '@/shared/result';
import { setPendingMemoryLocate } from '@/utils/pendingMemoryLocate';
import { getMemoryConfig } from '@/api/memoryApi';
import type { ResourceListItem, ResourceType } from './types';
import { DotsThree, Gear, ChatCircle, MagnifyingGlass, Plus } from '@phosphor-icons/react';
import {
  FolderIcon,
  NoteIcon,
  ExamIcon,
  TextbookIcon,
  TranslationIcon,
  EssayIcon,
  MindmapIcon,
} from './icons';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuTrigger,
} from '@/components/ui/app-menu';
import { useDesktopShellSidebarPortal } from '@/app/shell/DesktopShellSidebarPortal';
import { useDesktopShellHeaderPortal } from '@/app/shell/DesktopShellHeaderPortal';
import { useUIStore } from '@/stores/uiStore';
import {
  useMobileHeader,
  MobileSlidingLayout,
  useMobileSubviewChromeHost,
  DEFAULT_GESTURE_IGNORE_SELECTOR,
  type ScreenPosition,
} from '@/components/layout';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { MobileBreadcrumb } from './components/MobileBreadcrumb';
import { LEARNING_HUB_MOBILE_RESET_EVENT } from '@/dev/DevMobileRecoveryFab';
import { exportResourceById } from './utils/exportResource';
import { duplicateFileCues } from './utils/duplicateFileCues';
import { useVfsContextInject, useLearningHubEvents } from './hooks';
import type {
  OpenExamEventDetail,
  OpenTranslationEventDetail,
  OpenEssayEventDetail,
  OpenNoteEventDetail,
  OpenResourceEventDetail,
  NavigateToKnowledgeEventDetail,
} from './hooks';
import { usePageMount } from '@/debug-panel/hooks/usePageLifecycle';
import { dispatchTypedEvent } from '@/events';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useViewVisibility } from '@/hooks/useViewVisibility';
import { useFinderStoreFor, FINDER_HOST_IDS } from './stores/finderStore';
import { DstuAppLauncher } from './components/DstuAppLauncher';
import { type OpenTab, type SplitViewState, MAX_TABS, createTab } from './types/tabs';
import { TabBar } from './components/TabBar';
import { TabPanelContainer } from './apps/TabPanelContainer';
import { COMMAND_EVENTS, useCommandEvents } from '@/command-palette/hooks/useCommandEvents';
import { hasContentSaveHandler, saveContentNow } from '@/shared/content/contentDirtyRegistry';
import { confirmTabClose, isTabDirty, requestCloseTabs } from './closeTabGate';
import { getCreatableFolderId } from './viewGuards';
import { getMindMapStoreForResource } from '@/features/mindmap';
import {
  clearCompanionByResource,
  clearCompanionBySurface,
  getActiveChatScope,
  recordFocusedCompanion,
  registerClassicCompanionProvider,
  setExplicitCompanionForSession,
  type VisibleCompanionEntry,
} from '@/shared/study-space/companionContext';
import {
  getQuickAccessTypeFromPath,
  getViewCapabilities,
  type QuickAccessType,
} from './learningHubContracts';

/**
 * 根据文件名推断资源类型
 */
const inferResourceTypeFromFileName = (fileName: string): ResourceType => {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  
  // 图片类型
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic', 'heif'].includes(ext)) {
    return 'image';
  }
  
  // 文档类型（PDF 等作为教材处理）
  if (['pdf'].includes(ext)) {
    return 'textbook';
  }
  
  // 文本/Markdown 作为笔记处理
  if (['md', 'txt', 'markdown'].includes(ext)) {
    return 'note';
  }
  
  // 其他文件类型
  if (['docx', 'xls', 'xlsx', 'xlsb', 'ods', 'pptx'].includes(ext)) {
    return 'file';
  }
  
  // 默认作为文件处理
  return 'file';
};

// ============================================================================
// ★ I10 修复：标签页持久化（localStorage）
// ★ P8（Wave2-B r3）：payload 版本化 + OpenTab 逐字段白名单解析 + 保存写透缓存
// ============================================================================

// 沿用 v1 存储 key（避免升级即丢历史标签）；版本号放在 payload 内。
// v1 payload 无 version 字段，v2 起写入 version=2；两者共用同一逐条
// 白名单解析（v1 数据缺字段/带脏字段时按下方策略修复或丢弃）。
const TABS_STORAGE_KEY = 'learning-hub-tabs-v1';
const TABS_STORAGE_VERSION = 2;
const DEFAULT_APP_PANEL_SIZE = 75;
const MIN_APP_PANEL_SIZE = 40;
const MAX_APP_PANEL_SIZE = 85;

interface PersistedTabsState {
  tabs: OpenTab[];
  activeTabId: string | null;
}

/** 可持久化标签的资源类型白名单（'all' 是浏览筛选值，不是可打开的资源类型） */
const PERSISTABLE_TAB_TYPES: readonly string[] = [
  'note', 'textbook', 'exam', 'translation', 'essay', 'image', 'file', 'mindmap',
];

/**
 * ★ P8-3：逐字段白名单解析一条持久化标签。策略：
 * - 整条丢弃（不可修复的键）：tabId（激活/分屏引用键）、resourceId
 *   （恢复校验与面板加载键）、type（决定面板类型路由）任一损坏即丢弃该条。
 * - 字段修复（可安全回退）：dstuPath 损坏 → 回退 `/${resourceId}`（面板
 *   加载本就只用 resourceId，恢复校验还会刷新真实 path）；title 损坏 →
 *   空串（恢复校验以 node.name 回填）；openedAt 损坏 → Date.now()（仅参与
 *   LRU 排序，防 NaN/非数值污染排序）；isPinned 非 true → 视为未固定。
 */
const parsePersistedTab = (raw: unknown): OpenTab | null => {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.tabId !== 'string' || !t.tabId) return null;
  if (typeof t.resourceId !== 'string' || !t.resourceId) return null;
  if (typeof t.type !== 'string' || !PERSISTABLE_TAB_TYPES.includes(t.type)) return null;
  return {
    tabId: t.tabId,
    type: t.type as ResourceType,
    resourceId: t.resourceId,
    dstuPath: typeof t.dstuPath === 'string' && t.dstuPath ? t.dstuPath : `/${t.resourceId}`,
    title: typeof t.title === 'string' ? t.title : '',
    openedAt: typeof t.openedAt === 'number' && Number.isFinite(t.openedAt) ? t.openedAt : Date.now(),
    isPinned: t.isPinned === true,
  };
};

let persistedTabsCache: PersistedTabsState | null = null;

/** 读取持久化的标签页状态（模块级缓存，避免 useState 初始化重复解析） */
const loadPersistedTabs = (): PersistedTabsState => {
  if (persistedTabsCache) return persistedTabsCache;
  const fallback: PersistedTabsState = { tabs: [], activeTabId: null };
  try {
    const raw = localStorage.getItem(TABS_STORAGE_KEY);
    if (!raw) {
      persistedTabsCache = fallback;
      return fallback;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      persistedTabsCache = fallback;
      return fallback;
    }
    const payload = parsed as { tabs?: unknown; activeTabId?: unknown };
    const tabs: OpenTab[] = [];
    // 去重：tabId 是 React key 与激活/分屏引用键，resourceId 是 openTab
    // 的去重不变量；损坏数据出现重复时保留先出现的一条
    const seenTabIds = new Set<string>();
    const seenResourceIds = new Set<string>();
    if (Array.isArray(payload.tabs)) {
      for (const item of payload.tabs) {
        const tab = parsePersistedTab(item);
        if (!tab) continue; // 整条损坏 → 丢弃该条，不影响其余标签
        if (seenTabIds.has(tab.tabId) || seenResourceIds.has(tab.resourceId)) continue;
        seenTabIds.add(tab.tabId);
        seenResourceIds.add(tab.resourceId);
        tabs.push(tab);
      }
    }
    const activeTabId =
      typeof payload.activeTabId === 'string' && seenTabIds.has(payload.activeTabId)
        ? payload.activeTabId
        : tabs[tabs.length - 1]?.tabId ?? null;
    persistedTabsCache = { tabs, activeTabId };
    return persistedTabsCache;
  } catch {
    // JSON 整体损坏 → 丢弃整份数据回空态，下次保存写入干净的 v2 payload
    persistedTabsCache = fallback;
    return fallback;
  }
};

// ★ P8-1：保存时同步写透模块级缓存。此前只写 localStorage，同一 renderer
// 内 Page 卸载重挂时 useState 从过期 cache 初始化，首次持久化 effect 随即
// 用旧快照覆盖回 localStorage（会话内新开的标签被回滚丢失）。
const savePersistedTabs = (tabs: OpenTab[], activeTabId: string | null) => {
  persistedTabsCache = { tabs, activeTabId };
  try {
    localStorage.setItem(
      TABS_STORAGE_KEY,
      JSON.stringify({ version: TABS_STORAGE_VERSION, tabs, activeTabId })
    );
  } catch {
    // localStorage 不可用时静默忽略（缓存已更新，同会话内 remount 恢复不受影响）
  }
};

/**
 * Learning Hub 全屏页面组件
 *
 * 从应用侧边栏进入时显示的全屏版学习资源管理器。
 * 点击资源时，在右侧打开对应的原生应用面板。
 */

export interface LearningHubPageControllerDeps {
  hasContentSaveHandler: (type: string, resourceId: string) => boolean;
  saveContentNow: (type: string, resourceId: string) => void | Promise<unknown>;
}

export function useLearningHubPageController(deps: LearningHubPageControllerDeps) {
  const { t } = useTranslation(['learningHub', 'common']);

  // ========== 页面生命周期监控 ==========
  usePageMount('learning-hub', 'LearningHubPage');

  // ========== 响应式布局 ==========
  const { isSmallScreen } = useBreakpoint();
  const desktopShellSidebarTarget = useDesktopShellSidebarPortal('learning-hub');
  const desktopShellHeaderTarget = useDesktopShellHeaderPortal('learning-hub');

  // ========== ★ 标签页状态 ==========
  // ★ I10 修复：标签页持久化——重启后恢复上次打开的标签页
  const [tabs, setTabs] = useState<OpenTab[]>(() => loadPersistedTabs().tabs);
  const [activeTabId, setActiveTabId] = useState<string | null>(() => loadPersistedTabs().activeTabId);
  const [splitView, setSplitView] = useState<SplitViewState | null>(null);
  /** 标签栏右侧的笔记页面级操作位（见 NotesChromeSlotContext） */
  const [notesChromeSlot, setNotesChromeSlot] = useState<HTMLDivElement | null>(null);

  // 派生状态
  const activeTab = tabs.find(t => t.tabId === activeTabId) ?? null;
  const hasOpenApp = tabs.length > 0;

  // 右侧应用面板折叠/展开状态与宽度记忆（与左侧访达收起联动）
  const [localSidebarCollapsed, setLocalSidebarCollapsed] = useState(false);
  const [appPanelCollapsed, setAppPanelCollapsed] = useState<boolean>(() => !hasOpenApp);
  const appPanelRef = useRef<ImperativePanelHandle>(null);
  const lastExpandedAppPanelSizeRef = useRef<number>(DEFAULT_APP_PANEL_SIZE);
  const isDraggingAppPanelRef = useRef(false);
  const isAppPanelVisible = hasOpenApp && !appPanelCollapsed;

  const handleAppPanelCollapse = useCallback(() => {
    setAppPanelCollapsed(true);
    // 右侧栏被拖压或程序折叠后，左侧资源访达恢复完整视图
    setLocalSidebarCollapsed(false);
  }, []);

  const handleAppPanelExpand = useCallback(() => {
    setAppPanelCollapsed(false);
  }, []);

  const handleAppPanelResize = useCallback((size: number) => {
    // 拖拽途中会一路经过 minSize 再触发折叠，仅在非拖拽态记录稳定宽度；
    // 拖拽结束后的稳定宽度在 handleAppPanelDragging(false) 中记录。
    if (!isDraggingAppPanelRef.current && size >= MIN_APP_PANEL_SIZE) {
      lastExpandedAppPanelSizeRef.current = Math.min(MAX_APP_PANEL_SIZE, size);
    }
  }, []);

  const handleAppPanelDragging = useCallback((isDragging: boolean) => {
    isDraggingAppPanelRef.current = isDragging;
    if (!isDragging) {
      const appPanel = appPanelRef.current;
      if (appPanel && !appPanel.isCollapsed()) {
        const currentSize = appPanel.getSize();
        if (currentSize >= MIN_APP_PANEL_SIZE) {
          lastExpandedAppPanelSizeRef.current = Math.min(MAX_APP_PANEL_SIZE, currentSize);
        }
      }
    }
  }, []);

  const expandAppPanel = useCallback(() => {
    const appPanel = appPanelRef.current;
    if (!appPanel) return;
    if (appPanel.isCollapsed()) {
      const targetSize = Math.max(
        MIN_APP_PANEL_SIZE,
        Math.min(MAX_APP_PANEL_SIZE, lastExpandedAppPanelSizeRef.current || DEFAULT_APP_PANEL_SIZE),
      );
      appPanel.expand(targetSize);
      requestAnimationFrame(() => {
        setLocalSidebarCollapsed(true);
      });
    }
    setAppPanelCollapsed(false);
  }, []);

  // ========== 标签页操作函数 ==========
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  // ★ I10 修复：标签页变化时持久化
  useEffect(() => {
    savePersistedTabs(tabs, activeTabId);
  }, [tabs, activeTabId]);

  // ★ P8-2（Wave2-B r3）：恢复后按稳定 resourceId 后台校验。
  // dstuPath 是人类可读路径，资源被移动/重命名后即过期，此前用它校验会把
  // 「已移动」误判为「已失效」而删标签（r1 §2b）。这里与 UnifiedAppPanel
  // 的加载键对齐，统一请求 `/${resourceId}`：
  // - 成功 → 标签保留，重绑最新 dstuPath/title（node.path/node.name）
  // - NOT_FOUND → 实体确认不存在，删标签
  // - 其他错误（网络/超时/内部等瞬态失败）→ 保留标签，由面板加载自行报错
  const restoredValidationDone = useRef(false);
  useEffect(() => {
    if (restoredValidationDone.current) return;
    restoredValidationDone.current = true;
    const restored = tabsRef.current;
    if (restored.length === 0) return;

    let cancelled = false;
    void (async () => {
      const invalidIds = new Set<string>();
      const rebinds = new Map<string, { dstuPath: string; title: string }>();
      for (const tab of restored) {
        const result = await dstu.get(`/${tab.resourceId}`);
        if (cancelled) return;
        if (result.ok) {
          const node = result.value;
          rebinds.set(tab.tabId, {
            dstuPath: node.path || `/${tab.resourceId}`,
            // node.name 为空时保留旧 title（避免把标签刷成空白）
            title: node.name || tab.title,
          });
        } else if (result.error.code === VfsErrorCode.NOT_FOUND) {
          invalidIds.add(tab.tabId);
        }
        // 非 NOT_FOUND 的失败不做任何处理：不能凭瞬态错误断定实体已死
      }
      if (invalidIds.size === 0 && rebinds.size === 0) return;
      setTabs(prev => {
        let changed = false;
        const next: OpenTab[] = [];
        for (const tab of prev) {
          if (invalidIds.has(tab.tabId)) {
            changed = true;
            continue;
          }
          const rebind = rebinds.get(tab.tabId);
          if (rebind && (tab.dstuPath !== rebind.dstuPath || tab.title !== rebind.title)) {
            next.push({ ...tab, ...rebind });
            changed = true;
          } else {
            next.push(tab);
          }
        }
        if (!changed) return prev;
        setActiveTabId(currentId => {
          if (currentId && next.some(t => t.tabId === currentId)) return currentId;
          return next[next.length - 1]?.tabId ?? null;
        });
        return next;
      });
    })();
    return () => { cancelled = true; };
  }, []);

  const openTab = useCallback((app: Omit<OpenTab, 'tabId' | 'openedAt'>) => {
    setTabs(prev => {
      // 1. 已存在同 resourceId 的 tab → 激活并更新 openedAt（LRU）
      const existing = prev.find(t => t.resourceId === app.resourceId);
      if (existing) {
        setActiveTabId(existing.tabId);
        if (existing.type === 'note' || existing.type === 'mindmap') {
          const scope = getActiveChatScope();
          recordFocusedCompanion({
            sessionId: scope.sessionId,
            spaceId: scope.spaceId,
            kind: existing.type,
            id: existing.resourceId,
            surfaceId: `classic-tab:${existing.tabId}`,
          });
        }
        return prev.map(t => t.tabId === existing.tabId ? { ...t, openedAt: Date.now() } : t);
      }
      // 2. 超出上限时 LRU 淘汰最旧的非固定、非活跃 tab
      // ★ P4-3：脏标签跳过淘汰——后台淘汰不弹确认框，也绝不静默丢草稿；
      // 候选全脏时放弃淘汰，允许暂时超出 MAX_TABS
      let next = [...prev];
      if (next.length >= MAX_TABS) {
        const currentActiveId = activeTabIdRef.current;
        const toEvict = [...next]
          .filter(t => !t.isPinned && t.tabId !== currentActiveId && !isTabDirty(t))
          .sort((a, b) => a.openedAt - b.openedAt)[0];
        if (toEvict) {
          next = next.filter(t => t.tabId !== toEvict.tabId);
          clearCompanionBySurface(`classic-tab:${toEvict.tabId}`);
          // ★ r6-review（关标签）：被淘汰的恰是右侧分屏 tab 时同步退出分屏，
          // 避免 splitView.rightTabId 悬空、右侧面板留下空白占位
          setSplitView(prev => (prev?.rightTabId === toEvict.tabId ? null : prev));
        }
      }
      // 3. 新建 tab
      const newTab = createTab(app);
      setActiveTabId(newTab.tabId);
      if (newTab.type === 'note' || newTab.type === 'mindmap') {
        const scope = getActiveChatScope();
        recordFocusedCompanion({
          sessionId: scope.sessionId,
          spaceId: scope.spaceId,
          kind: newTab.type,
          id: newTab.resourceId,
          surfaceId: `classic-tab:${newTab.tabId}`,
        });
      }
      return [...next, newTab];
    });
    // 右侧面板若此前被用户拖压折叠，再次打开/激活任意文件时必须重新弹开
    expandAppPanel();
  }, [expandAppPanel]);

  // ★ 2026-07-08（分屏死角修复）：选择新的活跃 tab 时避开右侧分屏 tab。
  // TabPanelContainer 左侧面板会过滤掉分屏 tab，若活跃 tab 恰好是分屏 tab，
  // 左侧面板将显示空白。避不开时退出分屏并激活该 tab。
  const splitViewRef = useRef(splitView);
  splitViewRef.current = splitView;
  const pickNextActiveTab = useCallback(
    (preferred: (OpenTab | undefined)[], remaining: OpenTab[]): string | null => {
      const splitRightId = splitViewRef.current?.rightTabId ?? null;
      const ordered = [...preferred, ...[...remaining].reverse()]
        .filter((tab): tab is OpenTab => !!tab);
      const nonSplit = ordered.find(tab => tab.tabId !== splitRightId);
      if (nonSplit) return nonSplit.tabId;
      const fallback = ordered[0];
      if (fallback) {
        setSplitView(null);
        return fallback.tabId;
      }
      return null;
    },
    []
  );

  // 无 gate 的最终提交步：仅供 requestCloseTab 调用（gate 通过后），
  // 用户可达入口一律经 closeTabWithSplit → requestCloseTab 过 gate。
  // （dstu deleted/purged 事件通道走自身 setTabs 直删，豁免 gate——实体已删。）
  const closeTab = useCallback((tabId: string) => {
    clearCompanionBySurface(`classic-tab:${tabId}`);
    setTabs(prev => {
      const idx = prev.findIndex(t => t.tabId === tabId);
      if (idx === -1) return prev;
      const closing = prev[idx];
      if (closing && (closing.type === 'note' || closing.type === 'mindmap')) {
        clearCompanionByResource(closing.type, closing.resourceId);
      }
      const next = prev.filter(t => t.tabId !== tabId);
      // 激活相邻 tab（避开分屏 tab）
      setActiveTabId(currentId => {
        if (currentId !== tabId) return currentId;
        return pickNextActiveTab([next[idx], next[idx - 1]], next);
      });
      return next;
    });
  }, [pickNextActiveTab]);

  // ★ P4-1：单标签关闭的 gate 通道（含分屏清理）。
  // pendingCloseGateRef 防止同一标签在确认框未决时重复弹框。
  const pendingCloseGateRef = useRef<Set<string>>(new Set());
  const requestCloseTab = useCallback(async (tabId: string) => {
    const tab = tabsRef.current.find(t => t.tabId === tabId);
    if (!tab || pendingCloseGateRef.current.has(tabId)) return;
    pendingCloseGateRef.current.add(tabId);
    try {
      if (!(await confirmTabClose(tab))) return; // 取消/保存失败 → 保留标签与草稿
      // gate 通过后先清分屏（关闭的是右侧分屏 tab 时退出分屏），再提交删除，
      // 避免 splitView.rightTabId 悬空（r1 §1a 入口 5/6 的现象）
      setSplitView(prev => (prev?.rightTabId === tabId ? null : prev));
      closeTab(tabId);
    } finally {
      pendingCloseGateRef.current.delete(tabId);
    }
  }, [closeTab]);

  // 所有单点关闭入口（TabBar onClose、面板 onClose、Cmd+W、Finder 关钮）的
  // 同步外壳；保持 (tabId) => void 签名
  const closeTabWithSplit = useCallback((tabId: string) => {
    void requestCloseTab(tabId);
  }, [requestCloseTab]);

  const updateTabTitle = useCallback((tabId: string, title: string) => {
    setTabs(prev => prev.map(t => t.tabId === tabId ? { ...t, title } : t));
  }, []);

  // ★ 2026-07-08：固定/取消固定标签页（isPinned 早已参与 LRU 淘汰豁免，此前缺 UI 入口）
  const togglePinTab = useCallback((tabId: string) => {
    setTabs(prev => prev.map(t => t.tabId === tabId ? { ...t, isPinned: !t.isPinned } : t));
  }, []);

  // 批量关闭的提交步：一次性删除已获准的标签，保留原活跃/分屏修正语义
  const commitCloseTabs = useCallback((tabIds: string[], preferredActiveId: string) => {
    const toClose = new Set(tabIds);
    if (toClose.size === 0) return;
    for (const id of toClose) {
      clearCompanionBySurface(`classic-tab:${id}`);
    }
    setTabs(prev => {
      for (const tab of prev) {
        if (toClose.has(tab.tabId) && (tab.type === 'note' || tab.type === 'mindmap')) {
          clearCompanionByResource(tab.type, tab.resourceId);
        }
      }
      const next = prev.filter(t => !toClose.has(t.tabId));
      if (next.length === prev.length) return prev;
      setActiveTabId(currentId => {
        const splitRightId = splitViewRef.current?.rightTabId;
        if (
          currentId &&
          currentId !== splitRightId &&
          next.some(t => t.tabId === currentId)
        ) {
          return currentId;
        }
        return pickNextActiveTab([next.find(t => t.tabId === preferredActiveId)], next);
      });
      setSplitView(prevSplit => {
        if (prevSplit?.rightTabId && next.some(t => t.tabId === prevSplit.rightTabId)) return prevSplit;
        return null;
      });
      return next;
    });
  }, [pickNextActiveTab]);

  // ★ P4-2：批量关闭走 closeTabGate.requestCloseTabs：脏标签逐个确认，
  // 用户取消（或保存失败）后不再弹后续确认（脏标签一律保留），
  // 干净标签互不拖累照常关闭
  const requestCloseTabsBatch = useCallback(async (targets: OpenTab[], preferredActiveId: string) => {
    const { approved } = await requestCloseTabs(targets);
    commitCloseTabs(approved, preferredActiveId);
  }, [commitCloseTabs]);

  // ★ 2026-07-08：批量关闭（固定标签页豁免，与 VS Code 行为一致）
  const closeOtherTabs = useCallback((tabId: string) => {
    const targets = tabsRef.current.filter(t => t.tabId !== tabId && !t.isPinned);
    void requestCloseTabsBatch(targets, tabId);
  }, [requestCloseTabsBatch]);

  const closeTabsToRight = useCallback((tabId: string) => {
    const current = tabsRef.current;
    const idx = current.findIndex(t => t.tabId === tabId);
    if (idx === -1) return;
    const targets = current.filter((t, i) => i > idx && !t.isPinned);
    void requestCloseTabsBatch(targets, tabId);
  }, [requestCloseTabsBatch]);

  // ★ 标签页切换（同时更新 openedAt 以确保 LRU 正确性）
  const switchTab = useCallback((tabId: string) => {
    // 如果点击的是右侧分屏的 tab，则退出分屏，并将其作为主视图（符合用户直觉）
    setSplitView(prev => {
      if (prev?.rightTabId === tabId) return null;
      return prev;
    });
    setActiveTabId(tabId);
    const target = tabsRef.current.find(t => t.tabId === tabId);
    if (target && (target.type === 'note' || target.type === 'mindmap')) {
      const scope = getActiveChatScope();
      recordFocusedCompanion({
        sessionId: scope.sessionId,
        spaceId: scope.spaceId,
        kind: target.type,
        id: target.resourceId,
        surfaceId: `classic-tab:${target.tabId}`,
      });
    }
    setTabs(prev => prev.map(t => t.tabId === tabId ? { ...t, openedAt: Date.now() } : t));
    expandAppPanel();
  }, [expandAppPanel]);

  // ★ 分屏操作
  const openSplitView = useCallback((tabId: string) => {
    // 只有一个 tab 时分屏会让左侧空白（左面板会过滤分屏 tab），直接忽略
    if (tabsRef.current.length < 2) return;
    // 将指定 tab 放到右侧分屏
    setSplitView({ rightTabId: tabId });
    // 如果右侧 tab 恰好是当前活跃 tab，则切换左侧到其他 tab
    // （通过 tabsRef 读取最新 tabs，保持回调引用稳定，避免 TabBar 子树随 tabs 变化重建闭包）
    setActiveTabId(currentId => {
      if (currentId === tabId) {
        // 找一个非当前 tab 作为左侧
        const other = tabsRef.current.find(t => t.tabId !== tabId);
        return other?.tabId ?? currentId;
      }
      return currentId;
    });
  }, []);

  const closeSplitView = useCallback(() => {
    setSplitView(null);
  }, []);

  // ★ 2026-07-08：标签页循环切换快捷键（对齐 VS Code / 浏览器习惯）
  // Ctrl+Tab / Ctrl+PageDown → 下一个；Ctrl+Shift+Tab / Ctrl+PageUp → 上一个。
  // 仅在 Learning Hub 视图活跃且有 ≥2 个标签页时拦截按键。
  const { isActive: isLearningHubViewActive } = useViewVisibility('learning-hub');
  const companionLiveStateRef = useRef({
    isSmallScreen,
    isLearningHubViewActive,
    isAppPanelVisible,
  });
  companionLiveStateRef.current = {
    isSmallScreen,
    isLearningHubViewActive,
    isAppPanelVisible,
  };

  useEffect(() => {
    const toVisibleEntry = (tab: OpenTab | undefined): VisibleCompanionEntry | null => {
      if (!tab || (tab.type !== 'note' && tab.type !== 'mindmap')) return null;
      if (tab.type === 'note') {
        return {
          kind: 'note',
          id: tab.resourceId,
          title: tab.title,
          surfaceId: `classic-tab:${tab.tabId}`,
          source: 'classic',
          dirty: isTabDirty(tab),
        };
      }
      const store = getMindMapStoreForResource(tab.resourceId);
      const storeState = store?.getState();
      return {
        kind: 'mindmap',
        id: tab.resourceId,
        title: storeState?.metadata?.title || tab.title,
        surfaceId: `classic-tab:${tab.tabId}`,
        source: 'classic',
        selectedNodeId: storeState?.focusedNodeId ?? storeState?.selection[0] ?? null,
        revision: storeState?.metadata?.updatedAt ?? null,
        dirty: Boolean(storeState?.isDirty || isTabDirty(tab)),
      };
    };

    const unregister = registerClassicCompanionProvider({
      isActive: () => {
        const live = companionLiveStateRef.current;
        return !live.isSmallScreen && live.isAppPanelVisible;
      },
      listVisibleCompanions: () => {
        const live = companionLiveStateRef.current;
        if (live.isSmallScreen || !live.isAppPanelVisible) return [];
        const currentTabs = tabsRef.current;
        const currentActiveId = activeTabIdRef.current;
        const splitRightId = splitViewRef.current?.rightTabId ?? null;
        const leftTab = currentTabs.find(
          (tab) => tab.tabId === currentActiveId && tab.tabId !== splitRightId,
        );
        const rightTab = splitRightId
          ? currentTabs.find((tab) => tab.tabId === splitRightId)
          : undefined;
        const visible: VisibleCompanionEntry[] = [];
        const leftEntry = toVisibleEntry(leftTab);
        if (leftEntry) visible.push(leftEntry);
        const rightEntry = toVisibleEntry(rightTab);
        if (rightEntry) visible.push(rightEntry);
        return visible;
      },
    });

    return () => {
      unregister();
      for (const tab of tabsRef.current) {
        clearCompanionBySurface(`classic-tab:${tab.tabId}`);
      }
    };
  }, []);
  useEffect(() => {
    if (!isLearningHubViewActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const isTabKey = e.key === 'Tab';
      if (!isTabKey && e.key !== 'PageDown' && e.key !== 'PageUp') return;
      const currentTabs = tabsRef.current;
      if (currentTabs.length < 2) return;
      e.preventDefault();
      const idx = currentTabs.findIndex(t => t.tabId === activeTabIdRef.current);
      const dir = e.key === 'PageUp' || (isTabKey && e.shiftKey) ? -1 : 1;
      const next = currentTabs[(idx + dir + currentTabs.length) % currentTabs.length];
      if (next) switchTab(next.tabId);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isLearningHubViewActive, switchTab]);

  // Cmd/Ctrl+W：关闭当前 activeTab（仅 learning-hub 视图活跃时）
  useEffect(() => {
    if (!isLearningHubViewActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey)
        || event.altKey
        || event.shiftKey
        || event.key.toLocaleLowerCase() !== 'w'
      ) return;
      event.preventDefault();
      const currentId = activeTabIdRef.current;
      if (!currentId) return;
      // ★ P4-5：走带 gate + 分屏清理的统一通道，不再裸 closeTab
      closeTabWithSplit(currentId);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLearningHubViewActive, closeTabWithSplit]);

  useEffect(() => {
    const unwatch = dstu.watch('*', (event) => {
      // 改名（含翻译 / 作文完成后的自动起名）：同步打开中标签的标题，
      // 否则列表已是「Transport planners were…」，标签还叫「新翻译 2」
      if (event.type === 'updated' && event.node?.id && event.node.name) {
        const { id, name } = event.node;
        setTabs(prev =>
          prev.some(tab => tab.resourceId === id && tab.title !== name)
            ? prev.map(tab => (tab.resourceId === id ? { ...tab, title: name } : tab))
            : prev,
        );
        return;
      }
      if (event.type !== 'deleted' && event.type !== 'purged') {
        return;
      }

      const affectedPath = event.path || event.oldPath;
      if (!affectedPath) return;

      const affectedResourceId = affectedPath.split('/').filter(Boolean).pop();
      if (!affectedResourceId) return;
      const wasActiveTabAffected = tabsRef.current.some(
        tab => tab.resourceId === affectedResourceId && tab.tabId === activeTabIdRef.current
      );

      setTabs(prev => {
        const next = prev.filter(tab => tab.resourceId !== affectedResourceId);
        if (next.length === prev.length) {
          return prev;
        }

        setActiveTabId(currentId => {
          if (!currentId) return currentId;
          if (next.some(tab => tab.tabId === currentId)) {
            return currentId;
          }
          return next[next.length - 1]?.tabId ?? null;
        });

        setSplitView(prevSplit => {
          if (prevSplit?.rightTabId && next.some(tab => tab.tabId === prevSplit.rightTabId)) {
            return prevSplit;
          }
          return null;
        });

        return next;
      });

      const intentional = consumeIntentionalRemoval(affectedResourceId);
      if (wasActiveTabAffected && !intentional) {
        showGlobalNotification(
          'warning',
          t('learningHub:errors.resourceDeletedOrMoved')
        );
      }
    });

    return () => {
      unwatch();
    };
  }, [t]);

  // ★ P4-6 入口 14：窗口关闭前任一打开标签 dirty → 原生确认。
  // 笔记编辑器自带 beforeunload 只覆盖 note，这里按 registry 补齐所有类型。
  useEffect(() => {
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (tabsRef.current.some(isTabDirty)) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // ★ P4-6 入口 13：路由切走（Page unmount）无法弹异步确认，对注册了
  // save handler 的脏标签尽力 flush 落盘（各编辑器自身的卸载 flush 仍是兜底；
  // 若子树 cleanup 先运行并已注销 handler，这里自然是 no-op）。
  useEffect(() => () => {
    for (const tab of tabsRef.current) {
      if (isTabDirty(tab) && deps.hasContentSaveHandler(tab.type, tab.resourceId)) {
        void deps.saveContentNow(tab.type, tab.resourceId);
      }
    }
  }, []);

  // ========== 三屏滑动布局状态（移动端） ==========
  // A-8 归一：手势/动画/返回键统一由 MobileSlidingLayout 承载，本页只管理屏幕位置状态
  const [screenPosition, setScreenPosition] = useState<ScreenPosition>('center');
  // 只有从复习打开的那一份材料需要直返。离开资料库或手动返回即消费本次来源。
  const reviewSourcePath = useRef<string | null>(null);
  const linkedNoteTrail = useRef<Array<{ fromTabId: string; toNoteId: string }>>([]);
  useEffect(() => {
    if (!isLearningHubViewActive || !isSmallScreen) {
      reviewSourcePath.current = null;
      linkedNoteTrail.current = [];
    }
  }, [isLearningHubViewActive, isSmallScreen]);
  const changeMobileScreen = useCallback((next: ScreenPosition) => {
    if (screenPosition === 'right' && next === 'center') {
      const link = linkedNoteTrail.current.pop();
      if (link && link.toNoteId === activeTab?.resourceId &&
        tabsRef.current.some(tab => tab.tabId === link.fromTabId)) {
        switchTab(link.fromTabId);
        return;
      }
    }
    if (next !== 'right') linkedNoteTrail.current = [];
    const resumeReview = screenPosition === 'right' && next === 'center'
      && reviewSourcePath.current && reviewSourcePath.current === activeTab?.dstuPath;
    reviewSourcePath.current = null;
    setScreenPosition(next);
    if (resumeReview) dispatchTypedEvent('NAVIGATE_TO_VIEW', { view: 'flashcards' });
  }, [screenPosition, activeTab?.dstuPath, activeTab?.resourceId, switchTab]);

  const [activeAppType, setActiveAppType] = useState<string>('all');
  const [tabReloadKeys, setTabReloadKeys] = useState<Record<string, number>>({});
  const [isFinderRefreshing, setIsFinderRefreshing] = useState(false);
  const [mobileHeaderMenuOpen, setMobileHeaderMenuOpen] = useState(false);
  const [mobileCreateMenuOpen, setMobileCreateMenuOpen] = useState(false);
  const [resourceMenuHost, setResourceMenuHost] = useState<HTMLDivElement | null>(null);
  const resourceMenuContext = useMemo(() => ({
    element: resourceMenuHost,
    close: () => setMobileHeaderMenuOpen(false),
  }), [resourceMenuHost]);

  // ★ 使用 finderStore 获取实际的文件夹导航状态（而非 NavigationContext）
  // finderStore 是实际控制文件列表显示的状态，NavigationContext 只是同步层
  // ★ LH-HOST：页面顶栏/抽屉必须读写与本页访达同一个宿主桶
  const useHostFinderStore = useFinderStoreFor(
    isSmallScreen ? FINDER_HOST_IDS.pageMobile : FINDER_HOST_IDS.page,
  );
  const finderCurrentPath = useHostFinderStore(state => state.currentPath);
  const finderGoUp = useHostFinderStore(state => state.goUp);
  const finderJumpToBreadcrumb = useHostFinderStore(state => state.jumpToBreadcrumb);
  const finderRefresh = useHostFinderStore(state => state.refresh);
  const finderQuickAccessNavigate = useHostFinderStore(state => state.quickAccessNavigate);
  const finderEnterFolder = useHostFinderStore(state => state.enterFolder);
  const finderSearchQuery = useHostFinderStore(state => state.searchQuery);
  const finderSetSearchQuery = useHostFinderStore(state => state.setSearchQuery);
  const finderBreadcrumbs = finderCurrentPath.breadcrumbs;
  const finderViewCapabilities = getViewCapabilities(finderCurrentPath.viewKind);

  // ★ 导航到 AI 记忆管理视图（直接打开 MemoryView，不再落入底层原始 /记忆 文件夹）
  const navigateToMemory = useCallback(async () => {
    finderQuickAccessNavigate('memory');
  }, [finderQuickAccessNavigate]);

  // ========== VFS 引用模式注入 ==========
  const { injectToChat, getReferenceTarget, canInject, isInjecting } = useVfsContextInject();

  // 函数引用，用于 useMobileHeader
  const handleInjectToChatRef = useRef<() => void>(() => {});
  const handleCloseAppRef = useRef<() => void>(() => {});
  const canInjectCurrentResourceRef = useRef<() => boolean>(() => false);
  const handleCreateAndOpenRef = useRef<(type: 'exam' | 'essay' | 'translation' | 'note' | 'mindmap') => Promise<void>>(async () => {});

  /**
   * 自带手势的内容（PDF/思维导图/富文本编辑器）内不启动三屏布局手势。
   * A8-2: 收敛到 MobileSlidingLayout 的默认豁免集（修正了原 .ds-pdf__viewer /
   * .mindmap-canvas 两个从未匹配的失效类名）。
   */
  const mobileGestureIgnoreSelector = DEFAULT_GESTURE_IGNORE_SELECTOR;

  // ========== 📱 移动端顶栏导航逻辑 ==========
  // 判断是否在子文件夹中（不在根目录）
  const isInSubfolder = finderBreadcrumbs.length > 0;

  // 面包屑导航回调
  const handleBreadcrumbNavigate = useCallback((index: number) => {
    if (index === -1) {
      // 点击根目录：返回到根目录（调用 goBack 直到根目录，或直接跳转）
      finderJumpToBreadcrumb(-1);
    } else {
      // 点击中间层级：跳转到对应层级
      finderJumpToBreadcrumb(index);
    }
  }, [finderJumpToBreadcrumb]);

  // 根目录标题
  const rootTitle = t('learningHub:title');

  // 📱 移动端顶栏修复：特殊视图（回收站/最近/收藏/类型筛选等）下 breadcrumbs 为空，
  // 之前顶栏始终显示根标题「学习资源」，用户无法得知当前所在视图。
  // 这里按当前快捷入口类型映射视图标题（与左屏 DstuAppLauncher 菜单文案一致）。
  const finderQuickAccessType = getQuickAccessTypeFromPath(finderCurrentPath);
  const [memoryRootFolderId, setMemoryRootFolderId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    getMemoryConfig()
      .then((cfg) => {
        if (!cancelled) setMemoryRootFolderId(cfg.memoryRootFolderId);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [finderCurrentPath.viewKind]);

  const isInMemoryFolder = useMemo(
    () =>
      memoryRootFolderId != null &&
      (finderCurrentPath.folderId === memoryRootFolderId ||
        finderBreadcrumbs.some((crumb) => crumb.id === memoryRootFolderId)),
    [finderBreadcrumbs, finderCurrentPath.folderId, memoryRootFolderId],
  );
  const centerViewTitle = useMemo(() => {
    const labelMap: Partial<Record<QuickAccessType, string>> = {
      desktop: t('learningHub:finder.quickAccess.desktop'),
      recent: t('learningHub:apps.recent'),
      favorites: t('learningHub:apps.favorites'),
      trash: t('learningHub:apps.trash'),
      indexStatus: t('learningHub:finder.quickAccess.indexStatus'),
      memory: t('learningHub:memory.title'),
      notes: t('learningHub:resourceType.note'),
      textbooks: t('learningHub:resourceType.textbook'),
      exams: t('learningHub:resourceType.exam'),
      essays: t('learningHub:resourceType.essay'),
      translations: t('learningHub:resourceType.translation'),
      mindmaps: t('learningHub:resourceType.mindmap'),
      images: t('learningHub:resourceType.image'),
      files: t('learningHub:resourceType.file'),
    };
    return (finderQuickAccessType && labelMap[finderQuickAccessType]) || rootTitle;
  }, [finderQuickAccessType, rootTitle, t]);

  const refreshFinder = useCallback(async () => {
    setIsFinderRefreshing(true);
    try {
      await finderRefresh();
    } finally {
      setIsFinderRefreshing(false);
    }
  }, [finderRefresh]);

  const openActiveTabSettings = useCallback(() => {
    if (!activeTab || !['translation', 'essay', 'exam'].includes(activeTab.type)) return;
    const eventName = activeTab.type === 'translation'
      ? 'translation:openSettings'
      : activeTab.type === 'essay'
        ? 'essay:openSettings'
        : 'exam:openSettings';
    dispatchTypedEvent(eventName, { targetResourceId: activeTab.resourceId });
  }, [activeTab]);

  useEffect(() => {
    setMobileHeaderMenuOpen(false);
    setMobileCreateMenuOpen(false);
  }, [screenPosition, activeTabId]);

  useEffect(() => {
    if (!isSmallScreen || (!mobileHeaderMenuOpen && !mobileCreateMenuOpen)) return;
    return registerBackHandler(() => {
      if (mobileCreateMenuOpen) {
        setMobileCreateMenuOpen(false);
        return true;
      }
      if (mobileHeaderMenuOpen) {
        setMobileHeaderMenuOpen(false);
        return true;
      }
      return false;
    }, BACK_PRIORITY.overlay);
  }, [isSmallScreen, mobileHeaderMenuOpen, mobileCreateMenuOpen]);

  useEffect(() => {
    const handleMobileReset = () => {
      setScreenPosition('center');
      void refreshFinder();
    };
    window.addEventListener(LEARNING_HUB_MOBILE_RESET_EVENT, handleMobileReset);
    return () => window.removeEventListener(LEARNING_HUB_MOBILE_RESET_EVENT, handleMobileReset);
  }, [refreshFinder]);

  const mobileHeaderRightActions = useMemo(() => {
    if (screenPosition === 'center') {
      const canSearch = finderViewCapabilities.canSearch;
      // 记忆文件夹内由 MemoryFolderBanner 承担唯一权威新建入口，避免顶栏/横幅/空态出现多个重复「新建」按钮
      const canCreate = finderViewCapabilities.canCreate && !isInMemoryFolder;
      if (!canSearch && !canCreate) {
        return undefined;
      }

      return (
        <>
          {canSearch && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={() => dispatchTypedEvent('learningHub:focus-search')}
              aria-label={t('learningHub:finder.search.title')}
              title={t('learningHub:finder.search.title')}
            >
              <MagnifyingGlass size={20} />
            </DsButton>
          )}
          {canCreate && (
            <AppMenu open={mobileCreateMenuOpen} onOpenChange={setMobileCreateMenuOpen}>
              <AppMenuTrigger asChild>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  aria-label={t('learningHub:finder.toolbar.new')}
                  title={t('learningHub:finder.toolbar.new')}
                >
                  <Plus size={20} />
                </DsButton>
              </AppMenuTrigger>
              <AppMenuContent align="end" width={196}>
                <AppMenuItem
                  icon={<FolderIcon size={16} />}
                  onClick={() => dispatchTypedEvent('learningHub:create-folder')}
                >
                  {t('learningHub:finder.toolbar.newFolder')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<NoteIcon size={16} />}
                  onClick={() => {
                    void handleCreateAndOpenRef.current('note');
                  }}
                >
                  {t('learningHub:finder.toolbar.newNote')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<NoteIcon size={16} />}
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent('learningHub:new-learning-note'));
                  }}
                >
                  {t('notes:learning.create.menu', { defaultValue: '新建学习笔记…' })}
                </AppMenuItem>
                <AppMenuItem
                  icon={<NoteIcon size={16} />}
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent('learningHub:import-markdown'));
                  }}
                >
                  {t('learningHub:finder.toolbar.importMarkdown')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<ExamIcon size={16} />}
                  onClick={() => {
                    void handleCreateAndOpenRef.current('exam');
                  }}
                >
                  {t('learningHub:finder.toolbar.newExam')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<TextbookIcon size={16} />}
                  onClick={() => {
                    window.dispatchEvent(new CustomEvent('learningHub:new-textbook'));
                  }}
                >
                  {t('learningHub:finder.toolbar.newTextbook')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<TranslationIcon size={16} />}
                  onClick={() => {
                    void handleCreateAndOpenRef.current('translation');
                  }}
                >
                  {t('learningHub:finder.toolbar.newTranslation')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<EssayIcon size={16} />}
                  onClick={() => {
                    void handleCreateAndOpenRef.current('essay');
                  }}
                >
                  {t('learningHub:finder.toolbar.newEssay')}
                </AppMenuItem>
                <AppMenuItem
                  icon={<MindmapIcon size={16} />}
                  onClick={() => {
                    void handleCreateAndOpenRef.current('mindmap');
                  }}
                >
                  {t('learningHub:finder.toolbar.newMindMap')}
                </AppMenuItem>
              </AppMenuContent>
            </AppMenu>
          )}
        </>
      );
    }

    if (screenPosition !== 'right' || !activeTab) {
      return undefined;
    }

    const supportsSettings = activeTab.type === 'translation'
      || activeTab.type === 'essay'
      || activeTab.type === 'exam';

    const injectableTypes = ['note', 'textbook', 'exam', 'translation', 'essay', 'image', 'file', 'mindmap'];
    const canShowInject = injectableTypes.includes(activeTab.type) && canInject();
    const injectButton = canShowInject ? (
      <DsButton
        variant="ghost"
        size="icon"
        onClick={() => handleInjectToChatRef.current()}
        disabled={isInjecting}
        aria-label={t('learningHub:contextMenu.referenceToChat')}
        title={t('learningHub:contextMenu.referenceToChat')}
      >
        <ChatCircle size={20} />
      </DsButton>
    ) : null;

    return (
      <>
        {injectButton}
        {(activeTab.type === 'note' || supportsSettings) && <AppMenu open={mobileHeaderMenuOpen} onOpenChange={setMobileHeaderMenuOpen}>
          <AppMenuTrigger asChild>
            <DsButton
              variant="ghost"
              size="icon"
              aria-label={t('common:more')}
              title={t('common:more')}
            >
              <DotsThree size={22} weight="bold" />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end" width={188}>
            {activeTab.type === 'note' && (
              <div ref={setResourceMenuHost} className="notes-page-actions" />
            )}
            {supportsSettings && (
              <AppMenuItem icon={<Gear size={16} />} onClick={openActiveTabSettings}>
                {t('learningHub:toolbar.settings')}
              </AppMenuItem>
            )}
          </AppMenuContent>
        </AppMenu>}
      </>
    );
  }, [
    screenPosition,
    activeTab,
    finderViewCapabilities.canSearch,
    finderViewCapabilities.canCreate,
    isInMemoryFolder,
    mobileCreateMenuOpen,
    openActiveTabSettings,
    canInject,
    isInjecting,
    mobileHeaderMenuOpen,
    t,
  ]);

  // 页内全屏内联子屏（右屏：题库导出/历史/裁剪等；中屏：移动到… FolderPicker）
  // 接管顶栏：子屏通过 useMobileSubviewChrome 推入栈，这里取栈顶并入本视图的
  // useMobileHeader 配置（保持 'learning-hub' 单一写者）。栈顶 chrome 带屏位标记
  // （screen，缺省 right），仅当前滑动屏位与之匹配时生效——滑到其他屏位后
  // 顶栏立即恢复该屏位原语义（面包屑/侧栏），子屏仍保持打开等待返回。
  const { activeSubviewChrome, subviewChromeHost } = useMobileSubviewChromeHost();
  const subviewChrome =
    activeSubviewChrome && (activeSubviewChrome.screen ?? 'right') === screenPosition
      ? activeSubviewChrome
      : null;

  const readerTitle = !subviewChrome && screenPosition === 'right' && activeTab?.title
    && ['note', 'textbook', 'file'].includes(activeTab.type)
    ? splitFilenameForMiddleEllipsis(activeTab.title) : null;

  // 移动端统一顶栏配置 - 抽屉打开时保持顶栏可见，便于一次点击关闭（避免 hidden 后点击穿透叠层）
  useMobileHeader('learning-hub', {
    title: subviewChrome
      ? subviewChrome.title
      : screenPosition === 'left'
        ? rootTitle
        : screenPosition === 'right' && activeTab
          ? (activeTab.title || t('common:untitled'))
          : undefined,
    subtitle: subviewChrome?.subtitle,
    titleNode: !subviewChrome && screenPosition === 'center' ? (
      <MobileBreadcrumb
        rootTitle={centerViewTitle}
        breadcrumbs={finderBreadcrumbs}
        onNavigate={handleBreadcrumbNavigate}
      />
    ) : readerTitle && activeTab ? (
      <h1 title={activeTab.title} aria-label={activeTab.title}
        className="flex min-w-0 max-w-full items-baseline text-md font-semibold text-[color:var(--shell-navigation-foreground)]">
        <span className="min-w-0 truncate">{readerTitle.head}</span>
        <span className="shrink-0 whitespace-pre">{readerTitle.tail}</span>
      </h1>
    ) : undefined,
    showMenu: !subviewChrome && screenPosition !== 'right' && !(screenPosition === 'center' && isInSubfolder),
    onMenuClick: subviewChrome
      ? subviewChrome.onBack
      : screenPosition === 'right'
        ? () => changeMobileScreen('center')
        : screenPosition === 'center' && isInSubfolder
          ? () => finderGoUp()
          : screenPosition === 'left'
            ? () => setScreenPosition('center')
            : () => setScreenPosition('left'),
    showBackArrow: !!subviewChrome || screenPosition === 'right' || (screenPosition === 'center' && isInSubfolder),
    rightActions: subviewChrome ? subviewChrome.rightActions : mobileHeaderRightActions,
  }, [screenPosition, activeTab, t, isInSubfolder, finderBreadcrumbs, finderGoUp, rootTitle, centerViewTitle, handleBreadcrumbNavigate, mobileHeaderRightActions, subviewChrome, changeMobileScreen]);

  // 📱 Android 返回键接入目录层级后退（契约第 4 条）：
  // 中间屏且在子文件夹时，返回键先执行 goUp（与顶栏返回箭头同语义），
  // 而不是直接落到应用级视图历史导致跳出 Learning Hub。
  // 左屏/右屏收回由 MobileSlidingLayout 的 overlay 级 handler 处理（优先级更高）。
  const backNavStateRef = useRef({ active: false, canGoUp: false, goUp: finderGoUp });
  backNavStateRef.current = {
    active: isLearningHubViewActive && screenPosition === 'center',
    canGoUp: isInSubfolder,
    goUp: finderGoUp,
  };
  useEffect(() => {
    if (!isSmallScreen) return;
    return registerBackHandler(() => {
      const { active, canGoUp, goUp } = backNavStateRef.current;
      if (!active || !canGoUp) return false;
      goUp();
      return true;
    }, BACK_PRIORITY.view);
  }, [isSmallScreen]);

  // ========== 侧边栏收缩状态 ==========
  const globalLeftPanelCollapsed = useUIStore((state) => state.leftPanelCollapsed);
  const sidebarCollapsed = globalLeftPanelCollapsed || localSidebarCollapsed;

  // ★ 当 Topbar 按钮将 globalLeftPanelCollapsed 切换为 false（展开）时，
  // 同步重置 localSidebarCollapsed，否则 OR 条件会导致侧边栏无法展开
  useEffect(() => {
    if (!globalLeftPanelCollapsed) {
      setLocalSidebarCollapsed(false);
    }
  }, [globalLeftPanelCollapsed]);

  const handleSidebarCollapsedChange = useCallback((collapsed: boolean) => {
    setLocalSidebarCollapsed(collapsed);
    if (!collapsed && globalLeftPanelCollapsed) {
      useUIStore.getState().setLeftPanelCollapsed(false);
    }
  }, [globalLeftPanelCollapsed]);

  // 侧边栏面板引用
  const sidebarPanelRef = useRef<ImperativePanelHandle>(null);

  // ========== 注册 OpenResourceHandler（供 DSTU openResource 使用） ==========
  useEffect(() => {
    const handler: OpenResourceHandler = {
      openInPanel: (path, node, mode) => {
        openTab({
          type: node.type as ResourceType,
          resourceId: node.id,
          title: node.name,
          dstuPath: path,
        });
        const location = selectedLocation(node);
        if (node.type === 'note' && node.metadata?.matchSource !== 'index' && typeof node.metadata?.snippetQuery === 'string') {
          publishNotesFindQuery({
            noteId: node.id, query: node.metadata.snippetQuery, readFirst: isSmallScreen,
            ...(location?.kind === 'note' && { match: location.match }),
          });
        } else if (node.type === 'textbook' || node.type === 'file') {
          requestLibraryPdfSearch('learning-hub', node.id, location?.kind === 'pdf' ? location : undefined);
        }
        if (isSmallScreen) {
          setScreenPosition('right');
        }
      },
      openInPage: (path, node, mode) => {
        handler.openInPanel(path, node, mode);
      },
      openInFullscreen: (path, node, mode) => {
        handler.openInPanel(path, node, mode);
      },
      openInModal: (path, node, mode) => {
        handler.openInPanel(path, node, mode);
      },
    };

    // 🔧 P0-28 修复：使用命名空间注册，避免覆盖其他处理器
    const unregister = registerOpenResourceHandler(handler, 'learning-hub');
    return unregister;
  }, [isSmallScreen, openTab]);

  // ========== 统一事件监听（使用 useLearningHubEvents hook） ==========
  // 定义事件处理回调
  const handleOpenExamEvent = useCallback((detail: OpenExamEventDetail) => {
    const { sessionId } = detail;
    if (!sessionId) return;

    openTab({
      type: 'exam',
      resourceId: sessionId,
      title: t('learningHub:examSheet'),
      dstuPath: `/${sessionId}`,
    });
    if (isSmallScreen) {
      setScreenPosition('right');
    }
  }, [t, isSmallScreen, openTab]);

  const handleOpenTranslationEvent = useCallback((detail: OpenTranslationEventDetail) => {
    const { translationId, title } = detail;
    if (!translationId) return;

    openTab({
      type: 'translation',
      resourceId: translationId,
      title: title || t('learningHub:translation'),
      dstuPath: `/${translationId}`,
    });

    if (isSmallScreen) {
      setScreenPosition('right');
    }
  }, [t, isSmallScreen, openTab]);

  const handleOpenEssayEvent = useCallback((detail: OpenEssayEventDetail) => {
    const { essayId, title } = detail;
    if (!essayId) return;

    openTab({
      type: 'essay',
      resourceId: essayId,
      title: title || t('learningHub:essay'),
      dstuPath: `/${essayId}`,
    });

    if (isSmallScreen) {
      setScreenPosition('right');
    }
  }, [t, isSmallScreen, openTab]);

  const handleOpenNoteEvent = useCallback((detail: OpenNoteEventDetail) => {
    const { noteId } = detail;
    if (!noteId) return;
    if (isSmallScreen && screenPosition === 'right' && activeTab?.type === 'note' && detail.source === 'wikilink') {
      if (activeTab.resourceId !== noteId) {
        linkedNoteTrail.current.push({ fromTabId: activeTab.tabId, toNoteId: noteId });
      }
    } else {
      linkedNoteTrail.current = [];
      reviewSourcePath.current = isSmallScreen && detail.source === 'flashcards-review' ? `/${noteId}` : null;
    }

    openTab({
      type: 'note',
      resourceId: noteId,
      title: t('learningHub:note'),
      dstuPath: `/${noteId}`,
    });

    if (isSmallScreen) {
      setScreenPosition('right');
    }
  }, [t, isSmallScreen, openTab, screenPosition, activeTab]);

  const handleOpenResourceEvent = useCallback(async (detail: OpenResourceEventDetail) => {
    const { dstuPath } = detail;
    if (!dstuPath) return;
    linkedNoteTrail.current = [];
    reviewSourcePath.current = isSmallScreen && detail.returnTo === 'flashcards' ? dstuPath : null;

    debugLog.log('[LearningHubPage] learningHubOpenResource:', dstuPath);

    try {
      // 动态导入以避免循环依赖
      const { openResource } = await import('@/dstu/openResource');
      const result = await openResource(dstuPath, { mode: 'view', targetView: 'learning-hub' });
      if (!result.ok) {
        debugLog.error('[LearningHubPage] Open resource failed:', result.error.toUserMessage());
        showGlobalNotification('error', t('learningHub:errors.openResourceFailed'));
      }
    } catch (err: unknown) {
      debugLog.error('[LearningHubPage] Open resource error:', err);
      showGlobalNotification('error', t('learningHub:errors.openResourceFailed'));
    }
  }, [t, isSmallScreen]);

  const handleNavigateToKnowledgeEvent = useCallback(async (detail: NavigateToKnowledgeEventDetail) => {
    const { preferTab, locator } = detail;

    // 根据 preferTab 导航到对应视图
    if (preferTab === 'memory') {
      // 用户记忆视图
      await navigateToMemory();
      const memoryId = locator?.sourceId || locator?.resourceId;
      if (memoryId) {
        setPendingMemoryLocate(memoryId);
      }
      // 移动端：切换到中间视图显示内容
      if (isSmallScreen) {
        setScreenPosition('center');
      }
    } else if (locator && (locator.sourceId || locator.resourceId || locator.path)) {
      // ★ 2026-01-22: 处理 VFS 资源 ID (res_xxx)，需要查询正确的 DSTU 资源 ID
      let finalDocumentId = locator.sourceId || locator.resourceId || '';

      if (!finalDocumentId && locator.path) {
        finalDocumentId = locator.path.replace(/^\//, '');
      }

      if (finalDocumentId.startsWith('res_')) {
        try {
          // 通过 VFS API 查询资源的 source_id
          const { invoke } = await import('@tauri-apps/api/core');
          const resource = await invoke<{ sourceId?: string } | null>('vfs_get_resource', { resourceId: finalDocumentId });
          if (resource?.sourceId) {
            finalDocumentId = resource.sourceId;
            debugLog.log('[LearningHub] Resolved VFS resource ID:', locator.resourceId, '→', finalDocumentId);
          } else {
            debugLog.warn('[LearningHub] VFS resource has no sourceId:', locator.resourceId);
            showGlobalNotification('error', t('learningHub:errors.resourceNotFound'));
            return;
          }
        } catch (error: unknown) {
          debugLog.error('[LearningHub] Failed to resolve VFS resource:', error);
          showGlobalNotification('error', t('learningHub:errors.resourceNotFound'));
          return;
        }
      }

      if (!finalDocumentId) {
        showGlobalNotification('error', t('learningHub:errors.resourceNotFound'));
        return;
      }

      const verifyResult = await dstu.get(`/${finalDocumentId}`);
      if (!verifyResult.ok || !verifyResult.value) {
        showGlobalNotification('error', t('learningHub:errors.resourceNotFound'));
        return;
      }

      // RAG 文档 - 直接打开文档预览器
      // 优先使用后端返回的 resourceType，回退到从文件名推断
      const appType = (locator.resourceType as ResourceType) || inferResourceTypeFromFileName(locator.title || '');
      openTab({
        type: appType,
        resourceId: finalDocumentId,
        title: locator.title || t('learningHub:document'),
        dstuPath: `/${finalDocumentId}`,
      });
      if (isSmallScreen) {
        setScreenPosition('right');
      }
    } else {
      navigateToMemory();
      if (isSmallScreen) {
        setScreenPosition('center');
      }
    }
  }, [navigateToMemory, isSmallScreen, t, openTab]);

  // ========== 打开应用（从 ResourceListItem） ==========
  const handleOpenApp = useCallback((item: ResourceListItem) => {
    openTab({
      type: item.type,
      resourceId: item.id,
      title: item.title,
      dstuPath: item.path || `/${item.id}`,
    });
    if (item.type === 'note' && item.snippetQuery) {
      publishNotesFindQuery({
        noteId: item.id, query: item.snippetQuery, readFirst: isSmallScreen,
        ...(item.searchLocation?.kind === 'note' && { match: item.searchLocation.match }),
      });
    } else if (item.type === 'textbook' || item.type === 'file') {
      const target = item.searchLocation;
      requestLibraryPdfSearch('learning-hub', item.id, target?.kind === 'pdf' ? target : undefined);
    }
    if (isSmallScreen) {
      setScreenPosition('right');
    }
  }, [isSmallScreen, openTab]);

  // ========== 关闭应用（关闭当前活跃标签页） ==========
  const handleCloseApp = useCallback(() => {
    if (activeTabId) {
      // ★ P4-5：Finder 关钮与 Cmd+W 同通道（gate + 分屏清理），不再裸 closeTab
      closeTabWithSplit(activeTabId);
    }
    // 当所有 tab 关闭后展开侧边栏（由 useEffect[tabs.length] 处理）
  }, [activeTabId, closeTabWithSplit]);

  // ========== 快捷创建并打开资源 ==========
  const handleCreateAndOpen = useCallback(async (type: 'exam' | 'essay' | 'translation' | 'note' | 'mindmap') => {
    if (!finderViewCapabilities.canCreate) {
      showGlobalNotification('warning', t('learningHub:errors.createNotAllowed'));
      return;
    }

    // 获取当前文件夹 ID
    const currentFolderId = getCreatableFolderId(finderCurrentPath);

    // 调用 createEmpty 创建新资源
    const result = await createEmpty({
      type: type as CreatableResourceType,
      folderId: currentFolderId,
    });

    if (result.ok) {
      const newNode = result.value;
      // 刷新文件列表
      finderRefresh();
      openTab({
        type: type,
        resourceId: newNode.id,
        title: newNode.name,
        dstuPath: newNode.path || `/${newNode.id}`,
      });
      if (isSmallScreen) {
        setScreenPosition('right');
      }
      showGlobalNotification('success', t('learningHub:quickCreate.success'));
    } else {
      showGlobalNotification('error', result.error.toUserMessage());
    }
  }, [finderCurrentPath, finderRefresh, finderViewCapabilities.canCreate, isSmallScreen, t, openTab]);

  // ========== 笔记命令兼容层（NotesHome 已下线） ==========
  useCommandEvents(
    {
      [COMMAND_EVENTS.NOTES_CREATE_NEW]: () => {
        void handleCreateAndOpen('note');
      },
      [COMMAND_EVENTS.NOTES_CREATE_FOLDER]: () => {
        dispatchTypedEvent('learningHub:create-folder');
      },
      [COMMAND_EVENTS.NOTES_FOCUS_SEARCH]: () => {
        dispatchTypedEvent('learningHub:focus-search');
      },
      [COMMAND_EVENTS.NOTES_TOGGLE_SIDEBAR]: () => {
        handleSidebarCollapsedChange(!sidebarCollapsed);
      },
      [COMMAND_EVENTS.NOTES_EXPORT_CURRENT]: () => {
        // ★ 2026-07-08：接通命令面板导出——复用侧栏右键菜单的导出实现
        const current = tabsRef.current.find(tab => tab.tabId === activeTabIdRef.current);
        if (!current) {
          showGlobalNotification(
            'info',
            t('notes:export.no_active_resource')
          );
          return;
        }
        void exportResourceById(current.resourceId, t);
      },
      // bulk export 未接入：遗留事件降级为「导出当前」，避免只弹空提示
      [COMMAND_EVENTS.NOTES_EXPORT_ALL]: () => {
        const current = tabsRef.current.find(tab => tab.tabId === activeTabIdRef.current);
        if (!current) {
          showGlobalNotification(
            'info',
            t(
              'notes:export.not_available_all'
            )
          );
          return;
        }
        showGlobalNotification(
          'info',
          t(
            'notes:export.fallback_current'
          )
        );
        void exportResourceById(current.resourceId, t);
      },
    },
    true
  );

  // ========== 添加到对话（引用模式） ==========
  const handleInjectToChat = useCallback(async () => {
    if (!activeTab) return;
    
    const typeMapping: Partial<Record<ResourceType, Parameters<typeof injectToChat>[0]['sourceType']>> = {
      note: 'note', textbook: 'textbook', exam: 'exam', translation: 'translation',
      essay: 'essay', image: 'image', file: 'file', mindmap: 'mindmap',
    };
    const sourceType = typeMapping[activeTab.type];
    if (!sourceType) {
      debugLog.warn('[LearningHubPage] Unsupported resource type for injection:', activeTab.type);
      return;
    }
    
    const scope = getReferenceTarget();
    if (!scope) {
      showGlobalNotification('warning', t('notes:reference.no_active_session'));
      return;
    }
    let title = activeTab.title;
    if (sourceType === 'note') {
      const id = activeTab.resourceId;
      if (hasContentSaveHandler('note', id) && !(await saveContentNow('note', id))) {
        showGlobalNotification('error', t('notes:host.save_before_attach'));
        return;
      }
      const saved = await dstu.get('/' + id);
      if (!saved.ok) {
        showGlobalNotification('error', saved.error.toUserMessage());
        return;
      }
      title = saved.value.name;
    }

    const fileCue = sourceType === 'file' || sourceType === 'textbook'
      ? duplicateFileCues(useHostFinderStore.getState().items).get(activeTab.resourceId)
      : undefined;
    const result = await injectToChat({
      sessionId: scope.sessionId,
      sourceId: activeTab.resourceId,
      fileCue,
      sourceType,
      name: title || t('common:untitled'),
      metadata: { title },
    });
    if (result.success && (activeTab.type === 'note' || activeTab.type === 'mindmap')) {
      const store = activeTab.type === 'mindmap' ? getMindMapStoreForResource(activeTab.resourceId) : null;
      const storeState = store?.getState();
      setExplicitCompanionForSession(
        scope.sessionId,
        {
          kind: activeTab.type,
          id: activeTab.resourceId,
          ...(activeTab.type === 'mindmap'
            ? {
                selectedNodeId: storeState?.focusedNodeId ?? storeState?.selection[0] ?? null,
                revision: storeState?.metadata?.updatedAt ?? null,
                dirty: Boolean(storeState?.isDirty || isTabDirty(activeTab)),
              }
            : {
                dirty: isTabDirty(activeTab),
              }),
        },
        {
          spaceId: scope.spaceId,
          title: title || undefined,
          surfaceId: `classic-tab:${activeTab.tabId}`,
          allowSinglePaneDetached: isSmallScreen,
        },
      );
    }
  }, [activeTab, getReferenceTarget, injectToChat, isSmallScreen, t, useHostFinderStore]);

  const canInjectCurrentResource = useCallback(() => {
    if (!activeTab) return false;
    // ★ 2026-07-08：与 handleInjectToChat 的 typeMapping 及侧栏批量注入保持一致。
    // 注入管线（getResourceRefsV2 / resourceStoreApi / vfsMimeTypes）本就支持
    // image/file/mindmap，旧白名单只放行 5 类属遗漏。
    const supportedTypes: ResourceType[] = [
      'note', 'textbook', 'exam', 'translation', 'essay', 'image', 'file', 'mindmap',
    ];
    return supportedTypes.includes(activeTab.type);
  }, [activeTab]);

  // 更新 ref 引用以便 useMobileHeader 中调用
  handleInjectToChatRef.current = handleInjectToChat;
  handleCloseAppRef.current = handleCloseApp;
  canInjectCurrentResourceRef.current = canInjectCurrentResource;
  handleCreateAndOpenRef.current = handleCreateAndOpen;

  // ★ 当标签页打开/全部关闭或从窄屏切回桌面端时同步面板展开/折叠
  // ★ 2026-07-08：只在「无 tab ↔ 有 tab」状态切换时执行。
  // 之前依赖 tabs.length，关闭多个 tab 中的一个也会重新折叠用户手动展开的侧栏。
  const prevHadTabsRef = useRef<boolean | null>(null);
  useEffect(() => {
    const hasTabs = tabs.length > 0;

    if (isSmallScreen) {
      // 移动端未挂载桌面 PanelGroup，重置桌面同步标记，确保切回桌面时重新对齐面板状态
      prevHadTabsRef.current = null;
      if (!hasTabs) {
        setLocalSidebarCollapsed(false);
        setScreenPosition('center');
      }
      return;
    }

    if (prevHadTabsRef.current === hasTabs) return;
    prevHadTabsRef.current = hasTabs;

    const appPanel = appPanelRef.current;

    if (hasTabs) {
      if (appPanel) {
        expandAppPanel();
        requestAnimationFrame(() => {
          setLocalSidebarCollapsed(true);
        });
      }
    } else {
      if (appPanel) {
        appPanel.collapse();
      }
      setAppPanelCollapsed(true);
      setLocalSidebarCollapsed(false);
    }
  }, [tabs.length, isSmallScreen, expandAppPanel]);

  // 注册时会同步重放挂起的打开请求。放在空标签页初始化之后，避免移动端又被切回资料库。
  useLearningHubEvents({
    onOpenExam: handleOpenExamEvent,
    onOpenTranslation: handleOpenTranslationEvent,
    onOpenEssay: handleOpenEssayEvent,
    onOpenNote: handleOpenNoteEvent,
    onOpenResource: handleOpenResourceEvent,
    onCommandOpenTranslate: () => handleCreateAndOpen('translation'),
    onCommandOpenEssayGrading: () => handleCreateAndOpen('essay'),
    onNavigateToKnowledge: handleNavigateToKnowledgeEvent,
  });

  // ========== 移动端：三屏滑动布局 ==========
  // A-8 归一：复用 MobileSlidingLayout，统一获得轴向锁定、横向滚动/选区让行（C-9）、
  // Android 返回键收回（A-5）与抽屉底部应用导航

  return { activeAppType, activeSubviewChrome, activeTab, activeTabId, activeTabIdRef, appPanelCollapsed, appPanelRef, backNavStateRef, canInject, canInjectCurrentResource, canInjectCurrentResourceRef, centerViewTitle, closeOtherTabs, closeSplitView, closeTab, closeTabWithSplit, closeTabsToRight, commitCloseTabs, desktopShellHeaderTarget, desktopShellSidebarTarget, expandAppPanel, finderBreadcrumbs, finderCurrentPath, finderEnterFolder, finderGoUp, finderJumpToBreadcrumb, finderQuickAccessNavigate, finderQuickAccessType, finderRefresh, finderSearchQuery, finderSetSearchQuery, finderViewCapabilities, globalLeftPanelCollapsed, handleAppPanelCollapse, handleAppPanelDragging, handleAppPanelExpand, handleAppPanelResize, handleBreadcrumbNavigate, handleCloseApp, handleCloseAppRef, handleCreateAndOpen, handleInjectToChat, handleInjectToChatRef, handleNavigateToKnowledgeEvent, handleOpenApp, handleOpenEssayEvent, handleOpenExamEvent, handleOpenNoteEvent, handleOpenResourceEvent, handleOpenTranslationEvent, handleSidebarCollapsedChange, hasOpenApp, injectToChat, isAppPanelVisible, isFinderRefreshing, isInSubfolder, isInjecting, isLearningHubViewActive, isSmallScreen, localSidebarCollapsed, mobileGestureIgnoreSelector, mobileHeaderMenuOpen, mobileHeaderRightActions, navigateToMemory, notesChromeSlot, openActiveTabSettings, openSplitView, openTab, pendingCloseGateRef, pickNextActiveTab, prevHadTabsRef, refreshFinder, requestCloseTab, requestCloseTabsBatch, resourceMenuContext, resourceMenuHost, restoredValidationDone, rootTitle, screenPosition, setActiveAppType, setActiveTabId, setIsFinderRefreshing, setLocalSidebarCollapsed, setMobileHeaderMenuOpen, setNotesChromeSlot, setResourceMenuHost, setScreenPosition: changeMobileScreen, setSplitView, setTabReloadKeys, setTabs, sidebarCollapsed, sidebarPanelRef, splitView, splitViewRef, subviewChrome, subviewChromeHost, switchTab, t, tabReloadKeys, tabs, tabsRef, togglePinTab, updateTabTitle, useHostFinderStore };
}

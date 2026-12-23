import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './init';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import { ArrowClockwise, DotsThree, FileText, TreeStructure, WarningCircle } from '@phosphor-icons/react';
import {
  createMindMapStore,
  MindMapStoreContext,
  registerMindMapStore,
  useMindMapStore,
  useMindMapStoreApi,
  type MindMapStoreApi,
} from './store';
import { MindMapActiveContext } from './MindMapActiveContext';
import { MindMapErrorBoundary } from './MindMapErrorBoundary';
import { getMindMapViewController, registerMindMapViewController } from './viewController';
import { dstu } from '@/dstu';
import {
  exportToFreemindFile,
  exportToImage,
  exportToJson,
  exportToMarkdown,
  exportToMermaidFile,
  exportToOpml,
  exportToPlainText,
  exportToPureVectorSvgFile,
  exportToXmindFile,
} from './utils/exporters';
import {
  createXmindImportReport,
  getMindMapImportDialogFilters,
  importFromFile,
  importFromMmapZip,
  importFromXmindZip,
  importMindMap,
  MINDMAP_SUPPORTED_IMPORT_EXTENSIONS,
} from './utils/importers';
import { fileManager } from '@/utils/fileManager';
import { getErrorMessage } from '@/utils/errorUtils';
import { TauriAPI } from '@/utils/tauriApi';
import { cn } from '@/utils/cn';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { useMobileHeader, useMobileSubviewChrome } from '@/components/layout';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { OutlineView, type OutlineViewHandle } from './views/OutlineView';
import { MindMapView, type MindMapViewHandle } from './views/MindMapView';
import { MindMapStagingTray } from './components/mindmap/MindMapStagingTray';
import { MindMapToolbar, type MindMapToolbarPanel } from './components/shell/MindMapToolbar';
import { LargePngDialog, type LargePngDialogHandle } from './components/shell/LargePngDialog';
import {
  MindMapFormatDock,
  MindMapSearchBanner,
  MindMapStatusBanners,
  type MindMapImportReportBannerData,
} from './components/shell/MindMapStatusBanners';
import { MindMapMobileSubviews, type MindMapMobileOverlay } from './components/shell/MindMapMobileSubviews';
import { MindMapPresentationHud } from './components/shell/MindMapPresentationBar';
import { dispatchMindMapAiAction, type MindMapAiAction } from './components/shell/dispatchMindMapAiAction';
import { useMindMapClipboard } from './hooks/useMindMapClipboard';
import { useMindMapTheme } from './hooks/useMindMapTheme';
import { StyleRegistry } from './registry/StyleRegistry';
import { useMindMapExcerptBridge } from './hooks/useMindMapExcerptBridge';
import { useMindMapHandoutSync } from './hooks/useMindMapHandoutSync';
import {
  DS_MINDMAP_FLASHCARD_PROJECTED_EVENT,
  loadMindMapMasterySummary,
  type MindMapNodeMasteryStatus,
} from './interop/mindmapCardProjection';
import { addTypedEventListener } from '@/events';
import {
  FLASHCARDS_CHANGED_EVENT,
  FSRS_STATS_REFRESH_EVENT,
  subscribeFlashcardsDueRefresh,
} from '@/events/flashcards';
import { useOptionalUiKernel } from '@/ui-kernel/react';
import { captureOutlineResumePoint, prepareOutlineResume, type OutlineResumePoint } from './utils/viewContinuity';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useMindMapPreferences } from './utils/mindmapPreferences';
import { useCoarsePointer, useMobileScreen } from './hooks/useCoarsePointer';
import { getCachedNodeIndex } from './store/mindmapStoreHelpers';
import type { MindMapDocument, MindMapNode } from './types';
import './styles/mindmap.css';

const EMPTY_MASTERY_STATUS: Record<string, MindMapNodeMasteryStatus> = {};
const EMPTY_FIRST_LEVEL_BRANCH_IDS: readonly string[] = [];
const MINDMAP_IMPORT_ACCEPT = MINDMAP_SUPPORTED_IMPORT_EXTENSIONS.map((ext) => `.${ext}`).join(',');

function isNativeFileDialogAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as Record<string, unknown>;
  return Boolean(win.__TAURI_INTERNALS__ || win.__TAURI_IPC__);
}

const MindMapClipboardEffects: React.FC = () => {
  useMindMapClipboard();
  return null;
};

/** 隔离 isDirty / isSaving 订阅，仅向宿主工作区标签页同步保存态 */
const MindMapSaveStateReporter: React.FC<{
  onSaveStateChange?: (state: 'saved' | 'saving' | 'dirty') => void;
}> = ({ onSaveStateChange }) => {
  const isDirty = useMindMapStore((s) => s.isDirty);
  const isSaving = useMindMapStore((s) => s.isSaving);
  useEffect(() => {
    onSaveStateChange?.(isSaving ? 'saving' : isDirty ? 'dirty' : 'saved');
  }, [isDirty, isSaving, onSaveStateChange]);
  return null;
};

const isInsideSearchBar = (el: Element | null): boolean => Boolean(el?.closest('.mm-search-popover'));

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
  return Boolean(el.closest('[contenteditable="true"], [data-node-editing="true"]'));
}

/**
 * 判断焦点或事件目标是否处于节点/备注/关联线/总结框内联编辑态（排除搜索框）。
 * 编辑态按 Escape 必须让位于内联编辑器取消编辑，不得误退演示或关闭侧栏面板。
 */
function isInlineMindMapEditorActive(target: EventTarget | null): boolean {
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  if (isEditableElement(activeEl) && !isInsideSearchBar(activeEl)) return true;
  const targetEl = target instanceof Element ? target : null;
  return isEditableElement(targetEl) && !isInsideSearchBar(targetEl);
}

const TRANSIENT_OVERLAY_SELECTOR = [
  '[role="menu"][data-state="open"]',
  '[data-testid="mm-context-menu"]:not([data-state="closed"])',
  '[data-testid="mm-image-lightbox"]',
  '.mm-format-popover[data-state="open"]',
  '.mm-dragging',
].join(', ');

/** 判断页面上是否存在更高优先级的瞬态浮层（右键菜单 / 下拉菜单 / 格式条 Popover / 图片灯箱） */
function hasOpenTransientOverlay(container: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const overlays = document.querySelectorAll(TRANSIENT_OVERLAY_SELECTOR);
  for (const el of overlays) {
    if (!container || !el.contains(container)) return true;
  }
  return false;
}

const TEXT_EXPORT_SPECS: Record<
  string,
  { serialize: (doc: MindMapDocument) => string; ext: string; filterExt: string; filterKey: string; dialogKey: string }
> = {
  opml: { serialize: exportToOpml, ext: '.opml', filterExt: 'opml', filterKey: 'mindmap:export.filterOpml', dialogKey: 'mindmap:export.dialogExportOpml' },
  markdown: { serialize: exportToMarkdown, ext: '.md', filterExt: 'md', filterKey: 'mindmap:export.filterMarkdown', dialogKey: 'mindmap:export.dialogExportMarkdown' },
  json: { serialize: exportToJson, ext: '.json', filterExt: 'json', filterKey: 'mindmap:export.filterJson', dialogKey: 'mindmap:export.dialogExportJson' },
  text: { serialize: exportToPlainText, ext: '.txt', filterExt: 'txt', filterKey: 'mindmap:export.filterText', dialogKey: 'mindmap:export.dialogExportText' },
};

type CountableTree = { children?: CountableTree[] };
const countTreeNodes = (node: CountableTree): number =>
  1 + (node.children ?? []).reduce((sum, child) => sum + countTreeNodes(child), 0);

function waitForCanvasNodes(
  containerRef: React.RefObject<HTMLDivElement | null>,
  isCurrent: () => boolean,
): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const poll = () => {
      if (!isCurrent()) return resolve(false);
      if (containerRef.current?.querySelector('.react-flow__node')) {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
        return;
      }
      if (Date.now() - start > 3000) return resolve(false);
      requestAnimationFrame(poll);
    };
    poll();
  });
}

/** 宿主可通过 ref 调用的命令（Notes 关闭标签「丢弃修改」等场景） */
export interface MindMapContentViewHandle {
  discardDraft: () => void;
  switchView: (view: 'outline' | 'mindmap') => void;
}

interface MindMapContentViewProps {
  resourceId?: string;
  storeInstanceId?: string;
  onTitleChange?: (title: string) => void;
  onReady?: () => void;
  onLoadError?: (message: string) => void;
  isActive?: boolean;
  focusOnActive?: boolean;
  onSaveStateChange?: (state: 'saved' | 'saving' | 'dirty') => void;
  className?: string;
}

interface MindMapContentViewInnerProps extends MindMapContentViewProps {
  discardedRef: React.MutableRefObject<boolean>;
  isMobileScreen: boolean;
}

const MindMapContentViewInner: React.FC<MindMapContentViewInnerProps> = ({
  resourceId,
  onTitleChange,
  onReady,
  onLoadError,
  isActive,
  focusOnActive,
  onSaveStateChange,
  discardedRef,
  isMobileScreen,
  className,
}) => {
  const { t } = useTranslation(['mindmap', 'common']);
  const storeApi = useMindMapStoreApi();
  const kernel = useOptionalUiKernel();
  const mindMapPreferences = useMindMapPreferences();

  // 细粒度 Store 订阅：杜绝对整个 state.document / 高频编辑状态的订阅，避免敲字时根壳层重渲染
  const slice = useMindMapStore(
    useShallow((s) => ({
      currentView: s.currentView,
      reciteMode: s.reciteMode,
      autoExcerptEnabled: s.autoExcerptEnabled,
      stagingTrayOpen: s.stagingTrayOpen,
      viewRootId: s.viewRootId,
      touchMultiSelectMode: s.touchMultiSelectMode,
      styleId: s.styleId,
      docRootTitle: s.document.root.text,
      fileTitle: s.metadata?.title,
      outlineScrollRestore: s.viewports.outline?.scrollTop ?? null,
      mindMapViewportRestore: s.viewports.mindmap ?? null,
    })),
  );
  const { currentView, reciteMode, autoExcerptEnabled, stagingTrayOpen, viewRootId, styleId, docRootTitle, outlineScrollRestore, mindMapViewportRestore } = slice;

  // Spotlight 分支演示状态（-1 = 全图总览；0..N-1 = 一级分支步进）
  // 仅在演示模式开启时才订阅并计算一级分支 ID 列表，常态编辑 0 订阅开销
  const [presentationMode, setPresentationMode] = useState(false);
  const [presentationStepIndex, setPresentationStepIndex] = useState(-1);
  const firstLevelBranchIds = useMindMapStore(
    useShallow((s) =>
      presentationMode ? s.document.root.children.map((c) => c.id) : EMPTY_FIRST_LEVEL_BRANCH_IDS,
    ),
  );

  const currentTheme = useMindMapTheme(styleId, { enabled: currentView === 'mindmap' });
  const themeCanvasBg = currentView === 'mindmap' ? currentTheme?.canvas?.background : undefined;
  const themeEdgeStroke = currentView === 'mindmap' ? currentTheme?.edge?.stroke : undefined;
  const themeEdgeStrokeActive = currentView === 'mindmap' ? currentTheme?.edge?.strokeActive : undefined;
  const mindmapThemeVars = useMemo<React.CSSProperties | undefined>(() => {
    if (currentView !== 'mindmap' || (!themeCanvasBg && !themeEdgeStroke && !themeEdgeStrokeActive)) {
      return undefined;
    }
    const vars: Record<string, string> = {};
    if (themeCanvasBg) vars['--mm-bg'] = themeCanvasBg;
    if (themeEdgeStroke) vars['--mm-edge'] = themeEdgeStroke;
    if (themeEdgeStrokeActive) vars['--mm-edge-active'] = themeEdgeStrokeActive;
    return vars as React.CSSProperties;
  }, [currentView, themeCanvasBg, themeEdgeStroke, themeEdgeStrokeActive]);

  // 壳层本地 UI 状态
  const [overlayPanel, setOverlayPanel] = useState<MindMapMobileOverlay>(null);
  const [activePanel, setActivePanel] = useState<MindMapToolbarPanel>(null);
  // 移动端默认收起格式条释放画布纵深，用户点击顶栏样式按钮时按需展开
  const [mobileFormatOpen, setMobileFormatOpen] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  // 已有资源首帧就等待文档，避免先为默认根节点挂载并布局一次画布。
  const [isLoadingDoc, setIsLoadingDoc] = useState(Boolean(resourceId));
  const importAsNewRef = useRef(true);
  const [showImportConfirm, setShowImportConfirm] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<MindMapImportReportBannerData | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [associationModeRequest, setAssociationModeRequest] = useState(0);

  // FSRS 掌握度热力图闭环
  const [showMasteryOverlay, setShowMasteryOverlay] = useState(false);
  const [masteryStatusByNodeId, setMasteryStatusByNodeId] = useState<Record<string, MindMapNodeMasteryStatus>>(EMPTY_MASTERY_STATUS);
  const [masteryRefreshNonce, setMasteryRefreshNonce] = useState(0);
  const prevReciteModeRef = useRef(reciteMode);
  const lastTitleRef = useRef<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const outlineViewRef = useRef<OutlineViewHandle>(null);
  const mindMapViewRef = useRef<MindMapViewHandle>(null);
  const outlineResumeRef = useRef<OutlineResumePoint | null>(null);
  const outlineEntry = useRef<{ version: number; focus: string | null } | null>(null);
  const isCoarsePointer = useCoarsePointer();
  const normalizedView: 'outline' | 'mindmap' = currentView === 'outline' ? 'outline' : 'mindmap';
  const clampedPresentationStep =
    presentationStepIndex >= 0 && presentationStepIndex < firstLevelBranchIds.length ? presentationStepIndex : -1;
  const presentationBranchId =
    presentationMode && clampedPresentationStep >= 0 ? firstLevelBranchIds[clampedPresentationStep] ?? null : null;

  // 背诵模式退出后自动刷新一次掌握度热力图
  useEffect(() => {
    const wasRecite = prevReciteModeRef.current;
    prevReciteModeRef.current = reciteMode;
    if (wasRecite && !reciteMode) setMasteryRefreshNonce((n) => n + 1);
  }, [reciteMode]);

  // 热力图开启时，仅在导图画布视图订阅闪卡复习 / 投影 / 变更事件以实时刷新掌握度徽标
  useEffect(() => {
    if (!showMasteryOverlay || normalizedView !== 'mindmap' || !resourceId) return;
    const bump = () => setMasteryRefreshNonce((n) => n + 1);
    const unsubDue = subscribeFlashcardsDueRefresh(bump);
    const unsubProjected = addTypedEventListener<{ mapId?: string }>(
      DS_MINDMAP_FLASHCARD_PROJECTED_EVENT,
      (detail) => {
        if (detail?.mapId && detail.mapId !== resourceId) return;
        bump();
      },
    );
    const unsubStats = addTypedEventListener(FSRS_STATS_REFRESH_EVENT, bump);
    const unsubChanged = addTypedEventListener(FLASHCARDS_CHANGED_EVENT, bump);
    return () => {
      unsubDue();
      unsubProjected();
      unsubStats();
      unsubChanged();
    };
  }, [showMasteryOverlay, normalizedView, resourceId]);

  useEffect(() => {
    if (!showMasteryOverlay || !resourceId) {
      setMasteryStatusByNodeId(EMPTY_MASTERY_STATUS);
      return;
    }
    if (normalizedView !== 'mindmap') return;
    let cancelled = false;
    void loadMindMapMasterySummary(resourceId)
      .then((summary) => {
        if (cancelled) return;
        const next: Record<string, MindMapNodeMasteryStatus> = {};
        for (const [nodeId, entry] of Object.entries(summary)) {
          if (entry?.status) next[nodeId] = entry.status;
        }
        setMasteryStatusByNodeId(next);
      })
      .catch(() => {
        if (!cancelled) setMasteryStatusByNodeId(EMPTY_MASTERY_STATUS);
      });
    return () => {
      cancelled = true;
    };
  }, [showMasteryOverlay, normalizedView, resourceId, masteryRefreshNonce]);

  useEffect(() => {
    if (!isActive || !focusOnActive) return;
    const frame = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      // 通过键盘选择工作区标签时，方向键仍归标签条，画布等待用户显式进入。
      if (!container || window.document.activeElement?.matches('[data-notes-tabstrip] [role="tab"]:focus-visible')) return;
      try {
        container.focus({ preventScroll: true });
      } catch {
        container.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusOnActive, isActive]);

  // 大纲⇄导图双模保真切换（blur 提交 + viewport 保存 + 光标恢复）
  const switchView = useCallback(
    (next: 'outline' | 'mindmap') => {
      const state = storeApi.getState();
      const prev = state.currentView;
      if (prev === next) return;

      const focused = window.document.activeElement;
      const active = containerRef.current?.contains(focused) ? focused : null;
      if (prev === 'outline') outlineResumeRef.current = captureOutlineResumePoint(active);
      if (
        active instanceof HTMLElement &&
        (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable)
      ) {
        active.blur();
      }
      if (prev === 'outline') {
        state.setViewViewport('outline', { scrollTop: outlineViewRef.current?.getScrollTop() ?? 0 });
        // 未改内容、未换焦点时保留手势调整后的视口。改过树或另选了主题时按新焦点定位。
        const current = storeApi.getState();
        if (
          isCoarsePointer && current.viewports.mindmap &&
          outlineEntry.current && (outlineEntry.current.version !== current._documentVersion ||
            outlineEntry.current.focus !== current.focusedNodeId)
        ) {
          storeApi.setState({ viewports: { ...current.viewports, mindmap: undefined } });
        }
      } else if (prev === 'mindmap') {
        const current = storeApi.getState();
        outlineEntry.current = { version: current._documentVersion, focus: current.focusedNodeId };
        try {
          const vp = mindMapViewRef.current?.getViewport();
          if (vp) state.setViewViewport('mindmap', vp);
        } catch {
          // ReactFlow 已卸载时忽略
        }
      }

      state.setCurrentView(next);
      if (next === 'outline') {
        setActivePanel((p) => (p === 'structure' || p === 'style' ? null : p));
        setOverlayPanel((p) => (p === 'structure' || p === 'style' ? null : p));
        setPresentationMode(false);
        setPresentationStepIndex(-1);
        const targetId = prepareOutlineResume(state.focusedNodeId, outlineResumeRef.current);
        if (targetId) {
          window.requestAnimationFrame(() => {
            const current = storeApi.getState();
            // 引用回链可能在切视图后立即定位，即使祖先已展开、文档引用未变。
            if (current.document !== state.document || current.currentView !== 'outline' ||
                current.nodeLocateRequest !== state.nodeLocateRequest) return;
            current.setFocusedNodeId(targetId);
            outlineViewRef.current?.scrollFocusedIntoView();
          });
        }
      }
    },
    [storeApi, isCoarsePointer],
  );

  useEffect(() => registerMindMapViewController(storeApi, { switchView }), [storeApi, switchView]);

  const handleToggleViewCommand = useCallback(() => {
    if (isActive === false) return;
    switchView(storeApi.getState().currentView === 'outline' ? 'mindmap' : 'outline');
  }, [isActive, storeApi, switchView]);

  // 画布 / 大纲 / 格式条统一 AI 节点一键操作闭环
  const handleAiNodeAction = useCallback(
    (action: MindMapAiAction, nodeId: string) => {
      const state = storeApi.getState();
      void dispatchMindMapAiAction({
        action,
        nodeId,
        document: state.document,
        resourceId: resourceId ?? state.mindmapId,
        t,
      });
    },
    [resourceId, storeApi, t],
  );

  const handleAiActionEvent = useCallback(
    (event: Event) => {
      if (isActive === false || event.defaultPrevented) return;
      const detail = (
        event as CustomEvent<{ action?: MindMapAiAction; nodeId?: string; mindmapId?: string | null }>
      ).detail;
      if (!detail?.action || !detail.nodeId) return;
      const currentDocId = resourceId ?? storeApi.getState().mindmapId ?? null;
      const eventDocId = detail.mindmapId ?? null;
      if (eventDocId !== currentDocId) return;
      event.preventDefault();
      handleAiNodeAction(detail.action, detail.nodeId);
    },
    [handleAiNodeAction, isActive, resourceId, storeApi],
  );

  useEventRegistry(
    [
      { target: 'window', type: 'mindmap:toggle-view', listener: handleToggleViewCommand },
      { target: 'window', type: 'mindmap:ai-action', listener: handleAiActionEvent },
    ],
    [handleToggleViewCommand, handleAiActionEvent],
  );

  const searchStart = useRef<{
    root: MindMapNode;
    focus: string | null;
    viewport?: ReturnType<MindMapViewHandle['getViewport']>;
    scrollTop?: number;
  } | null>(null);
  useEffect(() => {
    if (!showSearch) return;
    const state = storeApi.getState();
    searchStart.current = {
      root: state.document.root,
      focus: state.focusedNodeId,
      viewport: mindMapViewRef.current?.getViewport?.(),
      scrollTop: outlineViewRef.current?.getScrollTop?.(),
    };
  }, [showSearch, storeApi]);

  const handleCloseSearch = useCallback(() => {
    const search = storeApi.getState();
    // 定位是一次导航。关闭命中的定位结果时，保留阅读位置；过滤和未命中仍恢复原视口。
    const keepLocation = !search.searchFilterMode && !!search.searchResults[search.currentSearchIndex];
    const start = keepLocation ? null : searchStart.current;
    searchStart.current = null;
    const container = containerRef.current;
    const wasSearching = container?.querySelector('.mm-search-popover')?.contains(window.document.activeElement);
    setShowSearch(false);
    search.clearSearch({ keepLocation });
    setSearchInput('');
    if (!container) return;
    // 输入框卸载时原生焦点会掉到 body。只在用户未切往其他窗口或编辑器时归还。
    window.requestAnimationFrame(() => {
      const state = storeApi.getState();
      if (containerRef.current !== container || state.editingNodeId || state.editingNoteNodeId ||
          !container.getClientRects().length || container.querySelector('.mm-search-popover')) return;
      if (start && state.document.root === start.root && state.focusedNodeId === start.focus) {
        if (start.viewport) mindMapViewRef.current?.setViewport(start.viewport);
        if (start.scrollTop != null) outlineViewRef.current?.setScrollTop(start.scrollTop);
      }
      if (!wasSearching || window.document.activeElement !== window.document.body) return;
      const target = state.focusedNodeId && state.currentView === 'mindmap'
        ? container.querySelector<HTMLElement>(
            `.react-flow__node[data-id="${CSS.escape(state.focusedNodeId)}"] [role="treeitem"]`,
          )
        : null;
      (target ?? container).focus({ preventScroll: true });
    });
  }, [storeApi]);

  const handleToggleSearch = useCallback(() => {
    if (showSearch) handleCloseSearch();
    else setShowSearch(true);
  }, [handleCloseSearch, showSearch]);

  const handleToggleMasteryOverlay = useCallback(() => setShowMasteryOverlay((p) => !p), []);

  const handleFitView = useCallback(() => {
    window.requestAnimationFrame(() => mindMapViewRef.current?.fitView());
  }, []);

  const showTouchPreview = overlayPanel === 'structure' || overlayPanel === 'style';
  useEffect(() => {
    if (showTouchPreview) handleFitView();
  }, [showTouchPreview, handleFitView]);

  const handleToolbarPanelChange = useCallback((panel: MindMapToolbarPanel) => {
    if (isCoarsePointer && (panel === 'structure' || panel === 'style')) {
      setActivePanel(null);
      setOverlayPanel(current => current === panel ? null : panel);
      return;
    }
    if (panel) setOverlayPanel(null);
    setActivePanel(panel);
  }, [isCoarsePointer]);

  const handleToggleMobileFormat = useCallback(() => {
    setMobileFormatOpen((prev) => {
      const next = !prev;
      if (next) {
        const state = storeApi.getState();
        if (!state.focusedNodeId && state.selection.length === 0 && state.document.root.id) {
          state.setFocusedNodeId(state.document.root.id);
        }
      }
      return next;
    });
  }, [storeApi]);

  const handleStagePointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      // 手机横屏也可用 Aa 开关。宽屏常驻格式条不依赖这个开关。
      if (!mobileFormatOpen) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (
        target.closest(
          '.mm-format-dock, .mm-format-popover, .react-flow__node, [data-testid="mm-mobile-format-toggle"]',
        )
      ) {
        return;
      }
      setMobileFormatOpen(false);
    },
    [mobileFormatOpen],
  );

  useEffect(() => {
    if (isMobileScreen) {
      setActivePanel(null);
      return;
    }
    setOverlayPanel((p) => (p === 'structure' || p === 'style' || p === 'more' ? null : p));
  }, [isMobileScreen]);

  // Spotlight 分支演示控制
  const handleEnterPresentation = useCallback(() => {
    switchView('mindmap');
    if (showSearch) handleCloseSearch();
    setActivePanel(null);
    setOverlayPanel(null);
    setPresentationStepIndex(-1);
    setPresentationMode(true);
  }, [handleCloseSearch, showSearch, switchView]);

  const handleExitPresentation = useCallback(() => {
    setPresentationMode(false);
    setPresentationStepIndex(-1);
  }, []);

  const handlePresentationNext = useCallback(
    () => setPresentationStepIndex((p) => (firstLevelBranchIds.length === 0 ? -1 : Math.min(p + 1, firstLevelBranchIds.length - 1))),
    [firstLevelBranchIds.length],
  );
  const handlePresentationPrev = useCallback(() => setPresentationStepIndex((p) => Math.max(p - 1, -1)), []);
  const handlePresentationOverview = useCallback(() => setPresentationStepIndex(-1), []);

  // 同步快照 ref：消除全局键盘与返回键监听器因局部 UI 态切换导致的频繁拆装抖动
  const shellUiSnapshot = {
    activePanel,
    overlayPanel,
    mobileFormatOpen,
    isMobileScreen,
    stagingTrayOpen,
    presentationMode,
    reciteMode,
    showImportConfirm,
    importError,
    importReport,
    showSearch,
    currentView,
    firstLevelBranchCount: firstLevelBranchIds.length,
  };
  const shellUiRef = useRef(shellUiSnapshot);
  shellUiRef.current = shellUiSnapshot;

  // 移动端打开暂存盘时自动收起搜索条、格式面板与子屏，避免层叠压盖
  const prevMobileStagingRef = useRef(false);
  useEffect(() => {
    const mobileStagingVisible = isMobileScreen && stagingTrayOpen && !presentationMode && !reciteMode;
    const justOpened = mobileStagingVisible && !prevMobileStagingRef.current;
    prevMobileStagingRef.current = mobileStagingVisible;
    if (!justOpened) return;
    setOverlayPanel(null);
    if (shellUiRef.current.showSearch) handleCloseSearch();
  }, [handleCloseSearch, isMobileScreen, presentationMode, reciteMode, stagingTrayOpen]);

  const isMobileStagingOpen =
    isMobileScreen && stagingTrayOpen && !presentationMode && !reciteMode;

  const topOverlayBackKey = isMobileStagingOpen
    ? 'mobileStaging'
    : overlayPanel !== null
      ? `overlay:${overlayPanel}`
      : showImportConfirm
        ? 'importConfirm'
        : importError
          ? 'importError'
          : importReport
            ? 'importReport'
            : showSearch
              ? 'search'
              : presentationMode
                ? 'presentation'
                : null;

  useEffect(() => {
    if (isActive === false || !topOverlayBackKey) return;
    return registerBackHandler(() => {
      const ui = shellUiRef.current;
      if (ui.isMobileScreen && ui.stagingTrayOpen && !ui.presentationMode && !ui.reciteMode) {
        storeApi.getState().setStagingTrayOpen(false);
      } else if (ui.overlayPanel !== null) {
        setOverlayPanel(null);
      } else if (ui.showImportConfirm) {
        setShowImportConfirm(false);
      } else if (ui.importError) {
        setImportError(null);
      } else if (ui.importReport) {
        setImportReport(null);
      } else if (ui.showSearch) {
        handleCloseSearch();
      } else if (ui.presentationMode) {
        handleExitPresentation();
      } else {
        return false;
      }
      return true;
    }, BACK_PRIORITY.overlay);
  }, [handleCloseSearch, handleExitPresentation, isActive, storeApi, topOverlayBackKey]);

  const topViewBackKey = reciteMode ? 'recite' : slice.touchMultiSelectMode ? 'multi' : viewRootId ? `focus:${viewRootId}` : null;

  useEffect(() => {
    if (isActive === false || !topViewBackKey) return;
    return registerBackHandler(() => {
      const state = storeApi.getState();
      if (state.reciteMode) {
        state.setReciteMode(false);
        return true;
      }
      if (state.touchMultiSelectMode) {
        if (state.touchMoveTargetPending) state.setTouchMoveTargetPending(false);
        else state.setTouchMultiSelectMode(false);
        return true;
      }
      if (!state.viewRootId) return false;
      const root = state.document.root;
      const parent = getCachedNodeIndex(root).parentById.get(state.viewRootId) ?? null;
      state.setViewRootId(parent && parent.id !== root.id ? parent.id : null);
      return true;
    }, BACK_PRIORITY.view);
  }, [isActive, storeApi, topViewBackKey]);

  // 标签页保活：isActive 变化时同步草稿/按需重载
  const prevIsActiveRef = useRef(isActive);
  useEffect(() => {
    const wasActive = prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    const state = storeApi.getState();
    if (wasActive && !isActive && resourceId && state.mindmapId === resourceId) {
      state.saveDraftSync();
    } else if (!wasActive && isActive && resourceId && state.mindmapId !== resourceId) {
      void state.loadMindMap(resourceId).catch((err) => {
        console.error('[MindMapContentView] Failed to reload from draft:', err);
      });
    }
  }, [isActive, resourceId, storeApi]);

  const documentLoadRequestRef = useRef(0);
  // 宿主重渲染或语言变化只更新回调，不能重新加载同一导图并清空编辑/撤销历史。
  const loadCallbacks = useRef({ onReady, onLoadError, t });
  loadCallbacks.current = { onReady, onLoadError, t };
  const tryLoadMindMap = useCallback(async () => {
    const request = ++documentLoadRequestRef.current;
    if (!resourceId) return;
    setIsLoadingDoc(true);
    setLoadError(null);
    try {
      await storeApi.getState().loadMindMap(resourceId);
      if (request !== documentLoadRequestRef.current) return;
      const loadedState = storeApi.getState();
      if (!loadedState.focusedNodeId && loadedState.document?.root?.id) {
        loadedState.setFocusedNodeId(loadedState.document.root.id);
      }
      loadCallbacks.current.onReady?.();
    } catch (err: unknown) {
      if (request !== documentLoadRequestRef.current) return;
      const { t, onLoadError } = loadCallbacks.current;
      const message = err instanceof Error ? err.message : t('mindmap:loadError');
      setLoadError(message);
      onLoadError?.(message);
      showGlobalNotification('error', message, t('mindmap:loadErrorTitle'));
      console.error('[MindMapContentView] Failed to load mindmap:', err);
    } finally {
      if (request === documentLoadRequestRef.current) setIsLoadingDoc(false);
    }
  }, [resourceId, storeApi]);

  useEffect(() => {
    void tryLoadMindMap();
    return () => {
      documentLoadRequestRef.current += 1;
    };
  }, [tryLoadMindMap]);

  // 监听 DSTU watch：外部（AI 工具等）更新导图时静默重载
  useEffect(() => {
    if (!resourceId) return;
    return dstu.watch('*', (event) => {
      if (event.type !== 'updated' || !event.node || event.node.id !== resourceId) return;
      const state = storeApi.getState();
      if (state.mindmapId !== resourceId || state.isSaving) return;
      const known = Date.parse(state.metadata?.updatedAt || '') || 0;
      if ((event.node.updatedAt ?? 0) <= known) return;
      if (state.isDirty) {
        showGlobalNotification('info', t('mindmap:store.externalUpdatedDirty'));
        return;
      }
      void state
        .loadMindMap(resourceId, { preserveViewports: true, preserveLocalChanges: true })
        .catch((err) => console.error('[MindMapContentView] watch-triggered reload failed:', err));
    });
  }, [resourceId, t, storeApi]);

  useEffect(() => {
    if (!onTitleChange || isActive === false) return;
    const title = docRootTitle ?? '';
    if (lastTitleRef.current !== title) {
      lastTitleRef.current = title;
      onTitleChange(title);
    }
  }, [docRootTitle, onTitleChange, isActive]);

  // 命令式导出：按需通过 storeApi.getState().document 读取，使用同步互斥锁防止连击重入弹多个保存框
  const exportingFileLockRef = useRef(false);
  const pngDialog = useRef<LargePngDialogHandle>(null);
  const [isExportingFile, setIsExportingFile] = useState(false);

  const handleExport = useCallback(
    async (format: string) => {
      if (exportingFileLockRef.current) return;
      const currentState = storeApi.getState();
      const doc = currentState.document;
      if (!doc) return;
      exportingFileLockRef.current = true;
      setIsExportingFile(true);
      const loadRequest = documentLoadRequestRef.current;
      const job = pngDialog.current;
      const isCancelled = () => loadRequest !== documentLoadRequestRef.current || !!job?.isCancelled();
      const filename = doc.root.text || 'mindmap';
      const imageName = () => storeApi.getState()._reactFlowGetter?.().getExportLayout?.()?.root.text || filename;

      try {
        if (format === 'png' || format === 'png-options' || format === 'svg' || format === 'pdf') {
          if (currentState.currentView !== 'mindmap') {
            switchView('mindmap');
            const rendered = await waitForCanvasNodes(
              containerRef,
              () => loadRequest === documentLoadRequestRef.current,
            );
            if (loadRequest !== documentLoadRequestRef.current) return;
            if (!rendered) {
              showGlobalNotification('warning', t('mindmap:export.switchToMindMapView'));
              return;
            }
          }
          try {
            const themeBg = StyleRegistry.get(currentState.styleId)?.canvas?.background;
            const backgroundColor = themeBg?.startsWith('var(')
              ? getComputedStyle(containerRef.current ?? document.documentElement)
                  .getPropertyValue('--mm-bg')
                  .trim() || getComputedStyle(document.documentElement).backgroundColor
              : themeBg || getComputedStyle(document.documentElement).backgroundColor;
            let pngSettings;
            if (format === 'png-options') {
              const state = storeApi.getState();
              const layout = state._reactFlowGetter?.().getExportLayout?.();
              if (!layout || !job) {
                showGlobalNotification('warning', t('mindmap:export.switchToMindMapView'));
                return;
              }
              const settings = await job.configure({
                doc: state.document, layout, layoutId: state.layoutId, backgroundColor,
              });
              if (!settings || loadRequest !== documentLoadRequestRef.current) return;
              pngSettings = settings;
            } else {
              job?.begin();
            }
            if (format === 'pdf') showGlobalNotification('info', t('mindmap:export.pdfPrintDegradeHint'));
            const result = await exportToImage({
              format: format === 'png-options' ? 'png' : format,
              pngSettings,
              filename: imageName(),
              backgroundColor,
              container: containerRef.current,
              store: storeApi,
              isCancelled,
              chooseLargePng: info => !isCancelled() && job ? job.choose(info) : Promise.resolve('cancel'),
              onPngProgress: (done, total, phase) => !isCancelled() && !!job?.progress(done, total, phase),
            });
            if (result.saved && format !== 'pdf') {
              showGlobalNotification('success', t(result.overview ? 'mindmap:export.pngOverview' : 'mindmap:export.success'));
            }
          } catch (error: unknown) {
            console.error('Image export failed:', error);
            showGlobalNotification('error', t(error instanceof RangeError
              ? 'mindmap:export.trySvg' : 'mindmap:export.failed'));
          } finally {
            job?.close();
          }
          return;
        }

        if (format === 'xmind') {
          try {
            const result = await exportToXmindFile(doc, filename);
            if (result.saved) showGlobalNotification('success', t('mindmap:shellV2.export.xmindDone'));
          } catch (error: unknown) {
            console.error('.xmind export failed:', error);
            showGlobalNotification('error', t('mindmap:export.failed'));
          }
          return;
        }

        if (format === 'mermaid') {
          try {
            const result = await exportToMermaidFile(doc, filename);
            if (result.saved) showGlobalNotification('success', t('mindmap:export.success'));
          } catch (error: unknown) {
            console.error('Mermaid export failed:', error);
            showGlobalNotification('error', t('mindmap:export.failed'));
          }
          return;
        }

        if (format === 'freemind' || format === 'mm') {
          try {
            const result = await exportToFreemindFile(doc, filename);
            if (result.saved) showGlobalNotification('success', t('mindmap:export.success'));
          } catch (error: unknown) {
            console.error('FreeMind export failed:', error);
            showGlobalNotification('error', t('mindmap:export.failed'));
          }
          return;
        }

        if (format === 'pure-svg') {
          try {
            job?.begin();
            const result = await exportToPureVectorSvgFile(doc, imageName(), {
              layout: currentState._reactFlowGetter?.().getExportLayout?.() ?? undefined,
              layoutId: currentState.layoutId,
              direction: currentState.layoutDirection,
              styleId: currentState.styleId,
            }, isCancelled);
            if (result.saved) showGlobalNotification('success', t('mindmap:export.success'));
          } catch (error: unknown) {
            if (isCancelled()) return;
            console.error('Pure vector SVG export failed:', error);
            showGlobalNotification('error', t('mindmap:export.failed'));
          } finally {
            job?.close();
          }
          return;
        }

        const spec = TEXT_EXPORT_SPECS[format];
        if (!spec) return;
        try {
          const result = await fileManager.saveTextFile({
            title: t(spec.dialogKey),
            defaultFileName: filename + spec.ext,
            content: spec.serialize(doc),
            filters: [{ name: t(spec.filterKey), extensions: [spec.filterExt] }],
          });
          if (!result.canceled) showGlobalNotification('success', t('mindmap:export.success'));
        } catch (error: unknown) {
          console.error('Export failed:', error);
          showGlobalNotification('error', t('mindmap:export.failed'));
        }
      } finally {
        exportingFileLockRef.current = false;
        setIsExportingFile(false);
      }
    },
    [switchView, t, storeApi],
  );

  // 命令式导入（Tauri 走原生文件选择器；WebUI 走隐藏 <input type="file"> 兜底）
  const importRequestRef = useRef(0);
  const webImportInputRef = useRef<HTMLInputElement | null>(null);

  const finalizeImportedDocument = useCallback(
    async (
      imported: MindMapDocument,
      report: ReturnType<typeof createXmindImportReport>,
      initialDocument: MindMapDocument,
      isCurrent: () => boolean,
    ) => {
      if (!isCurrent()) return;
      const latest = storeApi.getState();
      const targetMindmapId = resourceId ?? latest.mindmapId;
      const createSeparate = importAsNewRef.current && Boolean(targetMindmapId || latest.isDirty || latest.document !== initialDocument);
      if (!createSeparate && (latest.document !== initialDocument || latest.isSaving)) {
        setShowImportConfirm(true);
        return;
      }
      if (!createSeparate) {
        latest.setDocument(imported);
        latest.setFocusedNodeId(imported.root.id);
      }
      const importedTitle = imported.root.text?.trim();
      let persisted = true;
      let persistErrorMessage: string | null = null;
      if (targetMindmapId && !createSeparate) {
        try {
          persisted = await storeApi.getState().save();
          if (!isCurrent()) return;
        } catch (err) {
          console.warn('[MindMapContentView] Auto-save after import failed:', err);
          persisted = false;
          persistErrorMessage = getErrorMessage(err);
        }
      } else {
        try {
          const res = await dstu.create('/', {
            type: 'mindmap',
            name: importedTitle || t('mindmap:outline.untitled', { defaultValue: '导入的思维导图' }),
            content: JSON.stringify(imported),
          });
          if (!isCurrent()) return;
          if (res?.ok && res.value?.id) {
            if (!createSeparate) {
              await storeApi.getState().loadMindMap(res.value.id, { preserveViewports: true });
              if (importedTitle) onTitleChange?.(importedTitle);
            }
          } else {
            persisted = false;
            if (res && !res.ok && res.error) {
              persistErrorMessage =
                typeof res.error.toUserMessage === 'function'
                  ? res.error.toUserMessage()
                  : getErrorMessage(res.error);
            }
          }
        } catch (err) {
          console.warn('[MindMapContentView] VFS persist for imported mindmap failed:', err);
          persisted = false;
          persistErrorMessage = getErrorMessage(err);
        }
      }
      if (!isCurrent()) return;
      if (!persisted) {
        setImportReport(null);
        const currentAfterFail = storeApi.getState();
        if (!createSeparate && !currentAfterFail.conflictSnapshot && !currentAfterFail.isDirty) {
          storeApi.setState({ isDirty: true });
        }
        // 替换导图的保存状态由 store 报告（可能仍在自动重试）。
        if (createSeparate || !targetMindmapId || persistErrorMessage) {
          showGlobalNotification('error', persistErrorMessage || t('mindmap:store.saveFailed'));
        }
        return;
      }
      const nodeCount = countTreeNodes(imported.root);
      const hasDropped = report.droppedImages > 0 || report.droppedSummaries > 0;
      if (hasDropped) {
        setImportReport({
          nodes: nodeCount,
          droppedImages: report.droppedImages,
          droppedSummaries: report.droppedSummaries,
        });
      }
      showGlobalNotification(
        'success',
        createSeparate && !hasDropped
          ? t('mindmap:import.newCreated', { name: importedTitle || t('mindmap:outline.untitled') })
          : hasDropped
          ? t('mindmap:import.successSummaryIgnored', {
              nodes: nodeCount,
              images: report.droppedImages,
              summaries: report.droppedSummaries,
            })
          : t('mindmap:import.successSummary', { nodes: nodeCount }),
      );
    },
    [onTitleChange, resourceId, storeApi, t],
  );

  const reportImportError = useCallback(
    (error: unknown, isCurrent: () => boolean) => {
      if (!isCurrent()) return;
      console.error('[MindMapContentView] Import failed:', error);
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : t('mindmap:import.failed');
      setImportError(message);
      showGlobalNotification('error', message);
    },
    [t],
  );

  const handleWebImportFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      const request = ++importRequestRef.current;
      const loadRequest = documentLoadRequestRef.current;
      const initialDocument = storeApi.getState().document;
      const isCurrent = () =>
        request === importRequestRef.current && loadRequest === documentLoadRequestRef.current;
      setImportError(null);
      setImportReport(null);
      setIsImporting(true);
      try {
        const report = createXmindImportReport();
        const lowerName = file.name.toLowerCase();
        const imported = lowerName.endsWith('.xmind')
          ? await importFromXmindZip(await file.arrayBuffer(), report)
          : await importFromFile(file);
        await finalizeImportedDocument(imported, report, initialDocument, isCurrent);
      } catch (error: unknown) {
        reportImportError(error, isCurrent);
      } finally {
        if (request === importRequestRef.current) setIsImporting(false);
      }
    },
    [finalizeImportedDocument, reportImportError, storeApi],
  );

  const doImport = useCallback(async () => {
    setImportError(null);
    setImportReport(null);

    if (!isNativeFileDialogAvailable()) {
      const input = webImportInputRef.current;
      if (!input) {
        const msg = t('mindmap:import.failed');
        setImportError(msg);
        showGlobalNotification('error', msg);
        return;
      }
      input.value = '';
      input.click();
      return;
    }

    const request = ++importRequestRef.current;
    const loadRequest = documentLoadRequestRef.current;
    const initialDocument = storeApi.getState().document;
    const isCurrent = () =>
      request === importRequestRef.current && loadRequest === documentLoadRequestRef.current;
    try {
      const filePath = await fileManager.pickSingleFile({
        title: t('mindmap:import.dialogTitle'),
        filters: getMindMapImportDialogFilters(),
      });
      if (!filePath || !isCurrent()) return;
      setIsImporting(true);

      const report = createXmindImportReport();
      const lowerPath = filePath.toLowerCase();
      const imported = lowerPath.endsWith('.xmind')
        ? await importFromXmindZip(await TauriAPI.readFileAsBytes(filePath), report)
        : lowerPath.endsWith('.mmap')
          ? await importFromMmapZip(await TauriAPI.readFileAsBytes(filePath))
          : lowerPath.endsWith('.mm')
            ? importMindMap(await fileManager.readTextFile(filePath), 'freemind')
            : lowerPath.endsWith('.mmd') || lowerPath.endsWith('.mermaid')
              ? importMindMap(await fileManager.readTextFile(filePath), 'mermaid')
              : importMindMap(await fileManager.readTextFile(filePath), 'auto');
      await finalizeImportedDocument(imported, report, initialDocument, isCurrent);
    } catch (error: unknown) {
      reportImportError(error, isCurrent);
    } finally {
      if (request === importRequestRef.current) setIsImporting(false);
    }
  }, [finalizeImportedDocument, reportImportError, storeApi, t]);

  const handleImport = useCallback(() => {
    if (resourceId || storeApi.getState().mindmapId || storeApi.getState().isDirty) {
      setShowImportConfirm(true);
    } else {
      importAsNewRef.current = true;
      void doImport();
    }
  }, [doImport, storeApi, resourceId]);

  const chooseImportTarget = (createNew: boolean) => {
    importAsNewRef.current = createNew;
    setShowImportConfirm(false);
    void doImport();
  };

  const handleStartAssociation = useCallback(() => {
    const state = storeApi.getState();
    if (!state.focusedNodeId && state.selection.length === 0) {
      showGlobalNotification('warning', t('mindmap:association.selectSource'));
      return;
    }
    switchView('mindmap');
    setAssociationModeRequest((request) => request + 1);
  }, [storeApi, switchView, t]);

  // 全局键盘快捷键（window capture）：IME 合成跳过 + Escape 内联编辑让位 + Spotlight 步进
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isActive === false || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const isModKey = e.ctrlKey || e.metaKey;
      if (isModKey && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'k' || e.code === 'KeyK')) {
        return;
      }
      if (
        typeof document !== 'undefined' &&
        document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const ui = shellUiRef.current;
      const inlineEditing = isInlineMindMapEditorActive(e.target);

      if (e.key === 'Escape') {
        // 1. 内联编辑器 / IME 合成中 → 放行
        if (inlineEditing) return;
        // 2. 页面存在打开的右键菜单 / Popover / 图片灯箱 → 放行交给对应浮层关闭
        if (hasOpenTransientOverlay(containerRef.current)) return;
        // 3–8. 严格按「顶部面板 → 覆盖子屏/历史/快捷键 → 导入横幅 → 搜索 → 背诵 → 演示」逐层关闭
        const closeAction =
          ui.activePanel === 'style' || ui.activePanel === 'structure'
            ? () => setActivePanel(null)
            : ui.overlayPanel !== null
              ? () => setOverlayPanel(null)
              : ui.showImportConfirm
                ? () => setShowImportConfirm(false)
                : ui.importError
                  ? () => setImportError(null)
                  : ui.importReport
                    ? () => setImportReport(null)
                    : ui.showSearch
                      ? handleCloseSearch
                      : ui.reciteMode
                        ? () => storeApi.getState().setReciteMode(false)
                        : ui.presentationMode
                          ? handleExitPresentation
                          : null;
        if (closeAction) {
          e.preventDefault();
          e.stopPropagation();
          closeAction();
        }
        return;
      }

      if (
        ui.presentationMode &&
        !inlineEditing &&
        !isEditableElement(e.target instanceof Element ? e.target : null) &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        if (e.repeat) return;
        if (
          e.target instanceof Element &&
          e.target.closest('button, a, select, summary, [role="button"], [role="menuitem"]')
        ) {
          return;
        }
        if (e.key === 'ArrowRight' || e.key === ' ' || e.code === 'Space') {
          e.preventDefault();
          e.stopPropagation();
          setPresentationStepIndex((p) =>
            ui.firstLevelBranchCount === 0 ? -1 : Math.min(p + 1, ui.firstLevelBranchCount - 1),
          );
          return;
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          e.stopPropagation();
          setPresentationStepIndex((p) => Math.max(p - 1, -1));
          return;
        }
        if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          setPresentationStepIndex(-1);
          return;
        }
      }

      const isMod = e.ctrlKey || e.metaKey;
      const isTextInputContext = isEditableElement(e.target instanceof Element ? e.target : null);

      if (ui.currentView !== 'mindmap' && isMod && e.key.toLowerCase() === 's') {
        if (e.target instanceof Element && e.target !== document.body && !containerRef.current?.contains(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        void storeApi.getState().save();
        return;
      }

      if (ui.currentView !== 'mindmap' && !isTextInputContext) {
        if (isMod && e.key === 'z' && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          const state = storeApi.getState();
          if (state.canUndo()) state.undo();
          return;
        }
        if (isMod && (e.key === 'Z' || e.key === 'y')) {
          e.preventDefault();
          e.stopPropagation();
          const state = storeApi.getState();
          if (state.canRedo()) state.redo();
          return;
        }
      }

      if (isMod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        if (ui.showSearch) {
          const input = containerRef.current?.querySelector<HTMLInputElement>('.mm-search-input');
          input?.focus();
          input?.select();
        } else {
          setShowSearch(true);
        }
        return;
      }

      if (isMod && e.shiftKey && !e.altKey && (e.key === '[' || e.key === ']' || e.key === '{' || e.key === '}')) {
        e.preventDefault();
        e.stopPropagation();
        const state = storeApi.getState();
        if (e.key === '[' || e.key === '{') state.collapseAll();
        else state.expandAll();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [handleCloseSearch, handleExitPresentation, isActive, storeApi]);

  // 父级 layout 清理仍可读到子编辑器。等 passive 清理时，输入框已卸载，可能没有触发 blur。
  useLayoutEffect(() => () => {
    if (!discardedRef.current) storeApi.getState().saveDraftSync();
  }, [storeApi, discardedRef]);

  useEffect(() => {
    const flushPendingChanges = () => {
      if (discardedRef.current) return;
      storeApi.getState().saveDraftSync();
      const state = storeApi.getState();
      if (state.isDirty) void state.save({ source: 'auto' });
    };
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      flushPendingChanges();
      if (!discardedRef.current && storeApi.getState().isDirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPendingChanges();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', flushPendingChanges);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', flushPendingChanges);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [storeApi, discardedRef]);

  const activeContextValue = useMemo(
    () => ({ isActive: isActive !== false, resourceId: resourceId || null }),
    [isActive, resourceId],
  );

  useMindMapExcerptBridge({
    storeApi,
    kernel,
    resourceId,
    isActive: isActive !== false,
    autoExcerptEnabled,
    reciteMode,
    isLoading: isLoadingDoc,
  });

  useMindMapHandoutSync({ mindmapId: resourceId, isLoading: isLoadingDoc });

  const hasMobileSubview =
    overlayPanel === 'structure' ||
    overlayPanel === 'style' ||
    overlayPanel === 'more' ||
    overlayPanel === 'shortcuts' ||
    overlayPanel === 'versions';

  const mobileHeaderTitle = useMemo(() => {
    if (overlayPanel === 'structure') return t('mindmap:selectStructure');
    if (overlayPanel === 'style') return t('mindmap:toolbar.styleSettings');
    if (overlayPanel === 'more') return t('mindmap:toolbar.moreActions');
    if (overlayPanel === 'shortcuts') return t('mindmap:shortcuts.title');
    if (overlayPanel === 'versions') return t('mindmap:versions.title');
    return docRootTitle || t('mindmap:defaultRootText');
  }, [docRootTitle, overlayPanel, t]);

  const handleMobileHeaderBack = useCallback(() => {
    if (overlayPanel) {
      setOverlayPanel(null);
      return;
    }
    if (stagingTrayOpen) {
      storeApi.getState().setStagingTrayOpen(false);
      return;
    }
    if (reciteMode) {
      storeApi.getState().setReciteMode(false);
      return;
    }
    window.dispatchEvent(new CustomEvent('learning-hub:mobile-reset'));
  }, [overlayPanel, reciteMode, stagingTrayOpen, storeApi]);

  const mobileHeaderRightActions = useMemo(() => {
    if (hasMobileSubview || presentationMode) return undefined;
    const nextView = normalizedView === 'outline' ? 'mindmap' : 'outline';
    const nextViewLabel =
      nextView === 'mindmap' ? t('mindmap:toolbar.mindmap') : t('mindmap:toolbar.outline');
    return (
      <>
        <DsButton
          type="button"
          variant="ghost"
          size="icon"
          aria-label={nextViewLabel}
          title={nextViewLabel}
          data-testid="mm-mobile-header-view-toggle"
          onClick={() => switchView(nextView)}
        >
          {nextView === 'mindmap' ? <TreeStructure size={20} /> : <FileText size={20} />}
        </DsButton>
        <DsButton
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t('mindmap:toolbar.moreActions')}
          title={t('mindmap:toolbar.moreActions')}
          data-testid="mm-mobile-header-more"
          onClick={() => setOverlayPanel('more')}
        >
          <DotsThree size={22} weight="bold" />
        </DsButton>
      </>
    );
  }, [hasMobileSubview, normalizedView, presentationMode, switchView, t]);

  const mobileChromeEnabled = isMobileScreen && isActive !== false;
  const hasMobileSubviewHost = useMobileSubviewChrome(
    {
      title: mobileHeaderTitle,
      onBack: handleMobileHeaderBack,
      rightActions: mobileHeaderRightActions,
    },
    mobileChromeEnabled,
  );
  useMobileHeader(
    'learning-hub',
    {
      title: mobileHeaderTitle,
      showMenu: true,
      showBackArrow: true,
      onMenuClick: handleMobileHeaderBack,
      rightActions: mobileHeaderRightActions,
    },
    [mobileHeaderTitle, handleMobileHeaderBack, mobileHeaderRightActions],
    mobileChromeEnabled && !hasMobileSubviewHost,
  );
  const useShellMobileHeader = Boolean(mobileChromeEnabled && hasMobileSubviewHost);

  return (
    <MindMapActiveContext.Provider value={activeContextValue}>
      <MindMapClipboardEffects />
      <MindMapSaveStateReporter onSaveStateChange={onSaveStateChange} />
      <div
        ref={containerRef}
        tabIndex={-1}
        data-view={currentView}
        data-mm-touch={isCoarsePointer ? 'true' : undefined}
        data-mobile-shell-header={useShellMobileHeader ? 'true' : undefined}
        style={mindmapThemeVars}
        className={cn(
          'relative flex h-full w-full mindmap-container',
          presentationMode && 'is-presentation',
          hasMobileSubview && 'has-mobile-subview',
          className,
        )}
      >
        <div className="mm-document-column relative flex min-w-0 flex-1 flex-col">
          <input
            ref={webImportInputRef}
            type="file"
            accept={MINDMAP_IMPORT_ACCEPT}
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
            data-testid="mm-webui-import-input"
            onChange={(e) => void handleWebImportFileChange(e)}
          />
          <MindMapToolbar
            currentView={normalizedView}
            activePanel={activePanel}
            onActivePanelChange={handleToolbarPanelChange}
            showSearch={showSearch}
            onToggleSearch={handleToggleSearch}
            showMasteryOverlay={showMasteryOverlay}
            onToggleMasteryOverlay={handleToggleMasteryOverlay}
            onSwitchView={switchView}
            onEnterPresentation={handleEnterPresentation}
            onStartAssociation={handleStartAssociation}
            onOpenVersionHistory={() => setOverlayPanel('versions')}
            onImport={handleImport}
            onExport={(format) => void handleExport(format)}
            isExporting={isExportingFile}
            onOpenShortcutHelp={() => setOverlayPanel('shortcuts')}
            onOpenMobileMore={() => setOverlayPanel('more')}
            hideMobileMore={useShellMobileHeader}
            onFitView={isCoarsePointer ? handleFitView : undefined}
            mobileFormatOpen={mobileFormatOpen}
            onToggleMobileFormat={handleToggleMobileFormat}
          />

          <LargePngDialog key={resourceId} ref={pngDialog} />
          <MindMapStatusBanners
            resourceId={resourceId}
            currentView={normalizedView}
            keymap={mindMapPreferences.keymap}
            isImporting={isImporting}
            importError={importError}
            importReport={importReport}
            showImportConfirm={showImportConfirm}
            showVersionHistory={!isMobileScreen && overlayPanel === 'versions'}
            showShortcutHelp={overlayPanel === 'shortcuts'}
            onRetryImport={handleImport}
            onDismissImportError={() => setImportError(null)}
            onDismissImportReport={() => setImportReport(null)}
            onImportAsNew={() => chooseImportTarget(true)}
            importTargetTitle={slice.fileTitle || docRootTitle}
            onConfirmImport={() => chooseImportTarget(false)}
            onCancelImportConfirm={() => setShowImportConfirm(false)}
            onCloseVersionHistory={() => setOverlayPanel(null)}
            onCloseShortcutHelp={() => setOverlayPanel(null)}
          />

          <div
            className="mm-content-stage flex-1 overflow-hidden relative flex flex-col bg-[var(--mm-bg)]"
            onPointerDownCapture={handleStagePointerDownCapture}
          >
            <MindMapFormatDock
              currentView={normalizedView}
              isCoarsePointer={isCoarsePointer}
              isMobileScreen={isMobileScreen}
              mobileFormatOpen={mobileFormatOpen}
              reciteMode={reciteMode}
              presentationMode={presentationMode}
            />

            <MindMapSearchBanner
              showSearch={showSearch}
              searchInput={searchInput}
              onSearchInputChange={setSearchInput}
              onCloseSearch={handleCloseSearch}
              presentationMode={presentationMode}
            />

            <div className="flex-1 min-w-0 min-h-0 relative">
              {isLoadingDoc ? (
                <div className="h-full w-full flex items-center justify-center text-sm text-[var(--mm-text-muted)]">
                  {t('mindmap:loading')}
                </div>
              ) : loadError ? (
                <div className="h-full w-full flex items-center justify-center p-6" role="alert">
                  <div className="max-w-md w-full rounded-lg border border-[var(--mm-border)] bg-[var(--mm-bg-elevated)] p-5 text-center shadow-[var(--notes-popover-shadow)]">
                    <WarningCircle size={32} className="mx-auto mb-3 text-destructive" />
                    <p className="text-sm font-medium text-[var(--mm-text)] mb-2">{t('mindmap:loadFailed')}</p>
                    <p className="text-xs text-[var(--mm-text-muted)] break-words">{loadError}</p>
                    <DsButton
                      variant="ghost"
                      className="ds-btn mt-4 mx-auto"
                      onClick={() => void tryLoadMindMap()}
                    >
                      <ArrowClockwise size={16} />
                      <span className="text-xs">{t('mindmap:retryLoad')}</span>
                    </DsButton>
                  </div>
                </div>
              ) : currentView === 'outline' ? (
                <OutlineView
                  ref={outlineViewRef}
                  initialScrollTop={outlineScrollRestore}
                  keymap={mindMapPreferences.keymap}
                  descriptionPreview={mindMapPreferences.descriptionPreview}
                />
              ) : (
                <MindMapView
                  ref={mindMapViewRef}
                  initialViewport={mindMapViewportRestore}
                  associationModeRequest={associationModeRequest}
                  showMasteryOverlay={showMasteryOverlay}
                  masteryStatusByNodeId={masteryStatusByNodeId}
                  onAiNodeAction={handleAiNodeAction}
                  presentationMode={presentationMode}
                  presentationBranchId={presentationBranchId}
                />
              )}
            </div>

            {presentationMode && (
              <MindMapPresentationHud
                stepIndex={clampedPresentationStep}
                onPrev={handlePresentationPrev}
                onNext={handlePresentationNext}
                onOverview={handlePresentationOverview}
                onExit={handleExitPresentation}
              />
            )}
          </div>

          <MindMapMobileSubviews
            onFitView={handleFitView}
            resourceId={resourceId}
            currentView={normalizedView}
            keymap={mindMapPreferences.keymap}
            overlayPanel={overlayPanel}
            onOverlayPanelChange={setOverlayPanel}
            showMasteryOverlay={showMasteryOverlay}
            mobileFormatOpen={mobileFormatOpen}
            onToggleMobileFormat={handleToggleMobileFormat}
            onOpenSearch={() => setShowSearch(true)}
            onEnterPresentation={handleEnterPresentation}
            onToggleMasteryOverlay={handleToggleMasteryOverlay}
            onStartAssociation={handleStartAssociation}
            onImport={handleImport}
            onExport={(format) => void handleExport(format)}
            isExporting={isExportingFile}
          />
        </div>

        {!presentationMode && stagingTrayOpen && !reciteMode && (
          <MindMapStagingTray className="max-md:absolute max-md:inset-0 max-md:w-full max-md:max-w-none max-md:z-overlay max-md:border-l-0" />
        )}
      </div>
    </MindMapActiveContext.Provider>
  );
};

/** 每个内容视图持有独立 store；resourceId 变更或错误边界重置时同步换新并销毁旧实例 */
export const MindMapContentView = forwardRef<MindMapContentViewHandle, MindMapContentViewProps>(
  (props, ref) => {
    const { t } = useTranslation(['mindmap']);
    const [errorNonce, setErrorNonce] = useState(0);
    const isMobileScreen = useMobileScreen();
    const holderRef = useRef<{
      resourceId: string | undefined; errorNonce: number; store: MindMapStoreApi;
      discardedRef: React.MutableRefObject<boolean>;
    } | null>(null);
    const pendingDestroyRef = useRef<MindMapStoreApi[]>([]);

    if (
      !holderRef.current ||
      holderRef.current.resourceId !== props.resourceId ||
      holderRef.current.errorNonce !== errorNonce
    ) {
      if (holderRef.current) pendingDestroyRef.current.push(holderRef.current.store);
      const store = createMindMapStore();
      // 手机初次查找保留上下文，之后切换模式或旋转屏幕时尊重手动选择。
      if (isMobileScreen) store.getState().setSearchFilterMode(false);
      holderRef.current = {
        resourceId: props.resourceId, errorNonce, store, discardedRef: { current: false },
      };
    }

    const { store, discardedRef } = holderRef.current;

    useEffect(() => {
      if (pendingDestroyRef.current.length === 0) return;
      for (const staleStore of pendingDestroyRef.current.splice(0)) {
        try {
          staleStore.getState().destroy();
        } catch (error) {
          console.error('[MindMapContentView] Failed to destroy stale store:', error);
        }
      }
    });

    useEffect(() => {
      if (!props.resourceId) return;
      return registerMindMapStore(props.resourceId, store, props.storeInstanceId);
    }, [props.resourceId, props.storeInstanceId, store]);

    useImperativeHandle(
      ref,
      () => ({
        discardDraft: () => {
          const holder = holderRef.current;
          if (!holder) return;
          holder.discardedRef.current = true;
          const currentStore = holder.store;
          try {
            currentStore.getState().clearDraft();
            currentStore.getState().destroy();
          } catch (error) {
            console.error('[MindMapContentView] discardDraft failed:', error);
          }
        },
        switchView: (view) => {
          const currentStore = holderRef.current?.store;
          if (!currentStore) return;
          const controller = getMindMapViewController(currentStore);
          if (controller) controller.switchView(view);
          else currentStore.getState().setCurrentView(view);
        },
      }),
      [],
    );

    const handleErrorReset = useCallback(() => setErrorNonce((nonce) => nonce + 1), []);

    return (
      <MindMapErrorBoundary onReset={handleErrorReset} fallbackMessage={t('mindmap:errorBoundary')}>
        <MindMapStoreContext.Provider value={store}>
          <MindMapContentViewInner
            key={`${props.resourceId ?? 'blank'}:${errorNonce}`}
            {...props}
            discardedRef={discardedRef}
            isMobileScreen={isMobileScreen}
          />
        </MindMapStoreContext.Provider>
      </MindMapErrorBoundary>
    );
  },
);

MindMapContentView.displayName = 'MindMapContentView';

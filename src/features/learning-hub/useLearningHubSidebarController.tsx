import { useEffect, useLayoutEffect, useState, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { addTypedEventListener } from '@/events';
import { cn } from '@/utils/cn';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import { exportResourceById } from './utils/exportResource';
import { UnifiedDragDropZone, FILE_TYPES } from '@/components/shared/UnifiedDragDropZone';
import { useDebounce } from '@/hooks/useDebounce';
import { useViewVisibility } from '@/hooks/useViewVisibility';
import {
  useFinderStoreFor,
  type FinderPath,
  type QuickAccessType,
} from './stores/finderStore';
import { useRecentStore } from '@/stores/recentStore';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import {
  FinderQuickAccess,
  FinderBatchToolbar,
  FinderQuickLook,
  FolderPickerDialog,
} from './components/finder';
import type { FinderClipboardEntry } from './utils/finderClipboard';
import { dstu, type DstuNode } from '@/dstu';
import { dstuNodeToResourceListItem } from './types';
import type { LearningHubSidebarProps, ResourceListItem } from './types';
import type { ContextMenuTarget } from './components/LearningHubContextMenu';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { usePageMount } from '@/debug-panel/hooks/usePageLifecycle';
import { ImportProgressModal, type ImportProgressState } from './components/ImportProgressModal';
import { useVfsContextInject } from './hooks';
import {
  CONVERT_MARKDOWN_TO_NOTE_EVENT,
  type ConvertMarkdownToNoteDetail,
  splitLeadingMarkdownHeading,
  markIntentionalRemoval,
  isDragDropBlockedView,
} from './dragDropRouting';
import { getCreatableFolderId } from './viewGuards';
import {
  getFinderPathDisplayPath,
  getQuickAccessTypeFromPath,
  getViewCapabilities,
} from './learningHubContracts';
import { useCommandEvents } from '@/command-palette/hooks/useCommandEvents';
import { getSearchPlaceholderKey } from './utils/searchHonesty';
import { useNotesLearningView } from './components/finder/NotesLearningViewTabs';
import { useExamsView } from './mistakeBook/mistakeBookNavigation';
import {
  CANVAS_BLOCKED_VIEW_KINDS,
  CANVAS_FALLBACK_PATH,
  DOCUMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  MEDIA_EXTENSIONS,
  MODULE_GUIDANCE_EXTENSIONS,
  isPendingFolderId,
  type DeleteConfirmTarget,
  type PendingFolderDraft,
  type SoftDeleteTarget,
} from './sidebar/sidebarConstants';
import { useMemoryFolderDisplay } from './sidebar/useMemoryFolderDisplay';
import { useMobileCreateMenu } from './sidebar/useMobileCreateMenu';
import { refreshCanvasList } from './sidebar/canvasLocalList';
import { useFinderHostLifecycle } from './sidebar/useFinderHostLifecycle';
import { runFinderLoadEffect } from './sidebar/finderLoadEffect';
import { createOpenHandlers } from './sidebar/openHandlers';
import { enrichQuickLookNode } from './sidebar/quickLookEnricher';
import { useDstuWatchRefresh } from './sidebar/useDstuWatchRefresh';
import { subscribeFavoriteCount } from './sidebar/favoriteCount';
import { beginPendingFolderDraft, confirmInlineEdit } from './sidebar/inlineEditActions';
import { createResourceCreators } from './sidebar/resourceCreators';
import { useMarkdownNoteImport, importMarkdownNoteFromDialog } from './sidebar/useMarkdownNoteImport';
import { useQuickAccessNavigation } from './sidebar/useQuickAccessNavigation';
import { importPathsIntoLibrary, importDroppedFiles, importIndependentFiles } from './sidebar/importActions';
import { createContextMenuHandlers } from './sidebar/contextMenuHandlers';
import {
  showSoftDeleteUndo,
  deleteFolderToTrash,
  deleteResourceToTrash,
  executeBatchSoftDelete,
  restoreTrashBatch,
  restoreTrashItem,
  permanentlyDeleteTrashItem,
  permanentlyDeleteTrashBatch,
  emptyTrashBin,
  confirmPendingDelete,
} from './sidebar/trashActions';
import { toggleResourceFavorite, dropOnSpecialTarget } from './sidebar/resourceActions';
import { moveSingleItem, moveMultipleItems, confirmBatchMove, undoLastFinderOperation } from './sidebar/moveActions';
import {
  useClipboardSelection,
  useClipboardPasteActions,
  copyEntriesToFolder,
  type CopySuccessKey,
} from './sidebar/useFinderClipboard';
import { useDropTargets } from './sidebar/useDropTargets';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { useMultiSelectBridge } from './sidebar/useMultiSelectBridge';
import {
  useSidebarReferenceToChat,
  useMakeCardsAction,
  batchAddSelectionToChat,
} from './sidebar/useSidebarChatActions';
import { handleFinderKeyDown } from './sidebar/finderKeyboardShortcuts';
import { SidebarMobileToolbar } from './sidebar/SidebarMobileToolbar';
import { SidebarCanvasNavBar, SidebarCanvasToolbar } from './sidebar/SidebarCanvasBars';
import { SidebarFinderToolbar } from './sidebar/SidebarFinderToolbar';
import { SidebarContentArea } from './sidebar/SidebarContentArea';
import { SidebarContextMenu } from './sidebar/SidebarContextMenu';
import { AttachImportProgressBanner } from './sidebar/AttachImportProgressBanner';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { getErrorMessage } from '@/utils/errorUtils';

const libraryDropExtensions = new Set([
  ...DOCUMENT_EXTENSIONS, ...IMAGE_EXTENSIONS, ...MEDIA_EXTENSIONS,
  ...Object.keys(MODULE_GUIDANCE_EXTENSIONS),
]);

export function useLearningHubSidebarController(props: LearningHubSidebarProps) {
  const {
  mode,
  onOpenApp,
  onOpenPreview,
  onClose,
  onReferenceToChat,
  className,
  isCollapsed = false,
  onToggleCollapse,
  activeFileId,
  mobileBottomPadding = false,
  hasOpenApp = false,
  onCloseApp,
  hideToolbarAndNav = false,
  quickAccessPortalTarget,
  toolbarPortalTarget,
  toolbarPortalMode = 'window',
  highlightedIds,
  hostId,
  sessionActive,
  commandsEnabled,
  onMultiSelectModeChange,
  multiSelectToggleRef,
  attachOnClick = false,
} = props;
  const { isActive: isLearningHubViewActive } = useViewVisibility('learning-hub');
  const commandEventsEnabled = commandsEnabled ?? isLearningHubViewActive;
  const { t } = useTranslation('learningHub');

  // ========== 响应式布局 ==========
  const { isSmallScreen } = useBreakpoint();

  // ========== 页面生命周期监控 ==========
  usePageMount('learning-hub-sidebar', 'LearningHubSidebar');

  // ★ LH-HOST：每个宿主一份访达状态（currentPath / searchQuery / selectedIds / viewMode）
  const finderStore = useFinderStoreFor(hostId);

  // Store state
  const {
    currentPath: storeCurrentPath,
    history: storeHistory,
    historyIndex: storeHistoryIndex,
    viewMode,
    sortBy,
    sortOrder,
    selectedIds: storeSelectedIds,
    searchQuery: storeSearchQuery,
    isSearching,
    searchMeta,
    items: storeItems,
    isLoading: storeIsLoading,
    error: storeError,

    // Actions
    goBack: storeGoBack,
    goForward: storeGoForward,
    goUp: storeGoUp,
    jumpToBreadcrumb: storeJumpToBreadcrumb,
    setViewMode,
    setSorting,
    select: storeSelect,
    selectAll: storeSelectAll,
    clearSelection: storeClearSelection,
    setSelectedIds: storeSetSelectedIds,
    setSearchQuery: storeSetSearchQuery,
    refresh: finderRefresh,
    enterFolder: storeEnterFolder,
    navigateTo: storeNavigateTo,
    quickAccessNavigate: storeQuickAccessNavigate,
    queryItemsForPath,
  } = finderStore();

  // ★ LH-HOST Step2：canvas 宿主的「导航位置」不再是组件本地 state，而是
  // hostId 桶内的 store。外部顶栏（ChatV2Page 移动端面包屑）因此能读到画布
  // 自己的落点，不再串到学习中心那一桶。
  // 列表 / 选中 / 搜索仍留在本地：canvas 走本地活名过滤而非后端搜索。
  const [canvasItems, setCanvasItems] = useState<DstuNode[]>([]);
  const [canvasIsLoading, setCanvasIsLoading] = useState(false);
  const [canvasError, setCanvasError] = useState<string | null>(null);
  const [canvasSelectedIds, setCanvasSelectedIds] = useState<Set<string>>(new Set());
  const [canvasLastSelectedId, setCanvasLastSelectedId] = useState<string | null>(null);
  const [canvasSearchQuery, setCanvasSearchQuery] = useState('');
  const canvasRequestIdRef = useRef(0);

  // 导航位置统一由宿主桶 store 承载（canvas 与 fullscreen 桶不同，天然隔离）。
  const currentPath = storeCurrentPath;
  const history = storeHistory;
  const historyIndex = storeHistoryIndex;
  const items = mode === 'canvas' ? canvasItems : storeItems;
  const isLoading = mode === 'canvas' ? canvasIsLoading : storeIsLoading;
  const error = mode === 'canvas' ? canvasError : storeError;
  const selectedIds = mode === 'canvas' ? canvasSelectedIds : storeSelectedIds;
  const searchQuery = mode === 'canvas' ? canvasSearchQuery : storeSearchQuery;
  const setSearchQuery = mode === 'canvas' ? setCanvasSearchQuery : storeSetSearchQuery;

  // ★ LH-HOST：canvas 遇到特殊视图时仅显示层 fallback 到 root，不写回全局 store
  const isCanvasPathBlocked =
    mode === 'canvas' && CANVAS_BLOCKED_VIEW_KINDS.has(currentPath.viewKind);
  const effectivePath = isCanvasPathBlocked ? CANVAS_FALLBACK_PATH : currentPath;

  const currentPathDisplay = getFinderPathDisplayPath(effectivePath);
  const viewCapabilities = getViewCapabilities(effectivePath.viewKind);
  const currentCreatableFolderId = getCreatableFolderId(effectivePath);
  const baseQuickAccessType = getQuickAccessTypeFromPath(effectivePath) ?? null;
  const isTrashView = effectivePath.viewKind === 'trash';

  const { isInMemoryFolder, currentQuickAccessType, displayBreadcrumbs, getItemDisplayName } = useMemoryFolderDisplay({
    effectivePath,
    baseQuickAccessType,
    t,
  });
  // 「题目集」入口：全部题目集 / 跨题目集错题本（错题本里搜索框改搜错题）
  const [examsView, setExamsView] = useExamsView();
  const examsMistakesActive = currentQuickAccessType === 'exams' && mode !== 'canvas' && examsView === 'mistakes';
  const searchPlaceholder = examsMistakesActive
    ? t('mistakeBook.searchPlaceholder')
    : t(getSearchPlaceholderKey(effectivePath));
  const canCreateInCurrentView = viewCapabilities.canCreate;
  const canSearchInCurrentView = viewCapabilities.canSearch;
  const canDeleteInCurrentView = viewCapabilities.canDelete;
  const canMoveInCurrentView = viewCapabilities.canMove;
  const canAddToChatInCurrentView = viewCapabilities.canAddToChat;
  const canDragDropInCurrentView = viewCapabilities.canDragDrop;

  // ★ 搜索防抖处理：延迟 300ms 触发 API 调用，避免快速输入导致频繁请求
  const debouncedSearchQuery = useDebounce(searchQuery, 300);

  // ★ 最近访问记录 Store
  const addRecent = useRecentStore(state => state.addRecent);

  // Local state for QuickAccess collapse (折叠状态，不是隐藏)
  const [quickAccessCollapsed, setQuickAccessCollapsed] = useState(false);

  // ★ 记忆系统改造：树状图预览模式（搜索时自动切回列表）
  const [memoryTreeView, setMemoryTreeView] = useState(false);
  // 「笔记」智能文件夹的学习分组视图（Notion 式数据库视图：同一份列表的不同投影）
  const [notesLearningView, setNotesLearningView] = useNotesLearningView();
  // “今日”仅限制本次打开的范围，离开笔记或点击快捷入口恢复常规的近期复习。
  const onNotesRequest = useCallback((dueOnly: boolean) => {
    if (dueOnly) setNotesLearningView('due');
    else if (notesLearningView === 'due') setNotesLearningView('review');
  }, [notesLearningView, setNotesLearningView]);
  useEffect(() => {
    if (currentQuickAccessType !== 'notes') onNotesRequest(false);
  }, [currentQuickAccessType, onNotesRequest]);
  const [creatingLearningNote, setCreatingLearningNote] = useState(false);
  useEffect(() => {
    if (searchQuery.trim() && memoryTreeView) {
      setMemoryTreeView(false);
    }
  }, [searchQuery, memoryTreeView]);

  // ★ 收缩态强制折叠 QuickAccess
  const effectiveQuickAccessCollapsed = quickAccessCollapsed || isCollapsed;

  // P1-20: 移动端搜索框展开状态
  const [searchExpandSeq, setSearchExpandSeq] = useState(0);
  const [mobileSearchExpanded, setMobileSearchExpanded] = useState(false);

  const { mobileCreateMenuOpen, setMobileCreateMenuOpen, mobileCreateMenuTriggerRef } = useMobileCreateMenu();

  // ★ Canvas 模式多选模式状态
  const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);

  // ★ 2026-06-12（审阅问题 FE-S3）：触屏设备检测。
  // 触屏上没有 Cmd/Ctrl 修饰键，普通（非 canvas）视图也需要多选模式开关；
  // 桌面端同样支持显式多选切换，勾选条或点击文件可累加选择。
  const isTouchPrimary = useMediaQuery('(pointer: coarse)');
  const multiSelectActive = isMultiSelectMode;

  // 新文件夹只作为前端草稿显示；用户提交非空名称后才写入后端。
  const [pendingFolderDraft, setPendingFolderDraft] = useState<PendingFolderDraft | null>(null);
  const pendingFolderDraftRef = useRef<PendingFolderDraft | null>(null);
  const pendingFolderSequenceRef = useRef(0);
  pendingFolderDraftRef.current = pendingFolderDraft;
  
  // Context menu state
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [contextMenuPosition, setContextMenuPosition] = useState({ x: 0, y: 0 });
  const [contextMenuTarget, setContextMenuTarget] = useState<ContextMenuTarget>({ type: 'empty' });

  // ★ Quick Look：空格快速预览的当前项（null = 关闭）
  const [quickLookItem, setQuickLookItem] = useState<DstuNode | null>(null);
  const [displayQuickLookItem, setDisplayQuickLookItem] = useState<DstuNode | null>(null);

  // ★ 快捷访问「收藏」徽标真数据（undefined = 未加载，不显示假 0）
  const [favoriteCount, setFavoriteCount] = useState<number | undefined>(undefined);

  // ★ 删除确认对话框状态：仅永久删 / 清空 / 回收站批永久删（软删走 Undo toast）
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmTarget | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  
  // Batch operation state
  const [isBatchProcessing, setIsBatchProcessing] = useState(false);
  const [moveDialogOpen, setMoveDialogOpen] = useState(false);
  // ★ 2026-06-12（审阅问题 FE-M4）：右键"移动到…"的目标集合；null 表示使用当前多选集合
  const [moveTargetIds, setMoveTargetIds] = useState<Set<string> | null>(null);
  
  // ★ 教材导入进度状态
  const [importProgress, setImportProgress] = useState<ImportProgressState>({
    isImporting: false,
    fileName: '',
    stage: 'hashing',
    progress: 0,
  });

  // ★ 2026-06-12（审阅问题 FE-M5）：附件批量导入进度（非模态横幅）
  const [attachImportProgress, setAttachImportProgress] = useState<{ done: number; total: number } | null>(null);
  
  // Inline editing state (from store)
  const {
    inlineEdit,
    startInlineEdit,
    cancelInlineEdit,
  } = finderStore();
  
  // Container ref for keyboard shortcuts scope
  const containerRef = useRef<HTMLDivElement>(null);
  const finderFileInputRef = useRef<HTMLInputElement>(null);

  // ★ MEDIUM-004/005: 组件卸载标志，防止内存泄漏
  const isMountedRef = useRef(true);

  // UnifiedDragDropZone hands each batch to just one of the two import routes.
  const pathsDropHandledRef = useRef(false);
  const softDeleteUndoGenRef = useRef(0);
  const softDeleteUndoInFlightRef = useRef(false);

  // ★ VFS 上下文注入 Hook（用于批量添加到对话）
  const { injectToChat, getReferenceTarget, canInject, isInjecting } = useVfsContextInject({
    // When the target is already active, session navigation alone leaves the mobile library over chat.
    onOpenChat: mode === 'canvas' && isSmallScreen ? onClose : undefined,
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // canvas 的列表/选中/搜索仍是本地态，导航后需要跟着清一次
  const resetCanvasLocalSelection = useCallback(() => {
    setCanvasSelectedIds(new Set());
    setCanvasLastSelectedId(null);
  }, []);
  const resetCanvasLocalState = useCallback(() => {
    resetCanvasLocalSelection();
    setCanvasSearchQuery('');
  }, [resetCanvasLocalSelection]);

  const navigateCanvasTo = useCallback((path: FinderPath) => {
    storeNavigateTo(path);
    resetCanvasLocalState();
  }, [storeNavigateTo, resetCanvasLocalState]);

  const enterCanvasFolder = useCallback(async (folderId: string, folderName?: string, folderPath?: string) => {
    await storeEnterFolder(folderId, folderName, folderPath);
    resetCanvasLocalState();
  }, [storeEnterFolder, resetCanvasLocalState]);

  const goCanvasBack = useCallback(() => {
    storeGoBack();
    resetCanvasLocalSelection();
  }, [storeGoBack, resetCanvasLocalSelection]);

  const goCanvasForward = useCallback(() => {
    storeGoForward();
    resetCanvasLocalSelection();
  }, [storeGoForward, resetCanvasLocalSelection]);

  const jumpCanvasToBreadcrumb = useCallback((index: number) => {
    storeJumpToBreadcrumb(index);
    resetCanvasLocalState();
  }, [storeJumpToBreadcrumb, resetCanvasLocalState]);

  const navigateCanvasQuickAccess = useCallback((type: QuickAccessType) => {
    storeQuickAccessNavigate(type);
    resetCanvasLocalState();
  }, [storeQuickAccessNavigate, resetCanvasLocalState]);

  const goCanvasUp = useCallback(() => {
    storeGoUp();
    resetCanvasLocalState();
  }, [storeGoUp, resetCanvasLocalState]);

  const goBack = mode === 'canvas' ? goCanvasBack : storeGoBack;
  const goForward = mode === 'canvas' ? goCanvasForward : storeGoForward;
  const jumpToBreadcrumb = mode === 'canvas' ? jumpCanvasToBreadcrumb : storeJumpToBreadcrumb;
  const enterFolder = mode === 'canvas' ? enterCanvasFolder : storeEnterFolder;
  const navigateTo = mode === 'canvas' ? navigateCanvasTo : storeNavigateTo;
  const quickAccessNavigate = mode === 'canvas' ? navigateCanvasQuickAccess : storeQuickAccessNavigate;
  const goUp = mode === 'canvas' ? goCanvasUp : storeGoUp;

  const select = useCallback((id: string, selectionMode: 'single' | 'toggle' | 'range') => {
    if (mode !== 'canvas') {
      storeSelect(id, selectionMode);
      return;
    }
    setCanvasSelectedIds((previous) => {
      if (selectionMode === 'single') {
        setCanvasLastSelectedId(id);
        return new Set([id]);
      }
      if (selectionMode === 'toggle') {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setCanvasLastSelectedId(id);
        return next;
      }
      const anchor = canvasLastSelectedId;
      const anchorIndex = items.findIndex((item) => item.id === anchor);
      const currentIndex = items.findIndex((item) => item.id === id);
      if (anchorIndex === -1 || currentIndex === -1) {
        setCanvasLastSelectedId(id);
        return new Set([id]);
      }
      return new Set(items.slice(Math.min(anchorIndex, currentIndex), Math.max(anchorIndex, currentIndex) + 1).map((item) => item.id));
    });
  }, [canvasLastSelectedId, items, mode, storeSelect]);

  const selectAll = useCallback(() => {
    if (mode === 'canvas') setCanvasSelectedIds(new Set(items.map((item) => item.id)));
    else storeSelectAll();
  }, [items, mode, storeSelectAll]);
  const clearSelection = useCallback(() => {
    if (mode === 'canvas') {
      setCanvasSelectedIds(new Set());
      setCanvasLastSelectedId(null);
    } else storeClearSelection();
  }, [mode, storeClearSelection]);
  const setSelectedIds = useCallback((ids: Set<string>) => {
    if (mode === 'canvas') setCanvasSelectedIds(ids);
    else storeSetSelectedIds(ids);
  }, [mode, storeSetSelectedIds]);

  const refreshCanvas = useCallback(() => refreshCanvasList({
    isMountedRef,
    canvasRequestIdRef,
    currentPath,
    canvasSearchQuery,
    setCanvasIsLoading,
    setCanvasError,
    queryItemsForPath,
    setCanvasItems,
    setCanvasSelectedIds,
    canvasLastSelectedId,
    setCanvasLastSelectedId,
  }), [canvasLastSelectedId, currentPath, canvasSearchQuery, queryItemsForPath]);

  useFinderHostLifecycle({ mode, sessionActive, hostId, currentPath, canvasSearchQuery, refreshCanvas });

  // ★ 2026-01-15: 完全移除双向同步逻辑
  // 原因：LearningHubNavigationContext 现在直接使用 finderStore 的历史栈（goBack/goForward）
  // 不再需要 navContext ↔ finderStore 的同步，因为它们现在共享同一个数据源
  // 这彻底解决了两个历史栈互相干扰导致的循环问题

  const lastLoadSignatureRef = useRef<string | null>(null);
  useEffect(() => runFinderLoadEffect({
    mode,
    sessionActive,
    searchQuery,
    debouncedSearchQuery,
    currentPath: { viewKind: currentPath.viewKind, folderId: currentPath.folderId, typeFilter: currentPath.typeFilter },
    lastLoadSignatureRef,
    currentPathDisplay,
    finderRefresh,
    isMountedRef,
    finderStore,
  }), [mode, sessionActive, currentPathDisplay, currentPath.viewKind, currentPath.folderId, currentPath.typeFilter, debouncedSearchQuery, searchQuery, finderRefresh, finderStore]);

  const handleRefresh = useCallback(async () => {
    if (mode === 'canvas') {
      if (!isMountedRef.current) return;
      await refreshCanvas();
    } else {
      await finderRefresh();
    }
  }, [finderRefresh, mode, refreshCanvas]);

  // ★ 2026-06-12（审阅问题 FE-S1）：文件变更事件触发的后台刷新使用静默模式，
  // 保留当前列表展示直至新数据到达（stale-while-revalidate），不打断浏览。
  const handleSilentRefresh = useCallback(async () => {
    if (!isMountedRef.current) return;
    if (mode === 'canvas') await refreshCanvas();
    else await finderRefresh({ silent: true });
  }, [finderRefresh, mode, refreshCanvas]);

  useDstuWatchRefresh({ sessionActive, currentPath, handleSilentRefresh, mode, finderStore });

  useEffect(() => subscribeFavoriteCount({ mode, sessionActive, isMountedRef, setFavoriteCount }), [mode, sessionActive]);

  // ★ Quick Look 与列表同步：项被删除/移出视图时关闭，改名/刷新时更新引用
  useEffect(() => {
    if (!quickLookItem) {
      setDisplayQuickLookItem(null);
      return;
    }
    const updated = items.find((item) => item.id === quickLookItem.id);
    if (!updated) {
      setQuickLookItem(null);
      setDisplayQuickLookItem(null);
    } else if (updated !== quickLookItem) {
      setQuickLookItem(updated);
    }
  }, [items, quickLookItem]);

  useEffect(() => {
    if (!quickLookItem) {
      setDisplayQuickLookItem(null);
      return;
    }
    let cancelled = false;
    setDisplayQuickLookItem(quickLookItem);
    void enrichQuickLookNode(quickLookItem, { currentPath, t }).then((enriched) => {
      if (!cancelled) {
        setDisplayQuickLookItem(enriched);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentPath, quickLookItem, t]);

  const ensureCreatableView = useCallback(() => {
    if (canCreateInCurrentView) {
      return true;
    }
    showGlobalNotification('warning', t('finder.create.notAllowedHere'));
    return false;
  }, [canCreateInCurrentView, t]);

  const handleNewFolder = useCallback(() => beginPendingFolderDraft({
    ensureCreatableView,
    isMountedRef,
    cancelInlineEdit,
    clearSelection,
    pendingFolderSequenceRef,
    currentCreatableFolderId,
    pendingFolderDraftRef,
    setPendingFolderDraft,
    startInlineEdit,
  }), [cancelInlineEdit, clearSelection, currentCreatableFolderId, ensureCreatableView, startInlineEdit]);

  const { importMarkdownPathNotes, importMarkdownFileObjects, notifyMarkdownImportResult, openImportedMarkdownNote } = useMarkdownNoteImport({
    currentCreatableFolderId,
    t,
    onOpenApp,
  });

  const handleImportMarkdownNote = useCallback((folderId: string | null = currentCreatableFolderId) => importMarkdownNoteFromDialog({
    ensureCreatableView,
    t,
    importMarkdownPathNotes,
    importMarkdownFileObjects,
    isMountedRef,
    handleRefresh,
    openImportedMarkdownNote,
    notifyMarkdownImportResult,
  }, folderId), [currentCreatableFolderId, ensureCreatableView, handleRefresh, importMarkdownPathNotes, importMarkdownFileObjects, notifyMarkdownImportResult, openImportedMarkdownNote, t]);

  const handleReferenceToChat = useSidebarReferenceToChat({ folderId: effectivePath.folderId, isSmallScreen, injectToChat, onReferenceToChat, t });

  const handleQuickAccessNavigate = useQuickAccessNavigation({ enterFolder, quickAccessNavigate, t, mode, sessionActive, onNotesRequest });

  const effectiveOnOpenApp = useCallback<NonNullable<LearningHubSidebarProps['onOpenApp']>>(
    (resource) => {
      if (attachOnClick) {
        void handleReferenceToChat({ type: 'resource', resource }).then((ok) => {
          if (ok && isSmallScreen && resource.type !== 'note') {
            onClose?.();
          }
        });
        return;
      }
      onOpenApp?.(resource);
    },
    [attachOnClick, handleReferenceToChat, isSmallScreen, onClose, onOpenApp],
  );

  const { handleOpen, handleQuickLookOpen, handleOpenMany } = createOpenHandlers({
    currentPath,
    addRecent,
    handleQuickAccessNavigate,
    enterFolder,
    onOpenApp: attachOnClick || onOpenApp ? effectiveOnOpenApp : undefined,
    onOpenPreview,
    setQuickLookItem,
    t,
  });

  const focusSearchInput = useCallback(() => {
    setQuickAccessCollapsed(false);
    if (!isSmallScreen && mode === 'fullscreen') {
      setSearchExpandSeq((seq) => seq + 1);
      return;
    }
    if (isSmallScreen) {
      setMobileSearchExpanded(true);
    }
    window.setTimeout(() => {
      const input = (quickAccessPortalTarget ?? containerRef.current)?.querySelector<HTMLInputElement>('input[type="search"]');
      if (input) {
        input.focus();
        input.select();
      }
    }, 0);
  }, [isSmallScreen, mode, quickAccessPortalTarget]);

  useCommandEvents(
    {
      'learningHub:create-folder': () => {
        handleNewFolder();
      },
      'learningHub:focus-search': () => {
        focusSearchInput();
      },
    },
    commandEventsEnabled,
  );

  // An unconfirmed selection expires on navigation, including A → B → A.
  // A confirmed drop keeps its original destination, but must not open a
  // preview or refresh another host's list after the user has moved on.
  const activeSpaceId = useStudySpaceStore(state => state.activeSpaceId);
  const importTarget = useMemo(() => ({
    hostId, mode, activeSpaceId, sessionActive, viewKind: currentPath.viewKind,
    folderId: currentPath.folderId, typeFilter: currentPath.typeFilter,
  }), [hostId, mode, activeSpaceId, sessionActive, currentPath.viewKind, currentPath.folderId, currentPath.typeFilter]);
  const activeImportTarget = useRef<typeof importTarget | null>(null);
  const pickerState = useRef<'open' | 'returned' | null>(null);
  useLayoutEffect(() => {
    activeImportTarget.current = importTarget;
    const input = finderFileInputRef.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopTimer = () => clearTimeout(timer);
    const release = () => {
      stopTimer();
      pickerState.current = null;
    };
    // The empty-state button can click the resident input directly.
    const start = (event: MouseEvent) => {
      if (pickerState.current === 'open') {
        event.preventDefault();
        return;
      }
      pickerState.current = 'open';
    };
    const handleFocus = () => {
      // Some WebViews omit cancel and return focus before change.
      if (pickerState.current !== 'open' || !input) return;
      stopTimer();
      timer = setTimeout(() => {
        if (input.files?.length) input.dispatchEvent(new Event('change', { bubbles: true }));
        // Unlock a new click even when cancel is missing. A cloud provider
        // may still deliver change later on the same, unchanged target.
        else pickerState.current = 'returned';
      }, 400);
    };
    input?.addEventListener('click', start);
    input?.addEventListener('cancel', release);
    input?.addEventListener('change', stopTimer);
    const removeFocus = addTypedEventListener('focus', handleFocus);
    return () => {
      activeImportTarget.current = null;
      release();
      input?.removeEventListener('click', start);
      input?.removeEventListener('cancel', release);
      input?.removeEventListener('change', stopTimer);
      removeFocus();
    };
  }, [importTarget]);
  const isCurrentImportTarget = useCallback(() => {
    if (activeImportTarget.current !== importTarget || importTarget.sessionActive === false || !isMountedRef.current) return false;
    const path = finderStore.getState().currentPath;
    return path.folderId === importTarget.folderId && path.viewKind === importTarget.viewKind
      && path.typeFilter === importTarget.typeFilter && useStudySpaceStore.getState().activeSpaceId === importTarget.activeSpaceId;
  }, [finderStore, importTarget]);
  const refreshImportedFolder = useCallback(async () => {
    if (isCurrentImportTarget()) await handleRefresh();
  }, [isCurrentImportTarget, handleRefresh]);
  const openImportedResource = useCallback((item: ResourceListItem) => {
    if (isCurrentImportTarget()) onOpenApp?.(item);
  }, [isCurrentImportTarget, onOpenApp]);
  const openImportedNote = useCallback((node: DstuNode | null) => {
    if (isCurrentImportTarget()) openImportedMarkdownNote(node);
  }, [isCurrentImportTarget, openImportedMarkdownNote]);

  const importPaths = useCallback((paths: string[]) => importPathsIntoLibrary({
    importProgress: { isImporting: importProgress.isImporting },
    currentPath,
    t,
    currentCreatableFolderId,
    importMarkdownPathNotes,
    isMountedRef,
    setImportProgress,
    setAttachImportProgress,
    handleRefresh: refreshImportedFolder,
    openImportedMarkdownNote: openImportedNote,
    onOpenApp: openImportedResource,
  }, paths), [currentCreatableFolderId, currentPath, importMarkdownPathNotes, importProgress.isImporting, openImportedNote, t, refreshImportedFolder, openImportedResource]);

  /**
   * 处理 Tauri 原生文件路径拖拽（优先路径，性能更好）
   */
  const handlePathsDrop = useMemo(() => Object.assign(async (paths: string[]) => {
    if (paths.length === 0) return;
    // 回收站/特殊视图不允许拖入
    if (isDragDropBlockedView(currentPath)) {
      showGlobalNotification('warning', t('finder.dragDrop.notAllowedHere'));
      return;
    }
    await importPaths(paths);
  }, {
    // Keep the receiver identity independent of callback churn during Web staging.
    library: { target: importTarget, extensions: libraryDropExtensions },
  }), [currentPath, importPaths, importTarget, t]);

  const importFileObjects = useCallback((files: File[], fromPicker = false) => importDroppedFiles({
    pathsDropHandledRef,
    currentPath,
    t,
    importMarkdownFileObjects,
    currentCreatableFolderId,
    isMountedRef,
    setAttachImportProgress,
    handleRefresh: refreshImportedFolder,
    openImportedMarkdownNote: openImportedNote,
    onOpenApp: openImportedResource,
  }, files, fromPicker), [currentCreatableFolderId, currentPath, refreshImportedFolder, importMarkdownFileObjects, openImportedNote, openImportedResource, t]);

  const handleFilesDrop = useCallback((files: File[]) => importFileObjects(files), [importFileObjects]);

  const {
    handleNewNote,
    handleNewExam,
    handleNewTextbook,
    handleNewTranslation,
    handleNewEssay,
    handleNewMindMap,
  } = createResourceCreators({
    ensureCreatableView,
    currentCreatableFolderId,
    isMountedRef,
    t,
    handleRefresh,
    onOpenApp,
    setSelectedIds,
    importProgress,
    importPaths: async (paths) => { if (isCurrentImportTarget()) await importPaths(paths); },
    importFiles: async (files) => { if (isCurrentImportTarget()) await importFileObjects(files, true); },
    openWebFileInput: () => {
      if (!isCurrentImportTarget() || pickerState.current === 'open') return true;
      const input = finderFileInputRef.current;
      if (!input || !input.isConnected) return false;
      try {
        input.value = '';
        input.click();
        return true;
      } catch {
        pickerState.current = null;
        return false;
      }
    },
  });

  const handleImportIndependent = useCallback(() => {
    const folderId = currentCreatableFolderId;
    if (!folderId || !ensureCreatableView()) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      if (!files.length) return;
      void importIndependentFiles(files, folderId, t, isMountedRef, handleRefresh).catch((err: unknown) => {
        showGlobalNotification('error', t('finder.dragDrop.importFailed'), String(err));
      });
    };
    input.click();
  }, [currentCreatableFolderId, ensureCreatableView, handleRefresh, t]);

  const handleWebFileInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!pickerState.current) return;
    pickerState.current = null;
    if (!files.length || !isCurrentImportTarget()) return;
    void importFileObjects(files, true).catch((err: unknown) => {
      showGlobalNotification(
        'error',
        t('finder.dragDrop.importFailed'),
        err instanceof Error ? err.message : String(err),
      );
    });
  }, [importFileObjects, isCurrentImportTarget, t]);

  // 是否允许拖拽导入（排除回收站、特殊视图等）
  const isDragDropEnabled = mode !== 'canvas' && sessionActive !== false && canDragDropInCurrentView;

  const { handleContextMenu, handleContainerContextMenu, handleEmptyStateCreate } = createContextMenuHandlers({
    setContextMenuPosition,
    currentPath,
    setContextMenuTarget,
    setContextMenuOpen,
    effectivePath,
    handleNewNote,
    handleNewExam,
    handleNewTranslation,
    handleNewEssay,
    handleNewMindMap,
  });

  // 右键菜单 - 进入文件夹
  const handleOpenFolder = useCallback((folderId: string) => {
    const folder = items.find(i => i.id === folderId && i.type === 'folder');
    if (folder) {
      // ★ 27-DSTU统一虚拟路径架构改造：传递后端返回的 path
      enterFolder(folderId, folder.name, folder.path);
    }
  }, [items, enterFolder]);

  const showSoftDeleteUndoToast = useCallback((
    targets: SoftDeleteTarget[],
    opts?: { refCount?: number }
  ) => showSoftDeleteUndo({ softDeleteUndoGenRef, t, softDeleteUndoInFlightRef, isMountedRef, handleRefresh }, targets, opts), [t, handleRefresh]);

  const handleDeleteFolder = useCallback((folderId: string) => deleteFolderToTrash({
    canDeleteInCurrentView,
    items,
    isMountedRef,
    showSoftDeleteUndoToast,
    handleRefresh,
  }, folderId), [canDeleteInCurrentView, items, handleRefresh, showSoftDeleteUndoToast]);

  const handleDeleteResource = useCallback((resource: ResourceListItem) => deleteResourceToTrash({
    canDeleteInCurrentView,
    items,
    t,
    isMountedRef,
    showSoftDeleteUndoToast,
    handleRefresh,
  }, resource), [canDeleteInCurrentView, items, t, handleRefresh, showSoftDeleteUndoToast]);

  const handleToggleFavorite = useCallback((resource: ResourceListItem) => toggleResourceFavorite({
    items,
    t,
    isMountedRef,
    handleRefresh,
  }, resource), [items, t, handleRefresh]);

  // 右键菜单 - 导出资源
  // ★ 2026-07-08：实现抽取到 utils/exportResource.ts，与命令面板「导出当前笔记」共用
  const handleExportResource = useCallback(async (resource: ResourceListItem) => {
    await exportResourceById(resource.id, t);
  }, [t]);

  // 右键菜单 - 文件夹批量导出为 ZIP（后端遍历子资源打包）
  const handleExportFolder = useCallback(async (folderId: string) => {
    await exportResourceById(folderId, t);
  }, [t]);

  // 右键菜单 - 开始文件夹内联编辑
  const handleOpenRenameDialog = useCallback((folderId: string) => {
    const folderName = items.find(i => i.id === folderId)?.name
      ?? (contextMenuTarget.type === 'folder' && contextMenuTarget.folder.folder.id === folderId
        ? contextMenuTarget.folder.folder.title
        : undefined);
    if (folderName !== undefined) {
      setSelectedIds(new Set([folderId]));
      startInlineEdit(folderId, 'folder', folderName);
    }
  }, [contextMenuTarget, items, setSelectedIds, startInlineEdit]);

  // 右键菜单 - 开始资源内联编辑
  const handleOpenRenameResourceDialog = useCallback((resource: ResourceListItem) => {
    setSelectedIds(new Set([resource.id]));
    startInlineEdit(resource.id, 'resource', resource.title);
  }, [setSelectedIds, startInlineEdit]);

  // 内联编辑确认处理
  const handleInlineEditConfirm = useCallback((itemId: string, newName: string) => confirmInlineEdit({
    cancelInlineEdit,
    pendingFolderDraftRef,
    setPendingFolderDraft,
    isMountedRef,
    t,
    handleRefresh,
    items,
    inlineEdit: { editingType: inlineEdit.editingType },
    mode,
  }, itemId, newName), [items, inlineEdit.editingType, t, handleRefresh, cancelInlineEdit, mode]);

  // 内联编辑取消处理
  const handleInlineEditCancel = useCallback((itemId: string) => {
    if (isPendingFolderId(itemId)) {
      if (pendingFolderDraftRef.current?.node.id !== itemId) return;
      pendingFolderDraftRef.current = null;
      setPendingFolderDraft(null);
    }
    if (finderStore.getState().inlineEdit.editingId === itemId) {
      cancelInlineEdit();
    }
  }, [cancelInlineEdit, finderStore]);

  useEffect(() => {
    if (!pendingFolderDraft) return;
    setPendingFolderDraft(null);
    pendingFolderDraftRef.current = null;
    if (isPendingFolderId(finderStore.getState().inlineEdit.editingId)) {
      cancelInlineEdit();
    }
    // 路径变化后草稿不应跟随到另一个文件夹。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPathDisplay]);

  const displayedItems = useMemo(
    () => pendingFolderDraft ? [pendingFolderDraft.node, ...items] : items,
    [items, pendingFolderDraft]
  );

  // 智能文件夹、搜索和收藏等视图可混合多个目录，移动前须逐项查询实际父目录。
  // undefined 表示来源待查，null 专指根目录。
  const canRecordMoveUndo = mode !== 'canvas' && canMoveInCurrentView;
  const moveUndoSourceFolderId = effectivePath.viewKind === 'folder' && !effectivePath.typeFilter && !isSearching
    ? currentCreatableFolderId
    : undefined;

  const handleMoveItem = useCallback((itemId: string, targetFolderId: string | null) => moveSingleItem({
    items,
    canRecordMoveUndo,
    moveUndoSourceFolderId,
    isMountedRef,
    t,
    handleRefresh,
  }, itemId, targetFolderId), [items, t, handleRefresh, canRecordMoveUndo, moveUndoSourceFolderId]);

  const handleMoveItems = useCallback((itemIds: string[], targetFolderId: string | null) => moveMultipleItems({
    items,
    t,
    canRecordMoveUndo,
    moveUndoSourceFolderId,
    isMountedRef,
    clearSelection,
    handleRefresh,
  }, itemIds, targetFolderId), [items, t, clearSelection, handleRefresh, canRecordMoveUndo, moveUndoSourceFolderId]);

  const {
    clipboardCount,
    getSelectedNodes,
    resolveContextTargetNodes,
    handleCopyFromContextMenu,
    handleCopySelection,
  } = useClipboardSelection({ displayedItems, selectedIds, t });

  // 粘贴/制造副本门禁：仅真实文件夹导航（root / 子文件夹）。
  // 智能文件夹（typeFilter）目的地会退化为根目录且可能被过滤隐藏，不开放。
  const canPasteHere =
    mode !== 'canvas' &&
    canCreateInCurrentView &&
    effectivePath.viewKind === 'folder' &&
    !effectivePath.typeFilter;

  const executeCopyEntries = useCallback((
    entries: FinderClipboardEntry[],
    destFolderId: string | null,
    successKey: CopySuccessKey,
  ) => copyEntriesToFolder({ setIsBatchProcessing, isMountedRef, t, handleRefresh }, entries, destFolderId, successKey), [t, handleRefresh]);

  const { handlePaste, handleDuplicateFromContextMenu, handleDuplicateSelection } = useClipboardPasteActions({
    canPasteHere,
    currentCreatableFolderId,
    executeCopyEntries,
    resolveContextTargetNodes,
    getSelectedNodes,
  });

  const { parentDropTargets, specialDropTargets } = useDropTargets({
    canDragDropInCurrentView,
    mode,
    effectivePath,
    displayBreadcrumbs,
    t,
  });

  const handleSpecialDrop = useCallback((targetId: 'favorites' | 'trash', itemIds: string[]) => dropOnSpecialTarget({
    items,
    isMountedRef,
    t,
    handleRefresh,
    clearSelection,
    canDeleteInCurrentView,
    setIsBatchProcessing,
    showSoftDeleteUndoToast,
  }, targetId, itemIds), [items, t, handleRefresh, clearSelection, canDeleteInCurrentView, showSoftDeleteUndoToast]);

  // 批量全选 - 使用 store 的 selectAll
  const handleSelectAll = useCallback(() => {

    selectAll();
  }, [selectAll]);

  // 清除选择 - 使用 store 的 clearSelection
  const handleClearSelection = useCallback(() => {
    clearSelection();
  }, [clearSelection]);

  // 多选模式切换（与旧次顶栏按钮同一语义；移动端聊天内嵌模式改由全局顶栏触发）
  const toggleMultiSelect = useCallback(() => {
    if (isMultiSelectMode) {
      setIsMultiSelectMode(false);
      handleClearSelection();
    } else {
      setIsMultiSelectMode(true);
    }
  }, [isMultiSelectMode, handleClearSelection]);

  useMultiSelectBridge({ multiSelectToggleRef, toggleMultiSelect, onMultiSelectModeChange, isMultiSelectMode });

  // Back ends selection in the visible library before leaving the directory or app.
  const hasSelection = selectedIds.size > 0;
  useEffect(() => {
    if (mode !== 'fullscreen' || !isSmallScreen || !commandEventsEnabled || isCollapsed) return;
    if (!isMultiSelectMode && !hasSelection) return;
    return registerBackHandler(() => {
      if (isMultiSelectMode) toggleMultiSelect();
      else handleClearSelection();
      return true;
    }, BACK_PRIORITY.view);
  }, [mode, isSmallScreen, commandEventsEnabled, isCollapsed, isMultiSelectMode, hasSelection, toggleMultiSelect, handleClearSelection]);

  const executeBatchDelete = useCallback((idsToDelete: Set<string>) => executeBatchSoftDelete({
    setIsBatchProcessing,
    items,
    t,
    isMountedRef,
    showSoftDeleteUndoToast,
    clearSelection,
    setSelectedIds,
    handleRefresh,
  }, idsToDelete), [items, t, clearSelection, setSelectedIds, handleRefresh, showSoftDeleteUndoToast]);

  // 批量删除：非 trash 直接软删；trash 仍 DsAlert 永久删
  const handleBatchDelete = useCallback(() => {
    if (selectedIds.size === 0 || !canDeleteInCurrentView) return;

    if (isTrashView) {
      setDeleteTarget({
        type: 'batch',
        batchIds: new Set(selectedIds),
        message: t('finder.trash.confirmBatchPermanentDelete', {
          count: selectedIds.size,
        }),
      });
      setDeleteConfirmOpen(true);
      return;
    }

    void executeBatchDelete(new Set(selectedIds));
  }, [selectedIds, t, isTrashView, canDeleteInCurrentView, executeBatchDelete]);

  const handleRestoreItem = useCallback((id: string, itemType: string) => restoreTrashItem({
    isMountedRef,
    t,
    handleRefresh,
  }, id, itemType), [t, handleRefresh]);

  const handleBatchRestore = useCallback(async () => {
    if (!isTrashView || isBatchProcessing || selectedIds.size === 0) return;
    const targets = items.filter((item) => selectedIds.has(item.id));
    if (targets.length === 0) return;
    setIsBatchProcessing(true);
    try {
      await restoreTrashBatch({ isMountedRef, t, handleRefresh }, targets, () => queryItemsForPath(currentPath));
    } finally {
      if (isMountedRef.current) setIsBatchProcessing(false);
    }
  }, [isTrashView, isBatchProcessing, selectedIds, items, t, handleRefresh, queryItemsForPath, currentPath]);

  // 永久删除项目
  const handlePermanentDeleteItem = useCallback((id: string, itemType: string) => {
    // ★ 使用 AlertDialog 替代 window.confirm
    setDeleteTarget({
      type: 'permanent',
      permanentDeleteInfo: { id, itemType },
      message: t('finder.trash.confirmPermanentDelete'),
    });
    setDeleteConfirmOpen(true);
  }, [t]);

  const executePermanentDelete = useCallback((id: string, itemType: string) => permanentlyDeleteTrashItem({
    isMountedRef,
    t,
    handleRefresh,
  }, id, itemType), [t, handleRefresh]);

  const executeBatchPermanentDelete = useCallback(async () => {
    if (!isTrashView || selectedIds.size === 0 || !canDeleteInCurrentView) return;
    setIsBatchProcessing(true);
    try {
      await permanentlyDeleteTrashBatch(
        { items, isMountedRef, t, clearSelection, handleRefresh },
        new Set(selectedIds),
      );
    } finally {
      if (isMountedRef.current) setIsBatchProcessing(false);
    }
  }, [isTrashView, selectedIds, canDeleteInCurrentView, items, t, clearSelection, handleRefresh]);

  // 清空回收站
  const handleEmptyTrash = useCallback(() => {
    // ★ 使用 AlertDialog 替代 window.confirm
    setDeleteTarget({
      type: 'emptyTrash',
      message: t('finder.trash.emptyConfirm'),
    });
    setDeleteConfirmOpen(true);
  }, [t]);

  const executeEmptyTrash = useCallback(() => emptyTrashBin({
    isMountedRef,
    softDeleteUndoGenRef,
    isTrashView,
    items,
    t,
    handleRefresh,
  }), [t, handleRefresh, isTrashView, items]);

  const handleConfirmDelete = useCallback(() => confirmPendingDelete({
    deleteTarget,
    setIsDeleting,
    items,
    isMountedRef,
    t,
    clearSelection,
    handleRefresh,
    executePermanentDelete,
    executeEmptyTrash,
    setDeleteConfirmOpen,
    setDeleteTarget,
  }), [deleteTarget, executePermanentDelete, executeEmptyTrash, items, t, clearSelection, handleRefresh]);

  // 已作为资料导入的 Markdown → 笔记：新建同名笔记（当前文件夹）并打开，原文件移到回收站（可撤销）
  useEffect(() => {
    const handleConvert = async (event: Event) => {
      const detail = (event as CustomEvent<ConvertMarkdownToNoteDetail>).detail;
      if (!detail?.resourceId || typeof detail.content !== 'string') return;
      // 正文以一级标题开头时用它作笔记标题并从正文去掉，避免「标题 + 同名 H1」重复
      const { title, body } = splitLeadingMarkdownHeading(detail.content);
      const created = await notesDstuAdapter.importMarkdownContent(
        title ? `${title}.md` : detail.name,
        title ? body : detail.content,
        currentCreatableFolderId,
      );
      if (!isMountedRef.current) return;
      if (!created.ok) {
        showGlobalNotification('error', created.error.toUserMessage());
        return;
      }
      // 先打开新笔记，再把原文件移到回收站（标记为主动移除：标签照常关闭、不弹「已删除或已移动」警告）
      setSelectedIds(new Set([created.value.id]));
      openImportedMarkdownNote(created.value);
      markIntentionalRemoval(detail.resourceId);
      const removed = await dstu.deleteMany([`/${detail.resourceId}`]);
      if (!isMountedRef.current) return;
      handleRefresh();
      showGlobalNotification('success', t('finder.convertToNote.success', { name: created.value.name }));
      if (removed.ok && removed.value > 0) {
        showSoftDeleteUndoToast([{ id: detail.resourceId, type: 'textbook', name: detail.name }]);
      }
    };
    window.addEventListener(CONVERT_MARKDOWN_TO_NOTE_EVENT, handleConvert);
    return () => window.removeEventListener(CONVERT_MARKDOWN_TO_NOTE_EVENT, handleConvert);
  }, [currentCreatableFolderId, handleRefresh, openImportedMarkdownNote, setSelectedIds, showSoftDeleteUndoToast, t]);

  const handleMakeCards = useMakeCardsAction({ handleReferenceToChat, t });

  const handleBatchAddToChat = useCallback(() => batchAddSelectionToChat({
    selectedIds,
    canAddToChatInCurrentView,
    canInject,
    sessionId: getReferenceTarget()?.sessionId,
    t,
    setIsBatchProcessing,
    items,
    injectToChat,
    isMountedRef,
    clearSelection,
    setSelectedIds,
  }), [selectedIds, items, canInject, getReferenceTarget, injectToChat, t, clearSelection, setSelectedIds, canAddToChatInCurrentView]);

  // 批量移动（打开移动对话框）
  const handleBatchMove = useCallback(() => {
    if (selectedIds.size === 0 || !canMoveInCurrentView) return;
    setMoveTargetIds(null);
    setMoveDialogOpen(true);
  }, [selectedIds, canMoveInCurrentView]);

  // ★ 2026-06-12（审阅问题 FE-M4）：右键菜单"移动到…"
  // 若右键项属于多选集合则移动整个集合，否则只移动该项。
  const handleMoveTo = useCallback((target: ContextMenuTarget) => {
    if (!canMoveInCurrentView) return;
    let targetId: string | null = null;
    if (target.type === 'folder') {
      targetId = target.folder.folder.id;
    } else if (target.type === 'resource') {
      targetId = target.resource.id;
    } else if (target.type === 'folderItem') {
      targetId = target.item.itemId;
    }
    if (!targetId) return;

    if (selectedIds.size > 1 && selectedIds.has(targetId)) {
      setMoveTargetIds(null);
    } else {
      setMoveTargetIds(new Set([targetId]));
    }
    setMoveDialogOpen(true);
  }, [selectedIds, canMoveInCurrentView]);

  const handleBatchMoveConfirm = useCallback((targetFolderId: string | null) => confirmBatchMove({
    moveTargetIds,
    selectedIds,
    setIsBatchProcessing,
    items,
    t,
    canRecordMoveUndo,
    moveUndoSourceFolderId,
    isMountedRef,
    clearSelection,
    setSelectedIds,
    handleRefresh,
    setMoveTargetIds,
  }, targetFolderId), [moveTargetIds, selectedIds, items, t, clearSelection, setSelectedIds, handleRefresh, canRecordMoveUndo, moveUndoSourceFolderId]);

  const handleUndoLastOperation = useCallback(() => undoLastFinderOperation({
    isMountedRef,
    t,
    handleRefresh,
  }), [t, handleRefresh]);

  const onUnmountFromCurrentFolder = useCallback((mountId: string) => {
    const allMounts = Object.values(useStudySpaceStore.getState().mountsBySpaceId).flat();
    const matched = allMounts.find((m) => m.id === mountId);
    void useStudySpaceStore
      .getState()
      .unmountItemFromSpace(matched?.spaceId ?? '', { mountId })
      .then(() => {
        showGlobalNotification('success', t('spaceMount.unmountSuccess'));
        return handleRefresh();
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      });
  }, [handleRefresh, t]);

  // 键盘快捷键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => handleFinderKeyDown({
      containerRef,
      handleSelectAll,
      mode,
      handleUndoLastOperation,
      selectedIds,
      handleCopySelection,
      canPasteHere,
      clipboardCount,
      handlePaste,
      handleDuplicateSelection,
      currentPath: {
        viewKind: currentPath.viewKind,
        folderId: currentPath.folderId,
        breadcrumbs: { length: currentPath.breadcrumbs.length },
      },
      goUp,
      quickLookItem,
      canvasLastSelectedId,
      finderStore,
      displayedItems,
      setQuickLookItem,
      canDeleteInCurrentView,
      handleBatchDelete,
      handleClearSelection,
      isMultiSelectMode,
      toggleMultiSelect,
      searchQuery,
      setSearchQuery,
    }, e);
    
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedIds, handleSelectAll, handleBatchDelete, handleClearSelection, currentPath.viewKind, currentPath.folderId, currentPath.breadcrumbs.length, goUp, canDeleteInCurrentView, mode, quickLookItem, displayedItems, canvasLastSelectedId, isMultiSelectMode, toggleMultiSelect, searchQuery, setSearchQuery, handleUndoLastOperation, handleCopySelection, handlePaste, handleDuplicateSelection, canPasteHere, clipboardCount]);

  const shouldRenderQuickAccess = mode !== 'canvas' && (!isSmallScreen || Boolean(quickAccessPortalTarget));
  const quickAccessNode = shouldRenderQuickAccess ? (
    <FinderQuickAccess
      collapsed={quickAccessPortalTarget ? false : effectiveQuickAccessCollapsed}
      activeType={currentQuickAccessType}
      onNavigate={handleQuickAccessNavigate}
      onToggleCollapse={quickAccessPortalTarget ? undefined : () => setQuickAccessCollapsed(!quickAccessCollapsed)}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      searchPlaceholder={searchPlaceholder}
      searchDisabled={!canSearchInCurrentView}
      hideSearch={Boolean(quickAccessPortalTarget)}
      onNewFolder={handleNewFolder}
      onNewNote={handleNewNote}
      onNewLearningNote={() => setCreatingLearningNote(true)}
      onImportMarkdownNote={() => {
        void handleImportMarkdownNote();
      }}
      onNewExam={handleNewExam}
      onNewTextbook={handleNewTextbook}
      onImportIndependent={currentCreatableFolderId ? handleImportIndependent : undefined}
      onNewTranslation={handleNewTranslation}
      onNewEssay={handleNewEssay}
      onNewMindMap={handleNewMindMap}
      createDisabled={!canCreateInCurrentView}
      favoriteCount={favoriteCount}
      fillContainer={Boolean(quickAccessPortalTarget)}
    />
  ) : null;


  return { ...props, addRecent, attachImportProgress, baseQuickAccessType, canAddToChatInCurrentView, canCreateInCurrentView, canDeleteInCurrentView, canDragDropInCurrentView, canInject, canMoveInCurrentView, canPasteHere, canRecordMoveUndo, canSearchInCurrentView, cancelInlineEdit, canvasError, canvasIsLoading, canvasItems, canvasLastSelectedId, canvasRequestIdRef, canvasSearchQuery, canvasSelectedIds, clearSelection, clipboardCount, commandEventsEnabled, containerRef, contextMenuOpen, contextMenuPosition, contextMenuTarget, creatingLearningNote, currentCreatableFolderId, currentPath, currentPathDisplay, currentQuickAccessType, debouncedSearchQuery, deleteConfirmOpen, deleteTarget, displayBreadcrumbs, displayQuickLookItem, displayedItems, effectivePath, effectiveQuickAccessCollapsed, ensureCreatableView, enterCanvasFolder, enterFolder, error, examsMistakesActive, examsView, executeBatchDelete, executeBatchPermanentDelete, executeCopyEntries, executeEmptyTrash, executePermanentDelete, favoriteCount, finderFileInputRef, finderRefresh, finderStore, focusSearchInput, getItemDisplayName, getSelectedNodes, goBack, goCanvasBack, goCanvasForward, goCanvasUp, goForward, goUp, handleBatchAddToChat, handleBatchDelete, handleBatchMove, handleBatchMoveConfirm, handleBatchRestore, handleClearSelection, handleConfirmDelete, handleContainerContextMenu, handleContextMenu, handleCopyFromContextMenu, handleCopySelection, handleDeleteFolder, handleDeleteResource, handleDuplicateFromContextMenu, handleDuplicateSelection, handleEmptyStateCreate, handleEmptyTrash, handleExportFolder, handleExportResource, handleFilesDrop, handleImportMarkdownNote, handleInlineEditCancel, handleInlineEditConfirm, handleMakeCards, handleMoveItem, handleMoveItems, handleMoveTo, handleNewEssay, handleNewExam, handleNewFolder, handleNewMindMap, handleNewNote, handleNewTextbook, handleImportIndependent, handleNewTranslation, handleOpen, handleOpenFolder, handleOpenMany, handleOpenRenameDialog, handleOpenRenameResourceDialog, handlePaste, handlePathsDrop, handlePermanentDeleteItem, handleQuickAccessNavigate, handleQuickLookOpen, handleReferenceToChat, handleRefresh, handleRestoreItem, handleSelectAll, handleSilentRefresh, handleSpecialDrop, handleToggleFavorite, handleUndoLastOperation, handleWebFileInputChange, onUnmountFromCurrentFolder, history, historyIndex, importMarkdownFileObjects, importMarkdownPathNotes, importPaths, importProgress, injectToChat, inlineEdit, isBatchProcessing, isCanvasPathBlocked, isDeleting, isDragDropEnabled, isInMemoryFolder, isInjecting, isLearningHubViewActive, isLoading, isMountedRef, isMultiSelectMode, isSearching, isSmallScreen, isTouchPrimary, isTrashView, items, jumpCanvasToBreadcrumb, jumpToBreadcrumb, lastLoadSignatureRef, memoryTreeView, mobileCreateMenuOpen, mobileCreateMenuTriggerRef, mobileSearchExpanded, searchExpandSeq, moveDialogOpen, moveTargetIds, moveUndoSourceFolderId, multiSelectActive, navigateCanvasQuickAccess, navigateCanvasTo, navigateTo, notesLearningView, notifyMarkdownImportResult, openImportedMarkdownNote, parentDropTargets, pathsDropHandledRef, pendingFolderDraft, pendingFolderDraftRef, pendingFolderSequenceRef, queryItemsForPath, quickAccessCollapsed, quickAccessNavigate, quickAccessNode, quickLookItem, refreshCanvas, resetCanvasLocalSelection, resetCanvasLocalState, resolveContextTargetNodes, searchMeta, searchPlaceholder, searchQuery, select, selectAll, selectedIds, setAttachImportProgress, setCanvasError, setCanvasIsLoading, setCanvasItems, setCanvasLastSelectedId, setCanvasSearchQuery, setCanvasSelectedIds, setContextMenuOpen, setContextMenuPosition, setContextMenuTarget, setCreatingLearningNote, setDeleteConfirmOpen, setDeleteTarget, setExamsView, setFavoriteCount, setImportProgress, setIsBatchProcessing, setIsDeleting, setIsMultiSelectMode, setMemoryTreeView, setMobileCreateMenuOpen, setMobileSearchExpanded, setMoveDialogOpen, setMoveTargetIds, setNotesLearningView, setPendingFolderDraft, setQuickAccessCollapsed, setQuickLookItem, setSearchQuery, setSelectedIds, setSorting, setViewMode, shouldRenderQuickAccess, showSoftDeleteUndoToast, softDeleteUndoGenRef, softDeleteUndoInFlightRef, sortBy, sortOrder, specialDropTargets, startInlineEdit, storeClearSelection, storeCurrentPath, storeEnterFolder, storeError, storeGoBack, storeGoForward, storeGoUp, storeHistory, storeHistoryIndex, storeIsLoading, storeItems, storeJumpToBreadcrumb, storeNavigateTo, storeQuickAccessNavigate, storeSearchQuery, storeSelect, storeSelectAll, storeSelectedIds, storeSetSearchQuery, storeSetSelectedIds, t, toggleMultiSelect, viewCapabilities, viewMode };
}

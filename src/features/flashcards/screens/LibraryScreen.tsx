/**
 * 闪卡库：分页浏览内容卡，并在同一数据面操作对应的 FSRS 调度状态。
 * 支持防抖即时搜索、状态筛选 chips、客户端排序、多选批量操作（shift 连选）、
 * 行内展开编辑与行内删除确认 —— 全部内联交互，无弹窗。
 */
import React, { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BracketsCurly,
  CaretDoubleLeft,
  CaretDoubleRight,
  CaretLeft,
  CaretRight,
  CheckCircle,
  DotsThree,
  DownloadSimple,
  FloppyDisk,
  Funnel,
  ImageSquare,
  MagnifyingGlass,
  Pause,
  Play,
  Plus,
  PlusCircle,
  SlidersHorizontal,
  Stack,
  Trash,
  Tray,
  UploadSimple,
  Warning,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassFor32 } from '@/components/ui/coarseHit';
import { AppMenu, AppMenuTrigger, AppMenuContent, AppMenuItem } from '@/components/ui/app-menu/AppMenu';
import { AppSelect, type AppSelectOption } from '@/components/ui/app-menu';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMobileLayoutSafe } from '@/components/layout/MobileLayoutContext';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { cn } from '@/utils/cn';
import { UiPresence } from '@/components/ui/UiPresence';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Input } from '@/components/ui/shad/Input';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { listAnkiLibraryCards } from '@/utils/chatApi';
import type { AnkiLibraryCard, AnkiLibraryCardPatch, CustomAnkiTemplate } from '@/types';
import { templateManager } from '@/data/ankiTemplates';
import { summarizeCardMedia } from '../cardMathPreview';
import { hasValidCloze, insertClozeDeletion, nextClozeIndex } from '../cloze';
import { FSRS_LIBRARY_REFRESH_EVENT } from '../events';
import {
  FLASHCARDS_LIBRARY_PAGE_SIZE,
  FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS,
  libraryListParams,
  useFlashcardsLibraryStore,
  type LibrarySortKey,
  type LibraryStatusFilter,
} from '../store/libraryStore';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';
import { acceptsManualCard, getTemplateEditFields, type ReviewEditTemplate } from '../reviewCardEditFields';
import { hasMissingTemplateFields, TemplateFieldInputs } from '../components/TemplateFieldInputs';
import { useLatestCardLookup } from '../hooks/useLatestCardLookup';
import { createLibraryRowWindow } from '../library/libraryRowWindow';
import { LibraryCardRow } from '../library/LibraryCardRow';
import { useFlashcardsMobileChrome } from '../useFlashcardsMobileChrome';
import {
  countDueCards,
  matchesStatusFilter,
  parseTagsInput,
  partitionLibraryQueues,
  sortLibraryCards,
  toReviewContent,
} from '../library/libraryView';
import {
  clearPendingLibraryCardFocus,
  hydrateLibraryStoreFromViewState,
  peekPendingLibraryCardFocus,
  saveLibraryViewState,
  setLibraryReturnOrigin,
  subscribePendingLibraryCardFocus,
  type FlashcardsLibraryViewSnapshot,
} from '../library/libraryViewState';
import { buildDeckTree, flattenDeckTree } from '../library/deckTree';
import { LibraryDeckFilter } from '../library/LibraryDeckFilter';
import '../library/library.css';
import { exportLibraryApkg, exportLibraryCsv } from '../library/exportLibrary';
import { countCsvCardsByDeck, parseFlashcardsFromCsv } from '../library/csvFlashcards';
import {
  ImageOcclusionBuilderPanel,
  type ImageOcclusionBuilderSaveBridge,
  type OpenImageOcclusionBuilderDetail,
} from '@/components/anki/occlusion/ImageOcclusionBuilderPanel';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { usesAndroidSaf } from '@/utils/fileManager';
import { isWebUiShell } from '@/utils/platform';
import { isTauriEnvironment } from '@/utils/urlOpener';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const SEARCH_DEBOUNCE_MS = 180;
const BULK_DELETE_DISARM_MS = 4000;
const IMPORT_STUDY_LIMIT = 200;

interface PendingCsvImport {
  file?: File;
  rawText: string;
  fileName: string;
  firstRowIsHeader: boolean;
  frontColumn: number;
  backColumn: number | null;
  firstCard?: { front: string; back: string; tags: string[] };
  unclosedQuoteLine?: number;
  cardCount: number;
  skippedRows: number;
  deckBuckets: Array<{ csvDeck: string; count: number }>;
}

interface ApkgImportSummary {
  deckName: string;
  deckFilterPath: string | null;
  importedCards: number;
  reviewEnqueued: number;
  reviewWithHistory: number;
  reviewSuspended: number;
  mediaCount: number;
  mediaSkipped: number;
  documentId?: string;
  legacyCards?: AnkiLibraryCard[];
}

function importStudyLabel(t: Translate, count: number, starting: boolean): string {
  if (starting) return t('common:flashcards_import_banner.starting_study', { defaultValue: 'Starting study…' });
  if (!count) return t('common:flashcards_import_banner.all_suspended', { defaultValue: 'All cards suspended' });
  if (count > IMPORT_STUDY_LIMIT) {
    return t('common:flashcards_import_banner.study_first_batch', {
      count: IMPORT_STUDY_LIMIT, defaultValue: 'Study the first {{count}} cards',
    });
  }
  return t('common:flashcards_import_banner.start_studying', { defaultValue: 'Start Studying Now' });
}

export interface LibraryScreenProps {
  isActive?: boolean;
  /** 从今日屏移动顶栏「+ 新建卡片」跳转过来时自动打开新建表单 */
  autoOpenComposer?: boolean;
  autoOpenComposerMode?: 'basic' | 'cloze' | 'occlusion';
  autoOpenOcclusionDetail?: OpenImageOcclusionBuilderDetail;
  onAutoOpenComposerConsumed?: () => void;
}

interface LibrarySearchBarProps {
  storeQuery: string;
  placeholder: string;
  searchLabel: string;
  searchButtonText: string;
  showSearchButton: boolean;
  onPendingChange: (pending: boolean) => void;
  onSubmitSearch: (query: string, options?: { force?: boolean }) => Promise<boolean>;
}

/** 隔离输入草稿状态与防抖，避免每次击键触发整页及 100 行卡片重渲染。 */
const LibrarySearchBar: React.FC<LibrarySearchBarProps> = React.memo(({
  storeQuery,
  placeholder,
  searchLabel,
  searchButtonText,
  showSearchButton,
  onPendingChange,
  onSubmitSearch,
}) => {
  const [draftSearch, setDraftSearch] = useState(storeQuery);
  const [composing, setComposing] = useState(false);
  const prevStoreQueryRef = useRef(storeQuery);
  const userEditedRef = useRef(false);

  useEffect(() => {
    onPendingChange(composing || draftSearch.trim() !== storeQuery);
  }, [composing, draftSearch, storeQuery, onPendingChange]);

  useEffect(() => {
    if (prevStoreQueryRef.current !== storeQuery) {
      prevStoreQueryRef.current = storeQuery;
      userEditedRef.current = false;
      setDraftSearch((current) => (current.trim() === storeQuery ? current : storeQuery));
    }
  }, [storeQuery]);

  useEffect(() => {
    if (composing || !userEditedRef.current) return;
    if (draftSearch.trim() === storeQuery) {
      userEditedRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      if (!userEditedRef.current) return;
      userEditedRef.current = false;
      React.startTransition(() => {
        void onSubmitSearch(draftSearch);
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [composing, draftSearch, storeQuery, onSubmitSearch]);

  const handleSubmitNow = useCallback(() => {
    userEditedRef.current = false;
    React.startTransition(() => {
      void onSubmitSearch(draftSearch, { force: true });
    });
  }, [draftSearch, onSubmitSearch]);

  return (
    <>
      <div className="wb-fc-search relative min-w-0 flex-1">
        <MagnifyingGlass
          size={14}
          className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          aria-label={searchLabel}
          type="search"
          value={draftSearch}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onChange={(event) => {
            userEditedRef.current = true;
            setDraftSearch(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !composing && !isComposingKeyEvent(event)) handleSubmitNow();
          }}
          placeholder={placeholder}
          className="h-9 pl-8 text-base sm:text-sm"
        />
      </div>
      {showSearchButton && (
        <DsButton type="button" variant="default" aria-label={searchButtonText} onClick={handleSubmitNow} className="fc-lib-search-submit text-sm">
          {searchButtonText}
        </DsButton>
      )}
    </>
  );
});

const FILTER_OPTIONS: LibraryStatusFilter[] = [
  'all',
  'due',
  'new',
  'learning',
  'review',
  'suspended',
  'notEnqueued',
];

const SORT_OPTIONS: Array<Exclude<LibrarySortKey, 'default'>> = ['due', 'created', 'front'];

/** 牌组下拉的「全部」取值：牌组名不会以 `::` 开头，'' 已用于「未分组」 */
const DECK_FILTER_ALL = '::all';

const MemoizedLibraryCardRow = React.memo(LibraryCardRow);

function stripApkgExtension(fileName?: string): string {
  if (!fileName) return '';
  return fileName.replace(/\.apkg$/i, '').trim();
}

function extractCardDeckPath(card: AnkiLibraryCard): string {
  const fromExtra = card.extra_fields?._deck?.trim();
  if (fromExtra) return fromExtra;
  const fromFields = card.fields?._deck?.trim();
  return fromFields || '';
}

function countBatchMedia(cards: readonly AnkiLibraryCard[]): number {
  let total = 0;
  for (const card of cards) {
    const summary = summarizeCardMedia(card);
    total += summary.imageCount + summary.audioCount;
  }
  return total;
}

export const LibraryScreen: React.FC<LibraryScreenProps> = ({
  isActive = true,
  autoOpenComposer = false,
  autoOpenComposerMode,
  autoOpenOcclusionDetail,
  onAutoOpenComposerConsumed,
}) => {
  // Hydrate persisted library pagination/filter/scroll snapshot synchronously before
  // selecting store state so returning to the library starts immediately on the saved page.
  const initialHydratedViewRef = useRef<FlashcardsLibraryViewSnapshot | null | undefined>(undefined);
  if (initialHydratedViewRef.current === undefined) {
    initialHydratedViewRef.current = hydrateLibraryStoreFromViewState();
  }
  const initialHydratedView = initialHydratedViewRef.current;

  const { t, i18n } = useTranslation(['flashcards', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const mobileLayout = useMobileLayoutSafe();
  const useMobileSingleScroll = mobileLayout ? mobileLayout.isMobile : isSmallScreen;
  const translate = t as Translate;
  const startBatchSession = useFsrsReviewStore((s) => s.startBatchSession);
  const setScreen = useFsrsReviewStore((s) => s.setScreen);
  const backToToday = useCallback(() => setScreen('today'), [setScreen]);

  const items = useFlashcardsLibraryStore((state) => state.items);
  const deferredPage = useDeferredValue(items);
  const actionError = useFlashcardsLibraryStore((state) => state.actionError);
  // A partial batch failure exposes retry immediately. Its rows and selection
  // must refer to the same revision as the error, even during a deferred render.
  const deferredItems = actionError ? items : deferredPage;
  const total = useFlashcardsLibraryStore((state) => state.total);
  const statusCounts = useFlashcardsLibraryStore((state) => state.statusCounts);
  const page = useFlashcardsLibraryStore((state) => state.page);
  const pageSize = useFlashcardsLibraryStore((state) => state.pageSize);
  const query = useFlashcardsLibraryStore((state) => state.query);
  const loading = useFlashcardsLibraryStore((state) => state.loading);
  const loaded = useFlashcardsLibraryStore((state) => state.loaded);
  // 数据已返回时，延迟渲染的列表仍可能是上一页（包括首屏的空数组）。
  const listPending = !loaded || loading || deferredItems !== items;
  const loadError = useFlashcardsLibraryStore((state) => state.loadError);
  const busyCardId = useFlashcardsLibraryStore((state) => state.busyCardId);
  const bulkBusy = useFlashcardsLibraryStore((state) => state.bulkBusy);
  const statusFilter = useFlashcardsLibraryStore((state) => state.statusFilter);
  const deckFilter = useFlashcardsLibraryStore((state) => state.deckFilter);
  const decks = useFlashcardsLibraryStore((state) => state.decks);
  const sortKey = useFlashcardsLibraryStore((state) => state.sortKey);
  const sortDir = useFlashcardsLibraryStore((state) => state.sortDir);
  const setStatusFilter = useFlashcardsLibraryStore((state) => state.setStatusFilter);
  const setDeckFilter = useFlashcardsLibraryStore((state) => state.setDeckFilter);
  const toggleSort = useFlashcardsLibraryStore((state) => state.toggleSort);
  const clearSort = useFlashcardsLibraryStore((state) => state.clearSort);
  const clearActionError = useFlashcardsLibraryStore((state) => state.clearActionError);
  const refresh = useFlashcardsLibraryStore((state) => state.refresh);
  const submitSearch = useFlashcardsLibraryStore((state) => state.submitSearch);
  const goToPage = useFlashcardsLibraryStore((state) => state.goToPage);
  const setPageSize = useFlashcardsLibraryStore((state) => state.setPageSize);
  const enqueueCard = useFlashcardsLibraryStore((state) => state.enqueueCard);
  const setCardSuspended = useFlashcardsLibraryStore((state) => state.setCardSuspended);
  const updateCard = useFlashcardsLibraryStore((state) => state.updateCard);
  const undoLastReview = useFlashcardsLibraryStore((state) => state.undoLastReview);
  const resetProgress = useFlashcardsLibraryStore((state) => state.resetProgress);
  const deleteCard = useFlashcardsLibraryStore((state) => state.deleteCard);
  const bulkEnqueue = useFlashcardsLibraryStore((state) => state.bulkEnqueue);
  const bulkSetSuspended = useFlashcardsLibraryStore((state) => state.bulkSetSuspended);
  const bulkDelete = useFlashcardsLibraryStore((state) => state.bulkDelete);
  const creating = useFlashcardsLibraryStore((state) => state.creating);
  const importPhase = useFlashcardsLibraryStore((state) => state.importPhase);
  const importing = importPhase != null;
  const createCard = useFlashcardsLibraryStore((state) => state.createCard);
  const importApkg = useFlashcardsLibraryStore((state) => state.importApkg);
  const importCsv = useFlashcardsLibraryStore((state) => state.importCsv);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [searchReset, setSearchReset] = useState(0);
  const [searchPending, setSearchPending] = useState(false);
  const [lastAnchorId, setLastAnchorId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(
    () => peekPendingLibraryCardFocus()?.cardId ?? initialHydratedView?.expandedId ?? null,
  );
  const [deleteCandidateId, setDeleteCandidateId] = useState<string | null>(null);
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const [bulkDeleteArmed, setBulkDeleteArmed] = useState(false);
  // 新建与导入：桌面内联展开；移动宿主接管标题/返回/保存，内容区只展示表单。
  const [composerOpen, setComposerOpen] = useState(false);
  const [importPanelMode, setImportPanelMode] = useState<'apkg' | 'csv' | null>(null);
  const [csvTargetDeck, setCsvTargetDeck] = useState('');
  const [pendingCsvImport, setPendingCsvImport] = useState<PendingCsvImport | null>(null);
  const [apkgImportSummary, setApkgImportSummary] = useState<ApkgImportSummary | null>(null);
  const [studyingImportedDeck, setStudyingImportedDeck] = useState(false);
  const beginImportedLookup = useLatestCardLookup(apkgImportSummary);
  const studyableImportCount = apkgImportSummary
    ? Math.max(0, apkgImportSummary.importedCards - apkgImportSummary.reviewSuspended)
    : 0;
  const [importDragActive, setImportDragActive] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState<boolean>(
    () => initialHydratedView?.filtersOpen ?? false,
  );
  const filtersId = useId();
  const [draftMode, setDraftMode] = useState<'basic' | 'cloze' | 'occlusion'>('basic');
  const [occlusionDetail, setOcclusionDetail] = useState<OpenImageOcclusionBuilderDetail | undefined>(undefined);
  const [occlusionSaveBridge, setOcclusionSaveBridge] = useState<ImageOcclusionBuilderSaveBridge>({
    canSave: false,
    saving: false,
    boxCount: 0,
    submit: () => {},
  });
  const [draftFront, setDraftFront] = useState('');
  const [draftBack, setDraftBack] = useState('');
  // null means no draft yet. An empty string is an explicit ungrouped deck.
  const [draftDeck, setDraftDeck] = useState<string | null>(null);
  const [draftTags, setDraftTags] = useState('');
  const [draftTemplateId, setDraftTemplateId] = useState<string | null>(null);
  const [fieldsByTemplate, setFieldsByTemplate] = useState<Record<string, Record<string, string>>>({});
  const [composerSessionKey, setComposerSessionKey] = useState(0);
  const [customTemplates, setCustomTemplates] = useState<CustomAnkiTemplate[]>([]);
  const [preferredTemplateId, setPreferredTemplateId] = useState<string | null>(null);
  const [pageJumpInput, setPageJumpInput] = useState(() => String(page));
  const draftFrontRef = useRef<HTMLTextAreaElement | null>(null);
  const draftBackRef = useRef<HTMLTextAreaElement | null>(null);
  const submittingDraftRef = useRef(false);
  const apkgFileInputRef = useRef<HTMLInputElement | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);
  const libraryScreenRef = useRef<HTMLDivElement | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number>(
    peekPendingLibraryCardFocus() ? 0 : (initialHydratedView?.scrollTop ?? 0),
  );
  const scrollRestoredRef = useRef(false);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const bulkDisarmTimer = useRef<number | null>(null);

  const resetScrollPosition = useCallback(() => {
    savedScrollTopRef.current = 0;
    scrollRestoredRef.current = true;
    if (scrollViewportRef.current) {
      scrollViewportRef.current.scrollTop = 0;
    }
    saveLibraryViewState({ scrollTop: 0 });
  }, []);

  const handleSubmitSearch = useCallback(
    (nextQuery: string, options?: { force?: boolean }) => {
      resetScrollPosition();
      return submitSearch(nextQuery, options);
    },
    [resetScrollPosition, submitSearch],
  );

  const handleGoToPage = useCallback(
    (nextPage: number) => {
      resetScrollPosition();
      return goToPage(nextPage);
    },
    [goToPage, resetScrollPosition],
  );

  const handleSetPageSize = useCallback(
    (nextPageSize: number) => {
      resetScrollPosition();
      return setPageSize(nextPageSize);
    },
    [resetScrollPosition, setPageSize],
  );

  const handleSetStatusFilter = useCallback(
    (nextFilter: LibraryStatusFilter) => {
      resetScrollPosition();
      setStatusFilter(nextFilter);
    },
    [resetScrollPosition, setStatusFilter],
  );

  const handleSetDeckFilter = useCallback(
    (nextDeck: string | null) => {
      resetScrollPosition();
      setDeckFilter(nextDeck);
    },
    [resetScrollPosition, setDeckFilter],
  );

  const handleToggleSort = useCallback(
    (key: Exclude<LibrarySortKey, 'default'>) => {
      resetScrollPosition();
      toggleSort(key);
    },
    [resetScrollPosition, toggleSort],
  );

  const handleClearSort = useCallback(() => {
    resetScrollPosition();
    clearSort();
  }, [clearSort, resetScrollPosition]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Listen for Cmd+K deep-jump requests while LibraryScreen is already mounted.
  useEffect(() => {
    return subscribePendingLibraryCardFocus((focus) => {
      if (!focus?.cardId) return;
      setSearchReset((key) => key + 1);
      savedScrollTopRef.current = 0;
      scrollRestoredRef.current = true;
      setExpandedId(focus.cardId);
    });
  }, []);

  // Capture the last offset before React detaches the viewport. A detached
  // scroller reports zero even when the learner was near the end of a page.
  useLayoutEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    const onScroll = () => {
      savedScrollTopRef.current = viewport.scrollTop;
      saveLibraryViewState({ scrollTop: viewport.scrollTop });
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      if (scrollRestoredRef.current || viewport.scrollTop > 0) {
        savedScrollTopRef.current = viewport.scrollTop;
        saveLibraryViewState({ scrollTop: viewport.scrollTop });
      }
    };
  }, [useMobileSingleScroll, composerOpen]);

  // Persist active library filter, pagination, expanded row, and scroll offset into session view state.
  useEffect(() => {
    if (!loaded && expandedId === null && !filtersOpen) return;
    saveLibraryViewState({
      page,
      pageSize,
      query,
      searchInput: query,
      statusFilter,
      deckFilter,
      sortKey,
      sortDir,
      expandedId,
      filtersOpen,
      scrollTop: savedScrollTopRef.current,
    });
  }, [loaded, page, pageSize, query, statusFilter, deckFilter, sortKey, sortDir, expandedId, filtersOpen]);

  useEffect(() => {
    if (!composerOpen) return;
    const syncTemplates = (list: CustomAnkiTemplate[]) => {
      setCustomTemplates(list);
      setPreferredTemplateId(templateManager.getDefaultTemplateId());
    };
    const unsubscribe = templateManager.subscribe(syncTemplates);
    syncTemplates(templateManager.getAllTemplates());
    return unsubscribe;
  }, [composerOpen]);

  const onRefreshEvent = useCallback((event: Event) => {
    const library = useFlashcardsLibraryStore.getState();
    // 当前窗口导入成功后由 store 刷新，其他窗口仍处理导入事件。
    if (library.importPhase != null && (event as CustomEvent).detail?.reason === 'import') return;
    void library.refresh();
  }, []);
  useEventRegistry(
    [{ target: 'window', type: FSRS_LIBRARY_REFRESH_EVENT, listener: onRefreshEvent }],
    [onRefreshEvent],
  );

  // 数据刷新后修剪失效的选择 / 展开 / 删除确认目标（加载中或尚未首载完成时保留待恢复的展开目标）。
  useEffect(() => {
    // The mount effect above may already have requested a fresh page while
    // this render still has the previous page. An error is not an empty page.
    if (listPending || loadError || useFlashcardsLibraryStore.getState().loading) return;
    const ids = new Set(items.map((item) => item.id));
    setSelectedIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
    const pendingFocus = peekPendingLibraryCardFocus();
    if (pendingFocus?.cardId) {
      if (ids.has(pendingFocus.cardId)) {
        setExpandedId(pendingFocus.cardId);
        const row = rowRefs.current.get(pendingFocus.cardId);
        row?.scrollIntoView?.({ block: 'center' });
        row?.focus?.();
      } else {
        setExpandedId((prev) => (prev && !ids.has(prev) ? null : prev));
      }
      clearPendingLibraryCardFocus();
      scrollRestoredRef.current = true;
    } else {
      setExpandedId((prev) => (prev && !ids.has(prev) ? null : prev));
      if (!scrollRestoredRef.current && items.length > 0) {
        scrollRestoredRef.current = true;
        const targetScrollTop = savedScrollTopRef.current;
        if (targetScrollTop > 0 && scrollViewportRef.current) {
          scrollViewportRef.current.scrollTop = targetScrollTop;
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(() => {
              if (scrollViewportRef.current && savedScrollTopRef.current === targetScrollTop) {
                scrollViewportRef.current.scrollTop = targetScrollTop;
              }
            });
          }
        }
      }
    }
    setDeleteCandidateId((prev) => (prev && !ids.has(prev) ? null : prev));
    setLastAnchorId((prev) => (prev && !ids.has(prev) ? null : prev));
  }, [items, listPending, loadError]);

  useEffect(() => {
    setPageJumpInput(String(page));
  }, [page]);

  useEffect(() => () => {
    if (bulkDisarmTimer.current !== null) window.clearTimeout(bulkDisarmTimer.current);
  }, []);

  const effectivePageSize = pageSize > 0 ? pageSize : FLASHCARDS_LIBRARY_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(total / effectivePageSize));
  // With a larger page size, keep the selector available so users can switch back.
  const showPageControls = pageCount > 1 || page > 1;
  const showPagination = showPageControls || total > FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS[0];

  const handlePageJumpSubmit = useCallback(() => {
    if (loading) return;
    const trimmed = pageJumpInput.trim();
    if (!trimmed) {
      setPageJumpInput(String(page));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) {
      setPageJumpInput(String(page));
      return;
    }
    const bounded = Math.min(pageCount, Math.max(1, parsed));
    setPageJumpInput(String(bounded));
    if (bounded !== page) {
      void handleGoToPage(bounded);
    }
  }, [loading, pageJumpInput, page, pageCount, handleGoToPage]);

  // A dimmed list may still belong to the previous page. The toolbar, mobile
  // header and keyboard shortcuts must wait for the same rows as pointer input.
  const rowBusy = listPending || busyCardId !== null || bulkBusy || creating;

  // 已生成未入队（inbox）与已入队队列（scheduled）分区渲染，视觉上隔离两条队列。
  // deferredItems 防止大页切换（如 100 张含数学公式卡）阻塞交互帧；
  // visibleItems 按「inbox 在前」的渲染顺序拼接，键盘导航 / shift 连选与视觉顺序一致。
  const { inbox: inboxItems, scheduled: scheduledItems } = useMemo(
    () => partitionLibraryQueues(sortLibraryCards(
      deferredItems.filter((card) => matchesStatusFilter(card, statusFilter)),
      sortKey,
      sortDir,
    )),
    [deferredItems, statusFilter, sortKey, sortDir],
  );
  const visibleItems = useMemo(
    () => [...inboxItems, ...scheduledItems],
    [inboxItems, scheduledItems],
  );
  const rowWindow = useMemo(
    () => createLibraryRowWindow(scrollViewportRef, isSmallScreen),
    [isSmallScreen],
  );
  const scheduledDueCount = useMemo(() => countDueCards(scheduledItems), [scheduledItems]);

  // isDue 和筛选计数均来自同一次查询。在本页下一张卡到期时一起刷新，
  // 隐藏期间保留原截止时间，回到前台时再补查。
  const nextDueMs = useMemo(() => {
    const now = Date.now();
    let next = Infinity;
    for (const card of scheduledItems) {
      if (card.suspended || !card.state || card.isDue || card.dueMs == null) continue;
      if (card.dueMs > now) next = Math.min(next, card.dueMs);
    }
    return next;
  }, [scheduledItems]);
  useEffect(() => {
    if (!isActive || rowBusy || importing || searchPending || !Number.isFinite(nextDueMs)) return;
    let timer: number | undefined;
    const check = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const remaining = nextDueMs - Date.now();
      if (remaining > 0) {
        // 浏览器单次定时上限约 24.8 天，远期卡到点前无需重新请求。
        timer = window.setTimeout(check, Math.min(remaining, 0x7fffffff));
      } else if (!useFlashcardsLibraryStore.getState().loading) {
        void refresh();
      }
    };
    check();
    const unlisten = registerEventEntries([
      { target: 'document', type: 'visibilitychange', listener: check },
    ]);
    return () => {
      window.clearTimeout(timer);
      unlisten();
    };
  }, [isActive, rowBusy, importing, searchPending, nextDueMs, refresh]);

  // 计数取服务端全集（statusCounts）；旧后端没有时退回本页计数
  const filterCounts = useMemo(() => {
    const counts = new Map<LibraryStatusFilter, number>();
    for (const option of FILTER_OPTIONS) {
      counts.set(
        option,
        statusCounts
          ? statusCounts[option]
          : option === 'all'
            ? deferredItems.length
            : deferredItems.filter((card) => matchesStatusFilter(card, option)).length,
      );
    }
    return counts;
  }, [deferredItems, statusCounts]);

  const needsDeckPaths = composerOpen || moveTarget !== null || importPanelMode === 'csv';
  const namedDeckPaths = useMemo(
    () => needsDeckPaths
      ? flattenDeckTree(buildDeckTree(decks ?? [])).map((node) => node.path).filter(Boolean)
      : [],
    [decks, needsDeckPaths],
  );
  // 存在具名牌组、≥2 个分组或已选中牌组时展示牌组筛选，确保新建首个牌组后立即可按牌组筛选
  const showDeckFilter =
    (decks?.length ?? 0) >= 2 || Boolean(decks?.[0]?.name.trim()) || deckFilter !== null;

  const csvTargetDeckSelectOptions = useMemo<AppSelectOption[]>(() => {
    const opts: AppSelectOption[] = [
      {
        value: '',
        label: translate('library.import.csvTargetDeckDefault', {
          defaultValue: 'Automatic',
        }),
      },
      ...namedDeckPaths.map((deckPath) => ({ value: deckPath, label: deckPath })),
    ];
    if (csvTargetDeck && !namedDeckPaths.includes(csvTargetDeck)) {
      opts.push({ value: '__custom__', label: csvTargetDeck });
    }
    return opts;
  }, [csvTargetDeck, namedDeckPaths, translate]);

  const draftTemplates = useMemo(
    () => customTemplates.filter((tpl) => tpl.id !== 'empty-fallback' && acceptsManualCard(tpl, draftMode)),
    [customTemplates, draftMode],
  );
  const selectedTemplate = draftTemplates.find((tpl) => tpl.id === (draftTemplateId ?? preferredTemplateId));
  const draftFields = selectedTemplate ? fieldsByTemplate[selectedTemplate.id] ?? {} : {};
  const draftLayout = getTemplateEditFields({ front: '', back: '' }, selectedTemplate);
  const missingFields = hasMissingTemplateFields(draftLayout.additional, draftFields);
  const templateSelectOptions = useMemo<AppSelectOption[]>(
    () => [
      {
        value: '',
        label: translate('library.create.defaultTemplateOption', {
          defaultValue: 'Default standard template',
        }),
      },
      ...draftTemplates.map((tpl) => ({ value: tpl.id, label: tpl.name })),
    ],
    [draftTemplates, translate],
  );

  const pageSizeSelectOptions = useMemo<AppSelectOption[]>(
    () =>
      FLASHCARDS_LIBRARY_PAGE_SIZE_OPTIONS.map((size) => ({
        value: String(size),
        label: translate('library.pageSize.option', { count: size, defaultValue: '{{count}} cards' }),
      })),
    [translate],
  );

  const selectedCards = useMemo(
    () => visibleItems.filter((card) => selectedIds.has(card.id)),
    [visibleItems, selectedIds],
  );
  const allVisibleSelected = visibleItems.length > 0
    && visibleItems.every((card) => selectedIds.has(card.id));

  const disarmBulkDelete = useCallback(() => {
    setBulkDeleteArmed(false);
    if (bulkDisarmTimer.current !== null) {
      window.clearTimeout(bulkDisarmTimer.current);
      bulkDisarmTimer.current = null;
    }
  }, []);

  const clearSelection = useCallback(() => {
    setMoveTarget(null);
    setSelectedIds((prev) => prev.size ? new Set() : prev);
    setLastAnchorId(null);
    disarmBulkDelete();
  }, [disarmBulkDelete]);

  // “全选本页”以及二次确认只属于发起它们的那一页。父子牌组或
  // 搜索结果可能有相同的卡片 ID，不能仅用刷新后的 ID 集合判断。
  useLayoutEffect(() => {
    clearSelection();
    setDeleteCandidateId(null);
  }, [page, pageSize, query, statusFilter, deckFilter, sortKey, sortDir, clearSelection]);

  useEffect(() => {
    if (rowBusy) {
      disarmBulkDelete();
      setDeleteCandidateId(null);
    }
    if (selectedCards.length === 0) setMoveTarget(null);
  }, [rowBusy, selectedCards.length, disarmBulkDelete]);

  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const lastAnchorIdRef = useRef(lastAnchorId);
  lastAnchorIdRef.current = lastAnchorId;
  const allVisibleSelectedRef = useRef(allVisibleSelected);
  allVisibleSelectedRef.current = allVisibleSelected;

  const handleToggleSelect = useCallback((cardId: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const targetChecked = !prev.has(cardId);
      const anchor = lastAnchorIdRef.current;
      if (shiftKey && anchor && anchor !== cardId) {
        const order = visibleItemsRef.current.map((card) => card.id);
        const anchorIndex = order.indexOf(anchor);
        const targetIndex = order.indexOf(cardId);
        if (anchorIndex !== -1 && targetIndex !== -1) {
          const [from, to] = anchorIndex < targetIndex
            ? [anchorIndex, targetIndex]
            : [targetIndex, anchorIndex];
          for (const id of order.slice(from, to + 1)) {
            if (targetChecked) next.add(id);
            else next.delete(id);
          }
          return next;
        }
      }
      if (targetChecked) next.add(cardId);
      else next.delete(cardId);
      return next;
    });
    setLastAnchorId(cardId);
    disarmBulkDelete();
  }, [disarmBulkDelete]);

  const handleToggleSelectAll = useCallback(() => {
    if (allVisibleSelectedRef.current) {
      clearSelection();
      return;
    }
    setSelectedIds(new Set(visibleItemsRef.current.map((card) => card.id)));
    disarmBulkDelete();
  }, [clearSelection, disarmBulkDelete]);

  const handleToggleExpand = useCallback((cardId: string) => {
    setExpandedId((prev) => (prev === cardId ? null : cardId));
  }, []);

  const handleStartReview = useCallback((card: AnkiLibraryCard) => {
    saveLibraryViewState({
      expandedId: card.id,
      scrollTop: scrollViewportRef.current?.scrollTop ?? savedScrollTopRef.current,
    });
    setLibraryReturnOrigin('library');
    void startBatchSession([card.id], [toReviewContent(card)]);
  }, [startBatchSession]);

  const handleEnqueue = useCallback((cardId: string) => {
    void enqueueCard(cardId);
  }, [enqueueCard]);

  const handleToggleSuspended = useCallback((card: AnkiLibraryCard) => {
    void setCardSuspended(card.id, !card.suspended);
  }, [setCardSuspended]);

  const handleRequestDelete = useCallback((cardId: string) => {
    setDeleteCandidateId(cardId);
  }, []);

  const handleCancelDelete = useCallback((cardId: string) => {
    setDeleteCandidateId(null);
    rowRefs.current.get(cardId)?.focus();
  }, []);

  const handleConfirmDelete = useCallback((cardId: string) => {
    void deleteCard(cardId).finally(() => {
      setDeleteCandidateId((prev) => (prev === cardId ? null : prev));
    });
  }, [deleteCard]);

  const handleSaveEdit = useCallback(
    (
      cardId: string,
      patch: AnkiLibraryCardPatch,
      template?: ReviewEditTemplate | null,
    ) => updateCard(cardId, patch, template),
    [updateCard],
  );

  const handleUndoReview = useCallback((cardId: string) => {
    void undoLastReview(cardId);
  }, [undoLastReview]);

  const handleResetProgress = useCallback((cardId: string) => {
    void resetProgress(cardId);
  }, [resetProgress]);

  const handleRowKeyDown = useCallback((
    event: React.KeyboardEvent<HTMLLIElement>,
    cardId: string,
  ) => {
    if (rowBusy || event.target !== event.currentTarget || isComposingKeyEvent(event)) return;
    const order = visibleItemsRef.current.map((card) => card.id);
    const index = order.indexOf(cardId);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const nextId = order[event.key === 'ArrowDown' ? index + 1 : index - 1];
      if (nextId) rowRefs.current.get(nextId)?.focus();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      handleToggleExpand(cardId);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      handleToggleSelect(cardId, event.shiftKey);
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      setDeleteCandidateId(cardId);
    }
  }, [rowBusy, handleToggleExpand, handleToggleSelect]);

  const registerRowRef = useCallback((cardId: string, element: HTMLLIElement | null) => {
    if (element) rowRefs.current.set(cardId, element);
    else rowRefs.current.delete(cardId);
  }, []);

  // ---------- 批量操作 ----------
  const enqueueTargets = selectedCards.filter((card) => !card.enqueued);
  const suspendTargets = selectedCards.filter((card) => card.enqueued && !card.suspended);
  const resumeTargets = selectedCards.filter((card) => card.enqueued && card.suspended);
  const reviewTargets = selectedCards.filter(
    (card) => card.enqueued && !card.suspended && card.stateId,
  );

  const handleBulkEnqueue = () => {
    void bulkEnqueue(enqueueTargets.map((card) => card.id));
  };

  // 收件箱区头的「加入复习」：把当前页所有未入队卡整批入队（复用 bulkEnqueue 链路）。
  const handleEnqueueInbox = () => {
    if (inboxItems.length === 0) return;
    void bulkEnqueue(inboxItems.map((card) => card.id));
  };

  const showMovePanel = useCallback(() => {
    disarmBulkDelete();
    setMoveTarget('');
    setImportPanelMode(null);
    resetScrollPosition();
  }, [disarmBulkDelete, resetScrollPosition]);

  const submitMove = async () => {
    const deck = moveTarget?.trim();
    if (rowBusy || !deck || !selectedCards.length) return;
    const moved = await useFlashcardsLibraryStore.getState().bulkMove(selectedCards.map((card) => card.id), deck);
    if (!moved) {
      // 部分失败时，「全部牌组」仍显示已经移走的卡。重试只保留未到目标的卡。
      const remaining = useFlashcardsLibraryStore.getState().items
        .filter((card) => extractCardDeckPath(card) !== deck);
      setSelectedIds((prev) => new Set(remaining.filter((card) => prev.has(card.id)).map((card) => card.id)));
      return;
    }
    clearSelection();
    showGlobalNotification('success', translate('library.movedTo', { deck, count: selectedCards.length }));
  };

  const handleBulkSuspend = () => {
    void bulkSetSuspended(suspendTargets.map((card) => card.id), true).then((ok) => {
      if (!ok) return;
      clearSelection();
      showGlobalNotification('success', translate('library.archiveHint'));
    });
  };

  const handleBulkResume = () => {
    void bulkSetSuspended(resumeTargets.map((card) => card.id), false);
  };

  const handleBulkReview = () => {
    if (reviewTargets.length === 0) return;
    saveLibraryViewState({
      scrollTop: scrollViewportRef.current?.scrollTop ?? savedScrollTopRef.current,
    });
    setLibraryReturnOrigin('library');
    void startBatchSession(
      reviewTargets.map((card) => card.id),
      reviewTargets.map(toReviewContent),
    );
  };

  const handleBulkDelete = () => {
    if (rowBusy || selectedCards.length === 0) return;
    if (!bulkDeleteArmed) {
      setBulkDeleteArmed(true);
      if (bulkDisarmTimer.current !== null) window.clearTimeout(bulkDisarmTimer.current);
      bulkDisarmTimer.current = window.setTimeout(() => {
        setBulkDeleteArmed(false);
        bulkDisarmTimer.current = null;
      }, BULK_DELETE_DISARM_MS);
      return;
    }
    disarmBulkDelete();
    const ids = selectedCards.map((card) => card.id);
    void bulkDelete(ids).then((ok) => {
      if (ok) clearSelection();
    });
  };

  const handleClearFilters = () => {
    // Cancel even an unsubmitted debounce when the stored query is already empty.
    setSearchReset((key) => key + 1);
    resetScrollPosition();
    void useFlashcardsLibraryStore.getState().clearFilters();
  };
  // 搜索 / 状态 / 牌组筛选生效时，空列表表示「没有命中」而不是「库是空的」
  const isFiltered = query.length > 0 || statusFilter !== 'all' || deckFilter !== null;
  // 选了牌组时 statusCounts 只是该牌组的全集，全库总数从牌组计数求和
  const libraryAll = deckFilter !== null && decks
    ? decks.reduce((sum, deck) => sum + deck.all, 0)
    : statusCounts?.all;
  const totalLabel = (statusFilter !== 'all' || deckFilter !== null) && libraryAll != null
    ? translate('library.totalFiltered', { count: total, all: libraryAll })
    : translate('library.total', { count: statusCounts?.all ?? total });

  // ---------- 新建 / 导入 ----------
  const draftClozeInvalid = draftMode === 'cloze' && draftFront.trim().length > 0 && !hasValidCloze(draftFront);
  const draftValid = draftMode !== 'occlusion'
    && !missingFields
    && draftFront.trim().length > 0
    && (draftMode === 'cloze' ? hasValidCloze(draftFront) : draftBack.trim().length > 0);
  const openComposerWithDefaultDeck = useCallback(() => {
    setDraftDeck((prev) => prev ?? (deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : ''));
    setDraftMode((prev) => (prev === 'occlusion' ? 'basic' : prev));
    setImportPanelMode(null);
    setComposerSessionKey((seq) => seq + 1);
    setComposerOpen(true);
  }, [deckFilter]);

  useEffect(() => {
    if (!autoOpenComposer) return;
    const requestedMode = autoOpenComposerMode ?? 'basic';
    const fallbackDeck = deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : '';
    setDraftDeck((prev) => prev ?? fallbackDeck);
    setDraftMode(requestedMode);
    if (requestedMode === 'occlusion') {
      setOcclusionDetail(
        autoOpenOcclusionDetail ?? (fallbackDeck ? { defaultDeckName: fallbackDeck } : undefined),
      );
    }
    setImportPanelMode(null);
    setComposerSessionKey((seq) => seq + 1);
    setComposerOpen(true);
    onAutoOpenComposerConsumed?.();
  }, [autoOpenComposer, autoOpenComposerMode, autoOpenOcclusionDetail, deckFilter, onAutoOpenComposerConsumed]);

  const handleInsertDraftCloze = useCallback((el: HTMLTextAreaElement | HTMLInputElement | null) => {
    const { nextValue, nextSelectionStart, nextSelectionEnd } = insertClozeDeletion(
      draftFront,
      el?.selectionStart,
      el?.selectionEnd,
      translate('library.create.clozePlaceholder', { defaultValue: 'Cloze text' }),
    );
    setDraftMode('cloze');
    setDraftFront(nextValue);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextSelectionStart, nextSelectionEnd);
    });
  }, [draftFront, translate]);

  const handleSubmitDraft = useCallback((addAnother = false) => {
    if (creating || submittingDraftRef.current || draftMode === 'occlusion' || missingFields) return;
    const effectiveFront = draftFront || draftFrontRef.current?.value || '';
    const effectiveBack = draftBack || draftBackRef.current?.value || '';
    const effectiveValid = effectiveFront.trim().length > 0
      && (draftMode === 'cloze' ? hasValidCloze(effectiveFront) : effectiveBack.trim().length > 0);
    if (!effectiveValid) return;
    submittingDraftRef.current = true;
    const targetDeck = draftDeck?.trim();
    const tags = parseTagsInput(draftTags);
    void createCard({
      front: effectiveFront,
      back: effectiveBack,
      tags,
      noteType: draftMode === 'cloze' ? 'Cloze' : 'Basic',
      ...(targetDeck ? { deckName: targetDeck } : {}),
      ...(selectedTemplate ? {
        templateId: selectedTemplate.id,
        template: selectedTemplate,
        templateFields: fieldsByTemplate[selectedTemplate.id],
      } : {}),
    })
      .then((ok) => {
        if (!ok) return;
        setDraftFront('');
        setDraftBack('');
        setFieldsByTemplate({});
        if (!addAnother) {
          setDraftTags('');
          setDraftDeck(null);
          setDraftTemplateId(null);
          setDraftMode('basic');
          setComposerOpen(false);
        }
        setComposerSessionKey((seq) => seq + 1);
        const partialError = useFlashcardsLibraryStore.getState().actionError;
        if (partialError) {
          showGlobalNotification('warning', partialError);
        } else {
          showGlobalNotification('success', translate('library.create.success'));
        }
      })
      .finally(() => {
        submittingDraftRef.current = false;
      });
  }, [creating, createCard, draftFront, draftBack, draftDeck, draftTags, selectedTemplate, fieldsByTemplate, missingFields, draftMode, translate]);

  const preferDomApkgInput = !isTauriEnvironment() || isWebUiShell();
  const preferDomCsvInput = !isTauriEnvironment() || usesAndroidSaf() || isWebUiShell();

  const runImportApkg = useCallback((file?: File) => {
    if (importing) return;
    const preStore = useFlashcardsLibraryStore.getState();
    const prevDeckCounts = new Map<string, number>(
      (preStore.decks ?? []).map((deck) => [deck.name, deck.all]),
    );
    const prevCardIds = new Set(preStore.items.map((item) => item.id));

    void importApkg(file ? { file } : undefined).then(async (outcome) => {
      if (outcome.status === 'imported') {
        const { importedCards: count, reviewWithHistory: history, reviewSuspended: suspended = 0 } = outcome;
        const queued = Math.max(0, outcome.reviewEnqueued - suspended);
        if (count === 0) {
          showGlobalNotification('info', translate('common:flashcards_import_banner.no_new_cards', {
            defaultValue: 'No new cards to import',
          }));
          setApkgImportSummary(null);
          setImportPanelMode(null);
          return;
        }
        // Mobile can show an actionable summary for this import. Legacy responses
        // without a document ID and background imports still need the global notice.
        const screen = libraryScreenRef.current;
        if (outcome.documentId && screen?.dataset.singleScroll === 'true' && getComputedStyle(screen).visibility !== 'hidden') {
          resetScrollPosition();
        } else {
          const message =
            queued <= 0
              ? translate('library.import.success', { count })
              : history > 0 && suspended === 0
                ? translate('library.import.successQueuedWithHistory', { count, queued, history })
                : translate('library.import.successQueued', { count, queued });
          showGlobalNotification('success', message);
        }
        setImportPanelMode(null);

        const postStore = useFlashcardsLibraryStore.getState();
        const deckDeltas = (postStore.decks ?? [])
          .map((deck) => ({ name: deck.name, delta: deck.all - (prevDeckCounts.get(deck.name) ?? 0) }))
          .filter((entry) => entry.delta > 0)
          .sort((a, b) => {
            const aNamed = a.name.length > 0 ? 1 : 0;
            const bNamed = b.name.length > 0 ? 1 : 0;
            if (aNamed !== bNamed) return bNamed - aNamed;
            return b.delta - a.delta;
          });

        const newItems = postStore.items.filter((item) => outcome.documentId
          ? item.sourceId === outcome.documentId
          : !prevCardIds.has(item.id));
        const inferredItemDeck = newItems.map(extractCardDeckPath).find((name) => name.length > 0) ?? '';
        const topDeck = deckDeltas[0];
        const deckFilterPath: string | null = topDeck
          ? topDeck.name
          : inferredItemDeck
            ? inferredItemDeck
            : null;
        const fallbackDeckName = stripApkgExtension(file?.name)
          || translate('common:flashcards_import_banner.default_deck', { defaultValue: 'Imported deck' });
        const deckName = (deckFilterPath && deckFilterPath.length > 0)
          ? deckFilterPath
          : deckFilterPath === ''
            ? translate('library.deck.ungrouped', { defaultValue: 'No deck' })
            : fallbackDeckName;

        let sampledCards = newItems;
        if (outcome.mediaImported === undefined && deckFilterPath !== null && sampledCards.length < count) {
          try {
            const fetched = await listAnkiLibraryCards({
              deck: deckFilterPath,
              import_document_id: outcome.documentId,
              page: 1,
              page_size: Math.min(Math.max(count, 20), 200),
              sort: 'created',
              sort_desc: true,
            });
            if (Array.isArray(fetched?.items) && fetched.items.length > 0) {
              sampledCards = fetched.items.filter((item) => !outcome.documentId || item.sourceId === outcome.documentId);
            }
          } catch {
            // Best-effort media & batch sample fetch; keep summary responsive even if lookup fails.
          }
        }

        setApkgImportSummary({
          deckName: deckDeltas.length > 1
            ? translate('library.import.multiDeck', { count: deckDeltas.length })
            : deckName,
          deckFilterPath: deckDeltas.length > 1 ? null : deckFilterPath,
          importedCards: count,
          reviewEnqueued: queued,
          reviewWithHistory: history,
          reviewSuspended: suspended,
          mediaCount: outcome.mediaImported ?? countBatchMedia(sampledCards),
          mediaSkipped: outcome.mediaSkipped ?? 0,
          documentId: outcome.documentId,
          legacyCards: !outcome.documentId && (deckFilterPath === null || deckDeltas.length > 1) ? newItems : undefined,
        });
      }
      // canceled 静默；failed 已写入 actionError 由页内错误条呈现
    });
  }, [importing, importApkg, resetScrollPosition, translate]);

  const handleStudyImportedDeck = useCallback(async () => {
    if (!apkgImportSummary || studyingImportedDeck) return;
    const isCurrent = beginImportedLookup();
    setStudyingImportedDeck(true);
    try {
      const { documentId, deckFilterPath, importedCards, legacyCards } = apkgImportSummary;
      // Older imports may lack both identifiers. Never query an unrelated global page
      // or fall back to stale samples after a card has been suspended or removed.
      const cards = legacyCards ?? (await listAnkiLibraryCards({
        ...(documentId ? { import_document_id: documentId } : { deck: deckFilterPath ?? undefined }),
        status: 'studyable',
        page: 1,
        page_size: Math.min(Math.max(importedCards, 50), IMPORT_STUDY_LIMIT),
        sort: 'created',
        sort_desc: true,
      })).items;
      if (!isCurrent()) return;
      const playable = cards.filter(card => !card.suspended && (!documentId || card.sourceId === documentId));
      if (playable.length === 0) {
        showGlobalNotification(
          'info',
          translate('common:flashcards_import_banner.study_empty', {
            defaultValue: 'No studyable cards are available in this deck yet',
          }),
        );
        return;
      }
      saveLibraryViewState({
        scrollTop: scrollViewportRef.current?.scrollTop ?? savedScrollTopRef.current,
      });
      setLibraryReturnOrigin('library');
      const started = await startBatchSession(
        playable.map((card) => card.id),
        playable.map(toReviewContent),
      );
      if (started && isCurrent()) {
        setApkgImportSummary(null);
      }
    } catch {
      if (!isCurrent()) return;
      showGlobalNotification(
        'error',
        translate('common:flashcards_import_banner.study_failed', {
          defaultValue: 'Could not start studying this deck, please try again',
        }),
      );
    } finally {
      setStudyingImportedDeck(false);
    }
  }, [apkgImportSummary, beginImportedLookup, studyingImportedDeck, startBatchSession, translate]);

  const handleFilterImportedDeck = useCallback(() => {
    if (!apkgImportSummary || apkgImportSummary.deckFilterPath === null) return;
    beginImportedLookup();
    resetScrollPosition();
    const libStore = useFlashcardsLibraryStore.getState();
    useFlashcardsLibraryStore.setState({
      statusFilter: 'all',
      searchInput: '',
      query: '',
      deckFilter: apkgImportSummary.deckFilterPath,
      page: 1,
      actionError: null,
    });
    void libStore.load('', 1);
  }, [apkgImportSummary, beginImportedLookup, resetScrollPosition]);

  const csvEffectiveFallbackDeck = useMemo(
    () => csvTargetDeck.trim() || (deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : ''),
    [csvTargetDeck, deckFilter],
  );

  const pendingCsvDeckPreview = useMemo(() => {
    if (!pendingCsvImport) return [];
    const counts = new Map<string, number>();
    const ungroupedLabel = translate('library.deck.ungrouped', { defaultValue: 'No deck' });
    for (const bucket of pendingCsvImport.deckBuckets) {
      const resolvedDeck = bucket.csvDeck || csvEffectiveFallbackDeck || ungroupedLabel;
      counts.set(resolvedDeck, (counts.get(resolvedDeck) ?? 0) + bucket.count);
    }
    return Array.from(counts.entries()).map(([deck, count]) => ({ deck, count }));
  }, [pendingCsvImport, csvEffectiveFallbackDeck, translate]);

  const runImportCsv = useCallback((input: PendingCsvImport) => {
    if (importing) return;
    const fallbackDeck = csvEffectiveFallbackDeck;
    void importCsv({
      ...(fallbackDeck ? { targetDeck: fallbackDeck } : {}),
      file: input.file,
      rawText: input.rawText,
      firstRowIsHeader: input.firstRowIsHeader,
    }).then((outcome) => {
      if (outcome.status === 'failed' && outcome.savedCards) {
        // 已经落库的行不应继续显示可重复提交的确认按钮。
        setPendingCsvImport(null);
        setImportPanelMode(null);
        if (useMobileSingleScroll) resetScrollPosition();
      }
      if (outcome.status === 'imported') {
        const message =
          outcome.skippedRows > 0
            ? translate('library.import.csvSuccessSkipped', {
                count: outcome.importedCards,
                queued: outcome.reviewEnqueued,
                skipped: outcome.skippedRows,
              })
            : translate('library.import.csvSuccess', {
                count: outcome.importedCards,
                queued: outcome.reviewEnqueued,
              });
        showGlobalNotification('success', message);
        setPendingCsvImport(null);
        setImportPanelMode(null);
      }
      // canceled 静默；failed 已写入 actionError 由页内错误条呈现
    });
  }, [importing, csvEffectiveFallbackDeck, importCsv, translate, useMobileSingleScroll, resetScrollPosition]);

  const stageCsvPreviewText = useCallback((rawText: string, fileName: string, file?: File, firstRowIsHeader?: boolean) => {
    clearActionError();
    const parsed = parseFlashcardsFromCsv(rawText, firstRowIsHeader);
    const bucketCounts = countCsvCardsByDeck(parsed.cards);
    setPendingCsvImport({
      file,
      rawText,
      fileName,
      firstRowIsHeader: parsed.headerDetected,
      firstCard: parsed.cards[0],
      frontColumn: parsed.frontColumn,
      backColumn: parsed.backColumn,
      unclosedQuoteLine: parsed.unclosedQuoteLine,
      cardCount: Array.from(bucketCounts.values()).reduce((sum, count) => sum + count, 0),
      skippedRows: parsed.skippedRows,
      deckBuckets: Array.from(bucketCounts.entries()).map(([csvDeck, count]) => ({ csvDeck, count })),
    });
  }, [clearActionError]);

  const csvPreviewRef = useRef<HTMLDivElement>(null);
  const previewVisible = importPanelMode === 'csv' && pendingCsvImport !== null;
  useLayoutEffect(() => {
    if (!previewVisible) return;
    const preview = csvPreviewRef.current;
    preview?.focus({ preventScroll: true });
    preview?.scrollIntoView?.({ block: 'start' });
  }, [previewVisible]);
  const csvReadRef = useRef(0);
  // Closing or replacing the panel also invalidates an outstanding native file picker.
  useLayoutEffect(() => () => { csvReadRef.current += 1; }, [importPanelMode]);

  const stageCsvPreviewFile = useCallback(async (file: File) => {
    if (importing) return;
    const request = ++csvReadRef.current;
    clearActionError();
    setPendingCsvImport(null);
    try {
      const rawText = typeof (file as { text?: unknown }).text === 'function'
        ? await file.text()
        : await new Response(file).text();
      if (request !== csvReadRef.current) return;
      stageCsvPreviewText(rawText, file.name || 'flashcards.csv', file);
    } catch (error: unknown) {
      if (request !== csvReadRef.current) return;
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [clearActionError, importing, stageCsvPreviewText]);

  const pickCsvForPreview = useCallback(async () => {
    if (importing) return;
    const request = ++csvReadRef.current;
    try {
      const { fileManager, extractFileName } = await import('@/utils/fileManager');
      if (request !== csvReadRef.current) return;
      const path = await fileManager.pickSingleFile({
        title: translate('library.import.csvPickTitle'),
        filters: [{ name: 'CSV / TSV', extensions: ['csv', 'tsv', 'txt'] }],
      });
      if (!path || request !== csvReadRef.current) return;
      clearActionError();
      setPendingCsvImport(null);
      const rawText = await fileManager.readTextFile(path);
      if (request !== csvReadRef.current) return;
      stageCsvPreviewText(rawText, extractFileName(path) || path);
    } catch (error: unknown) {
      if (request !== csvReadRef.current) return;
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [clearActionError, importing, translate, stageCsvPreviewText]);

  const handleImportApkg = useCallback(() => {
    if (importing) return;
    setComposerOpen(false);
    setImportDragActive(false);
    setPendingCsvImport(null);
    setApkgImportSummary(null);
    if (useMobileSingleScroll) resetScrollPosition();
    setImportPanelMode((prev) => (prev === 'apkg' ? null : 'apkg'));
  }, [importing, resetScrollPosition, useMobileSingleScroll]);

  const handleImportCsv = useCallback(() => {
    if (importing) return;
    setComposerOpen(false);
    setImportDragActive(false);
    setPendingCsvImport(null);
    setApkgImportSummary(null);
    if (useMobileSingleScroll) resetScrollPosition();
    setImportPanelMode((prev) => {
      if (prev === 'csv') return null;
      setCsvTargetDeck(deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : '');
      return 'csv';
    });
  }, [importing, deckFilter, resetScrollPosition, useMobileSingleScroll]);

  const handleApkgFileChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) {
      runImportApkg(file);
    }
  }, [runImportApkg]);

  const handleCsvFileChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) {
      void stageCsvPreviewFile(file);
    }
  }, [stageCsvPreviewFile]);

  const handleImportDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setImportDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (importing || !file || !importPanelMode) return;
    if (importPanelMode === 'apkg') {
      runImportApkg(file);
    } else {
      void stageCsvPreviewFile(file);
    }
  }, [importing, importPanelMode, runImportApkg, stageCsvPreviewFile]);

  // Capture the applied filters and count together. A pending search still shows the old page.
  const exportScope = useMemo(() => ({
    params: libraryListParams({ query, statusFilter, deckFilter, sortKey, sortDir }),
    total,
  }), [query, statusFilter, deckFilter, sortKey, sortDir, total]);
  const [exporting, setExporting] = useState(false);
  const exportDisabled = exporting || rowBusy || importing || searchPending || !!loadError || !visibleItems.length;
  const handleExportApkg = useCallback(async () => {
    if (exportDisabled) return;
    setExporting(true);
    try {
      const outcome = await exportLibraryApkg(selectedCards, translate('library.export.deckName', { defaultValue: 'DeepStudent' }), exportScope);
      if (outcome.status === 'exported') {
        const count = translate('library.export.success', { count: outcome.count });
        if (outcome.missingMedia > 0) {
          showGlobalNotification('warning', translate('library.export.successMissingMedia', {
            count: outcome.count, missing: outcome.missingMedia,
          }));
        } else {
          showGlobalNotification('success', translate('library.export.progressHint'), count);
        }
      } else if (outcome.status === 'empty') {
        showGlobalNotification('info', translate('library.export.empty', { defaultValue: 'The library has no cards yet' }));
      } else if (outcome.status === 'failed') {
        showGlobalNotification(
          'error',
          translate(outcome.reason === 'incomplete' ? 'library.export.incomplete' : 'library.export.failed'),
          outcome.reason === 'no-content' ? translate('library.export.noContent') : outcome.detail,
        );
      }
    } catch (error: unknown) {
      console.error('[FlashcardsLibrary] export failed:', error);
      showGlobalNotification('error', translate('library.export.failed', { defaultValue: 'Export failed' }));
    } finally {
      setExporting(false);
    }
  }, [exportDisabled, exportScope, selectedCards, translate]);
  const handleExportCsv = useCallback(async () => {
    if (exportDisabled) return;
    setExporting(true);
    try {
      const outcome = await exportLibraryCsv(selectedCards, {
        defaultDeck: translate('library.export.deckName'),
        fileName: 'flashcards.csv',
        title: translate('library.export.csvTitle'),
      }, exportScope);
      if (outcome.status === 'download-requested') {
        showGlobalNotification('info', translate('common:downloadRequested', { name: outcome.fileName }));
      } else if (outcome.status === 'exported') {
        showGlobalNotification('success', translate('library.export.success', { count: outcome.count }));
      } else if (outcome.status === 'empty') {
        showGlobalNotification('info', translate('library.export.empty'));
      } else if (outcome.status === 'failed') {
        showGlobalNotification('error', translate(outcome.reason === 'incomplete' ? 'library.export.incomplete' : 'library.export.failed'));
      }
    } catch (error: unknown) {
      console.error('[FlashcardsLibrary] export csv failed:', error);
      showGlobalNotification('error', translate('library.export.failed'));
    } finally {
      setExporting(false);
    }
  }, [exportDisabled, exportScope, selectedCards, translate]);
  const exportLabel = exporting
    ? translate('library.export.running', { defaultValue: 'Exporting…' })
    : selectedCards.length > 0
      ? translate('library.export.selected', { count: selectedCards.length, defaultValue: 'Export selected ({{count}})' })
      : translate(isFiltered ? 'library.export.filtered' : 'library.export.apkg', { count: total });
  const exportCsvLabel = exporting
    ? translate('library.export.running')
    : selectedCards.length > 0
      ? translate('library.export.csvSelected', { count: selectedCards.length })
      : translate(isFiltered ? 'library.export.csvFiltered' : 'library.export.csv', { count: total });

  const closeComposer = useCallback(() => {
    if (!creating && !occlusionSaveBridge.saving) {
      if (!draftFront && !draftBack && !draftTags && !Object.keys(fieldsByTemplate).length && draftDeck === (deckFilter ?? '')) {
        setDraftDeck(null);
      }
      setComposerOpen(false);
    }
  }, [creating, occlusionSaveBridge.saving, draftFront, draftBack, draftTags, fieldsByTemplate, draftDeck, deckFilter]);
  const handleOpenOcclusionBuilder = useCallback(() => {
    const defaultDeckName = deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : undefined;
    setImportPanelMode(null);
    setOcclusionDetail(defaultDeckName ? { defaultDeckName } : undefined);
    setDraftMode('occlusion');
    setComposerSessionKey((seq) => seq + 1);
    setComposerOpen(true);
  }, [deckFilter]);
  const handleOcclusionSaved = useCallback(() => {
    void refresh();
    setOcclusionDetail(undefined);
    setDraftMode('basic');
    setComposerSessionKey((seq) => seq + 1);
    setComposerOpen(false);
  }, [refresh]);
  const isOcclusionDraft = draftMode === 'occlusion';
  const selecting = !composerOpen && selectedCards.length > 0;
  const mobileChrome = useFlashcardsMobileChrome({
    title: composerOpen
      ? t(isOcclusionDraft ? 'occlusion.modalTitle' : 'library.create.new')
      : selecting ? t('library.selectedCount', { count: selectedCards.length }) : t('library.title'),
    subtitle: composerOpen || selecting ? undefined : listPending ? t('library.loading') : totalLabel,
    onBack: composerOpen ? closeComposer : selecting ? clearSelection : backToToday,
    rightActions: composerOpen ? (
      <DsButton
        type="button"
        variant="ghost"
        size="icon"
        className="!min-h-11 !min-w-11"
        data-testid={isOcclusionDraft ? 'occlusion-save-btn' : 'fc-lib-create-save-mobile'}
        aria-label={t(
          isOcclusionDraft
            ? (occlusionSaveBridge.saving ? 'occlusion.saving' : 'occlusion.saveAndEnqueue')
            : 'library.create.save',
        )}
        title={t(
          isOcclusionDraft
            ? (occlusionSaveBridge.saving ? 'occlusion.saving' : 'occlusion.saveAndEnqueue')
            : 'library.create.save',
        )}
        disabled={isOcclusionDraft ? (!occlusionSaveBridge.canSave || occlusionSaveBridge.saving) : (!draftValid || creating)}
        onClick={isOcclusionDraft ? occlusionSaveBridge.submit : () => handleSubmitDraft()}
      >
        <FloppyDisk size={20} />
      </DsButton>
    ) : <>
      {selecting ? (
        reviewTargets.length > 0 && (
          <DsButton
            variant="ghost" size="icon" className="!min-h-11 !min-w-11"
            aria-label={t('library.bulkReview', { count: reviewTargets.length })}
            disabled={rowBusy} onClick={handleBulkReview}
          >
            <Play size={18} weight="fill" />
          </DsButton>
        )
      ) : (
        <DsButton variant="ghost" size="icon" className="!min-h-11 !min-w-11" data-testid="fc-lib-new-card-mobile" aria-label={t('library.create.new')} onClick={openComposerWithDefaultDeck}>
          <Plus size={20} />
        </DsButton>
      )}
      <AppMenu onOpenChange={(open) => { if (!open) disarmBulkDelete(); }}>
        <AppMenuTrigger asChild>
          <DsButton variant="ghost" size="icon" className="!min-h-11 !min-w-11" aria-label={t('common:more')}><DotsThree size={22} /></DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={260}>
          {selecting ? <>
            <AppMenuItem icon={<Stack size={18} />} onClick={showMovePanel} disabled={rowBusy}>
              {t('library.moveToDeck')}
            </AppMenuItem>
            {enqueueTargets.length > 0 && (
              <AppMenuItem icon={<PlusCircle size={18} />} onClick={handleBulkEnqueue} disabled={rowBusy}>
                {t('library.bulkEnqueue', { count: enqueueTargets.length })}
              </AppMenuItem>
            )}
            {suspendTargets.length > 0 && (
              <AppMenuItem icon={<Pause size={18} />} onClick={handleBulkSuspend} disabled={rowBusy}>
                {t('library.bulkSuspend', { count: suspendTargets.length })}
              </AppMenuItem>
            )}
            {resumeTargets.length > 0 && (
              <AppMenuItem icon={<Play size={18} />} onClick={handleBulkResume} disabled={rowBusy}>
                {t('library.bulkResume', { count: resumeTargets.length })}
              </AppMenuItem>
            )}
          </> : <>
            <AppMenuItem icon={<ImageSquare size={18} />} onClick={handleOpenOcclusionBuilder} data-testid="fc-lib-new-occlusion-mobile">{t('occlusion.newCardButton')}</AppMenuItem>
            <AppMenuItem icon={<UploadSimple size={18} />} disabled={importing} onClick={handleImportApkg} data-testid="fc-lib-import-apkg-mobile">{t(importing ? 'library.import.running' : 'library.import.apkg')}</AppMenuItem>
            <AppMenuItem icon={<UploadSimple size={18} />} disabled={importing} onClick={handleImportCsv} data-testid="fc-lib-import-csv-mobile">{t(importing ? 'library.import.running' : 'library.import.csv')}</AppMenuItem>
          </>}
          <AppMenuItem icon={<DownloadSimple size={18} />} disabled={exportDisabled} onClick={() => void handleExportApkg()} data-testid="fc-lib-export-apkg">{exportLabel}</AppMenuItem>
          <AppMenuItem icon={<DownloadSimple size={18} />} disabled={exportDisabled} onClick={() => void handleExportCsv()} data-testid="fc-lib-export-csv-mobile">{exportCsvLabel}</AppMenuItem>
          {selecting && <>
            <AppMenuItem icon={<X size={18} />} onClick={clearSelection}>
              {t('library.clearSelection')}
            </AppMenuItem>
            <AppMenuItem
              icon={<Trash size={18} />} destructive disabled={rowBusy}
              onClick={(event) => {
                if (!bulkDeleteArmed) event.preventDefault();
                handleBulkDelete();
              }}
            >
              {t(bulkDeleteArmed ? 'library.bulkDeleteConfirm' : 'library.bulkDelete', { count: selectedCards.length })}
            </AppMenuItem>
          </>}
        </AppMenuContent>
      </AppMenu>
    </>,
  }, [t, composerOpen, isOcclusionDraft, listPending, totalLabel, closeComposer, backToToday, draftValid, creating, occlusionSaveBridge, handleSubmitDraft, openComposerWithDefaultDeck, handleOpenOcclusionBuilder, importing, handleImportApkg, handleImportCsv, exportDisabled, handleExportApkg, handleExportCsv, exportLabel, exportCsvLabel, selectedCards, rowBusy, clearSelection, showMovePanel, bulkDeleteArmed, disarmBulkDelete]);

  const actionErrorBanner = actionError ? (
    <div role="alert" className="wb-fc-banner flex items-center justify-between gap-3 text-destructive">
      <span className="min-w-0 break-words text-destructive">{actionError}</span>
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        onClick={clearActionError}
      >
        {t('library.dismiss')}
      </DsButton>
    </div>
  ) : null;
  // 共用表单保留草稿、模板与多行内容，手机只将保存、返回移到宿主顶栏。
  const composer = composerOpen ? (
    <div
      key={composerSessionKey}
      className={mobileChrome ? 'wb-fc-screen fc-lib-mobile-composer' : 'fc-lib-composer'}
      data-testid="fc-lib-composer"
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKeyEvent(event) || isOcclusionDraft) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeComposer();
        } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (draftValid) handleSubmitDraft();
        }
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={translate('library.create.typeLabel', { defaultValue: 'Card type' })}
          className="fc-lib-types"
        >
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={draftMode === 'basic'}
            data-testid="fc-lib-create-mode-basic"
            disabled={creating || occlusionSaveBridge.saving}
            onClick={() => setDraftMode('basic')}
            className={cn(
              'h-8 flex-1 rounded-md px-3 text-sm font-medium sm:flex-initial',
              coarseHitClassFor32,
              draftMode === 'basic'
                ? 'bg-card text-foreground shadow-sm hover:bg-card'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {translate('library.create.typeBasic', { defaultValue: 'Basic (Q&A)' })}
          </DsButton>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={draftMode === 'cloze'}
            data-testid="fc-lib-create-mode-cloze"
            disabled={creating || occlusionSaveBridge.saving}
            onClick={() => setDraftMode('cloze')}
            className={cn(
              'h-8 flex-1 rounded-md px-3 text-sm font-medium sm:flex-initial',
              coarseHitClassFor32,
              draftMode === 'cloze'
                ? 'bg-card text-foreground shadow-sm hover:bg-card'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {translate('library.create.typeCloze', { defaultValue: 'Cloze deletion' })}
          </DsButton>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={draftMode === 'occlusion'}
            data-testid="fc-lib-create-mode-occlusion"
            disabled={creating || occlusionSaveBridge.saving}
            onClick={() => setDraftMode('occlusion')}
            className={cn(
              'h-8 flex-1 rounded-md px-3 text-sm font-medium sm:flex-initial',
              coarseHitClassFor32,
              draftMode === 'occlusion'
                ? 'bg-card text-foreground shadow-sm hover:bg-card'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {translate('library.create.typeOcclusion', { defaultValue: 'Image occlusion' })}
          </DsButton>
        </div>
        {draftMode === 'cloze' ? (
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid="fc-lib-create-insert-cloze"
            disabled={creating}
            onClick={() => handleInsertDraftCloze(draftFrontRef.current)}
            className={cn('!h-9 !min-h-0 gap-1.5 bg-foreground/[0.04] px-3 text-xs hover:bg-foreground/[0.08]', coarseHitClassFor32)}
          >
            <BracketsCurly size={14} aria-hidden="true" />
            <span>
              {translate('library.create.insertCloze', { defaultValue: 'Insert cloze' })}
              {' '}
              <code className="font-mono">{`{{c${nextClozeIndex(draftFront)}::...}}`}</code>
            </span>
          </DsButton>
        ) : null}
      </div>
      {draftMode === 'occlusion' ? (
        <div data-testid="image-occlusion-builder-inline">
          <ImageOcclusionBuilderPanel
            initialDetail={occlusionDetail}
            defaultDeckName={draftDeck?.trim() || (deckFilter && deckFilter !== DECK_FILTER_ALL ? deckFilter : undefined)}
            deckSuggestions={namedDeckPaths}
            hideHeader
            hideFooterActions={mobileChrome}
            onCancel={closeComposer}
            onSaveBridgeChange={setOcclusionSaveBridge}
            onSaved={handleOcclusionSaved}
          />
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
            {t('library.create.templateLabel')}
            <AppSelect
              data-testid="fc-lib-create-template"
              disabled={creating}
              ariaLabel={translate('library.create.templateLabel', { defaultValue: 'Card template' })}
              value={selectedTemplate?.id ?? ''}
              onValueChange={setDraftTemplateId}
              options={templateSelectOptions}
              size="default"
              variant="outline"
              width={240}
              align="start"
              rootClassName="min-w-0 max-w-full"
              className="h-11 w-60 max-w-full border-border/60 text-sm font-normal"
            />
          </div>
          <label className="flex flex-col gap-2 text-sm font-medium">
            {draftMode === 'cloze'
              ? translate('library.create.clozeTextLabel', { defaultValue: 'Cloze text (with {{c1::...}})' })
              : draftLayout.front === 'Front' ? t('library.create.frontLabel') : draftLayout.front}
            <textarea
              ref={draftFrontRef}
              data-testid="fc-lib-create-front"
              disabled={creating}
              autoFocus
              rows={mobileChrome ? 5 : 3}
              value={draftFront}
              onChange={(event) => setDraftFront(event.target.value)}
              placeholder={draftMode === 'cloze'
                ? translate('library.create.clozeFrontPlaceholder', { defaultValue: 'Enter text, highlight a key term, and click Insert cloze for {{c1::...}}' })
                : t('library.create.frontPlaceholder')}
              className="w-full resize-y rounded-md border border-border bg-background p-3 text-base font-normal"
            />
          </label>
          {draftClozeInvalid ? (
            <p role="status" className="flex items-center gap-1.5 text-xs text-warning">
              <Warning size={13} aria-hidden="true" />
              {t('session.invalidClozeEdit')}
            </p>
          ) : null}
          <label className="flex flex-col gap-2 text-sm font-medium">
            {draftMode === 'cloze'
              ? translate('library.create.clozeExtraLabel', { defaultValue: 'Extra note (optional)' })
              : draftLayout.back === 'Back' ? t('library.create.backLabel') : draftLayout.back}
            <textarea
              ref={draftBackRef}
              data-testid="fc-lib-create-back"
              disabled={creating}
              rows={mobileChrome ? 4 : 3}
              value={draftBack}
              onChange={(event) => setDraftBack(event.target.value)}
              placeholder={draftMode === 'cloze'
                ? translate('library.create.clozeBackPlaceholder', { defaultValue: 'Explanation or source shown on back (optional)' })
                : t('library.create.backPlaceholder')}
              className="w-full resize-y rounded-md border border-border bg-background p-3 text-base font-normal"
            />
          </label>
          {selectedTemplate && (
            <TemplateFieldInputs
              fields={draftLayout.additional}
              changes={draftFields}
              disabled={creating}
              onChange={({ name }, value) => setFieldsByTemplate((prev) => ({
                ...prev,
                [selectedTemplate.id]: { ...prev[selectedTemplate.id], [name]: value },
              }))}
            />
          )}
          {missingFields && <p className="text-xs text-muted-foreground">{t('library.create.missingFields')}</p>}
          <div className="fc-lib-draft-fields">
            <label className="flex min-w-0 flex-col gap-2 text-sm font-medium">
              {translate('library.editTags', { defaultValue: 'Tags (comma separated)' })}
              <Input
                value={draftTags}
                onChange={(event) => setDraftTags(event.target.value)}
                placeholder={translate('library.create.tagsPlaceholder', { defaultValue: 'e.g. Calculus, Key concept' })}
                data-testid="fc-lib-create-tags"
                disabled={creating}
                className="h-11 text-base font-normal"
              />
            </label>
            <label className="flex min-w-0 flex-col gap-2 text-sm font-medium">
              {t('library.create.deckLabel')}
              <Input
                data-testid="fc-lib-create-deck"
                disabled={creating}
                value={draftDeck ?? ''}
                onChange={(event) => setDraftDeck(event.target.value)}
                list={`${filtersId}-deck-suggestions`}
                placeholder={t('library.create.deckPlaceholder')}
                className="h-11 text-base font-normal"
              />
              <datalist id={`${filtersId}-deck-suggestions`}>
                {namedDeckPaths.map((path) => (
                  <option key={path} value={path} />
                ))}
              </datalist>
            </label>
          </div>
          <div className="fc-lib-composer-actions">
            {mobileChrome ? (
              <p className="text-xs text-muted-foreground">{t(creating ? 'library.create.saving' : 'library.create.hint')}</p>
            ) : (
              <DsButton
                type="button"
                variant="primary"
                disabled={!draftValid || creating}
                aria-keyshortcuts="Control+Enter Meta+Enter"
                data-testid="fc-lib-create-save"
                onClick={() => handleSubmitDraft()}
                title={draftValid ? undefined : translate(missingFields ? 'library.create.missingFields' : 'library.create.incomplete')}
                className="wb-fcx-cta-primary fc-lib-create-cta text-sm"
              >
                {creating ? translate('library.create.saving') : translate('library.create.save')}
                {!creating && <kbd className="wb-fc-keycap" aria-hidden="true">⌘/Ctrl+Enter</kbd>}
              </DsButton>
            )}
            <DsButton
              type="button"
              variant="default"
              disabled={!draftValid || creating}
              data-testid="fc-lib-create-another"
              onClick={() => handleSubmitDraft(true)}
              className="fc-lib-create-cta text-sm"
            >
              {t('library.create.saveAnother')}
            </DsButton>
            {!mobileChrome && <>
              <DsButton
                type="button"
                variant="ghost"
                disabled={creating}
                onClick={closeComposer}
                className="text-sm"
              >
                {translate('common:cancel', { defaultValue: 'Cancel' })}
              </DsButton>
              <span className="fc-lib-composer-hint">{translate('library.create.hint')}</span>
            </>}
          </div>
        </>
      )}
      {!mobileChrome && actionErrorBanner}
    </div>
  ) : null;

  if (mobileChrome && composerOpen) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {actionErrorBanner && (
          <div className="max-h-[30%] shrink-0 overflow-y-auto px-3 pt-2">{actionErrorBanner}</div>
        )}
        <ScrollArea applyDefaultViewportClassName={false} className="min-h-0 flex-1">{composer}</ScrollArea>
      </div>
    );
  }

  // 两个队列分区共用同一行渲染（行为完全一致，仅容器视觉不同）。
  const renderCardRow = (card: AnkiLibraryCard, index: number) => (
    <MemoizedLibraryCardRow
      key={card.id}
      card={card}
      index={index}
      rowWindow={rowWindow && visibleItems.length > rowWindow.initialRows ? rowWindow : undefined}
      busy={rowBusy}
      deleting={busyCardId === card.id}
      selected={selectedIds.has(card.id)}
      expanded={expandedId === card.id}
      confirmingDelete={deleteCandidateId === card.id}
      onToggleSelect={handleToggleSelect}
      onToggleExpand={handleToggleExpand}
      onStartReview={handleStartReview}
      onEnqueue={handleEnqueue}
      onToggleSuspended={handleToggleSuspended}
      onRequestDelete={handleRequestDelete}
      onCancelDelete={handleCancelDelete}
      onConfirmDelete={handleConfirmDelete}
      onSaveEdit={handleSaveEdit}
      onUndoReview={handleUndoReview}
      onResetProgress={handleResetProgress}
      onRowKeyDown={handleRowKeyDown}
      rowRef={registerRowRef}
    />
  );

  const creationActions = (
    <>
      {!composerOpen && (
        <DsButton
          type="button"
          variant="primary"
          iconOnly={isSmallScreen}
          aria-label={translate('library.create.new')}
          onClick={openComposerWithDefaultDeck}
          aria-expanded={false}
          className="wb-fcx-cta-primary fc-lib-create-cta text-sm"
        >
          <Plus size={18} />
          {!isSmallScreen && translate('library.create.new')}
        </DsButton>
      )}
      {!composerOpen && (
        <DsButton
          type="button"
          variant="default"
          iconOnly={isSmallScreen}
          aria-label={translate('occlusion.newCardButton')}
          onClick={handleOpenOcclusionBuilder}
          title={translate('occlusion.newCardButton')}
          className="fc-lib-create-cta text-sm"
          data-testid="fc-lib-new-occlusion"
        >
          <ImageSquare size={18} />
          {!isSmallScreen && translate('occlusion.newCardButton')}
        </DsButton>
      )}
      <AppMenu>
        <AppMenuTrigger asChild>
          <DsButton
            type="button"
            variant="default"
            iconOnly
            aria-label={translate('common:more', { defaultValue: 'More' })}
            title={translate('common:more', { defaultValue: 'More' })}
            className="fc-lib-create-cta text-sm"
            data-testid="fc-lib-more-actions"
          >
            <DotsThree size={18} />
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={260}>
          <AppMenuItem
            icon={<UploadSimple size={16} />}
            disabled={importing}
            onClick={handleImportApkg}
            title={translate('library.import.hint')}
            data-testid="fc-lib-import-apkg"
          >
            {importing ? translate('library.import.running') : translate('library.import.apkg')}
          </AppMenuItem>
          <AppMenuItem
            icon={<UploadSimple size={16} />}
            disabled={importing}
            onClick={handleImportCsv}
            title={translate('library.import.csvHint')}
            data-testid="fc-lib-import-csv"
          >
            {importing ? translate('library.import.running') : translate('library.import.csv')}
          </AppMenuItem>
          <AppMenuItem
            icon={<DownloadSimple size={16} />}
            disabled={exportDisabled}
            onClick={() => void handleExportApkg()}
            title={translate('library.export.hint')}
            data-testid="fc-lib-export-apkg"
          >
            {exportLabel}
          </AppMenuItem>
          <AppMenuItem
            icon={<DownloadSimple size={16} />}
            disabled={exportDisabled}
            onClick={() => void handleExportCsv()}
            title={translate('library.export.csvHint')}
            data-testid="fc-lib-export-csv"
          >
            {exportCsvLabel}
          </AppMenuItem>
        </AppMenuContent>
      </AppMenu>
    </>
  );
  const listBody = loadError ? (
    <div role="alert" className="wb-fc-empty">
      <p className="break-words text-destructive">{loadError}</p>
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => void refresh()}
      >
        {t('library.retry')}
      </DsButton>
    </div>
  ) : listPending && visibleItems.length === 0 ? (
    <div role="status">
      <span className="sr-only">{t('library.loading')}</span>
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className="fc-lib-skeleton-row">
          <div className="fc-lib-skeleton" style={{ width: `${52 + (index % 3) * 14}%` }} />
          <div className="fc-lib-skeleton" style={{ width: `${30 + (index % 4) * 10}%`, height: 10 }} />
        </div>
      ))}
    </div>
  ) : visibleItems.length === 0 ? (
    <div className="wb-fc-empty" role="status">
      <Stack size={28} className="text-muted-foreground/50" weight="duotone" />
      <p>{isFiltered ? translate('library.noMatches') : t('library.empty')}</p>
      {isFiltered ? (
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleClearFilters}
        >
          {translate('library.clearFilters')}
        </DsButton>
      ) : (
        <p className="max-w-md text-xs text-muted-foreground">
          {translate('library.emptyHint')}
        </p>
      )}
    </div>
  ) : (
    <div aria-busy={listPending} className={listPending ? 'fc-lib-list-dimmed' : undefined}>
      <div className="fc-lib-list-head">
        <Checkbox
          checked={allVisibleSelected || (selectedCards.length > 0 ? 'indeterminate' : false)}
          aria-label={translate('library.selectAll')}
          disabled={rowBusy}
          onClick={handleToggleSelectAll}
        />
        <span>{translate('library.selectAll')}</span>
        <span className="fc-lib-kbd-hint">{translate('library.keyboardHint')}</span>
      </div>
      {inboxItems.length > 0 ? (
        <section
          className="fc-lib-queue-section"
          data-queue="inbox"
          aria-label={translate('library.queue.inboxTitle', {
            defaultValue: 'Generated · Not in queue',
          })}
        >
          <div className="fc-lib-queue-head" data-queue="inbox">
            <Tray size={14} weight="duotone" aria-hidden="true" />
            <span className="fc-lib-queue-title">
              {translate('library.queue.inboxTitle', { defaultValue: 'Generated · Not in queue' })}
            </span>
            <span className="fc-lib-queue-count font-mono tabular-nums">{inboxItems.length}</span>
            <span className="fc-lib-queue-hint">
              {translate('library.queue.inboxHint', {
                defaultValue: "Not scheduled yet, so these won't appear in the due queue",
              })}
            </span>
            <DsButton
              type="button"
              variant="default"
              size="sm"
              disabled={rowBusy}
              onClick={handleEnqueueInbox}
              className="fc-lib-queue-cta text-xs"
            >
              <PlusCircle size={13} />
              {translate('library.queue.enqueueAll', {
                count: inboxItems.length,
                defaultValue: 'Add to review ({{count}})',
              })}
            </DsButton>
          </div>
          <ul className="wb-fc-list-ul">
            {inboxItems.map(renderCardRow)}
          </ul>
        </section>
      ) : null}
      {scheduledItems.length > 0 ? (
        <section
          className="fc-lib-queue-section"
          data-queue="scheduled"
          aria-label={translate('library.queue.scheduledTitle', {
            defaultValue: 'Review queue',
          })}
        >
          {/* 仅当上方存在收件箱时才需要显式的队列区头做视觉分界 */}
          {inboxItems.length > 0 ? (
            <div className="fc-lib-queue-head" data-queue="scheduled">
              <Stack size={14} weight="duotone" aria-hidden="true" />
              <span className="fc-lib-queue-title">
                {translate('library.queue.scheduledTitle', { defaultValue: 'Review queue' })}
              </span>
              <span className="fc-lib-queue-count font-mono tabular-nums">{scheduledItems.length}</span>
              {scheduledDueCount > 0 ? (
                <span className="fc-lib-queue-hint font-mono tabular-nums" data-tone="due">
                  {translate('library.queue.dueCount', {
                    count: scheduledDueCount,
                    defaultValue: '{{count}} due',
                  })}
                </span>
              ) : null}
            </div>
          ) : null}
          <ul className="wb-fc-list-ul">
            {scheduledItems.map((card, index) => renderCardRow(card, inboxItems.length + index))}
          </ul>
        </section>
      ) : null}
    </div>
  );

  const content = (
    <div ref={libraryScreenRef} className="wb-fc-screen fc-lib-screen" data-single-scroll={useMobileSingleScroll ? 'true' : undefined}>
      <div className="wb-fc-toolbar">
        <LibrarySearchBar
          key={searchReset}
          storeQuery={query}
          placeholder={t('library.searchPlaceholder')}
          searchLabel={t('library.searchLabel')}
          searchButtonText={t('library.search')}
          showSearchButton={!isSmallScreen}
          onPendingChange={setSearchPending}
          onSubmitSearch={handleSubmitSearch}
        />
        {!mobileChrome && <div className="fc-lib-create">{creationActions}</div>}
        {isSmallScreen && (
          <DsButton
            variant="ghost"
            size="icon"
            aria-label={translate('library.filter.label')}
            aria-expanded={filtersOpen}
            aria-controls={filtersId}
            onClick={() => setFiltersOpen((open) => !open)}
            className="relative min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)]"
          >
            <SlidersHorizontal size={18} />
            {statusFilter !== 'all' || deckFilter !== null || sortKey !== 'default' ? <span className="fc-lib-filter-dot" /> : null}
          </DsButton>
        )}
      </div>

      {moveTarget !== null && selectedCards.length > 0 ? (
        <div className="mx-3 flex flex-wrap items-end gap-2 rounded-lg border p-3" data-testid="fc-lib-move">
          <label className="min-w-0 basis-full text-sm sm:flex-1">
            {t('library.moveToDeck')}
            <Input
              autoFocus
              className="mt-1 h-11 min-w-0 text-base"
              placeholder={t('library.moveDeckPlaceholder')}
              list={`${filtersId}-move-decks`}
              value={moveTarget}
              onChange={(event) => setMoveTarget(event.target.value)}
              onKeyDown={(event) => {
                if (isComposingKeyEvent(event)) return;
                if (event.key === 'Escape') setMoveTarget(null);
                if (event.key === 'Enter') void submitMove();
              }}
              disabled={rowBusy}
            />
          </label>
          <datalist id={`${filtersId}-move-decks`}>
            {namedDeckPaths.map((path) => <option key={path} value={path} />)}
          </datalist>
          <DsButton variant="ghost" disabled={rowBusy} onClick={() => setMoveTarget(null)}>{t('library.cancel')}</DsButton>
          <DsButton variant="primary" disabled={rowBusy || !moveTarget.trim()} onClick={() => void submitMove()}>
            {t('library.moveCount', { count: selectedCards.length })}
          </DsButton>
        </div>
      ) : null}

      {apkgImportSummary ? (
        <section
          role="status"
          aria-label={translate('common:flashcards_import_banner.region_label', {
            defaultValue: 'Anki deck import summary',
          })}
          data-testid="fc-lib-apkg-import-summary"
          className="relative flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl border border-success/35 bg-success/5 p-3 text-sm"
        >
          <div className="flex min-w-0 flex-1 basis-64 items-start gap-2 pe-9 lg:pe-0">
            <CheckCircle
              size={20}
              weight="duotone"
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-success"
            />
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-foreground">
                  {translate('common:flashcards_import_banner.title', { defaultValue: 'Deck imported' })}
                </span>
                <span
                  data-testid="fc-lib-apkg-summary-deck"
                  title={apkgImportSummary.deckName}
                  className="max-w-full truncate text-sm text-muted-foreground"
                >
                  {apkgImportSummary.deckName}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                <span data-testid="fc-lib-apkg-summary-cards">
                  {translate('common:flashcards_import_banner.cards_count', {
                    count: apkgImportSummary.importedCards,
                    defaultValue: '{{count}} cards',
                  })}
                </span>
                {apkgImportSummary.reviewEnqueued > 0 ? (
                  <span data-testid="fc-lib-apkg-summary-queued">
                    {translate('common:flashcards_import_banner.queued_count', {
                      count: apkgImportSummary.reviewEnqueued,
                      defaultValue: '{{count}} added to review',
                    })}
                  </span>
                ) : null}
                {apkgImportSummary.reviewSuspended > 0 ? (
                  <span data-testid="fc-lib-apkg-summary-suspended">
                    {translate('common:flashcards_import_banner.suspended_count', {
                      count: apkgImportSummary.reviewSuspended,
                      defaultValue: '{{count}} suspended',
                    })}
                  </span>
                ) : null}
                {apkgImportSummary.mediaCount > 0 ? (
                  <span data-testid="fc-lib-apkg-summary-media">
                    {translate('common:flashcards_import_banner.media_count', {
                      count: apkgImportSummary.mediaCount,
                      defaultValue: '{{count}} media files',
                    })}
                  </span>
                ) : null}
                {apkgImportSummary.mediaSkipped > 0 ? (
                  <span data-testid="fc-lib-apkg-summary-skipped" className="text-amber-700 dark:text-amber-400">
                    {translate('common:flashcards_import_banner.media_skipped', {
                      count: apkgImportSummary.mediaSkipped,
                      defaultValue: '{{count}} media files skipped',
                    })}
                  </span>
                ) : null}
                {apkgImportSummary.reviewWithHistory > 0 ? (
                  <span>
                    {translate('common:flashcards_import_banner.history_count', {
                      count: apkgImportSummary.reviewWithHistory,
                      defaultValue: '{{count}} kept review history',
                    })}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 max-lg:w-full">
            <DsButton
              type="button"
              variant="primary"
              size="sm"
              disabled={studyingImportedDeck || studyableImportCount === 0}
              data-testid="fc-lib-apkg-summary-study"
              onClick={() => void handleStudyImportedDeck()}
              className="wb-fcx-cta-primary gap-1.5 text-sm max-lg:grow"
            >
              <Play size={14} weight="fill" aria-hidden="true" />
              {importStudyLabel(translate, studyableImportCount, studyingImportedDeck)}
            </DsButton>
            {apkgImportSummary.deckFilterPath !== null ? (
              <DsButton
                type="button"
                variant="default"
                size="sm"
                data-testid="fc-lib-apkg-summary-filter"
                onClick={handleFilterImportedDeck}
                className="gap-1.5 text-sm max-lg:grow"
              >
                <Funnel size={14} aria-hidden="true" />
                {translate('common:flashcards_import_banner.filter_deck', {
                  defaultValue: 'View deck',
                })}
              </DsButton>
            ) : null}
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              className="max-lg:absolute max-lg:end-0 max-lg:top-0"
              data-testid="fc-lib-apkg-summary-dismiss"
              aria-label={translate('common:close', { defaultValue: 'Close' })}
              title={translate('common:close', { defaultValue: 'Close' })}
              onClick={() => setApkgImportSummary(null)}
            >
              <X size={16} aria-hidden="true" />
            </DsButton>
          </div>
        </section>
      ) : null}

      {importPanelMode ? (
        <div
          className="fc-lib-composer fc-lib-import"
          data-testid="fc-lib-import-panel"
          role="region"
          aria-label={
            importPanelMode === 'apkg'
              ? translate('library.import.apkgPanelTitle', { defaultValue: 'Import Anki deck (.apkg)' })
              : translate('library.import.csvPanelTitle', { defaultValue: 'Import spreadsheet cards (.csv / .tsv)' })
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium text-foreground">
              {importPanelMode === 'apkg'
                ? translate('library.import.apkgPanelTitle', { defaultValue: 'Import Anki deck (.apkg)' })
                : translate('library.import.csvPanelTitle', { defaultValue: 'Import spreadsheet cards (.csv / .tsv)' })}
            </div>
            <DsButton
              type="button"
              variant="ghost"
              size="icon"
              aria-label={translate('common:close', { defaultValue: 'Close' })}
              onClick={() => {
                setPendingCsvImport(null);
                setImportPanelMode(null);
              }}
              disabled={importing}
              data-testid="fc-lib-import-panel-close"
              className="min-h-[32px] min-w-[32px]"
            >
              <X size={16} />
            </DsButton>
          </div>

          {importPanelMode === 'csv' ? (
            <div className="space-y-1.5">
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                <label
                  htmlFor="fc-lib-csv-target-deck-select"
                  className="shrink-0 text-xs font-medium text-muted-foreground"
                >
                  {translate('library.import.csvTargetDeckLabel', { defaultValue: 'Target deck' })}
                </label>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <AppSelect
                    id="fc-lib-csv-target-deck-select"
                    data-testid="fc-lib-csv-target-deck-select"
                    ariaLabel={translate('library.import.csvTargetDeckLabel', { defaultValue: 'Target deck' })}
                    value={
                      csvTargetDeck && namedDeckPaths.includes(csvTargetDeck)
                        ? csvTargetDeck
                        : csvTargetDeck
                          ? '__custom__'
                          : ''
                    }
                    onValueChange={(nextVal) => {
                      if (nextVal !== '__custom__') {
                        setCsvTargetDeck(nextVal);
                      }
                    }}
                    options={csvTargetDeckSelectOptions}
                    size="default"
                    variant="outline"
                    width={240}
                    align="start"
                    rootClassName="min-w-0 max-w-full flex-[1_1_14rem]"
                    className="w-full min-w-0 border-border text-sm font-normal"
                  />
                  <Input
                    type="text"
                    data-testid="fc-lib-csv-target-deck-input"
                    aria-label={translate('library.import.csvTargetDeckCustom', { defaultValue: 'Custom target deck name' })}
                    placeholder={translate('library.import.csvTargetDeckPlaceholder', {
                      defaultValue: 'New deck name (optional)',
                    })}
                    value={csvTargetDeck}
                    onChange={(event) => setCsvTargetDeck(event.target.value)}
                    className="fc-lib-csv-deck min-w-0 flex-[1_1_14rem]"
                  />
                </div>
              </div>
              <p
                data-testid="fc-lib-csv-target-summary"
                className="text-xs text-muted-foreground"
              >
                {csvTargetDeck.trim()
                  ? translate('library.import.csvTargetSummaryExplicit', {
                      deck: csvTargetDeck.trim(),
                      defaultValue: 'Cards without a deck column will be imported into “{{deck}}”.',
                    })
                  : deckFilter && deckFilter !== DECK_FILTER_ALL
                    ? translate('library.import.csvTargetSummaryFiltered', {
                        deck: deckFilter,
                        defaultValue: 'Currently viewing deck “{{deck}}”; cards without a deck column will go there (override above).',
                      })
                    : deckFilter === ''
                      ? translate('library.import.csvTargetSummaryUngrouped', {
                          defaultValue: 'Currently viewing “No deck”; cards without a deck column will be ungrouped unless you choose a deck above.',
                        })
                      : translate('library.import.csvTargetSummaryAll', {
                          defaultValue: 'Uses the CSV deck column when present; rows without one will be ungrouped.',
                        })}
              </p>
            </div>
          ) : null}

          <div
            onDragOver={(event) => {
              event.preventDefault();
              setImportDragActive(true);
            }}
            onDragLeave={() => setImportDragActive(false)}
            onDrop={handleImportDrop}
            data-testid="fc-lib-import-dropzone"
            aria-busy={importing}
            className={cn(
              'fc-lib-dropzone flex flex-col items-start justify-between gap-3 rounded-lg border border-dashed p-4 transition-colors sm:flex-row sm:items-center',
              importDragActive
                ? 'border-primary bg-primary/5'
                : 'border-border/70 bg-muted/20',
            )}
          >
            <div className="space-y-1 text-xs text-muted-foreground">
              {importing && importPanelMode === 'apkg' ? (
                <div role="status" className="flex items-center gap-2 text-sm text-foreground">
                  <Stack size={18} aria-hidden="true" className="shrink-0 text-primary" />
                  {importPhase === 'refreshing'
                    ? translate('library.import.refreshing', { defaultValue: 'Updating the card library…' })
                    : translate('library.import.reading', { defaultValue: 'Importing cards, review history and media…' })}
                </div>
              ) : (
                <>
                  <p className="text-sm font-medium text-foreground">
                    {importPanelMode === 'apkg'
                      ? translate('library.import.apkgDropHint', { defaultValue: 'Drop an .apkg file here, or choose a local file to import' })
                      : translate('library.import.csvDropHint', { defaultValue: 'Drop a .csv / .tsv file here, or choose a local file to import' })}
                  </p>
                  <p>
                    {importPanelMode === 'apkg'
                      ? translate('library.import.hint')
                      : translate('library.import.csvHint')}
                  </p>
                </>
              )}
              {importPanelMode === 'apkg' ? (
                <input
                  ref={apkgFileInputRef}
                  type="file"
                  accept=".apkg,application/octet-stream,application/zip"
                  data-testid="fc-lib-apkg-file-input"
                  aria-label={translate('library.import.apkg')}
                  disabled={importing}
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={handleApkgFileChange}
                  className="sr-only"
                />
              ) : (
                <input
                  ref={csvFileInputRef}
                  type="file"
                  accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values"
                  data-testid="fc-lib-csv-file-input"
                  aria-label={translate('library.import.csv')}
                  disabled={importing}
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={handleCsvFileChange}
                  className="sr-only"
                />
              )}
            </div>
            <div className={cn('shrink-0 items-center gap-2 max-sm:w-full', importing && importPanelMode === 'apkg' ? 'hidden' : 'flex')}>
              <DsButton
                type="button"
                variant="primary"
                size="sm"
                className="wb-fcx-cta-primary max-sm:w-full"
                disabled={importing}
                data-testid={importPanelMode === 'apkg' ? 'fc-lib-apkg-choose-btn' : 'fc-lib-csv-choose-btn'}
                onClick={() => {
                  if (importPanelMode === 'apkg') {
                    if (preferDomApkgInput && apkgFileInputRef.current) {
                      apkgFileInputRef.current.click();
                    } else {
                      runImportApkg();
                    }
                  } else if (preferDomCsvInput && csvFileInputRef.current) {
                    csvFileInputRef.current.click();
                  } else {
                    void pickCsvForPreview();
                  }
                }}
              >
                <UploadSimple size={16} />
                {importing
                  ? translate('library.import.running')
                  : importPanelMode === 'csv'
                    ? translate('library.import.chooseCsvFile', { defaultValue: 'Choose file to preview' })
                    : translate('library.import.chooseFile', { defaultValue: 'Choose file & import' })}
              </DsButton>
            </div>
          </div>

          {importPanelMode === 'csv' && pendingCsvImport ? (
            <div
              ref={csvPreviewRef}
              tabIndex={-1}
              data-testid="fc-lib-csv-confirm-banner"
              className="fc-lib-csv-preview [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              <div className="space-y-1 text-xs">
                <p className="text-sm font-medium text-foreground">
                  {translate('library.import.csvConfirmHeading', {
                    fileName: pendingCsvImport.fileName,
                    count: pendingCsvImport.cardCount,
                    defaultValue: 'Confirm import of “{{fileName}}” ({{count}} cards)',
                  })}
                  {pendingCsvImport.skippedRows > 0
                    ? ` · ${translate('library.import.csvConfirmSkipped', {
                        skipped: pendingCsvImport.skippedRows,
                        defaultValue: 'Skipped {{skipped}} blank or invalid rows',
                      })}`
                    : ''}
                </p>
                {pendingCsvImport.unclosedQuoteLine ? (
                  <p role="alert" className="text-destructive">
                    {translate('library.import.csvQuote', { line: pendingCsvImport.unclosedQuoteLine })}
                  </p>
                ) : (
                  <>
                    <p className="text-muted-foreground">{translate('library.import.csvAppendNotice')}</p>
                    <label className="flex min-h-9 cursor-pointer items-center gap-2 [@media(pointer:coarse)]:min-h-11">
                      <Checkbox
                        data-testid="fc-lib-csv-header"
                        checked={pendingCsvImport.firstRowIsHeader}
                        disabled={importing}
                        onCheckedChange={(checked) => stageCsvPreviewText(
                          pendingCsvImport.rawText, pendingCsvImport.fileName, pendingCsvImport.file, checked === true,
                        )}
                      />
                      {translate('library.import.csvHeader')}
                    </label>
                    {pendingCsvImport.firstCard ? (
                      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                        <dt className="text-muted-foreground">{translate('library.import.csvFront', { column: pendingCsvImport.frontColumn })}</dt>
                        <dd className="max-h-20 overflow-auto whitespace-pre-wrap">{pendingCsvImport.firstCard.front}</dd>
                        <dt className="text-muted-foreground">{translate('library.import.csvBack', { column: pendingCsvImport.backColumn ?? '—' })}</dt>
                        <dd className="max-h-20 overflow-auto whitespace-pre-wrap">{pendingCsvImport.firstCard.back || '—'}</dd>
                        {pendingCsvImport.firstCard.tags.length > 0 && (
                          <>
                            <dt className="text-muted-foreground">{translate('library.meta.tags')}</dt>
                            <dd className="max-h-20 overflow-auto break-words">{pendingCsvImport.firstCard.tags.join(' · ')}</dd>
                          </>
                        )}
                      </dl>
                    ) : <p className="text-destructive">{translate('library.import.csvEmpty')}</p>}
                  </>
                )}
                {pendingCsvImport.cardCount > 0 && <p className="text-muted-foreground">
                  {translate('library.import.csvConfirmTargetDecks', {
                    decks: pendingCsvDeckPreview
                      .map((item) => `${item.deck} (${item.count})`)
                      .join((i18n?.resolvedLanguage ?? i18n?.language ?? '').toLowerCase().startsWith('zh') ? '、' : ', '),
                    defaultValue: 'Target decks: {{decks}}',
                  })}
                </p>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={importing}
                  data-testid="fc-lib-csv-cancel-btn"
                  onClick={() => {
                    csvReadRef.current += 1;
                    setPendingCsvImport(null);
                  }}
                >
                  {translate('common:cancel', { defaultValue: 'Cancel' })}
                </DsButton>
                <DsButton
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={importing || pendingCsvImport.cardCount === 0}
                  data-testid="fc-lib-csv-confirm-btn"
                  onClick={() => runImportCsv(pendingCsvImport)}
                >
                  {importing
                    ? translate('library.import.running')
                    : translate('library.import.csvConfirmButton', {
                        count: pendingCsvImport.cardCount,
                        defaultValue: 'Confirm import ({{count}})',
                      })}
                </DsButton>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {composer}
      {!composerOpen && actionErrorBanner}

      <div id={filtersId} className="fc-lib-filters" hidden={isSmallScreen && !filtersOpen}>
        <div
          className="fc-lib-filters-group"
          role="group"
          aria-label={translate('library.filter.label')}
        >
          {FILTER_OPTIONS.map((option) => {
            const count = filterCounts.get(option) ?? 0;
            return (
              <DsButton
                key={option}
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`fc-lib-filter-${option}`}
                className="fc-lib-chip !h-auto !min-h-0 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100"
                data-active={statusFilter === option ? 'true' : undefined}
                aria-pressed={statusFilter === option}
                onClick={() => handleSetStatusFilter(option)}
              >
                {translate(`library.filter.${option}`)}
                {option !== 'all' && count > 0 ? (
                  <span className="fc-lib-chip-count font-mono tabular-nums">{count}</span>
                ) : null}
              </DsButton>
            );
          })}
        </div>
        {showDeckFilter ? (
          <div className="fc-lib-filters-group fc-lib-filters-group-deck">
            <label className="fc-lib-filters-label" htmlFor={`${filtersId}-deck`}>
              {translate('library.deck.label')}
            </label>
            <LibraryDeckFilter
              id={`${filtersId}-deck`}
              data-testid="fc-lib-deck-select"
              value={deckFilter}
              decks={decks}
              onChange={handleSetDeckFilter}
            />
          </div>
        ) : null}
        <div
          className="fc-lib-filters-group"
          role="group"
          aria-label={translate('library.sort.label')}
        >
          <span className="fc-lib-filters-label">{translate('library.sort.label')}</span>
          {SORT_OPTIONS.map((option) => {
            const active = sortKey === option;
            return (
              <DsButton
                key={option}
                type="button"
                variant="ghost"
                size="sm"
                className="fc-lib-chip !h-auto !min-h-0"
                data-active={active ? 'true' : undefined}
                aria-pressed={active}
                title={active
                  ? translate(sortDir === 'asc' ? 'library.sort.asc' : 'library.sort.desc')
                  : undefined}
                onClick={() => handleToggleSort(option)}
              >
                {translate(`library.sort.${option}`)}
                {active ? (sortDir === 'asc' ? ' ↑' : ' ↓') : null}
              </DsButton>
            );
          })}
          {sortKey !== 'default' ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              className="fc-lib-chip !h-auto !min-h-0"
              onClick={handleClearSort}
              aria-label={translate('library.sort.reset')}
              title={translate('library.sort.reset')}
            >
              <X size={11} />
            </DsButton>
          ) : null}
        </div>
        {isFiltered && scheduledItems.some((c) => !c.suspended && c.stateId) ? (
          <DsButton
            type="button"
            variant="default"
            size="sm"
            disabled={rowBusy || listPending}
            onClick={() => {
              const playable = scheduledItems.filter((c) => !c.suspended && c.stateId);
              if (playable.length > 0) {
                saveLibraryViewState({
                  scrollTop: scrollViewportRef.current?.scrollTop ?? savedScrollTopRef.current,
                });
                setLibraryReturnOrigin('library');
                void startBatchSession(
                  playable.map((c) => c.id),
                  playable.map(toReviewContent),
                );
              }
            }}
            data-testid="fc-lib-review-filtered"
            className="text-xs"
          >
            <Play size={13} weight="fill" />
            {translate('library.reviewFiltered', {
              count: scheduledItems.filter((c) => !c.suspended && c.stateId).length,
              defaultValue: 'Review filtered ({{count}})',
            })}
          </DsButton>
        ) : null}
        {!listPending && visibleItems.length !== items.length ? (
          <span className="fc-lib-result-count font-mono tabular-nums">
            {translate('library.filteredCount', {
              shown: visibleItems.length,
              total: items.length,
            })}
          </span>
        ) : null}
      </div>

      <UiPresence
        open={!mobileChrome && selectedCards.length > 0}
        inClass=""
        outClass=""
        exitMs={160}
        className="fc-lib-bulkbar"
        role="toolbar"
        aria-label={translate('library.bulkLabel')}
      >
          <span className="fc-lib-bulkbar-count font-mono tabular-nums">
            {translate('library.selectedCount', { count: selectedCards.length })}
          </span>
          <DsButton type="button" variant="ghost" size="sm" disabled={rowBusy} onClick={showMovePanel} className="text-xs">
            <Stack size={13} />
            {t('library.moveToDeck')}
          </DsButton>
          {reviewTargets.length > 0 ? (
            <DsButton
              type="button"
              variant="default"
              size="sm"
              disabled={rowBusy}
              onClick={handleBulkReview}
              className="text-xs"
            >
              <Play size={13} weight="fill" />
              {translate('library.bulkReview', { count: reviewTargets.length })}
            </DsButton>
          ) : null}
          {enqueueTargets.length > 0 ? (
            <DsButton
              type="button"
              variant="default"
              size="sm"
              disabled={rowBusy}
              onClick={handleBulkEnqueue}
              className="text-xs"
            >
              <PlusCircle size={13} />
              {translate('library.bulkEnqueue', { count: enqueueTargets.length })}
            </DsButton>
          ) : null}
          {suspendTargets.length > 0 ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={rowBusy}
              onClick={handleBulkSuspend}
              className="text-xs"
            >
              <Pause size={13} />
              {translate('library.bulkSuspend', { count: suspendTargets.length })}
            </DsButton>
          ) : null}
          {resumeTargets.length > 0 ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={rowBusy}
              onClick={handleBulkResume}
              className="text-xs"
            >
              <Play size={13} />
              {translate('library.bulkResume', { count: resumeTargets.length })}
            </DsButton>
          ) : null}
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={rowBusy}
            onClick={handleBulkDelete}
            className={bulkDeleteArmed ? 'fc-lib-armed text-xs' : 'text-xs'}
          >
            <Trash size={13} />
            {bulkDeleteArmed
              ? translate('library.bulkDeleteConfirm', { count: selectedCards.length })
              : translate('library.bulkDelete', { count: selectedCards.length })}
          </DsButton>
          <span className="fc-lib-bulkbar-spacer" />
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            onClick={clearSelection}
            className="text-xs"
          >
            <X size={13} />
            {translate('library.clearSelection')}
          </DsButton>
      </UiPresence>

      {useMobileSingleScroll ? (
        <div className="wb-fc-list flex-none">{listBody}</div>
      ) : (
        <ScrollArea applyDefaultViewportClassName={false} viewportRef={scrollViewportRef} className="wb-fc-list min-h-0 flex-1">
          {listBody}
        </ScrollArea>
      )}

      {showPagination && <footer
        aria-label={translate('library.pagination.label', { defaultValue: 'Pagination' })}
        className="fc-lib-pagination flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border/40 pt-2 text-xs text-muted-foreground"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="whitespace-nowrap font-mono tabular-nums">
            {translate('library.page', { page, pages: pageCount })}
          </span>
          <div className="inline-flex items-center gap-1.5">
            <span className="whitespace-nowrap">
              {translate('library.pageSize.label', { defaultValue: 'Per page' })}
            </span>
            <AppSelect
              data-testid="library-page-size-select"
              ariaLabel={translate('library.pageSize.ariaLabel', { defaultValue: 'Cards per page' })}
              value={String(effectivePageSize)}
              disabled={loading}
              onValueChange={(nextValue) => {
                const nextSize = Number.parseInt(nextValue, 10);
                if (Number.isFinite(nextSize)) {
                  React.startTransition(() => {
                    void handleSetPageSize(nextSize);
                  });
                }
              }}
              options={pageSizeSelectOptions}
              size="sm"
              variant="outline"
              width={120}
              align="start"
              className="w-auto !gap-1.5 border-border/60 font-mono text-xs tabular-nums"
            />
          </div>
        </div>

        {showPageControls && <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1">
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              data-testid="library-page-first-btn"
              disabled={loading || page <= 1}
              onClick={() => void handleGoToPage(1)}
              aria-label={translate('library.firstPage', { defaultValue: 'First page' })}
              title={translate('library.firstPage', { defaultValue: 'First page' })}
              className="min-h-8 min-w-8"
            >
              <CaretDoubleLeft size={14} aria-hidden="true" />
            </DsButton>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || page <= 1}
              onClick={() => void handleGoToPage(page - 1)}
              aria-label={t('library.previous')}
              className="min-h-8"
            >
              <CaretLeft size={14} aria-hidden="true" />
              {t('library.previous')}
            </DsButton>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || page >= pageCount}
              onClick={() => void handleGoToPage(page + 1)}
              aria-label={t('library.next')}
              className="min-h-8"
            >
              {t('library.next')}
              <CaretRight size={14} aria-hidden="true" />
            </DsButton>
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              data-testid="library-page-last-btn"
              disabled={loading || page >= pageCount}
              onClick={() => void handleGoToPage(pageCount)}
              aria-label={translate('library.lastPage', { defaultValue: 'Last page' })}
              title={translate('library.lastPage', { defaultValue: 'Last page' })}
              className="min-h-8 min-w-8"
            >
              <CaretDoubleRight size={14} aria-hidden="true" />
            </DsButton>
          </div>

          <form
            noValidate
            className="flex items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              handlePageJumpSubmit();
            }}
          >
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={pageCount}
              step={1}
              data-testid="library-page-jump-input"
              aria-label={translate('library.jumpPage.ariaLabel', { defaultValue: 'Jump to page' })}
              value={pageJumpInput}
              disabled={loading || pageCount <= 1}
              onChange={(event) => setPageJumpInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (!isComposingKeyEvent(event)) {
                    handlePageJumpSubmit();
                  }
                }
              }}
              className="fc-lib-page-jump-input min-h-8 w-14 rounded-md border border-border/60 bg-background px-2 text-center font-mono text-base tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 sm:text-xs"
            />
            <DsButton
              type="submit"
              variant="default"
              size="sm"
              data-testid="library-page-jump-btn"
              disabled={loading || pageCount <= 1}
              className="min-h-8 px-2.5 text-xs"
            >
              {translate('library.jumpPage.go', { defaultValue: 'Go' })}
            </DsButton>
          </form>
        </div>}
      </footer>}
    </div>
  );
  return useMobileSingleScroll ? <ScrollArea applyDefaultViewportClassName={false} viewportRef={scrollViewportRef}>{content}</ScrollArea> : content;
};

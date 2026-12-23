import { preferredScrollBehavior } from '@/styles/motion-springs';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useIframeTextSelection } from '@/shared/selection';
import { PdfSelectionActions } from '@/features/pdf/components/PdfSelectionActions';
import { useTranslation } from 'react-i18next';
import {
  ArrowCounterClockwise,
  CaretDown,
  CaretLeft,
  CaretRight,
  CaretUp,
  CircleNotch,
  List,
  MagnifyingGlass,
  Minus,
  Plus,
  SidebarSimple,
  TextAa,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { PreviewEmbeddedToolbarActionsSlot } from '@/components/shared/PreviewToolbarSlotContext';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { getErrorMessage } from '@/utils/errorUtils';
import { isImeComposing } from '@/utils/keyboard';
import {
  EPUB_SEARCH_RESULT_LIMIT,
  epubPassageAt,
  loadEpubBook,
  markEpubSearchHits,
  renderEpubChapter,
  resolveEpubNavigation,
  searchEpubBook,
  type EpubBookModel,
  type EpubReaderFontFamily,
  type EpubSearchResult,
} from './epubReaderModel';
import { PreviewStatus } from './PreviewStatus';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import {
  buildEpubReadingProgress,
  parseEpubReaderState,
  resolveInitialEpubLocation,
  EPUB_DEFAULT_LINE_HEIGHT,
  EPUB_DEFAULT_PAGE_MARGIN,
  EPUB_MAX_FONT_SCALE,
  EPUB_MAX_LINE_HEIGHT,
  EPUB_MIN_FONT_SCALE,
  EPUB_MIN_LINE_HEIGHT,
  type EpubReaderTheme,
  type PersistedEpubReaderState,
} from './epubReaderState';
import './EpubPreview.css';

type ReaderTheme = EpubReaderTheme;

const THEME_OPTIONS: ReaderTheme[] = ['app', 'light', 'sepia', 'dark'];
const FONT_FAMILY_OPTIONS: EpubReaderFontFamily[] = ['book', 'serif', 'sans'];
const MIN_FONT_SCALE = EPUB_MIN_FONT_SCALE;
const MAX_FONT_SCALE = EPUB_MAX_FONT_SCALE;
const DEFAULT_LINE_HEIGHT = EPUB_DEFAULT_LINE_HEIGHT;
const MIN_LINE_HEIGHT = EPUB_MIN_LINE_HEIGHT;
const MAX_LINE_HEIGHT = EPUB_MAX_LINE_HEIGHT;
const DEFAULT_PAGE_MARGIN = EPUB_DEFAULT_PAGE_MARGIN;
const MAX_FRAME_MARKS = 400;

type PersistedReaderState = PersistedEpubReaderState;

export interface EpubPreviewProps {
  base64Content: string;
  fileName: string;
  resourceId: string;
  /**
   * 资源 metadata 中的章节级进度（page = 1-based 章节序号）。
   * 与本机 localStorage 状态按时间戳合并决定初始位置（epubReaderState）。
   */
  metadataProgress?: { page: number; lastReadAt?: number } | null;
  /**
   * 章节切换时上报章节级进度（page = 章节序号），由上层视图接
   * previewPersistence 控制器写入资源 metadata；不传则保持仅 localStorage。
   */
  onProgressChange?: (progress: { page: number; lastReadAt?: number }) => void;
  /** 宿主标签页是否活跃；隐藏 tab 不注册返回键 handler（对照 NoteContentView） */
  isActive?: boolean;
  /** 外部窗口标题栏已承载文件名/书名时，工具栏内不再重复渲染书名 */
  hideTitle?: boolean;
}

function handleOptionKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || isImeComposing(event)) return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
  const index = options.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  let next: number;
  switch (event.key) {
    case 'Home': next = 0; break;
    case 'End': next = options.length - 1; break;
    case 'ArrowRight':
    case 'ArrowDown': next = (index + 1) % options.length; break;
    case 'ArrowLeft':
    case 'ArrowUp': next = (index + options.length - 1) % options.length; break;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  options[next].focus({ preventScroll: true });
  options[next].click();
}

function scrollToFragment(document: Document, fragment: string, behavior: ScrollBehavior = 'auto') {
  const target = document.getElementById(fragment) ?? document.getElementsByName(fragment)[0];
  target?.scrollIntoView({ block: 'start', behavior });
}

/** 阅读器容器窄于此宽度时目录默认收起（正文至少留出舒适的阅读宽度） */
const EPUB_COMPACT_WIDTH_PX = 1040;

// Each resource owns its iframe, pending navigation, selection and debounced writes.
// A new resource must never see the previous reader, even for a single render.
const EpubPreview: React.FC<EpubPreviewProps> = (props) => (
  <EpubReader key={props.resourceId} {...props} />
);

const EpubReader: React.FC<EpubPreviewProps> = ({
  base64Content,
  fileName,
  resourceId,
  metadataProgress,
  onProgressChange,
  isActive = true,
  hideTitle = false,
}) => {
  const { t } = useTranslation(['learningHub', 'common']);
  const tRef = useRef(t);
  tRef.current = t;
  // 与 App shell 同源的移动端判定（<768px）；旧实现自造 700px 断点，
  // 700-767px 区间会与 EpubPreview.css 的移动样式及全局移动壳分叉
  const isNarrow = useIsMobile();
  const storageKey = `epub-reader:${resourceId}`;
  // 只在打开资源时合并位置。父层回写的 metadata 不应重载正文。
  const [initialState] = useState(() => {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(storageKey);
    } catch {
      // 存储受限时仍按资源记录的章节打开。
    }
    const local = parseEpubReaderState(raw);
    const location = resolveInitialEpubLocation(local, metadataProgress);
    return { ...local, ...location };
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusFrameOnLoadRef = useRef(false);
  const tocRef = useRef<HTMLDivElement>(null);
  const iframeCleanupRef = useRef<(() => void) | null>(null);
  const loadedChapterRef = useRef<number | null>(null);
  const frameGenerationRef = useRef(0);
  const activeObjectUrlsRef = useRef<{ generation: number; urls: string[] }>({ generation: 0, urls: [] });
  const pendingRevokeBatchesRef = useRef<Array<{ retireOnGeneration: number; urls: string[] }>>([]);
  const pendingFragmentRef = useRef<string | null>(null);
  const pendingSearchRef = useRef<{ query: string; matchIndex: number } | null>(null);
  const chapterProgressRef = useRef(initialState.chapterProgress);
  const frameMarksRef = useRef<Element[][]>([]);
  const persistStateRef = useRef<PersistedReaderState>({ ...initialState });
  const persistPendingRef = useRef(false);
  const lastReportedChapterRef = useRef(initialState.chapterIndex);
  const reportRef = useRef(onProgressChange);
  reportRef.current = onProgressChange;
  const persistTimerRef = useRef(0);
  const [book, setBook] = useState<EpubBookModel | null>(null);
  const [preparedFrame, setPreparedFrame] = useState<{
    chapterIndex: number;
    generation: number;
    srcDoc: string;
  } | null>(null);
  const [chapterIndex, setChapterIndex] = useState(initialState.chapterIndex);
  const [activeFragment, setActiveFragment] = useState<string>();
  const [chapterProgress, setChapterProgress] = useState(initialState.chapterProgress);
  const [theme, setTheme] = useState<ReaderTheme>(initialState.theme);
  const [fontScale, setFontScale] = useState(initialState.fontScale);
  const [fontFamily, setFontFamily] = useState<EpubReaderFontFamily>(initialState.fontFamily);
  const [lineHeight, setLineHeight] = useState(initialState.lineHeight);
  const [pageMargin, setPageMargin] = useState(initialState.pageMargin);
  const [appDark, setAppDark] = useState(() => document.documentElement.classList.contains('dark'));
  const [narrowColumn, setNarrowColumn] = useState(false);
  const compactToolbar = isNarrow || narrowColumn;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarMode, setSidebarMode] = useState<'toc' | 'search'>('toc');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<EpubSearchResult[]>([]);
  const [activeResultIndex, setActiveResultIndex] = useState(-1);
  const [frameMatch, setFrameMatch] = useState<{ current: number; total: number } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadGeneration, setReloadGeneration] = useState(0);

  const resolvedTheme: 'light' | 'sepia' | 'dark' = theme === 'app' ? (appDark ? 'dark' : 'light') : theme;

  const closeSidebar = useCallback(() => {
    setSidebarOpen(false);
    sidebarToggleRef.current?.focus({ preventScroll: true });
  }, []);

  const openSearch = useCallback(() => {
    setSidebarOpen(true);
    setSidebarMode('search');
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (sidebarOpen && sidebarMode === 'search') searchInputRef.current?.focus({ preventScroll: true });
  }, [sidebarOpen, sidebarMode]);

  const focusSettings = useCallback((node: HTMLDivElement | null) => {
    node?.querySelector<HTMLButtonElement>(compactToolbar
      ? '[role="radio"][aria-checked="true"]'
      : '.epub-preview-settings-stepper button:not(:disabled)')?.focus({ preventScroll: true });
  }, [compactToolbar]);

  useEffect(() => {
    if (isNarrow) setSidebarOpen(false);
  }, [isNarrow, resourceId]);

  // 出错时阅读器 DOM 已卸载，重试成功后需要重新绑定容器监听。
  const bookLoaded = Boolean(book && !error);
  // 容器是否窄（目录跳章 / 搜索跳转后自动收起侧栏，与手机端一致）
  const compactRef = useRef(false);
  // 划词：正文在 iframe 里，选区由 useIframeTextSelection 换算到宿主坐标，复用 PDF 的划词工具条
  //（解释 / 翻译 / 存为笔记 / 制卡 / 添加到聊天）
  const [frameElement, setFrameElement] = useState<HTMLIFrameElement | null>(null);
  const setIframeElement = useCallback((element: HTMLIFrameElement | null) => {
    (iframeRef as React.MutableRefObject<HTMLIFrameElement | null>).current = element;
    setFrameElement(element);
  }, []);
  const iframeSelection = useIframeTextSelection(frameElement);
  // A touch browser may reserve long press for its own callout. Let readers
  // explicitly select one passage without intercepting ordinary reading taps.
  const [selectParagraph, setSelectParagraph] = useState(false);
  useEffect(() => { setSelectParagraph(false); }, [frameElement, isNarrow, isActive, sidebarOpen]);
  useEffect(() => {
    const doc = frameElement?.contentDocument;
    if (!doc || !selectParagraph) return;
    const pick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const passage = epubPassageAt(event.target as Element | null);
      const selection = doc.defaultView?.getSelection();
      if (!passage || !selection) {
        showGlobalNotification('info', t('learningHub:epubPreview.chooseText'));
        return;
      }
      const range = doc.createRange();
      range.selectNodeContents(passage);
      selection.removeAllRanges();
      selection.addRange(range);
      setSelectParagraph(false);
    };
    // eslint-disable-next-line no-restricted-syntax -- same-origin reader iframe
    doc.addEventListener('click', pick, true);
    return () => doc.removeEventListener('click', pick, true);
  }, [frameElement, selectParagraph, t]);
  const chapterIndexRef = useRef(chapterIndex);
  chapterIndexRef.current = chapterIndex;
  const resolveChapterLocator = useCallback(() => `chapter:${chapterIndexRef.current + 1}`, []);
  // 窗口不窄、但阅读器所在的预览栏 / 分栏很窄时（如学习资源页右侧约 500px），
  // 默认展开的目录会吃掉一半宽度、正文只剩 300 多像素。按容器实际宽度在变窄时收起。
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (width <= 0) return;
      setNarrowColumn(width < 540);
      const compact = width < EPUB_COMPACT_WIDTH_PX;
      if (compact && !compactRef.current) {
        if (root.querySelector('.epub-preview-sidebar')?.contains(document.activeElement)) closeSidebar();
        else setSidebarOpen(false);
      }
      compactRef.current = compact;
    });
    observer.observe(root);
    return () => observer.disconnect();
    // bookLoaded：加载中 / 出错时组件提前返回占位，rootRef 尚未挂载，需在书加载后再挂观察
  }, [resourceId, bookLoaded, closeSidebar]);

  // 打开侧栏抽屉时清除正文/iframe 内的残余划词选区，避免气泡浮在抽屉上方
  useEffect(() => {
    if (!sidebarOpen) return;
    window.getSelection()?.removeAllRanges();
    try {
      iframeRef.current?.contentWindow?.getSelection()?.removeAllRanges();
    } catch {
      // ignore cross-origin/detached iframe
    }
  }, [sidebarOpen]);

  // isActive 守卫：保活隐藏的 tab 不注册，避免消费当前活跃视图的返回键；
  // 失活仅注销 handler，不动 sidebarOpen（隐藏 tab 不关侧栏）
  useEffect(() => {
    if (!isActive || !compactToolbar || !sidebarOpen) return;
    return registerBackHandler(() => {
      closeSidebar();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, compactToolbar, sidebarOpen, closeSidebar]);

  // Follow app theme (html.dark) for the "auto" reading theme.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setAppDark(document.documentElement.classList.contains('dark'));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const readerError = useCallback((reason: unknown) => {
    const raw = getErrorMessage(reason);
    if (/^EPUB .*?(too large|too many files|compression ratio)/i.test(raw)) {
      return tRef.current('learningHub:file.previewTooLarge');
    }
    if (/end of central directory|corrupt|invalid epub|invalid signature|bad compressed|unexpected eof|EPUB .*?(is missing|unavailable|no readable chapters)/i.test(raw)) {
      return tRef.current('learningHub:officePreview.corruptedOrTruncated');
    }
    return raw;
  }, []);

  const revokeUrls = useCallback((urls: string[]) => {
    for (const url of urls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore already-revoked or invalid blob URLs.
      }
    }
  }, []);

  const revokeAllObjectUrls = useCallback(() => {
    if (pendingRevokeBatchesRef.current.length > 0) {
      const batches = pendingRevokeBatchesRef.current.splice(0);
      for (const batch of batches) {
        revokeUrls(batch.urls);
      }
    }
    if (activeObjectUrlsRef.current.urls.length > 0) {
      revokeUrls(activeObjectUrlsRef.current.urls);
      activeObjectUrlsRef.current = { generation: frameGenerationRef.current, urls: [] };
    }
  }, [revokeUrls]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setBook(null);
    iframeCleanupRef.current?.();
    iframeCleanupRef.current = null;
    loadedChapterRef.current = null;
    setPreparedFrame(null);
    pendingSearchRef.current = null;
    pendingFragmentRef.current = null;
    setFrameMatch(null);
    frameMarksRef.current = [];
    void loadEpubBook(base64Content)
      .then((loadedBook) => {
        if (cancelled) return;
        const index = Math.min(chapterIndexRef.current, loadedBook.chapters.length - 1);
        lastReportedChapterRef.current = index;
        setChapterIndex(index);
        setBook(loadedBook);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLoading(false);
          revokeAllObjectUrls();
          setError(readerError(reason));
        }
      });
    return () => { cancelled = true; };
  }, [base64Content, readerError, reloadGeneration, revokeAllObjectUrls]);

  useEffect(() => {
    if (!book || error) return;
    let cancelled = false;
    setLoading(true);
    void renderEpubChapter(book, chapterIndex, {
      theme: resolvedTheme,
      fontScale,
      fontFamily,
      lineHeight,
      pageMargin,
    })
      .then((rendered) => {
        if (cancelled) {
          revokeUrls(rendered.objectUrls);
          return;
        }
        // Defer revoking the previous chapter's blob URLs until the replacement
        // iframe commits and fires onLoad, preventing net::ERR_FILE_NOT_FOUND
        // races while the outgoing iframe is still mounted/fetching subresources.
        const nextGeneration = frameGenerationRef.current + 1;
        frameGenerationRef.current = nextGeneration;
        if (activeObjectUrlsRef.current.urls.length > 0) {
          pendingRevokeBatchesRef.current.push({
            retireOnGeneration: nextGeneration,
            urls: activeObjectUrlsRef.current.urls,
          });
        }
        activeObjectUrlsRef.current = {
          generation: nextGeneration,
          urls: rendered.objectUrls,
        };
        loadedChapterRef.current = null;
        focusFrameOnLoadRef.current = document.activeElement === iframeRef.current;
        setPreparedFrame({ chapterIndex, generation: nextGeneration, srcDoc: rendered.srcDoc });
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          iframeCleanupRef.current?.();
          iframeCleanupRef.current = null;
          loadedChapterRef.current = null;
          setPreparedFrame(null);
          persistPendingRef.current = false;
          revokeAllObjectUrls();
          setError(readerError(reason));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [book, error, chapterIndex, resolvedTheme, fontScale, fontFamily, lineHeight, pageMargin, readerError, revokeAllObjectUrls, revokeUrls]);

  useEffect(() => () => {
    iframeCleanupRef.current?.();
    revokeAllObjectUrls();
  }, [revokeAllObjectUrls]);

  // Debounced persistence: scroll progress updates at rAF frequency, so the
  // localStorage write is delayed and flushed on unmount / window unload.
  const flushPersist = useCallback(() => {
    window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = 0;
    if (!persistPendingRef.current) return;
    persistPendingRef.current = false;
    const pending = persistStateRef.current;
    try {
      // 另一窗口可能已翻页，旧窗口的防抖回调和卸载都不能覆盖更新的阅读位置。
      const saved = parseEpubReaderState(localStorage.getItem(storageKey));
      if (saved.updatedAt > pending.updatedAt) return;
      localStorage.setItem(storageKey, JSON.stringify(pending));
    } catch {
      // Storage restrictions and quota errors are non-fatal for reading.
    }
  }, [storageKey]);

  useEffect(() => {
    if (!book || error) return;
    persistPendingRef.current = true;
    persistStateRef.current = {
      chapterIndex,
      chapterProgress: chapterProgressRef.current,
      theme,
      fontScale,
      fontFamily,
      lineHeight,
      pageMargin,
      // 写入时间戳：跨设备恢复时与 metadata.readingProgress.lastReadAt 比较
      updatedAt: Date.now(),
    };
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    // An immediate close still saves an explicit jump. While rendering, keep
    // it pending so a failed chapter cannot replace the last readable one.
    if (preparedFrame?.chapterIndex === chapterIndex) {
      persistTimerRef.current = window.setTimeout(flushPersist, 500);
    }
  }, [book, error, preparedFrame?.chapterIndex, chapterIndex, chapterProgress, theme, fontScale, fontFamily, lineHeight, pageMargin, flushPersist]);

  const reportChapter = useCallback((index: number) => {
    if (lastReportedChapterRef.current === index) return;
    lastReportedChapterRef.current = index;
    reportRef.current?.(buildEpubReadingProgress(index));
  }, []);

  useEffect(() => {
    if (book && preparedFrame?.chapterIndex === chapterIndex) reportChapter(chapterIndex);
  }, [book, chapterIndex, preparedFrame?.chapterIndex, reportChapter]);

  // If the user switches tabs immediately after a jump, send the same chapter
  // saved locally before the parent disposes its controller in passive cleanup.
  useLayoutEffect(() => () => {
    if (persistPendingRef.current) reportChapter(persistStateRef.current.chapterIndex);
  }, [reportChapter]);

  useEffect(() => {
    // Flushing pending reading progress on window close cannot go through the
    // app-level event registry (it must run during unload).
    // eslint-disable-next-line no-restricted-syntax
    window.addEventListener('beforeunload', flushPersist);
    // eslint-disable-next-line no-restricted-syntax
    window.addEventListener('pagehide', flushPersist);
    return () => {
      window.removeEventListener('beforeunload', flushPersist);
      window.removeEventListener('pagehide', flushPersist);
      flushPersist();
    };
  }, [flushPersist]);

  useEffect(() => {
    const root = rootRef.current;
    root?.addEventListener('epub-preview-open-search', openSearch);
    return () => root?.removeEventListener('epub-preview-open-search', openSearch);
  }, [bookLoaded, openSearch]);

  const clearFrameHighlights = useCallback(() => {
    frameMarksRef.current = [];
    setFrameMatch(null);
    const document = iframeRef.current?.contentDocument;
    if (!document) return;
    const parents = new Set<Node>();
    document.querySelectorAll('mark[data-epub-search]').forEach((mark) => {
      if (mark.parentNode) parents.add(mark.parentNode);
      mark.replaceWith(...Array.from(mark.childNodes));
    });
    parents.forEach(parent => parent.normalize());
  }, []);

  const setCurrentFrameMatch = useCallback((index: number, behavior: ScrollBehavior | null) => {
    const marks = frameMarksRef.current;
    if (!marks.length) return;
    const bounded = ((index % marks.length) + marks.length) % marks.length;
    marks.forEach((parts, markIndex) => {
      for (const part of parts) {
        if (part.hasAttribute('data-epub-search')) part.toggleAttribute('data-current', markIndex === bounded);
      }
    });
    if (behavior) marks[bounded][0]?.scrollIntoView({ behavior, block: 'center' });
    setFrameMatch({ current: bounded, total: marks.length });
  }, []);

  const highlightFrameText = useCallback((query: string, targetIndex = 0, reveal = true) => {
    clearFrameHighlights();
    const document = iframeRef.current?.contentDocument;
    if (!document) return;
    frameMarksRef.current = markEpubSearchHits(document, query, MAX_FRAME_MARKS);
    setCurrentFrameMatch(targetIndex, reveal ? 'auto' : null);
  }, [clearFrameHighlights, setCurrentFrameMatch]);

  useEffect(() => {
    setActiveResultIndex(-1);
    setSearchResults([]);
    setSearchFailed(false);
    pendingSearchRef.current = null;
    clearFrameHighlights();
    if (!book || !searchQuery.trim()) {
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchEpubBook(book, searchQuery, controller.signal).then((results) => {
        if (!controller.signal.aborted) setSearchResults(results);
      }).catch(() => {
        if (!controller.signal.aborted) setSearchFailed(true);
      }).finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [book, searchQuery, searchAttempt, clearFrameHighlights]);

  const navigateToChapter = useCallback((
    nextIndex: number,
    fragment?: string,
    search?: { query: string; matchIndex: number },
    startProgress = 0,
  ) => {
    if (!book) return;
    // Any explicit navigation replaces a not-yet-applied search focus so a
    // stale highlight cannot fire on the next frame load.
    pendingSearchRef.current = search ?? null;
    const bounded = Math.max(0, Math.min(book.chapters.length - 1, nextIndex));
    setActiveFragment(fragment);
    if (!search) setActiveResultIndex(-1);
    pendingFragmentRef.current = fragment ?? null;
    if (bounded === chapterIndex) {
      if (loadedChapterRef.current !== chapterIndex) return;
      pendingFragmentRef.current = null;
      pendingSearchRef.current = null;
      if (search) {
        highlightFrameText(search.query, search.matchIndex);
        return;
      }
      const document = iframeRef.current?.contentDocument;
      if (fragment && document) scrollToFragment(document, fragment, preferredScrollBehavior());
      else iframeRef.current?.contentWindow?.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
      return;
    }
    if (preparedFrame?.chapterIndex === chapterIndex) flushPersist();
    iframeCleanupRef.current?.();
    iframeCleanupRef.current = null;
    loadedChapterRef.current = null;
    setError(null);
    setFrameMatch(null);
    frameMarksRef.current = [];
    chapterProgressRef.current = startProgress;
    setChapterProgress(startProgress);
    setChapterIndex(bounded);
  }, [book, chapterIndex, flushPersist, highlightFrameText, preparedFrame?.chapterIndex]);

  const navigateToSearchResult = useCallback((result: EpubSearchResult, resultIndex: number) => {
    setActiveResultIndex(resultIndex);
    navigateToChapter(result.chapterIndex, undefined, {
      query: searchQuery,
      matchIndex: result.matchIndex,
    });
    if (isNarrow || compactRef.current) closeSidebar();
  }, [closeSidebar, isNarrow, navigateToChapter, searchQuery]);

  const stepFrameMatch = (delta: number) => {
    if (!frameMatch) return;
    const index = (frameMatch.current + delta + frameMatch.total) % frameMatch.total;
    setCurrentFrameMatch(index, preferredScrollBehavior());
    setActiveResultIndex(searchResults.findIndex(result =>
      result.chapterIndex === chapterIndex && result.matchIndex === index));
    if (isNarrow || compactRef.current) closeSidebar();
  };

  const pageBy = useCallback((direction: 1 | -1) => {
    const lastChapter = (book?.chapters.length ?? 1) - 1;
    const frameWindow = iframeRef.current?.contentWindow;
    const document = iframeRef.current?.contentDocument;
    if (!frameWindow || !document || loadedChapterRef.current !== chapterIndex) return;
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - frameWindow.innerHeight);
    if (direction > 0 && frameWindow.scrollY >= maxScroll - 2) {
      // At the very end/start of the book there is nowhere to go; do not fall
      // into the same-chapter branch, which would scroll back to the top.
      if (chapterIndex < lastChapter) navigateToChapter(chapterIndex + 1);
    } else if (direction < 0 && frameWindow.scrollY <= 2) {
      if (chapterIndex > 0) navigateToChapter(chapterIndex - 1, undefined, undefined, 1);
    } else {
      frameWindow.scrollBy({ top: direction * frameWindow.innerHeight * 0.88, behavior: preferredScrollBehavior() });
    }
  }, [book, chapterIndex, navigateToChapter]);

  const handleFrameLoad = useCallback((event: React.SyntheticEvent<HTMLIFrameElement>) => {
    const frame = event.currentTarget;
    if (frame !== iframeRef.current || preparedFrame?.chapterIndex !== chapterIndex ||
        preparedFrame.generation !== frameGenerationRef.current) return;
    iframeCleanupRef.current?.();
    const loadedGeneration = preparedFrame.generation;
    if (pendingRevokeBatchesRef.current.length > 0 && Number.isFinite(loadedGeneration)) {
      const remaining: Array<{ retireOnGeneration: number; urls: string[] }> = [];
      for (const batch of pendingRevokeBatchesRef.current) {
        if (batch.retireOnGeneration <= loadedGeneration) {
          revokeUrls(batch.urls);
        } else {
          remaining.push(batch);
        }
      }
      pendingRevokeBatchesRef.current = remaining;
    }
    const frameWindow = frame?.contentWindow;
    const document = frame?.contentDocument;
    if (!frameWindow || !document) return;
    if (isActive && focusFrameOnLoadRef.current && frame.ownerDocument.activeElement === frame.ownerDocument.body) {
      frame.focus({ preventScroll: true });
    }
    focusFrameOnLoadRef.current = false;
    // Reapply existing search marks after a typography/theme reload without
    // pulling a reader who scrolled on back to the selected result.
    if (frameMatch && searchQuery.trim() && !pendingSearchRef.current) {
      highlightFrameText(searchQuery, frameMatch.current, false);
    } else {
      frameMarksRef.current = [];
      setFrameMatch(null);
    }

    // A background tab can finish loading at 0×0. Wait for the first real
    // layout before consuming its fragment, search or saved position.
    let positioned = false;
    const positionFrame = () => {
      if (positioned || !frameWindow.innerHeight || frame !== iframeRef.current) return;
      positioned = true;
      loadedChapterRef.current = chapterIndex;
      const fragment = pendingFragmentRef.current;
      pendingFragmentRef.current = null;
      const pendingSearch = pendingSearchRef.current;
      pendingSearchRef.current = null;
      if (fragment) {
        scrollToFragment(document, fragment);
      } else if (pendingSearch) {
        highlightFrameText(pendingSearch.query, pendingSearch.matchIndex);
      } else if (chapterProgressRef.current > 0) {
        // A delayed unconditional scroll would undo the user's next jump.
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - frameWindow.innerHeight);
        frameWindow.scrollTo({ top: maxScroll * chapterProgressRef.current });
      }
    };

    let frameRequest = 0;
    const updateProgress = () => {
      if (!frameWindow.innerHeight || frame !== iframeRef.current) return;
      positionFrame();
      if (loadedChapterRef.current !== chapterIndex) return;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - frameWindow.innerHeight);
      const progress = maxScroll > 0 ? Math.min(1, Math.max(0, frameWindow.scrollY / maxScroll)) : 1;
      // Save the actual event position synchronously: closing a tab can cancel
      // the next animation frame, which is only needed to repaint the footer.
      if (progress !== chapterProgressRef.current && persistStateRef.current.chapterIndex === chapterIndex) {
        persistStateRef.current.chapterProgress = progress;
        persistStateRef.current.updatedAt = Date.now();
        persistPendingRef.current = true;
      }
      chapterProgressRef.current = progress;
      if (frameRequest) return;
      frameRequest = frameWindow.requestAnimationFrame(() => {
        frameRequest = 0;
        if (loadedChapterRef.current !== chapterIndex || frame !== iframeRef.current) return;
        setChapterProgress(chapterProgressRef.current);
      });
    };
    updateProgress();
    let hasSelection = false;
    const updateSelection = () => {
      const selection = frameWindow.getSelection();
      const selectedText = selection?.toString().trim().slice(0, 4_000) ?? '';
      hasSelection = Boolean(selectedText);
      rootRef.current?.dispatchEvent(new CustomEvent('file-preview-selection', {
        bubbles: true,
        detail: selectedText
          ? { selectedText, locator: `chapter:${chapterIndex + 1}` }
          : {},
      }));
    };
    const handleClick = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;
      const href = anchor.getAttribute('href') ?? '';
      const destination = resolveEpubNavigation(book, chapterIndex, href);
      event.preventDefault();
      if (destination) {
        navigateToChapter(destination.chapterIndex, destination.fragment);
      } else if (/^(?:https?:|mailto:|tel:)/i.test(href)) {
        void import('@tauri-apps/plugin-opener').then(({ openUrl }) => openUrl(href));
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        openSearch();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || isImeComposing(event)) return;
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest?.('input, textarea, select, audio, video')) return;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - frameWindow.innerHeight);
      switch (event.key) {
        case 'ArrowRight':
          event.preventDefault();
          pageBy(1);
          break;
        case 'ArrowLeft':
          event.preventDefault();
          pageBy(-1);
          break;
        case 'Home':
          event.preventDefault();
          frameWindow.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
          break;
        case 'End':
          event.preventDefault();
          frameWindow.scrollTo({ top: maxScroll, behavior: preferredScrollBehavior() });
          break;
        default:
      }
    };
    // 📱 触屏左右滑动翻页（最小版）：只在横向位移显著大于纵向（>2 倍）
    // 且超过 60px 时触发，纵向阅读滚动/斜向手势/双指缩放/选字均不受影响。
    // 监听 passive，不 preventDefault —— 不与 iframe 内原生滚动争夺手势。
    let swipeStart: { x: number; y: number } | null = null;
    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        swipeStart = null;
        return;
      }
      // 起点在可横向滚动的表格/代码块内：手势归它们自己，不参与翻页
      const target = event.target as Element | null;
      if (target?.closest?.('table, pre, audio, video, input, textarea, select, [contenteditable]')) {
        swipeStart = null;
        return;
      }
      swipeStart = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    };
    const handleTouchEnd = (event: TouchEvent) => {
      const start = swipeStart;
      swipeStart = null;
      if (!start || event.touches.length > 0) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      // 有选区时按选字语义处理，不翻页
      if (frameWindow.getSelection()?.toString().trim()) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 2) return;
      pageBy(dx < 0 ? 1 : -1);
    };
    // The mobile toolbar takes up space below the iframe. Keep the selected
    // passage in the reduced viewport, without fighting subsequent manual scrolls.
    const onFrameResize = () => {
      const selection = frameWindow.getSelection();
      const height = frameWindow.innerHeight;
      if (height && selection?.rangeCount && !selection.isCollapsed) {
        const { top, bottom } = selection.getRangeAt(0).getBoundingClientRect();
        const margin = 12;
        const delta = top < margin || bottom - top > height - 2 * margin
          ? top - margin
          : Math.max(0, bottom + margin - height);
        if (delta) frameWindow.scrollBy({ top: delta, behavior: 'instant' });
      }
      updateProgress();
    };
    frameWindow.addEventListener('scroll', updateProgress, { passive: true });
    frameWindow.addEventListener('resize', onFrameResize);
    // The EPUB document lives in an iframe and cannot use the app-level event registry.
    // eslint-disable-next-line no-restricted-syntax
    document.addEventListener('selectionchange', updateSelection);
    // eslint-disable-next-line no-restricted-syntax
    document.addEventListener('click', handleClick);
    // eslint-disable-next-line no-restricted-syntax
    document.addEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line no-restricted-syntax
    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    // eslint-disable-next-line no-restricted-syntax
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
    iframeCleanupRef.current = () => {
      frameWindow.removeEventListener('scroll', updateProgress);
      frameWindow.removeEventListener('resize', onFrameResize);
      document.removeEventListener('selectionchange', updateSelection);
      document.removeEventListener('click', handleClick);
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('touchstart', handleTouchStart);
      document.removeEventListener('touchend', handleTouchEnd);
      if (frameRequest) frameWindow.cancelAnimationFrame(frameRequest);
      if (hasSelection) {
        rootRef.current?.dispatchEvent(new CustomEvent('file-preview-selection', { bubbles: true, detail: {} }));
      }
    };
  }, [book, chapterIndex, frameMatch, preparedFrame, highlightFrameText, isActive, navigateToChapter, openSearch, pageBy, revokeUrls, searchQuery]);

  const handleRootKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isActive || event.defaultPrevented || isImeComposing(event)) return;
    const target = event.target as HTMLElement;
    // Portalled settings and embedded shell actions own their keyboard events.
    if (!event.currentTarget.contains(target)) return;
    if (event.key === 'Escape' && sidebarOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeSidebar();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      openSearch();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (target.closest('button, a, input, textarea, select, [contenteditable], [role="dialog"]')) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      pageBy(1);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      pageBy(-1);
    } else if (event.key === 'Home' || event.key === 'End') {
      const frameWindow = iframeRef.current?.contentWindow;
      const document = iframeRef.current?.contentDocument;
      if (!frameWindow || !document) return;
      event.preventDefault();
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - frameWindow.innerHeight);
      frameWindow.scrollTo({ top: event.key === 'Home' ? 0 : maxScroll, behavior: preferredScrollBehavior() });
    }
  }, [closeSidebar, isActive, openSearch, pageBy, sidebarOpen]);

  const handleSearchInputKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || isImeComposing(event) || searching || !searchResults.length) return;
    event.preventDefault();
    const step = event.shiftKey ? -1 : 1;
    const next = activeResultIndex < 0
      ? (step > 0 ? 0 : searchResults.length - 1)
      : ((activeResultIndex + step) % searchResults.length + searchResults.length) % searchResults.length;
    navigateToSearchResult(searchResults[next], next);
  }, [activeResultIndex, navigateToSearchResult, searching, searchResults]);

  const activeTocIndex = useMemo(() => {
    if (!book) return -1;
    const exact = book.toc.findIndex(entry => entry.chapterIndex === chapterIndex && entry.fragment === activeFragment);
    return exact >= 0 ? exact : book.toc.findIndex(entry => entry.chapterIndex === chapterIndex);
  }, [activeFragment, book, chapterIndex]);

  // Keyboard navigation can move the active entry outside the sidebar viewport.
  useEffect(() => {
    if (!sidebarOpen) return;
    const current = sidebarMode === 'toc'
      ? tocRef.current?.querySelector('.is-active')
      : rootRef.current?.querySelector('.epub-preview-search-results .is-active');
    current?.scrollIntoView({ block: 'nearest' });
  }, [activeTocIndex, activeResultIndex, sidebarMode, sidebarOpen, book]);

  const resetTypography = useCallback(() => {
    setFontScale(1);
    setFontFamily('book');
    setLineHeight(DEFAULT_LINE_HEIGHT);
    setPageMargin(DEFAULT_PAGE_MARGIN);
  }, []);

  const renderExcerpt = ({ excerpt, matchStart, matchLength }: EpubSearchResult) => (
    <>
      {excerpt.slice(0, matchStart)}
      <mark>{excerpt.slice(matchStart, matchStart + matchLength)}</mark>
      {excerpt.slice(matchStart + matchLength)}
    </>
  );

  const overallProgress = book
    ? Math.round(((chapterIndex + chapterProgress) / book.chapters.length) * 100)
    : 0;

  const themeLabels: Record<ReaderTheme, string> = {
    app: t('learningHub:epubPreview.themeAuto'),
    light: t('learningHub:epubPreview.themeLight'),
    sepia: t('learningHub:epubPreview.themeSepia'),
    dark: t('learningHub:epubPreview.themeDark'),
  };
  const fontFamilyLabels: Record<EpubReaderFontFamily, string> = {
    book: t('learningHub:epubPreview.fontFamilyBook'),
    serif: t('learningHub:epubPreview.fontFamilySerif'),
    sans: t('learningHub:epubPreview.fontFamilySans'),
  };

  if (error) {
    return (
      <PreviewStatus
        tone="error"
        title={t('learningHub:epubPreview.loadFailed')}
        description={error}
        actions={[...(book && chapterIndex > 0 ? [{
          id: 'previous',
          label: t('learningHub:epubPreview.previousChapter'),
          onClick: () => navigateToChapter(chapterIndex - 1),
        }] : []), {
          id: 'retry',
          label: t('common:retry'),
          onClick: () => {
            // 单章失败只重试当前章节，整书重载会把进度和阅读偏好退回初始值。
            if (book) setError(null);
            else setReloadGeneration((generation) => generation + 1);
          },
          loading,
        }, ...(book && chapterIndex + 1 < book.chapters.length ? [{
          id: 'next',
          label: t('learningHub:epubPreview.nextChapter'),
          onClick: () => navigateToChapter(chapterIndex + 1),
        }] : [])]}
        className="epub-preview-state"
      />
    );
  }

  if (!book) {
    return (
      <PreviewStatus
        tone="loading"
        title={t('learningHub:epubPreview.loading')}
        className="epub-preview-state"
      />
    );
  }

  return (
    <div
      ref={rootRef}
      className={`epub-preview epub-preview-${resolvedTheme}`}
      data-epub-preview
      data-compact={compactToolbar}
      onKeyDown={handleRootKeyDown}
    >
      <div className="epub-preview-toolbar" role="toolbar" aria-label={t('learningHub:epubPreview.readerToolbar')}>
        <DsButton ref={sidebarToggleRef} variant="ghost" size="icon" iconOnly onClick={() => setSidebarOpen((value) => !value)} title={t('learningHub:epubPreview.toggleSidebar')} aria-label={t('learningHub:epubPreview.toggleSidebar')} aria-expanded={sidebarOpen}>
          <SidebarSimple size={16} />
        </DsButton>
        {(!hideTitle || Boolean(book.author)) && (
          <div className="epub-preview-book-title" title={`${book.title}${book.author ? ` - ${book.author}` : ''}`}>
            {!hideTitle && <strong>{book.title || fileName}</strong>}
            {book.author && <span>{book.author}</span>}
          </div>
        )}
        <div className="epub-preview-toolbar-spacer" />
        <div className="epub-preview-theme-seg" role="radiogroup" onKeyDown={handleOptionKeyDown} aria-label={t('learningHub:epubPreview.theme')}>
          {THEME_OPTIONS.map((option) => (
            <DsButton
              key={option}
              variant="ghost"
              size="icon"
              iconOnly
              role="radio"
              tabIndex={theme === option ? 0 : -1}
              aria-checked={theme === option}
              className="epub-preview-theme-btn"
              onClick={() => setTheme(option)}
              title={themeLabels[option]}
              aria-label={themeLabels[option]}
            >
              <span className={`epub-preview-theme-dot epub-preview-theme-dot-${option}`} aria-hidden="true" />
            </DsButton>
          ))}
        </div>
        <Popover>
          <PopoverTrigger asChild>
            <DsButton variant="ghost" size="icon" iconOnly title={t('learningHub:epubPreview.displaySettings')} aria-label={t('learningHub:epubPreview.displaySettings')}>
              <TextAa size={16} />
            </DsButton>
          </PopoverTrigger>
          <PopoverContent ref={focusSettings} data-compact={compactToolbar} align="end" sideOffset={6} className="epub-preview-settings" aria-label={t('learningHub:epubPreview.displaySettings')}>
            <div className="epub-preview-settings-row epub-preview-settings-theme-row">
              <span className="epub-preview-settings-label">{t('learningHub:epubPreview.theme')}</span>
              <div className="epub-preview-settings-seg" role="radiogroup" onKeyDown={handleOptionKeyDown} aria-label={t('learningHub:epubPreview.theme')}>
                {THEME_OPTIONS.map((option) => (
                  <DsButton
                    key={option}
                    variant="ghost"
                    size="icon"
                    iconOnly
                    role="radio"
                    tabIndex={theme === option ? 0 : -1}
                    aria-checked={theme === option}
                    className="epub-preview-theme-btn"
                    onClick={() => setTheme(option)}
                    title={themeLabels[option]}
                    aria-label={themeLabels[option]}
                  >
                    <span className={`epub-preview-theme-dot epub-preview-theme-dot-${option}`} aria-hidden="true" />
                  </DsButton>
                ))}
              </div>
            </div>
            <div className="epub-preview-settings-row">
              <span className="epub-preview-settings-label">{t('learningHub:epubPreview.fontSize')}</span>
              <div className="epub-preview-settings-stepper">
                <DsButton variant="ghost" size="icon" iconOnly onClick={() => setFontScale((value) => Math.max(MIN_FONT_SCALE, Number((value - 0.1).toFixed(2))))} disabled={fontScale <= MIN_FONT_SCALE} title={t('learningHub:previewToolbar.fontDecrease')} aria-label={t('learningHub:previewToolbar.fontDecrease')}>
                  <Minus size={16} />
                </DsButton>
                <span className="epub-preview-font-value" aria-live="polite">{Math.round(fontScale * 100)}%</span>
                <DsButton variant="ghost" size="icon" iconOnly onClick={() => setFontScale((value) => Math.min(MAX_FONT_SCALE, Number((value + 0.1).toFixed(2))))} disabled={fontScale >= MAX_FONT_SCALE} title={t('learningHub:previewToolbar.fontIncrease')} aria-label={t('learningHub:previewToolbar.fontIncrease')}>
                  <Plus size={16} />
                </DsButton>
              </div>
            </div>
            <div className="epub-preview-settings-row">
              <span className="epub-preview-settings-label">{t('learningHub:epubPreview.fontFamily')}</span>
              <div className="epub-preview-settings-seg" role="radiogroup" onKeyDown={handleOptionKeyDown} aria-label={t('learningHub:epubPreview.fontFamily')}>
                {FONT_FAMILY_OPTIONS.map((option) => (
                  <DsButton
                    key={option}
                    variant={fontFamily === option ? 'default' : 'ghost'}
                    size="sm"
                    role="radio"
                    tabIndex={fontFamily === option ? 0 : -1}
                    aria-checked={fontFamily === option}
                    className={`epub-preview-font-option epub-preview-font-option-${option}`}
                    onClick={() => setFontFamily(option)}
                  >
                    {fontFamilyLabels[option]}
                  </DsButton>
                ))}
              </div>
            </div>
            <label className="epub-preview-settings-row">
              <span className="epub-preview-settings-label">{t('learningHub:epubPreview.lineHeight')}</span>
              <input
                type="range"
                min={MIN_LINE_HEIGHT}
                max={MAX_LINE_HEIGHT}
                step={0.05}
                value={lineHeight}
                onChange={(event) => setLineHeight(Number(event.target.value))}
                aria-label={t('learningHub:epubPreview.lineHeight')}
              />
              <span className="epub-preview-settings-value">{lineHeight.toFixed(2)}</span>
            </label>
            <label className="epub-preview-settings-row">
              <span className="epub-preview-settings-label">{t('learningHub:epubPreview.pageMargin')}</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={pageMargin}
                onChange={(event) => setPageMargin(Number(event.target.value))}
                aria-label={t('learningHub:epubPreview.pageMargin')}
              />
              <span className="epub-preview-settings-value">{Math.round(pageMargin * 100)}%</span>
            </label>
            <div className="epub-preview-settings-footer">
              <DsButton variant="ghost" size="sm" onClick={resetTypography}>
                <ArrowCounterClockwise size={16} />
                {t('learningHub:epubPreview.resetTypography')}
              </DsButton>
            </div>
          </PopoverContent>
        </Popover>
        <PreviewEmbeddedToolbarActionsSlot />
      </div>

      <div className="epub-preview-body">
        {compactToolbar && sidebarOpen && (
          <DsButton
            variant="ghost"
            className="epub-preview-sidebar-scrim"
            aria-label={t('common:close')}
            onClick={closeSidebar}
          />
        )}
        <aside
          className="epub-preview-sidebar"
          data-open={sidebarOpen}
          {...(!sidebarOpen ? { inert: '' } : {})}
          aria-hidden={!sidebarOpen}
          aria-label={t('learningHub:epubPreview.navigation')}
        >
          <div className="epub-preview-sidebar-inner">
            <div className="epub-preview-sidebar-tabs">
              <DsButton variant={sidebarMode === 'toc' ? 'default' : 'ghost'} size="sm" className="ui-state-colors" aria-pressed={sidebarMode === 'toc'} onClick={() => setSidebarMode('toc')}>
                <List size={16} />{t('learningHub:epubPreview.contents')}
              </DsButton>
              <DsButton variant={sidebarMode === 'search' ? 'default' : 'ghost'} size="sm" className="ui-state-colors" aria-pressed={sidebarMode === 'search'} onClick={() => setSidebarMode('search')}>
                <MagnifyingGlass size={16} />{t('common:search')}
              </DsButton>
            </div>
            {sidebarMode === 'toc' ? (
              <CustomScrollArea className="epub-preview-toc min-h-0 flex-1 ui-rise-in" viewportRef={tocRef}>
                <nav aria-label={t('learningHub:epubPreview.contents')}>
                  {book.toc.map((entry, index) => (
                    <DsButton
                      key={`${entry.chapterIndex}:${entry.fragment ?? ''}:${index}`}
                      variant="ghost"
                      size="sm"
                      className={index === activeTocIndex ? 'is-active' : ''}
                      aria-current={index === activeTocIndex ? 'location' : undefined}
                      style={{ paddingInlineStart: `${12 + Math.min(entry.depth, 4) * 14}px` }}
                      onClick={() => {
                        navigateToChapter(entry.chapterIndex, entry.fragment);
                        if (isNarrow || compactRef.current) closeSidebar();
                      }}
                    >
                      {entry.title}
                    </DsButton>
                  ))}
                </nav>
              </CustomScrollArea>
            ) : (
              <div className="epub-preview-search ui-rise-in">
                <label className="epub-preview-search-input">
                  <MagnifyingGlass size={16} aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label={t('learningHub:epubPreview.searchPlaceholder')}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={handleSearchInputKeyDown}
                    placeholder={t('learningHub:epubPreview.searchPlaceholder')}
                  />
                </label>
                <div className="epub-preview-search-summary" role="status">
                  {searchFailed ? (
                    <>
                      <span>{t('learningHub:finder.error.search')}</span>
                      <DsButton variant="ghost" size="sm" onClick={() => setSearchAttempt(value => value + 1)}>
                        {t('common:retry')}
                      </DsButton>
                    </>
                  ) : searching
                    ? t('learningHub:epubPreview.searching')
                    : searchQuery.trim()
                      ? searchResults.length
                        ? searchResults.length >= EPUB_SEARCH_RESULT_LIMIT
                          ? t('learningHub:epubPreview.searchCapped', { count: searchResults.length })
                          : t('learningHub:epubPreview.searchCount', { count: searchResults.length })
                        : t('learningHub:epubPreview.searchNoResults')
                      : null}
                </div>
                {frameMatch && frameMatch.total > 0 && (
                  <div className="epub-preview-match-nav ui-rise-in">
                    <span role="status">{t('learningHub:epubPreview.matchPosition', { current: frameMatch.current + 1, total: frameMatch.total })}</span>
                    <DsButton variant="ghost" size="icon" iconOnly onClick={() => stepFrameMatch(-1)} title={t('learningHub:epubPreview.previousMatch')} aria-label={t('learningHub:epubPreview.previousMatch')}>
                      <CaretUp size={16} />
                    </DsButton>
                    <DsButton variant="ghost" size="icon" iconOnly onClick={() => stepFrameMatch(1)} title={t('learningHub:epubPreview.nextMatch')} aria-label={t('learningHub:epubPreview.nextMatch')}>
                      <CaretDown size={16} />
                    </DsButton>
                  </div>
                )}
                <CustomScrollArea className="epub-preview-search-results min-h-0 flex-1">
                  {searchResults.map((result, index) => (
                    <DsButton
                      key={`${result.chapterIndex}:${result.matchIndex}:${index}`}
                      variant="ghost"
                      size="sm"
                      aria-current={index === activeResultIndex ? 'location' : undefined}
                      className={index === activeResultIndex ? 'is-active' : ''}
                      onClick={() => navigateToSearchResult(result, index)}
                    >
                      <strong>{result.title}</strong>
                      <span>{renderExcerpt(result)}</span>
                    </DsButton>
                  ))}
                </CustomScrollArea>
              </div>
            )}
          </div>
        </aside>

        <div className="epub-preview-reader" {...(compactToolbar && sidebarOpen ? { inert: '' } : {})}>
          {loading && (
            <div className="epub-preview-loading" role="status" aria-label={t('learningHub:epubPreview.loading')}>
              <CircleNotch aria-hidden="true" className="animate-spin motion-reduce:animate-none" size={28} />
            </div>
          )}
          {preparedFrame && <iframe
            key={preparedFrame.generation}
            ref={setIframeElement}
            data-frame-generation={preparedFrame.generation}
            className="epub-preview-frame ui-fade-in"
            title={`${fileName}: ${book.chapters[preparedFrame.chapterIndex]?.title ?? ''}`}
            // allow-scripts：WebKit 在不含 allow-scripts 的沙箱 iframe 里不调用任何事件监听器——
            // 宿主挂的划词 / 阅读进度 / 书内链接 / 键盘翻页 / 滑动翻章全部失效。书本身的脚本
            // 仍无法执行：构建 srcdoc 时已移除 script / iframe / object 与所有 on* 属性，
            // 且 srcdoc 自带 CSP script-src 'none'（同时拦截 javascript: 链接）
            sandbox="allow-same-origin allow-scripts"
            srcDoc={preparedFrame.srcDoc}
            onLoad={handleFrameLoad}
          />}
          <footer className="epub-preview-footer">
            {isNarrow && (
              <DsButton
                size="sm"
                variant="ghost"
                disabled={loading || !frameElement}
                aria-pressed={selectParagraph}
                onClick={() => setSelectParagraph((value) => !value)}
              >
                {t(selectParagraph ? 'learningHub:epubPreview.tapParagraph' : 'learningHub:epubPreview.selectParagraph')}
              </DsButton>
            )}
            <DsButton variant="ghost" size="icon" iconOnly disabled={chapterIndex === 0} onClick={() => navigateToChapter(chapterIndex - 1)} title={t('learningHub:epubPreview.previousChapter')} aria-label={t('learningHub:epubPreview.previousChapter')}>
              <CaretLeft size={16} />
            </DsButton>
            <div
              className="epub-preview-progress"
              role="progressbar"
              aria-valuenow={overallProgress}
              aria-valuetext={`${chapterIndex + 1} / ${book.chapters.length} · ${overallProgress}%`}
              aria-label={t('learningHub:epubPreview.progress', { progress: overallProgress })}
            >
              <div><span style={{ width: `${overallProgress}%` }} /></div>
              <span>{chapterIndex + 1} / {book.chapters.length} · {overallProgress}%</span>
            </div>
            <DsButton variant="ghost" size="icon" iconOnly disabled={chapterIndex >= book.chapters.length - 1} onClick={() => navigateToChapter(chapterIndex + 1)} title={t('learningHub:epubPreview.nextChapter')} aria-label={t('learningHub:epubPreview.nextChapter')}>
              <CaretRight size={16} />
            </DsButton>
          </footer>
        </div>
      </div>
      <PdfSelectionActions
        containerRef={rootRef}
        enabled={isActive && !loading && preparedFrame?.chapterIndex === chapterIndex}
        isMobileLike={isNarrow}
        documentTitle={fileName}
        selectionSourceId={resourceId}
        selectionOverride={iframeSelection}
        selectionKind="epub"
        resolveFallbackLocator={resolveChapterLocator}
      />
    </div>
  );
};

export default EpubPreview;

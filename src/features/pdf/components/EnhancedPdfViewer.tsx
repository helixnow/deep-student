import React, { useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { Document, Page, Thumbnail, pdfjs, PasswordResponses } from 'react-pdf';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useTranslation } from 'react-i18next';
import { useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { PdfSearchResults, type PdfSearchHit } from './PdfSearchResults';
import { capturePdfHighlightSelection, createPdfHighlights, type PdfHighlightSelection } from '../pdfHighlightSelection';
import { usePdfSettingsStore, type PdfFitMode } from '../stores/pdfSettingsStore';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import {
  canNavigateNext,
  canNavigatePrev,
  getNextNavigationPage,
  getPrevNavigationPage,
  resolvePageScrollKeyAction,
} from '../pdfPageNavigation';
import {
  applyActiveSearchMarkInViewport,
  collectPageSearchMatches,
  findLibraryPdfHit,
  createSearchProgressThrottle,
  normalizePdfLigatures,
  renderSearchHighlightedText,
  stepSearchMatchIndex,
  type SearchItemRange,
} from '../pdfSearch';
import { loadPdfViewState, savePdfViewState, type PdfViewState } from '../pdfViewState';
import {
  resolveSelectionMenuFrame,
  type PdfSelectionPayload,
  type SelectionMenuAnchor,
  type SelectionMenuFrame,
} from '../pdfSelectionActions';
import {
  ACADEMIC_HIGHLIGHT_COLORS,
  cleanAcademicDocumentTitle,
  formatAcademicCitation,
  normalizePdfAcademicText,
} from '../pdfAcademicText';
import {
  EMPTY_JUMP_HISTORY,
  buildPaperReadingContextSnapshot,
  buildSelectedPagesLocator,
  detectAcademicReference,
  formatPdfOutlineForAgent,
  locateAcademicReferencePage,
  navigateJumpBack,
  navigateJumpForward,
  peekJumpBackEntry,
  peekJumpForwardEntry,
  previewAcademicReference,
  recordReadingJump,
  resolvePaperGuideTargetPages,
  type AcademicReferencePreview,
  type PaperGuideReadingMode,
  type ReadingJumpHistoryState,
  type ReadingPosition,
  type JumpHistoryEntry,
} from '../pdfPaperNavigation';
import { alignReadingCenter, animateReadingMark, captureReadingCenter, captureVisibleEvidence } from '../pdfReadingPosition';
import {
  SINGLE_COLUMN_ZOOM_SCALE,
  buildProgressBarTicks,
  computeColumnDoubleClickZoom,
  computeSafeRenderDpr,
  computeTrimmedPageLayout,
  isLargeFormatPdfPage,
  type SavedColumnZoomBaseline,
} from '../pdfViewportEnhance';
import { PdfViewportPriorityContext, PdfWindowActiveContext, renderCancelablePdfCanvas } from './CancelablePdfCanvas';
import type { PinnedPdfRegion } from './PdfPinnedRegionsOverlay';
import type { PinRegionPayload } from './PdfRegionCapture';
import { receiveLibraryPdfSearch, type LibraryPdfTarget } from '@/events/libraryPdfSearch';
import { resourceIdFromDstuPath } from '../pdfAnnotationList';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { openUrl } from '@/utils/urlOpener';
import { isMobilePlatform } from '@/utils/platform';
import { isBackHostActive } from '@/platform/navigation/backTarget';
import { dstu } from '@/dstu';
import { cancelPdfProcessing, retryPdfProcessing, startPdfProcessing } from '@/api/vfsPdfProcessingApi';
import { refreshPdfProcessingStatus, usePdfProcessingProgress } from '@/hooks/usePdfProcessingProgress';
import { pdfProcessingIssueHint } from '@/utils/pdfProcessingIssue';
import { TERMINAL_STAGES, usePdfProcessingStore, type PdfProcessingStatus } from '../stores/pdfProcessingStore';
import { readPdfOcrText } from '../pdfOcrText';
import { addTypedEventListener, dispatchTypedEvent } from '@/events';
import type { PdfPageRefContent, PdfPageRefTarget, PdfPageRefUpdate } from '@/features/chat';
import {
  CaretLeft,
  CaretRight,
  MagnifyingGlassPlus,
  MagnifyingGlassMinus,
  CaretDown,
  ArrowClockwise,
  ArrowsOut,
  ArrowsIn,
  BookOpen,
  Book,
  List,
  MagnifyingGlass,
  X,
  CaretUp,
  GridFour,
  Highlighter,
  LinkSimple,
  House,
  CaretDoubleLeft,
  CaretDoubleRight,
  Bookmark,
  BookmarkSimple,
  BookmarkSimple as BookmarkCheck,
  Pencil,
  Trash,
  DotsThree,
  Moon,
  Sun,
  ArrowCounterClockwise,
  LockSimple,
  BookOpenText,
  Copy,
  Crop,
  DownloadSimple,
  NotePencil,
  Quotes,
  Sparkle,
  ArrowUUpLeft,
  ArrowUUpRight,
  Crosshair,
  TreeStructure,
  FileText,
  Scales,
  ArrowSquareOut,
  FloppyDisk,
  FolderOpen,
} from '@phosphor-icons/react';
import { Input } from '@/components/ui/shad/Input';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import '../styles/enhanced-pdf.css';
import '../styles/pdf-viewer.css';
import { createPdfDocumentOptions } from '@/utils/pdfConfig';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { classifyPdfLoadError } from '@/features/learning-hub/apps/views/pdfLoadErrors';
import { getErrorMessage } from '@/utils/errorUtils';
import { registerVisibilityGuardedBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import type { AnchorEdgeRecord } from '@/ui-kernel/contracts/interop';
import { cn } from '@/utils/cn';
import {
  groupPdfAnchorEdgesByPage,
  rotateNormalizedRect,
} from '../interop/pdfInteropBridge';
import { usePdfAnchorReveal } from '../interop/usePdfAnchorReveal';
import { PdfLinkedExcerptTintLayer } from '../interop/PdfLinkedExcerptTintLayer';
import {
  mergePdfHighlightChanges,
  resolvePdfAnnotationSaveBaseline,
  subscribePdfAnnotationChanges,
} from '../pdfAnnotationEvents';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { PreviewEmbeddedToolbarActionsSlot } from '@/components/shared/PreviewToolbarSlotContext';

// 配置 PDF.js worker - 使用构建基路径，避免打包后绝对路径失效
pdfjs.GlobalWorkerOptions.workerSrc = `${import.meta.env.BASE_URL}pdf.worker.wrapper.mjs`;

// 共享层划词工具条：必须懒加载——它内部依赖 shared/selection、shared/notes
// 与聊天弹层（解释/翻译 Popover），若在此静态导入，翻译/制卡链路会被
// 重新打进 PDF chunk（见 docs/0824-quality-review/pdf-documents.md）。
// 学习动作（做笔记/翻译/出题/制卡/引用到对话）统一由它承载，
// viewer 内建的 ds-highlight-menu 只保留高亮选色 + 复制，不再重复这些入口。
const PdfSelectionActions = React.lazy(() => import('./PdfSelectionActions'));

// 框选提问覆盖层：点了「框选提问」才加载
const PdfRegionCapture = React.lazy(() => import('./PdfRegionCapture'));
const ImageOcclusionBuilderModal = React.lazy(() => import('@/components/anki/occlusion/ImageOcclusionBuilderModal'));
const PdfPageMarginBacklinks = React.lazy(() => import('./PdfPageMarginBacklinks'));
const PdfPinnedRegionsOverlay = React.lazy(() => import('./PdfPinnedRegionsOverlay'));

// 侧栏批注面板（筛选/导出为笔记/回链）同样懒加载：它静态依赖 shared/notes
// 的目录选择流程（FolderPickerDialog），不能随 PDF 主 chunk 打包。
const PdfAnnotationsPanel = React.lazy(() => import('./PdfAnnotationsPanel'));
const PdfRelatedPanel = React.lazy(() => import('./PdfRelatedPanel'));

/** PDF 目录项 */
interface OutlineItem {
  title: string;
  dest: string | any[] | null;
  items?: OutlineItem[];
}

/** pageNumber -> itemIndex -> 高亮区间列表（SearchItemRange 见 ../pdfSearch） */
type SearchRangesByPage = Map<number, Map<number, SearchItemRange[]>>;

/** 视图模式 */
type ViewMode = 'single' | 'dual';

/** 缩放模式：custom 为手动百分比；其余为自适应档位（resize 时自动重算） */
type ZoomMode = PdfFitMode;

/** 侧边栏模式（桌面端目录/缩略图/书签/批注合并为同一侧栏的 tab） */
type SidebarMode = 'none' | 'outline' | 'thumbnails' | 'bookmarks' | 'highlights' | 'related';

/** 高亮批注
 *
 * 坐标版本说明：
 * - `coordVersion === 2`：rects 为相对页面宽高的比例坐标（0–1），与容器尺寸/缩放/视图模式无关；
 * - 无 coordVersion（历史数据）：rects 为"捕获时容器宽度下除以 scale"的像素坐标，
 *   仅在与捕获时相同的容器宽度下才对齐，渲染时按旧逻辑乘以当前 scale 兜底显示。
 */
export interface Highlight {
  id: string;
  pageIndex: number;
  text: string;
  color: string;
  rects: { x: number; y: number; width: number; height: number }[];
  createdAt: number;
  coordVersion?: number;
  /** 批注笔记或一键钉住的 AI 翻译 / 精读结论 */
  comment?: string;
  updatedAt?: number;
}

/** PDF 书签 */
export interface Bookmark {
  id: string;
  page: number;
  title: string;
  createdAt: number;
}

export interface EnhancedPdfViewerProps {
  data?: Uint8Array;
  url?: string;
  fileName?: string;
  defaultScale?: 'PageFit' | 'PageWidth' | 'ActualSize' | number;
  initialPage?: number;
  style?: React.CSSProperties;
  className?: string;
  enableStudyControls?: boolean;
  toolbarVariant?: 'reader' | 'preview';
  selectedPages?: Set<number>;
  /** 当前页面选择绑定的会话路由目标（用于逐页 OCR 正文精确投递至对应聊天会话） */
  selectionTarget?: PdfPageRefTarget | null;
  maxSelections?: number;
  onToggleSelectPage?: (pageNumber: number) => void;
  onPageChange?: (pageIndex: number) => void;
  onDocumentLoad?: (numPages: number) => void;
  onFileSelect?: () => void;
  onFileClear?: () => void;
  hasFile?: boolean;
  isDarkMode?: boolean;
  onRegisterCommands?: (commands: {
    jumpToPage: (pageIndex: number) => void;
    markQuoteLocated?: (pageNumber: number) => void;
  }) => void;
  /** 是否启用文本选择（默认 true） */
  enableTextSelection?: boolean;
  /** 资源路径，用于持久化高亮批注（如 "/tb_xxx" 或 "/高考复习/tb_xxx"） */
  resourcePath?: string;
  /** 初始高亮数据（外部控制模式） */
  initialHighlights?: Highlight[];
  /** 高亮变化回调（外部控制模式） */
  onHighlightsChange?: (highlights: Highlight[]) => void;
  /** 书签列表（外部控制模式） */
  bookmarks?: Bookmark[];
  /** 书签变更回调 */
  onBookmarksChange?: (bookmarks: Bookmark[]) => void;
  /** 划词「添加到聊天」locator 回调，透传给 PdfSelectionActions
   *  （上层视图接 useReferenceToChat：资源引用 + `page:N` locator，Agent 可回读原文）。
   *  缺省时工具条走 PREFILL_CHAT_INPUT 文本注入兜底。 */
  onQuoteToChat?: (payload: PdfSelectionPayload) => void;
  /** P0 选区即上下文：源资源 id（tb_xxx/file_xxx），透传给 PdfSelectionActions。
   *  提供时划词条渲染「引用到聊天」（选区快照 + page locator 的结构化 contextRef）。 */
  selectionSourceId?: string;
  focusScopeId?: string;
}

const ZOOM_LEVELS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0];

/** 缩放范围（fit 模式计算结果也 clamp 到该范围） */
const MIN_SCALE = 0.25;
const MAX_SCALE = 3.0;

/** 双页模式两页之间的水平间距（与 CSS .ds-pdf__page-row gap 对应） */
const DUAL_PAGE_GAP = 16;

/** 单页、双页行底部均只有 .ds-pdf__page-row 的 padding-bottom。 */
const PAGE_ROW_GAP = 16;

// 资料库用 display:none 保活后台标签，ResizeObserver 会把当前渲染的几行
// 一起上报为 0。保留各行原有高度，否则重开时相同的 scrollTop 会落到后几页。
function measurePdfRow(
  element: Element,
  _entry: ResizeObserverEntry | undefined,
  virtualizer: Virtualizer<HTMLDivElement, Element>,
): number {
  const height = element instanceof HTMLElement ? element.offsetHeight : 0;
  if (height > 0) return height;
  const index = virtualizer.indexFromElement(element);
  return virtualizer.measurementsCache[index]?.size || virtualizer.options.estimateSize(index);
}

/** 无页面尺寸信息时的兜底宽高比（A4 纵向） */
const FALLBACK_PAGE_RATIO = 1.414;

const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(value * 100) / 100));

/** customTextRenderer 返回值会作为 innerHTML 注入文本层，必须转义原文 */
const escapeHtml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** 默认文本层渲染：只做私有区连字还原（fi / fl），保证划词、复制、引用拿到正确文字 */
const ligatureTextRenderer = (props: { str: string }) =>
  escapeHtml(normalizePdfLigatures(props.str));

type PageTextRenderer = (props: { pageNumber: number; itemIndex: number; str: string }) => string;

/**
 * 按页内命中映射缓存 customTextRenderer：
 * - 每页仅在自己所属分块内构造一次 Map，后续扫描其他页或点击 Next/Prev
 *   都不改变已挂载页的函数引用 -> 零 PDF.js TextLayer 重建；
 * - 当前命中高亮 .ds-search-mark--current 由 useEffect 命令式切换。
 */
const pageSearchRendererCache = new WeakMap<Map<number, SearchItemRange[]>, PageTextRenderer>();

export function getPageSearchTextRenderer(
  pageRanges: Map<number, SearchItemRange[]>,
): PageTextRenderer {
  let renderer = pageSearchRendererCache.get(pageRanges);
  if (!renderer) {
    renderer = (props) =>
      renderSearchHighlightedText(
        props.str,
        props.pageNumber,
        pageRanges.get(props.itemIndex),
        escapeHtml,
      );
    pageSearchRendererCache.set(pageRanges, renderer);
  }
  return renderer;
}

/** 跨页程序化跳转稳定锁：防止深页跳页期间虚拟列表测高回弹把 currentPage 覆写漂移 */
export interface ProgrammaticJumpLock {
  token: number;
  targetPage: number;
  targetRow: number;
  expiresAt: number;
  lastAlignedScrollTop: number | null;
  stableFrames: number;
  attempts: number;
  alignedToMatch?: boolean;
  waitingForViewport?: boolean;
}

export const PROGRAMMATIC_JUMP_LOCK_TTL_MS = 900;

export function createProgrammaticJumpLock(
  token: number,
  targetPage: number,
  targetRow: number,
  now: number,
  ttlMs: number = PROGRAMMATIC_JUMP_LOCK_TTL_MS,
): ProgrammaticJumpLock {
  return {
    token,
    targetPage,
    targetRow,
    expiresAt: now + ttlMs,
    lastAlignedScrollTop: null,
    stableFrames: 0,
    attempts: 0,
  };
}

export function shouldSuppressScrollPageSync(
  lock: ProgrammaticJumpLock | null,
  now: number,
): boolean {
  return lock !== null && now < lock.expiresAt;
}

/** 快捷键提示使用平台习惯的修饰键符号 */
const MOD_KEY_LABEL =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '')
    ? '⌘'
    : 'Ctrl';

/** 密码 PDF 内联解锁表单（居中内联，非模态） */
const PdfPasswordPrompt: React.FC<{
  incorrect: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}> = ({ incorrect, onSubmit, onCancel }) => {
  const { t } = useTranslation(['pdf', 'common']);
  const [password, setPassword] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    if (password.trim()) onSubmit(password);
  };

  return (
    <div className="ds-pdf__password ui-rise-in" role="form" aria-label={t('pdf:password.title')}>
      <div className="ds-pdf__password-icon">
        <LockSimple size={28} weight="duotone" />
      </div>
      <div className="ds-pdf__password-title">{t('pdf:password.title')}</div>
      <div className="ds-pdf__password-desc">{t('pdf:password.description')}</div>
      <Input
        ref={inputRef}
        type="password"
        // 触屏：32px → 44px 触控高度；16px 防 iOS 聚焦自动缩放（同 .ds-search-input coarse 规则，
        // CSS coarse 块漏掉了该输入框；!important 对冲 .ds-pdf__password-input 的 height/font-size）
        className="ds-pdf__password-input [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!text-base"
        placeholder={t('pdf:password.placeholder')}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
        }}
        aria-invalid={incorrect || undefined}
      />
      {incorrect && (
        <div className="ds-pdf__password-error" role="alert">
          {t('pdf:password.incorrect')}
        </div>
      )}
      <div className="ds-pdf__password-actions">
        <DsButton variant="ghost" size="sm" className="[@media(pointer:coarse)]:!min-h-11" onClick={onCancel}>
          {t('pdf:password.cancel')}
        </DsButton>
        <DsButton variant="primary" size="sm" className="[@media(pointer:coarse)]:!min-h-11" onClick={submit} disabled={!password.trim()}>
          {t('pdf:password.submit')}
        </DsButton>
      </div>
    </div>
  );
};

/** Semantic highlight color constants for PDF annotations (5-color academic palette).
 *  These are intentional fixed colors for annotation UX, not theme-dependent. */
const HIGHLIGHT_COLORS = ACADEMIC_HIGHLIGHT_COLORS;

const MemoPage = React.memo(function PdfPage(props: React.ComponentProps<typeof Page>) {
  const pageRef = useRef<HTMLDivElement>(null);
  // PDF.js measures its transparent text with a canvas using the PDF's /Lang.
  // Inheriting the UI locale here can select a different serif fallback and
  // shift the browser's selection boundary by several glyphs at the end of a line.
  const alignTextLanguage = useCallback(({ lang }: { lang: string | null }) => {
    const layer = pageRef.current?.querySelector<HTMLElement>('.react-pdf__Page__textContent');
    if (layer) layer.lang = lang ?? '';
  }, []);
  return <Page {...props} inputRef={pageRef} onGetTextSuccess={alignTextLanguage} />;
});

/**
 * 浮动菜单视口钳位：挂载后测量真实尺寸，经 resolveSelectionMenuFrame
 * 计算钳位坐标。frame 为 null 期间调用方应隐藏菜单（visibility: hidden），
 * 避免未钳位坐标闪现。
 */
function useClampedMenuFrame(anchor: SelectionMenuAnchor | null) {
  const ref = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState<SelectionMenuFrame | null>(null);
  const updateFrame = useCallback(() => {
    const el = ref.current;
    if (!anchor || !el) return;
    const rect = el.getBoundingClientRect();
    setFrame(
      resolveSelectionMenuFrame(
        anchor,
        { width: rect.width, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight }
      )
    );
  }, [anchor]);
  useEventRegistry(
    anchor ? [{ target: 'window', type: 'resize', listener: updateFrame }] : [],
    [anchor, updateFrame],
  );
  useLayoutEffect(() => {
    if (!anchor) {
      setFrame(null);
      return;
    }
    const el = ref.current;
    if (!el) return;
    updateFrame();
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateFrame);
    resizeObserver?.observe(el);
    return () => {
      resizeObserver?.disconnect();
    };
  }, [anchor, updateFrame]);
  return { ref, frame };
}

export const PDF_SMALL_VIEWPORT_QUERY = '(max-width: 767.98px)';
const COARSE_POINTER_QUERY = '(pointer: coarse)';

export function matchesPdfMediaQuery(query: string): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(query).matches
  );
}

export function subscribePdfMediaQuery(
  query: string,
  listener: (matches: boolean) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mq = window.matchMedia(query);
  const onChange = () => listener(mq.matches);
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }
  if (typeof mq.addListener === 'function') {
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }
  return () => {};
}

export function shouldShowPdfStudyShortcuts(options: {
  isPreviewToolbar: boolean;
  isSmallViewport: boolean;
  isCoarsePointer: boolean;
  toolbarWidth: number;
}): boolean {
  return (
    !options.isPreviewToolbar &&
    !options.isSmallViewport &&
    options.toolbarWidth >= (options.isCoarsePointer ? 520 : 390)
  );
}

/**
 * Debounce delay (ms) for PDF container ResizeObserver updates.
 * Batches rapid intermediate sizes fired during CSS tiling/split transitions so
 * only the final settled geometry triggers a full page re-render cascade.
 */
export const PDF_RESIZE_DEBOUNCE_MS = 120;

/**
 * Observes `element` via `ResizeObserver` with a trailing debounce (`debounceMs`).
 * Intermediate resize callbacks during rapid CSS transitions reset the timer and
 * are not delivered; only the final settled size invokes `onResize` once.
 */
export function observeDebouncedResize(
  element: Element,
  onResize: (entries: ResizeObserverEntry[]) => void,
  debounceMs: number = PDF_RESIZE_DEBOUNCE_MS,
): () => void {
  if (typeof ResizeObserver === 'undefined') {
    return () => {};
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latestEntries: ResizeObserverEntry[] = [];
  let releaseObserver: MutationObserver | undefined;
  const flush = () => {
    timer = null;
    // Leaving a tile changes the width once, often long before the drag ends.
    // Rebuilding canvases and text layers then would block the remaining moves.
    const shell = element.closest('.wb-shell-dragging, .wb-shell-resizing');
    if (shell) {
      releaseObserver = new MutationObserver(() => {
        if (shell.matches('.wb-shell-dragging, .wb-shell-resizing')) return;
        releaseObserver?.disconnect();
        releaseObserver = undefined;
        timer = setTimeout(flush, debounceMs);
      });
      releaseObserver.observe(shell, { attributes: true, attributeFilter: ['class'] });
      return;
    }
    const settled = latestEntries;
    latestEntries = [];
    onResize(settled);
  };
  const observer = new ResizeObserver((entries) => {
    latestEntries = entries;
    if (releaseObserver) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  });
  observer.observe(element);
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    latestEntries = [];
    releaseObserver?.disconnect();
    observer.disconnect();
  };
}

const EnhancedPdfViewerImpl: React.FC<EnhancedPdfViewerProps> = ({
  data,
  url,
  fileName,
  defaultScale,
  initialPage: requestedPage,
  style,
  className,
  enableStudyControls = false,
  toolbarVariant = 'reader',
  selectedPages,
  selectionTarget,
  maxSelections,
  onToggleSelectPage,
  onPageChange,
  onDocumentLoad,
  isDarkMode = false,
  onRegisterCommands,
  enableTextSelection,
  resourcePath,
  initialHighlights,
  onHighlightsChange,
  bookmarks: externalBookmarks,
  onBookmarksChange,
  onQuoteToChat,
  selectionSourceId,
  focusScopeId,
}) => {
  const targetSessionId = useSelectionTargetSessionId();
  const { t } = useTranslation(['pdf', 'textbook', 'common', 'workbench']);

  // ========== PDF 设置集成 ==========
  const pdfSettings = usePdfSettingsStore((s) => s.settings);
  // 批注模式运行时开关（会话级，不持久化）：移动端进入批注模式时临时开启文本层
  const annotationMode = usePdfSettingsStore((s) => s.annotationMode);
  const setAnnotationMode = usePdfSettingsStore((s) => s.setAnnotationMode);
  // 显式高亮模式（More -> Highlight）：保持文本层开启并展示颜色工具条，划词即一键高亮
  const [highlightToolActive, setHighlightToolActive] = useState<boolean>(false);
  const [highlightToolColor, setHighlightToolColor] = useState<string>(HIGHLIGHT_COLORS.yellow);

  // 合并 props 与设置：显式高亮模式强制保持可选 → props 优先 → 运行时批注模式 → 持久化默认值
  const resolvedEnableTextSelection =
    highlightToolActive ||
    (enableTextSelection ?? annotationMode ?? pdfSettings.enableTextLayerByDefault);
  const resolvedViewMode = pdfSettings.defaultViewMode;

  // 高亮批注是否有落盘/回调通道。独立阅读页（PdfReader）打开的是任意磁盘文件，
  // 无法构造 DSTU resourcePath —— 此时隐藏高亮入口，避免"创建后静默丢失"。
  const canPersistAnnotations =
    Boolean(resourcePath) || initialHighlights !== undefined || Boolean(onHighlightsChange);

  // 复制为 viewer 内建动作，不依赖高亮落盘或上层回调；只要文本层可选，
  // 划词菜单就应可用。翻译/出题/制卡/做笔记/引用到对话走共享层 SelectionToolbar。

  // ========== 响应式环境检测（<768 移动视口 / coarse 触控） ==========
  // 断点设计意图：与 App shell 移动切换点（768px）统一对齐，查询用 (max-width: 767.98px)
  // （避免 MQ4 not (min-width) 旧 WebView 不支持），让 640–767px 大屏手机与小平板进入清爽移动形态。
  const [isSmallViewport, setIsSmallViewport] = useState<boolean>(() =>
    matchesPdfMediaQuery(PDF_SMALL_VIEWPORT_QUERY)
  );
  const [isCoarsePointer, setIsCoarsePointer] = useState<boolean>(() =>
    matchesPdfMediaQuery(COARSE_POINTER_QUERY)
  );
  useEffect(() => {
    const unsubscribeSmall = subscribePdfMediaQuery(PDF_SMALL_VIEWPORT_QUERY, setIsSmallViewport);
    const unsubscribeCoarse = subscribePdfMediaQuery(COARSE_POINTER_QUERY, setIsCoarsePointer);
    return () => {
      unsubscribeSmall();
      unsubscribeCoarse();
    };
  }, []);
  const isMobileLike = isSmallViewport || isCoarsePointer;
  // Android WebView 接入鼠标时可能报告 fine，长按选词仍只派发触摸与选区事件。
  const touchSelection = isCoarsePointer || isMobilePlatform();

  // 轻点内容区显隐底部工具栏（进度细线常显）
  const [chromeVisible, setChromeVisible] = useState<boolean>(true);
  const chromeToggleTimerRef = useRef<number | null>(null);
  // 捏合预览 transform 的目标元素（.ds-pdf__pages-container）
  const pagesTransformRef = useRef<HTMLDivElement>(null);
  // 进度条拖动预览页码
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  const scrubbingRef = useRef(false);

  const effectiveViewStateKey = resourcePath || (fileName ? `file:${fileName}` : undefined);
  const persistedViewStateRef = useRef<PdfViewState | null>(null);
  if (persistedViewStateRef.current === null) {
    persistedViewStateRef.current = loadPdfViewState(effectiveViewStateKey);
  }
  // 0 表示明确读到首页，只有缺少有效进度时才回退到本机上次的位置。
  const initialPage = typeof requestedPage === 'number' && Number.isSafeInteger(requestedPage) && requestedPage >= 0
    ? requestedPage : undefined;
  const resolvedInitialPageZeroBased = initialPage ?? ((persistedViewStateRef.current.page ?? 1) - 1);

  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(resolvedInitialPageZeroBased + 1);
  const [isScannedNoTextPdf, setIsScannedNoTextPdf] = useState<boolean>(false);
  const [scannedBannerDismissed, setScannedBannerDismissed] = useState<boolean>(false);
  const [ocrStartFailed, setOcrStartFailed] = useState(false);
  const pdfDocumentOptions = useMemo(() => createPdfDocumentOptions(), []);

  // ========== 缩放模式解析 ==========
  // 优先级：每文档持久化视图状态（localStorage，按 resourcePath）→ props.defaultScale
  // （'PageFit'|'PageWidth'|'ActualSize'|number）→ 设置 defaultFitMode / defaultScale。
  // 注意渲染模型：pageWidth = containerWidth * scale，即 scale=1.0 恒等于「适应宽度」。
  const resolveDocumentZoom = useCallback((persisted: PdfViewState): { mode: ZoomMode; scale: number } => {
    const pref = persisted.zoomMode ?? defaultScale ??
      (pdfSettings.defaultFitMode !== 'custom' ? pdfSettings.defaultFitMode : pdfSettings.defaultScale);
    switch (pref) {
      case 'PageWidth':
      case 'fitWidth': return { mode: 'fitWidth', scale: 1 };
      case 'PageFit':
      case 'fitPage': return { mode: 'fitPage', scale: 1 };
      case 'ActualSize':
      case 'actualSize': return { mode: 'actualSize', scale: 1 };
      case 'custom': return { mode: 'custom', scale: clampScale(persisted.scale ?? pdfSettings.defaultScale) };
      default: return { mode: 'custom', scale: typeof pref === 'number' ? clampScale(pref) : 1 };
    }
  }, [defaultScale, pdfSettings.defaultFitMode, pdfSettings.defaultScale]);
  const [initialZoom] = useState(() => resolveDocumentZoom(persistedViewStateRef.current ?? {}));
  const [zoomMode, setZoomMode] = useState<ZoomMode>(initialZoom.mode);
  const zoomModeRef = useRef(zoomMode);
  zoomModeRef.current = zoomMode;
  const [scale, setScale] = useState<number>(initialZoom.scale);
  // 缩放去抖期间的展示值（仅影响百分比读数，不触发页面重渲染）
  const [pendingScale, setPendingScale] = useState<number | null>(null);
  const [showZoomMenu, setShowZoomMenu] = useState<boolean>(false);
  // 捏合缩放手势读取当前 scale 用（避免 effect 因 scale 变化重订阅）
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const pendingScaleRef = useRef<number | null>(null);
  const zoomCommitTimerRef = useRef<number | null>(null);
  // 首页在 scale=1 下的 viewport 尺寸（PDF pt ≈ CSS px），fit 模式计算基准
  const [basePageSize, setBasePageSize] = useState<{ width: number; height: number } | null>(null);
  // 每页真实宽高比缓存（pageNumber -> height/width，含页面固有旋转方向），供虚拟行高估算
  const pageRatiosRef = useRef<Map<number, number>>(new Map());
  // 每页 PDF 固有旋转角度（page.rotate: 0/90/180/270），与用户手动旋转叠加时使用
  const pageRotationsRef = useRef<Map<number, number>>(new Map());
  // null 表示未编辑。删空后的 '' 必须保留，否则下一次输入会接在旧页码后。
  const [pageInputValue, setPageInputValue] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(600);
  const [containerHeight, setContainerHeight] = useState<number>(800);
  // 内容视口完整宽度（未扣 padding），供移动端缩略图网格列宽计算
  const [viewportFullWidth, setViewportFullWidth] = useState<number>(648);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  // 加载进度（0-100；无 total 信息时为 null，仅显示 spinner）
  const [loadProgress, setLoadProgress] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorHint, setLoadErrorHint] = useState<string | null>(null);
  const [documentRetryKey, setDocumentRetryKey] = useState(0);
  
  // 新增功能状态
  const [rotation, setRotation] = useState<number>(0); // 0, 90, 180, 270
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  // 视图模式：每文档持久化值优先，其次全局默认设置
  const [viewMode, setViewMode] = useState<ViewMode>(
    persistedViewStateRef.current?.viewMode ?? resolvedViewMode
  );
  // 双页封面偏移：第 1 页单独成页（书籍类 PDF 的真实对页是 [2,3] [4,5] …）
  const [coverOffset, setCoverOffset] = useState<boolean>(
    persistedViewStateRef.current?.coverOffset ?? false
  );
  // 紧凑裁白边：裁剪学术论文四周冗余留白，在分屏阅读下放大有效版心约 20.5%
  const [trimMargins, setTrimMargins] = useState<boolean>(
    persistedViewStateRef.current?.trimMargins ?? false
  );
  // 双栏论文单栏贴合双击缩放的还原基线
  const columnZoomBaselineRef = useRef<SavedColumnZoomBaseline | null>(null);
  // 暗色阅读模式（invert 渲染，全局偏好持久化）
  const [isDarkReading, setIsDarkReading] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pdf:darkReading') === '1';
    } catch {
      return false;
    }
  });
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>('none');
  const [outline, setOutline] = useState<OutlineItem[] | null>(null);
  // 大纲条目（按路径 key）到目标页码的解析结果，用于「当前章节」随滚动高亮
  const [outlinePages, setOutlinePages] = useState<Map<string, number>>(() => new Map());
  // 大纲跳转失败时的轻提示（自动消失，非模态）
  const [outlineTip, setOutlineTip] = useState<string | null>(null);
  const outlineTipTimerRef = useRef<number | null>(null);
  const outlineRequestRef = useRef(0);
  const [showSearch, setShowSearch] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<PdfSearchHit[]>([]);
  const [showMatches, setShowMatches] = useState(false);
  // 命中文本在各页各 item 内的子区间，驱动 customTextRenderer 页内高亮
  const [searchRangesByPage, setSearchRangesByPage] = useState<SearchRangesByPage>(() => new Map());
  // 同一条命中可反复点击，每次定位都应在虚拟列表滚动后重新对齐到原文。
  const [searchPosition, setSearchPosition] = useState<{ index: number; exact?: boolean }>({ index: 0 });
  const selectedMatchRef = useRef<ReadingPosition['match']>(undefined);
  const pendingRestoreRef = useRef<(JumpHistoryEntry & {
    evidence?: ReturnType<typeof captureVisibleEvidence>;
  }) | null>(null);
  const unmarkedOriginRef = useRef<JumpHistoryEntry | null>(null);
  const searchEpochRef = useRef(0);
  const [replaySequence, setReplaySequence] = useState(0);
  const previousQueryRef = useRef<JumpHistoryEntry | null>(null);
  const replayQueryRef = useRef<JumpHistoryEntry | null>(null);
  const pendingLibraryRef = useRef<LibraryPdfTarget | null>(null);
  const [libraryHit, setLibraryHit] = useState<{
    pageIndex: number; matchIndex: number; ranges: Map<number, SearchItemRange[]>;
  } | null>(null);
  const pendingCenterRef = useRef(false);
  const syncPendingMarkRef = useRef<(() => void) | null>(null);
  const cancelCueRef = useRef<(() => void) | undefined>(undefined);
  const startRectRef = useRef<DOMRect | undefined>(undefined);
  const interruptReadingJump = useCallback(() => {
    pendingLibraryRef.current = null;
    pendingRestoreRef.current = null;
    unmarkedOriginRef.current = null;
    pendingCenterRef.current = false;
    cancelCueRef.current?.();
    cancelCueRef.current = undefined;
    startRectRef.current = undefined;
  }, []);
  const currentSearchIndex = searchPosition.index;
  const [isSearching, setIsSearching] = useState<boolean>(false);
  // 增量搜索扫描进度（大文档不再"转圈到全部扫完才出结果"）
  const [searchProgress, setSearchProgress] = useState<{ scanned: number; total: number } | null>(null);
  const [isScrolling, setIsScrolling] = useState<boolean>(false);
  // 密码 PDF：onPassword 回调驱动的内联解锁表单
  const [passwordState, setPasswordState] = useState<'none' | 'required' | 'incorrect'>('none');
  const passwordCallbackRef = useRef<((password: string | null) => void) | null>(null);
  
  const thumbnailsContainerRef = useRef<HTMLDivElement>(null);
  
  const [showHighlightMenu, setShowHighlightMenu] = useState<boolean>(false);
  // 划词菜单锚点（选区 rect 的中点与上下边缘，viewport 坐标）；
  // 实际渲染坐标由 useClampedMenuFrame 钳位到视口内（贴顶时翻转到选区下方）
  const [highlightMenuPos, setHighlightMenuPos] = useState<SelectionMenuAnchor>({ x: 0, top: 0, bottom: 0 });
  const [pendingHighlight, setPendingHighlight] = useState<PdfHighlightSelection | null>(null);
  const [selectionTranslation, setSelectionTranslation] = useState<{
    text: string;
    contextBefore: string;
    contextAfter: string;
  } | null>(null);
  // 点击页面内高亮块后的操作入口：
  // 触屏 → 底部轻量操作条；桌面 → 锚定高亮块的改色/删除浮层（anchor 非空时）
  const [activeHighlightId, setActiveHighlightId] = useState<string | null>(null);
  const [activeHighlightAnchor, setActiveHighlightAnchor] = useState<SelectionMenuAnchor | null>(null);
  // 页面内浮层直接编辑批注笔记（创建「高亮并批注」或点按高亮块点编辑时开启）
  const [editingHighlightNoteId, setEditingHighlightNoteId] = useState<string | null>(null);
  // 论文跨页跳转历史栈（目录 / 内部引用 / 搜索跳页后一键返回原处）
  const [jumpHistory, setJumpHistory] = useState<ReadingJumpHistoryState>(EMPTY_JUMP_HISTORY);
  const jumpHistoryRef = useRef<ReadingJumpHistoryState>(EMPTY_JUMP_HISTORY);
  jumpHistoryRef.current = jumpHistory;
  // 文内图表/文献定位与就地预览卡片状态
  const [isLocatingRef, setIsLocatingRef] = useState<boolean>(false);
  const [refPreviewCard, setRefPreviewCard] = useState<{
    preview: AcademicReferencePreview;
    anchor: SelectionMenuAnchor | null;
  } | null>(null);
  // 画中画对照浮窗（钉在角落的架构图 / 公式 / 表格，最多保留 4 张）
  const [pinnedRegions, setPinnedRegions] = useState<PinnedPdfRegion[]>([]);
  const pinnedRegionsRef = useRef<PinnedPdfRegion[]>([]);
  pinnedRegionsRef.current = pinnedRegions;
  const locateRefTokenRef = useRef<number>(0);
  useEffect(() => () => {
    locateRefTokenRef.current++;
    for (const item of pinnedRegionsRef.current) {
      URL.revokeObjectURL(item.imageUrl);
    }
  }, []);
  // 记住最近一次划词的坐标快照：支持用户先点「翻译/解释」、再点「存入批注」时原地补建高亮块
  const lastSelectionSnapshotRef = useRef<PdfHighlightSelection | null>(null);
  // 当前 PDF 已抽取的页面干净文本缓存（pageNumber -> normalized academic text）
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());

  // 书签状态（书签/批注列表已并入侧栏 tab，见 sidebarMode）
  const [bookmarks, setBookmarks] = useState<Bookmark[]>(externalBookmarks ?? []);
  const [editingBookmarkId, setEditingBookmarkId] = useState<string | null>(null);
  const [editingBookmarkTitle, setEditingBookmarkTitle] = useState<string>('');

  const [toolbarWidth, setToolbarWidth] = useState(0);
  const isPreviewToolbar = toolbarVariant === 'preview';
  const showStudyShortcuts =
    !isPreviewToolbar && !isSmallViewport && toolbarWidth >= (isCoarsePointer ? 520 : 390);
  const [showMoreMenu, setShowMoreMenu] = useState<boolean>(false);
  const [showPaperGuideMenu, setShowPaperGuideMenu] = useState<boolean>(false);
  const [regionCaptureActive, setRegionCaptureActive] = useState<boolean>(false);
  // 「划选即入图」：划词或框选完成即送入当前导图 / 笔记（会话级，不持久化）
  const [autoExcerptActive, setAutoExcerptActive] = useState<boolean>(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const paperGuideMenuRef = useRef<HTMLDivElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const pageContainerRef = useRef<HTMLDivElement>(null);
  const lastViewportWidthRef = useRef(0);
  const captureResizeAnchorRef = useRef<(() => void) | null>(null);
  const zoomMenuRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const docLoadSeqRef = useRef(0);
  const outlineIdleHandleRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollToPageRef = useRef<(pageNum: number) => void>(() => {});
  const programmaticJumpRef = useRef<ProgrammaticJumpLock | null>(null);
  const programmaticJumpTokenRef = useRef(0);
  const jumpSettleRafRef = useRef<number | null>(null);
  const jumpSettleTimerRef = useRef<number | null>(null);
  const scrollIdleTimerRef = useRef<number | null>(null);
  const isScrollingRef = useRef(false);
  const searchTaskRef = useRef<{ id: number; cancelled: boolean } | null>(null);
  const searchIdleHandleRef = useRef<number | null>(null);
  const searchDebounceRef = useRef<number | null>(null);
  const cancelSearchDebounce = useCallback(() => {
    ++searchEpochRef.current;
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
  }, []);
  const searchResultsRef = useRef<PdfSearchHit[]>(searchResults);
  searchResultsRef.current = searchResults;
  const currentSearchIndexRef = useRef<number>(currentSearchIndex);
  currentSearchIndexRef.current = currentSearchIndex;
  const lastCommittedSearchQueryRef = useRef<string>('');
  
  // 面板会随大纲切换而卸载，尚未提交的文本只跟随本次阅读的文档。
  const annotationDocument = resourcePath ?? data ?? url;
  // 高亮持久化相关 refs
  const annotationSession = useMemo(() => ({
    highlightsSaveTimerRef: { current: null as number | null },
    highlightsLoadedRef: { current: false },
    lastSavedHighlightsRef: { current: '[]' },
    pendingSaveRef: { current: null as (() => Promise<void>) | null },
    queuedSnapshot: null as { json: string } | null,
    annotationRevisionRef: { current: null as string | null },
    saveQueue: Promise.resolve(),
    failedSave: null as { json: string; retry: () => void } | null,
    readFailed: false,
    commentDrafts: new Map<string, string>(),
    pendingComments: new Map<string, string>(),
    failedComments: new Map<string, string>(),
    readVersion: 0,
    currentHighlights: '[]',
    disposed: false,
  }), [annotationDocument]);
  const {
    highlightsSaveTimerRef, highlightsLoadedRef, lastSavedHighlightsRef,
    pendingSaveRef, annotationRevisionRef,
  } = annotationSession;
  // A → B → A can return before B loads. Only merge local additions from this session.
  const [highlightState, setHighlightState] = useState<{
    session: typeof annotationSession;
    initialHighlights: Highlight[] | undefined;
    value: Highlight[];
  }>({ session: annotationSession, initialHighlights, value: initialHighlights ?? [] });
  const storedHighlights = useMemo(() => highlightState.session === annotationSession &&
    highlightState.initialHighlights === initialHighlights
    ? highlightState.value
    : initialHighlights ?? [], [highlightState, initialHighlights, annotationSession]);
  const setHighlights = useCallback((update: React.SetStateAction<Highlight[]>) => {
    setHighlightState(previous => {
      const current = previous.session === annotationSession &&
        previous.initialHighlights === initialHighlights
        ? previous.value
        : initialHighlights ?? [];
      return {
        session: annotationSession,
        initialHighlights,
        value: typeof update === 'function' ? update(current) : update,
      };
    });
  }, [annotationSession, initialHighlights]);

  // Only the tool's hl-agent records store zero-based page indexes. Present
  // one-based pages throughout the reader and keep the raw rows for writes.
  const highlights = useMemo(() => storedHighlights.map(hl =>
    hl.id.startsWith('hl-agent-') ? { ...hl, pageIndex: hl.pageIndex + 1 } : hl
  ), [storedHighlights]);
  const currentHighlightsJson = useMemo(() => JSON.stringify(storedHighlights), [storedHighlights]);
  annotationSession.currentHighlights = currentHighlightsJson;
  const [annotationReadAttempt, retryAnnotationRead] = React.useReducer((n: number) => n + 1, 0);
  const failedSave = annotationSession.failedSave?.json === currentHighlightsJson ? annotationSession.failedSave : null;
  const [, refreshCommentStatus] = React.useReducer((value: number) => value + 1, 0);

  const scheduleIdle = useCallback((cb: () => void) => {
    if (typeof (window as any).requestIdleCallback === 'function') {
      return (window as any).requestIdleCallback(cb, { timeout: 200 });
    }
    return window.setTimeout(cb, 16);
  }, []);

  const cancelIdle = useCallback((id: number) => {
    if (typeof (window as any).cancelIdleCallback === 'function') {
      (window as any).cancelIdleCallback(id);
    } else {
      window.clearTimeout(id);
    }
  }, []);

  const cancelOutlineResolution = useCallback(() => {
    if (outlineIdleHandleRef.current !== null) {
      cancelIdle(outlineIdleHandleRef.current);
      outlineIdleHandleRef.current = null;
    }
  }, [cancelIdle]);

  const releaseProgrammaticJumpLock = useCallback(() => {
    programmaticJumpRef.current = null;
    if (jumpSettleRafRef.current !== null) {
      cancelAnimationFrame(jumpSettleRafRef.current);
      jumpSettleRafRef.current = null;
    }
    if (jumpSettleTimerRef.current !== null) {
      window.clearTimeout(jumpSettleTimerRef.current);
      jumpSettleTimerRef.current = null;
    }
  }, []);

  // Cleanup PDFDocumentProxy and pending idle/jump handles on unmount
  useEffect(() => {
    return () => {
      docLoadSeqRef.current += 1;
      cancelOutlineResolution();
      releaseProgrammaticJumpLock();
      if (searchTaskRef.current) {
        searchTaskRef.current.cancelled = true;
      }
      if (searchIdleHandleRef.current !== null) {
        cancelIdle(searchIdleHandleRef.current);
        searchIdleHandleRef.current = null;
      }
      if (pdfDocRef.current) {
        pdfDocRef.current.destroy();
        pdfDocRef.current = null;
      }
    };
  }, [cancelIdle, cancelOutlineResolution, releaseProgrammaticJumpLock]);

  // Observe the reader itself; a split panel can be narrow even on a wide desktop.
  // Debounced so CSS tiling/split transitions do not trigger per-frame viewer re-renders.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (el.clientWidth > 0) {
      setToolbarWidth(el.clientWidth);
    }
    return observeDebouncedResize(
      el,
      ([entry]) => {
        if (entry) setToolbarWidth(entry.contentRect.width);
      },
      PDF_RESIZE_DEBOUNCE_MS,
    );
  }, [data, url]);

  // 点击外部关闭"更多"菜单 / "AI 论文导读"菜单
  useEffect(() => {
    if (!showMoreMenu && !showPaperGuideMenu) return;
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showMoreMenu && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setShowMoreMenu(false);
      }
      if (
        showPaperGuideMenu &&
        paperGuideMenuRef.current &&
        !paperGuideMenuRef.current.contains(target)
      ) {
        setShowPaperGuideMenu(false);
      }
    };
    const timer = window.setTimeout(() => document.addEventListener('click', handleClick), 10);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('click', handleClick);
    };
  }, [showMoreMenu, showPaperGuideMenu]);

  // 稳定的文件源 - 使用 useMemo 确保引用稳定
  // ★ 2026-07-08（审计 M1）：pdf.js 会把 Uint8Array transfer 给 worker（detach 原 buffer）。
  // 必须传副本，否则父组件持有的 data 首次装载后即失效，重试/重挂载必然报 detached buffer。
  // documentRetryKey 加入依赖：重试时基于（未被 detach 的）原 data 重新切副本。
  const file = useMemo(() => {
    if (data && data.byteLength > 0) {
      return { data: data.slice() };
    }
    if (url) {
      return url;
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 每次新资源或重试都需要重新克隆已转交 worker 的 data
  }, [data, url, resourcePath, documentRetryKey]);

  // ★ 2026-07-08（审计 M3）：文档源变化时重置阅读状态，
  // 避免同一挂载实例切换 PDF 后残留旧页码/跳过初始滚动。
  // （initialScrollDoneRef 在此声明，供下方初始滚动 effect 使用）
  const initialScrollDoneRef = useRef(false);
  // The same URL can belong to another resource or a fresh retry. Bind all
  // PDF.js callbacks (including react-pdf's cached link handler) to one load.
  const loadKeyRef = useRef(0);
  const fileSourceKey = useMemo(() => ({
    file, resourcePath, documentRetryKey, key: loadKeyRef.current + 1, active: true,
  }), [file, resourcePath, documentRetryKey]);
  const resizeAnchorRef = useRef<{ source: typeof fileSourceKey; index: number; fraction: number } | null>(null);
  const hiddenPageRef = useRef<{ page: number; center: ReadingPosition['center'] } | null>(null);
  const prevFileSourceKeyRef = useRef(fileSourceKey);
  const replacedDocumentRef = useRef(false);
  const switchingDocument = prevFileSourceKeyRef.current !== fileSourceKey;
  useLayoutEffect(() => {
    loadKeyRef.current = fileSourceKey.key;
    fileSourceKey.active = true;
    return () => {
      fileSourceKey.active = false;
      cancelSearchDebounce();
      previousQueryRef.current = null;
      replayQueryRef.current = null;
      interruptReadingJump();
    };
  }, [fileSourceKey, cancelSearchDebounce, interruptReadingJump]);

  // Reset before a cached document can report success from its first effect.
  useLayoutEffect(() => {
    if (prevFileSourceKeyRef.current === fileSourceKey) return;
    prevFileSourceKeyRef.current = fileSourceKey;
    replacedDocumentRef.current = true;
    setLibraryHit(null);
    pdfDocRef.current = null;
    resizeAnchorRef.current = null;
    hiddenPageRef.current = null;
    docLoadSeqRef.current += 1;
    cancelOutlineResolution();
    releaseProgrammaticJumpLock();
    setIsScannedNoTextPdf(false);
    setScannedBannerDismissed(false);
    setOcrStartFailed(false);
    setHighlightToolActive(false);
    if (searchTaskRef.current) {
      searchTaskRef.current.cancelled = true;
    }
    if (searchIdleHandleRef.current !== null) {
      cancelIdle(searchIdleHandleRef.current);
      searchIdleHandleRef.current = null;
    }
    lastCommittedSearchQueryRef.current = '';
    selectedMatchRef.current = undefined;
    searchResultsRef.current = [];
    setShowMatches(false);
    setSearchResults([]);
    setSearchRangesByPage(new Map());
    currentSearchIndexRef.current = 0;
    setSearchPosition({ index: 0 });
    setIsSearching(false);
    setSearchProgress(null);
    setSearchQuery('');
    setShowSearch(false);
    setPageInputValue(null);
    setPageJumpError(null);
    setSelectionTranslation(null);
    setEditingBookmarkId(null);
    setBookmarks(externalBookmarks ?? []);
    setFocusedHighlightId(null);
    setAgentFocusPage(null);
    setOcrCommand(null);
    setOutlineTip(null);
    setShowMoreMenu(false);
    setShowZoomMenu(false);
    if (zoomCommitTimerRef.current !== null) window.clearTimeout(zoomCommitTimerRef.current);
    pendingScaleRef.current = null;
    setPendingScale(null);
    initialScrollDoneRef.current = false;
    setNumPages(0);
    if (pageContainerRef.current) {
      pageContainerRef.current.scrollLeft = 0;
      pageContainerRef.current.scrollTop = 0;
    }
    setCurrentPage((initialPage ?? 0) + 1);
    setIsLoading(true);
    setLoadProgress(null);
    setLoadError(null);
    setLoadErrorHint(null);
    // 新文档：重置尺寸/旋转缓存 / 大纲 / 搜索高亮 / 密码状态
    pageRatiosRef.current.clear();
    pageRotationsRef.current.clear();
    setBasePageSize(null);
    setOutline(null);
    setOutlinePages(new Map());
    setPasswordState('none');
    passwordCallbackRef.current = null;
    setRegionCaptureActive(false);
    setShowPaperGuideMenu(false);
    setShowHighlightMenu(false);
    setPendingHighlight(null);
    setActiveHighlightId(null);
    setActiveHighlightAnchor(null);
    locateRefTokenRef.current++;
    setIsLocatingRef(false);
    jumpHistoryRef.current = EMPTY_JUMP_HISTORY;
    setJumpHistory(EMPTY_JUMP_HISTORY);
    setEditingHighlightNoteId(null);
    lastSelectionSnapshotRef.current = null;
    pageTextCacheRef.current.clear();
    setRefPreviewCard(null);
    columnZoomBaselineRef.current = null;
    setPinnedRegions((prev) => {
      for (const item of prev) {
        URL.revokeObjectURL(item.imageUrl);
      }
      return [];
    });
  }, [fileSourceKey, initialPage, externalBookmarks, cancelIdle, cancelOutlineResolution, releaseProgrammaticJumpLock]);

  // Refs for callbacks
  const numPagesRef = useRef(numPages);
  const onPageChangeRef = useRef(onPageChange);
  const currentPageRef = useRef(currentPage);
  const viewModeRef = useRef(viewMode);
  const coverOffsetRef = useRef(coverOffset);

  useEffect(() => {
    numPagesRef.current = numPages;
    onPageChangeRef.current = onPageChange;
    currentPageRef.current = currentPage;
    viewModeRef.current = viewMode;
    coverOffsetRef.current = coverOffset;
  });

  // ========== 每文档视图状态持久化（zoom / fitMode / viewMode / 封面偏移） ==========
  // 窄屏/触屏会把双页自动收回单页（见下方效果），该自动降级不覆盖持久化的
  // 双页偏好：payload 里的 viewMode 只跟随「双页入口可用时」的用户选择。
  const viewModeForPersistRef = useRef<ViewMode>(
    persistedViewStateRef.current?.viewMode ?? viewMode
  );
  const lastSavedViewStateRef = useRef<string | null>(null);
  // 同一挂载实例切换文档（resourcePath 变化）：重新加载新文档的视图状态
  const prevResourcePathRef = useRef(effectiveViewStateKey);
  const switchingViewKey = prevResourcePathRef.current !== effectiveViewStateKey;
  useLayoutEffect(() => {
    if (prevResourcePathRef.current === effectiveViewStateKey) return;
    prevResourcePathRef.current = effectiveViewStateKey;
    lastSavedViewStateRef.current = null;
    const next = loadPdfViewState(effectiveViewStateKey);
    persistedViewStateRef.current = next;
    // 没有独立偏好的新文档继承当前倍率。已有偏好必须在旧 fit 模式下一次计算之前一并加载。
    if (next.zoomMode) {
      const nextZoom = resolveDocumentZoom(next);
      setZoomMode(nextZoom.mode);
      setScale(nextZoom.scale);
    }
    if (next.viewMode) {
      setViewMode(next.viewMode);
      viewModeForPersistRef.current = next.viewMode;
    }
    setCoverOffset(next.coverOffset ?? false);
    if (typeof next.trimMargins === 'boolean') {
      setTrimMargins(next.trimMargins);
    }
    setCurrentPage(initialPage !== undefined ? initialPage + 1 : next.page ?? 1);
  }, [effectiveViewStateKey, initialPage, resolveDocumentZoom]);

  // 视图状态变化即落盘（scale 仅在 custom 模式持久化，fit 模式随窗口重算不算变化）。
  // 首次运行只建立基线，避免每次打开文档都把默认值写进 localStorage。
  useEffect(() => {
    if (!effectiveViewStateKey || switchingDocument || switchingViewKey) return;
    const dualAvailable = !isSmallViewport && !isCoarsePointer;
    if (dualAvailable) viewModeForPersistRef.current = viewMode;
    const payload: PdfViewState = {
      zoomMode,
      ...(zoomMode === 'custom' ? { scale } : {}),
      viewMode: viewModeForPersistRef.current,
      coverOffset,
      trimMargins,
      ...(currentPage > 1 ? { page: currentPage } : {}),
    };
    const json = JSON.stringify(payload);
    if (lastSavedViewStateRef.current === null) {
      lastSavedViewStateRef.current = json;
      return;
    }
    if (json === lastSavedViewStateRef.current) return;
    lastSavedViewStateRef.current = json;
    savePdfViewState(effectiveViewStateKey, payload);
  }, [effectiveViewStateKey, switchingDocument, switchingViewKey, zoomMode, scale, viewMode, coverOffset, trimMargins, currentPage, isSmallViewport, isCoarsePointer]);

  // ACR 4.0（A7）：agent/引用 gotoPage 跳页成功后给目标页一次高亮渐隐演出。
  // 只动 opacity；prefers-reduced-motion 下 CSS 关闭动画、走静态短高亮（定时移除）。
  const [agentFocusPage, setAgentFocusPage] = useState<number | null>(null);
  const agentFocusTimerRef = useRef<number | null>(null);
  const flashAgentFocusPage = useCallback((pageNum: number) => {
    if (agentFocusTimerRef.current !== null) {
      window.clearTimeout(agentFocusTimerRef.current);
    }
    // 先清空、下一帧再置位：同页重复跳页也能重新触发 CSS 动画
    setAgentFocusPage(null);
    requestAnimationFrame(() => { if (fileSourceKey.active) setAgentFocusPage(pageNum); });
    agentFocusTimerRef.current = window.setTimeout(() => {
      setAgentFocusPage(null);
      agentFocusTimerRef.current = null;
    }, 1200);
  }, [fileSourceKey]);
  useEffect(() => () => {
    if (agentFocusTimerRef.current !== null) {
      window.clearTimeout(agentFocusTimerRef.current);
    }
  }, []);

  // 监听容器尺寸
  // ★ 移动端审计：不再写死 -48/-32（视口 padding 在 ≤640 收窄为 8px，
  // 固定扣减在 360px 屏浪费 32px 正文宽度），改读 computed padding。
  //
  // ★ SOTA03 P0 fix：平铺切换期间 ResizeObserver 在 CSS 过渡中同步连射，
  // 139 页 PDF 触发多轮全量重渲染，导致工作台冻结 ≥3.5 分钟。
  // 修复：ResizeObserver 回调经 PDF_RESIZE_DEBOUNCE_MS（120ms）防抖后才更新
  // containerWidth，仅最终稳定尺寸触发一次页面重渲染级联。
  // 初始挂载的 updateSize() 仍直接调用（冷启动时容器不在 CSS 过渡中）。
  useEffect(() => {
    const container = pageContainerRef.current;
    if (!container) return;

    const updateSize = () => {
      const styles = window.getComputedStyle(container);
      const padX =
        (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0);
      const padY =
        (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0);
      const fullWidth = container.clientWidth;
      setViewportFullWidth((prev) => (fullWidth > 0 ? fullWidth : prev));
      const width = fullWidth - padX;
      if (width > 0 && width !== lastViewportWidthRef.current) {
        if (lastViewportWidthRef.current > 0) captureResizeAnchorRef.current?.();
        lastViewportWidthRef.current = width;
        setContainerWidth(width);
      }
      const height = container.clientHeight - padY;
      if (height > 0) {
        setContainerHeight(height);
      }
      // 隐藏的阅读器首次恢复尺寸时才可跳页。若在防抖回调前已定位到引文或搜索结果，
      // 该页已可用，不能再用页首覆盖更精确的位置。
      if (width <= 0 || height <= 0) return;
      // A kept-alive text layer may become visible without adding any new marks.
      if (pendingCenterRef.current) syncPendingMarkRef.current?.();
      const pending = programmaticJumpRef.current;
      if (pending?.waitingForViewport && !pending.alignedToMatch) {
        releaseProgrammaticJumpLock();
        scrollToPageRef.current(pending.targetPage);
      }
    };

    // 初始尺寸同步计算（此时不存在 CSS 过渡，不需防抖）
    updateSize();

    // ResizeObserver 回调防抖：批合 CSS 过渡期间的连续触发，
    // 仅在尺寸稳定后调用 updateSize()，避免多轮全量页面重渲染。
    return observeDebouncedResize(container, () => updateSize(), PDF_RESIZE_DEBOUNCE_MS);
  }, [releaseProgrammaticJumpLock]);

  // 点击外部关闭缩放菜单
  useEffect(() => {
    if (!showZoomMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (zoomMenuRef.current && !zoomMenuRef.current.contains(e.target as Node)) {
        setShowZoomMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showZoomMenu]);

  // 文档加载成功
  const handleDocumentLoadSuccess = useCallback(({ numPages: pages }: { numPages: number }) => {
    setNumPages(pages);
    // ★ 2026-07-08（审计 M3）：页码 clamp 到有效范围（initialPage 可能越界，
    // 否则工具栏显示 "101 / 10" 且持久化进度被污染）
    setCurrentPage((prev) => Math.max(1, Math.min(prev, pages)));
    setIsLoading(false);
    setLoadProgress(null);
    setLoadError(null);
    onDocumentLoad?.(pages);
  }, [onDocumentLoad]);

  // 获取 PDF 文档对象用于目录和搜索
  const handleDocumentLoadSuccessWithDoc = useCallback((pdf: PDFDocumentProxy) => {
    pdfDocRef.current = pdf;
    const loadSeq = ++docLoadSeqRef.current;
    cancelOutlineResolution();
    setIsScannedNoTextPdf(false);
    setScannedBannerDismissed(false);
    setOcrStartFailed(false);

    const isStaleDoc = () => pdfDocRef.current !== pdf || docLoadSeqRef.current !== loadSeq;

    // 抽样探测前 3 页是否存在原生文字层，及时向用户暴露「扫描件 / 无文字层」真实状态
    const sampleCount = Math.min(pdf.numPages, 3);
    void (async () => {
      try {
        let charCount = 0;
        for (let p = 1; p <= sampleCount; p++) {
          if (isStaleDoc()) return;
          const page = await pdf.getPage(p);
          if (isStaleDoc()) return;
          const content = await page.getTextContent();
          const items = content.items as Array<{ str?: string }>;
          for (const item of items) {
            if (item.str) charCount += item.str.replace(/\s+/g, '').length;
            if (charCount >= 8) break;
          }
          if (charCount >= 8) break;
        }
        if (!isStaleDoc()) {
          setIsScannedNoTextPdf(sampleCount > 0 && charCount === 0);
        }
      } catch {
        // 探测失败不误报扫描件
      }
    })();

    // 首页基准尺寸（scale=1 的 viewport，含页面固有旋转），供 fit 模式与行高估算使用
    pdf.getPage(1).then((page) => {
      if (isStaleDoc()) return;
      if (typeof page.rotate === 'number') {
        pageRotationsRef.current.set(1, ((page.rotate % 360) + 360) % 360);
      }
      const viewport = page.getViewport({ scale: 1 });
      if (viewport.width > 0 && viewport.height > 0) {
        pageRatiosRef.current.set(1, viewport.height / viewport.width);
        setBasePageSize({ width: viewport.width, height: viewport.height });
      }
    }).catch(() => {
      // 忽略：fit 模式回退到 A4 估算
    });

    // 加载目录，但把海量条目的 destination/pageIndex 解析延后并按空闲分块让出，
    // 避免 100+ 节点目录在首屏加载或深页跳转时阻塞 PDF.js worker 渲染队列。
    // （点击目录项时 handleOutlineClick 本就支持按需即时解析 item.dest）
    pdf.getOutline().then((outlineItems) => {
      if (!outlineItems || outlineItems.length === 0 || isStaleDoc()) return;
      setOutline(outlineItems as OutlineItem[]);

      const flatEntries: Array<{ path: string; dest: OutlineItem['dest'] }> = [];
      const collect = (items: OutlineItem[], prefix: string) => {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const path = prefix ? `${prefix}.${i}` : `${i}`;
          if (item.dest) {
            flatEntries.push({ path, dest: item.dest });
          }
          if (item.items && item.items.length > 0) {
            collect(item.items, path);
          }
        }
      };
      collect(outlineItems as OutlineItem[], '');
      if (flatEntries.length === 0) return;

      const pageMap = new Map<string, number>();
      let cursor = 0;
      const CHUNK_SIZE = 8;

      const resolveNextChunk = () => {
        outlineIdleHandleRef.current = null;
        if (isStaleDoc()) return;
        // 若正处于深页跳转稳定期，把 worker 通道让给可见页渲染
        if (shouldSuppressScrollPageSync(programmaticJumpRef.current, performance.now())) {
          outlineIdleHandleRef.current = scheduleIdle(resolveNextChunk);
          return;
        }
        void (async () => {
          const end = Math.min(cursor + CHUNK_SIZE, flatEntries.length);
          for (; cursor < end; cursor++) {
            if (isStaleDoc()) return;
            const entry = flatEntries[cursor];
            try {
              let dest: unknown = entry.dest;
              if (typeof dest === 'string') {
                dest = await pdf.getDestination(dest);
              }
              if (isStaleDoc()) return;
              if (Array.isArray(dest) && dest[0] != null) {
                const pageIndex = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
                if (Number.isSafeInteger(pageIndex) && pageIndex >= 0 && pageIndex < pdf.numPages) {
                  pageMap.set(entry.path, pageIndex + 1);
                }
              }
            } catch {
              // 单个条目解析失败不影响其余条目
            }
          }
          if (isStaleDoc()) return;
          if (cursor < flatEntries.length) {
            outlineIdleHandleRef.current = scheduleIdle(resolveNextChunk);
          } else {
            setOutlinePages(new Map(pageMap));
          }
        })();
      };

      outlineIdleHandleRef.current = scheduleIdle(resolveNextChunk);
    }).catch(() => {
      // 忽略目录加载错误
    });
  }, [cancelOutlineResolution, scheduleIdle]);

  // 旋转页面（顺时针 / 逆时针）
  const handleRotate = useCallback(() => {
    setRotation(prev => (prev + 90) % 360);
  }, []);

  const handleRotateCcw = useCallback(() => {
    setRotation(prev => (prev + 270) % 360);
  }, []);

  // 全屏切换
  const handleToggleFullscreen = useCallback(() => {
    if (!containerRef.current) return;
    
    if (!isFullscreen) {
      if (containerRef.current.requestFullscreen) {
        containerRef.current.requestFullscreen();
      }
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen();
      }
    }
  }, [isFullscreen]);

  // 监听全屏状态变化
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  // 视图模式切换
  const handleToggleViewMode = useCallback(() => {
    setViewMode(prev => prev === 'single' ? 'dual' : 'single');
  }, []);

  // 窄屏/触屏隐藏双页入口的同时，把已处于双页的视图（如持久化默认值）收回单页，
  // 避免入口隐藏后用户被锁死在不可读的双页模式
  useEffect(() => {
    if ((isSmallViewport || isCoarsePointer) && viewMode === 'dual') {
      setViewMode('single');
    }
  }, [isSmallViewport, isCoarsePointer, viewMode]);

  // 暗色阅读模式切换（持久化为全局偏好）
  const handleToggleDarkReading = useCallback(() => {
    setIsDarkReading(prev => {
      const next = !prev;
      try {
        localStorage.setItem('pdf:darkReading', next ? '1' : '0');
      } catch {
        // localStorage 不可用时仅会话内生效
      }
      return next;
    });
  }, []);

  // 大纲跳转失败的轻提示（2.5s 自动消失）
  const showOutlineTip = useCallback((message: string) => {
    if (outlineTipTimerRef.current !== null) {
      window.clearTimeout(outlineTipTimerRef.current);
    }
    setOutlineTip(message);
    outlineTipTimerRef.current = window.setTimeout(() => {
      setOutlineTip(null);
      outlineTipTimerRef.current = null;
    }, 2500);
  }, []);

  useEffect(() => () => {
    if (outlineTipTimerRef.current !== null) {
      window.clearTimeout(outlineTipTimerRef.current);
    }
  }, []);

  // 目录导航（优先使用预解析的页码，失败时给用户轻提示而非仅 console）
  const handleOutlineClick = useCallback(async (item: OutlineItem, path: string) => {
    const pdf = pdfDocRef.current;
    if (!pdf) return;
    const request = ++outlineRequestRef.current;
    const isCurrent = () => fileSourceKey.active && pdfDocRef.current === pdf &&
      outlineRequestRef.current === request;
    try {
      let page = outlinePages.get(path);
      if (!page) {
        const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
        if (!isCurrent()) return;
        if (Array.isArray(dest) && dest[0] != null) {
          const index = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
          page = index + 1;
        }
      }
      if (!isCurrent()) return;
      if (!page || !Number.isSafeInteger(page) || page < 1 || page > pdf.numPages) {
        showOutlineTip(t('pdf:toolbar.outline_nav_failed'));
        return;
      }
      goToPageRef.current(page, { forceJump: true, label: item.title });
    } catch (err) {
      if (!isCurrent()) return;
      console.warn('Failed to navigate to outline item:', err);
      showOutlineTip(t('pdf:toolbar.outline_nav_failed'));
    }
  }, [fileSourceKey, outlinePages, showOutlineTip, t]);

  // 当前章节：所有已解析条目中，目标页 ≤ 当前页的最后一个（文档顺序）
  const activeOutlinePath = useMemo(() => {
    let best: string | null = null;
    let bestPage = -1;
    for (const [path, page] of outlinePages) {
      if (page <= currentPage && page >= bestPage) {
        best = path;
        bestPage = page;
      }
    }
    return best;
  }, [outlinePages, currentPage]);

  // 滚动降级渲染（可选设置）：滚动中把 isScrolling 接入 renderDpr，
  // 停止 250ms 后恢复高清渲染。未开启该设置时滚动中不触发任何重渲染。
  const scrollDprDowngradeEnabled = pdfSettings.enableScrollDprDowngrade;
  const setScrollingState = useCallback((value: boolean) => {
    if (isScrollingRef.current === value) return;
    isScrollingRef.current = value;
    if (value) {
      if (scrollDprDowngradeEnabled) {
        setIsScrolling(true);
      }
    } else {
      setIsScrolling(false);
    }
  }, [scrollDprDowngradeEnabled]);

  const fileIdForOcr = resourceIdFromDstuPath(resourcePath);
  usePdfProcessingProgress(Boolean(fileIdForOcr));
  const ocrStatus = usePdfProcessingStore(state => fileIdForOcr ? state.statusMap.get(fileIdForOcr) : undefined);
  const ocrStage = ocrStatus?.stage;
  const ocrReady = ocrStatus?.readyModes.includes('ocr');
  const ocrIssue = pdfProcessingIssueHint(t, ocrStatus);
  const [ocrCommand, setOcrCommand] = useState<'start' | 'cancel' | null>(null);
  const startingOcr = ocrCommand === 'start';
  const processing = !!ocrStage && ocrStage !== 'pending' && !TERMINAL_STAGES.has(ocrStage);
  const ocrBusy = startingOcr || processing;

  // A standalone reader can miss all earlier events. Read the persisted status
  // on open and keep a fallback while a job is active in case events are lost.
  useEffect(() => {
    if (fileIdForOcr) void refreshPdfProcessingStatus(fileIdForOcr, () => fileSourceKey.active);
  }, [fileIdForOcr, fileSourceKey]);
  useEffect(() => {
    if (!fileIdForOcr || !processing) return;
    let disposed = false;
    let timer: number;
    const poll = async () => {
      await refreshPdfProcessingStatus(fileIdForOcr, () => !disposed);
      if (!disposed) timer = window.setTimeout(poll, 3000);
    };
    timer = window.setTimeout(poll, 3000);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [fileIdForOcr, processing]);

  const [ocrCache, setOcrCache] = useState<{ path: string; pages: ReadonlyMap<number, string> }>();
  const ocrPages = ocrCache?.path === resourcePath ? ocrCache?.pages : undefined;
  useEffect(() => {
    if (!resourcePath) return;
    let disposed = false;
    void dstu.get(resourcePath).then(result => {
      if (!disposed && result.ok) {
        setOcrCache({ path: resourcePath, pages: readPdfOcrText(result.value.metadata?.ocrPagesJson) });
      }
    });
    return () => { disposed = true; };
  }, [resourcePath, ocrReady, ocrStage]);

  const runDocumentOcr = useCallback(async (resume = false) => {
    setShowMoreMenu(false);
    if (!fileIdForOcr) {
      showGlobalNotification('warning', t('pdf:toolbar.ocr_requires_library'));
      return;
    }
    if (ocrCommand || (processing && !resume)) return;
    const store = usePdfProcessingStore.getState();
    const previous = store.get(fileIdForOcr);
    const pending: PdfProcessingStatus = {
      stage: 'pending', percent: 0, mediaType: 'pdf',
      readyModes: previous?.readyModes ?? [], totalPages: previous?.totalPages,
    };
    // Older hosts can leave an active stage behind. An explicit resume from
    // More can start it again without resetting the progress of a running job.
    if (!processing) store.setFullStatus(fileIdForOcr, pending);
    setScannedBannerDismissed(false);
    setOcrStartFailed(false);
    setOcrCommand('start');
    try {
      if (previous?.stage === 'cancelled' || previous?.stage === 'completed_with_issues' || previous?.stage === 'error') {
        await retryPdfProcessing(fileIdForOcr);
      } else {
        await startPdfProcessing(fileIdForOcr);
      }
      if (store.get(fileIdForOcr) === pending) {
        store.update(fileIdForOcr, { stage: 'ocr_processing' });
      }
      if (fileSourceKey.active) void refreshPdfProcessingStatus(fileIdForOcr, () => fileSourceKey.active);
    } catch {
      if (store.get(fileIdForOcr) === pending) {
        if (previous) store.setFullStatus(fileIdForOcr, previous);
        else store.remove(fileIdForOcr);
        if (fileSourceKey.active) setOcrStartFailed(true);
      } else if (resume && fileSourceKey.active && store.get(fileIdForOcr) === previous) {
        setOcrStartFailed(true);
      }
    } finally {
      if (fileSourceKey.active) setOcrCommand(null);
    }
  }, [fileIdForOcr, fileSourceKey, processing, ocrCommand, t]);

  const cancelDocumentOcr = useCallback(async () => {
    if (!fileIdForOcr || !processing || ocrCommand) return;
    setOcrCommand('cancel');
    const current = () => fileSourceKey.active;
    try {
      const cancelled = await cancelPdfProcessing(fileIdForOcr);
      // A job can finish before the click reaches the host. Read its actual
      // result, and only fall back to cancellation when the host confirmed it.
      await refreshPdfProcessingStatus(fileIdForOcr, current, cancelled ? { stage: 'cancelled' } : undefined);
      const status = usePdfProcessingStore.getState().get(fileIdForOcr);
      if (!cancelled && current() && status && !TERMINAL_STAGES.has(status.stage)) {
        showGlobalNotification('warning', t('pdf:toolbar.cancel_processing_failed'));
      }
    } catch {
      await refreshPdfProcessingStatus(fileIdForOcr, current);
      if (current()) showGlobalNotification('warning', t('pdf:toolbar.cancel_processing_failed'));
    } finally {
      if (current()) setOcrCommand(null);
    }
  }, [fileIdForOcr, fileSourceKey, processing, ocrCommand, t]);

  const abortSearchTask = useCallback(() => {
    cancelSearchDebounce();
    if (searchTaskRef.current) {
      searchTaskRef.current.cancelled = true;
    }
    if (searchIdleHandleRef.current !== null) {
      cancelIdle(searchIdleHandleRef.current);
      searchIdleHandleRef.current = null;
    }
  }, [cancelIdle, cancelSearchDebounce]);

  const clearSearchResults = useCallback(() => {
    abortSearchTask();
    interruptReadingJump();
    lastCommittedSearchQueryRef.current = '';
    selectedMatchRef.current = undefined;
    searchResultsRef.current = [];
    setShowMatches(false);
    setSearchResults([]);
    setSearchRangesByPage(new Map());
    currentSearchIndexRef.current = 0;
    setSearchPosition({ index: 0 });
    setIsSearching(false);
    setSearchProgress(null);
  }, [abortSearchTask, interruptReadingJump]);

  // 切课会卸载整个窗口。只在离开可见视图时测量并保存页内位置，
  // 不在滚动热路径读布局。无资源路径的临时预览不能按同名文件共享位置。
  const isWindowActive = React.useContext(PdfWindowActiveContext);
  useLayoutEffect(() => {
    if (!isWindowActive) return;
    hiddenPageRef.current = null;
    const rememberPosition = () => {
      const viewport = pageContainerRef.current;
      if (!viewport || !initialScrollDoneRef.current || !numPagesRef.current) return;
      const page = currentPageRef.current;
      const center = captureReadingCenter(viewport, page);
      hiddenPageRef.current = { page, center };
      if (resourcePath && center && !pendingRestoreRef.current) {
        savePdfViewState(resourcePath, { ...loadPdfViewState(resourcePath), page, center });
      }
    };
    window.addEventListener('pagehide', rememberPosition);
    return () => {
      window.removeEventListener('pagehide', rememberPosition);
      rememberPosition();
    };
  }, [fileSourceKey, isWindowActive, resourcePath]);

  // 先同步读写 ref，保证按住快捷键时，后一次看到的是上一跳的目的地。
  const capturePosition = useCallback((): ReadingPosition => {
    const page = currentPageRef.current;
    const pending = pendingRestoreRef.current ?? replayQueryRef.current;
    if (pending?.page === page && pending.position) return pending.position;
    const viewport = pageContainerRef.current;
    const selected = selectedMatchRef.current;
    const hidden = hiddenPageRef.current;
    const center = viewport && !pendingCenterRef.current
      ? captureReadingCenter(viewport, page) ?? (hidden?.page === page ? hidden.center : undefined)
      : undefined;
    return {
      mode: zoomModeRef.current,
      scale: pendingScaleRef.current ?? scaleRef.current,
      center,
      match: selected && searchResultsRef.current[selected.index]?.pageIndex === page ? selected : undefined,
    };
  }, []);

  // 其他入口夺回导航权时，一并作废尚未执行的去抖回放和未发布的扫描。
  // 已发布的普通检索仍可继续补齐结果，不再自动定位。
  const cancelPendingSearchJump = useCallback(() => {
    if (replayQueryRef.current || searchDebounceRef.current !== null || !searchResultsRef.current.length) {
      abortSearchTask();
      setIsSearching(false);
      setSearchProgress(null);
    }
    previousQueryRef.current = null;
    replayQueryRef.current = null;
  }, [abortSearchTask]);

  const beginReadingJump = useCallback((page: number) => {
    const viewport = pageContainerRef.current;
    const cue = viewport?.querySelector('.ds-reading-cue') ?? viewport?.querySelector('.ds-search-mark--current');
    const origin = page === currentPageRef.current ? cue?.getBoundingClientRect() : undefined;
    interruptReadingJump();
    cancelPendingSearchJump();
    startRectRef.current = origin;
  }, [cancelPendingSearchJump, interruptReadingJump]);

  const updateHistory = useCallback((next: ReadingJumpHistoryState) => {
    jumpHistoryRef.current = next;
    setJumpHistory(next);
  }, []);

  const navigateToSearchResult = useCallback((index: number) => {
    const result = searchResultsRef.current[index];
    if (!result) return;
    ++outlineRequestRef.current;
    const from = currentPageRef.current;
    const prior = previousQueryRef.current;
    const position = prior?.page === from && prior.position ? prior.position : capturePosition();
    const page = result.pageIndex;
    const query = lastCommittedSearchQueryRef.current;
    if (page !== from || (position.match && (position.match.index !== index || position.match.query !== query))) {
      updateHistory(recordReadingJump(jumpHistoryRef.current, from, page, {
        force: true, withinPage: true, position,
      }));
    }
    beginReadingJump(page);
    // 首次检索也可能从同一页的手动视野离开。仅在文字层确认确实滚动时写入。
    if (page === from && position.center && !position.match) {
      unmarkedOriginRef.current = { page, position };
    }
    pendingCenterRef.current = true;
    selectedMatchRef.current = { query, index, ordinal: result.matchIndex };
    currentSearchIndexRef.current = index;
    setSearchPosition({ index });
    if (page !== from) {
      currentPageRef.current = page;
      setCurrentPage(page);
      onPageChangeRef.current?.(page - 1);
    }
    // 同页只移动到下一处命中。先滚到页首会使表格和正文短暂消失。
    if (page !== from || !pageContainerRef.current?.querySelector(`.ds-pdf__page-wrapper[data-page-number="${page}"]`)) {
      scrollToPageRef.current(page);
    }
  }, [beginReadingJump, capturePosition, updateHistory]);

  // 搜索功能（增量展示）
  // ★ 页内匹配逻辑抽到 ../pdfSearch（保留 item 边界拼接语义，见该模块注释）。
  // ★ 增量发布：每扫完一个分块（chunkSize=8）即发布已有命中；进度经 createSearchProgressThrottle
  //   节流，且按页缓存 customTextRenderer（WeakMap），已挂载页不会因后续分块或 Next/Prev 重建 TextLayer。
  const handleSearch = useCallback(() => {
    const query = searchQuery.trim().toLowerCase();
    const replay = replayQueryRef.current;
    if (replay) abortSearchTask();
    else clearSearchResults();
    const doc = pdfDocRef.current;
    const totalPages = doc?.numPages || numPages;
    if (!doc || !query || totalPages <= 0) return;

    const task = { id: Date.now(), cancelled: false };
    searchTaskRef.current = task;
    lastCommittedSearchQueryRef.current = query;
    setIsSearching(true);
    setSearchProgress({ scanned: 0, total: totalPages });

    const results: PdfSearchHit[] = [];
    const rangesByPage: SearchRangesByPage = new Map();
    let pageIndex = 1;
    let publishedCount = 0;
    let jumpedToFirst = false;
    const chunkSize = 8;
    const progressThrottle = createSearchProgressThrottle((progress) => {
      if (!task.cancelled && searchTaskRef.current === task) {
        setSearchProgress(progress);
      }
    }, 2);

    const finishSearch = () => {
      if (searchTaskRef.current === task) {
        if (replay === replayQueryRef.current) replayQueryRef.current = null;
        setIsSearching(false);
        setSearchProgress(null);
      }
    };

    const publishPartial = (reportProgress: boolean) => {
      if (reportProgress) {
        progressThrottle.report({ scanned: Math.min(pageIndex - 1, totalPages), total: totalPages });
      }
      if (results.length === publishedCount) return;
      publishedCount = results.length;
      const snapshot = results.slice();
      searchResultsRef.current = snapshot;
      setSearchResults(snapshot);
      setSearchRangesByPage(new Map(rangesByPage));
      // 切回旧检索时等待原页与命中序号，不能被分块扫描的第一条结果带走。
      const wanted = replay?.position?.match;
      if (replay && wanted) {
        if (replay !== replayQueryRef.current || wanted.query !== query) return;
        const index = snapshot.findIndex(hit => hit.pageIndex === replay.page && hit.matchIndex === wanted.ordinal);
        if (index < 0) return;
        replayQueryRef.current = null;
        selectedMatchRef.current = { ...wanted, index };
        pendingCenterRef.current = true;
        currentSearchIndexRef.current = index;
        setSearchPosition({ index, exact: !!replay.position?.center });
        return;
      }
      if (!jumpedToFirst && snapshot.length > 0) {
        jumpedToFirst = true;
        navigateToSearchResult(0);
      }
    };

    const runChunk = async () => {
      if (task.cancelled || pdfDocRef.current !== doc) {
        finishSearch();
        return;
      }
      const end = Math.min(pageIndex + chunkSize - 1, totalPages);

      try {
        for (; pageIndex <= end; pageIndex++) {
          if (task.cancelled || pdfDocRef.current !== doc) {
            finishSearch();
            return;
          }
          try {
            const page = await doc.getPage(pageIndex);
            if (task.cancelled || pdfDocRef.current !== doc) {
              finishSearch();
              return;
            }
            const textContent = await page.getTextContent();
            const items = textContent.items as Array<{ str?: string; hasEOL?: boolean }>;
            const cachedOcr = ocrPages?.get(pageIndex);
            const useOcr = Boolean(cachedOcr) && !items.some(item => item.str?.trim());
            const { matchCount, itemRanges, text, offsets } = collectPageSearchMatches(
              useOcr ? [{ str: cachedOcr }] : items, query,
            );
            if (matchCount > 0) {
              if (!useOcr && matchCount <= 120) {
                // 单页命中过多（如搜索单字母 "a"）时限制 DOM <mark> 上限，避免高倍缩放下成千上万节点卡死主线程
                rangesByPage.set(pageIndex, itemRanges);
              }
              for (let ordinal = 0; ordinal < matchCount; ordinal++) {
                results.push({ pageIndex, matchIndex: ordinal, text, offset: offsets[ordinal] });
              }
            }
          } catch (pageErr) {
            // 单页取字失败跳过该页，不阻塞整本 PDF 扫描收尾
            console.warn(`[EnhancedPdfViewer] Search skipped page ${pageIndex}:`, pageErr);
          }
        }
      } catch (err) {
        if (!task.cancelled) {
          console.error('Search failed:', err);
          progressThrottle.flush();
          finishSearch();
        }
        return;
      }

      if (task.cancelled || pdfDocRef.current !== doc) {
        finishSearch();
        return;
      }

      if (pageIndex <= totalPages) {
        publishPartial(true);
        searchIdleHandleRef.current = scheduleIdle(() => {
          void runChunk();
        });
        return;
      }

      publishPartial(false);
      finishSearch();
    };

    void runChunk();
  }, [abortSearchTask, clearSearchResults, navigateToSearchResult, numPages, ocrPages, scheduleIdle, searchQuery]);

  useEffect(() => {
    if (!showSearch) return;
    if (searchDebounceRef.current) {
      window.clearTimeout(searchDebounceRef.current);
    }
    const trimmedQuery = searchQuery.trim();
    if (!trimmedQuery) return;
    const isSingleAsciiChar = trimmedQuery.length === 1 && trimmedQuery.charCodeAt(0) < 128;
    const epoch = searchEpochRef.current;
    const replay = replayQueryRef.current;
    searchDebounceRef.current = window.setTimeout(() => {
      if (epoch !== searchEpochRef.current || replay !== replayQueryRef.current) return;
      searchDebounceRef.current = null;
      handleSearch();
    }, isSingleAsciiChar ? 500 : 250);
    return () => {
      if (searchDebounceRef.current) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
    };
  }, [handleSearch, searchQuery, showSearch, replaySequence]);

  // 搜索导航（单步原子推进，防连点/陈旧闭包跳步）
  const stepSearchResult = useCallback((delta: 1 | -1) => {
    const results = searchResultsRef.current;
    if (results.length === 0) return;
    setShowMatches(false);
    navigateToSearchResult(stepSearchMatchIndex(currentSearchIndexRef.current, results.length, delta));
  }, [navigateToSearchResult]);

  const handlePrevSearchResult = useCallback(() => {
    stepSearchResult(-1);
  }, [stepSearchResult]);

  const handleNextSearchResult = useCallback(() => {
    stepSearchResult(1);
  }, [stepSearchResult]);

  const handleCloseSearch = useCallback(() => {
    replayQueryRef.current = null;
    previousQueryRef.current = null;
    clearSearchResults();
    setShowSearch(false);
    setSearchQuery('');
    containerRef.current?.focus({ preventScroll: true });
  }, [clearSearchResults]);

  const dismissSearch = useCallback(() => {
    if (!showMatches) {
      handleCloseSearch();
      return;
    }
    setShowMatches(false);
    searchInputRef.current?.focus({ preventScroll: true });
  }, [handleCloseSearch, showMatches]);

  // 页内搜索高亮：各页通过 WeakMap 缓存的 getPageSearchTextRenderer 稳定输出带 data-match-page/ordinal 的 <mark>，
  // 此处仅命令式切换 .ds-search-mark--current 并把当前命中居中到视口，点击 Next/Prev 零 TextLayer 重建。
  const searchHighlightActive = showSearch && searchRangesByPage.size > 0;
  const currentSearchMatch = showSearch
    ? selectedMatchRef.current ? searchResults[currentSearchIndex] : undefined
    : libraryHit ?? undefined;

  useEffect(() => {
    const viewport = pageContainerRef.current;
    if (!viewport) return;

    if (currentSearchMatch === undefined) {
      applyActiveSearchMarkInViewport(viewport, undefined);
      return;
    }

    const centerMark = (elRect: DOMRect, vpRect: DOMRect) => {
      // 虚拟列表先按页首对齐。文字层就绪后，页内命中才是滚动目标。
      // 留住页码锁，避免横屏短视口被后续测高拉回页首。
      const lock = programmaticJumpRef.current;
      if (lock?.targetPage === currentSearchMatch.pageIndex) lock.alignedToMatch = true;
      const top = Math.max(vpRect.top, searchInputRef.current?.closest('.ds-pdf__search-bar')
        ?.getBoundingClientRect().bottom ?? vpRect.top);
      const readingMargin = Math.max(8, (vpRect.bottom - top) * 0.2);
      const vertical = elRect.top < top + readingMargin || elRect.bottom > vpRect.bottom - readingMargin;
      const horizontal = elRect.left < vpRect.left || elRect.right > vpRect.right;
      const origin = unmarkedOriginRef.current;
      unmarkedOriginRef.current = null;
      if (!vertical && !horizontal) return;
      const before = { left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.scrollBy({
        top: vertical ? (elRect.top + elRect.bottom - top - vpRect.bottom) / 2 : 0,
        left: horizontal ? (elRect.left + elRect.right - vpRect.left - vpRect.right) / 2 : 0,
        behavior: 'instant',
      });
      if (origin && (before.top !== viewport.scrollTop || before.left !== viewport.scrollLeft)) {
        updateHistory(recordReadingJump(jumpHistoryRef.current, origin.page, origin.page, {
          force: true, withinPage: true, position: origin.position,
        }));
      }
    };

    const syncMark = () => {
      const activeEl = applyActiveSearchMarkInViewport(viewport, currentSearchMatch);
      if (!activeEl || !pendingCenterRef.current) return;
      const vpRect = viewport.getBoundingClientRect();
      const elRect = activeEl.getBoundingClientRect();
      if (!vpRect.width || !vpRect.height || !elRect.width || !elRect.height) return;
      pendingCenterRef.current = false;
      if (!searchPosition.exact) centerMark(elRect, vpRect);
      cancelCueRef.current = animateReadingMark(viewport, startRectRef.current, activeEl);
      startRectRef.current = undefined;
    };

    syncPendingMarkRef.current = syncMark;
    syncMark();
    // 缩放、滚出虚拟窗口再返回时 TextLayer 会重建。只补标色，不再抢滚动。
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver((changes) => {
      if (changes.some(change => Array.from(change.addedNodes).some(node =>
        node instanceof Element && (node.matches('mark.ds-search-mark') || node.querySelector('mark.ds-search-mark')),
      ))) syncMark();
    });
    observer?.observe(viewport, { childList: true, subtree: true });
    return () => {
      observer?.disconnect();
      syncPendingMarkRef.current = null;
    };
  }, [showSearch, currentSearchMatch, searchPosition, updateHistory]);

  // 打开侧栏抽屉时清除正文残余划词选区与浮层，避免气泡悬在抽屉上方
  useEffect(() => {
    if (sidebarMode === 'none') return;
    setShowHighlightMenu(false);
    window.getSelection()?.removeAllRanges();
  }, [sidebarMode]);

  // ★ 2026-07-08（移动端审计 D-4）：Android 系统返回键先关闭查看器内的浮层
  // （高亮菜单/更多菜单/缩放菜单/侧栏[目录·缩略图·书签·批注]/搜索栏），
  // 而不是直接退出视图。轻量菜单优先关闭（视觉上位于最上层）。
  // 仅在有浮层打开时注册；桌面端不触发 handleAndroidBack，无行为变化。
  useEffect(() => {
    const hasOverlay =
      showHighlightMenu || activeHighlightId !== null || refPreviewCard !== null ||
      showPaperGuideMenu || showMoreMenu || showZoomMenu ||
      sidebarMode !== 'none' || showSearch || highlightToolActive;
    if (!hasOverlay || regionCaptureActive) return;
    return registerVisibilityGuardedBackHandler(containerRef, () => {
      if (selectionTranslation) {
        setSelectionTranslation(null);
        return true;
      }
      if (refPreviewCard !== null) {
        setRefPreviewCard(null);
        return true;
      }
      if (showHighlightMenu) {
        setShowHighlightMenu(false);
        return true;
      }
      if (activeHighlightId !== null) {
        setActiveHighlightId(null);
        setActiveHighlightAnchor(null);
        return true;
      }
      if (showPaperGuideMenu) {
        setShowPaperGuideMenu(false);
        return true;
      }
      if (showMoreMenu) {
        setShowMoreMenu(false);
        return true;
      }
      if (showZoomMenu) {
        setShowZoomMenu(false);
        return true;
      }
      if (sidebarMode !== 'none') {
        setSidebarMode('none');
        return true;
      }
      if (showSearch) {
        dismissSearch();
        return true;
      }
      if (highlightToolActive) {
        setHighlightToolActive(false);
        return true;
      }
      return false;
    }, BACK_PRIORITY.overlay);
  }, [
    regionCaptureActive,
    showHighlightMenu,
    activeHighlightId,
    refPreviewCard,
    showPaperGuideMenu,
    showMoreMenu,
    showZoomMenu,
    sidebarMode,
    showSearch,
    highlightToolActive,
    selectionTranslation,
    dismissSearch,
  ]);

  // 文本选择处理（用于高亮批注 / 划词动作）
  const handleTextSelection = useCallback(() => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.toString().trim()) {
      setShowHighlightMenu(false);
      return;
    }

    const containerEl = containerRef.current;
    const anchorNode = selection.anchorNode;
    if (!containerEl || !anchorNode || !containerEl.contains(anchorNode)) {
      setShowHighlightMenu(false);
      return;
    }
    
    const rawText = selection.toString().trim();
    const text = normalizePdfAcademicText(rawText) || rawText;
    if (!text) return;

    // 获取选区位置
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    
    const snapshot = capturePdfHighlightSelection(containerEl, range, text, rotation);
    if (!snapshot) {
      setShowHighlightMenu(false);
      setPendingHighlight(null);
      return;
    }
    lastSelectionSnapshotRef.current = snapshot;

    // 处于显式高亮模式（More -> Highlight）时，划选文字立即按当前选中颜色落成高亮
    if (highlightToolActive && canPersistAnnotations) {
      if (rotation !== 0) {
        showGlobalNotification('warning', t('pdf:toolbar.highlight_rotation_disabled'));
      } else if (snapshot.fragments.length > 0) {
        const created = createPdfHighlights(snapshot, highlightToolColor);
        setHighlights(prev => [...prev, ...created]);
        setShowHighlightMenu(false);
        setPendingHighlight(null);
        window.getSelection()?.removeAllRanges();
        return;
      }
    }

    setPendingHighlight(snapshot);
    setHighlightMenuPos({ x: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom });
    setShowHighlightMenu(true);
  }, [canPersistAnnotations, highlightToolActive, highlightToolColor, rotation, setHighlights, t]);

  // 翻译/出题/制卡等学习动作不在此处：统一由共享层 SelectionToolbar
  // （PdfSelectionActions）承载，避免与 viewer 内建划词菜单双入口重复。

  // 添加高亮
  const addHighlight = useCallback((color: string) => {
    if (!pendingHighlight?.fragments.length) return;
    const created = createPdfHighlights(pendingHighlight, color);
    setHighlights(prev => [...prev, ...created]);
    setShowHighlightMenu(false);
    setPendingHighlight(null);
    window.getSelection()?.removeAllRanges();
  }, [pendingHighlight, setHighlights]);

  // 高亮并立即打开页面内批注笔记编辑器（快捷键 N）
  const addHighlightWithNote = useCallback(
    (color: string = HIGHLIGHT_COLORS.yellow) => {
      if (!canPersistAnnotations || rotation !== 0) return;
      if (!pendingHighlight?.fragments.length) return;
      const created = createPdfHighlights(pendingHighlight, color);
      const id = created[0].id;
      const anchor = highlightMenuPos;
      setHighlights(prev => [...prev, ...created]);
      setShowHighlightMenu(false);
      setPendingHighlight(null);
      window.getSelection()?.removeAllRanges();
      setActiveHighlightId(id);
      setActiveHighlightAnchor(isCoarsePointer ? null : anchor);
      setEditingHighlightNoteId(id);
    },
    [canPersistAnnotations, rotation, pendingHighlight, highlightMenuPos, isCoarsePointer, setHighlights],
  );

  // 划词动作统一收尾：关菜单 + 清选区 + 将焦点归还给阅读器（避免按钮卸载后焦点掉回 body 导致 Alt+← 失效）
  const closeSelectionMenu = useCallback(() => {
    setShowHighlightMenu(false);
    setPendingHighlight(null);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => {
      const root = containerRef.current;
      if (
        root &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          !root.contains(document.activeElement))
      ) {
        root.focus({ preventScroll: true });
      }
    });
  }, []);

  // 划词：复制原文（已自动消去 PDF 跨行断词与硬换行）
  const handleCopySelection = useCallback(() => {
    if (!pendingHighlight) return;
    const text = pendingHighlight.text;
    closeSelectionMenu();
    void copyTextToClipboard(text).then((ok) => {
      showGlobalNotification(
        ok ? 'success' : 'error',
        ok ? t('pdf:selection.copied') : t('pdf:selection.copy_failed')
      );
    });
  }, [pendingHighlight, closeSelectionMenu, t]);

  // 划词 / 批注：复制学术引文 `"..." (Title, p. N)`（快捷键 C）
  const handleCopyCitation = useCallback(
    (override?: { text: string; pageIndex: number }) => {
      const target = override ?? pendingHighlight;
      if (!target) return;
      const citation = formatAcademicCitation({
        text: target.text,
        documentTitle: fileName,
        page: target.pageIndex,
        sourceId: selectionSourceId ?? resourceIdFromDstuPath(resourcePath),
        style: 'inline',
      });
      if (!override) {
        closeSelectionMenu();
      }
      void copyTextToClipboard(citation).then((ok) => {
        showGlobalNotification(
          ok ? 'success' : 'error',
          ok ? t('pdf:selection.citation_copied') : t('pdf:selection.copy_failed'),
        );
      });
    },
    [pendingHighlight, fileName, selectionSourceId, resourcePath, closeSelectionMenu, t],
  );

  const detectedSelectionRef = useMemo(
    () => (pendingHighlight ? detectAcademicReference(pendingHighlight.text) : null),
    [pendingHighlight],
  );

  const highlightsByPage = useMemo(() => {
    const map = new Map<number, Highlight[]>();
    for (const hl of highlights) {
      const list = map.get(hl.pageIndex);
      if (list) {
        list.push(hl);
      } else {
        map.set(hl.pageIndex, [hl]);
      }
    }
    return map;
  }, [highlights]);

  // 获取某页的高亮
  const getPageHighlights = useCallback((pageNum: number) => {
    return highlightsByPage.get(pageNum) ?? [];
  }, [highlightsByPage]);

  // 删除高亮
  const removeHighlight = useCallback((id: string) => {
    annotationSession.commentDrafts.delete(id);
    annotationSession.pendingComments.delete(id);
    annotationSession.failedComments.delete(id);
    setHighlights(prev => prev.filter(h => h.id !== id));
    setActiveHighlightId(prev => (prev === id ? null : prev));
    setActiveHighlightAnchor(null);
    setEditingHighlightNoteId(prev => (prev === id ? null : prev));
  }, [setHighlights, annotationSession]);

  // 修改已存在高亮的颜色（点击高亮块弹出的操作层入口）
  const updateHighlightColor = useCallback((id: string, color: string) => {
    setHighlights(prev => prev.map(h => (h.id === id ? { ...h, color } : h)));
  }, [setHighlights]);

  // 新增 / 编辑批注笔记文本（侧栏面板与页内高亮浮层共用）
  const updateHighlightComment = useCallback(
    (id: string, comment: string) => {
      const normalized = comment.trim();
      annotationSession.commentDrafts.delete(id);
      if (resourcePath && !onHighlightsChange) annotationSession.pendingComments.set(id, normalized);
      setHighlights((prev) =>
        prev.map((h) =>
          h.id === id
            ? {
                ...h,
                comment: normalized || undefined,
                updatedAt: Date.now(),
              }
            : h,
        ),
      );
      setEditingHighlightNoteId((prev) => (prev === id ? null : prev));
    },
    [setHighlights, resourcePath, onHighlightsChange, annotationSession],
  );

  // 将划词翻译 / AI 学术精读结果一键钉入当前选区对应的高亮批注：
  // 若该页已有同文高亮则追加/更新其批注；若尚未高亮则利用选区坐标快照自动补建黄色高亮并写入批注。
  const handlePinToAnnotation = useCallback(
    (payload: { sourceText: string; noteText: string; page?: number }): boolean => {
      if (!fileSourceKey.active || !canPersistAnnotations) return false;
      const cleanNote = payload.noteText.trim();
      if (!cleanNote) return false;
      const snapshot = lastSelectionSnapshotRef.current;
      const targetPage = payload.page ?? snapshot?.pageIndex ?? currentPageRef.current;
      const cleanSource = normalizePdfAcademicText(payload.sourceText) || payload.sourceText.trim();

      const existing = highlights.find(
        (h) =>
          h.pageIndex === targetPage &&
          (normalizePdfAcademicText(h.text) === cleanSource || h.text.trim() === cleanSource),
      );

      if (existing) {
        const now = Date.now();
        setHighlights((prev) =>
          prev.map(h => {
            if (h.id !== existing.id || h.comment?.includes(cleanNote)) return h;
            const mergedComment = h.comment?.trim()
                ? `${h.comment.trim()}\n\n${cleanNote}`
                : cleanNote;
            return { ...h, comment: mergedComment, updatedAt: now };
          }),
        );
        showGlobalNotification('success', t('pdf:annotations.pinned_to_annotation'));
        return true;
      }

      const snapshotMatches =
        snapshot !== null &&
        snapshot.fragments.length > 0 &&
        snapshot.pageIndex === targetPage &&
        (normalizePdfAcademicText(snapshot.text) === cleanSource ||
          snapshot.text.trim() === cleanSource);

      if (snapshotMatches && rotation === 0) {
        const created = createPdfHighlights(snapshot, HIGHLIGHT_COLORS.yellow, cleanNote);
        setHighlights(prev => [...prev, ...created]);
        showGlobalNotification('success', t('pdf:annotations.pinned_to_annotation'));
        return true;
      }
      showGlobalNotification(
        'warning',
        t('pdf:annotations.pin_selection_unavailable', {
          defaultValue: '请先在未旋转的页面重新选中对应文本后再钉入批注',
        }),
      );
      return false;
    },
    [fileSourceKey, canPersistAnnotations, highlights, rotation, setHighlights, t],
  );

  // 翻页或缩放变化时收起旧选区的高亮浮动菜单与引用预览卡片，避免悬停在过期坐标上
  useEffect(() => {
    setShowHighlightMenu(false);
    setRefPreviewCard(null);
  }, [currentPage, scale]);

  const activeHighlight = useMemo(
    () => (activeHighlightId ? highlights.find(h => h.id === activeHighlightId) ?? null : null),
    [activeHighlightId, highlights]
  );

  // 浮动菜单的视口钳位（贴顶时翻转到锚点下方，水平方向夹在视口内）
  const highlightActionMenu = useClampedMenuFrame(
    activeHighlight && activeHighlightAnchor ? activeHighlightAnchor : null
  );
  const refPreviewMenu = useClampedMenuFrame(
    refPreviewCard && !isMobileLike ? refPreviewCard.anchor : null
  );

  // 点按外部区域关闭引用就地预览卡
  useEventRegistry(
    refPreviewCard
      ? [
          {
            target: 'document',
            type: 'pointerdown',
            listener: (e) => {
              const target = (e as PointerEvent).target as Element | null;
              if (
                target?.closest(
                  '.ds-pdf__ref-preview-card, .ds-highlight-menu, .ds-pdf__highlight-bar, [data-selection-toolbar]',
                )
              ) {
                return;
              }
              setRefPreviewCard(null);
            },
          },
        ]
      : [],
    [refPreviewCard],
  );

  // 点按其他区域关闭高亮操作条/浮层（操作条自身与高亮块内不关闭）
  useEffect(() => {
    if (!activeHighlightId) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest('.ds-pdf__highlight-bar, .ds-pdf__highlight-rect, .ds-highlight-menu')) return;
      setActiveHighlightId(null);
      setActiveHighlightAnchor(null);
      setEditingHighlightNoteId(null);
    };
    const timer = window.setTimeout(
      () => document.addEventListener('pointerdown', handlePointerDown),
      100
    );
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [activeHighlightId]);

  // ========== 书签操作函数 ==========
  
  // 同步外部书签数据
  useEffect(() => {
    if (externalBookmarks === undefined) return;
    // Don't clobber an in-progress rename with a stale parent snapshot.
    if (editingBookmarkId) return;
    setBookmarks(externalBookmarks);
  }, [externalBookmarks, editingBookmarkId]);
  
  // 检查当前页是否有书签
  const currentPageBookmark = useMemo(() => {
    return bookmarks.find(b => b.page === currentPage);
  }, [bookmarks, currentPage]);
  
  // 按页码排序的书签列表
  const sortedBookmarks = useMemo(() => {
    return [...bookmarks].sort((a, b) => a.page - b.page);
  }, [bookmarks]);
  
  // 添加书签（编辑入口在侧栏书签 tab 内）
  const addBookmark = useCallback(() => {
    // 检查当前页是否已有书签
    if (currentPageBookmark) {
      // 已有书签，跳转到编辑模式
      setEditingBookmarkId(currentPageBookmark.id);
      setEditingBookmarkTitle(currentPageBookmark.title);
      setSidebarMode('bookmarks');
      return;
    }
    
    const newBookmark: Bookmark = {
      id: `bm-${crypto.randomUUID()}`,
      page: currentPage,
      title: `${t('pdf:bookmark.defaultTitle')} - ${t('pdf:toolbar.page', { page: currentPage })}`,
      createdAt: Date.now(),
    };
    
    const newBookmarks = [...bookmarks, newBookmark];
    setBookmarks(newBookmarks);
    onBookmarksChange?.(newBookmarks);
    
    // 自动进入编辑模式
    setEditingBookmarkId(newBookmark.id);
    setEditingBookmarkTitle(newBookmark.title);
    setSidebarMode('bookmarks');
  }, [currentPage, currentPageBookmark, bookmarks, onBookmarksChange, t]);
  
  // 删除书签
  const removeBookmark = useCallback((id: string) => {
    const newBookmarks = bookmarks.filter(b => b.id !== id);
    setBookmarks(newBookmarks);
    onBookmarksChange?.(newBookmarks);
    
    // 如果正在编辑这个书签，取消编辑状态
    if (editingBookmarkId === id) {
      setEditingBookmarkId(null);
      setEditingBookmarkTitle('');
    }
  }, [bookmarks, onBookmarksChange, editingBookmarkId]);
  
  // 更新书签标题
  const updateBookmarkTitle = useCallback((id: string, newTitle: string) => {
    // 与新增、删除一样同步上报，确保失焦后立即关闭时 dispose 能冲刷最新标题。
    const title = newTitle.trim();
    if (title && bookmarks.some(b => b.id === id && b.title !== title)) {
      const next = bookmarks.map(b => b.id === id ? { ...b, title } : b);
      setBookmarks(next);
      onBookmarksChange?.(next);
    }
    setEditingBookmarkId(null);
    setEditingBookmarkTitle('');
  }, [bookmarks, onBookmarksChange]);
  
  // 页面导航（提前定义，供 goToBookmark / 引用定位 / 内部链接使用）
  const goToPage = useCallback(
    (
      page: number,
      jumpOptions?: { recordJump?: boolean; forceJump?: boolean; withinPage?: boolean; label?: string },
    ) => {
      ++outlineRequestRef.current;
      const totalPages = numPages || numPagesRef.current;
      if (totalPages <= 0) return;
      const targetPage = Math.max(1, Math.min(page, totalPages));
      const fromPage = currentPageRef.current;
      if (jumpOptions?.recordJump !== false && (targetPage !== fromPage || jumpOptions?.withinPage)) {
        const position = capturePosition();
        updateHistory(recordReadingJump(jumpHistoryRef.current, fromPage, targetPage, {
          force: jumpOptions?.forceJump,
          withinPage: jumpOptions?.withinPage && !!position.center,
          label: jumpOptions?.label,
          minDelta: viewModeRef.current === 'dual' ? 3 : 2,
          position,
        }));
      }
      interruptReadingJump();
      cancelPendingSearchJump();
      if (targetPage !== fromPage) {
        currentPageRef.current = targetPage;
        setCurrentPage(targetPage);
        onPageChange?.(targetPage - 1);
      }
      scrollToPageRef.current(targetPage);
    },
    [numPages, onPageChange, capturePosition, interruptReadingJump, cancelPendingSearchJump, updateHistory],
  );
  const goToPageRef = useRef(goToPage);
  goToPageRef.current = goToPage;

  // 阅读位置跳回 / 前进（Alt+← / Alt+→ 或顶部悬浮胶囊点击）
  const traverseReadingHistory = useCallback((navigate: typeof navigateJumpBack) => {
    if (!numPagesRef.current) return;
    const from = currentPageRef.current;
    const { target, nextState } = navigate(jumpHistoryRef.current, from, capturePosition());
    if (containerRef.current?.contains(document.activeElement) &&
        document.activeElement?.closest('.ds-search-history, .ds-pdf__jump-pill')) {
      containerRef.current.focus({ preventScroll: true });
    }
    updateHistory(nextState);
    if (!target) return;
    ++outlineRequestRef.current;
    const { page, position } = target;
    beginReadingJump(page);
    resizeAnchorRef.current = null;
    setShowMatches(false);
    if (position) {
      if (zoomCommitTimerRef.current !== null) window.clearTimeout(zoomCommitTimerRef.current);
      pendingScaleRef.current = null;
      setPendingScale(null);
      setZoomMode(position.mode);
      setScale(position.scale);
    }
    const hit = position?.match;
    const result = hit && searchResultsRef.current[hit.index];
    if (hit && hit.query === lastCommittedSearchQueryRef.current &&
        result?.pageIndex === page && result.matchIndex === hit.ordinal) {
      selectedMatchRef.current = hit;
      pendingCenterRef.current = true;
      currentSearchIndexRef.current = hit.index;
      setSearchPosition({ index: hit.index, exact: !!position?.center });
    } else if (hit) {
      clearSearchResults();
      replayQueryRef.current = target;
      setReplaySequence(sequence => sequence + 1);
      setShowSearch(true);
      setSearchQuery(hit.query);
    } else {
      // 还原手动视野后，旧命中不再代表当前位置。
      selectedMatchRef.current = undefined;
    }
    if (page !== from) {
      currentPageRef.current = page;
      setCurrentPage(page);
      onPageChangeRef.current?.(page - 1);
    }
    pendingRestoreRef.current = target;
    if (!position?.center) scrollToPageRef.current(page);
  }, [beginReadingJump, capturePosition, clearSearchResults, updateHistory]);

  const handleJumpBack = useCallback(() => traverseReadingHistory(navigateJumpBack), [traverseReadingHistory]);
  const handleJumpForward = useCallback(() => traverseReadingHistory(navigateJumpForward), [traverseReadingHistory]);

  // PDF 原生批注层内部链接跳转（如点击论文内 [12]、Section 3、Fig. 4 超链接）。
  // ★ 注意：react-pdf 的 `<Document>` 将 `viewer.scrollPageIntoView` 缓存在首次挂载的 `useRef` 中，
  // 永远调用首帧传入的 `onItemClick` 闭包（当时 `numPages === 0`）！必须经 `goToPageRef.current` 转发。
  const handlePdfInternalLinkClick = useCallback(
    ({ pageNumber }: { pageNumber: number }) => {
      if (fileSourceKey.active && typeof pageNumber === 'number' && pageNumber >= 1) {
        goToPageRef.current(pageNumber, { forceJump: true });
        requestAnimationFrame(() => {
          if (fileSourceKey.active) containerRef.current?.focus({ preventScroll: true });
        });
      }
    },
    [fileSourceKey],
  );

  // 划选文内引用（如无超链接的 [12] / Fig. 3 / Table 2 / Eq. (4)）一键定位到目标页
  const handleLocateAcademicRef = useCallback(async () => {
    if (!detectedSelectionRef || !pdfDocRef.current || isLocatingRef) return;
    const ref = detectedSelectionRef;
    const doc = pdfDocRef.current;
    const token = ++locateRefTokenRef.current;
    closeSelectionMenu();
    setIsLocatingRef(true);
    try {
      const targetPage = await locateAcademicReferencePage({
        numPages,
        currentPage: currentPageRef.current,
        ref,
        getPageText: async (pageNumber) => {
          if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) {
            throw new Error('aborted');
          }
          const page = await doc.getPage(pageNumber);
          if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) {
            throw new Error('aborted');
          }
          const content = await page.getTextContent();
          const parts: string[] = [];
          for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
            if (typeof item.str === 'string') {
              parts.push(normalizePdfLigatures(item.str));
            }
            if (item.hasEOL) {
              parts.push('\n');
            }
          }
          return parts.join('');
        },
      });
      if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) return;
      if (targetPage !== null) {
        goToPage(targetPage, { forceJump: true, label: ref.displayLabel });
        showGlobalNotification(
          'success',
          t('pdf:selection.ref_located', { label: ref.displayLabel, page: targetPage }),
        );
      } else {
        showGlobalNotification(
          'info',
          t('pdf:selection.ref_not_found', { label: ref.displayLabel }),
        );
      }
    } catch {
      if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) return;
      showGlobalNotification(
        'error',
        t('pdf:selection.ref_not_found', { label: ref.displayLabel }),
      );
    } finally {
      if (token === locateRefTokenRef.current) {
        setIsLocatingRef(false);
      }
    }
  }, [detectedSelectionRef, isLocatingRef, closeSelectionMenu, numPages, goToPage, t]);

  // 划选文内引用就地预览卡片（Zotero 7 / ReadCube 风格：不跳离当前页，先展示文献题录/图注/公式摘要）
  const handlePreviewAcademicRef = useCallback(async () => {
    if (!detectedSelectionRef || !pdfDocRef.current || isLocatingRef) return;
    const ref = detectedSelectionRef;
    const anchorSnapshot: SelectionMenuAnchor = { ...highlightMenuPos };
    const doc = pdfDocRef.current;
    const token = ++locateRefTokenRef.current;
    closeSelectionMenu();
    setIsLocatingRef(true);
    try {
      const preview = await previewAcademicReference({
        numPages,
        currentPage: currentPageRef.current,
        ref,
        getPageText: async (pageNumber) => {
          if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) {
            throw new Error('aborted');
          }
          const cached = pageTextCacheRef.current.get(pageNumber);
          if (cached !== undefined) return cached;
          const page = await doc.getPage(pageNumber);
          if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) {
            throw new Error('aborted');
          }
          const content = await page.getTextContent();
          const parts: string[] = [];
          for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
            if (typeof item.str === 'string') {
              parts.push(normalizePdfLigatures(item.str));
            }
            if (item.hasEOL) {
              parts.push('\n');
            }
          }
          return parts.join('');
        },
      });
      if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) return;
      if (preview) {
        setRefPreviewCard({
          preview,
          anchor: isMobileLike ? null : anchorSnapshot,
        });
      } else {
        showGlobalNotification(
          'info',
          t('pdf:selection.ref_not_found', { label: ref.displayLabel }),
        );
      }
    } catch {
      if (token !== locateRefTokenRef.current || pdfDocRef.current !== doc) return;
      showGlobalNotification(
        'error',
        t('pdf:selection.ref_not_found', { label: ref.displayLabel }),
      );
    } finally {
      if (token === locateRefTokenRef.current) {
        setIsLocatingRef(false);
      }
    }
  }, [
    detectedSelectionRef,
    isLocatingRef,
    highlightMenuPos,
    closeSelectionMenu,
    numPages,
    isMobileLike,
    t,
  ]);

  // 画中画钉图对照（Sioyek Portal 风格）
  const handlePinRegion = useCallback((payload: PinRegionPayload) => {
    if (!fileSourceKey.active) return;
    const container = containerRef.current;
    const defaultX = container ? Math.max(12, container.clientWidth - 264) : 24;
    setPinnedRegions((prev) => {
      const nextUrl = URL.createObjectURL(payload.blob);
      const offsetIdx = prev.length % 4;
      const newEntry: PinnedPdfRegion = {
        id: `pin-${crypto.randomUUID()}`,
        page: payload.page,
        rect: payload.rect,
        title: payload.title,
        blob: payload.blob,
        imageUrl: nextUrl,
        x: Math.max(12, defaultX - offsetIdx * 14),
        y: 16 + offsetIdx * 36,
        expanded: false,
        collapsed: false,
      };
      if (prev.length >= 4) {
        const [oldest, ...rest] = prev;
        if (oldest) URL.revokeObjectURL(oldest.imageUrl);
        return [...rest, newEntry];
      }
      return [...prev, newEntry];
    });
  }, [fileSourceKey]);

  const handleUpdatePinnedRegion = useCallback(
    (id: string, patch: Partial<PinnedPdfRegion>) => {
      setPinnedRegions((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
      );
    },
    [],
  );

  const handleRemovePinnedRegion = useCallback((id: string) => {
    setPinnedRegions((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) {
        URL.revokeObjectURL(target.imageUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const exportAnnotatedCopy = useCallback(async () => {
    const document = pdfDocRef.current;
    if (!document) return;
    setShowMoreMenu(false);
    const baseName = fileName?.replace(/\.pdf$/i, '') || 'PDF';
    try {
      const [{ createAnnotatedPdf, isEncryptedPdfExportError }, { fileManager }] = await Promise.all([
        import('../pdfAnnotatedExport'),
        import('@/utils/fileManager'),
      ]);
      try {
        if (highlights.length === 0) {
          const raw = await document.getData();
          const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          const result = await fileManager.saveBinaryFile({
            data,
            title: t('pdf:annotations.export_pdf_copy'),
            defaultFileName: `${baseName}.pdf`,
            filters: [{ name: 'PDF', extensions: ['pdf'] }],
          });
          if (!result.canceled) {
            showGlobalNotification('success', t('pdf:annotations.export_pdf_copy_success'));
          }
          return;
        }

        const data = await createAnnotatedPdf(document, highlights);
        const title = t('pdf:annotations.export_pdf');
        const result = await fileManager.saveBinaryFile({
          data, title,
          defaultFileName: `${baseName}-annotated.pdf`,
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        if (!result.canceled) showGlobalNotification('success', t('pdf:annotations.export_pdf_success'));
      } catch (error) {
        console.error('[EnhancedPdfViewer] Annotated PDF export failed:', error);
        if (isEncryptedPdfExportError(error)) {
          showGlobalNotification(
            'warning',
            t('pdf:annotations.export_pdf_encrypted_unsupported', {
              defaultValue: error.message,
            }),
          );
        } else {
          showGlobalNotification('error', t('pdf:annotations.export_pdf_failed'));
        }
      }
    } catch (error) {
      console.error('[EnhancedPdfViewer] Annotated PDF export failed:', error);
      showGlobalNotification('error', t('pdf:annotations.export_pdf_failed'));
    }
  }, [fileName, highlights, t]);

  // 从当前打开的 PDFDocumentProxy 按页抽取归一化后的学术文本（带页级内存缓存）
  const extractPdfPageAcademicText = useCallback(async (pageNumber: number): Promise<string> => {
    const cached = pageTextCacheRef.current.get(pageNumber);
    if (cached) return cached;
    const ocrText = ocrPages?.get(pageNumber)?.trim() || '';
    if (cached !== undefined) return ocrText || cached;
    const doc = pdfDocRef.current;
    if (!doc || pageNumber < 1 || pageNumber > numPagesRef.current) return ocrText;
    try {
      const page = await doc.getPage(pageNumber);
      if (pdfDocRef.current !== doc) return '';
      const content = await page.getTextContent();
      const parts: string[] = [];
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str === 'string') {
          parts.push(normalizePdfLigatures(item.str));
        }
        if (item.hasEOL) {
          parts.push('\n');
        }
      }
      const normalized = normalizePdfAcademicText(parts.join(''));
      if (pdfDocRef.current === doc) {
        pageTextCacheRef.current.set(pageNumber, normalized);
      }
      return normalized || ocrText;
    } catch {
      return ocrText;
    }
  }, [ocrPages]);

  // 未显式传入 selectionTarget 时，兜底监听同 sourceId 的最新页面选择路由，
  // 保证独立挂载的 EnhancedPdfViewer 派发逐页 OCR 正文时同样携带 targetSessionId / selectionId。
  const [trackedSelectionTarget, setTrackedSelectionTarget] = useState<PdfPageRefTarget | null>(null);
  useLayoutEffect(() => {
    if (selectionTarget !== undefined) return;
    const expectedSourceId = selectionSourceId ?? resourceIdFromDstuPath(resourcePath) ?? '';
    if (!expectedSourceId) return;
    const stopUpdate = addTypedEventListener<PdfPageRefUpdate>('pdf-page-refs:update', (detail) => {
      if (!detail || detail.sourceId !== expectedSourceId) return;
      if (!detail.pages.length || !detail.targetSessionId || !detail.selectionId) {
        setTrackedSelectionTarget((prev) => (
          prev &&
          prev.targetSessionId === detail.targetSessionId &&
          prev.selectionId === detail.selectionId
            ? null
            : prev
        ));
        return;
      }
      setTrackedSelectionTarget({
        targetSessionId: detail.targetSessionId,
        sourceId: detail.sourceId,
        selectionId: detail.selectionId,
      });
    }, undefined, 'document');
    const stopClear = addTypedEventListener<PdfPageRefTarget>('pdf-page-refs:clear', (detail) => {
      if (!detail) return;
      setTrackedSelectionTarget((prev) => (
        prev &&
        prev.targetSessionId === detail.targetSessionId &&
        prev.sourceId === detail.sourceId &&
        prev.selectionId === detail.selectionId
          ? null
          : prev
      ));
    }, undefined, 'document');
    return () => {
      stopUpdate();
      stopClear();
    };
  }, [selectionTarget, selectionSourceId, resourcePath]);

  const expectedSelectionSource = selectionSourceId ?? resourceIdFromDstuPath(resourcePath);
  const activeSelectionTarget = selectionTarget !== undefined ? selectionTarget
    : trackedSelectionTarget?.sourceId === expectedSelectionSource ? trackedSelectionTarget : null;

  // 当用户勾选「选择此页」（selectedPages）或扫描页完成逐页 OCR 时，携带当前会话路由广播正文快照，
  // 确保多聊天窗口下模型能直接读到选定会话所勾页面的完整文本（含扫描版 OCR 正文）。
  useEffect(() => {
    if (switchingDocument || !activeSelectionTarget || !selectedPages?.size || numPages <= 0) return;
    if (selectionSourceId && activeSelectionTarget.sourceId !== selectionSourceId) return;
    if (!pdfDocRef.current && (!ocrPages || ocrPages.size === 0)) return;
    let cancelled = false;
    const doc = pdfDocRef.current;
    const effectiveSourceId =
      activeSelectionTarget.sourceId || selectionSourceId || resourceIdFromDstuPath(resourcePath) || '';
    const pages = Array.from(selectedPages)
      .filter((p) => Number.isInteger(p) && p >= 1 && p <= numPages)
      .sort((a, b) => a - b);
    if (pages.length === 0) return;

    void (async () => {
      const pageTexts: Array<{ page: number; text: string }> = [];
      for (const p of pages) {
        if (cancelled || pdfDocRef.current !== doc) return;
        const text = await extractPdfPageAcademicText(p);
        if (text) {
          pageTexts.push({ page: p, text });
        }
      }
      if (cancelled || pdfDocRef.current !== doc || pageTexts.length === 0) return;
      const detail: PdfPageRefContent = {
        targetSessionId: activeSelectionTarget.targetSessionId,
        sourceId: effectiveSourceId,
        selectionId: activeSelectionTarget.selectionId,
        numPages,
        pageTexts,
      };
      dispatchTypedEvent('pdf-page-refs:content', detail, 'document');
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeSelectionTarget,
    switchingDocument,
    selectedPages,
    numPages,
    ocrPages,
    selectionSourceId,
    resourcePath,
    extractPdfPageAcademicText,
  ]);

  // AI 论文导读快捷动作：自动提取论文目录大纲（TOC）+ 目标章节/页面正文快照注入上下文，并将精读指令预填入对话输入框
  const handlePaperGuideAction = useCallback(
    async (mode: PaperGuideReadingMode, attachOnly = false) => {
      setShowPaperGuideMenu(false);
      setShowMoreMenu(false);
      const readableTitle = cleanAcademicDocumentTitle(fileName) || fileName || t('pdf:title');
      const effectiveSourceId = selectionSourceId ?? resourceIdFromDstuPath(resourcePath);
      const prompt = t(`pdf:paperGuide.prompt_${mode}`, { name: readableTitle, page: currentPage });
      const doc = pdfDocRef.current;
      if (!doc) return;
      const targetPages = resolvePaperGuideTargetPages({
        mode, numPages, currentPage, selectedPages, outline, outlinePages,
      });

      const pageTexts: Array<{ page: number; text: string }> = [];
      for (const page of targetPages) {
        const text = await extractPdfPageAcademicText(page);
        if (pdfDocRef.current !== doc) return;
        if (text) pageTexts.push({ page, text });
      }
      if (!pageTexts.length) {
        showGlobalNotification('warning', t('pdf:paperGuide.no_text'));
        return;
      }

      const { selectionToChat } = await import('@/features/chat/context/selectionRef');
      if (pdfDocRef.current !== doc) return;
      const snapshot = buildPaperReadingContextSnapshot({
        title: readableTitle, sourceId: effectiveSourceId, numPages, currentPage, mode,
        outlineText: formatPdfOutlineForAgent(outline, outlinePages), pageTexts,
      });
      const pages = pageTexts.map(item => item.page);
      await selectionToChat({
        text: snapshot,
        targetSessionId,
        draftText: attachOnly ? undefined : prompt,
        source: {
          kind: 'pdf', sourceId: effectiveSourceId ?? undefined, pagesContext: true,
          pages,
          locator: buildSelectedPagesLocator(pages, currentPage),
          title: fileName || readableTitle,
        },
      });
    },
    [fileName, currentPage, numPages, selectedPages, outline, outlinePages,
      selectionSourceId, targetSessionId, resourcePath, extractPdfPageAcademicText, t],
  );

  // 跳转到书签页面（桌面侧栏保持打开便于连续跳转；移动端由调用处关闭子屏）
  const goToBookmark = useCallback((bookmark: Bookmark) => {
    goToPage(bookmark.page, { forceJump: true, label: bookmark.title });
  }, [goToPage]);

  // ========== 批注列表精确定位（r5-S1，对标 Zotero「Show on Page」） ==========
  // 点击批注项不再只 goToPage：跳页后轮询等待目标高亮块渲染
  // （页面虚拟化 + 高亮层随页挂载，滚动到位前元素不存在），
  // 找到后把首个矩形滚到视口中部并闪烁（CSS 动画，reduced-motion 有静态降级）。
  const [focusedHighlightId, setFocusedHighlightId] = useState<string | null>(null);
  const highlightFocusPollTimerRef = useRef<number | null>(null);
  const highlightFocusFadeTimerRef = useRef<number | null>(null);
  const clearHighlightFocusTimers = useCallback(() => {
    if (highlightFocusPollTimerRef.current !== null) {
      window.clearTimeout(highlightFocusPollTimerRef.current);
      highlightFocusPollTimerRef.current = null;
    }
    if (highlightFocusFadeTimerRef.current !== null) {
      window.clearTimeout(highlightFocusFadeTimerRef.current);
      highlightFocusFadeTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearHighlightFocusTimers, [clearHighlightFocusTimers, fileSourceKey]);

  // Once the passage is in view, late page measurements must not pull it
  // back to the top of the page.
  const markQuoteLocated = useCallback((pageNumber: number) => {
    const lock = programmaticJumpRef.current;
    if (lock?.targetPage === pageNumber) lock.alignedToMatch = true;
  }, []);

  const focusHighlight = useCallback((hl: Pick<Highlight, 'id' | 'pageIndex'>) => {
    clearHighlightFocusTimers();
    setFocusedHighlightId(null);
    goToPage(hl.pageIndex, { forceJump: true });
    const escapedId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(hl.id)
        : hl.id.replace(/["\\]/g, '\\$&');
    const deadline = Date.now() + 3000;
    const tryLocate = () => {
      highlightFocusPollTimerRef.current = null;
      const layer = pageContainerRef.current?.querySelector(
        `[data-highlight-id="${escapedId}"]`
      );
      const rect = layer?.querySelector('.ds-pdf__highlight-rect');
      if (rect) {
        // 跳页的虚拟列表平滑滚动已把目标页带近，这里再精确到矩形本身
        markQuoteLocated(hl.pageIndex);
        rect.scrollIntoView({ block: 'center', behavior: 'smooth' });
        setFocusedHighlightId(hl.id);
        highlightFocusFadeTimerRef.current = window.setTimeout(() => {
          setFocusedHighlightId(null);
          highlightFocusFadeTimerRef.current = null;
        }, 1600);
        return;
      }
      if (Date.now() < deadline) {
        highlightFocusPollTimerRef.current = window.setTimeout(tryLocate, 120);
      }
      // 超时静默放弃：goToPage 已完成页级跳转，定位闪烁是增强不是承诺
    };
    tryLocate();
  }, [clearHighlightFocusTimers, goToPage, markQuoteLocated]);
  
  // 开始编辑书签
  const startEditBookmark = useCallback((bookmark: Bookmark) => {
    setEditingBookmarkId(bookmark.id);
    setEditingBookmarkTitle(bookmark.title);
  }, []);
  
  // 取消编辑书签
  const cancelEditBookmark = useCallback(() => {
    setEditingBookmarkId(null);
    setEditingBookmarkTitle('');
  }, []);

  // 监听文本选择
  // ★ 2026-06-12（代理 3 审阅 H1）：此处应使用 resolvedEnableTextSelection
  // （prop ?? 设置默认值），与文本层渲染开关保持一致；旧代码用原始 prop，
  // 未传 prop 时即使设置启用了文本层，划词高亮菜单也永远不会出现。
  // ★ 触屏路径：长按选词不触发 mouseup —— 补 touchend（微延迟等选区稳定）
  // 与 selectionchange（防抖 350ms，覆盖拖动选区手柄调整选区的场景）。
  useEffect(() => {
    if (!resolvedEnableTextSelection) return;
    document.addEventListener('mouseup', handleTextSelection);

    let touchEndTimer: number | null = null;
    let selectionChangeTimer: number | null = null;
    const onTouchEnd = () => {
      if (touchEndTimer !== null) window.clearTimeout(touchEndTimer);
      touchEndTimer = window.setTimeout(() => {
        touchEndTimer = null;
        handleTextSelection();
      }, 80);
    };
    const onSelectionChange = () => {
      if (selectionChangeTimer !== null) window.clearTimeout(selectionChangeTimer);
      selectionChangeTimer = window.setTimeout(() => {
        selectionChangeTimer = null;
        handleTextSelection();
      }, 350);
    };
    if (touchSelection) {
      document.addEventListener('touchend', onTouchEnd);
      document.addEventListener('selectionchange', onSelectionChange);
    }
    return () => {
      document.removeEventListener('mouseup', handleTextSelection);
      if (touchSelection) {
        document.removeEventListener('touchend', onTouchEnd);
        document.removeEventListener('selectionchange', onSelectionChange);
      }
      if (touchEndTimer !== null) window.clearTimeout(touchEndTimer);
      if (selectionChangeTimer !== null) window.clearTimeout(selectionChangeTimer);
    };
  }, [resolvedEnableTextSelection, touchSelection, handleTextSelection]);

  // ========== 高亮持久化逻辑 ==========
  
  // 从 DSTU 加载高亮数据（初始化时）
  useEffect(() => {
    // 如果提供了外部初始高亮数据，使用它
    if (initialHighlights !== undefined) {
      setHighlights(initialHighlights);
      highlightsLoadedRef.current = true;
      lastSavedHighlightsRef.current = JSON.stringify(initialHighlights);
      return;
    }
    
    // 如果没有 resourcePath，跳过加载
    if (!resourcePath) {
      highlightsLoadedRef.current = true;
      return;
    }
    
    // 重置加载状态
    highlightsLoadedRef.current = false;
    
    let isMounted = true;
    const readVersion = ++annotationSession.readVersion;

    const reportReadFailure = (error: unknown) => {
      if (!isMounted || readVersion !== annotationSession.readVersion) return;
      console.warn('[EnhancedPdfViewer] 加载高亮批注失败:', error);
      annotationSession.readFailed = true;
      refreshCommentStatus();
    };
    const loadHighlights = async () => {
      try {
        const result = await dstu.get(resourcePath);
        if (!isMounted || readVersion !== annotationSession.readVersion) return;
        if (!result.ok) {
          reportReadFailure(result.error);
          return;
        }
        {
          const savedHighlights = result.value.metadata?.highlights;
          const revision = result.value.metadata?.annotationRevision;
          annotationRevisionRef.current =
            typeof revision === 'string' && revision.trim() ? revision : null;
          const normalized = Array.isArray(savedHighlights) ? savedHighlights as Highlight[] : [];
          // The PDF may already be selectable before its metadata arrives.
          // No stored rows were visible yet, so all local rows are additions.
          setHighlights(local => local.length ? [...normalized, ...local] : normalized);
          annotationSession.readFailed = false;
          lastSavedHighlightsRef.current = JSON.stringify(normalized);
        }
        highlightsLoadedRef.current = true;
      } catch (err) {
        reportReadFailure(err);
      }
    };
    
    void loadHighlights();
    
    return () => {
      isMounted = false;
    };
  }, [resourcePath, initialHighlights, annotationSession, annotationReadAttempt, setHighlights, highlightsLoadedRef, lastSavedHighlightsRef, annotationRevisionRef]);

  // Agent/DSTU writes emit a real Tauri event. Reload the shared metadata so
  // every already-open reader converges on the committed annotation revision.
  useEffect(() => {
    if (!resourcePath || initialHighlights !== undefined) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void subscribePdfAnnotationChanges(resourcePath, (payload) => {
      if (disposed || pendingSaveRef.current || annotationSession.failedSave) return;
      const readVersion = ++annotationSession.readVersion;
      void annotationSession.saveQueue.then(() => dstu.get(resourcePath)).then((result) => {
        if (disposed || !result.ok || pendingSaveRef.current || annotationSession.failedSave ||
          readVersion !== annotationSession.readVersion) return;
        const next = result.value.metadata?.highlights;
        const revision = result.value.metadata?.annotationRevision;
        const normalized = Array.isArray(next) ? next as Highlight[] : [];
        annotationSession.readFailed = false;
        setHighlights(normalized);
        lastSavedHighlightsRef.current = JSON.stringify(normalized);
        highlightsLoadedRef.current = true;
        const nextBookmarks = result.value.metadata?.bookmarks;
        if (Array.isArray(nextBookmarks)) {
          setBookmarks(nextBookmarks as Bookmark[]);
        }
        annotationRevisionRef.current =
          typeof revision === 'string' && revision.trim()
            ? revision
            : payload.updated_at ?? null;
      }).catch(error => {
        console.warn('[EnhancedPdfViewer] 刷新批注失败:', error);
      });
    }).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    }).catch((error) => {
      console.warn('[EnhancedPdfViewer] 监听批注刷新事件失败:', error);
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [initialHighlights, resourcePath, annotationSession, setHighlights, pendingSaveRef, highlightsLoadedRef, lastSavedHighlightsRef, annotationRevisionRef]);
  
  useEffect(() => {
    onHighlightsChange?.(storedHighlights);
  }, [onHighlightsChange, storedHighlights]);

  // Only the latest unsent snapshot belongs to the debounce timer. A change
  // back to the stored value still needs a write if an older save is in flight.
  useEffect(() => {
    pendingSaveRef.current = null;
    if (onHighlightsChange || !resourcePath) return;
    if (annotationSession.failedSave?.json === currentHighlightsJson) return;
    annotationSession.failedSave = null;
    const previous = annotationSession.queuedSnapshot?.json ?? lastSavedHighlightsRef.current;
    if (currentHighlightsJson === previous) return;

    // A pending initial read can still supply the base for local additions.
    if (highlightsLoadedRef.current) ++annotationSession.readVersion;
    const snapshot = { json: currentHighlightsJson };
    const doSave = () => {
      if (pendingSaveRef.current !== doSave) return annotationSession.saveQueue;
      ++annotationSession.readVersion;
      annotationSession.queuedSnapshot = snapshot;
      highlightsSaveTimerRef.current = null;
      pendingSaveRef.current = null;
      const isLatest = () => !annotationSession.disposed &&
        annotationSession.currentHighlights === snapshot.json && annotationSession.queuedSnapshot === snapshot;
      const save = annotationSession.saveQueue.then(async () => {
        let committed = false;
        let conflicts: Set<string> | undefined;
        try {
          const result = await dstu.get(resourcePath);
          if (!result.ok) throw result.error;
          const metadata = result.value.metadata;
          const revision = metadata?.annotationRevision;
          const remote = metadata?.highlights;
          const base = lastSavedHighlightsRef.current;
          // A quick close can flush an addition before the initial read. Start
          // from the fresh server list, never overwrite it with the local rows.
          const baseline = resolvePdfAnnotationSaveBaseline<Highlight>(
            annotationRevisionRef.current ?? (typeof revision === 'string' ? revision : null),
            base, revision, remote,
          );
          if (baseline.status === 'missing_revision') throw new Error('Missing annotation revision');
          const expectedRevision = baseline.status === 'save' ? baseline.expectedRevision : baseline.revision;
          const remoteJson = JSON.stringify(remote);
          const merged = remoteJson === base ? { highlights: storedHighlights, conflicts: undefined } : mergePdfHighlightChanges(
            JSON.parse(base) as Highlight[], storedHighlights, remote as Highlight[],
          );
          if (!merged) {
            conflicts = new Set(annotationSession.pendingComments.keys());
            if (isLatest()) {
              lastSavedHighlightsRef.current = remoteJson;
              annotationRevisionRef.current = expectedRevision;
              setHighlights(remote as Highlight[]);
            }
            showGlobalNotification('warning', t('pdf:annotations.remote_updated'));
            return;
          }
          const next = merged.highlights;
          if (JSON.stringify(next) !== remoteJson) {
            const write = await dstu.setMetadata(resourcePath, { highlights: next }, expectedRevision);
            if (!write.ok) throw write.error;
          }
          committed = true;
          conflicts = merged.conflicts;
          if (conflicts?.size) showGlobalNotification('warning', t('pdf:annotations.remote_updated'));
          highlightsLoadedRef.current = true;
          if (annotationSession.readFailed && isLatest()) refreshCommentStatus();
          annotationSession.readFailed = false;
          // If another edit is queued, its delta starts at the local snapshot
          // it was made against. Unseen changes from other readers stay remote.
          lastSavedHighlightsRef.current = snapshot.json;
          annotationRevisionRef.current = expectedRevision;
          if (isLatest() && next !== storedHighlights) {
            lastSavedHighlightsRef.current = JSON.stringify(next);
            setHighlights(next);
          }
        } catch (error) {
          console.warn('[EnhancedPdfViewer] 保存高亮批注失败:', error);
          if (isLatest()) {
            annotationSession.failedSave = {
              json: snapshot.json,
              retry: () => {
                if (annotationSession.disposed || annotationSession.failedSave?.json !== snapshot.json ||
                  annotationSession.currentHighlights !== snapshot.json) return;
                annotationSession.failedSave = null;
                pendingSaveRef.current = doSave;
                void doSave();
                refreshCommentStatus();
              },
            };
            refreshCommentStatus();
          } else if (annotationSession.disposed) {
            showGlobalNotification('error', t('pdf:annotations.save_failed'));
          }
        } finally {
          if (isLatest()) {
            let changed = false;
            for (const highlight of storedHighlights) {
              const text = annotationSession.pendingComments.get(highlight.id);
              if (text === undefined || text !== (highlight.comment ?? '')) continue;
              const conflicted = conflicts?.has(highlight.id);
              if (committed || conflicted) annotationSession.pendingComments.delete(highlight.id);
              if (committed && !conflicted) annotationSession.failedComments.delete(highlight.id);
              else annotationSession.failedComments.set(highlight.id, text);
              changed = true;
            }
            if (changed) refreshCommentStatus();
          }
          if (annotationSession.queuedSnapshot === snapshot) annotationSession.queuedSnapshot = null;
        }
      });
      annotationSession.saveQueue = save.catch(error => {
        console.error('[EnhancedPdfViewer] 高亮保存队列失败:', error);
      });
      return annotationSession.saveQueue;
    };
    pendingSaveRef.current = doSave;
    highlightsSaveTimerRef.current = window.setTimeout(doSave, 2000);
    return () => {
      if (highlightsSaveTimerRef.current !== null) {
        window.clearTimeout(highlightsSaveTimerRef.current);
        highlightsSaveTimerRef.current = null;
      }
    };
  }, [storedHighlights, currentHighlightsJson, resourcePath, onHighlightsChange, t, annotationSession, setHighlights, highlightsLoadedRef, lastSavedHighlightsRef, highlightsSaveTimerRef, pendingSaveRef, annotationRevisionRef]);

  // 资源切换或卸载时，将待保存快照留在原资源的队列中。
  useEffect(() => {
    annotationSession.disposed = false;
    return () => {
      annotationSession.disposed = true;
      if (highlightsSaveTimerRef.current) {
        window.clearTimeout(highlightsSaveTimerRef.current);
        highlightsSaveTimerRef.current = null;
      }
      void pendingSaveRef.current?.();
      pendingSaveRef.current = null;
    };
  }, [annotationSession, highlightsSaveTimerRef, pendingSaveRef]);

  // 点击/触摸其他地方关闭高亮菜单（pointerdown 同时覆盖鼠标与触屏，
  // 触屏上 click 可能因选区操作被吞掉导致菜单关不掉）
  useEffect(() => {
    if (!showHighlightMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      // 浮动菜单、统一划词栏与移动端底部色板条内的操作都不关闭
      if (target?.closest('.ds-highlight-menu, .ds-pdf__highlight-bar, [data-selection-toolbar]')) return;
      setShowHighlightMenu(false);
    };
    const timer = window.setTimeout(
      () => document.addEventListener('pointerdown', handlePointerDown),
      100
    );
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [showHighlightMenu]);

  // 文档加载失败
  const handleDocumentLoadError = useCallback((error: Error) => {
    if (!fileSourceKey.active) return;
    pdfDocRef.current = null;
    docLoadSeqRef.current += 1;
    cancelOutlineResolution();
    releaseProgrammaticJumpLock();
    setIsLoading(false);
    setIsScannedNoTextPdf(false);
    setScannedBannerDismissed(false);
    setOcrStartFailed(false);
    setHighlightToolActive(false);
    const classified = classifyPdfLoadError(error);
    if (classified.kind === 'invalid' || classified.kind === 'password') {
      console.warn('PDF load error:', error);
    } else {
      console.error('PDF load error:', error);
    }
    const diagnostic = getErrorMessage(error);
    switch (classified.kind) {
      case 'password':
        setLoadError(t('pdf:errors.password_protected'));
        setLoadErrorHint([
          t('pdf:errors.password_protected_hint'),
          diagnostic,
        ].filter(Boolean).join(' '));
        break;
      case 'invalid':
        setLoadError(t('pdf:errors.invalid_pdf'));
        setLoadErrorHint([
          t('pdf:errors.invalid_pdf_hint'),
          diagnostic,
        ].filter(Boolean).join(' '));
        break;
      case 'network':
        setLoadError(t('pdf:errors.stream_failed'));
        setLoadErrorHint([
          t('pdf:errors.stream_failed_hint'),
          diagnostic,
        ].filter(Boolean).join(' '));
        break;
      default:
        setLoadError(t('pdf:errors.load_failed'));
        setLoadErrorHint(diagnostic || classified.rawMessage || null);
        break;
    }
  }, [fileSourceKey, cancelOutlineResolution, releaseProgrammaticJumpLock, t]);

  const handleRetryLoad = useCallback(() => {
    setLoadError(null);
    setLoadErrorHint(null);
    setIsLoading(true);
    setNumPages(0);
    setDocumentRetryKey((k) => k + 1);
  }, []);

  // 翻页步进：单页 ±1；双页按 spread ±2（对齐行首，避免同 spread 内空翻；
  // 封面偏移下 [1] [2,3] [4,5] … 以偶数页为行首）
  const handlePrevPage = useCallback(
    () =>
      goToPage(getPrevNavigationPage(currentPage, viewMode, numPages, coverOffset), {
        recordJump: false,
      }),
    [currentPage, viewMode, numPages, coverOffset, goToPage],
  );
  const handleNextPage = useCallback(
    () =>
      goToPage(getNextNavigationPage(currentPage, viewMode, numPages, coverOffset), {
        recordJump: false,
      }),
    [currentPage, viewMode, numPages, coverOffset, goToPage],
  );

  const pageErrorId = React.useId();
  const [pageJumpError, setPageJumpError] = useState<string | null>(null);

  const handlePageInputSubmit = useCallback((value: string) => {
    const pageNum = Number(value.trim());
    if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(pageNum)) {
      setPageJumpError(t('pdf:toolbar.pageJumpInvalid', { defaultValue: '请输入有效页码' }));
      return;
    }
    if (numPages > 0 && (pageNum < 1 || pageNum > numPages)) {
      setPageJumpError(
        t('pdf:toolbar.pageJumpOutOfRange', {
          max: numPages,
          defaultValue: `页码超出范围（1–${numPages}）`,
        }),
      );
      return;
    }
    setPageJumpError(null);
    goToPage(pageNum);
    setPageInputValue(null);
    containerRef.current?.focus({ preventScroll: true });
  }, [goToPage, numPages, t]);

  // ========== 缩放 ==========
  // applyScale：手动缩放统一入口（切到 custom 模式）。
  // debounce=true 时（滚轮/捏合连续手势）先更新读数，120ms 空闲后才 commit 真实
  // scale——避免连续手势期间可见页 canvas 全量重绘风暴。
  const flushPendingScale = useCallback(() => {
    if (zoomCommitTimerRef.current !== null) {
      window.clearTimeout(zoomCommitTimerRef.current);
      zoomCommitTimerRef.current = null;
    }
    if (pendingScaleRef.current !== null) {
      setScale(pendingScaleRef.current);
      pendingScaleRef.current = null;
      setPendingScale(null);
    }
  }, []);

  const applyScale = useCallback((next: number, options?: { debounce?: boolean }) => {
    const clamped = clampScale(next);
    setZoomMode('custom');
    if (options?.debounce) {
      pendingScaleRef.current = clamped;
      setPendingScale(clamped);
      if (zoomCommitTimerRef.current !== null) {
        window.clearTimeout(zoomCommitTimerRef.current);
      }
      zoomCommitTimerRef.current = window.setTimeout(() => {
        zoomCommitTimerRef.current = null;
        if (pendingScaleRef.current !== null) {
          setScale(pendingScaleRef.current);
          pendingScaleRef.current = null;
          setPendingScale(null);
        }
      }, 120);
    } else {
      if (zoomCommitTimerRef.current !== null) {
        window.clearTimeout(zoomCommitTimerRef.current);
        zoomCommitTimerRef.current = null;
      }
      pendingScaleRef.current = null;
      setPendingScale(null);
      setScale(clamped);
    }
  }, []);

  useEffect(() => () => {
    if (zoomCommitTimerRef.current !== null) {
      window.clearTimeout(zoomCommitTimerRef.current);
    }
  }, []);

  // 工具栏没有手势中心。换倍率前，保留当前页内的阅读中心，避免长文档退回数页。
  const prepareZoom = useCallback((mode: ZoomMode, nextScale: number) => {
    const position = capturePosition();
    if (mode === position.mode && nextScale === position.scale) return;
    interruptReadingJump();
    if (!position.center) return;
    const viewport = pageContainerRef.current;
    const bar = searchInputRef.current?.closest('.ds-pdf__search-bar')?.getBoundingClientRect();
    pendingRestoreRef.current = {
      page: currentPageRef.current,
      evidence: viewport && position.match ? captureVisibleEvidence(viewport, currentPageRef.current, bar) : undefined,
      position: { ...position, mode, scale: nextScale },
    };
  }, [capturePosition, interruptReadingJump]);

  const zoomFromToolbar = useCallback((next: number) => {
    prepareZoom('custom', clampScale(next));
    applyScale(next);
  }, [applyScale, prepareZoom]);

  const handleZoomIn = useCallback(() => {
    zoomFromToolbar((pendingScaleRef.current ?? scaleRef.current) + 0.25);
  }, [zoomFromToolbar]);

  const handleZoomOut = useCallback(() => {
    zoomFromToolbar((pendingScaleRef.current ?? scaleRef.current) - 0.25);
  }, [zoomFromToolbar]);

  const handleZoomSelect = useCallback((newScale: number) => {
    columnZoomBaselineRef.current = null;
    zoomFromToolbar(newScale);
    zoomMenuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    setShowZoomMenu(false);
  }, [zoomFromToolbar]);

  const handleZoomModeSelect = useCallback((mode: ZoomMode) => {
    if (zoomMenuRef.current?.contains(document.activeElement)) {
      zoomMenuRef.current.querySelector('button')?.focus({ preventScroll: true });
    }
    prepareZoom(mode, mode === 'fitWidth' ? 1 : scaleRef.current);
    columnZoomBaselineRef.current = null;
    // 丢弃去抖中的手动缩放，避免其延迟 commit 覆盖 fit 计算结果
    if (zoomCommitTimerRef.current !== null) {
      window.clearTimeout(zoomCommitTimerRef.current);
      zoomCommitTimerRef.current = null;
    }
    pendingScaleRef.current = null;
    setPendingScale(null);
    setZoomMode(mode);
    if (mode === 'fitWidth') {
      // 渲染模型下 scale=1 即适应宽度，可立即生效
      setScale(1.0);
    }
    setShowZoomMenu(false);
  }, [prepareZoom]);

  // 双栏论文双击空白/栏间留白（或按住 Alt 双击任意位置）：智能贴合单栏宽度并居中该栏，再次双击恢复原视图
  const handlePageDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (viewMode === 'dual') return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.closest(
          'a, button, input, textarea, select, .ds-pdf__select-btn, .ds-highlight-menu, .ds-pdf__highlight-rect, .ds-pdf__ref-preview-card',
        )
      ) {
        return;
      }
      // 保护双击选词：若未按住 Alt 且当前双击在文本层选出了词语，优先保留浏览器选词行为
      if (!e.altKey) {
        const selText = window.getSelection()?.toString().trim() ?? '';
        if (selText.length > 0 && target.closest('.react-pdf__Page__textContent')) {
          return;
        }
      }
      const pageEl = target.closest('.ds-pdf__page-crop-frame, .ds-pdf__page-wrapper') as HTMLElement | null;
      const viewport = pageContainerRef.current;
      if (!pageEl || !viewport) return;

      e.preventDefault();
      const pageRect = pageEl.getBoundingClientRect();
      const decision = computeColumnDoubleClickZoom({
        currentZoomMode: zoomMode,
        currentScale: pendingScaleRef.current ?? scaleRef.current,
        currentScrollLeft: viewport.scrollLeft,
        savedBaseline: columnZoomBaselineRef.current,
        clickClientX: e.clientX,
        pageRect: { left: pageRect.left, width: pageRect.width },
        viewportWidth: viewport.clientWidth,
      });

      if (decision.action === 'restore') {
        columnZoomBaselineRef.current = null;
        if (decision.zoomMode !== 'custom') {
          handleZoomModeSelect(decision.zoomMode);
        } else {
          applyScale(decision.nextScale);
        }
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            viewport.scrollLeft = decision.targetScrollLeft;
          });
        });
        return;
      }

      columnZoomBaselineRef.current = decision.baselineToSave;
      applyScale(decision.nextScale);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          viewport.scrollLeft = decision.targetScrollLeft;
        });
      });
    },
    [applyScale, handleZoomModeSelect, viewMode, zoomMode],
  );

  // fit 模式：基于容器尺寸与首页 scale=1 viewport 计算等效 scale。
  // 依赖容器尺寸/视图模式/旋转，窗口 resize 时自动重算。
  useEffect(() => {
    if (switchingDocument || switchingViewKey || zoomMode === 'custom') return;
    if (zoomMode === 'fitWidth') {
      setScale((prev) => (prev === 1.0 ? prev : 1.0));
      return;
    }
    if (!basePageSize || containerWidth <= 0 || containerHeight <= 0) return;

    const rotated = rotation % 180 !== 0;
    const baseW = rotated ? basePageSize.height : basePageSize.width;
    const baseH = rotated ? basePageSize.width : basePageSize.height;
    const ratio = baseH / baseW;

    let next = 1.0;
    if (zoomMode === 'fitPage') {
      // 整页可见：页面渲染高度 ≤ 容器可用高度，且不超过容器宽度
      const targetPageWidth = containerHeight / ratio;
      next = viewMode === 'dual'
        ? ((targetPageWidth + DUAL_PAGE_GAP) * 2) / containerWidth
        : targetPageWidth / containerWidth;
      next = Math.min(next, 1.0);
    } else if (zoomMode === 'actualSize') {
      // 实际大小：渲染宽度 = PDF pt 宽度（≈ 100% CSS px）
      next = viewMode === 'dual'
        ? ((baseW + DUAL_PAGE_GAP) * 2) / containerWidth
        : baseW / containerWidth;
    }

    const clamped = clampScale(next);
    setScale((prev) => (Math.abs(prev - clamped) < 0.005 ? prev : clamped));
  }, [switchingDocument, switchingViewKey, zoomMode, basePageSize, containerWidth, containerHeight, viewMode, rotation]);

  // 锚点缩放：以视口内 (clientX, clientY) 为锚点 commit 新 scale，
  // commit 后按比例补偿 scrollTop/scrollLeft，让锚点对应的文档位置尽量不动。
  // 说明：行高与 pageWidth 均正比于 scale，滚动内容近似整体线性缩放；
  // 视口 padding 等常量项带来的误差在可接受范围内。
  const applyAnchoredScale = useCallback((next: number, clientX: number, clientY: number) => {
    const viewport = pageContainerRef.current;
    const base = scaleRef.current;
    const clamped = clampScale(next);
    if (!viewport || clamped === base) {
      if (clamped !== base) applyScale(clamped);
      return;
    }
    const rect = viewport.getBoundingClientRect();
    const relX = clientX - rect.left;
    const relY = clientY - rect.top;
    const k = clamped / base;
    const targetTop = (viewport.scrollTop + relY) * k - relY;
    const targetLeft = (viewport.scrollLeft + relX) * k - relX;
    applyScale(clamped);
    // 双 rAF：等新 scale 完成渲染、虚拟列表按新行高重估后再补偿滚动
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        viewport.scrollTop = Math.max(0, targetTop);
        viewport.scrollLeft = Math.max(0, targetLeft);
      });
    });
  }, [applyScale]);

  // ========== 触屏双指捏合缩放 ==========
  // 捏合期间不重渲染 canvas：对页面容器做 CSS transform: scale 视觉预览
  // （transform-origin 取双指中心），touchend 一次性 commit 最终指距对应的
  // scale 并做滚动补偿，保持双指中心下的文档位置基本不动。
  useEffect(() => {
    const viewport = pageContainerRef.current;
    if (!viewport) return;

    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let isPinching = false;
    let previewRatio = 1;
    let centerX = 0;
    let centerY = 0;

    const getTouchDist = (touches: TouchList) => {
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.hypot(dx, dy);
    };

    const getTouchCenter = (touches: TouchList) => ({
      x: (touches[0].clientX + touches[1].clientX) / 2,
      y: (touches[0].clientY + touches[1].clientY) / 2,
    });

    const clearPreview = () => {
      const el = pagesTransformRef.current;
      if (el) {
        el.style.transform = '';
        el.style.transformOrigin = '';
        el.style.willChange = '';
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      isPinching = true;
      previewRatio = 1;
      pinchStartDist = getTouchDist(e.touches);
      // 预览以当前已布局的 scale 为基准（此期间不走 applyScale）
      flushPendingScale();
      pinchStartScale = scaleRef.current;
      const center = getTouchCenter(e.touches);
      centerX = center.x;
      centerY = center.y;
      const el = pagesTransformRef.current;
      if (el) {
        // transform-origin 取双指中心在内容元素坐标系中的位置：
        // 捏合期间视口不滚动（touchmove preventDefault），该点视觉保持不动
        const rect = el.getBoundingClientRect();
        el.style.transformOrigin = `${center.x - rect.left}px ${center.y - rect.top}px`;
        el.style.willChange = 'transform';
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!isPinching || e.touches.length !== 2) return;
      // 阻止滚动/原生页面缩放，由我们接管
      e.preventDefault();
      if (pinchStartDist <= 0) return;
      const center = getTouchCenter(e.touches);
      centerX = center.x;
      centerY = center.y;
      // 预览比例 clamp 到 commit 后允许的 scale 区间，避免松手回跳
      const raw = getTouchDist(e.touches) / pinchStartDist;
      previewRatio = Math.min(
        MAX_SCALE / pinchStartScale,
        Math.max(MIN_SCALE / pinchStartScale, raw)
      );
      const el = pagesTransformRef.current;
      if (el) {
        el.style.transform = `scale(${previewRatio})`;
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!isPinching || e.touches.length >= 2) return;
      isPinching = false;
      clearPreview();
      // touchend 一次性 commit 最终指距对应的 scale（锚定双指中心）
      const next = clampScale(pinchStartScale * previewRatio);
      if (next !== scaleRef.current) {
        applyAnchoredScale(next, centerX, centerY);
      }
    };

    const onTouchCancel = () => {
      if (!isPinching) return;
      isPinching = false;
      // 手势被系统打断：还原预览，不 commit
      clearPreview();
    };

    viewport.addEventListener('touchstart', onTouchStart, { passive: true });
    viewport.addEventListener('touchmove', onTouchMove, { passive: false });
    viewport.addEventListener('touchend', onTouchEnd, { passive: true });
    viewport.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      viewport.removeEventListener('touchstart', onTouchStart);
      viewport.removeEventListener('touchmove', onTouchMove);
      viewport.removeEventListener('touchend', onTouchEnd);
      viewport.removeEventListener('touchcancel', onTouchCancel);
      clearPreview();
    };
  }, [applyAnchoredScale, flushPendingScale]);

  // ========== 触屏双击缩放 + 轻点显隐工具栏 ==========
  // 双击（~300ms 内两次轻点）在「适应宽度(scale=1)」与 2× 间切换，锚点为点击位置；
  // 单次轻点（非链接/按钮/选区）延迟 320ms 确认非双击后 toggle 底部工具栏。
  useEffect(() => {
    const viewport = pageContainerRef.current;
    if (!viewport) return;

    let lastTapTime = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let moved = false;
    let multiTouch = false;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        multiTouch = true;
        return;
      }
      multiTouch = false;
      moved = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchStartTime = Date.now();
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length > 1) {
        multiTouch = true;
        return;
      }
      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;
      if (Math.hypot(dx, dy) > 12) moved = true;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (multiTouch || moved) return;
      if (Date.now() - touchStartTime > 350) return; // 长按不算轻点
      const touch = e.changedTouches[0];
      if (!touch) return;
      const target = e.target as HTMLElement | null;
      // 链接/按钮/输入框等交互元素不拦截（保持原生行为）
      if (
        target?.closest(
          'a, button, input, textarea, select, .ds-pdf__select-btn, .ds-highlight-menu, .ds-pdf__highlight-rect'
        )
      ) {
        return;
      }
      // 文本层选区激活时不触发（划词高亮流程优先，避免双击与选词冲突）
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim()) return;

      const now = Date.now();
      const isDoubleTap =
        now - lastTapTime < 300 &&
        Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 40;

      if (isDoubleTap) {
        lastTapTime = 0;
        if (chromeToggleTimerRef.current !== null) {
          window.clearTimeout(chromeToggleTimerRef.current);
          chromeToggleTimerRef.current = null;
        }
        // 阻止合成 click / 原生双击缩放
        if (e.cancelable) e.preventDefault();
        const current = scaleRef.current;
        const next = Math.abs(current - 1) < 0.01 ? 2 : 1;
        applyAnchoredScale(next, touch.clientX, touch.clientY);
        return;
      }

      lastTapTime = now;
      lastTapX = touch.clientX;
      lastTapY = touch.clientY;
      // 延迟确认非双击后再切换 chrome（避免双击缩放时工具栏闪动）
      if (chromeToggleTimerRef.current !== null) {
        window.clearTimeout(chromeToggleTimerRef.current);
      }
      chromeToggleTimerRef.current = window.setTimeout(() => {
        chromeToggleTimerRef.current = null;
        setChromeVisible((prev) => !prev);
      }, 320);
    };

    viewport.addEventListener('touchstart', onTouchStart, { passive: true });
    viewport.addEventListener('touchmove', onTouchMove, { passive: true });
    viewport.addEventListener('touchend', onTouchEnd, { passive: false });
    return () => {
      viewport.removeEventListener('touchstart', onTouchStart);
      viewport.removeEventListener('touchmove', onTouchMove);
      viewport.removeEventListener('touchend', onTouchEnd);
      if (chromeToggleTimerRef.current !== null) {
        window.clearTimeout(chromeToggleTimerRef.current);
        chromeToggleTimerRef.current = null;
      }
    };
  }, [applyAnchoredScale]);

  // ========== Ctrl/Cmd + 滚轮缩放 ==========
  // ★ 2026-06-12（审阅问题 FE-M2）：对齐桌面阅读器惯例（浏览器/Preview/Acrobat）。
  // passive: false 以阻止浏览器默认页面缩放；去抖 commit 避免 canvas 重渲染风暴。
  useEffect(() => {
    const viewport = pageContainerRef.current;
    if (!viewport) return;

    let lastWheelCommit = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      // 触控板捏合在浏览器中也表现为 ctrlKey+wheel，统一接管
      e.preventDefault();

      const step = e.deltaY < 0 ? 0.1 : -0.1;
      const next = (pendingScaleRef.current ?? scaleRef.current) + step;
      // 连续滚动去抖 commit（120ms），每 250ms 强制 commit 保证反馈
      const now = Date.now();
      if (now - lastWheelCommit >= 250) {
        lastWheelCommit = now;
        applyScale(next);
      } else {
        applyScale(next, { debounce: true });
      }
    };

    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [applyScale]);

  // 键盘快捷键（必须在 goToPage 定义之后）
  // Mod+F uses window capture while the PDF has focus-within so notes find
  // (document/window listeners) cannot steal it when the reader is focused.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const pdfHasFocus = (target: EventTarget | null) => {
      if (!isBackHostActive(container)) return false;
      if (!(target instanceof Node)) {
        return container === document.activeElement || container.contains(document.activeElement);
      }
      return container === target || container.contains(target);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // 框选的关闭、输入和菜单按键由框选层处理，不能同时触发翻页或关闭底下的面板。
      if (regionCaptureActive && (e.key === 'Escape' || (e.target instanceof Element && e.target.closest('.ds-pdf__capture-result')))) return;
      // 如果焦点在输入框中，忽略大部分快捷键
      const isInputFocused = document.activeElement?.tagName === 'INPUT' || 
                              document.activeElement?.tagName === 'TEXTAREA';
      
      // Ctrl/Cmd + F: 搜索
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        if (!pdfHasFocus(e.target) && !pdfHasFocus(document.activeElement)) return;
        e.preventDefault();
        e.stopPropagation();
        setShowSearch(true);
        setTimeout(() => searchInputRef.current?.focus(), 100);
        return;
      }
      
      // Window-capture listener: ignore non-search shortcuts unless PDF focused.
      if (!pdfHasFocus(e.target) && !pdfHasFocus(document.activeElement)) {
        return;
      }

      // Escape: 关闭搜索、取消引用扫描或关闭高亮/预览/导读菜单
      if (e.key === 'Escape') {
        if (isLocatingRef) {
          locateRefTokenRef.current++;
          setIsLocatingRef(false);
        }
        if (refPreviewCard) {
          setRefPreviewCard(null);
        }
        if (showPaperGuideMenu) {
          setShowPaperGuideMenu(false);
        }
        if (showSearch) {
          if (isComposingKeyEvent(e)) return;
          e.preventDefault();
          e.stopPropagation();
          dismissSearch();
          return;
        }
        if (showHighlightMenu) setShowHighlightMenu(false);
        if (highlightToolActive) setHighlightToolActive(false);
        return;
      }
      
      if (isInputFocused && document.activeElement !== searchInputRef.current) return;

      // Alt + ← / →：跨页跳转历史栈「返回原处 / 前进」（对标 Zotero / Sioyek）
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          handleJumpBack();
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          handleJumpForward();
          return;
        }
      }

      if (isInputFocused) return;

      // 划词激活态单键快捷动作（1-5 五色语义高亮 / N 写批注 / C 复制学术引文 / T 翻译 / E 精读解释）
      if (showHighlightMenu && pendingHighlight && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (canPersistAnnotations && rotation === 0) {
          if (e.key === '1') {
            e.preventDefault();
            addHighlight(HIGHLIGHT_COLORS.yellow);
            return;
          }
          if (e.key === '2') {
            e.preventDefault();
            addHighlight(HIGHLIGHT_COLORS.green);
            return;
          }
          if (e.key === '3') {
            e.preventDefault();
            addHighlight(HIGHLIGHT_COLORS.blue);
            return;
          }
          if (e.key === '4') {
            e.preventDefault();
            addHighlight(HIGHLIGHT_COLORS.red);
            return;
          }
          if (e.key === '5') {
            e.preventDefault();
            addHighlight(HIGHLIGHT_COLORS.purple);
            return;
          }
          if (lower === 'n') {
            e.preventDefault();
            addHighlightWithNote();
            return;
          }
        }
        if (lower === 'c') {
          e.preventDefault();
          handleCopyCitation();
          return;
        }
        if (lower === 't' || lower === 'e') {
          e.preventDefault();
          const selected = pendingHighlight.text;
          setShowHighlightMenu(false);
          container.dispatchEvent(
            new CustomEvent('pdf-selection-trigger-action', {
              detail: {
                action: lower === 't' ? 'translate' : 'explain',
                text: selected,
              },
            }),
          );
          return;
        }
      }

      // 进度条（role=slider）持有焦点时，翻页类按键交给它自己的 onKeyDown
      // 处理（本监听是容器上的原生监听，先于 React 合成事件触发，
      // 不做豁免会双跳一页）。
      const sliderFocused = Boolean(
        (e.target as HTMLElement | null)?.closest?.('.ds-pdf__progress-bar')
      );

      // 空格：按标准阅读器行为滚动一屏（Shift+空格向上），不再抢占为翻页。
      // 焦点在按钮/链接等可激活控件上时不拦截（空格应触发该控件）。
      if (e.key === ' ') {
        const active = document.activeElement as HTMLElement | null;
        if (active?.closest('button, a, select, [role="button"]')) return;
        const viewport = pageContainerRef.current;
        if (viewport) {
          e.preventDefault();
          const delta = viewport.clientHeight * 0.88 * (e.shiftKey ? -1 : 1);
          const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
          viewport.scrollBy({ top: delta, behavior: reduceMotion ? 'auto' : 'smooth' });
        }
        return;
      }

      // 翻页快捷键（双页模式按 spread ±2；封面偏移下首行为 [1] 单独成页）
      if (!sliderFocused && !e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        goToPage(
          e.key === 'ArrowLeft'
            ? getPrevNavigationPage(currentPageRef.current, viewModeRef.current, numPagesRef.current, coverOffsetRef.current)
            : getNextNavigationPage(currentPageRef.current, viewModeRef.current, numPagesRef.current, coverOffsetRef.current),
          { recordJump: false },
        );
      } else if (!sliderFocused && (e.key === 'PageUp' || e.key === 'PageDown')) {
        // ★ 明确语义：页面放大到一屏放不下时 PageUp/Down 滚一屏
        // （避免跳页略过当前页未读部分）；页面完整可见时按 spread/页翻页。
        e.preventDefault();
        const viewport = pageContainerRef.current;
        const pageEl = viewport?.querySelector(
          `[data-page-number="${currentPageRef.current}"]`
        );
        const action = resolvePageScrollKeyAction(
          pageEl?.getBoundingClientRect().height ?? 0,
          viewport?.clientHeight ?? 0
        );
        if (action === 'scroll' && viewport) {
          const delta = viewport.clientHeight * 0.88 * (e.key === 'PageUp' ? -1 : 1);
          const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
          viewport.scrollBy({ top: delta, behavior: reduceMotion ? 'auto' : 'smooth' });
        } else {
          goToPage(
            e.key === 'PageUp'
              ? getPrevNavigationPage(currentPageRef.current, viewModeRef.current, numPagesRef.current, coverOffsetRef.current)
              : getNextNavigationPage(currentPageRef.current, viewModeRef.current, numPagesRef.current, coverOffsetRef.current),
            { recordJump: false },
          );
        }
      } else if (!sliderFocused && e.key === 'Home') {
        e.preventDefault();
        goToPage(1);
      } else if (!sliderFocused && e.key === 'End') {
        e.preventDefault();
        goToPage(numPagesRef.current);
      }

      // 旋转：R 顺时针，Shift+R 逆时针
      if ((e.key === 'r' || e.key === 'R') && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (e.shiftKey) {
          handleRotateCcw();
        } else {
          handleRotate();
        }
      }
      
      // 缩放快捷键（stopPropagation 防止与 global.zoom-* 命令双重执行）
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        e.stopPropagation();
        handleZoomIn();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        e.stopPropagation();
        handleZoomOut();
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        // 重置为适应宽度（scale=1 即 fit width，且 resize 时保持自适应）
        handleZoomModeSelect('fitWidth');
      }
    };
    const handleModFCapture = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== 'f') return;
      if (!pdfHasFocus(e.target) && !pdfHasFocus(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      setShowSearch(true);
      setTimeout(() => searchInputRef.current?.focus(), 100);
    };

    // Capture Mod+F on window so notes find cannot steal it while PDF is focused.
    window.addEventListener('keydown', handleModFCapture, true);
    container.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleModFCapture, true);
      container.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    regionCaptureActive,
    showSearch,
    showHighlightMenu,
    highlightToolActive,
    showPaperGuideMenu,
    refPreviewCard,
    isLocatingRef,
    pendingHighlight,
    canPersistAnnotations,
    rotation,
    addHighlight,
    addHighlightWithNote,
    handleCopyCitation,
    handleJumpBack,
    handleJumpForward,
    goToPage,
    dismissSearch,
    handleRotate,
    handleRotateCcw,
    handleZoomIn,
    handleZoomOut,
    handleZoomModeSelect,
  ]);

  // ========== 壳层搜索转发 ==========
  // 文件预览窗（FilePreviewAppWindow）的 Cmd/Ctrl+F 通过自定义事件转发到
  // 本组件的全文搜索，与 EPUB 的 epub-preview-open-search 同构。
  // 依赖 file：无文档时根节点走空态分支、containerRef 为 null，文档就绪后再绑。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const openSearch = () => {
      setShowSearch(true);
      setTimeout(() => searchInputRef.current?.focus(), 100);
    };
    container.addEventListener('pdf-preview-open-search', openSearch);
    return () => container.removeEventListener('pdf-preview-open-search', openSearch);
  }, [file]);

  // ========== 键盘焦点保障 ==========
  // 分屏中的可见 PDF 也会加载。只有当前宿主可交互且页面上没有焦点时才接管键盘。
  useEffect(() => {
    if (numPages === 0) return;
    const container = containerRef.current;
    if (!isBackHostActive(container)) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      container.focus({ preventScroll: true });
    }
  }, [numPages]);

  // 点击阅读器内容（非输入控件）时把焦点收回容器，避免点击后快捷键失效
  const handleRootPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const container = containerRef.current;
    if (container && !container.contains(document.activeElement)) {
      container.focus({ preventScroll: true });
    }
  }, []);

  // 批注层外部超链接（DOI / arXiv / 参考文献 http(s) 链接）统一交由跨平台 openUrl 打开，
  // 避免 Tauri / Electron WebView 下裸 target="_blank" 被拦截或跳空窗
  const handleRootClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest('.react-pdf__Page__annotations a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    const rawHref = anchor.getAttribute('href')?.trim() ?? '';
    if (!/^(?:https?:|mailto:)/i.test(rawHref)) return;
    e.preventDefault();
    e.stopPropagation();
    void openUrl(rawHref);
  }, []);

  // 双页模式下页面宽度
  const pageWidth = viewMode === 'dual'
    ? (containerWidth * scale) / 2 - DUAL_PAGE_GAP
    : containerWidth * scale;
  const intrinsicPageWidth = rotation % 180 === 0 ? basePageSize?.width : basePageSize?.height;
  const zoomReadout = intrinsicPageWidth && containerWidth > 0
    ? (pendingScale === null ? pageWidth : (viewMode === 'dual'
      ? containerWidth * pendingScale / 2 - DUAL_PAGE_GAP
      : containerWidth * pendingScale)) / intrinsicPageWidth
    : pendingScale ?? scale;
  const themeClass = isDarkMode ? 'dark-mode' : '';

  // 移动 WebView（Android/iOS）多不支持 Fullscreen API：隐藏全屏入口
  const fullscreenSupported =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);
  // 窄屏/触屏隐藏双页入口（≤640 双页每页过窄不可读）
  const dualPageAvailable = !isSmallViewport && !isCoarsePointer;
  // 批注模式切换入口：有落盘通道、且文本层未被 prop 显式控制时提供
  const annotationToggleAvailable = canPersistAnnotations && enableTextSelection === undefined;

  // ========== 从设置读取渲染参数 ==========
  // DPR 上限来自设置（默认 2，Retina 清晰）；同时约束单边像素与总像素面积，
  // 对大幅面 A1/A2 CAD 图纸及高倍率缩放进一步收紧画布像素预算，杜绝 OOM 与 30s+ 卡死
  const isLargeFormatDocument = useMemo(
    () => isLargeFormatPdfPage(basePageSize?.width, basePageSize?.height),
    [basePageSize],
  );
  const renderDpr = useMemo(() => {
    const deviceDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const requestedDpr = Math.min(deviceDpr, pdfSettings.maxDevicePixelRatio);
    const rawRatio = basePageSize ? basePageSize.height / basePageSize.width : FALLBACK_PAGE_RATIO;
    const displayRatio = rotation % 180 !== 0 ? 1 / rawRatio : rawRatio;
    const capped = computeSafeRenderDpr({
      renderWidth: pageWidth,
      renderHeight: pageWidth * displayRatio,
      requestedDpr,
      intrinsicWidth: basePageSize?.width,
      intrinsicHeight: basePageSize?.height,
    });
    if (isScrolling && pdfSettings.enableScrollDprDowngrade) {
      return Math.min(pdfSettings.scrollDpr, capped);
    }
    return capped;
  }, [
    pageWidth,
    basePageSize,
    rotation,
    pdfSettings.maxDevicePixelRatio,
    pdfSettings.enableScrollDprDowngrade,
    pdfSettings.scrollDpr,
    isScrolling,
  ]);
  // 文本层/批注层渲染范围
  const textLayerRange = pdfSettings.textLayerRange;
  const annotationLayerRange = pdfSettings.annotationLayerRange;

  // 阅读进度百分比
  const readingProgress = numPages > 0 ? Math.round((currentPage / numPages) * 100) : 0;

  // ========== 进度条拖动跳页 ==========
  // pointerdown 捕获指针后拖动实时预览目标页码，松手 commit 跳页
  const progressPosToPage = useCallback((clientX: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || numPages <= 0) return 1;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.min(numPages, Math.max(1, Math.round(ratio * numPages) || 1));
  }, [numPages]);

  const handleProgressPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (numPages <= 0) return;
    scrubbingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrubPage(progressPosToPage(e.clientX, e.currentTarget));
  }, [numPages, progressPosToPage]);

  const handleProgressPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    setScrubPage(progressPosToPage(e.clientX, e.currentTarget));
  }, [progressPosToPage]);

  const handleProgressPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    const target = progressPosToPage(e.clientX, e.currentTarget);
    setScrubPage(null);
    goToPage(target);
  }, [progressPosToPage, goToPage]);

  const handleProgressPointerCancel = useCallback(() => {
    scrubbingRef.current = false;
    setScrubPage(null);
  }, []);

  // role=slider 键盘操作（WAI-ARIA slider pattern）：
  // ←/↓ 上一页、→/↑ 下一页（双页按 spread 步进）、PageUp/Down ±10 页、Home/End 首末页。
  // 容器级快捷键监听对 slider 焦点已豁免这些按键，此处不会双跳。
  const handleProgressKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (numPages <= 0) return;
    let target: number;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        target = getNextNavigationPage(currentPage, viewMode, numPages, coverOffset);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        target = getPrevNavigationPage(currentPage, viewMode, numPages, coverOffset);
        break;
      case 'PageUp':
        target = Math.max(1, currentPage - 10);
        break;
      case 'PageDown':
        target = Math.min(numPages, currentPage + 10);
        break;
      case 'Home':
        target = 1;
        break;
      case 'End':
        target = numPages;
        break;
      default:
        return;
    }
    e.preventDefault();
    goToPage(target);
  }, [numPages, currentPage, viewMode, coverOffset, goToPage]);

  // 双页行映射：标准配对 [1,2] [3,4] …；封面偏移 [1] [2,3] [4,5] …
  // （封面行独占 rowIndex 0，其余行以偶数页为行首，与 pdfPageNavigation 语义一致）
  const pageRowCount = useMemo(() => {
    if (viewMode !== 'dual') return numPages;
    if (coverOffset) return numPages > 0 ? 1 + Math.ceil((numPages - 1) / 2) : 0;
    return Math.ceil(numPages / 2);
  }, [viewMode, numPages, coverOffset]);

  const getRowPages = useCallback((rowIndex: number) => {
    if (viewMode === 'dual') {
      let first: number;
      if (coverOffset) {
        if (rowIndex === 0) return numPages >= 1 ? [1] : [];
        first = rowIndex * 2;
      } else {
        first = rowIndex * 2 + 1;
      }
      return [first, first + 1].filter(pageNum => pageNum <= numPages);
    }
    return [rowIndex + 1];
  }, [viewMode, numPages, coverOffset]);

  // 页码 → 虚拟行索引（getRowPages 的逆映射）
  const getRowIndexForPage = useCallback((pageNum: number) => {
    if (viewMode !== 'dual') return pageNum - 1;
    return coverOffset ? Math.floor(pageNum / 2) : Math.floor((pageNum - 1) / 2);
  }, [viewMode, coverOffset]);

  // ========== 虚拟行高估算 ==========
  // 使用缓存的每页真实宽高比（首页来自 viewport，其余页在渲染成功时记录），
  // 未知页回退到首页比例/A4，显著降低估算误差导致的滚动抖动。
  const defaultPageRatio = basePageSize
    ? basePageSize.height / basePageSize.width
    : FALLBACK_PAGE_RATIO;
  const defaultPageRatioRef = useRef(defaultPageRatio);
  defaultPageRatioRef.current = defaultPageRatio;

  const getPageDisplayRatio = useCallback((pageNum: number) => {
    const ratio = pageRatiosRef.current.get(pageNum) ?? defaultPageRatioRef.current;
    return rotation % 180 !== 0 ? 1 / ratio : ratio;
  }, [rotation]);

  // 页面渲染成功时记录真实宽高比（originalWidth/Height 为 scale=1 含页面固有旋转尺寸）与固有旋转角
  const handlePageLoadSuccess = useCallback((page: { pageNumber: number; originalWidth: number; originalHeight: number; rotate?: number }) => {
    if (!fileSourceKey.active) return;
    if (typeof page.rotate === 'number') {
      pageRotationsRef.current.set(page.pageNumber, ((page.rotate % 360) + 360) % 360);
    }
    if (page.originalWidth > 0 && page.originalHeight > 0) {
      pageRatiosRef.current.set(page.pageNumber, page.originalHeight / page.originalWidth);
    }
    const activeLock = programmaticJumpRef.current;
    if (
      activeLock && !activeLock.alignedToMatch &&
      shouldSuppressScrollPageSync(activeLock, performance.now()) &&
      Math.abs(page.pageNumber - activeLock.targetPage) <= 2
    ) {
      scrollToPageRef.current(activeLock.targetPage);
    }
  }, [fileSourceKey]);

  // shimmer 占位元素按页缓存：保持元素引用稳定，避免每次渲染新建 JSX
  // 导致 MemoPage 的 props 浅比较永远失败（memo 失效）
  const shimmerCacheRef = useRef<Map<number, React.ReactElement>>(new Map());
  const shimmerCacheKey = `${pageWidth}|${trimMargins ? 'trim' : 'full'}|${rotation}|${basePageSize ? `${basePageSize.width}x${basePageSize.height}` : '-'}`;
  const prevShimmerCacheKeyRef = useRef(shimmerCacheKey);
  if (prevShimmerCacheKeyRef.current !== shimmerCacheKey) {
    prevShimmerCacheKeyRef.current = shimmerCacheKey;
    shimmerCacheRef.current.clear();
  }
  const getPageShimmer = useCallback((pageNum: number) => {
    let el = shimmerCacheRef.current.get(pageNum);
    if (!el) {
      const ratio = getPageDisplayRatio(pageNum);
      const layout = computeTrimmedPageLayout(pageWidth, ratio, trimMargins);
      el = (
        <div
          className="ds-pdf__page-shimmer"
          style={{ width: layout.renderWidth, height: Math.floor(layout.renderWidth * ratio) }}
          aria-hidden="true"
        />
      );
      shimmerCacheRef.current.set(pageNum, el);
    }
    return el;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 缓存失效由 shimmerCacheKey 控制
  }, [shimmerCacheKey, getPageDisplayRatio]);

  // CancelablePdfCanvas 的 CSS 高度取整，估算与实测保持同一个像素基准。
  const estimateRowHeight = (ratio: number) =>
    Math.floor(computeTrimmedPageLayout(pageWidth, ratio, trimMargins).visibleHeight) + PAGE_ROW_GAP;

  const pageVirtualizer = useVirtualizer({
    count: pageRowCount,
    getScrollElement: () => pageContainerRef.current,
    estimateSize: (rowIndex) => {
      const rowPages = getRowPages(rowIndex);
      let ratio = 0;
      for (const pageNum of rowPages) {
        ratio = Math.max(ratio, getPageDisplayRatio(pageNum));
      }
      return estimateRowHeight(ratio > 0 ? ratio : getPageDisplayRatio(1));
    },
    overscan: scale >= 1.5 || isLargeFormatDocument ? 1 : pdfSettings.virtualizerOverscan,
    measureElement: measurePdfRow,
  });

  const pageVirtualItems = pageVirtualizer.getVirtualItems();

  // Reflow preserves the point at the viewport center, just as the page indicator does.
  useLayoutEffect(() => {
    captureResizeAnchorRef.current = () => {
      const viewport = pageContainerRef.current;
      if (!viewport || !initialScrollDoneRef.current || resizeAnchorRef.current) return;
      // ResizeObserver 此时已读到转屏后的高度；旧行高必须配转屏前的视口中心。
      const offset = viewport.scrollTop + containerHeight / 2;
      const item = pageVirtualizer.getVirtualItemForOffset(offset);
      if (item?.size) {
        resizeAnchorRef.current = {
          source: fileSourceKey,
          index: item.index,
          fraction: Math.min(1, Math.max(0, (offset - item.start) / item.size)),
        };
      }
    };
    return () => { captureResizeAnchorRef.current = null; };
  }, [containerHeight, fileSourceKey, pageVirtualizer]);

  useLayoutEffect(() => {
    if (pageRowCount === 0) return;
    // measure() 只使缓存失效。同步重算整列，避免已挂载行先上报新尺寸，
    // 导致视口上方的未挂载行继续沿用旧宽度的高度。
    pageVirtualizer.measure();
    pageVirtualizer.getTotalSize();
    if (!resizeAnchorRef.current) return;
    // 转屏锚点负责本次整列重排。浏览器派发 scroll 前，虚拟列表仍记着旧 scrollTop，
    // 此时不能让单行 ResizeObserver 的尺寸补偿覆盖刚恢复的位置。
    const previousAdjust = pageVirtualizer.shouldAdjustScrollPositionOnItemSizeChange;
    const resumeAdjust = () => {
      pageVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = previousAdjust;
    };
    pageVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
    // 在布局阶段触发测量更新，保证下一帧滚动时 DOM 已采用新的文档总高度。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(resumeAdjust);
      const anchor = resizeAnchorRef.current;
      resizeAnchorRef.current = null;
      const viewport = pageContainerRef.current;
      if (!viewport || !anchor || anchor.source !== fileSourceKey || anchor.index >= pageRowCount) return;
      const item = pageVirtualizer.measurementsCache[anchor.index];
      if (item) pageVirtualizer.scrollToOffset(item.start + item.size * anchor.fraction - viewport.clientHeight / 2);
    });
    return () => {
      cancelAnimationFrame(frame);
      resumeAdjust();
    };
    // rotation 影响页面布局高度（90°/270° 时宽高互换），需触发重新测量；
    // basePageSize 到位后行高估算基准变化，同样需要重估；
    // coverOffset / trimMargins 改变行配对或裁切高度，同样需要重排
  }, [pageRowCount, pageVirtualizer, pageWidth, containerWidth, viewMode, rotation, basePageSize, coverOffset, trimMargins, fileSourceKey]);

  useLayoutEffect(() => {
    const scheduleSettleStep = (lock: ProgrammaticJumpLock) => {
      if (jumpSettleRafRef.current !== null) {
        cancelAnimationFrame(jumpSettleRafRef.current);
      }
      jumpSettleRafRef.current = requestAnimationFrame(() => {
        jumpSettleRafRef.current = null;
        if (programmaticJumpRef.current !== lock || lock.alignedToMatch) return;
        const container = pageContainerRef.current;
        if (!container || pageRowCount === 0) {
          releaseProgrammaticJumpLock();
          return;
        }
        if (!container.clientWidth || !container.clientHeight) {
          lock.waitingForViewport = true;
          return;
        }
        const now = performance.now();
        if (!shouldSuppressScrollPageSync(lock, now) || lock.attempts >= 12) return;
        lock.attempts += 1;

        const targetEl = container.querySelector(`[data-page-number="${lock.targetPage}"]`);
        let needsRealign = true;
        if (targetEl) {
          const vpTop = container.getBoundingClientRect().top;
          const elTop = targetEl.getBoundingClientRect().top;
          const delta = Math.abs(elTop - vpTop);
          // 顶部误差 ≤ 24px（含视口 padding）且连续两帧 scrollTop 稳定即视为已落位
          const scrollStable =
            lock.lastAlignedScrollTop !== null &&
            Math.abs(container.scrollTop - lock.lastAlignedScrollTop) <= 2;
          if (delta <= 24 && scrollStable) {
            lock.stableFrames += 1;
            needsRealign = false;
            if (lock.stableFrames >= 2) return;
          } else {
            lock.stableFrames = 0;
          }
        } else {
          lock.stableFrames = 0;
        }

        if (needsRealign) {
          pageVirtualizer.scrollToIndex(lock.targetRow, { align: 'start' });
        }
        lock.lastAlignedScrollTop = container.scrollTop;

        if (jumpSettleTimerRef.current !== null) {
          window.clearTimeout(jumpSettleTimerRef.current);
        }
        jumpSettleTimerRef.current = window.setTimeout(() => {
          jumpSettleTimerRef.current = null;
          if (programmaticJumpRef.current === lock) {
            scheduleSettleStep(lock);
          }
        }, 50);
      });
    };

    scrollToPageRef.current = (pageNum: number) => {
      if (!pageContainerRef.current || pageRowCount === 0) return;
      resizeAnchorRef.current = null;
      const targetRow = getRowIndexForPage(pageNum);
      const existing = programmaticJumpRef.current;
      // 同一目标页在锁期内因行高测准触发的二次对齐：沿用当前锁并刷新位置
      if (existing && existing.targetPage === pageNum && existing.targetRow === targetRow) {
        pageVirtualizer.scrollToIndex(targetRow, { align: 'start' });
        existing.alignedToMatch = false;
        existing.lastAlignedScrollTop = pageContainerRef.current.scrollTop;
        existing.stableFrames = 0;
        scheduleSettleStep(existing);
        return;
      }
      releaseProgrammaticJumpLock();
      const lock = createProgrammaticJumpLock(
        ++programmaticJumpTokenRef.current,
        pageNum,
        targetRow,
        performance.now(),
      );
      programmaticJumpRef.current = lock;
      // 瞬时定位 + 多帧稳定对齐：防止深页跳转时未测量行高估算变化引发 scrollTop 回弹与 currentPage 漂移
      pageVirtualizer.scrollToIndex(targetRow, { align: 'start' });
      lock.lastAlignedScrollTop = pageContainerRef.current.scrollTop;
      scheduleSettleStep(lock);
    };
    return () => {
      releaseProgrammaticJumpLock();
      scrollToPageRef.current = () => {};
    };
  }, [pageRowCount, pageVirtualizer, getRowIndexForPage, fileSourceKey, releaseProgrammaticJumpLock]);

  useLayoutEffect(() => {
    // Reuse the in-page history alignment once virtual rows are available.
    // A newer page request or an explicit jump always owns navigation.
    const saved = persistedViewStateRef.current;
    if (!switchingDocument && !initialScrollDoneRef.current && !pendingRestoreRef.current
      && pageRowCount > 0 && saved?.center && saved.page && saved.page <= numPages
      && (initialPage === undefined || initialPage + 1 === saved.page)) {
      initialScrollDoneRef.current = true;
      replacedDocumentRef.current = false;
      pendingRestoreRef.current = {
        page: saved.page,
        position: { mode: zoomModeRef.current, scale: scaleRef.current, center: saved.center },
      };
    }
    const target = pendingRestoreRef.current;
    const center = target?.position?.center;
    if (!target || !center) {
      pendingRestoreRef.current = null;
      return;
    }
    let frame = 0;
    let stable = 0;
    let requestedPage = false;
    const deadline = performance.now() + PROGRAMMATIC_JUMP_LOCK_TTL_MS;
    const restore = () => {
      const viewport = pageContainerRef.current;
      if (!viewport || pendingRestoreRef.current !== target || !fileSourceKey.active) return;
      const bar = target.evidence && searchInputRef.current?.closest('.ds-pdf__search-bar')?.getBoundingClientRect();
      const result = alignReadingCenter(viewport, target.page, center, target.evidence, bar);
      if (result === 'unmounted') {
        if (!requestedPage) scrollToPageRef.current(target.page);
        requestedPage = true;
      } else {
        const lock = programmaticJumpRef.current;
        if (lock?.targetPage === target.page) lock.alignedToMatch = true;
      }
      stable = result === 'stable' ? stable + 1 : 0;
      if (stable >= 3 || performance.now() >= deadline) pendingRestoreRef.current = null;
      else frame = requestAnimationFrame(restore);
    };
    restore();
    return () => cancelAnimationFrame(frame);
  }, [jumpHistory, fileSourceKey, pageWidth, zoomMode, pageRowCount, numPages, switchingDocument, initialPage]);

  // 在 scrollToPageRef 更新后注册命令。父组件可能在注册回调中立即请求定位。
  useEffect(() => {
    if (onRegisterCommands) {
      onRegisterCommands({
        markQuoteLocated,
        jumpToPage: (pageIndex: number) => {
          if (!fileSourceKey.active || !numPagesRef.current) return;
          ++outlineRequestRef.current;
          const targetPage = Math.max(1, Math.min(pageIndex + 1, numPagesRef.current));
          setChromeVisible(true);
          initialScrollDoneRef.current = true;
          goToPageRef.current(targetPage, { forceJump: true });
          flashAgentFocusPage(targetPage);
        }
      });
    }
  }, [fileSourceKey, onRegisterCommands, flashAgentFocusPage, markQuoteLocated]);

  // 用户手动滚动/触控立即解除程序化跳页锁，确保绝不与用户抢滚动权
  useEffect(() => {
    const container = pageContainerRef.current;
    if (!container) return;
    const cancelLockOnUserScroll = () => {
      interruptReadingJump();
      resizeAnchorRef.current = null;
      if (programmaticJumpRef.current) {
        releaseProgrammaticJumpLock();
      }
    };
    container.addEventListener('wheel', cancelLockOnUserScroll, { passive: true });
    container.addEventListener('touchstart', cancelLockOnUserScroll, { passive: true });
    const cancelLockOnKeyboardScroll = (event: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        cancelLockOnUserScroll();
      }
    };
    container.addEventListener('pointerdown', cancelLockOnUserScroll, { passive: true });
    container.addEventListener('keydown', cancelLockOnKeyboardScroll);
    return () => {
      container.removeEventListener('wheel', cancelLockOnUserScroll);
      container.removeEventListener('touchstart', cancelLockOnUserScroll);
      container.removeEventListener('pointerdown', cancelLockOnUserScroll);
      container.removeEventListener('keydown', cancelLockOnKeyboardScroll);
    };
  }, [fileSourceKey, numPages, releaseProgrammaticJumpLock, interruptReadingJump]);

  // ========== 跨插件互操作：语义锚点定位 + 页边反向链接（Interop Protocol v1） ==========
  // 本阅读器可被识别的资源 id：DSTU sourceId、路径末段与 VFS resourceId（异步解析）
  const [vfsAlias, setVfsAlias] = useState<{ path: string; id: string } | null>(null);
  const vfsNodeResourceId = vfsAlias?.path === resourcePath ? vfsAlias?.id : undefined;
  useEffect(() => {
    setVfsAlias(null);
    if (!resourcePath) return;
    let cancelled = false;
    void dstu.get(resourcePath).then((result) => {
      if (cancelled || !result.ok) return;
      const id = result.value?.resourceId;
      if (typeof id === 'string' && id.trim()) setVfsAlias({ path: resourcePath, id: id.trim() });
    }).catch(() => {
      // 解析失败只影响 VFS 别名匹配，不影响 DSTU id 匹配
    });
    return () => {
      cancelled = true;
    };
  }, [resourcePath]);

  const interopResourceId = selectionSourceId ?? resourceIdFromDstuPath(resourcePath) ?? undefined;
  const matchedResourceIds = useMemo(() => {
    const ids = [selectionSourceId, resourceIdFromDstuPath(resourcePath), resourcePath, vfsNodeResourceId]
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id) => id.trim());
    return Array.from(new Set(ids));
  }, [selectionSourceId, resourcePath, vfsNodeResourceId]);
  const matchedResourceKey = JSON.stringify(matchedResourceIds);

  // Verify only the page selected in the library. User input, a newer
  // request or a source change interrupts the jump, including an in-flight read.
  useEffect(() => {
    if (showSearch) {
      pendingLibraryRef.current = null;
      setLibraryHit(null);
    }
  }, [showSearch]);

  useEffect(() => {
    const doc = pdfDocRef.current;
    if (switchingDocument || !numPages || !doc) return;
    const host = containerRef.current?.closest<HTMLElement>('[data-wb-window-id], [data-library-search-host]');
    const windowId = host?.dataset.wbWindowId ?? host?.dataset.librarySearchHost;
    if (!windowId) return;
    return receiveLibraryPdfSearch(windowId, matchedResourceIds, target => {
      clearSearchResults();
      setShowSearch(false);
      setSearchQuery('');
      setLibraryHit(null);
      const request = { ...target };
      pendingLibraryRef.current = request;
      const current = () => pendingLibraryRef.current === request && pdfDocRef.current === doc && fileSourceKey.active;
      const fallback = () => {
        if (!current()) return;
        pendingLibraryRef.current = null;
        showGlobalNotification('warning', t('pdf:toolbar.library_excerpt_changed'));
        setSearchQuery(target.query);
        setShowSearch(true);
      };
      const verify = async () => {
        const pageIndex = target.page;
        if (pageIndex > doc.numPages) return fallback();
        const page = await doc.getPage(pageIndex);
        if (!current()) return;
        const text = await page.getTextContent();
        if (!current()) return;
        const matches = collectPageSearchMatches(
          text.items as Array<{ str?: string; hasEOL?: boolean }>, target.query.trim().toLowerCase(),
        );
        const matchIndex = findLibraryPdfHit(
          matches.offsets.map(offset => ({ pageIndex, text: matches.text, offset })), target,
        );
        if (matchIndex < 0) return fallback();
        const ranges = new Map<number, SearchItemRange[]>();
        for (const [item, entries] of matches.itemRanges) {
          const selected = entries.filter(entry => entry.matchOrdinal === matchIndex);
          if (selected.length) ranges.set(item, selected);
        }
        initialScrollDoneRef.current = true;
        goToPageRef.current(pageIndex, { forceJump: true });
        // The ordinary search observer handles virtualized text layers,
        // zoom and scroll interruption without a second scroll controller.
        pendingCenterRef.current = true;
        setLibraryHit({ pageIndex, matchIndex, ranges });
      };
      void verify().catch(fallback);
    });
  }, [switchingDocument, numPages, matchedResourceIds, clearSearchResults, fileSourceKey, t]);

  // 定位脉冲：pointer-events: none（CSS），绝不挡住下方划词 / 点击；1800ms 自动淡出
  useEffect(() => setAutoExcerptActive(false), [fileSourceKey, resourcePath]);
  const anchorPulseOverlay = usePdfAnchorReveal({
    documentKey: fileSourceKey,
    focusScopeId,
    resourceIds: matchedResourceIds,
    containerRef,
    viewportRef: pageContainerRef,
    // 源变化的首帧仍可能留着旧 numPages，不能用它裁剪新文档的定位页码。
    numPages: switchingDocument ? 0 : numPages,
    onRevealFeedback: (feedback) => {
      if (feedback.status === 'exact') markQuoteLocated(feedback.page);
      if (feedback.status !== 'degraded') return;
      const { reason, page, requestedPage } = feedback;
      const message = reason === 'out-of-range'
        ? t('pdf:interop.out_of_range', { page, requestedPage })
        : reason === 'quote-unlocated'
          ? t('pdf:interop.quote_unlocated', { page })
          : t('pdf:interop.page_timeout', { page });
      const resourceId = interopResourceId ?? matchedResourceIds[0] ?? 'unknown';
      const scope = feedback.targetScopeId ? `:${feedback.targetScopeId}` : '';
      showGlobalNotification('warning', message, undefined, { replaceKey: `pdf-anchor-reveal:${resourceId}${scope}` });
    },
    onNavigate: (targetPage) => {
      initialScrollDoneRef.current = true;
      goToPage(targetPage, { forceJump: true, withinPage: true });
    },
  });
  const displayedAnchorPulse = anchorPulseOverlay && rotateNormalizedRect(anchorPulseOverlay.rect, rotation);

  // 页边反向链接：查询 + 订阅变更（查询序号防止旧响应覆盖新结果）
  const [anchorEdges, setAnchorEdges] = useState<AnchorEdgeRecord[]>([]);
  useEffect(() => {
    setAnchorEdges([]);
    if (matchedResourceIds.length === 0) return;
    const kernel = getAppKernel();
    const ids = matchedResourceIds;
    const idSet = new Set(ids);
    let disposed = false;
    let querySeq = 0;
    const load = () => {
      const seq = ++querySeq;
      void kernel.anchors
        .queryAnchorEdgesByTarget({ targetResourceIds: ids, targetKind: 'pdf' })
        .then((edges) => {
          if (!disposed && seq === querySeq) setAnchorEdges(edges);
        })
        .catch(() => {
          // 反向链接是增强信息：查询失败保持现状
        });
    };
    load();
    const unsubscribe = kernel.anchors.subscribeAnchorEdgesChanged((detail) => {
      if (detail.targetResourceIds.length === 0 || detail.targetResourceIds.some((id) => idSet.has(id))) load();
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matchedResourceKey 是 matchedResourceIds 的稳定摘要
  }, [matchedResourceKey]);
  const edgesByPage = useMemo(() => groupPdfAnchorEdgesByPage(anchorEdges), [anchorEdges]);

  // ★ 2026-06-12（代理 3 审阅 H3）：恢复初始页（阅读进度）。
  // 旧实现 initialPage 只初始化 currentPage 状态，从不滚动视口：
  // 恢复进度时视口停在第 1 页而页码显示第 N 页，用户一滚动
  // 进度即被覆盖为第 1 页。文档首次就绪时一次性跳转（瞬时，非平滑）。
  // （initialScrollDoneRef 声明已上移至文档源重置逻辑处）
  useEffect(() => {
    // The first render of a replacement document still has the old page count.
    if (switchingDocument || initialScrollDoneRef.current) return;
    if (numPages === 0 || pageRowCount === 0) return;
    initialScrollDoneRef.current = true;
    const effectiveTargetZeroBased = initialPage ?? ((persistedViewStateRef.current?.page ?? 1) - 1);
    if (effectiveTargetZeroBased > 0 || replacedDocumentRef.current) {
      replacedDocumentRef.current = false;
      const targetPage = Math.min(effectiveTargetZeroBased + 1, numPages);
      currentPageRef.current = targetPage;
      setCurrentPage(targetPage);
      const raf1 = requestAnimationFrame(() => {
        if (fileSourceKey.active && currentPageRef.current === targetPage) scrollToPageRef.current(targetPage);
      });
      return () => {
        cancelAnimationFrame(raf1);
      };
    }
  }, [fileSourceKey, switchingDocument, numPages, pageRowCount, initialPage]);

  // 滚动监听：使用虚拟列表数据更新当前页码，避免频繁 DOM 查询。
  // 在 document 上捕获滚动、事件发生时再比对当前页面容器：滚动视口由 CustomScrollArea
  //（OverlayScrollbars）初始化时替换，直接挂在当时的 ref 元素上会挂到旧元素，
  // 之后滚动 / 引用跳页都不再更新页码（页码框停在 1）。
  useEffect(() => {
    if (numPages === 0) return;

    let rafId: number;

    const handleScroll = (event: Event) => {
      const container = pageContainerRef.current;
      if (!container || event.target !== container) return;

      // 程序化跳页稳定期内，虚拟列表测高触发的 scroll 回弹不得覆写 currentPage，
      // 也不触发滚动 DPR 降级重绘；交由跳页稳定器把目标行对齐到视口顶。
      // Layout corrections can scroll again after settling. Only user navigation yields the selected page.
      if (programmaticJumpRef.current || resizeAnchorRef.current || pendingRestoreRef.current) return;

      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
      }
      setScrollingState(true);
      // 开启滚动降级时，停止 250ms 后恢复高清重渲；未开启维持 120ms 页码结算节奏
      scrollIdleTimerRef.current = window.setTimeout(() => {
        setScrollingState(false);
      }, scrollDprDowngradeEnabled ? 250 : 120);

      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        if (programmaticJumpRef.current || resizeAnchorRef.current || pendingRestoreRef.current) return;
        const items = pageVirtualizer.getVirtualItems();
        if (items.length === 0) return;

        // 视口中线落在哪一页就是当前页。旧判定「页中线越过视口中线」在页高于视口时
        // 会滞后一页：跳到第 4 页（页顶贴住视口顶）页码框仍显示 3
        const targetOffset = container.scrollTop + container.clientHeight / 2;
        let activeRow = items[0];
        for (const item of items) {
          if (item.start <= targetOffset) {
            activeRow = item;
          } else {
            break;
          }
        }

        const rowPages = getRowPages(activeRow.index);
        const current = currentPageRef.current;
        const visiblePage = rowPages.includes(current) ? current : rowPages[0];
        if (visiblePage && visiblePage !== currentPageRef.current) {
          currentPageRef.current = visiblePage;
          setCurrentPage(visiblePage);
          onPageChangeRef.current?.(visiblePage - 1);
        }
      });
    };

    document.addEventListener('scroll', handleScroll, { passive: true, capture: true });
    return () => {
      document.removeEventListener('scroll', handleScroll, { capture: true });
      cancelAnimationFrame(rafId);
      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
        scrollIdleTimerRef.current = null;
      }
      setScrollingState(false);
    };
  }, [getRowPages, numPages, pageVirtualizer, setScrollingState, scrollDprDowngradeEnabled]);

  // 缩略图宽度与 DPR 从设置读取
  const thumbnailWidth = pdfSettings.thumbnailWidth;
  const thumbnailDpr = pdfSettings.thumbnailDpr;

  // ≤640：缩略图改为全宽 3 列网格（内联子屏），单元宽度按 viewer 宽度均分
  const useOverlaySidebar = isSmallViewport || (toolbarWidth > 0 && toolbarWidth < 440);
  const thumbnailColumns = useOverlaySidebar ? 3 : 1;
  // 内联子屏占满 viewer（≈ 内容视口完整宽度），
  // 减去面板左右 padding(16×2) 与列间距(8×2) 后三等分
  const effectiveThumbnailWidth = useOverlaySidebar
    ? Math.max(72, Math.floor((viewportFullWidth - 32 - 16) / 3))
    : thumbnailWidth;
  const thumbnailRowHeight = Math.ceil(effectiveThumbnailWidth * 1.414) + 40; // 加上页码高度
  const thumbnailRowCount = sidebarMode === 'thumbnails'
    ? Math.ceil(numPages / thumbnailColumns)
    : 0;

  const thumbnailVirtualizer = useVirtualizer({
    count: thumbnailRowCount,
    getScrollElement: () => thumbnailsContainerRef.current,
    estimateSize: () => thumbnailRowHeight,
    overscan: pdfSettings.thumbnailOverscan,
    measureElement: measurePdfRow,
  });

  const thumbnailItems = thumbnailVirtualizer.getVirtualItems();

  useEffect(() => {
    if (sidebarMode !== 'thumbnails' || numPages === 0) return;
    const rafId = requestAnimationFrame(() => thumbnailVirtualizer.measure());
    return () => cancelAnimationFrame(rafId);
  }, [sidebarMode, numPages, thumbnailVirtualizer, effectiveThumbnailWidth, thumbnailColumns]);

  // 缩略图面板跟随当前页滚动（align: auto 仅在目标不可见时滚动）
  useEffect(() => {
    if (sidebarMode !== 'thumbnails' || numPages === 0 || thumbnailRowCount === 0) return;
    const rafId = requestAnimationFrame(() => {
      const rowIndex = Math.floor((currentPage - 1) / thumbnailColumns);
      thumbnailVirtualizer.scrollToIndex(
        Math.min(Math.max(rowIndex, 0), thumbnailRowCount - 1),
        { align: 'auto' }
      );
    });
    return () => cancelAnimationFrame(rafId);
  }, [currentPage, sidebarMode, numPages, thumbnailVirtualizer, thumbnailColumns, thumbnailRowCount]);

  // 切换侧边栏模式
  const toggleSidebar = useCallback((mode: SidebarMode) => {
    setSidebarMode(prev => prev === mode ? 'none' : mode);
  }, []);

  // 渲染目录项（递归）。key 使用路径索引（title 可重复会碰撞）；
  // 当前章节随滚动高亮（aria-current + .active）。
  // onNavigate：移动端内联子屏点击条目跳页后关闭面板。
  const renderOutlineItem = (
    item: OutlineItem,
    depth: number,
    path: string,
    onNavigate?: () => void
  ): React.ReactNode => {
    const isActive = activeOutlinePath === path;
    return (
      <div key={path}>
        <DsButton
          variant="ghost"
          size="sm"
          data-depth={depth}
          className={`ds-outline-item ${isActive ? 'active' : ''}`}
          style={{ paddingLeft: `${12 + depth * 12}px` }}
          aria-current={isActive ? 'true' : undefined}
          onClick={() => {
            void handleOutlineClick(item, path);
            onNavigate?.();
          }}
        >
          {item.title}
        </DsButton>
        {item.items && item.items.map((child, idx) =>
          renderOutlineItem(child, depth + 1, `${path}.${idx}`, onNavigate)
        )}
      </div>
    );
  };

  // 目录侧栏打开/当前章节变化时，把当前章节滚入可视区（nearest，避免大幅跳动）
  useEffect(() => {
    if (sidebarMode !== 'outline' || !activeOutlinePath) return;
    const rafId = requestAnimationFrame(() => {
      containerRef.current
        ?.querySelector('.ds-outline-item[aria-current="true"]')
        ?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(rafId);
  }, [sidebarMode, activeOutlinePath]);

  // 触屏单页模式把「选页」放入固定工具栏，避免每一页的复选框盖住教材内容。
  const selectInToolbar = isCoarsePointer && viewMode === 'single';
  const renderPageSelection = useCallback((pageNum: number) => {
    if (!enableStudyControls || !onToggleSelectPage || !numPages) return null;
    const isSelected = selectedPages?.has(pageNum) ?? false;
    return (
      <DsButton
        variant="ghost"
        size="sm"
        type="button"
        className={`ds-pdf__select-btn ${isSelected ? 'selected' : ''}`}
        onClick={() => onToggleSelectPage(pageNum)}
        aria-pressed={isSelected}
        aria-label={isSelected ? t('textbook:deselect_page') : t('textbook:select_page')}
      >
        <span className="ds-pdf__select-checkbox" />
        {typeof maxSelections === 'number' && selectedPages && selectedPages.size > 0 ? (
          <span className="ds-pdf__select-btn-text">{selectedPages.size}/{maxSelections}</span>
        ) : selectInToolbar && (
          <span className="ds-pdf__select-btn-text">{t('pdf:toolbar.select_page_short')}</span>
        )}
      </DsButton>
    );
  }, [enableStudyControls, maxSelections, numPages, onToggleSelectPage, selectedPages, selectInToolbar, t]);

  const renderPage = useCallback((pageNum: number) => {
    // 搜索高亮激活时即使用户关闭了文本选择也临时渲染文本层（否则命中不可见）
    const enableTextLayer =
      (resolvedEnableTextSelection || searchHighlightActive || libraryHit?.pageIndex === pageNum) &&
      Math.abs(pageNum - currentPage) <= textLayerRange;
    const enableAnnotationLayer =
      pdfSettings.enableAnnotationLayerByDefault &&
      Math.abs(pageNum - currentPage) <= annotationLayerRange;
    const pageSearchRanges = searchHighlightActive ? searchRangesByPage.get(pageNum)
      : libraryHit?.pageIndex === pageNum ? libraryHit.ranges : undefined;
    const customTextRenderer = pageSearchRanges
      ? getPageSearchTextRenderer(pageSearchRanges)
      : ligatureTextRenderer;
    // 用户未手动旋转（rotation === 0）时传 undefined 让 react-pdf 沿用页面固有 /Rotate；
    // 用户手动旋转时在固有 /Rotate 基础上叠加，避免 /Rotate 90 页面被强制打回 0° 引发高亮导出漂移。
    const effectivePageRotate =
      rotation === 0
        ? undefined
        : ((pageRotationsRef.current.get(pageNum) ?? 0) + rotation) % 360;
    const pageBacklinksCandidate = edgesByPage.get(pageNum);
    const pageBacklinks = pageBacklinksCandidate && pageBacklinksCandidate.total > 0 ? pageBacklinksCandidate : null;
    const trimmedLayout = computeTrimmedPageLayout(
      pageWidth,
      getPageDisplayRatio(pageNum),
      trimMargins,
    );

    const pageControls = !selectInToolbar && enableStudyControls && onToggleSelectPage && (
      <div className="ds-pdf__page-overlay">{renderPageSelection(pageNum)}</div>
    );

    const innerPageWrapper = (
      <div
        key={trimMargins ? undefined : pageNum}
        id={`pdf-page-${pageNum}`}
        className={`ds-pdf__page-wrapper${agentFocusPage === pageNum ? ' ds-pdf__page-wrapper--agent-focus' : ''}`}
        data-page-number={pageNum}
        data-page-rotation={rotation}
        style={
          trimMargins
            ? {
                width: trimmedLayout.renderWidth,
                marginLeft: trimmedLayout.offsetX,
                marginRight: trimmedLayout.offsetX,
                marginTop: trimmedLayout.offsetY,
                marginBottom: trimmedLayout.offsetY,
              }
            : undefined
        }
      >
        {/* ★ 2026-07-08（审计 M2）：旋转改用 pdf.js 的 rotate 属性（参与布局），
            替代 CSS transform（不改变布局盒，导致虚拟列表测量与实际视觉高度不一致、
            相邻页重叠，且高亮取词坐标错位） */}
        <MemoPage
          pageNumber={pageNum}
          width={trimmedLayout.renderWidth}
          renderMode="none"
          renderTextLayer={enableTextLayer}
          renderAnnotationLayer={enableAnnotationLayer}
          rotate={effectivePageRotate}
          devicePixelRatio={renderDpr}
          onLoadSuccess={handlePageLoadSuccess}
          customTextRenderer={customTextRenderer}
          loading={getPageShimmer(pageNum)}
        >
          {renderCancelablePdfCanvas}
        </MemoPage>

        {/* 高亮覆盖层 — v2 为 0–1 相对坐标（按百分比渲染，尺寸无关）；
            历史数据（无 coordVersion）按旧逻辑乘以当前 scale 兜底 */}
        {getPageHighlights(pageNum).map(hl => {
          const hasComment = Boolean(hl.comment?.trim());
          const rectTitle = hasComment ? `${hl.text}\n— ${hl.comment}` : hl.text;
          return (
            // data-highlight-id：批注列表精确定位（focusHighlight）用它找到高亮块
            <div key={hl.id} className="ds-pdf__highlight-layer" data-highlight-id={hl.id}>
              {hl.rects.map((stored, idx) => {
                const rotated = hl.coordVersion === 2 && rotation !== 0
                  ? rotateNormalizedRect({ x: stored.x, y: stored.y, w: stored.width, h: stored.height }, rotation)
                  : undefined;
                const rect = rotated ? { x: rotated.x, y: rotated.y, width: rotated.w, height: rotated.h } : stored;
                return <div
                  key={idx}
                  className={`ds-pdf__highlight-rect${hasComment ? ' ds-pdf__highlight-rect--has-comment' : ''}${focusedHighlightId === hl.id ? ' ds-pdf__highlight-rect--focus' : ''}`}
                  style={
                    hl.coordVersion === 2
                      ? {
                          left: `${rect.x * 100}%`,
                          top: `${rect.y * 100}%`,
                          width: `${rect.width * 100}%`,
                          height: `${rect.height * 100}%`,
                          backgroundColor: hl.color,
                        }
                      : {
                          left: rect.x * scale,
                          top: rect.y * scale,
                          width: rect.width * scale,
                          height: rect.height * scale,
                          backgroundColor: hl.color,
                        }
                  }
                  title={rectTitle}
                  // 触屏 → 底部轻量操作条；桌面 → 锚定高亮块的改色/批注/删除浮层
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isCoarsePointer) {
                      setActiveHighlightAnchor(null);
                    } else {
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setActiveHighlightAnchor({ x: r.left + r.width / 2, top: r.top, bottom: r.bottom });
                    }
                    setEditingHighlightNoteId(null);
                    setActiveHighlightId(prev => (prev === hl.id ? null : hl.id));
                  }}
                />;
              })}
            </div>
          );
        })}

        {pageBacklinks && (
          <PdfLinkedExcerptTintLayer
            resourceId={interopResourceId}
            aliasResourceIds={matchedResourceIds}
            page={pageNum}
            rotation={rotation}
            edges={pageBacklinks.edges}
            isDark={isDarkMode || isDarkReading}
          />
        )}

        {anchorPulseOverlay && displayedAnchorPulse && anchorPulseOverlay.page === pageNum && (
          <div
            key={anchorPulseOverlay.key}
            className="ds-pdf__anchor-pulse"
            data-testid="pdf-anchor-pulse"
            aria-hidden="true"
            style={{
              left: `${displayedAnchorPulse.x * 100}%`,
              top: `${displayedAnchorPulse.y * 100}%`,
              width: `${displayedAnchorPulse.w * 100}%`,
              height: `${displayedAnchorPulse.h * 100}%`,
            }}
          />
        )}

        {pageBacklinks && (
          <React.Suspense fallback={null}>
            <PdfPageMarginBacklinks
              summary={pageBacklinks}
              page={pageNum}
              offsetForPageControls={enableStudyControls}
            />
          </React.Suspense>
        )}

        {!trimMargins && pageControls}
      </div>
    );

    if (!trimMargins) {
      return innerPageWrapper;
    }

    return (
      <div
        key={pageNum}
        className="ds-pdf__page-crop-frame"
        style={{ width: trimmedLayout.visibleWidth }}
      >
        {innerPageWrapper}
        {pageControls}
      </div>
    );
  }, [
    agentFocusPage,
    anchorPulseOverlay,
    displayedAnchorPulse,
    edgesByPage,
    annotationLayerRange,
    currentPage,
    enableStudyControls,
    focusedHighlightId,
    resolvedEnableTextSelection,
    pdfSettings.enableAnnotationLayerByDefault,
    getPageDisplayRatio,
    getPageShimmer,
    getPageHighlights,
    handlePageLoadSuccess,
    onToggleSelectPage,
    renderPageSelection,
    selectInToolbar,
    interopResourceId,
    isCoarsePointer,
    isDarkMode,
    isDarkReading,
    matchedResourceIds,
    pageWidth,
    renderDpr,
    rotation,
    scale,
    searchHighlightActive,
    libraryHit,
    searchRangesByPage,
    textLayerRange,
    trimMargins,
  ]);

  // 底部阅读进度条上的批注热力与搜索命中微刻度点
  const progressBarTicks = useMemo(
    () =>
      buildProgressBarTicks({
        numPages,
        highlights,
        searchResults,
        searchActive: searchHighlightActive,
      }),
    [numPages, highlights, searchResults, searchHighlightActive],
  );

  // 延迟挂载缩略图 PDF.js Canvas：等待侧栏 180ms GPU 滑入完成后再启动缩略图渲染，
  // 避免滑入动画期间与 PDF.js worker 抢占主线程造成掉帧卡顿。
  const [thumbnailsCanvasReady, setThumbnailsCanvasReady] = useState(false);
  useEffect(() => {
    if (sidebarMode !== 'thumbnails') {
      setThumbnailsCanvasReady(false);
      return;
    }
    const delayMs =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 0
        : 200;
    const timer = window.setTimeout(() => setThumbnailsCanvasReady(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [sidebarMode]);

  // 桌面侧栏关闭时延后 200ms 卸载内部重树（如数百条目录/缩略图），
  // 避免点击收起首帧同步卸载造成掉帧，同时让滑出过渡期间面板内容不瞬时变空。
  const [renderedSidebarMode, setRenderedSidebarMode] = useState<SidebarMode>('none');
  useEffect(() => {
    if (sidebarMode !== 'none') {
      setRenderedSidebarMode(sidebarMode);
      return;
    }
    if (renderedSidebarMode === 'none') return;
    const delayMs =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 0
        : 200;
    const timer = window.setTimeout(() => setRenderedSidebarMode('none'), delayMs);
    return () => window.clearTimeout(timer);
  }, [sidebarMode, renderedSidebarMode]);

  // 渲染缩略图（复用已加载的 PDF 文档）。
  // onSelect：移动端内联子屏点击后需要额外关闭面板
  const renderThumbnail = useCallback((pageNum: number, onSelect?: () => void) => {
    const placeholderHeight = Math.ceil(effectiveThumbnailWidth * 1.414);
    const selectPage = () => {
      goToPage(pageNum);
      onSelect?.();
    };
    return (
      <div
        className={`ds-thumbnail-item ${currentPage === pageNum ? 'active' : ''}`}
        onClick={(event) => {
          // The thumbnail link prevents its default action and calls onItemClick.
          // Leave the caption, padding and loading placeholder clickable too.
          if (!event.defaultPrevented) selectPage();
        }}
        style={{ minHeight: placeholderHeight + 30 }}
      >
        {pdfDocRef.current && thumbnailsCanvasReady ? (
          <Thumbnail
            pageNumber={pageNum}
            onItemClick={selectPage}
            width={effectiveThumbnailWidth}
            pdf={pdfDocRef.current}
            devicePixelRatio={thumbnailDpr}
          />
        ) : (
          <div
            className="ds-thumbnail-placeholder"
            style={{ width: effectiveThumbnailWidth, height: placeholderHeight }}
          >
            <span>{pageNum}</span>
          </div>
        )}
        <span className="ds-thumbnail-number">{pageNum}</span>
      </div>
    );
  }, [currentPage, goToPage, effectiveThumbnailWidth, thumbnailDpr, thumbnailsCanvasReady]);

  // 侧栏 tab 标签（桌面 tabs 与移动子屏分段共用）
  const sidebarTabLabels: Record<Exclude<SidebarMode, 'none'>, string> = {
    outline: t('pdf:toolbar.outline'),
    thumbnails: t('pdf:toolbar.thumbnails'),
    bookmarks: t('pdf:bookmark.bookmarkList'),
    highlights: t('pdf:toolbar.highlights'),
    related: t('pdf:related.tab', { defaultValue: '关联' }),
  };

  // 书签 tab 内容（桌面侧栏 / 移动子屏共用）。
  // onNavigate：移动端点击条目跳页后关闭子屏；桌面保持打开便于连续跳转。
  const renderBookmarkList = (onNavigate?: () => void) => (
    <CustomScrollArea
      className="ds-bookmarks-list"
      viewportClassName="ds-bookmarks-list-viewport"
    >
      {sortedBookmarks.length === 0 ? (
        <div className="ds-bookmarks-empty">
          <Bookmark size={24} className="ds-bookmarks-empty-icon" />
          <p>{t('pdf:bookmark.noBookmarks')}</p>
          <p className="ds-bookmarks-empty-hint">{t('pdf:bookmark.addHint')}</p>
        </div>
      ) : (
        sortedBookmarks.map(bm => (
          <div
            key={bm.id}
            className={`ds-bookmark-item border-l-2 ${bm.page === currentPage ? 'current border-l-primary' : 'border-l-transparent'} ${editingBookmarkId === bm.id ? 'editing' : ''}`}
            onClick={() => {
              if (editingBookmarkId === bm.id) return;
              goToBookmark(bm);
              onNavigate?.();
            }}
          >
            <div className="ds-bookmark-icon">
              <Bookmark size={14} />
            </div>
            <div className="ds-bookmark-content">
              {editingBookmarkId === bm.id ? (
                <input
                  type="text"
                  className="ds-bookmark-title-input [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!text-[16px]"
                  value={editingBookmarkTitle}
                  onChange={(e) => setEditingBookmarkTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBookmarkTitle(bm.id, editingBookmarkTitle);
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelEditBookmark();
                    }
                  }}
                  onBlur={() => {
                    // Enter already committed and cleared editingBookmarkId; skip empty re-commit.
                    if (editingBookmarkId !== bm.id) return;
                    updateBookmarkTitle(bm.id, editingBookmarkTitle);
                  }}
                  onClick={(e) => e.stopPropagation()}
                  autoFocus
                />
              ) : (
                <>
                  <div className="ds-bookmark-title">{bm.title}</div>
                  <div className="ds-bookmark-meta font-mono tabular-nums">
                    {t('pdf:toolbar.page', { page: bm.page })}
                  </div>
                </>
              )}
            </div>
            <div className="ds-bookmark-actions">
              {editingBookmarkId !== bm.id && (
                <DsButton variant="ghost" size="icon" iconOnly className="ds-bookmark-action-btn" onClick={(e) => { e.stopPropagation(); startEditBookmark(bm); }} title={t('pdf:bookmark.editTitle')} aria-label={t('pdf:a11y.edit')}>
                  <Pencil size={12} />
                </DsButton>
              )}
              <DsButton variant="ghost" size="icon" iconOnly className="ds-bookmark-action-btn ds-bookmark-delete-btn" onClick={(e) => { e.stopPropagation(); removeBookmark(bm.id); }} title={t('pdf:bookmark.deleteBookmark')} aria-label={t('pdf:a11y.delete')}>
                <Trash size={12} />
              </DsButton>
            </div>
          </div>
        ))
      )}
    </CustomScrollArea>
  );

  // 批注 tab 内容（桌面侧栏 / 移动子屏共用）——r5 起独立为 PdfAnnotationsPanel
  // （筛选 + 导出为笔记 + 回链），点击批注项走 focusHighlight 精确定位；
  // 移动端 onNavigate 关闭子屏后再定位（面板挡着页面时闪烁无意义）。
  const renderHighlightList = (onNavigate?: () => void) => (
    <React.Suspense fallback={null}>
      <PdfAnnotationsPanel
        key={resourcePath ?? 'pdf'}
        highlights={highlights}
        fileName={fileName}
        resourcePath={resourcePath}
        onSelectHighlight={(hl) => {
          onNavigate?.();
          focusHighlight(hl);
        }}
        onRemoveHighlight={removeHighlight}
        commentDrafts={annotationSession.commentDrafts}
        failedComments={annotationSession.failedComments}
        onDismissFailedComment={(id) => {
          if (annotationSession.failedComments.delete(id)) refreshCommentStatus();
        }}
        onUpdateHighlightComment={canPersistAnnotations ? updateHighlightComment : undefined}
      />
    </React.Suspense>
  );

    const showScannedBanner =
      !loadError &&
      numPages > 0 &&
      !scannedBannerDismissed &&
      (ocrStartFailed || ocrIssue || startingOcr || ocrStage === 'ocr_processing' || ocrStage === 'cancelled'
        || (isScannedNoTextPdf && !ocrPages?.size));
    const ocrAction = ocrBusy ? t('pdf:toolbar.processing_busy')
      : ocrStage === 'cancelled' ? t('pdf:toolbar.resume_processing')
      : ocrIssue || ocrStartFailed ? t('pdf:toolbar.retry_processing') : t('pdf:toolbar.run_ocr');

    const handleToggleHighlightTool = () => {
      const next = !highlightToolActive;
      setHighlightToolActive(next);
      if (next) {
        if (!resolvedEnableTextSelection && enableTextSelection === undefined) {
          setAnnotationMode(true);
        }
        if (rotation !== 0) {
          showGlobalNotification('warning', t('pdf:toolbar.highlight_rotation_disabled'));
        }
      }
      setShowMoreMenu(false);
    };

  // Both action surfaces share the sidebar's per-document draft. Closing
  // the popover is reversible. Only an explicit cancel discards the text.
  const renderActiveNoteEditor = (highlight: Highlight) => {
    const { id } = highlight;
    const draft = annotationSession.commentDrafts.get(id)
      ?? annotationSession.failedComments.get(id) ?? highlight.comment ?? '';
    const cancel = () => {
      annotationSession.commentDrafts.delete(id);
      annotationSession.failedComments.delete(id);
      setEditingHighlightNoteId(null);
    };
    const save = () => updateHighlightComment(id, draft);
    return (
      <div className="ds-highlight-popover-note">
        <textarea
          rows={2}
          value={draft}
          onChange={(e) => {
            annotationSession.commentDrafts.set(id, e.target.value);
            refreshCommentStatus();
          }}
          onKeyDown={(e) => {
            if (isComposingKeyEvent(e)) return;
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              e.stopPropagation();
              save();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancel();
            }
          }}
          aria-label={t('pdf:annotations.edit_note')}
          placeholder={t('pdf:annotations.note_placeholder')}
          className="ds-highlight-note-textarea [@media(pointer:coarse)]:!text-base"
          autoFocus
        />
        <div className="ds-highlight-note-actions">
          <DsButton variant="ghost" size="sm" onClick={cancel}>
            {t('pdf:annotations.cancel_note')}
          </DsButton>
          <DsButton variant="primary" size="sm" onClick={save}>
            {t('pdf:annotations.save_note')}
          </DsButton>
        </div>
      </div>
    );
  };

  const renderPageNavigation = (position: 'top' | 'bottom') => {
    const errorId = `${pageErrorId}-${position}`;
    return (
      <>
        <DsButton variant="ghost" size="icon" iconOnly className="ds-btn" onClick={handlePrevPage} disabled={!canNavigatePrev(currentPage, viewMode, coverOffset)} title={`${t('pdf:actions.previous_page')} (←)`} aria-label={t('pdf:actions.previous_page')}>
          <CaretLeft size={16} />
        </DsButton>

        <div className="ds-page-input font-mono tabular-nums">
          <Input
            type="text"
            inputMode="numeric"
            className="ds-input font-mono tabular-nums"
            value={pageInputValue ?? currentPage}
            aria-invalid={pageJumpError ? true : undefined}
            aria-describedby={pageJumpError ? errorId : undefined}
            title={pageJumpError ?? undefined}
            onChange={(e) => {
              setPageJumpError(null);
              setPageInputValue(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
              e.preventDefault();
              e.stopPropagation();
              handlePageInputSubmit(e.currentTarget.value);
            }}
            // 失焦不提交：未经 Enter 确认的输入还原显示为当前页，
            // 避免误触（点击空白处收起键盘）触发意外跳页
            onBlur={() => {
              setPageInputValue(null);
              setPageJumpError(null);
            }}
            onFocus={(e) => {
              setPageInputValue(String(currentPage));
              const input = e.target as HTMLInputElement;
              requestAnimationFrame(() => {
                if (document.activeElement === input && input.value === String(currentPage)) input.select();
              });
            }}
            aria-label={t('pdf:page_info', { current: currentPage, total: numPages || 0 })}
          />
          <span className="ds-page-total font-mono tabular-nums">/ {numPages || 0}</span>
        </div>
        {pageJumpError ? (
          <span id={errorId} role="alert" className="ds-page-jump-error border border-destructive/50 text-sm font-medium text-popover-foreground">
            {pageJumpError}
          </span>
        ) : null}

        <DsButton variant="ghost" size="icon" iconOnly className="ds-btn" onClick={handleNextPage} disabled={!canNavigateNext(currentPage, viewMode, numPages, coverOffset)} title={`${t('pdf:actions.next_page')} (→)`} aria-label={t('pdf:actions.next_page')}>
          <CaretRight size={16} />
        </DsButton>
      </>
    );
  };

  const handleSearchInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isComposingKeyEvent(e)) return;
    e.preventDefault();
    if (searchDebounceRef.current) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    const normalized = searchQuery.trim().toLowerCase();
    if (
      normalized &&
      normalized === lastCommittedSearchQueryRef.current &&
      searchResultsRef.current.length > 0
    ) {
      if (e.shiftKey) {
        handlePrevSearchResult();
      } else {
        handleNextSearchResult();
      }
      return;
    }
    handleSearch();
  };

  if (!file) {
    return (
      <div className={`ds-pdf-viewer ${themeClass} ${className || ''}`} style={style}>
        <div className="ds-pdf__loading">
          <p>{t('pdf:empty.title')}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`ds-pdf-viewer ${themeClass} ${className || ''} ${isFullscreen ? 'fullscreen' : ''} ${chromeVisible ? '' : 'chrome-hidden'} outline-none`}
      style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', ...style }}
      ref={containerRef}
      tabIndex={0}
      data-pdf-preview
      data-pdf-toolbar={toolbarVariant}
      onContextMenu={(event) => {
        // WebView 调整选区时也会触发 contextmenu。不让桌面右键监听关闭学习工具条，
        // 同时保留原生选区手柄和复制菜单。
        if (!isMobileLike) return;
        const selection = window.getSelection();
        const anchor = selection?.anchorNode?.parentElement;
        if (anchor && !selection?.isCollapsed && event.currentTarget.contains(anchor) &&
          anchor.closest('.textLayer, .react-pdf__Page__textContent')) {
          event.stopPropagation();
        }
      }}
      onPointerDown={handleRootPointerDown}
      onClickCapture={handleRootClickCapture}
    >
      <div
        className="ds-pdf__toolbar ds-pdf__toolbar--top"
        role="group"
        aria-label={t('pdf:toolbar.reader_tools')}
      >
        <div className="ds-pdf__toolbar-left">
          <DsButton variant="ghost" size="icon" iconOnly className={`ds-btn ${sidebarMode !== 'none' ? 'active' : ''}`}
            onClick={() => setSidebarMode(sidebarMode !== 'none' ? 'none' : outline?.length ? 'outline' : 'thumbnails')}
            aria-label={t('pdf:toolbar.document_panel')} aria-expanded={sidebarMode !== 'none'}>
            <List size={17} />
          </DsButton>
          <DsButton variant="ghost" size="icon" iconOnly className={`ds-btn ${showSearch ? 'active' : ''}`}
            onClick={() => {
              if (showSearch) handleCloseSearch();
              else {
                setShowSearch(true);
                window.requestAnimationFrame(() => searchInputRef.current?.focus());
              }
            }}
            aria-label={t('pdf:toolbar.search')} aria-expanded={showSearch}>
            <MagnifyingGlass size={16} />
          </DsButton>
          {selectInToolbar && renderPageSelection(currentPage)}
          {showStudyShortcuts && <>
            <div className="ds-toolbar-divider" />
            <DsButton variant="ghost" size="icon" iconOnly className={`ds-btn ${regionCaptureActive ? 'active' : ''}`}
              onClick={() => setRegionCaptureActive(prev => !prev)}
              disabled={numPages === 0} aria-label={t('pdf:toolbar.capture_ask')} aria-pressed={regionCaptureActive}>
              <Crop size={16} />
            </DsButton>
            {/* AI 论文导读：四类学术精读工作流一键发往对话 */}
            <div className="ds-paper-guide-menu" ref={paperGuideMenuRef}>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={`ds-btn ${showPaperGuideMenu ? 'active' : ''}`}
                disabled={numPages === 0}
                onClick={() => setShowPaperGuideMenu((prev) => !prev)}
                title={t('pdf:toolbar.paper_guide')}
                aria-label={t('pdf:toolbar.paper_guide')}
                aria-expanded={showPaperGuideMenu}
              >
                <Sparkle size={16} />
              </DsButton>
              {showPaperGuideMenu && (
                <div
                  className="ds-more-dropdown ds-paper-guide-dropdown"
                  role="menu"
                  aria-label={t('pdf:paperGuide.menu_label')}
                >
                  <div className="ds-paper-guide-header">{t('pdf:paperGuide.menu_label')}</div>
                  <DsButton variant="ghost" size="sm" className="ds-more-item"
                    onClick={() => void handlePaperGuideAction('current_page', true)}>
                    <span>{t('pdf:paperGuide.attach_for_comparison')}</span>
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ds-more-item"
                    onClick={() => handlePaperGuideAction('overview')}
                  >
                    <span>{t('pdf:paperGuide.overview')}</span>
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ds-more-item"
                    onClick={() => handlePaperGuideAction('current_page')}
                  >
                    <span>{t('pdf:paperGuide.current_page', { page: currentPage })}</span>
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ds-more-item"
                    onClick={() => handlePaperGuideAction('methodology')}
                  >
                    <span>{t('pdf:paperGuide.methodology')}</span>
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="ds-more-item"
                    onClick={() => handlePaperGuideAction('critique')}
                  >
                    <span>{t('pdf:paperGuide.critique')}</span>
                  </DsButton>
                </div>
              )}
            </div>

          </>}
        </div>
        {/* 桌面端（>=640px 容器）将翻页组迁入顶栏正中，释放 34px 底部常驻栏空间 */}
        <div className="ds-pdf__toolbar-center ds-pdf__toolbar-center--top" role="group" aria-label={t('pdf:toolbar.page_navigation')}>
          {renderPageNavigation('top')}
        </div>
        <div className="ds-pdf__toolbar-right">
          <div className="ds-zoom-menu" ref={zoomMenuRef}>
            <DsButton variant="ghost" size="sm" className="ds-btn" onClick={() => setShowZoomMenu(!showZoomMenu)} title={t('pdf:toolbar.zoom_level')} aria-label={t('pdf:toolbar.zoom_level')} aria-expanded={showZoomMenu}>
              <span className="ds-zoom-readout font-mono tabular-nums">{Math.round(zoomReadout * 100)}%</span>
              <CaretDown size={12} />
            </DsButton>
            {showZoomMenu && (
              <CustomScrollArea
                className="ds-zoom-dropdown ds-zoom-dropdown--top"
                viewportClassName="ds-zoom-dropdown-viewport"
                fullHeight={false}
              >
                {([
                  ['fitWidth', t('pdf:toolbar.fit_width')],
                  ['fitPage', t('pdf:toolbar.fit_page')],
                  ['actualSize', t('pdf:toolbar.actual_size')],
                ] as const).map(([mode, label]) => (
                  <DsButton
                    key={mode}
                    variant="ghost"
                    size="sm"
                    className={`ds-zoom-option ${zoomMode === mode ? 'active' : ''}`}
                    onClick={() => handleZoomModeSelect(mode)}
                  >
                    {label}
                  </DsButton>
                ))}
                <DsButton
                  variant="ghost"
                  size="sm"
                  className={`ds-zoom-option ${trimMargins ? 'active' : ''}`}
                  aria-pressed={trimMargins}
                  onClick={() => {
                    setTrimMargins((prev) => !prev);
                    setShowZoomMenu(false);
                  }}
                >
                  {t('pdf:toolbar.trim_margins')}
                </DsButton>
                {viewMode === 'single' && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className={`ds-zoom-option ${zoomMode === 'custom' && Math.abs(scale - SINGLE_COLUMN_ZOOM_SCALE) < 0.05 ? 'active' : ''}`}
                    onClick={() => handleZoomSelect(SINGLE_COLUMN_ZOOM_SCALE)}
                  >
                    {t('pdf:toolbar.single_column_zoom')}
                  </DsButton>
                )}
                <div className="ds-more-divider" />
                <div className="ds-pdf__zoom-steps">
                  <DsButton variant="ghost" size="icon" iconOnly onClick={handleZoomOut} aria-label={t('pdf:toolbar.zoom_out')}>
                    <MagnifyingGlassMinus size={16} />
                  </DsButton>
                  <DsButton variant="ghost" size="icon" iconOnly onClick={handleZoomIn} aria-label={t('pdf:toolbar.zoom_in')}>
                    <MagnifyingGlassPlus size={16} />
                  </DsButton>
                </div>
                {ZOOM_LEVELS.map(z => (
                  <DsButton key={z} variant="ghost" size="sm" className={`ds-zoom-option font-mono tabular-nums ${zoomMode === 'custom' && scale === z ? 'active' : ''}`} onClick={() => handleZoomSelect(z)}>
                    {Math.round(z * 100)}%
                  </DsButton>
                ))}
              </CustomScrollArea>
            )}
          </div>

          <PreviewEmbeddedToolbarActionsSlot />

          <div className="ds-pdf__toolbar-more" ref={moreMenuRef}>
            <DsButton variant="ghost" size="icon" iconOnly className={`ds-btn ${showMoreMenu ? 'active' : ''}`} onClick={() => setShowMoreMenu(!showMoreMenu)} title={t('pdf:toolbar.more')} aria-label={t('pdf:toolbar.more')} aria-expanded={showMoreMenu}>
              <DotsThree size={16} />
            </DsButton>
            {showMoreMenu && (
              <div className="ds-more-dropdown">
                {fileIdForOcr && (
                  <DsButton variant="ghost" size="sm" className="ds-more-item"
                    disabled={ocrCommand !== null}
                    onClick={() => void runDocumentOcr(processing)}>
                    <MagnifyingGlass size={16} />
                    <span>{processing ? t('pdf:toolbar.resume_processing') : ocrAction}</span>
                  </DsButton>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="ds-more-item"
                  disabled={numPages === 0}
                  title={
                    highlights.length > 0
                      ? t('pdf:annotations.export_pdf')
                      : t('pdf:annotations.export_pdf_copy_hint')
                  }
                  onClick={() => void exportAnnotatedCopy()}
                >
                  <DownloadSimple size={15} />
                  <span>
                    {highlights.length > 0
                      ? t('pdf:annotations.export_pdf')
                      : t('pdf:annotations.export_pdf_copy')}
                  </span>
                </DsButton>
                <div className="ds-more-divider" />
                <DsButton variant="ghost" size="sm" className={`ds-more-item ${currentPageBookmark ? 'active' : ''}`} onClick={() => { addBookmark(); setShowMoreMenu(false); }}>
                  {currentPageBookmark ? <BookmarkCheck size={14} /> : <BookmarkSimple size={14} />}
                  <span>{currentPageBookmark
                    ? t('pdf:bookmark.editBookmark')
                    : t('pdf:bookmark.addBookmark')}</span>
                </DsButton>
                {(canPersistAnnotations || annotationToggleAvailable) && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className={`ds-more-item ${highlightToolActive ? 'active' : ''}`}
                    disabled={numPages === 0}
                    aria-pressed={highlightToolActive}
                    onClick={handleToggleHighlightTool}
                  >
                    <Highlighter size={14} />
                    <span>{t('pdf:toolbar.highlight')}</span>
                  </DsButton>
                )}
                {!showStudyShortcuts && (
                  <DsButton variant="ghost" size="sm" className={`ds-more-item ${regionCaptureActive ? 'active' : ''}`} disabled={numPages === 0} onClick={() => { setRegionCaptureActive(prev => !prev); setShowMoreMenu(false); }}>
                    <Crop size={14} />
                    <span>{t('pdf:toolbar.capture_ask')}</span>
                  </DsButton>
                )}
                {interopResourceId && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className={`ds-more-item ${autoExcerptActive ? 'active' : ''}`}
                    disabled={numPages === 0}
                    aria-pressed={autoExcerptActive}
                    title={t('pdf:interop.auto_excerpt_hint')}
                    onClick={() => { setAutoExcerptActive((prev) => !prev); setShowMoreMenu(false); }}
                  >
                    <TreeStructure size={14} />
                    <span>{t('pdf:interop.auto_excerpt')}</span>
                  </DsButton>
                )}
                {!showStudyShortcuts && (
                  <>
                    <div className="ds-paper-guide-header">{t('pdf:paperGuide.menu_label')}</div>
                    <DsButton variant="ghost" size="sm" className="ds-more-item"
                      disabled={numPages === 0} onClick={() => void handlePaperGuideAction('current_page', true)}>
                      <BookOpenText size={16} />
                      <span>{t('pdf:paperGuide.attach_for_comparison')}</span>
                    </DsButton>
                    {([
                      ['overview', BookOpen],
                      ['current_page', FileText],
                      ['methodology', TreeStructure],
                      ['critique', Scales],
                    ] as const).map(([mode, ModeIcon]) => (
                      <DsButton key={mode} variant="ghost" size="sm" className="ds-more-item"
                        disabled={numPages === 0} onClick={() => void handlePaperGuideAction(mode)}>
                        <ModeIcon size={14} />
                        <span>{t(`pdf:paperGuide.${mode}`, { page: currentPage })}</span>
                      </DsButton>
                    ))}
                  </>
                )}
                <div className="ds-more-divider" />

                <DsButton variant="ghost" size="sm" className="ds-more-item" onClick={() => { handleRotate(); setShowMoreMenu(false); }}>
                  <ArrowClockwise size={14} />
                  <span>{t('pdf:toolbar.rotate_cw')}</span>
                </DsButton>
                <DsButton variant="ghost" size="sm" className="ds-more-item" onClick={() => { handleRotateCcw(); setShowMoreMenu(false); }}>
                  <ArrowCounterClockwise size={14} />
                  <span>{t('pdf:toolbar.rotate_ccw')}</span>
                </DsButton>
                <DsButton variant="ghost" size="sm" className={`ds-more-item ${isDarkReading ? 'active' : ''}`} onClick={() => { handleToggleDarkReading(); setShowMoreMenu(false); }}>
                  {isDarkReading ? <Sun size={14} /> : <Moon size={14} />}
                  <span>{isDarkReading ? t('pdf:toolbar.light_reading') : t('pdf:toolbar.dark_reading')}</span>
                </DsButton>
                {dualPageAvailable && (
                  <DsButton variant="ghost" size="sm" className={`ds-more-item ${viewMode === 'dual' ? 'active' : ''}`} onClick={() => { handleToggleViewMode(); setShowMoreMenu(false); }}>
                    {viewMode === 'single' ? <Book size={14} /> : <BookOpen size={14} />}
                    <span>{viewMode === 'single' ? t('pdf:toolbar.dual_page') : t('pdf:toolbar.single_page')}</span>
                  </DsButton>
                )}
                {dualPageAvailable && viewMode === 'dual' && (
                  <DsButton variant="ghost" size="sm" className={`ds-more-item ${coverOffset ? 'active' : ''}`} onClick={() => { setCoverOffset(prev => !prev); setShowMoreMenu(false); }}>
                    <BookOpenText size={14} />
                    <span>{t('pdf:toolbar.cover_offset')}</span>
                  </DsButton>
                )}
                {fullscreenSupported && (
                  <DsButton variant="ghost" size="sm" className="ds-more-item" onClick={() => { handleToggleFullscreen(); setShowMoreMenu(false); }}>
                    {isFullscreen ? <ArrowsIn size={14} /> : <ArrowsOut size={14} />}
                    <span>{isFullscreen ? t('pdf:toolbar.exit_fullscreen') : t('pdf:toolbar.fullscreen')}</span>
                  </DsButton>
                )}
                {(() => {
                  const shellRoot = containerRef.current?.closest<HTMLElement>('[data-file-preview-root]');
                  if (!shellRoot) return null;
                  const saveCollapsed = shellRoot.dataset.shellSaveCollapsed === 'true';
                  const canSave = shellRoot.dataset.shellCanSave === 'true';
                  const hasOpenExternal = shellRoot.dataset.shellHasOpenExternal === 'true';
                  const canOpenExternal = shellRoot.dataset.shellCanOpenExternal === 'true';
                  const hasReveal = shellRoot.dataset.shellHasReveal === 'true';
                  const canReveal = shellRoot.dataset.shellCanReveal === 'true';
                  if (!saveCollapsed && !hasOpenExternal && !hasReveal) return null;
                  const triggerShellAction = (action: 'save' | 'open' | 'reveal') => {
                    shellRoot.dispatchEvent(new CustomEvent('file-preview-shell-action', { detail: { action } }));
                    setShowMoreMenu(false);
                  };
                  return (
                    <>
                      <div className="ds-more-divider" />
                      {saveCollapsed && (
                        <DsButton variant="ghost" size="sm" className="ds-more-item" disabled={!canSave} onClick={() => triggerShellAction('save')}>
                          <FloppyDisk size={14} />
                          <span>{t('workbench:filePreview.saveAs')}</span>
                        </DsButton>
                      )}
                      {hasOpenExternal && (
                        <DsButton variant="ghost" size="sm" className="ds-more-item" disabled={!canOpenExternal} onClick={() => triggerShellAction('open')}>
                          <ArrowSquareOut size={14} />
                          <span>{t('workbench:filePreview.openExternal')}</span>
                        </DsButton>
                      )}
                      {hasReveal && (
                        <DsButton variant="ghost" size="sm" className="ds-more-item" disabled={!canReveal} onClick={() => triggerShellAction('reveal')}>
                          <FolderOpen size={14} />
                          <span>{t('workbench:filePreview.showInFolder')}</span>
                        </DsButton>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        </div>
      </div>

      {(failedSave || annotationSession.readFailed) && (
        <div className="ds-pdf__scanned-banner ds-pdf__annotation-error" role="alert">
          <span className="min-w-0 break-words">
            {failedSave ? t('pdf:annotations.unsaved') : t('pdf:annotations.load_failed')}
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            className="shrink-0"
            onClick={failedSave ? failedSave.retry : () => {
              annotationSession.readFailed = false;
              retryAnnotationRead();
            }}
          >
            {t('common:retry')}
          </DsButton>
        </div>
      )}

      {/* 扫描件 / 无原生文字层持久状态条 + 一键 OCR 入口与实时进度反馈 */}
      {showScannedBanner && (
        <div className="ds-pdf__scanned-banner ds-pdf__ocr-banner" role="status" data-testid="pdf-scanned-banner">
          <span className="ds-pdf__scanned-banner-text">
            {ocrStartFailed
              ? t('pdf:toolbar.ocr_failed')
              : ocrBusy
                ? ocrStage === 'ocr_processing' || startingOcr
                  ? t('pdf:toolbar.ocr_processing_banner')
                  : t('pdf:toolbar.processing_busy')
                : ocrStage === 'cancelled' ? t('pdf:toolbar.processing_cancelled')
                : ocrIssue ?? t('pdf:toolbar.scanned_no_text_banner')}
          </span>
          <div className="ds-pdf__scanned-banner-actions">
            <DsButton
              variant={processing ? 'outline' : 'primary'}
              size="sm"
              className="px-2.5 text-xs"
              disabled={ocrCommand !== null}
              onClick={() => void (processing ? cancelDocumentOcr() : runDocumentOcr())}
            >
              {!processing && <MagnifyingGlass size={13} aria-hidden="true" />}
              <span>{processing ? t('pdf:toolbar.cancel_processing') : ocrAction}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-btn ds-btn-sm"
              onClick={() => setScannedBannerDismissed(true)}
              title={t('pdf:toolbar.dismiss_banner')}
              aria-label={t('pdf:toolbar.dismiss_banner')}
            >
              <X size={14} />
            </DsButton>
          </div>
        </div>
      )}

      {/* 显式高亮模式激活条（More -> Highlight）：展示激活状态、5 色语义色板与退出按钮 */}
      {highlightToolActive && numPages > 0 && (
        <div
          className="ds-pdf__highlight-mode-bar"
          data-touch={touchSelection || undefined}
          role="toolbar"
          aria-label={t('pdf:toolbar.highlight')}
          data-testid="pdf-highlight-mode-bar"
        >
          <span className="ds-pdf__highlight-mode-status">
            <Highlighter size={14} className="shrink-0" />
            <span className="ds-pdf__highlight-mode-text">
              {rotation !== 0
                ? t('pdf:toolbar.highlight_rotation_disabled')
                : touchSelection
                  ? t('pdf:toolbar.highlight_mode_touch')
                  : t('pdf:toolbar.highlight_mode_active')}
            </span>
          </span>
          <div className="ds-pdf__highlight-mode-controls">
            <div className="ds-pdf__highlight-mode-swatches">
              {(Object.entries(HIGHLIGHT_COLORS) as [keyof typeof HIGHLIGHT_COLORS, string][]).map(
                ([name, color]) => (
                  <DsButton
                    key={name}
                    variant="ghost"
                    size="icon"
                    iconOnly
                    className={`ds-highlight-color ${highlightToolColor === color ? 'ds-highlight-color--current' : ''}`}
                    style={{ background: color }}
                    onClick={() => setHighlightToolColor(color)}
                    title={t(`pdf:toolbar.highlight_semantic_${name}`)}
                    aria-label={t(`pdf:toolbar.highlight_semantic_${name}`)}
                    aria-pressed={highlightToolColor === color}
                  />
                ),
              )}
            </div>
            <DsButton
              variant="ghost"
              size="sm"
              className="!h-6 px-2 text-xs gap-1"
              onClick={() => setHighlightToolActive(false)}
              aria-label={t('pdf:toolbar.highlight_mode_exit')}
            >
              <X size={12} />
              <span>{t('pdf:toolbar.highlight_mode_exit')}</span>
            </DsButton>
          </div>
        </div>
      )}

      {/* 统一划词气泡（共享层 SelectionToolbar）：桌面端将 5 色高亮、批注、学术引用定位、
          复制引文与「拖入导图」收拢到同一气泡顶部槽位，下方紧接复制/解释/翻译/保存为笔记/制卡/
          添加到聊天/追加到当前笔记/快速闪卡，彻底消除三气泡互相重叠与重复复制按钮。
          注意：documentTitle 必须用 fileName——DSTU resourcePath 的末段是资源 ID。 */}
      <React.Suspense fallback={null}>
        <PdfSelectionActions
          key={resourcePath ?? fileName ?? 'pdf'}
          containerRef={containerRef}
          enabled={resolvedEnableTextSelection && !highlightToolActive}
          suspended={regionCaptureActive}
          isMobileLike={isMobileLike}
          documentTitle={fileName}
          onQuoteToChat={onQuoteToChat}
          selectionSourceId={interopResourceId}
          onPinToAnnotation={canPersistAnnotations ? handlePinToAnnotation : undefined}
          interopResourceId={interopResourceId}
          interopAliasResourceId={vfsNodeResourceId}
          autoExcerptActive={autoExcerptActive}
          headerSlot={
            !isMobileLike ? (
              <>
                {canPersistAnnotations && rotation === 0 && (
                  <>
                    {(Object.entries(HIGHLIGHT_COLORS) as [keyof typeof HIGHLIGHT_COLORS, string][]).map(
                      ([name, color]) => (
                        <DsButton
                          key={name}
                          variant="ghost"
                          size="icon"
                          iconOnly
                          className="ds-highlight-color"
                          style={{ background: color }}
                          onClick={() => addHighlight(color)}
                          title={t(`pdf:toolbar.highlight_semantic_${name}`)}
                          aria-label={t(`pdf:toolbar.highlight_semantic_${name}`)}
                        />
                      ),
                    )}
                    <DsButton
                      variant="ghost"
                      size="icon"
                      iconOnly
                      className="ds-btn ds-btn-sm"
                      onClick={() => addHighlightWithNote()}
                      title={`${t('pdf:selection.highlight_with_note')} (N)`}
                      aria-label={t('pdf:selection.highlight_with_note')}
                    >
                      <NotePencil size={15} />
                    </DsButton>
                    <span className="ds-highlight-menu__divider" aria-hidden="true" />
                  </>
                )}
                {detectedSelectionRef && (
                  <>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      className="ds-highlight-locate-btn gap-1 !h-6 !px-2 text-xs"
                      disabled={isLocatingRef}
                      onClick={() => void handlePreviewAcademicRef()}
                      title={t('pdf:selection.preview_ref', { label: detectedSelectionRef.displayLabel })}
                    >
                      <MagnifyingGlass size={14} />
                      <span>
                        {t(isLocatingRef ? 'pdf:selection.locating_ref' : 'pdf:selection.preview_ref', {
                          label: detectedSelectionRef.displayLabel,
                        })}
                      </span>
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="icon"
                      iconOnly
                      className="ds-btn ds-btn-sm"
                      disabled={isLocatingRef}
                      onClick={() => void handleLocateAcademicRef()}
                      title={t('pdf:selection.locate_ref', { label: detectedSelectionRef.displayLabel })}
                      aria-label={t('pdf:selection.locate_ref', { label: detectedSelectionRef.displayLabel })}
                    >
                      <Crosshair size={14} />
                    </DsButton>
                    <span className="ds-highlight-menu__divider" aria-hidden="true" />
                  </>
                )}
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  className="ds-btn ds-btn-sm"
                  onClick={() => handleCopyCitation()}
                  title={`${t('pdf:selection.copy_citation')} (C)`}
                  aria-label={t('pdf:selection.copy_citation')}
                >
                  <Quotes size={15} />
                </DsButton>
              </>
            ) : undefined
          }
        />
      </React.Suspense>

      {/* 跨页跳转历史悬浮胶囊（点击目录/参考文献/图表链接跳页后一键返回原处） */}
      {!showSearch && (jumpHistory.backStack.length > 0 || jumpHistory.forwardStack.length > 0) && (
        <div
          className="ds-pdf__jump-pill ui-rise-in"
          role="navigation"
          aria-label={t('pdf:toolbar.jump_back_hint')}
        >
          {jumpHistory.backStack.length > 0 && (
            <DsButton
              variant="ghost"
              size="sm"
              className="ds-pdf__jump-pill-btn native-touch-target font-mono tabular-nums"
              onClick={handleJumpBack}
              title={t('pdf:toolbar.jump_back_hint')}
              aria-label={t('pdf:toolbar.jump_back_hint')}
            >
              <ArrowUUpLeft size={14} />
              <span className="font-sans max-w-40 truncate">
                {t('pdf:toolbar.jump_back', {
                  page: peekJumpBackEntry(jumpHistory)!.page,
                })}
              </span>
              {peekJumpBackEntry(jumpHistory)?.label && (
                <span className="max-w-24 truncate font-mono tabular-nums" title={peekJumpBackEntry(jumpHistory)!.label}>
                  · {peekJumpBackEntry(jumpHistory)!.label}
                </span>
              )}
            </DsButton>
          )}
          {jumpHistory.forwardStack.length > 0 && (
            <DsButton
              variant="ghost"
              size="sm"
              className="ds-pdf__jump-pill-btn native-touch-target font-mono tabular-nums"
              onClick={handleJumpForward}
              title={t('pdf:toolbar.jump_forward_hint')}
              aria-label={t('pdf:toolbar.jump_forward_hint')}
            >
              <ArrowUUpRight size={14} />
              <span className="font-sans max-w-40 truncate">{t('pdf:toolbar.jump_forward', { page: peekJumpForwardEntry(jumpHistory)!.page })}</span>
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="ds-pdf__jump-pill-close native-touch-target"
            onClick={() => updateHistory(EMPTY_JUMP_HISTORY)}
            title={t('pdf:a11y.close')}
            aria-label={t('pdf:a11y.close')}
          >
            <X size={12} />
          </DsButton>
        </div>
      )}

      {pinnedRegions.length > 0 && (
        <React.Suspense fallback={null}>
          <PdfPinnedRegionsOverlay
            containerRef={containerRef}
            regions={pinnedRegions}
            documentTitle={fileName}
            onUpdateRegion={handleUpdatePinnedRegion}
            onRemoveRegion={handleRemovePinnedRegion}
            onJumpToPage={(page, label) => goToPage(page, { forceJump: true, label })}
          />
        </React.Suspense>
      )}

      {regionCaptureActive && numPages > 0 && (
        <React.Suspense fallback={null}>
          <PdfRegionCapture
            containerRef={containerRef}
            viewportRef={pageContainerRef}
            documentTitle={fileName}
            isTouch={isCoarsePointer}
            onPinRegion={handlePinRegion}
            onExit={() => setRegionCaptureActive(false)}
            interopResourceId={interopResourceId}
            interopAliasResourceId={vfsNodeResourceId}
            autoExcerptActive={autoExcerptActive}
            viewStateKey={`${currentPage}:${pageWidth}:${rotation}`}
          />
        </React.Suspense>
      )}

      {/* 文内引用 / 图表 / 公式就地预览卡片（不跳离当前页即可查看完整参考文献题录或图注） */}
      {!regionCaptureActive && refPreviewCard && (
        <div
          ref={isMobileLike ? undefined : refPreviewMenu.ref}
          className={`ds-pdf__ref-preview-card ui-rise-in ${isMobileLike ? 'ds-pdf__ref-preview-card--mobile' : ''}`}
          role="dialog"
          aria-label={refPreviewCard.preview.ref.displayLabel}
          data-testid="pdf-ref-preview-card"
          style={
            isMobileLike
              ? undefined
              : refPreviewMenu.frame
                ? { position: 'fixed', left: refPreviewMenu.frame.left, top: refPreviewMenu.frame.top }
                : refPreviewCard.anchor
                  ? {
                      position: 'fixed',
                      left: refPreviewCard.anchor.x,
                      top: refPreviewCard.anchor.top,
                      visibility: 'hidden',
                    }
                  : undefined
          }
        >
          <div className="ds-pdf__ref-preview-header">
            <span className="ds-pdf__ref-preview-dot" aria-hidden="true" />
            <span className="ds-pdf__ref-preview-badge font-mono tabular-nums">
              {refPreviewCard.preview.ref.displayLabel}
            </span>
            <span className="ds-pdf__ref-preview-page font-mono tabular-nums">
              {t('pdf:toolbar.page', { page: refPreviewCard.preview.page })}
            </span>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-pdf__ref-preview-close"
              onClick={() => setRefPreviewCard(null)}
              title={t('pdf:a11y.close')}
              aria-label={t('pdf:a11y.close')}
            >
              <X size={12} />
            </DsButton>
          </div>
          <p className="ds-pdf__ref-preview-snippet">{refPreviewCard.preview.snippet}</p>
          <div className="ds-pdf__ref-preview-footer">
            <DsButton
              variant="ghost"
              size="sm"
              className="px-2.5 text-xs gap-1"
              onClick={() => {
                void copyTextToClipboard(refPreviewCard.preview.snippet).then((ok) => {
                  showGlobalNotification(
                    ok ? 'success' : 'error',
                    ok ? t('pdf:selection.copied') : t('pdf:selection.copy_failed'),
                  );
                });
              }}
            >
              <Copy size={14} />
              <span>{t('pdf:selection.ref_preview_copy')}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              className="px-2.5 text-xs gap-1 font-mono tabular-nums border-[color:var(--button-primary-border)] bg-[color:var(--button-primary-surface)] text-[color:var(--button-primary-foreground)] hover:bg-[color:var(--button-primary-hover)] active:bg-[color:var(--button-primary-active)]"
              onClick={() => {
                const { page, ref } = refPreviewCard.preview;
                setRefPreviewCard(null);
                goToPage(page, { forceJump: true, label: ref.displayLabel });
              }}
            >
              <Crosshair size={14} />
              <span className="font-sans">
                {t('pdf:selection.jump_to_ref', { page: refPreviewCard.preview.page })}
              </span>
            </DsButton>
          </div>
        </div>
      )}

      {/* 移动端划词色板条（桌面端已与共享层 SelectionToolbar 合并为单一气泡，避免多气泡重叠） */}

      {!regionCaptureActive && showHighlightMenu && isMobileLike && (
        <div className="ds-pdf__highlight-bar ui-rise-in" role="toolbar" aria-label={t('pdf:selection.menu_label')}>
          <span className="ds-pdf__highlight-bar-label">{t('pdf:toolbar.highlight')}</span>
          {canPersistAnnotations && rotation === 0 && (
            <>
              {/* 色板 36px（bar 内 CSS 特异性高于 coarse 全局 32px）：伪元素扩命中区到 44px
                  （36 + 2×4；bar gap 10px，相邻命中区不重叠），视觉尺寸不变 */}
              {(Object.entries(HIGHLIGHT_COLORS) as [keyof typeof HIGHLIGHT_COLORS, string][]).map(
                ([name, color]) => (
                  <DsButton
                    key={name}
                    variant="ghost"
                    size="icon"
                    iconOnly
                    className="ds-highlight-color relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1 [@media(pointer:coarse)]:after:content-['']"
                    style={{ background: color }}
                    onClick={() => addHighlight(color)}
                    title={t(`pdf:toolbar.highlight_semantic_${name}`)}
                    aria-label={t(`pdf:toolbar.highlight_semantic_${name}`)}
                  />
                ),
              )}
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className="ds-btn ds-btn-sm"
                onClick={() => addHighlightWithNote()}
                title={t('pdf:selection.highlight_with_note')}
                aria-label={t('pdf:selection.highlight_with_note')}
              >
                <NotePencil size={16} />
              </DsButton>
            </>
          )}
          {detectedSelectionRef && (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                className="ds-highlight-locate-btn gap-1 text-xs"
                disabled={isLocatingRef}
                onClick={() => void handlePreviewAcademicRef()}
              >
                <MagnifyingGlass size={14} />
                <span>
                  {t('pdf:selection.preview_ref', { label: detectedSelectionRef.displayLabel })}
                </span>
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className="ds-btn ds-btn-sm"
                disabled={isLocatingRef}
                onClick={() => void handleLocateAcademicRef()}
                title={t('pdf:selection.locate_ref', { label: detectedSelectionRef.displayLabel })}
                aria-label={t('pdf:selection.locate_ref', { label: detectedSelectionRef.displayLabel })}
              >
                <Crosshair size={14} />
              </DsButton>
            </>
          )}
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="ds-btn ds-btn-sm"
            onClick={() => handleCopyCitation()}
            title={t('pdf:selection.copy_citation')}
            aria-label={t('pdf:selection.copy_citation')}
          >
            <Quotes size={16} />
          </DsButton>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="ds-btn ds-btn-sm"
            onClick={() => {
              setShowHighlightMenu(false);
              window.getSelection()?.removeAllRanges();
            }}
            aria-label={t('pdf:a11y.close')}
          >
            <X size={16} />
          </DsButton>
        </div>
      )}

      {/* 桌面端点按高亮块后的浮动操作层：5 色语义切换 + 批注笔记内联编辑 + 复制引文 + 删除 */}
      {!regionCaptureActive && activeHighlight && activeHighlightAnchor && !showHighlightMenu && (
        <div
          ref={highlightActionMenu.ref}
          className="ds-highlight-menu ds-highlight-menu--action"
          role="toolbar"
          aria-label={t('pdf:toolbar.highlights')}
          style={
            highlightActionMenu.frame
              ? { position: 'fixed', left: highlightActionMenu.frame.left, top: highlightActionMenu.frame.top }
              : { position: 'fixed', left: activeHighlightAnchor.x, top: activeHighlightAnchor.top, visibility: 'hidden' }
          }
        >
          <div className="ds-highlight-menu__row">
            {(Object.entries(HIGHLIGHT_COLORS) as [keyof typeof HIGHLIGHT_COLORS, string][]).map(([name, color]) => (
              <DsButton
                key={name}
                variant="ghost"
                size="icon"
                iconOnly
                className={`ds-highlight-color ${activeHighlight.color === color ? 'ds-highlight-color--current' : ''}`}
                style={{ background: color }}
                onClick={() => updateHighlightColor(activeHighlight.id, color)}
                title={t(`pdf:toolbar.highlight_semantic_${name}`)}
                aria-label={t(`pdf:toolbar.highlight_semantic_${name}`)}
                aria-pressed={activeHighlight.color === color}
              />
            ))}
            <span className="ds-highlight-menu__divider" aria-hidden="true" />
            {canPersistAnnotations && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={`ds-btn ds-btn-sm ${editingHighlightNoteId === activeHighlight.id || activeHighlight.comment ? 'active' : ''}`}
                onClick={() => {
                  if (editingHighlightNoteId === activeHighlight.id) {
                    setEditingHighlightNoteId(null);
                  } else {
                    setEditingHighlightNoteId(activeHighlight.id);
                  }
                }}
                title={
                  activeHighlight.comment
                    ? t('pdf:annotations.edit_note')
                    : t('pdf:annotations.add_note')
                }
                aria-label={
                  activeHighlight.comment
                    ? t('pdf:annotations.edit_note')
                    : t('pdf:annotations.add_note')
                }
              >
                <NotePencil size={15} />
              </DsButton>
            )}
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-btn ds-btn-sm"
              onClick={() =>
                handleCopyCitation({
                  text: activeHighlight.text,
                  pageIndex: activeHighlight.pageIndex,
                })
              }
              title={t('pdf:selection.copy_citation')}
              aria-label={t('pdf:selection.copy_citation')}
            >
              <Quotes size={15} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-btn ds-btn-sm"
              onClick={() => removeHighlight(activeHighlight.id)}
              title={t('pdf:toolbar.delete_highlight')}
              aria-label={t('pdf:a11y.delete')}
            >
              <Trash size={16} />
            </DsButton>
          </div>
          {editingHighlightNoteId === activeHighlight.id ? (
            renderActiveNoteEditor(activeHighlight)
          ) : activeHighlight.comment ? (
            <div
              className="ds-highlight-popover-comment"
              onClick={() => {
                if (!canPersistAnnotations) return;
                setEditingHighlightNoteId(activeHighlight.id);
              }}
            >
              {activeHighlight.comment}
            </div>
          ) : null}
        </div>
      )}

      {/* 触屏点按页面内高亮块后的轻量操作条（复用底部选色条样式）：改色 + 批注编辑 + 删除 */}
      {!regionCaptureActive && activeHighlight && !activeHighlightAnchor && !showHighlightMenu && (
        <div className="ds-pdf__highlight-bar ds-pdf__highlight-bar--column ui-rise-in" role="toolbar" aria-label={t('pdf:toolbar.highlights')}>
          <div className="ds-pdf__highlight-bar-row">
            {(Object.entries(HIGHLIGHT_COLORS) as [keyof typeof HIGHLIGHT_COLORS, string][]).map(([name, color]) => (
              <DsButton
                key={name}
                variant="ghost"
                size="icon"
                iconOnly
                className={`ds-highlight-color ${activeHighlight.color === color ? 'ds-highlight-color--current' : ''}`}
                style={{ background: color }}
                onClick={() => updateHighlightColor(activeHighlight.id, color)}
                title={t(`pdf:toolbar.highlight_semantic_${name}`)}
                aria-label={t(`pdf:toolbar.highlight_semantic_${name}`)}
                aria-pressed={activeHighlight.color === color}
              />
            ))}
            <span className="ds-pdf__highlight-bar-text">
              {activeHighlight.comment || activeHighlight.text}
            </span>
            {canPersistAnnotations && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className="ds-btn ds-btn-sm"
                onClick={() => {
                  if (editingHighlightNoteId === activeHighlight.id) {
                    setEditingHighlightNoteId(null);
                  } else {
                    setEditingHighlightNoteId(activeHighlight.id);
                  }
                }}
                title={t('pdf:annotations.edit_note')}
                aria-label={t('pdf:annotations.edit_note')}
              >
                <NotePencil size={16} />
              </DsButton>
            )}
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-btn ds-btn-sm"
              onClick={() => removeHighlight(activeHighlight.id)}
              title={t('pdf:toolbar.delete_highlight')}
              aria-label={t('pdf:a11y.delete')}
            >
              <Trash size={16} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className="ds-btn ds-btn-sm"
              onClick={() => {
                setActiveHighlightId(null);
                setEditingHighlightNoteId(null);
              }}
              aria-label={t('pdf:a11y.close')}
            >
              <X size={16} />
            </DsButton>
          </div>
          {editingHighlightNoteId === activeHighlight.id && renderActiveNoteEditor(activeHighlight)}
        </div>
      )}

      {/* 主体区域（侧边栏 + 内容） */}
      <div className="ds-pdf__main">
        {showSearch && (
          <div className="ds-pdf__search-bar ui-rise-in">
            <div className="ds-search-controls">
              <MagnifyingGlass size={15} className="ds-search-icon" />
              <Input
                ref={searchInputRef}
                type="search"
                className="ds-search-input"
                placeholder={t('pdf:toolbar.search_placeholder')}
                aria-label={t('pdf:toolbar.search_placeholder')}
                value={searchQuery}
                onChange={(event) => {
                  // 新查询等待去抖时，旧查询的异步结果与按钮不再可用。
                  const position = capturePosition();
                  if (position.match) previousQueryRef.current = { page: currentPageRef.current, position };
                  replayQueryRef.current = null;
                  clearSearchResults();
                  setSearchQuery(event.target.value);
                }}
                onKeyDown={handleSearchInputKeyDown}
              />
              {searchResults.length > 0 && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="ds-search-matches-toggle"
                  aria-expanded={showMatches}
                  title={t('pdf:toolbar.search_matches')}
                  onClick={() => setShowMatches(open => !open)}
                >
                  <span className="sr-only">{t('pdf:toolbar.search_matches')}</span>
                  <span className="ds-search-info" role="status">
                    {isMobileLike
                      ? `${currentSearchIndex + 1}/${searchResults.length}`
                      : t('pdf:toolbar.result_count', { current: currentSearchIndex + 1, total: searchResults.length })}
                  </span>
                  <List size={15} />
                </DsButton>
              )}
              <DsButton variant="ghost" size="icon" iconOnly className="ds-btn ds-btn-sm" onClick={handlePrevSearchResult} disabled={!searchResults.length} title={t('pdf:toolbar.prev_match')} aria-label={t('pdf:toolbar.prev_match')}>
                <CaretUp size={15} />
              </DsButton>
              <DsButton variant="ghost" size="icon" iconOnly className="ds-btn ds-btn-sm" onClick={handleNextSearchResult} disabled={!searchResults.length} title={t('pdf:toolbar.next_match')} aria-label={t('pdf:toolbar.next_match')}>
                <CaretDown size={15} />
              </DsButton>
              <DsButton variant="ghost" size="icon" iconOnly className="ds-btn ds-btn-sm" onClick={handleCloseSearch} title={t('pdf:toolbar.close_search')} aria-label={t('pdf:toolbar.close_search')}>
                <X size={15} />
              </DsButton>
            </div>
            {(jumpHistory.backStack.length > 0 || jumpHistory.forwardStack.length > 0) && (
              <nav className="ds-search-history" aria-label={t('pdf:toolbar.jump_back_hint')}>
                {(['back', 'forward'] as const).map(direction => {
                  const back = direction === 'back';
                  const entry = back ? peekJumpBackEntry(jumpHistory) : peekJumpForwardEntry(jumpHistory);
                  const match = entry?.position?.match;
                  const hint = t(back ? 'pdf:toolbar.jump_back_hint' : 'pdf:toolbar.jump_forward_hint');
                  const destination = entry && t(back ? 'pdf:toolbar.jump_back' : 'pdf:toolbar.jump_forward', { page: entry.page });
                  const evidence = match?.query === lastCommittedSearchQueryRef.current && match.index < searchResults.length
                    ? `${match.index + 1}/${searchResults.length}` : match?.query;
                  return (
                    <DsButton key={direction} variant="ghost" size="sm" type="button"
                      disabled={!entry} onClick={back ? handleJumpBack : handleJumpForward}
                      title={hint} aria-label={[destination, evidence, hint].filter(Boolean).join(' · ')}
                      className="ds-search-history-step">
                      {back ? <ArrowUUpLeft size={14} /> : <ArrowUUpRight size={14} />}
                      {destination && <span>{destination}</span>}
                      {evidence && <b>{evidence}</b>}
                    </DsButton>
                  );
                })}
              </nav>
            )}
            {isSearching && searchProgress && (
              <span className="ds-search-progress" role="status">
                {t('pdf:toolbar.search_progress', searchProgress)}
              </span>
            )}
            {searchQuery.trim() && lastCommittedSearchQueryRef.current && !searchResults.length && !isSearching && (
              <span className="ds-search-no-results" role="status">
                {isScannedNoTextPdf && !ocrPages?.size && !showScannedBanner
                  ? t('pdf:toolbar.scanned_search_hint')
                  : t('pdf:toolbar.no_results')}
              </span>
            )}
            {showMatches && searchResults.length > 0 && (
              <PdfSearchResults
                hits={searchResults}
                current={currentSearchIndex}
                queryLength={searchQuery.trim().length}
                onChoose={(index) => {
                  setShowMatches(false);
                  navigateToSearchResult(index);
                  containerRef.current?.focus({ preventScroll: true });
                }}
              />
            )}
          </div>
        )}
        {/* 侧边栏（>640 并排面板；≤640 改为下方的全屏内联子屏，不再侧滑 overlay）
            ★ 桌面端常挂容器：开合走 width 过渡（--open 修饰类），内容按需挂载。
            ★ 目录/缩略图/书签/批注合并为同一侧栏的 tab（原书签/批注为独立浮动
            面板，与侧栏互相遮挡；合并后同域互斥切换，浮层只剩菜单类）。 */}
        {!useOverlaySidebar && (
          <div
            className={`ds-pdf__sidebar ${sidebarMode !== 'none' ? 'ds-pdf__sidebar--open' : ''}`}
            aria-hidden={sidebarMode === 'none'}
          >
            {renderedSidebarMode !== 'none' && (
              <div className="ds-pdf__sidebar-inner">
                <div className="ds-pdf__sidebar-tabs" role="tablist" aria-label={t('pdf:toolbar.sidebar')}>
                  {outline && outline.length > 0 && (
                    <DsButton
                      variant="ghost"
                      role="tab"
                      aria-selected={renderedSidebarMode === 'outline'}
                      className={`ds-pdf__sidebar-tab ${renderedSidebarMode === 'outline' ? 'active' : ''}`}
                      onClick={() => setSidebarMode('outline')}
                      title={sidebarTabLabels.outline}
                      aria-label={sidebarTabLabels.outline}
                    >
                      <List size={15} />
                    </DsButton>
                  )}
                  <DsButton
                    variant="ghost"
                    role="tab"
                    aria-selected={renderedSidebarMode === 'thumbnails'}
                    className={`ds-pdf__sidebar-tab ${renderedSidebarMode === 'thumbnails' ? 'active' : ''}`}
                    onClick={() => setSidebarMode('thumbnails')}
                    title={sidebarTabLabels.thumbnails}
                    aria-label={sidebarTabLabels.thumbnails}
                  >
                    <GridFour size={15} />
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    role="tab"
                    aria-selected={renderedSidebarMode === 'bookmarks'}
                    className={`ds-pdf__sidebar-tab ${renderedSidebarMode === 'bookmarks' ? 'active' : ''}`}
                    onClick={() => setSidebarMode('bookmarks')}
                    title={sidebarTabLabels.bookmarks}
                    aria-label={sidebarTabLabels.bookmarks}
                  >
                    <BookmarkSimple size={15} />
                    {bookmarks.length > 0 && <span className="ds-pdf__sidebar-tab-count">{bookmarks.length}</span>}
                  </DsButton>
                  {(canPersistAnnotations || highlights.length > 0) && (
                    <DsButton
                      variant="ghost"
                      role="tab"
                      aria-selected={renderedSidebarMode === 'highlights'}
                      className={`ds-pdf__sidebar-tab ${renderedSidebarMode === 'highlights' ? 'active' : ''}`}
                      onClick={() => setSidebarMode('highlights')}
                      title={sidebarTabLabels.highlights}
                      aria-label={sidebarTabLabels.highlights}
                    >
                      <Highlighter size={15} />
                      {highlights.length > 0 && <span className="ds-pdf__sidebar-tab-count">{highlights.length}</span>}
                    </DsButton>
                  )}
                  {selectionSourceId && (
                    <DsButton
                      variant="ghost"
                      role="tab"
                      aria-selected={renderedSidebarMode === 'related'}
                      className={`ds-pdf__sidebar-tab ${renderedSidebarMode === 'related' ? 'active' : ''}`}
                      onClick={() => setSidebarMode('related')}
                      title={sidebarTabLabels.related}
                      aria-label={sidebarTabLabels.related}
                    >
                      <LinkSimple size={15} />
                    </DsButton>
                  )}
                  {!chromeVisible && (
                    <DsButton variant="ghost" size="icon" iconOnly className="ds-btn ds-btn-sm ds-pdf__sidebar-close" onClick={() => setSidebarMode('none')} aria-label={t('pdf:a11y.close')}>
                      <X size={14} />
                    </DsButton>
                  )}
                </div>

                {/* 目录 */}
                {renderedSidebarMode === 'outline' && outline && (
                  <div className="ds-pdf__outline">
                    {outlineTip && (
                      <div className="ds-outline-tip ui-fade-in" role="status">{outlineTip}</div>
                    )}
                    <CustomScrollArea className="ds-outline-content" viewportClassName="ds-outline-content-viewport">
                      {outline.map((item, idx) => renderOutlineItem(item, 0, String(idx)))}
                    </CustomScrollArea>
                  </div>
                )}

                {/* 缩略图 */}
                {renderedSidebarMode === 'thumbnails' && (
                  <div className="ds-pdf__thumbnails-panel">
                    <CustomScrollArea className="ds-thumbnails-content" viewportRef={thumbnailsContainerRef} viewportClassName="ds-thumbnails-content-viewport">
                      <div
                        className="ds-thumbnails-virtualizer"
                        style={{
                          height: `${thumbnailVirtualizer.getTotalSize()}px`,
                          width: '100%',
                          position: 'relative',
                        }}
                      >
                        {thumbnailItems.map((virtualItem) => {
                          const pageNum = virtualItem.index + 1;
                          return (
                            <div
                              key={virtualItem.key}
                              data-index={virtualItem.index}
                              ref={thumbnailVirtualizer.measureElement}
                              style={{
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                width: '100%',
                                transform: `translateY(${virtualItem.start}px)`,
                              }}
                            >
                              {renderThumbnail(pageNum)}
                            </div>
                          );
                        })}
                      </div>
                    </CustomScrollArea>
                  </div>
                )}

                {/* 书签 */}
                {renderedSidebarMode === 'bookmarks' && renderBookmarkList()}

                {/* 批注 */}
                {renderedSidebarMode === 'highlights' && renderHighlightList()}

                {/* 关联：引用此资料的笔记 / 讨论过它的对话 */}
                {renderedSidebarMode === 'related' && selectionSourceId && (
                  <React.Suspense fallback={null}><PdfRelatedPanel sourceId={selectionSourceId} /></React.Suspense>
                )}
              </div>
            )}
          </div>
        )}

        {/* 页面容器 */}
        <CustomScrollArea
          className={`ds-pdf__content ${viewMode === 'dual' ? 'dual-page' : ''} ${isDarkReading ? 'dark-reading' : ''}`}
          viewportClassName="ds-pdf__content-viewport"
          viewportRef={pageContainerRef}
          orientation="both"
        >
          {loadError ? (
            <div className="ds-pdf__error">
              <p>{loadError}</p>
              {loadErrorHint && (
                <p style={{ fontSize: '12px', opacity: 0.7, maxWidth: '28rem', textAlign: 'center' }}>
                  {loadErrorHint}
                </p>
              )}
              <DsButton variant="ghost" size="sm" onClick={handleRetryLoad} className="gap-1.5 mt-2 [@media(pointer:coarse)]:!min-h-11">
                <ArrowClockwise size={14} />
                {t('common:retry')}
              </DsButton>
            </div>
          ) : (
            <Document
              className="ds-reading-document"
              key={fileSourceKey.key}
              file={file}
              options={pdfDocumentOptions}
              onItemClick={handlePdfInternalLinkClick}
              externalLinkTarget="_blank"
              externalLinkRel="noopener noreferrer"
              onLoadSuccess={(doc) => {
                if (!fileSourceKey.active) return;
                setPasswordState('none');
                passwordCallbackRef.current = null;
                handleDocumentLoadSuccess(doc);
                handleDocumentLoadSuccessWithDoc(doc as unknown as PDFDocumentProxy);
              }}
              onLoadError={handleDocumentLoadError}
              onSourceError={handleDocumentLoadError}
              onLoadProgress={({ loaded, total }: { loaded: number; total: number }) => {
                if (!fileSourceKey.active) return;
                if (total > 0) {
                  setLoadProgress(Math.min(100, Math.round((loaded / total) * 100)));
                }
              }}
              onPassword={(callback: (password: string | null) => void, reason: number) => {
                if (!fileSourceKey.active) return;
                // 密码 PDF：内联表单收集密码（非模态），错误可重试
                passwordCallbackRef.current = callback;
                setPasswordState(
                  reason === PasswordResponses.INCORRECT_PASSWORD ? 'incorrect' : 'required'
                );
                setIsLoading(false);
              }}
              loading={
                passwordState !== 'none' ? (
                  <PdfPasswordPrompt
                    incorrect={passwordState === 'incorrect'}
                    onSubmit={(password) => {
                      const callback = passwordCallbackRef.current;
                      passwordCallbackRef.current = null;
                      setPasswordState('none');
                      setIsLoading(true);
                      callback?.(password);
                    }}
                    onCancel={() => {
                      // 取消 → pdf.js 抛 PasswordException → 走既有错误界面（可重试）
                      const callback = passwordCallbackRef.current;
                      passwordCallbackRef.current = null;
                      setPasswordState('none');
                      callback?.(null);
                    }}
                  />
                ) : (
                  <div className="ds-pdf__loading">
                    <div className="ds-pdf__loading-spinner" />
                    <p>
                      {loadProgress !== null
                        ? t('pdf:loading_progress', { percent: loadProgress })
                        : t('pdf:loading')}
                    </p>
                    {loadProgress !== null && (
                      <div
                        className="ds-pdf__load-progress"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={loadProgress}
                      >
                        <div
                          className="ds-pdf__load-progress-fill"
                          style={{ width: `${loadProgress}%` }}
                        />
                      </div>
                    )}
                  </div>
                )
              }
            >
              {numPages > 0 && (
                <PdfViewportPriorityContext.Provider value={currentPage}>
                  <div
                    ref={pagesTransformRef}
                    className={`ds-pdf__pages-container ${viewMode === 'dual' ? 'dual' : 'single'}`}
                    onDoubleClick={handlePageDoubleClick}
                  >
                    <div
                      className="ds-pdf__pages-virtualizer"
                      style={{
                        height: `${pageVirtualizer.getTotalSize()}px`,
                        width: '100%',
                        position: 'relative',
                      }}
                    >
                      {pageVirtualItems.map((virtualRow) => {
                        const rowPages = getRowPages(virtualRow.index);
                        return (
                          <div
                            key={virtualRow.key}
                            data-index={virtualRow.index}
                            ref={pageVirtualizer.measureElement}
                            className={`ds-pdf__page-row ${viewMode === 'dual' ? 'dual' : 'single'}`}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              transform: `translateY(${virtualRow.start}px)`,
                            }}
                          >
                            {rowPages.map((pageNum) => renderPage(pageNum))}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </PdfViewportPriorityContext.Provider>
              )}
            </Document>
          )}
        </CustomScrollArea>
      </div>

      {/* ≤640：目录/缩略图/书签/批注全屏内联子屏（顶栏分段 + 返回；替代侧滑 overlay） */}
      {useOverlaySidebar && sidebarMode !== 'none' && (
        <div className="ds-pdf__mobile-panel ds-pdf__document-overlay" role="region" aria-label={sidebarTabLabels[sidebarMode]}>
          <div className="ds-pdf__mobile-panel-header">
            <DsButton variant="ghost" size="icon" iconOnly className="ds-btn" onClick={() => setSidebarMode('none')} aria-label={t('common:back')}>
              <CaretLeft size={18} />
            </DsButton>
            <div className="ds-pdf__mobile-panel-tabs" role="tablist">
              {outline && outline.length > 0 && (
                <DsButton
                  variant="ghost"
                  role="tab"
                  aria-selected={sidebarMode === 'outline'}
                  className={`ds-pdf__mobile-panel-tab [@media(pointer:coarse)]:!min-h-11 ${sidebarMode === 'outline' ? 'active' : ''}`}
                  onClick={() => setSidebarMode('outline')}
                >
                  {t('pdf:toolbar.outline')}
                </DsButton>
              )}
              <DsButton
                variant="ghost"
                role="tab"
                aria-selected={sidebarMode === 'thumbnails'}
                className={`ds-pdf__mobile-panel-tab [@media(pointer:coarse)]:!min-h-11 ${sidebarMode === 'thumbnails' ? 'active' : ''}`}
                onClick={() => setSidebarMode('thumbnails')}
              >
                {t('pdf:toolbar.thumbnails')}
              </DsButton>
              <DsButton
                variant="ghost"
                role="tab"
                aria-selected={sidebarMode === 'bookmarks'}
                className={`ds-pdf__mobile-panel-tab [@media(pointer:coarse)]:!min-h-11 ${sidebarMode === 'bookmarks' ? 'active' : ''}`}
                onClick={() => setSidebarMode('bookmarks')}
              >
                {t('pdf:bookmark.tabLabel')}
              </DsButton>
              {(canPersistAnnotations || highlights.length > 0) && (
                <DsButton
                  variant="ghost"
                  role="tab"
                  aria-selected={sidebarMode === 'highlights'}
                  className={`ds-pdf__mobile-panel-tab [@media(pointer:coarse)]:!min-h-11 ${sidebarMode === 'highlights' ? 'active' : ''}`}
                  onClick={() => setSidebarMode('highlights')}
                >
                  {t('pdf:toolbar.highlight_tab')}
                </DsButton>
              )}
              {selectionSourceId && (
                <DsButton
                  variant="ghost"
                  role="tab"
                  aria-selected={sidebarMode === 'related'}
                  className={`ds-pdf__mobile-panel-tab [@media(pointer:coarse)]:!min-h-11 ${sidebarMode === 'related' ? 'active' : ''}`}
                  onClick={() => setSidebarMode('related')}
                >
                  {sidebarTabLabels.related}
                </DsButton>
              )}
            </div>
            <span className="ds-pdf__mobile-panel-spacer" aria-hidden="true" />
          </div>

          {sidebarMode === 'outline' && outline && (
            <>
              {outlineTip && (
                <div className="ds-outline-tip ui-fade-in" role="status">{outlineTip}</div>
              )}
              <CustomScrollArea className="ds-outline-content" viewportClassName="ds-outline-content-viewport">
                {outline.map((item, idx) =>
                  renderOutlineItem(item, 0, String(idx), () => setSidebarMode('none'))
                )}
              </CustomScrollArea>
            </>
          )}

          {sidebarMode === 'thumbnails' && (
            <CustomScrollArea className="ds-thumbnails-content" viewportRef={thumbnailsContainerRef} viewportClassName="ds-thumbnails-content-viewport">
              <div
                className="ds-thumbnails-virtualizer"
                style={{
                  height: `${thumbnailVirtualizer.getTotalSize()}px`,
                  width: '100%',
                  position: 'relative',
                }}
              >
                {thumbnailItems.map((virtualItem) => {
                  const firstPage = virtualItem.index * thumbnailColumns + 1;
                  const rowPages: number[] = [];
                  for (let col = 0; col < thumbnailColumns; col++) {
                    const pageNum = firstPage + col;
                    if (pageNum <= numPages) rowPages.push(pageNum);
                  }
                  return (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      ref={thumbnailVirtualizer.measureElement}
                      className="ds-thumbnails-grid-row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualItem.start}px)`,
                      }}
                    >
                      {rowPages.map((pageNum) => (
                        <div key={pageNum} className="ds-thumbnails-grid-cell">
                          {renderThumbnail(pageNum, () => setSidebarMode('none'))}
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            </CustomScrollArea>
          )}

          {sidebarMode === 'bookmarks' && renderBookmarkList(() => setSidebarMode('none'))}
          {sidebarMode === 'related' && selectionSourceId && (
            <React.Suspense fallback={null}><PdfRelatedPanel sourceId={selectionSourceId} /></React.Suspense>
          )}

          {sidebarMode === 'highlights' && renderHighlightList(() => setSidebarMode('none'))}
        </div>
      )}

      {/* 底部工具栏 - 始终单行 */}
      <div className="ds-pdf__toolbar ds-pdf__toolbar--bottom" role="group" aria-label={t('pdf:toolbar.page_navigation')}>
        <div className="ds-pdf__toolbar-center">
          {renderPageNavigation('bottom')}
        </div>

      </div>

      {/* 阅读进度条（支持拖动跳页：拖动中显示目标页码，松手跳转） */}
      {numPages > 0 && (
        <div
          className={`ds-pdf__progress-bar ${scrubPage !== null ? 'scrubbing' : ''}`}
          role="slider"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuemin={1}
          aria-valuemax={numPages}
          aria-valuenow={scrubPage ?? currentPage}
          aria-valuetext={t('pdf:page_info', { current: scrubPage ?? currentPage, total: numPages })}
          aria-label={t('pdf:page_info', { current: scrubPage ?? currentPage, total: numPages })}
          onPointerDown={handleProgressPointerDown}
          onPointerMove={handleProgressPointerMove}
          onPointerUp={handleProgressPointerUp}
          onPointerCancel={handleProgressPointerCancel}
          onKeyDown={handleProgressKeyDown}
        >
          <div
            className="ds-pdf__progress-fill"
            style={{
              width: `${numPages > 0 ? Math.round(((scrubPage ?? currentPage) / numPages) * 100) : 0}%`,
            }}
          />
          {progressBarTicks.map((tick) => {
            const summaryLabel =
              tick.highlightCount > 0 && tick.searchCount > 0
                ? t('pdf:progress.tick_both', {
                    page: tick.page,
                    highlights: tick.highlightCount,
                    searches: tick.searchCount,
                  })
                : tick.highlightCount > 0
                  ? t('pdf:progress.tick_highlight_only', {
                      page: tick.page,
                      count: tick.highlightCount,
                    })
                  : t('pdf:progress.tick_search_only', {
                      page: tick.page,
                      count: tick.searchCount,
                    });
            const tooltip = tick.previewText
              ? `${summaryLabel} — ${tick.previewText}`
              : summaryLabel;
            return (
              <span
                key={tick.page}
                className={`ds-pdf__progress-tick${tick.searchCount > 0 && !tick.color ? ' ds-pdf__progress-tick--search' : ''}`}
                style={{
                  left: `${tick.percent}%`,
                  ...(tick.color ? { backgroundColor: tick.color } : {}),
                }}
                title={tooltip}
                data-page={tick.page}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  goToPage(tick.page, { forceJump: true });
                }}
              />
            );
          })}
          <span className="ds-pdf__progress-text font-mono tabular-nums">
            {scrubPage !== null ? `${scrubPage} / ${numPages}` : `${readingProgress}%`}
          </span>
        </div>
      )}

      {/* 区域截选遮挡制卡弹窗（模块级单例栈，确保 PDF 内点击「遮挡制卡」总有活跃监听） */}
      <React.Suspense fallback={null}>
        <ImageOcclusionBuilderModal defaultDeckName={fileName?.replace(/\.pdf$/i, '') || undefined} />
      </React.Suspense>
    </div>
  );
};

export const EnhancedPdfViewer = React.memo(EnhancedPdfViewerImpl);

export default EnhancedPdfViewer;

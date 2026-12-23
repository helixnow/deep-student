import { blockIdFromHeading } from '../../../contracts/note-block-link';
import { flashNoteBlock } from '@/components/crepe/plugins/blockSelection/locate';
/**
 * 笔记模块 Crepe 编辑器（基于 @milkdown/crepe 的 Markdown 编辑器）
 *
 * 编排层职责：
 * - 组合 save engine / conflict / focus mode / AI review 等独立 hook
 * - 托管 CrepeEditor 生命周期、全文 API、窗口化懒加载与跨组件事件桥接
 * - 渲染顶栏 chrome、横幅区、正文滚动区与历史/模板/查找/移动工具条
 */

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ArrowCounterClockwise, BookOpen, CaretDown, ChatTeardropText, CircleNotch, Code, CornersIn, DotsThree, EyeSlash, GitDiff, ImageSquare, MagicWand, Microphone, PencilLine, Printer, Robot, TreeStructure, X } from '@phosphor-icons/react';
import { editorViewCtx } from '@milkdown/kit/core';
import { readCrepeLinkHref, resolveCrepeEditorView } from '@/components/crepe/crepeViewAccess';
import { inlineSyncConfig } from '@milkdown/plugin-automd';
import type { EditorState } from '@milkdown/prose/state';
import type { CrepeFormattingState } from '@/components/crepe/formattingState';
import { CrepeEditor, type CrepeEditorApi } from '@/components/crepe';
import { readCrepeMarkdownSafe } from '@/components/crepe/crepeApiBuilder';
import { isSelectionClozed, isSelectionHighlighted, toggleClozeSelection, toggleHighlightSelection } from '@/components/crepe/plugins/highlight';
import type { CrepeSelectionAction } from '@/components/crepe/types';
// Keep shad/ScrollArea wrapper here so read-only windowing contract tests mocking @/components/custom-scroll-area capture viewportRef.
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { useMobileResourceMenu } from '@/components/layout/MobileResourceMenuContext';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import type { OpenImageOcclusionBuilderDetail } from '@/components/anki/occlusion/ImageOcclusionBuilderModal';
import { addTypedEventListener, dispatchTypedEvent } from '@/events/registry';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useTauriDragAndDrop } from '@/hooks/useTauriDragAndDrop';
import { SelectionToolbar, useTextSelection } from '@/shared/selection';
import { useSelectionTargetSessionId } from '@/shared/selection/SelectionTargetSessionContext';
import { serializeSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { isMacOS } from '@/utils/platform';
import { insertWikilink } from '@/components/crepe/plugins/wikilink/autocomplete';
import { parseWorkbenchDragData, WB_RESOURCE_MIME } from '@/features/workbench/hooks/useDesktopDrop';
import type { ContentSaveState } from '@/features/workbench/apps/content/contentDirtyRegistry';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import { requestHandoutSyncToMindmap } from '@/ui-kernel/services/handoutSyncBridge';
import { extractProvenanceLinksFromHandout } from '@/ui-kernel/services/mindmapHandoutBridge';
import { emitOutlineDebugLog, emitOutlineDebugSnapshot } from '../../debug-panel/events/NotesOutlineDebugChannel';

import { AIDiffPanel } from './AIDiffPanel';
import { useAIReview } from './aiReview';
import { isNotionEditing, subscribeEditingProfile } from '@/components/crepe/editingProfile';
import { isReviewShortcut } from './aiReviewModel';
import { resolveBannerSlots, type BannerId } from './bannerPriority';
import { FindReplacePanel } from './components/FindReplacePanel';
import { watchSelectionCounter, watchWorkbenchReadingAnchor } from './workbenchReadingAnchor';
import { useMobileEditorViewport } from './useMobileEditorViewport';
import { MobileEditorToolbar, type MobileEditorToolbarSelectionActions } from './components/MobileEditorToolbar';
import { NoteActiveRecallBar } from './components/NoteActiveRecallBar';
import { NoteSelectionCardDialog } from './components/NoteSelectionCardDialog';
import { captureSelectionCard, insertSelectionCard, type SelectionCardDraft } from './inlineCards/selectionCard';
import { NoteFloatingToc } from './components/NoteFloatingToc';
import {
  isInlineCopilotShortcut,
  NoteInlineCopilotBar,
  type NoteInlineCopilotIntentPayload,
} from './components/NoteInlineCopilotBar';
import { NoteLectureRecorderBar } from './components/NoteLectureRecorderBar';
import { lectureTarget, NoteLecturePlayback } from './components/NoteLecturePlayback';
import type { NoteSourceEditorHandle } from './components/NoteSourceEditor';
import { NotesConflictBanner } from './components/NotesConflictBanner';
import { NotesEditorHeader, type NoteBreadcrumbItem, type NoteTitleSaveHandle } from './components/NotesEditorHeader';
import { NotesPageActionsMenu } from './components/NotesPageActionsMenu';
import { NotesReviewCheckinBanner } from './components/NotesReviewCheckinBanner';
import { NotesSaveIndicator } from './components/NotesSaveIndicator';
import { NotesTemplatePanel } from './components/NotesTemplatePanel';
import { NOTES_ACTIVE_HEADING_EVENT, normalizeActiveHeadingText, type NotesActiveHeadingDetail } from '@/shared/notes/outlineActiveHeadingBridge';
import { CREATE_FROM_WIKILINK_EVENT, createNoteFromWikilinkTitle, parseCreateFromWikilinkEvent } from './createFromWikilink';
import { consumeNotesFindRequest, NOTES_FIND_QUERY_EVENT, type NotesFindQuery } from '@/events/notesFindQuery';
import { createFullDocumentApi, type FullDocumentApi, type FullDocumentSearchApi, type FullDocumentViewHost } from './fullDocument';
import { generateCardsFromNote, readNoteMarkdown } from './generateCardsFromNote';
import { consumeNotesHeadingTarget, NOTES_HEADING_TARGET_EVENT, notesHeadingTargetMatches, type NotesHeadingTarget } from './headingTargetBridge';
import { useNoteConflict, type NoteConflictAction } from './hooks/useNoteConflict';
import { prefersReducedMotion, useNoteFocusMode } from './hooks/useNoteFocusMode';
import { AUTO_SAVE_DEBOUNCE_MS, countNoteChars, fullMarkdownForReporting, useNoteSaveEngine } from './hooks/useNoteSaveEngine';
import { buildNoteBlockSemanticAnchor, emitNoteBlockAutoExcerpt, isNoteRevealHostVisible, registerNoteBlockRevealHandler } from './inlineCards/noteBlockExcerptBridge';
import {
  dispatchCompanionPromptToChat,
  dispatchInlineCopilotIntent,
  extractInlineCopilotContext,
  finalizeLectureRecordingAndSynthesize,
  INSERT_WIKILINK_EVENT,
  insertMarkdownSnippetAtCursor,
  LECTURE_SYNTHESIS_DISPATCHED_EVENT,
  LEGACY_OPEN_INLINE_COPILOT_EVENT,
  LEGACY_TOGGLE_ACTIVE_RECALL_EVENT,
  OPEN_INLINE_COPILOT_EVENT,
  saveConflictDraftAsCopy,
  TOGGLE_ACTIVE_RECALL_EVENT,
  TOGGLE_LECTURE_RECORDER_EVENT,
  type InlineCopilotContextSnapshot,
  type InsertWikilinkEventDetail,
  type OpenInlineCopilotEventDetail,
  type ToggleActiveRecallEventDetail,
  type ToggleLectureRecorderEventDetail,
} from './inlineCopilotBridge';
import { bindPendingLectureMediaRefs, type LectureRecordingResult } from './lectureAudioSync';
import { mergeExpandedMarkdown, shouldRequestLoadMore, type MarkdownLoadMoreResult } from './markdownWindow';
import { buildMobileEditorCommands } from './mobileEditorCommands';
import { applyNoteFormat, applyReviewedNote, bindNoteEditorHost, readNoteFormat, resetNoteUndo } from './noteEditorHost';
import { NoteFormatGate } from './NoteFormatGate';
import { NoteHistoryPanel } from './NoteHistoryPanel';
import { noteHostCoordinator } from './noteHostCoordinator';
import { resolveNoteReviewScope, saveReviewAs } from './noteReviewHost';
import { useNotesChromeSlot, useNotesChromeSlotVisible } from './notesChromeSlot';
import {
  dispatchPdfCitationNavigation,
  getRememberedNoteScrollPosition,
  isPdfCitationHref,
  parsePdfCitationHref,
  rememberNoteScrollPosition,
  resolveClosestWorkbenchWindowId,
} from './pdfCitationNav';
import { captureTemplateInsertion, templateDocumentHost, type TemplateInsertionBookmark } from './noteTemplateHost';
import { applyNoteTemplate, fillUnsetTemplateLearningProps, type NoteTemplate, type NoteTemplateLearningPropsHost } from './noteTemplates';
import { consumeNotesQuoteTarget, findQuoteBlockIndex, NOTES_QUOTE_TARGET_EVENT, type NotesQuoteTarget } from './quoteTarget';
import { useTemplateLearningPropsHost } from './useTemplateLearningPropsHost';
import { buildWikilinkPluginHostConfig, refreshWikilinkNotesCache } from './wikilinkNotesCache';

import '@/styles/notes-typography.css';
import './styles/notes-editor-chrome.css';

/** 源码模式编辑器懒加载：@codemirror/lang-markdown 仅在用户切换到 Markdown 源码视图时拉取 */
const NoteSourceEditor = React.lazy(() =>
  import('./components/NoteSourceEditor').then((module) => ({
    default: module.NoteSourceEditor,
  })),
);

/** 重型打印预览与图片遮挡制卡模态框按需懒加载：杜绝首屏包泄漏 */
const NotePrintPreviewDialog = React.lazy(() =>
  import('./components/NotePrintPreviewDialog').then((module) => ({
    default: module.NotePrintPreviewDialog,
  })),
);

const ImageOcclusionBuilderModal = React.lazy(() =>
  import('@/components/anki/occlusion/ImageOcclusionBuilderModal').then((module) => ({
    default: module.ImageOcclusionBuilderModal,
  })),
);

const OPEN_IMAGE_OCCLUSION_BUILDER_EVENT_NAME = 'ds:open-image-occlusion-builder';

/** 「荧光笔高亮」浮条图标（24×24 填充，Material border_color，Apache-2.0） */
const HIGHLIGHT_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M17.75 7L14 3.25l-10 10V17h3.75l10-10zm2.96-2.96c.39-.39.39-1.02 0-1.41L18.37.29a.9959.9959 0 0 0-1.41 0L15 2.25 18.75 6l1.96-1.96zM2 20h20v4H2v-4z"/></svg>';
/** 「挖空制卡」浮条图标（24×24 填充，Material style / Cloze，Apache-2.0） */
const CLOZE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 5h4v2H6v10h2v2H4V5zm16 0v14h-4v-2h2V7h-2V5h4zM9 11h6v2H9v-2z"/></svg>';
/** 「原位 AI 微指令」浮条图标（24×24 填充，Material auto_fix_high，Apache-2.0） */
const INLINE_COPILOT_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M7.5 5.6L10 7 8.6 4.5 10 2 7.5 3.4 5 2l1.4 2.5L5 7zm12 9.8L17 14l1.4 2.5L17 19l2.5-1.4L22 19l-1.4-2.5L22 14zM22 2l-2.5 1.4L17 2l1.4 2.5L17 7l2.5-1.4L22 7l-1.4-2.5zm-7.63 5.29a.996.996 0 0 0-1.41 0L1.29 18.96a.996.996 0 0 0 0 1.41l2.34 2.34c.39.39 1.02.39 1.41 0L16.7 11.05a.996.996 0 0 0 0-1.41l-2.33-2.35z"/></svg>';
/** 「问 AI」浮条图标（24×24 填充，对话气泡文本，Apache-2.0） */
const ASK_AI_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H5.17L4 17.17V4h16v12zM7 9h10v2H7V9zm0-3h10v2H7V6zm0 6h7v2H7v-2z"/></svg>';
/** 「加入聊天」浮条图标（24×24 填充，Material add_comment，Apache-2.0） */
const ADD_TO_CHAT_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M22 4c0-1.1-.9-2-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h14l4 4V4zm-2 13.17L18.83 16H4V4h16v13.17zM13 5h-2v4H7v2h4v4h2v-4h4V9h-4z"/></svg>';
/** 「摘录到导图」浮条图标（24×24 填充，Material account_tree，Apache-2.0） */
const EXCERPT_TO_MINDMAP_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M22 11V3h-7v3H9V3H2v8h7V8h2v10h4v3h7v-8h-7v3h-2V8h2v3z"/></svg>';

/** 专注模式下仅保留的数据安全/阻断级与进行中的交互式 AI 审阅横幅（排除 header-section 隐藏 DOM 与非关键提示） */
const FOCUS_MODE_CRITICAL_BANNERS: ReadonlySet<BannerId> = new Set<BannerId>([
  'conflict',
  'host-refresh-error',
  'draft-persistence-error',
  'recovery-draft',
  'ai-diff',
  'ai-collapsed',
]);

// ── 移动端底部工具条单实例门控 ──
// 多个可见编辑器实例（分屏/多面板）以"最近交互（focusin/pointerdown）"的实例为唯一持有者。
let mobileToolbarOwnerId: string | null = null;
const mobileToolbarOwnerListeners = new Set<() => void>();
const notifyMobileToolbarOwnerChange = () => { mobileToolbarOwnerListeners.forEach((fn) => fn()); };
const claimMobileToolbarOwner = (id: string) => { if (mobileToolbarOwnerId !== id) { mobileToolbarOwnerId = id; notifyMobileToolbarOwnerChange(); } };
const releaseMobileToolbarOwner = (id: string) => { if (mobileToolbarOwnerId === id) { mobileToolbarOwnerId = null; notifyMobileToolbarOwnerChange(); } };
const subscribeMobileToolbarOwner = (fn: () => void) => { mobileToolbarOwnerListeners.add(fn); return () => { mobileToolbarOwnerListeners.delete(fn); }; };
const getMobileToolbarOwner = () => mobileToolbarOwnerId;

export type NotesEditorWindowingState = {
  enabled: boolean;
  loadedLineCount: number;
  totalLineCount: number;
  hasMore: boolean;
  isLoadingMore?: boolean;
  loadMoreError?: string | null;
  preloadPx?: number;
};

export interface NotesCrepeEditorProps {
  /** DSTU 模式：初始内容 */
  initialContent?: string;
  /** DSTU 模式：初始标题 */
  initialTitle?: string;
  /** DSTU 模式：保存回调 */
  onSave?: (content: string) => Promise<void>;
  /** DSTU 模式：标题变更回调 */
  onTitleChange?: (title: string) => Promise<void>;
  /** DSTU 模式：笔记 ID（用于事件标识） */
  noteId?: string;
  /** 是否只读 */
  readOnly?: boolean;
  /** 自定义类名 */
  className?: string;
  /** 编辑器操作栏右侧的宿主应用动作（如属性/大纲入口） */
  headerActions?: React.ReactNode;
  /** 编辑器实例变化回调（创建/销毁） */
  onEditorReady?: (api: CrepeEditorApi | null) => void;
  /** Add host-owned full-document operations before any editor consumer receives the API. */
  extendEditorApi?: (api: CrepeEditorApi) => CrepeEditorApi;
  /** ACR R1-13：编辑器 API 就绪/销毁回调（供 workbench noteDriver 注册表）。 */
  onEditorApiReady?: (api: CrepeEditorApi | null, previousApi?: CrepeEditorApi) => void;
  /** Optional save-state bridge for owning tab strips. */
  onSaveStateChange?: (state: ContentSaveState) => void;
  /** ACR R1-13：存在时把 isCurrentNoteDirty 挂到 contentDirtyRegistry（probe / canClose）。 */
  dirtyRegistryKey?: { typeId: string; instanceKey: string };
  /** Exact Workbench window for local ACR suggestion routing. */
  acrWindowId?: string;
  /** Focus-mode events affect only this owning Notes workspace. */
  focusModeScopeId?: string;
  windowingState?: NotesEditorWindowingState;
  onRequestLoadMore?: (currentMarkdown: string) => Promise<MarkdownLoadMoreResult | null | void>;
  onRetryLoadMore?: () => void;
  /** P1-10：DSTU 模式标签（透传给标题下方的内联标签行） */
  tags?: string[];
  /** P1-10：DSTU 模式标签变更回调 */
  onTagsChange?: (tags: string[]) => Promise<void> | void;
  /** 移动端抽屉/子屏打开或标签不活跃期间置 true，暂时隐藏 body 级底部工具条。 */
  suppressMobileToolbar?: boolean;
  /** DSTU 文档面包屑路径（由工作区或资源库宿主传入） */
  breadcrumbs?: readonly NoteBreadcrumbItem[];
  /** 点击面包屑项时的宿主导航回调 */
  onBreadcrumbClick?: (item: NoteBreadcrumbItem) => void;
  /** 右侧常驻大纲面板已打开时抑制画布右侧悬浮目录 */
  suppressFloatingToc?: boolean;
  /** 宿主标签页是否处于当前可见激活态（非激活标签不向共享标题栏 slot portal 操作菜单） */
  isActive?: boolean;
  /** 外层顶栏已同屏显示对应显隐切换按钮时隐藏辅助栏内部冗余的关闭 X */
  visibleAuxiliaryToggles?: Partial<Record<'findReplace' | 'activeRecall' | 'lectureRecorder' | 'inlineCopilot', boolean>>;
}

type NoteCommandTarget = {
  noteId?: string;
  paneId?: 'main' | 'right';
  windowId?: string;
};

function applyLectureMarkers(api: CrepeEditorApi, markdown: string): boolean {
  // The link is already parsed. AutoMD's cursor placeholder at the link boundary
  // can extend the mark over the following text on the next frame. Suppress only
  // this synchronous editor update, preserving normal typing and undo.
  const ctx = api.getCrepe()?.editor.ctx;
  const config = ctx?.isInjected?.(inlineSyncConfig.key) ? ctx.get(inlineSyncConfig.key) : undefined;
  if (ctx && config) ctx.set(inlineSyncConfig.key, { ...config, shouldSyncNode: () => false });
  try {
    return api.setMarkdown(markdown, { addToHistory: true });
  } finally {
    if (ctx && config) ctx.set(inlineSyncConfig.key, config);
  }
}

/** Resolve against live shells so a retained tab, a preview or an unmounted window cannot win by listener order. */
function resolveNoteCommandHost(target?: NoteCommandTarget, insertFromInspector = false): HTMLElement | undefined {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('.notes-crepe-shell[data-note-command-host]'))
    .filter((shell) => {
      if (shell.closest('[hidden], [inert], [aria-hidden="true"], [data-minimized="true"]')) return false;
      if (target?.noteId && target.noteId !== shell.dataset.noteId) return false;
      const windowId = shell.dataset.noteWindowId || resolveClosestWorkbenchWindowId(shell);
      if (target?.windowId && target.windowId !== windowId) return false;
      const paneId = shell.closest<HTMLElement>('[data-notes-pane]')?.dataset.notesPane
        ?? (shell.closest('#notes-workspace-right-pane') ? 'right' : 'main');
      if (target?.paneId && target.paneId !== paneId) return false;
      // The narrow links inspector temporarily deactivates its own underlying pane.
      if (shell.dataset.noteCommandHost !== 'active'
        && !(insertFromInspector && target?.windowId && target.paneId && target.noteId
          && shell.closest('[data-backlinks-open="true"][data-backlinks-overlay="true"]'))) return false;
      return shell.checkVisibility?.({ visibilityProperty: true }) !== false;
    });
  if (candidates.length <= 1) return candidates[0];
  const focused = candidates.find((shell) => shell.contains(document.activeElement));
  if (focused) return focused;
  // A palette or toolbar can have DOM focus. Never guess between two matching windows.
  const focusedWindow = document.activeElement?.closest('[data-wb-window-id]')
    ?? document.querySelector('[data-wb-window-id][data-focused="true"]');
  const inWindow = candidates.filter((shell) => focusedWindow?.contains(shell));
  return inWindow.length === 1 ? inWindow[0] : undefined;
}

export const NotesCrepeEditor: React.FC<NotesCrepeEditorProps> = (props) => (
  <NoteFormatGate noteId={props.noteId}>
    <NotesCrepeEditorBody {...props} />
  </NoteFormatGate>
);

const NotesCrepeEditorBody: React.FC<NotesCrepeEditorProps> = ({
  initialContent = '',
  initialTitle,
  onSave,
  onTitleChange,
  noteId,
  readOnly = false,
  className,
  headerActions,
  onEditorReady,
  extendEditorApi,
  onEditorApiReady,
  onSaveStateChange,
  dirtyRegistryKey,
  acrWindowId,
  focusModeScopeId,
  windowingState,
  onRequestLoadMore,
  onRetryLoadMore,
  tags,
  onTagsChange,
  suppressMobileToolbar = false,
  breadcrumbs,
  onBreadcrumbClick,
  suppressFloatingToc = false,
  isActive = true,
  visibleAuxiliaryToggles,
}) => {
  const { t, i18n } = useTranslation(['notes', 'common', 'chatV2']);
  const notionEditing = useSyncExternalStore(subscribeEditingProfile, isNotionEditing, () => false);
  const hostInstanceId = useId();
  const templatePanelId = useId();
  const mobileToolbarInstanceId = useId();

  // ── 编辑器实例与 DOM 引用 ──
  const [editorApi, setEditorApi] = useState<CrepeEditorApi | null>(null);
  const lifecycleApiRef = useRef<CrepeEditorApi | null>(null);
  const baseApiRef = useRef<CrepeEditorApi | null>(null);
  const editorNoteIdRef = useRef<string | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostRefreshError, setHostRefreshError] = useState<string | null>(null);
  const programmaticUpdateRef = useRef(false);
  const currentRenderedNoteRef = useRef<string | null>(null);
  currentRenderedNoteRef.current = noteId ?? null;
  const loadMoreInFlightRef = useRef(false);
  const lastAppliedWindowLineCountRef = useRef<number | null>(null);
  const windowingStateRef = useRef(windowingState);
  windowingStateRef.current = windowingState;

  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const selectionContainerRef = useRef<HTMLDivElement | null>(null);
  const attachEditorSurfaceRefs = useCallback((el: HTMLDivElement | null) => {
    dropZoneRef.current = el;
    selectionContainerRef.current = el;
  }, []);
  const noteSelection = useTextSelection(selectionContainerRef);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const notesShellRef = useRef<HTMLDivElement>(null);
  const selectionTargetSessionId = useSelectionTargetSessionId();
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const prevIsActiveRef = useRef(isActive);
  const explicitNavAtRef = useRef(0);
  const restoreScrollRafsRef = useRef<number[]>([]);
  const restoringScrollRef = useRef(false);
  const lastRestoredNoteRef = useRef<string | null>(null);
  const findReplaceContainerRef = useRef<HTMLDivElement | null>(null);
  const templateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const templateInsertionRef = useRef<TemplateInsertionBookmark | null>(null);
  const pageActionsRef = useRef<HTMLDivElement | null>(null);
  const pendingTemplatePropsRef = useRef<{
    template: NoteTemplate;
    markdown: string;
    baseline: ReturnType<NoteTemplateLearningPropsHost['getProps']>;
    next: Record<string, unknown>;
  } | null>(null);

  // ── 模式与面板 UI 状态 ──
  const [readingMode, setReadingMode] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const sourceModeRef = useRef(false);
  sourceModeRef.current = sourceMode;
  const [sourceDraft, setSourceDraft] = useState(initialContent);
  const sourceDraftRef = useRef(initialContent);
  sourceDraftRef.current = sourceDraft;
  const sourceEditorRef = useRef<NoteSourceEditorHandle | null>(null);
  const pendingSourceFocusRef = useRef(false);
  const pendingSourceSearchQueryRef = useRef<string | undefined>(undefined);
  const togglingSourceModeRef = useRef(false);
  const togglingReadingModeRef = useRef(false);
  const [movingToTrash, setMovingToTrash] = useState(false);
  const [liveTocMarkdown, setLiveTocMarkdown] = useState(initialContent);
  const tocSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const publishActiveHeadingRef = useRef<() => void>(() => {});
  const [isReviewDue, setIsReviewDue] = useState(false);
  const [selectedCharCount, setSelectedCharCount] = useState(0);
  const [bannerQueueExpanded, setBannerQueueExpanded] = useState(false);
  const [isFindReplaceOpen, setIsFindReplaceOpen] = useState(false);
  const [findReadFirst, setFindReadFirst] = useState(false);
  const [findInitialQuery, setFindInitialQuery] = useState('');
  const [findInitialMatch, setFindInitialMatch] = useState<NotesFindQuery['match']>();
  const [charCount, setCharCount] = useState<number | undefined>(undefined);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);
  const [occlusionOpen, setOcclusionOpen] = useState(false);
  const [occlusionDetail, setOcclusionDetail] = useState<OpenImageOcclusionBuilderDetail | undefined>(undefined);
  const [occlusionSessionKey, setOcclusionSessionKey] = useState(0);
  const [inlineCopilotOpen, setInlineCopilotOpen] = useState(false);
  const [inlineCopilotFocusSignal, setInlineCopilotFocusSignal] = useState(0);
  const [inlineCopilotContext, setInlineCopilotContext] = useState<InlineCopilotContextSnapshot>({ selectedText: '' });
  const [activeRecallOpen, setActiveRecallOpen] = useState(false);
  const [lectureRecorderOpen, setLectureRecorderOpen] = useState(false);
  const [lecturePlayback, setLecturePlayback] = useState<ReturnType<typeof lectureTarget>>(null);
  const [lectureSessionActive, setLectureSessionActive] = useState(false);
  const lectureSessionActiveRef = useRef(false);
  const [generatingCards, setGeneratingCards] = useState(false);
  const [generatingMindmap, setGeneratingMindmap] = useState(false);
  const [syncingHandout, setSyncingHandout] = useState(false);
  const [pageActionsOpen, setPageActionsOpen] = useState(false);

  const handleLectureSessionActiveChange = useCallback((active: boolean) => {
    lectureSessionActiveRef.current = active;
    if (active) setLecturePlayback(null);
    setLectureSessionActive(active);
  }, []);

  const activateAuxiliaryBar = useCallback((bar: 'findReplace' | 'activeRecall' | 'lectureRecorder' | 'inlineCopilot') => {
    if (bar === 'findReplace') {
      setIsFindReplaceOpen(true);
      setActiveRecallOpen(false);
      setInlineCopilotOpen(false);
      if (!lectureSessionActiveRef.current) setLectureRecorderOpen(false);
      return;
    }
    if (bar === 'activeRecall') {
      setActiveRecallOpen(true);
      setIsFindReplaceOpen(false);
      setInlineCopilotOpen(false);
      if (!lectureSessionActiveRef.current) setLectureRecorderOpen(false);
      return;
    }
    if (bar === 'inlineCopilot') {
      setInlineCopilotOpen(true);
      setIsFindReplaceOpen(false);
      setActiveRecallOpen(false);
      if (!lectureSessionActiveRef.current) setLectureRecorderOpen(false);
      return;
    }
    setLectureRecorderOpen(true);
    setIsFindReplaceOpen(false);
    setActiveRecallOpen(false);
    setInlineCopilotOpen(false);
  }, []);

  const systemWriteLocked = readOnly || hostBusy || hostRefreshError !== null;
  const effectiveReadOnly = systemWriteLocked || readingMode;
  const userReadOnlyRef = useRef(readOnly || readingMode);
  userReadOnlyRef.current = readOnly || readingMode;
  const learningPropsHost = useTemplateLearningPropsHost(noteId, effectiveReadOnly);

  // ── 1. 焦点模式 ──
  const focus = useNoteFocusMode({ focusModeScopeId });
  const { focusMode, focusModeRef, setFocusMode, toggleFocusMode } = focus;

  const handleExternalContentSync = useCallback((nextMarkdown: string) => {
    setSourceDraft(nextMarkdown);
    setLiveTocMarkdown(nextMarkdown);
  }, []);

  // ── 2. 自动保存 / 草稿恢复 / 脏状态引擎 ──
  const save = useNoteSaveEngine({
    noteId, initialContent, initialTitle, onSave, readOnly, effectiveReadOnly,
    acrWindowId, hostInstanceId, dirtyRegistryKey, onSaveStateChange,
    editorApi, lifecycleApiRef, editorNoteIdRef, currentRenderedNoteRef,
    programmaticUpdateRef, dropZoneRef, onCharCountChange: setCharCount,
    sourceModeRef, onExternalContentSync: handleExternalContentSync,
  });
  const {
    bumpDocumentRevision,
    cancelDebounce,
    closingNoteRef,
    contentRef,
    discardDraftForDelete,
    documentRevisionRef,
    draftByNoteRef,
    flushNoteDraftRef,
    fullViewMaterializedRef,
    handleChange: handleSaveChange,
    handleDocumentChange: handleSaveDocumentChange,
    handleManualSave,
    inFlightSaveRef,
    invalidNotesRef,
    isComposingRef,
    isCurrentNoteDirty,
    isUnmountedRef,
    lastSavedMapRef,
    lockedNotesRef,
    pendingSaveQueueRef,
    privilegedFlushRef,
    projectedMarkdownRef,
    projectingFullViewRef,
    queueSave,
    retainFailedDraft,
    saveTimerRef,
    setIsDirty,
    unsavedDocChangeRef,
  } = save;

  // Only versions involved in this conflict are eligible for replacement.
  // Read the live editor so a keystroke still waiting for serialization counts.
  const matchesConflictDocument = useCallback((action: NoteConflictAction) => {
    const live = fullMarkdownForReporting(editorApi, contentRef.current, sourceModeRef.current);
    if (live === undefined) return false;
    if (live === action.mineContent || live === action.serverContent) return true;
    if (sourceModeRef.current || action.serverContent === undefined) return false;
    try { return editorApi?.normalizeMarkdown?.(action.serverContent) === live; }
    catch { return false; }
  }, [contentRef, editorApi]);

  const handleApplyMergedConflict = useCallback((mergedContent: string, targetNoteId: string) => {
    if (!sourceModeRef.current && editorApi) {
      programmaticUpdateRef.current = true;
      try {
        if (editorApi.setMarkdown(mergedContent, { addToHistory: false }) === false) {
          showGlobalNotification('warning', t('notes:fullDocument.errors.not_applied'));
          return false;
        }
      } catch (error) {
        showGlobalNotification('error', getErrorMessage(error));
        return false;
      } finally {
        programmaticUpdateRef.current = false;
      }
    }
    cancelDebounce();
    (editorApi as FullDocumentViewHost | null)?.acceptFullDocumentView?.(mergedContent);
    save.fullViewMaterializedRef.current = true;
    contentRef.current = mergedContent;
    draftByNoteRef.current.set(targetNoteId, mergedContent);
    setSourceDraft(mergedContent);
    setLiveTocMarkdown(mergedContent);
    setCharCount(countNoteChars(mergedContent));
    setIsDirty(true);
    void queueSave(mergedContent, targetNoteId).catch(() => {});
    return true;
  }, [cancelDebounce, contentRef, draftByNoteRef, editorApi, queueSave, save.fullViewMaterializedRef, setIsDirty, t]);

  // ── 3. 保存冲突与内联 Diff 对比（接入共同基线与三路无损合并） ──
  const conflict = useNoteConflict({
    noteId,
    windowId: acrWindowId,
    noteIdRef: save.noteIdRef,
    contentRef,
    isUnmountedRef,
    baseContentRef: lastSavedMapRef,
    onConflictDetected: save.handleConflictDetected,
    onConflictResolved: () => save.setSaveError(null),
    canReplaceCurrent: action => {
      if (!effectiveReadOnly && matchesConflictDocument(action)) return true;
      showGlobalNotification('warning', t('notes:editor.conflict_restore_outdated'));
      return false;
    },
    onApplyMerged: handleApplyMergedConflict,
  });
  const { conflictDiffOpen, setConflictDiffOpen } = conflict;
  const activeConflictRef = useRef(conflict.conflictAction);
  activeConflictRef.current = conflict.conflictAction;

  // ── 切换笔记 / 只读态复位 ──
  const initialCharSourceRef = useRef('');
  initialCharSourceRef.current = initialContent;
  // Loading a translation namespace replaces t without changing the note.
  // It must not reset a search hit delivered while the editor was mounting.
  const translationRef = useRef(t);
  translationRef.current = t;
  useEffect(() => {
    const api = editorNoteIdRef.current === noteId ? lifecycleApiRef.current : null;
    const full = api
      ? fullMarkdownForReporting(api, initialCharSourceRef.current)
      : windowingStateRef.current?.hasMore ? undefined : initialCharSourceRef.current;
    setCharCount(full === undefined ? undefined : countNoteChars(full));
  }, [noteId]);

  useEffect(() => {
    if (tocSyncTimerRef.current) {
      clearTimeout(tocSyncTimerRef.current);
      tocSyncTimerRef.current = null;
    }
    setHistoryOpen(false);
    setTemplateMenuOpen(false);
    setIsFindReplaceOpen(false);
    setFindInitialQuery('');
    setFindInitialMatch(undefined);
    setFindReadFirst(false);
    setInlineCopilotOpen(false);
    setInlineCopilotContext({ selectedText: '' });
    setActiveRecallOpen(false);
    setLectureRecorderOpen(false);
    setLecturePlayback(null);
    lectureSessionActiveRef.current = false;
    setLectureSessionActive(false);
    sourceModeRef.current = false;
    pendingSourceFocusRef.current = false;
    pendingSourceSearchQueryRef.current = undefined;
    togglingSourceModeRef.current = false;
    togglingReadingModeRef.current = false;
    setMovingToTrash(false);
    setSourceMode(false);
    setIsReviewDue(false);
    setBannerQueueExpanded(false);
    setSelectedCharCount(0);
    setLiveTocMarkdown(initialCharSourceRef.current);
    setSourceDraft(initialCharSourceRef.current);
    fullViewMaterializedRef.current = false;
    templateInsertionRef.current = null;
    pendingTemplatePropsRef.current = null;
    setHostBusy(!!noteId && lockedNotesRef.current.has(noteId));
    setHostRefreshError(noteId && invalidNotesRef.current.has(noteId) ? translationRef.current('notes:host.pending_refresh', '笔记等待刷新。') : null);
    bumpDocumentRevision();
  }, [noteId, bumpDocumentRevision, fullViewMaterializedRef, invalidNotesRef, lockedNotesRef]);

  useEffect(() => () => {
    if (tocSyncTimerRef.current) {
      clearTimeout(tocSyncTimerRef.current);
      tocSyncTimerRef.current = null;
    }
  }, []);

  const clearNoteSelectionRef = useRef(noteSelection.clear);
  clearNoteSelectionRef.current = noteSelection.clear;
  useEffect(() => {
    clearNoteSelectionRef.current();
    setSelectedCharCount(0);
  }, [noteId, sourceMode]);

  useEffect(() => {
    if (effectiveReadOnly) {
      setTemplateMenuOpen(false);
      setInlineCopilotOpen(false);
      // A temporary document lock must not dispose of an active recording or its only backup.
      if (!lectureSessionActiveRef.current) setLectureRecorderOpen(false);
    }
  }, [effectiveReadOnly]);

  // ── 响应式视口、宿主 chrome slot 与移动端底部工具条门控 ──
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const isSmallScreen = useIsMobile();
  const mobileResourceMenu = useMobileResourceMenu();
  const hasMobileResourceMenu = isSmallScreen && mobileResourceMenu !== undefined;
  const notesChromeSlot = useNotesChromeSlot();
  const notesChromeSlotVisible = useNotesChromeSlotVisible();
  const isTouchEditingSurface = isSmallScreen || isCoarsePointer;

  useEffect(() => { setPageActionsOpen(false); }, [noteId, hasMobileResourceMenu]);
  useEffect(() => {
    if (!pageActionsOpen) return;
    const frame = requestAnimationFrame(() => {
      pageActionsRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [pageActionsOpen]);

  const titleSaveRef = useRef<NoteTitleSaveHandle | null>(null);
  const [editingHeader, setEditingHeader] = useState(false);
  const [shellInViewport, setShellInViewport] = useState(true);
  const wantsMobileToolbar = isActive && isTouchEditingSurface && !isFindReplaceOpen && !activeRecallOpen && !effectiveReadOnly && !sourceMode && !!editorApi && !suppressMobileToolbar && shellInViewport;
  const mobileToolbarOwner = useSyncExternalStore(subscribeMobileToolbarOwner, getMobileToolbarOwner);
  useEffect(() => {
    if (!wantsMobileToolbar) return undefined;
    return () => releaseMobileToolbarOwner(mobileToolbarInstanceId);
  }, [wantsMobileToolbar, mobileToolbarInstanceId]);
  useEffect(() => {
    if (wantsMobileToolbar && mobileToolbarOwner === null) claimMobileToolbarOwner(mobileToolbarInstanceId);
  }, [wantsMobileToolbar, mobileToolbarOwner, mobileToolbarInstanceId]);
  // Keep ownership while the title or a tag input has keyboard focus. Its
  // native undo and text selection must never target the old body selection.
  const showMobileToolbar = wantsMobileToolbar && !editingHeader && mobileToolbarOwner === mobileToolbarInstanceId;

  const [formattingState, setFormattingState] = useState<CrepeFormattingState>({});
  const handleFormattingChange = useCallback((next: CrepeFormattingState) => {
    setFormattingState((cur) => Object.keys(next).every((k) => cur[k as keyof CrepeFormattingState] === next[k as keyof CrepeFormattingState]) ? cur : next);
  }, []);

  useEffect(() => {
    if (!isTouchEditingSurface && !notesChromeSlot) { setShellInViewport(true); return undefined; }
    const shell = notesShellRef.current;
    if (!shell) return undefined;
    setShellInViewport(shell.getClientRects().length > 0);
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setShellInViewport(entry.isIntersecting);
    });
    observer.observe(shell);
    return () => observer.disconnect();
  }, [isTouchEditingSurface, notesChromeSlot]);

  useEffect(() => {
    if (!wantsMobileToolbar) return undefined;
    const shell = notesShellRef.current;
    if (!shell) return undefined;
    const claim = () => claimMobileToolbarOwner(mobileToolbarInstanceId);
    shell.addEventListener('focusin', claim);
    shell.addEventListener('pointerdown', claim);
    return () => { shell.removeEventListener('focusin', claim); shell.removeEventListener('pointerdown', claim); };
  }, [wantsMobileToolbar, mobileToolbarInstanceId]);

  const resolveSelectionEditorState = useCallback((arg?: unknown): EditorState | null => {
    if (arg && typeof arg === 'object') {
      if ('selection' in arg && 'doc' in arg) return arg as EditorState;
      if ('state' in arg && (arg as { state?: unknown }).state) {
        const candidate = (arg as { state: unknown }).state;
        if (candidate && typeof candidate === 'object' && 'selection' in candidate && 'doc' in candidate) {
          return candidate as EditorState;
        }
      }
      if ('get' in arg && typeof (arg as { get: unknown }).get === 'function') {
        try {
          const view = (arg as { get: (k: unknown) => { state?: EditorState } | undefined }).get(editorViewCtx);
          if (view?.state) return view.state;
        } catch { /* ignore */ }
      }
    }
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      return view && !view.isDestroyed ? view.state : null;
    } catch {
      return null;
    }
  }, [editorApi]);

  const openLocalFind = useCallback(() => {
    const selection = resolveSelectionEditorState();
    const range = selection?.selection;
    const text = selection && range && !range.empty && range.to - range.from <= 256
      ? selection.doc.textBetween(range.from, range.to, '\n').trim() : '';
    setFindReadFirst(false);
    setFindInitialQuery(text.includes('\n') ? '' : text);
    setFindInitialMatch(undefined);
    activateAuxiliaryBar('findReplace');
  }, [activateAuxiliaryBar, resolveSelectionEditorState]);

  const mobileCommands = buildMobileEditorCommands(editorApi, {
    noteId,
    enableGenerateCards: true,
    noteTitle: initialTitle,
    openFind: openLocalFind,
  });

  // ── 笔记工具动作（模板 / 制卡 / 导图 / 讲义回写） ──
  const applyTemplate = useCallback(async (template: NoteTemplate) => {
    if (!editorApi || effectiveReadOnly) return;
    try {
      const api = editorApi as FullDocumentApi;
      const baseline = api.getFullDocument();
      const pending = pendingTemplatePropsRef.current;
      if (pending && pending.template === template && pending.baseline.noteId === baseline.noteId && pending.markdown === baseline.markdown) {
        await learningPropsHost.saveProps(pending.next, pending.baseline);
        pendingTemplatePropsRef.current = null;
        setTemplateMenuOpen(false);
        return;
      }
      const propsBaseline = template.learningPreset ? learningPropsHost.getProps() : undefined;
      const saved = await api.replaceFullDocument(
        applyNoteTemplate(baseline.markdown, template.markdown, { title: initialTitle ?? '', locale: i18n?.resolvedLanguage ?? i18n?.language }),
        baseline,
      );
      setSourceDraft(saved.markdown);
      setLiveTocMarkdown(saved.markdown);
      if (propsBaseline && template.learningPreset) {
        const next = fillUnsetTemplateLearningProps(propsBaseline.props, template.learningPreset);
        pendingTemplatePropsRef.current = { template, markdown: saved.markdown, baseline: propsBaseline, next };
        await learningPropsHost.saveProps(next, propsBaseline);
        pendingTemplatePropsRef.current = null;
      }
      api.focus();
      setTemplateMenuOpen(false);
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
      throw error;
    }
  }, [editorApi, effectiveReadOnly, initialTitle, i18n, learningPropsHost]);

  const handleGenerateCards = useCallback(() => {
    if (!editorApi || generatingCards) return;
    setGeneratingCards(true);
    void generateCardsFromNote({
      editor: editorApi, noteTitle: initialTitle, noteId,
      translate: (key, defaultValue) => { const r = t(key, { defaultValue }); return typeof r === 'string' ? r : defaultValue; },
    }).finally(() => setGeneratingCards(false));
  }, [editorApi, generatingCards, initialTitle, noteId, t]);

  const handleGenerateMindmap = useCallback(() => {
    if (!editorApi || generatingMindmap) return;
    setGeneratingMindmap(true);
    void import('./noteToMindmap').then(({ generateMindmapFromNote }) => generateMindmapFromNote({
      markdown: readNoteMarkdown(editorApi), noteTitle: initialTitle ?? '', noteId,
      translate: (key, defaultValue, options) => { const r = t(key, { defaultValue, ...options }); return typeof r === 'string' ? r : defaultValue; },
    })).finally(() => setGeneratingMindmap(false));
  }, [editorApi, generatingMindmap, initialTitle, noteId, t]);

  const handleSyncHandoutToMindmap = useCallback(() => {
    if (!editorApi || !noteId || syncingHandout) return;
    const markdown = readNoteMarkdown(editorApi);
    if (!markdown.trim()) {
      showGlobalNotification('error', t('notes:generateMindmap.syncEmpty', '这篇笔记还没有正文，无法同步回导图'));
      return;
    }
    const mindmapIds = [...new Set(
      extractProvenanceLinksFromHandout(markdown).filter((l) => l.anchor.kind === 'mindmap').map((l) => l.anchor.resourceId.trim()).filter(Boolean),
    )];
    if (mindmapIds.length === 0) {
      showGlobalNotification('error', t('notes:generateMindmap.syncNoSource', '这篇笔记没有来自思维导图的出处，先从导图导出一份精读讲义再同步'));
      return;
    }
    if (mindmapIds.length > 1) {
      showGlobalNotification('warning', t('notes:generateMindmap.syncMultipleSources', { count: mindmapIds.length, defaultValue: '这篇笔记引用了 {{count}} 张不同的导图，请拆分讲义后分别同步' }));
      return;
    }
    setSyncingHandout(true);
    void requestHandoutSyncToMindmap({ noteId, noteTitle: initialTitle ?? undefined, mindmapId: mindmapIds[0]!, markdown })
      .then((summary) => {
        if (!summary.ok) {
          showGlobalNotification('warning', summary.reason === 'mindmap-not-open' || summary.reason === 'timeout'
            ? t('notes:generateMindmap.syncNotOpen', '请先打开原思维导图再同步')
            : t('notes:generateMindmap.syncEmpty', '这篇笔记还没有正文，无法同步回导图'));
          return;
        }
        if (summary.updated === 0 && summary.added === 0) {
          showGlobalNotification('info', t('notes:generateMindmap.syncNoChanges', '讲义与导图已经一致，无需同步'));
          return;
        }
        showGlobalNotification('success', t('notes:generateMindmap.syncSuccess', {
          updated: summary.updated, added: summary.added,
          defaultValue: '已同步回思维导图：更新 {{updated}} 个节点，新增 {{added}} 个节点',
        }));
      })
      .catch((error) => showGlobalNotification('error', t('notes:generateMindmap.syncFailed', { error: getErrorMessage(error), defaultValue: '同步回思维导图失败：{{error}}' })))
      .finally(() => setSyncingHandout(false));
  }, [editorApi, noteId, syncingHandout, initialTitle, t]);

  // ── 选区操作（高亮 / 挖空制卡 / 问 AI / 引用到聊天 / 摘录到导图） ──
  const scheduleTocMarkdownSync = useCallback((fallback: string, immediate = false) => {
    if (tocSyncTimerRef.current) {
      clearTimeout(tocSyncTimerRef.current);
      tocSyncTimerRef.current = null;
    }
    const commit = () => {
      const full = fullMarkdownForReporting(lifecycleApiRef.current, fallback, sourceModeRef.current) ?? fallback;
      setLiveTocMarkdown((prev) => (prev === full ? prev : full));
    };
    if (immediate) {
      commit();
    } else {
      tocSyncTimerRef.current = setTimeout(() => {
        tocSyncTimerRef.current = null;
        if (!save.isUnmountedRef.current) commit();
      }, 200);
    }
  }, [save.isUnmountedRef]);

  useEffect(() => {
    const onContentChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ noteId?: string; content?: string }>).detail;
      if (!detail || detail.noteId !== noteId || typeof detail.content !== 'string') return;
      setLiveTocMarkdown((prev) => (prev === detail.content ? prev : detail.content!));
    };
    return registerEventEntries([{ target: 'window', type: 'notes:content-changed', listener: onContentChanged }]);
  }, [noteId]);

  const handleRichEditorChange = useCallback((nextMarkdown: string) => {
    // A late serializer event from the hidden rich editor must not overwrite
    // the source editor's draft (including its exact trailing newlines).
    if (sourceModeRef.current) return;
    scheduleTocMarkdownSync(nextMarkdown, false);
    handleSaveChange(nextMarkdown);
  }, [scheduleTocMarkdownSync, handleSaveChange]);

  const handleSourceChange = useCallback((nextMarkdown: string) => {
    setSourceDraft(nextMarkdown);
    setLiveTocMarkdown(nextMarkdown);
    handleSaveDocumentChange();
    handleSaveChange(nextMarkdown);
  }, [handleSaveChange, handleSaveDocumentChange]);

  const handleSourceEditorRef = useCallback((instance: NoteSourceEditorHandle | null) => {
    sourceEditorRef.current = instance;
    if (!instance || !sourceModeRef.current) return;
    if (pendingSourceSearchQueryRef.current !== undefined) {
      const pendingQuery = pendingSourceSearchQueryRef.current;
      pendingSourceSearchQueryRef.current = undefined;
      pendingSourceFocusRef.current = false;
      requestAnimationFrame(() => {
        if (sourceModeRef.current) instance.openSearch(pendingQuery || undefined);
      });
      return;
    }
    if (pendingSourceFocusRef.current) {
      pendingSourceFocusRef.current = false;
      requestAnimationFrame(() => {
        if (sourceModeRef.current) instance.focus();
      });
    }
  }, []);

  const openSourceSearchWithQuery = useCallback((query?: string) => {
    if (sourceEditorRef.current) {
      sourceEditorRef.current.openSearch(query);
    } else {
      pendingSourceSearchQueryRef.current = query ?? '';
    }
  }, []);

  const handleToggleSourceMode = useCallback(() => {
    if (togglingSourceModeRef.current) return;
    if (!sourceModeRef.current) {
      togglingSourceModeRef.current = true;
      setIsFindReplaceOpen(false);
      setTemplateMenuOpen(false);
      clearNoteSelectionRef.current();
      setSelectedCharCount(0);

      const enterSourceMode = async () => {
        try {
          const isWindowed =
            editorApi?.isDocumentWindowed?.() ?? windowingStateRef.current?.hasMore === true;
          const materialize = (editorApi as FullDocumentSearchApi | null)?.materializeFullDocument;
          if (isWindowed && typeof materialize === 'function') {
            await materialize();
          }
          if (isUnmountedRef.current || currentRenderedNoteRef.current !== (noteId ?? null)) return;
          const saved = noteId ? lastSavedMapRef.current.get(noteId) : undefined;
          const snapshot =
            (!isWindowed && !isCurrentNoteDirty() ? saved : undefined) ??
            fullMarkdownForReporting(editorApi, contentRef.current || initialCharSourceRef.current) ??
            editorApi?.getMarkdown?.() ??
            contentRef.current ??
            initialCharSourceRef.current;
          contentRef.current = snapshot;
          if (noteId) {
            draftByNoteRef.current.set(noteId, snapshot);
          }
          setSourceDraft(snapshot);
          setLiveTocMarkdown(snapshot);
          setCharCount(countNoteChars(snapshot));
          sourceModeRef.current = true;
          pendingSourceFocusRef.current = true;
          setSourceMode(true);
          requestAnimationFrame(() => {
            if (sourceModeRef.current && sourceEditorRef.current) {
              pendingSourceFocusRef.current = false;
              sourceEditorRef.current.focus();
            }
          });
        } catch (error) {
          showGlobalNotification('error', getErrorMessage(error));
        } finally {
          togglingSourceModeRef.current = false;
        }
      };
      void enterSourceMode();
      return;
    }

    // 切回所见即所得前，以源码权威草稿同步回 Crepe（内容未变则跳过）
    const latest =
      (noteId ? draftByNoteRef.current.get(noteId) : undefined) ??
      contentRef.current ??
      sourceDraftRef.current;
    const crepeCurrent = baseApiRef.current?.getMarkdown?.();
    const wasDirty = isCurrentNoteDirty();

    sourceModeRef.current = false;
    pendingSourceFocusRef.current = false;
    setSourceMode(false);
    clearNoteSelectionRef.current();
    setSelectedCharCount(0);
    setLiveTocMarkdown(latest);
    setCharCount(countNoteChars(latest));

    if (editorApi && crepeCurrent !== latest) {
      programmaticUpdateRef.current = true;
      try {
        (editorApi.setMarkdown as (md: string, opts?: { addToHistory?: boolean }) => boolean)(
          latest,
          { addToHistory: true },
        );
      } catch {
        /* 编辑器正在重挂载时由 initialContent 接管 */
      }
      if (!wasDirty) {
        unsavedDocChangeRef.current = false;
        setIsDirty(false);
      }
      requestAnimationFrame(() => {
        programmaticUpdateRef.current = false;
        if (!sourceModeRef.current) {
          editorApi.focus?.();
        }
      });
    } else {
      requestAnimationFrame(() => {
        if (!sourceModeRef.current) {
          editorApi?.focus?.();
        }
      });
    }
  }, [
    editorApi,
    noteId,
    contentRef,
    draftByNoteRef,
    lastSavedMapRef,
    isCurrentNoteDirty,
    isUnmountedRef,
    setIsDirty,
    unsavedDocChangeRef,
  ]);

  // Notion 式选区字数浮标：监听文档内文本选区变化（编辑态与阅读态通用）
  useEffect(() => {
    if (sourceMode || !shellInViewport) {
      setSelectedCharCount(0);
      return undefined;
    }
    const isExcludedNode = (node: Node | null): boolean => {
      if (!node) return true;
      const el = node instanceof Element ? node : node.parentElement;
      return Boolean(el?.closest('.notes-document-header, input, textarea'));
    };
    const updateSelectionCount = () => {
      const container = selectionContainerRef.current;
      const sel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectedCharCount(0);
        return;
      }
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement) {
        setSelectedCharCount(0);
        return;
      }
      const proseMirror = container.querySelector('.ProseMirror');
      if (!proseMirror) {
        setSelectedCharCount(0);
        return;
      }
      const range = sel.getRangeAt(0);
      if (
        !proseMirror.contains(range.startContainer) ||
        !proseMirror.contains(range.endContainer) ||
        isExcludedNode(range.startContainer) ||
        isExcludedNode(range.endContainer)
      ) {
        setSelectedCharCount(0);
        return;
      }
      const chars = sel.toString().replace(/\s/g, '').length;
      setSelectedCharCount(chars);
    };
    const shell = notesShellRef.current;
    const handleFocusOut = (event: Event) => {
      const nextTarget = (event as FocusEvent).relatedTarget as Node | null;
      if (!nextTarget || !shell?.contains(nextTarget)) {
        setSelectedCharCount(0);
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        setSelectedCharCount(0);
      }
    };
    return registerEventEntries([
      { target: 'document', type: 'selectionchange', listener: updateSelectionCount },
      ...(shell ? [{ target: shell, type: 'focusout', listener: handleFocusOut }] : []),
      { target: 'document', type: 'visibilitychange', listener: handleVisibilityChange },
    ]);
  }, [sourceMode, shellInViewport]);

  const resolveSelectionHeading = useCallback((): string | null => {
    let heading: string | null = null;
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (view) {
        const from = view.state.selection.from;
        view.state.doc.nodesBetween(0, from, (node, pos) => {
          if (node.type.name === 'heading' && pos < from) heading = node.textContent.trim() || heading;
          return true;
        });
      }
    } catch { /* 编辑器未就绪 */ }
    return heading;
  }, [editorApi]);

  const handleSelectionHighlight = useCallback(() => {
    if (effectiveReadOnly) return;
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (view && !view.isDestroyed) toggleHighlightSelection(view);
    } catch { /* 编辑器未就绪 */ }
  }, [editorApi, effectiveReadOnly]);

  const [qaDraft, setQaDraft] = useState<SelectionCardDraft | null>(null);
  useEffect(() => { setQaDraft(null); }, [noteId, sourceMode]);

  const handleSelectionQa = useCallback(() => {
    if (!noteId || !editorApi || effectiveReadOnly || currentRenderedNoteRef.current !== noteId) return;
    const view = editorApi.getCrepe()?.editor.ctx.get(editorViewCtx);
    if (!view || view.isDestroyed) return;
    const draft = captureSelectionCard(view, noteId);
    if (!draft) return;
    if (draft.identity === 'optional' && (!editorApi.ensureBlockIdentity || editorApi.isDocumentWindowed?.())) {
      draft.identity = 'legacy';
    }
    setQaDraft(draft);
  }, [noteId, editorApi, effectiveReadOnly, currentRenderedNoteRef]);

  const handleSelectionCloze = useCallback(() => {
    if (effectiveReadOnly) return;
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (!view || view.isDestroyed) return;
      // Quoted excerpts are deliberately excluded from the inline scanner.
      // Keep the source intact instead of creating an unsyncable cloze in it.
      const { $from } = view.state.selection;
      for (let level = 1; level <= $from.depth; level++) {
        if ($from.node(level).type.name === 'blockquote') {
          showGlobalNotification('info', t('notes:inlineCards.quoteHint'));
          return;
        }
      }
      toggleClozeSelection(view);
    } catch { /* 编辑器未就绪 */ }
  }, [editorApi, effectiveReadOnly, t]);

  const resolveSelectionBlockId = useCallback((): string | undefined => {
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (!view || view.isDestroyed) return;
      // In reading mode the DOM selection can differ from ProseMirror's
      // last caret. Only cite a single block when both endpoints agree.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.rangeCount) {
        const range = selection.getRangeAt(0);
        const root = (node: Node) => {
          const el = node instanceof Element ? node : node.parentElement;
          return view.dom.contains(el) ? el?.closest<HTMLElement>('[data-ds-block-id]') : undefined;
        };
        const first = root(range.startContainer);
        if (first || effectiveReadOnly) {
          return first && first === root(range.endContainer) ? first.dataset.dsBlockId : undefined;
        }
      }
      const { $from, $to, empty } = view.state.selection;
      if (empty || !$from.depth || !$to.depth || $from.before(1) !== $to.before(1)) return;
      return $from.node(1).attrs.dsBlockId || undefined;
    } catch { return; }
  }, [editorApi, effectiveReadOnly]);

  const attachNoteSelection = useCallback(async (text: string, ask: boolean) => {
    if (!noteId) return;
    const heading = resolveSelectionHeading();
    const blockId = resolveSelectionBlockId();
    const anchor = buildNoteBlockSemanticAnchor({ noteId, blockId, headingPath: heading, noteTitle: initialTitle });
    try {
      const { selectionToChat, openChatSession } = await import('@/features/chat/context/selectionRef');
      const result = await selectionToChat({ text, targetSessionId: selectionTargetSessionId, source: {
        kind: 'note', sourceId: noteId, title: initialTitle ?? undefined,
        locator: blockId ? `block:${blockId}` : heading ? `heading:${heading}` : undefined,
        anchorUri: anchor && blockId ? serializeSemanticAnchor(anchor) : undefined,
      } });
      if (ask && result.success && result.sessionId && currentRenderedNoteRef.current === noteId) {
        openChatSession(result.sessionId);
      }
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [noteId, initialTitle, resolveSelectionHeading, resolveSelectionBlockId, selectionTargetSessionId, currentRenderedNoteRef]);

  const handleSelectionAddAsContext = useCallback((text: string) => void attachNoteSelection(text, false), [attachNoteSelection]);
  const handleSelectionAskAi = useCallback((text: string) => void attachNoteSelection(text, true), [attachNoteSelection]);

  const handleSelectionExcerptToMindmap = useCallback((text: string) => {
    if (!noteId || !text.trim()) return;
    const blockId = resolveSelectionBlockId();
    const hasActiveMindmap = Boolean(getAppKernel()?.dnd?.hasAutoExcerptListeners?.());
    const payload = emitNoteBlockAutoExcerpt({ noteId, blockId, noteTitle: initialTitle ?? undefined, headingPath: resolveSelectionHeading() ?? undefined, markdownText: text });
    if (!payload) { showGlobalNotification('error', t('notes:selection.excerptToMindmapFailed', '摘录失败：当前笔记未就绪')); return; }
    if (!hasActiveMindmap) {
      showGlobalNotification('warning', t('notes:selection.excerptToMindmapNoTarget', '当前没有开启「划选即入图」的思维导图，请先打开导图并开启「划选即入图」后重试'));
      return;
    }
    showGlobalNotification('success', t('notes:selection.excerptToMindmapSent', '已发送摘录到思维导图'));
  }, [noteId, initialTitle, resolveSelectionBlockId, resolveSelectionHeading, t]);

  const resolveCurrentSelectedText = useCallback((): string => {
    if (getMobileToolbarOwner() !== mobileToolbarInstanceId || currentRenderedNoteRef.current !== noteId
      || notesShellRef.current?.dataset.noteCommandHost !== 'active') return '';
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      const prose = selectionContainerRef.current?.querySelector('.ProseMirror');
      if (!prose?.contains(selection.anchorNode) || !prose.contains(selection.focusNode)) return '';
    }
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (view && !view.isDestroyed && !view.state.selection.empty) {
        const { from, to } = view.state.selection;
        const text = view.state.doc.textBetween(from, to, '\n\n').trim();
        if (text) return text;
      }
    } catch { /* 编辑器未就绪 */ }
    const domText = selection?.toString().trim() ?? '';
    return domText || noteSelection.selectedText.trim();
  }, [editorApi, mobileToolbarInstanceId, noteId, noteSelection.selectedText]);

  const openInlineCopilot = useCallback((overrides?: Partial<InlineCopilotContextSnapshot>) => {
    if (effectiveReadOnly) return;
    const extracted = extractInlineCopilotContext({
      editorApi,
      sourceMode: sourceModeRef.current,
      sourceDraft: sourceDraftRef.current,
      fallbackSelectedText: noteSelection.selectedText,
    });
    setInlineCopilotContext({
      selectedText: overrides?.selectedText !== undefined ? overrides.selectedText : extracted.selectedText,
      activeHeading: overrides?.activeHeading ?? extracted.activeHeading,
      surroundingExcerpt: overrides?.surroundingExcerpt ?? extracted.surroundingExcerpt,
    });
    activateAuxiliaryBar('inlineCopilot');
    setInlineCopilotFocusSignal((seq) => seq + 1);
  }, [activateAuxiliaryBar, editorApi, effectiveReadOnly, noteSelection.selectedText]);

  const handleSubmitInlineCopilot = useCallback(async (payload: NoteInlineCopilotIntentPayload) => {
    return dispatchInlineCopilotIntent(payload, {
      noteId,
      noteTitle: initialTitle,
    });
  }, [noteId, initialTitle]);

  const handleInsertConfusedSpot = useCallback(({ markdownLink }: { markdownLink: string }) => {
    if (effectiveReadOnly) return;
    if (sourceModeRef.current && sourceEditorRef.current?.insertAtCursor?.(markdownLink)) return;
    insertMarkdownSnippetAtCursor({
      editorApi,
      snippet: markdownLink,
      outsideHeading: true,
      sourceMode: sourceModeRef.current,
      sourceDraft: sourceDraftRef.current,
      onSourceChange: handleSourceChange,
      onRichFallbackChange: handleRichEditorChange,
    });
  }, [editorApi, effectiveReadOnly, handleRichEditorChange, handleSourceChange]);

  const handleFinishLectureRecording = useCallback(async (result: LectureRecordingResult) => {
    const currentMarkdown = sourceModeRef.current
      ? sourceDraftRef.current
      : fullMarkdownForReporting(editorApi, contentRef.current);
    if (currentMarkdown === undefined) throw new Error(t('notes:fullDocument.errors.read_unavailable'));

    // Storage may finish after more typing, a source-mode switch or a different
    // note. The bridge needs the full outline, but the editor may hold a prefix.
    const { confusedSpots } = result;
    let bindLiveMarkers = false;
    let markerError = false;
    const applyMarkers = (bind: (live: string) => string) => {
      if (!editorApi || isUnmountedRef.current || currentRenderedNoteRef.current !== noteId
        || lifecycleApiRef.current !== editorApi) return;
      try {
        const live = sourceModeRef.current ? sourceDraftRef.current : editorApi.getMarkdown();
        const next = bind(live);
        if (next === live) return;
        if (userReadOnlyRef.current || isComposingRef.current || (noteId && lockedNotesRef.current.has(noteId))) {
          markerError = true;
          return;
        }
        if (sourceModeRef.current) {
          handleSourceChange(next);
          return;
        }
        if (editorApi.isReadonly?.() || !applyLectureMarkers(editorApi, next)) {
          markerError = true;
          return;
        }
        setSourceDraft(next);
        handleSaveDocumentChange();
        handleRichEditorChange(next);
      } catch {
        // The asset has already been stored. A marker failure must not trigger a second write.
        markerError = true;
      }
    };
    const receipt = await finalizeLectureRecordingAndSynthesize({
      noteId,
      noteTitle: initialTitle,
      currentMarkdown,
      result,
      applyBoundMarkdown: (boundMarkdown) => applyMarkers(live => {
        if (live === currentMarkdown) return boundMarkdown;
        bindLiveMarkers = true;
        return live;
      }),
    });
    if (receipt.savedAsset && bindLiveMarkers) {
      applyMarkers(live => bindPendingLectureMediaRefs(live, receipt.assetId, confusedSpots));
    }
    if (!receipt.savedAsset) return receipt;

    const { assetId, prompt } = receipt;
    const contextText = receipt.boundMarkdown.slice(0, 4000);
    return {
      ...receipt,
      markerError,
      retryHandoff: receipt.ok ? undefined : async (signal: AbortSignal) => {
        if (isUnmountedRef.current || lifecycleApiRef.current !== editorApi || currentRenderedNoteRef.current !== noteId) return false;
        const ok = await dispatchCompanionPromptToChat({
          prompt, contextText, noteId, noteTitle: initialTitle, autoSend: true, signal,
        });
        if (!ok || signal.aborted) return false;
        dispatchTypedEvent(LECTURE_SYNTHESIS_DISPATCHED_EVENT, { noteId, assetId, persisted: true, prompt });
        return true;
      },
    };
  }, [contentRef, editorApi, handleRichEditorChange, handleSaveDocumentChange, handleSourceChange,
    initialTitle, isComposingRef, isUnmountedRef, lockedNotesRef, noteId, t]);

  const handleConflictKeepBoth = useCallback(async (action: NoteConflictAction) => {
    const revision = documentRevisionRef.current;
    try {
      const { copyTitle } = await saveConflictDraftAsCopy({
        noteTitle: initialTitle,
        fallbackTitle: t('notes:editor.untitled', '无标题笔记'),
        action,
      });
      // Copying can involve slow storage and an index refresh. Never put an
      // earlier remote snapshot over edits or another conflict that arrived meanwhile.
      if (isUnmountedRef.current || currentRenderedNoteRef.current !== noteId || activeConflictRef.current !== action) return;
      if (documentRevisionRef.current !== revision || !matchesConflictDocument(action)) {
        conflict.resolveConflict('remote', action);
        showGlobalNotification('success', t('notes:host.draft_saved_as_note', '草稿已另存为笔记。'));
        return;
      }
      const remoteContent = action.serverContent ?? conflict.conflictRemoteFetched;
      conflict.resolveConflict('remote', action);
      if (typeof remoteContent === 'string') {
        save.cancelDebounce();
        (editorApi as FullDocumentViewHost | null)?.acceptFullDocumentView?.(remoteContent);
        save.fullViewMaterializedRef.current = true;
        save.contentRef.current = remoteContent;
        if (noteId) {
          save.draftByNoteRef.current.set(noteId, remoteContent);
          save.lastSavedMapRef.current.set(noteId, remoteContent);
        }
        setSourceDraft(remoteContent);
        setLiveTocMarkdown(remoteContent);
        setCharCount(countNoteChars(remoteContent));
        if (!sourceModeRef.current && editorApi) {
          programmaticUpdateRef.current = true;
          try {
            (editorApi.setMarkdown as (md: string, opts?: { addToHistory?: boolean }) => void)(
              remoteContent,
              { addToHistory: false },
            );
          } catch {
            /* ignore */
          }
          requestAnimationFrame(() => {
            programmaticUpdateRef.current = false;
          });
        }
        save.unsavedDocChangeRef.current = false;
        save.setIsDirty(false);
      }
      showGlobalNotification(
        'success',
        t('notes:editorV2.conflict_keep_both_saved', {
          defaultValue: '已将本地草稿另存为「{{title}}」，当前窗口已同步最新版本',
          title: copyTitle,
        }),
      );
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [conflict, documentRevisionRef, editorApi, initialTitle, isUnmountedRef, matchesConflictDocument, noteId, save, t]);

  const blockType = formattingState.multiBlock ? 'label'
    : formattingState.h1 ? 'heading1' : formattingState.h2 ? 'heading2'
    : formattingState.h3 ? 'heading3' : formattingState.h4 ? 'heading4'
    : formattingState.h5 ? 'heading5' : formattingState.h6 ? 'heading6'
    : formattingState.task ? 'taskList' : formattingState.bullet ? 'bulletList'
    : formattingState.ordered ? 'orderedList' : formattingState.codeBlock ? 'codeBlock'
    : formattingState.callout ? 'callout' : formattingState.toggle ? 'toggle'
    : formattingState.quote ? 'quote' : 'paragraph';

  const selectionActions = useMemo<CrepeSelectionAction[]>(() => {
    if (!noteId) return [];
    const highlightAction = {
      key: 'highlight',
      label: t('notes:selection.highlight', '荧光笔高亮'),
      icon: HIGHLIGHT_ICON,
      active: (arg?: unknown) => {
        if (effectiveReadOnly) return false;
        const state = resolveSelectionEditorState(arg);
        return state ? isSelectionHighlighted(state) : false;
      },
      run: () => handleSelectionHighlight(),
    };
    const clozeAction = {
      key: 'cloze',
      label: t('notes:selection.cloze', '挖空制卡'),
      icon: CLOZE_ICON,
      active: (arg?: unknown) => {
        if (effectiveReadOnly) return false;
        const state = resolveSelectionEditorState(arg);
        return state ? isSelectionClozed(state) : false;
      },
      run: () => handleSelectionCloze(),
    };
    const actions: CrepeSelectionAction[] = [
      highlightAction as CrepeSelectionAction,
      clozeAction as CrepeSelectionAction,
    ];
    if (!effectiveReadOnly) {
      actions.unshift({
        key: 'block-type',
        label: t(`notes:blockMenu.${blockType}`, '正文'),
        icon: '<svg viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5"/></svg>',
        run: () => editorApi?.openBlockMenuAtSelection?.(),
      });
      actions.push({
        key: 'create-qa',
        label: t('notes:inlineCards.createQa'),
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="7" width="18" height="14" rx="3"/><path d="M6 3h12m-6 8v6m-3-3h6"/></svg>',
        run: handleSelectionQa,
      });
      actions.push({
        key: 'recall',
        label: t('notes:selection.recall', '遮住自测'),
        icon: '<svg viewBox="0 0 24 24" fill="none"><path d="M3 4l18 16M8 6C5 7 3 10 2 12c4 6 9 7 14 5M11 5c5 0 9 3 11 7l-3 3" stroke="currentColor" stroke-width="2"/></svg>',
        run: () => activateAuxiliaryBar('activeRecall'),
      });
      actions.push({
        key: 'inline-copilot',
        label: t('notes:inlineCopilot.trigger', 'AI 微指令'),
        icon: INLINE_COPILOT_ICON,
        run: (text: string) => openInlineCopilot({ selectedText: text }),
      });
    }
    actions.push(
      { key: 'ask-ai', label: t('notes:selection.askAi', '问 AI'), icon: ASK_AI_ICON, run: handleSelectionAskAi },
      { key: 'add-to-chat', label: t('chatV2:selectionToolbar.addToChat', '引用到聊天'), icon: ADD_TO_CHAT_ICON, run: handleSelectionAddAsContext },
      { key: 'excerpt-to-mindmap', label: t('notes:selection.excerptToMindmap', '摘录到导图'), icon: EXCERPT_TO_MINDMAP_ICON, run: handleSelectionExcerptToMindmap },
    );
    return actions;
  }, [noteId, editorApi, blockType, activateAuxiliaryBar, effectiveReadOnly, resolveSelectionEditorState, handleSelectionHighlight, handleSelectionCloze, handleSelectionQa, openInlineCopilot, handleSelectionAskAi, handleSelectionAddAsContext, handleSelectionExcerptToMindmap, t]);

  const hasMobileSelection = selectedCharCount > 0 || Boolean(noteSelection.isVisible && noteSelection.selectedText.trim());
  const mobileSelectionActions = useMemo<MobileEditorToolbarSelectionActions | undefined>(() => {
    if (!noteId) return undefined;
    return {
      onHighlight: handleSelectionHighlight,
      onCloze: handleSelectionCloze,
      onCreateQa: handleSelectionQa,
      onRecall: () => activateAuxiliaryBar('activeRecall'),
      onAskAi: () => {
        const text = resolveCurrentSelectedText();
        if (text) handleSelectionAskAi(text);
      },
      onQuoteToChat: () => {
        const text = resolveCurrentSelectedText();
        if (text) handleSelectionAddAsContext(text);
      },
      onExcerptToMindmap: () => {
        const text = resolveCurrentSelectedText();
        if (text) handleSelectionExcerptToMindmap(text);
      },
    };
  }, [activateAuxiliaryBar, noteId, handleSelectionHighlight, handleSelectionCloze, handleSelectionQa, resolveCurrentSelectedText, handleSelectionAskAi, handleSelectionAddAsContext, handleSelectionExcerptToMindmap]);

  // ── 原位 AI 微指令、主动回忆遮罩、课堂录音与双链光标插入监听 ──
  useEffect(() => {
    const onOpenCopilot = (event: Event) => {
      const detail = (event as CustomEvent<OpenInlineCopilotEventDetail | undefined>).detail;
      if (effectiveReadOnly || resolveNoteCommandHost(detail) !== notesShellRef.current) return;
      openInlineCopilot({
        ...(detail?.selectedText !== undefined ? { selectedText: detail.selectedText } : {}),
        ...(detail?.activeHeading !== undefined ? { activeHeading: detail.activeHeading } : {}),
        ...(detail?.surroundingExcerpt !== undefined ? { surroundingExcerpt: detail.surroundingExcerpt } : {}),
      });
    };
    const onToggleActiveRecall = (event: Event) => {
      const detail = (event as CustomEvent<ToggleActiveRecallEventDetail | undefined>).detail;
      if (resolveNoteCommandHost(detail) !== notesShellRef.current) return;
      if (sourceModeRef.current) return;
      setActiveRecallOpen((prev) => {
        const next = typeof detail?.active === 'boolean' ? detail.active : !prev;
        if (next) {
          setIsFindReplaceOpen(false);
          setInlineCopilotOpen(false);
          if (!lectureSessionActiveRef.current) setLectureRecorderOpen(false);
        }
        return next;
      });
    };
    const onToggleLectureRecorder = (event: Event) => {
      const detail = (event as CustomEvent<ToggleLectureRecorderEventDetail | undefined>).detail;
      if (effectiveReadOnly || resolveNoteCommandHost(detail) !== notesShellRef.current) return;
      setLectureRecorderOpen((prev) => {
        const next = typeof detail?.open === 'boolean' ? detail.open : !prev;
        if (!next && lectureSessionActiveRef.current) return prev;
        if (next) {
          setIsFindReplaceOpen(false);
          setActiveRecallOpen(false);
          setInlineCopilotOpen(false);
        }
        return next;
      });
    };
    const onInsertWikilink = (event: Event) => {
      if (event.defaultPrevented || effectiveReadOnly) return;
      const detail = (event as CustomEvent<InsertWikilinkEventDetail | undefined>).detail;
      if (!detail || resolveNoteCommandHost(detail, true) !== notesShellRef.current) return;
      const fallbackTitle = (detail.title ?? '').trim();
      const markdownLink = (detail.wikilinkMarkdown ?? '').trim()
        || (fallbackTitle ? `[[${fallbackTitle}]]` : '');
      if (!markdownLink) return;

      if (sourceModeRef.current) {
        if (sourceEditorRef.current?.insertAtCursor?.(markdownLink)) {
          event.preventDefault();
          return;
        }
        const insertedInSource = insertMarkdownSnippetAtCursor({
          editorApi,
          snippet: markdownLink,
          sourceMode: true,
          sourceDraft: sourceDraftRef.current,
          onSourceChange: handleSourceChange,
        });
        if (insertedInSource) event.preventDefault();
        return;
      }

      const insertedInRich = insertMarkdownSnippetAtCursor({
        editorApi,
        snippet: markdownLink,
        sourceMode: false,
        sourceDraft: sourceDraftRef.current,
        onSourceChange: handleSourceChange,
        onRichFallbackChange: handleRichEditorChange,
      });
      if (insertedInRich) {
        event.preventDefault();
      }
    };
    return registerEventEntries([
      { target: 'window', type: OPEN_INLINE_COPILOT_EVENT, listener: onOpenCopilot },
      { target: 'window', type: LEGACY_OPEN_INLINE_COPILOT_EVENT, listener: onOpenCopilot },
      { target: 'window', type: TOGGLE_ACTIVE_RECALL_EVENT, listener: onToggleActiveRecall },
      { target: 'window', type: LEGACY_TOGGLE_ACTIVE_RECALL_EVENT, listener: onToggleActiveRecall },
      { target: 'window', type: TOGGLE_LECTURE_RECORDER_EVENT, listener: onToggleLectureRecorder },
      { target: 'window', type: INSERT_WIKILINK_EVENT, listener: onInsertWikilink },
    ]);
  }, [editorApi, effectiveReadOnly, handleRichEditorChange, handleSourceChange, openInlineCopilot]);

  useEffect(() => {
    return addTypedEventListener<OpenImageOcclusionBuilderDetail>(
      OPEN_IMAGE_OCCLUSION_BUILDER_EVENT_NAME,
      (detail) => {
        if (!isActiveRef.current || !shellInViewport) return;
        const shell = notesShellRef.current;
        if (shell?.closest('[hidden], [inert], [aria-hidden="true"]')) return;
        setOcclusionDetail(detail);
        setOcclusionSessionKey((seq) => seq + 1);
        setOcclusionOpen(true);
      },
    );
  }, [shellInViewport]);

  // ── 查找、定位、Wikilink 与拖放监听 ──
  useEffect(() => {
    // A retained tab can activate before IntersectionObserver restores its
    // command host. Consume the latest pending query when it becomes visible.
    if (!isActive || !shellInViewport || !noteId) return;
    const showQuery = ({ query, readFirst, match }: NotesFindQuery) => {
      if (sourceModeRef.current) {
        openSourceSearchWithQuery(query);
        return;
      }
      setFindReadFirst(Boolean(readFirst));
      setFindInitialQuery(query);
      setFindInitialMatch(match);
      activateAuxiliaryBar('findReplace');
    };
    const onFindQuery = (event: Event) => {
      const detail = (event as CustomEvent<NotesFindQuery>).detail;
      if (!detail?.query || resolveNoteCommandHost(detail) !== notesShellRef.current) return;
      showQuery(consumeNotesFindRequest(noteId) ?? detail);
    };
    const unlisten = registerEventEntries([{ target: 'window', type: NOTES_FIND_QUERY_EVENT, listener: onFindQuery }]);
    const pending = consumeNotesFindRequest(noteId);
    if (pending) showQuery(pending);
    return unlisten;
  }, [activateAuxiliaryBar, isActive, shellInViewport, noteId, openSourceSearchWithQuery]);

  useEffect(() => {
    const container = dropZoneRef.current;
    if (!container || !editorApi || effectiveReadOnly) return;
    const onDragOver = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes(WB_RESOURCE_MIME)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = (event: DragEvent) => {
      if (!event.dataTransfer) return;
      const resource = parseWorkbenchDragData(event.dataTransfer);
      if (!resource || resource.resourceType !== 'note') return;
      event.preventDefault();
      event.stopPropagation();
      const crepe = editorApi.getCrepe();
      if (!crepe) return;
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
        insertWikilink(view, position, position, resource.title);
        view.focus();
      });
    };
    container.addEventListener('dragover', onDragOver, true);
    container.addEventListener('drop', onDrop, true);
    return () => { container.removeEventListener('dragover', onDragOver, true); container.removeEventListener('drop', onDrop, true); };
  }, [editorApi, effectiveReadOnly]);

  useEffect(() => { void refreshWikilinkNotesCache(); }, [noteId]);

  const pulseBlock = useCallback((blockId: string) => {
    try {
      const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (!view || view.isDestroyed) return;
      let blockPos = -1;
      view.state.doc.forEach((node, pos) => { if (node.attrs?.dsBlockId === blockId) blockPos = pos; });
      if (blockPos >= 0) flashNoteBlock(view, blockPos);
    } catch { /* The editor can unmount during materialization. */ }
  }, [editorApi]);

  useEffect(() => {
    if (!editorApi || !noteId || !isActive) return;
    const scroll = async (heading: string) => {
      explicitNavAtRef.current = Date.now();
      try { await (editorApi as FullDocumentSearchApi).materializeFullDocument(); }
      catch (error) { showGlobalNotification('error', getErrorMessage(error)); return; }
      if (!isActiveRef.current || currentRenderedNoteRef.current !== noteId) return;
      const blockId = blockIdFromHeading(heading);
      if (blockId) {
        if (editorApi.focusBlock?.(blockId)) pulseBlock(blockId);
        else showGlobalNotification('warning', t('notes:blockIdentity.missing'));
        return;
      }
      editorApi.scrollToHeading?.(heading, 0, heading.toLowerCase().trim(), (docHeading) => notesHeadingTargetMatches(docHeading, heading));
    };
    const onHeadingTarget = (event: Event) => {
      const detail = (event as CustomEvent<NotesHeadingTarget>).detail;
      if (detail?.noteId !== noteId || !detail.heading) return;
      consumeNotesHeadingTarget(noteId);
      void scroll(detail.heading);
    };
    const unlisten = registerEventEntries([{ target: 'window', type: NOTES_HEADING_TARGET_EVENT, listener: onHeadingTarget }]);
    const pending = consumeNotesHeadingTarget(noteId);
    if (pending) void scroll(pending);
    return unlisten;
  }, [editorApi, isActive, noteId, pulseBlock, t]);

  const locateQuote = useCallback(async (quote: string) => {
    if (!editorApi) return;
    explicitNavAtRef.current = Date.now();
    try { await (editorApi as FullDocumentSearchApi).materializeFullDocument(); }
    catch (error) { showGlobalNotification('error', getErrorMessage(error)); return; }
    try {
      const view = editorApi.getCrepe?.()?.editor.ctx.get(editorViewCtx);
      if (!view || view.isDestroyed) return;
      const positions: number[] = [];
      const texts: string[] = [];
      view.state.doc.descendants((node, pos) => {
        if (!node.isTextblock) return true;
        positions.push(pos);
        texts.push(node.textContent);
        return false;
      });
      const index = findQuoteBlockIndex(texts, quote);
      const dom = index >= 0 ? view.nodeDOM(positions[index]) : null;
      if (!(dom instanceof HTMLElement)) return;
      flashNoteBlock(view, positions[index]);
      (view.nodeDOM(positions[index]) as HTMLElement | null)?.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center',
      });
    } catch { /* 编辑器已卸载 */ }
  }, [editorApi]);

  const handleQuoteTarget = useCallback((event: Event) => {
    const detail = (event as CustomEvent<NotesQuoteTarget>).detail;
    if (!editorApi || !noteId || detail?.noteId !== noteId || !detail.quote) return;
    consumeNotesQuoteTarget(noteId);
    void locateQuote(detail.quote);
  }, [editorApi, noteId, locateQuote]);
  useEventRegistry([{ target: 'window', type: NOTES_QUOTE_TARGET_EVENT, listener: handleQuoteTarget }], [handleQuoteTarget]);
  useEffect(() => {
    if (!editorApi || !noteId) return;
    const pending = consumeNotesQuoteTarget(noteId);
    if (pending) void locateQuote(pending);
  }, [editorApi, noteId, locateQuote]);

  useEffect(() => {
    if (!editorApi || !noteId) return;
    const isVisible = () => isNoteRevealHostVisible(notesShellRef.current);
    return registerNoteBlockRevealHandler({
      noteId,
      scopeId: notesShellRef.current?.closest('[data-wb-window-id]')?.getAttribute('data-wb-window-id')
        ?? (selectionTargetSessionId ? 'chat-attachment-panel' : undefined),
      isFocused: () => Boolean(typeof document !== 'undefined' && document.activeElement && notesShellRef.current?.contains(document.activeElement)),
      isVisible,
      activateHost: async (signal) => {
        const owner = notesShellRef.current?.closest<HTMLElement>('[data-wb-window-id]');
        const windowId = owner?.dataset.wbWindowId;
        if (windowId && !owner.hasAttribute('data-focused')) {
          const { useWindowStore } = await import('@/features/workbench');
          if (signal?.aborted || !isVisible() || !owner.contains(notesShellRef.current)) return false;
          if (!owner.hasAttribute('data-focused')) useWindowStore.getState().focusWindow(windowId);
        }
        return true;
      },
      materializeFullDocument: () => (editorApi as FullDocumentSearchApi).materializeFullDocument?.(),
      focusBlock: (blockId) => {
        explicitNavAtRef.current = Date.now();
        return Boolean(editorApi.focusBlock?.(blockId));
      },
      pulseBlock,
      scrollToHeading: (heading) => {
        explicitNavAtRef.current = Date.now();
        return editorApi.scrollToHeading?.(heading, 0, heading.toLowerCase().trim(), (docHeading) => notesHeadingTargetMatches(docHeading, heading));
      },
      scrollToTop: () => {
        explicitNavAtRef.current = Date.now();
        scrollViewportRef.current?.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      },
    });
  }, [editorApi, noteId, pulseBlock, selectionTargetSessionId]);

  useEffect(() => {
    const handleCreateFromWikilink = (event: Event) => {
      const title = parseCreateFromWikilinkEvent(event);
      if (!title) return;
      // The shared creation helper already publishes one index refresh.
      void createNoteFromWikilinkTitle(title);
    };
    return registerEventEntries([{ target: 'window', type: CREATE_FROM_WIKILINK_EVENT, listener: handleCreateFromWikilink }]);
  }, []);

  // ── 键盘快捷键（Cmd/Ctrl+S、Cmd/Ctrl+F、Cmd/Ctrl+J、Cmd/Ctrl+Shift+U、Cmd/Ctrl+Shift+M） ──
  useEffect(() => {
    const handleKeyDown = (event: Event) => {
      const e = event as KeyboardEvent;
      if (!isReviewShortcut(e) || isComposingKeyEvent(e) || isComposingRef.current) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const isEditorFocused = !!activeEl && !!dropZoneRef.current?.contains(activeEl);
      const isShellFocused = !!activeEl && !!notesShellRef.current?.contains(activeEl);
      if (isInlineCopilotShortcut(e)) {
        if (effectiveReadOnly || !isShellFocused || !isActiveRef.current || e.repeat) return;
        e.preventDefault(); e.stopPropagation();
        if (inlineCopilotOpen && activeEl?.closest('[data-testid="note-inline-copilot-bar"]')) {
          setInlineCopilotOpen(false);
          editorApi?.focus?.();
        } else {
          openInlineCopilot();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        if (effectiveReadOnly || !isEditorFocused) return;
        e.preventDefault(); e.stopPropagation();
        const current = () => !isUnmountedRef.current && currentRenderedNoteRef.current === (noteId ?? null);
        // Serialize metadata and body writes. Never flush another pane's editor
        // or announce a stale success after another edit or a note switch.
        void (async () => {
          const title = titleSaveRef.current;
          try {
            if (title?.pending()) await title.flush();
          } catch {
            if (current()) showGlobalNotification('error', t('notes:actions.save_failed'));
            return;
          }
          if (!current()) return;
          const revision = documentRevisionRef.current;
          try {
            await handleManualSave();
          } catch {
            // useNoteSaveEngine already reports body save errors.
            return;
          }
          if (current() && revision === documentRevisionRef.current && !titleSaveRef.current?.pending()) {
            showGlobalNotification('success', t('notes:actions.save_success'));
          }
        })();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === 'f') {
        if (!isEditorFocused && !(isShellFocused && isFindReplaceOpen)) return;
        e.preventDefault(); e.stopPropagation();
        if (sourceModeRef.current) {
          openSourceSearchWithQuery(findInitialQuery || undefined);
          return;
        }
        if (isFindReplaceOpen) {
          const input = findReplaceContainerRef.current?.querySelector('input');
          if (input instanceof HTMLInputElement) { input.focus(); input.select(); }
        } else {
          openLocalFind();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') {
        if (!isEditorFocused && !(isShellFocused && focusModeRef.current)) return;
        e.preventDefault(); e.stopPropagation();
        if (isNotionEditing()) {
          const folder = breadcrumbs?.slice().reverse().find((item) => item.type === 'folder');
          if (folder && onBreadcrumbClick) {
            if (focusModeRef.current) setFocusMode(false);
            onBreadcrumbClick(folder);
          } else {
            showGlobalNotification('info', t('notes:editingProfile.noParent'));
          }
          return;
        }
        toggleFocusMode();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        if (!isEditorFocused) return;
        e.preventDefault(); e.stopPropagation();
        if (isNotionEditing()) {
          showGlobalNotification('info', t('notes:editingProfile.commentsUnavailable'));
          return;
        }
        handleToggleSourceMode();
      }
    };
    return registerEventEntries([{ target: 'document', type: 'keydown', listener: handleKeyDown }]);
  }, [
    openLocalFind, handleManualSave, isComposingRef, effectiveReadOnly, t,
    noteId, currentRenderedNoteRef, isUnmountedRef, documentRevisionRef,
    isFindReplaceOpen, findInitialQuery, openSourceSearchWithQuery,
    inlineCopilotOpen, openInlineCopilot, editorApi,
    toggleFocusMode, focusModeRef, handleToggleSourceMode, setFocusMode, breadcrumbs, onBreadcrumbClick,
  ]);

  const handleFindReplaceClose = useCallback(() => {
    setIsFindReplaceOpen(false);
    if (isTouchEditingSurface || findReadFirst || !isActiveRef.current) return;
    // The find bar becomes inert during its exit animation. Restore focus only
    // if it stayed there or fell back to body, never over a newly focused field.
    const active = document.activeElement;
    if (active === document.body || findReplaceContainerRef.current?.contains(active)) {
      editorApi?.focus();
    }
  }, [editorApi, findReadFirst, isTouchEditingSurface]);

  const { isDragging: isDraggingOver } = useTauriDragAndDrop({
    dropZoneRef,
    onDropFiles: () => {},
    isEnabled: !effectiveReadOnly,
    feedbackOnly: true,
    feedbackExtensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'heic', 'heif'],
    debugZoneId: 'notes-crepe-editor',
  });

  useLayoutEffect(() => {
    if (editorNoteIdRef.current !== (noteId ?? null)) setEditorApi(null);
  }, [noteId]);

  // ── CrepeEditor 就绪与全文 API 装配 ──
  const handleEditorReady = useCallback((api: CrepeEditorApi) => {
    baseApiRef.current = api;
    const lifecycleApi: FullDocumentViewHost = {
      ...api,
      getMarkdown: () => (
        sourceModeRef.current && noteId && currentRenderedNoteRef.current === noteId
          ? (draftByNoteRef.current.get(noteId) ?? contentRef.current)
          : api.getMarkdown()
      ),
      prepareToClose: () => {
        const closing = noteId ? { noteId, pending: saveTimerRef.current !== null || unsavedDocChangeRef.current } : null;
        closingNoteRef.current = closing;
        cancelDebounce();
        return {
          discard: () => {
            if (!noteId || closingNoteRef.current !== closing || currentRenderedNoteRef.current !== noteId || inFlightSaveRef.current) return false;
            closingNoteRef.current = null;
            discardDraftForDelete(noteId);
            return true;
          },
          resume: (restartPending = true) => {
            if (closingNoteRef.current !== closing) return;
            closingNoteRef.current = null;
            if (restartPending && closing?.pending && noteId && currentRenderedNoteRef.current === noteId && !isUnmountedRef.current) {
              void flushNoteDraftRef.current(noteId).catch(() => {});
            }
          },
        };
      },
      flushPendingSave: async () => {
        const targetNoteId = noteId;
        if (!targetNoteId || currentRenderedNoteRef.current !== targetNoteId) throw new Error(t('notes:fullDocument.errors.stale_editor'));
        const currentMarkdown = sourceModeRef.current
          ? (draftByNoteRef.current.get(targetNoteId) ?? contentRef.current)
          : api.getMarkdown();
        contentRef.current = currentMarkdown;
        draftByNoteRef.current.set(targetNoteId, currentMarkdown);
        setIsDirty(currentMarkdown !== (lastSavedMapRef.current.get(targetNoteId) ?? ''));
        await flushNoteDraftRef.current(targetNoteId);
      },
    };
    const extended = extendEditorApi?.(lifecycleApi) ?? lifecycleApi;
    const sharedApi = createFullDocumentApi(extended, {
      noteId: noteId ?? '',
      isCurrent: () => !isUnmountedRef.current && currentRenderedNoteRef.current === noteId && lifecycleApiRef.current === sharedApi,
      revision: () => documentRevisionRef.current,
      isWindowed: () => extended.isDocumentWindowed?.() ?? windowingStateRef.current?.hasMore === true,
      retainFailure: (markdown, error, previousMarkdown) => { if (noteId) retainFailedDraft(noteId, markdown, error, previousMarkdown); },
      projectView: (apply) => {
        if (!noteId) return;
        const before = api.getMarkdown();
        const full = extended.getFullMarkdown?.() ?? before;
        const project = (prefix: string) => {
          const canonicalPrefix = api.normalizeMarkdown?.(prefix) ?? prefix;
          const merged = mergeExpandedMarkdown(before, canonicalPrefix, full);
          return api.normalizeMarkdown?.(merged) ?? merged;
        };
        const savedPrefix = lastSavedMapRef.current.get(noteId) ?? before;
        const wasDirty = unsavedDocChangeRef.current || (api.normalizeMarkdown?.(savedPrefix) ?? savedPrefix) !== before;
        let saved = project(savedPrefix);
        cancelDebounce();
        projectingFullViewRef.current = true;
        let next: string;
        try { next = apply(); } finally { projectingFullViewRef.current = false; }
        fullViewMaterializedRef.current = true;
        if (!wasDirty) saved = next;
        projectedMarkdownRef.current = next;
        contentRef.current = next;
        draftByNoteRef.current.set(noteId, next);
        lastSavedMapRef.current.set(noteId, saved);
        pendingSaveQueueRef.current = pendingSaveQueueRef.current.map((payload) => {
          if (payload.noteId !== noteId) return payload;
          const fullContent = project(payload.content);
          return { ...payload, content: fullContent, fullContent };
        });
        unsavedDocChangeRef.current = false;
        setIsDirty(next !== saved);
        setCharCount(countNoteChars(next));
        setLiveTocMarkdown(next);
        setSourceDraft(next);
        window.dispatchEvent(new CustomEvent('notes:content-changed', { detail: { noteId, content: next } }));
        if (next !== saved) saveTimerRef.current = setTimeout(() => { void queueSave(next, noteId).catch(() => {}); }, AUTO_SAVE_DEBOUNCE_MS);
      },
    });
    setEditorApi(sharedApi);
    lifecycleApiRef.current = sharedApi;
    editorNoteIdRef.current = noteId ?? null;
    if (extended.getFullMarkdown || !windowingStateRef.current?.hasMore) {
      const fullMarkdown = sharedApi.getFullMarkdown();
      setCharCount(countNoteChars(fullMarkdown));
      setLiveTocMarkdown(fullMarkdown);
      window.dispatchEvent(new CustomEvent('notes:content-changed', { detail: { noteId, content: fullMarkdown } }));
    }
    requestAnimationFrame(() => {
      if (!isUnmountedRef.current && currentRenderedNoteRef.current === (noteId ?? null)) {
        publishActiveHeadingRef.current();
      }
    });
    onEditorReady?.(sharedApi);
    onEditorApiReady?.(sharedApi);
  }, [
    noteId, extendEditorApi, onEditorReady, onEditorApiReady, t,
    retainFailedDraft, queueSave, cancelDebounce, setIsDirty, inFlightSaveRef, discardDraftForDelete,
    contentRef, draftByNoteRef, lastSavedMapRef, pendingSaveQueueRef,
    unsavedDocChangeRef, saveTimerRef, closingNoteRef, flushNoteDraftRef, isUnmountedRef,
    documentRevisionRef, projectingFullViewRef, projectedMarkdownRef, fullViewMaterializedRef,
  ]);

  useEffect(() => () => {
    onEditorReady?.(null);
    const previousApi = lifecycleApiRef.current;
    lifecycleApiRef.current = null;
    onEditorApiReady?.(null, previousApi ?? undefined);
  }, [onEditorReady, onEditorApiReady]);

  // ── AI 审阅与 Agent 直接写入撤销 ──
  const {
    aiEditState, handleAccept, handleReject, isApplying: isAIEditApplying,
    checkpoint: aiCheckpoint, checkpoints: aiCheckpoints, rollbackCheckpoint, dismissCheckpoint,
    session: aiReview, setCollapsed: setAIReviewCollapsed, decideGroup: decideAIReviewGroup,
    copyCandidate: copyAICandidate, persistenceStatus: aiPersistenceStatus, persistenceError: aiPersistenceError,
    retryPersistence: retryAIReviewPersistence, recoveryOptions: aiRecoveryOptions,
    restoreCandidate: restoreAICandidate, officialReviewProps, scopeProps,
  } = useAIReview({
    noteId, noteTitle: initialTitle, editorApi, enabled: true, windowId: acrWindowId,
    host: {
      acquireReviewLease: () => {
        if (!editorApi?.acquireReviewLease) throw new Error(t('notes:host.review_lease_not_ready', '审阅交互锁尚未就绪。'));
        return editorApi.acquireReviewLease();
      },
      resolveScope: (kind) => resolveNoteReviewScope(editorApi as FullDocumentSearchApi, kind),
      applyDocument: (markdown, baseline) => applyReviewedNote(editorApi as FullDocumentSearchApi, markdown, baseline),
      saveAs: (markdown, operationId, baseline) => noteHostCoordinator.withLockedNotes(
        baseline ? [noteId!, baseline.noteId] : [noteId!],
        async () => {
          await noteHostCoordinator.flushPendingSaves(baseline ? [noteId!, baseline.noteId] : [noteId!]);
          return saveReviewAs(markdown, operationId, noteId!, initialTitle ?? '', baseline, noteHostCoordinator.getLeaseAuth(noteId));
        },
      ),
    },
  });

  // One Escape closes one surface. Bubble after popovers/editor handlers, never during IME.
  useEffect(() => {
    const onKeyDown = (rawEvent: Event) => {
      const event = rawEvent as KeyboardEvent;
      if (event.key !== 'Escape' || !isReviewShortcut(event) || isComposingKeyEvent(event) || isComposingRef.current) return;
      if (!notesShellRef.current?.contains(document.activeElement) && !focusMode) return;
      if (historyOpen || printPreviewOpen || occlusionOpen || pageActionsOpen || document.querySelector('[data-state="open"][role="dialog"], [data-state="open"][role="menu"]')) return;
      if (isFindReplaceOpen || inlineCopilotOpen || activeRecallOpen || lectureRecorderOpen) return;
      if (templateMenuOpen) { event.preventDefault(); setTemplateMenuOpen(false); return; }
      if (conflictDiffOpen) { event.preventDefault(); setConflictDiffOpen(false); return; }
      if (aiReview && !aiReview.collapsed) return;
      if (focusMode) { event.preventDefault(); setFocusMode(false); }
    };
    return registerEventEntries([{ target: 'window', type: 'keydown', listener: onKeyDown }]);
  }, [focusMode, setFocusMode, historyOpen, printPreviewOpen, occlusionOpen, pageActionsOpen, isFindReplaceOpen, inlineCopilotOpen, activeRecallOpen, lectureRecorderOpen, templateMenuOpen, aiReview, conflictDiffOpen, setConflictDiffOpen, isComposingRef]);

  const [agentWrite, setAgentWrite] = useState<{ before: string; after: string; stale: boolean } | null>(null);
  useEffect(() => { setAgentWrite(null); }, [noteId]);
  useEffect(() => {
    const onAgentApplied = (event: Event) => {
      const detail = (event as CustomEvent<{ noteId: string; windowId?: string; before: string; after: string }>).detail;
      if (!detail || detail.noteId !== save.noteIdRef.current) return;
      if (detail.windowId && acrWindowId && detail.windowId !== acrWindowId) return;
      setAgentWrite((prev) => ({ before: prev && !prev.stale ? prev.before : detail.before, after: detail.after, stale: false }));
    };
    return registerEventEntries([{ target: 'window', type: 'notes:agent-applied', listener: onAgentApplied }]);
  }, [acrWindowId, save.noteIdRef]);

  const undoAgentWrite = useCallback(async () => {
    if (!agentWrite || !editorApi || effectiveReadOnly) return;
    const api = editorApi as FullDocumentApi;
    const current = api.getFullDocument?.().markdown ?? editorApi.getMarkdown();
    const normalize = (md: string) => editorApi.normalizeMarkdown?.(md) ?? md;
    if (normalize(current) !== normalize(agentWrite.after)) {
      setAgentWrite({ ...agentWrite, stale: true });
      showGlobalNotification('warning', t('notes:agentWrite.stale', '笔记在 AI 修改后又有改动，无法安全撤销；可在「历史版本」中恢复。'));
      return;
    }
    try {
      const baseline = api.getFullDocument?.();
      if (api.replaceFullDocument && baseline) await api.replaceFullDocument(agentWrite.before, baseline);
      else { editorApi.setMarkdown(agentWrite.before); await editorApi.flushPendingSave?.(); }
      editorApi.agentFlashChange?.(agentWrite.after, agentWrite.before);
      setSourceDraft(agentWrite.before);
      setLiveTocMarkdown(agentWrite.before);
      setAgentWrite(null);
      showGlobalNotification('success', t('notes:agentWrite.undone', '已撤销 AI 的修改'));
    } catch (error) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  }, [agentWrite, editorApi, effectiveReadOnly, t]);

  // ── 宿主协调器绑定（锁 / 冲刷 / 刷新 / 格式能力） ──
  useEffect(() => {
    if (!editorApi || !noteId || !baseApiRef.current) return;
    const base = baseApiRef.current;
    const api = editorApi as FullDocumentSearchApi & FullDocumentViewHost;
    let active = true;
    const refresh = async () => {
      try {
        if (!api.refreshDocumentFromDisk) throw new Error(t('notes:host.refresh_unsupported', '此笔记宿主尚未提供完整刷新能力。'));
        await api.refreshDocumentFromDisk();
        if (!active) return;
        const refreshedMarkdown = fullMarkdownForReporting(api, contentRef.current, sourceModeRef.current);
        if (refreshedMarkdown !== undefined) {
          setSourceDraft(refreshedMarkdown);
          setLiveTocMarkdown(refreshedMarkdown);
        }
        resetNoteUndo(base);
        if (base.setDocumentCapabilities) applyNoteFormat(base, await readNoteFormat(noteId));
        invalidNotesRef.current.delete(noteId);
        base.setReadonly?.(userReadOnlyRef.current || lockedNotesRef.current.has(noteId));
        setHostRefreshError(null);
      } catch (error) {
        if (active) setHostRefreshError(getErrorMessage(error));
        throw error;
      }
    };
    const release = bindNoteEditorHost(base, {
      id: hostInstanceId, noteId, windowId: acrWindowId, api, dirty: isCurrentNoteDirty,
      lock: () => {
        if ((base.getUploadState?.().pending ?? 0) > 0) throw new Error(t('notes:host.wait_for_uploads', '请等待图片上传完成或取消上传后再操作。'));
        lockedNotesRef.current.add(noteId);
        cancelDebounce();
        pendingSaveQueueRef.current = pendingSaveQueueRef.current.filter((p) => p.noteId !== noteId);
        const unlock = base.acquireReviewLease?.();
        base.setReadonly?.(true);
        setHostBusy(true);
        return () => {
          lockedNotesRef.current.delete(noteId);
          unlock?.();
          if (active) { base.setReadonly?.(userReadOnlyRef.current || invalidNotesRef.current.has(noteId)); setHostBusy(false); }
        };
      },
      settle: async () => { await inFlightSaveRef.current; },
      flush: async () => {
        privilegedFlushRef.current = true;
        try {
          await api.flushPendingSave!();
          if (isCurrentNoteDirty()) throw new Error(t('notes:host.draft_unconfirmed', '笔记草稿尚未确认保存，已取消操作。'));
        } finally { privilegedFlushRef.current = false; }
      },
      invalidate: () => {
        invalidNotesRef.current.add(noteId);
        base.setReadonly?.(true);
        cancelDebounce();
        pendingSaveQueueRef.current = pendingSaveQueueRef.current.filter((p) => p.noteId !== noteId);
        setHostRefreshError(t('notes:host.refreshing', '笔记已更新，正在刷新正文。'));
      },
      refresh,
    });
    if (base.setDocumentCapabilities) {
      void readNoteFormat(noteId)
        .then((format) => { if (active) applyNoteFormat(base, format); })
        .catch((error) => { if (active) { invalidNotesRef.current.add(noteId); base.setReadonly?.(true); setHostRefreshError(getErrorMessage(error)); } });
    }
    return () => { active = false; release(); };
  }, [editorApi, noteId, hostInstanceId, acrWindowId, contentRef, isCurrentNoteDirty, cancelDebounce, pendingSaveQueueRef, inFlightSaveRef, lockedNotesRef, invalidNotesRef, privilegedFlushRef, t]);

  // ── 窗口化滚动加载、大纲滚动跟随与移动端工具条收起 ──
  // Android WebView can report a fine pointer. When the IME owns focus it can
  // cancel scrollIntoView's animation, so move only the editor's own scroller.
  const revealSearchMatch = useCallback((target?: HTMLElement) => {
    const viewport = scrollViewportRef.current;
    const hit = target ?? viewport?.querySelector<HTMLElement>('.notes-search-match--active');
    if (!viewport || !hit || !viewport.contains(hit)) return false;
    const rect = hit.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const vv = window.visualViewport;
    const top = Math.max(box.top, vv?.offsetTop ?? 0);
    const bottom = Math.min(box.bottom, vv ? vv.offsetTop + vv.height : window.innerHeight);
    if (bottom <= top || !rect.height) return false;
    if (target || rect.top < top || rect.bottom > bottom) {
      viewport.scrollTop += rect.top - top - Math.max(0, (bottom - top - rect.height) / 2);
    }
    return true;
  }, []);

  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport || !acrWindowId || !isActive || !editorApi || isFindReplaceOpen || sourceMode) return;
    return watchWorkbenchReadingAnchor(viewport, isComposingRef);
  }, [acrWindowId, isActive, editorApi, isFindReplaceOpen, sourceMode, noteId, isComposingRef]);

  useEffect(() => {
    const viewport = scrollViewportRef.current;
    const counter = notesShellRef.current?.querySelector<HTMLElement>('.notes-selection-counter');
    if (!acrWindowId || !isActive || !viewport || !counter) return;
    return watchSelectionCounter(viewport, counter);
  }, [acrWindowId, isActive, selectedCharCount, sourceMode, activeRecallOpen, isFindReplaceOpen, noteId]);

  // Android adjustResize can leave the selection underneath a fixed toolbar after
  // rotation. Scroll the editor viewport only, not the whole app or its drawers.
  useEffect(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport || (!showMobileToolbar && !isFindReplaceOpen) || typeof ResizeObserver === 'undefined') return;
    const revealCaret = () => {
      if (isFindReplaceOpen) {
        revealSearchMatch();
        return;
      }
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !viewport.contains(field)) return;
      const range = window.getSelection();
      const caret = field.matches('.notes-document-title')
        ? field.getBoundingClientRect()
        : range?.rangeCount && field.contains(range.focusNode)
          ? range.getRangeAt(0).getBoundingClientRect() : null;
      if (!caret?.height) return;
      const box = viewport.getBoundingClientRect();
      const bar = document.querySelector<HTMLElement>('.mobile-editor-toolbar:not([data-collapsed])');
      const bottom = Math.min(box.bottom, bar?.offsetHeight ? bar.getBoundingClientRect().top : box.bottom);
      const top = Math.max(box.top, 0);
      if (bottom - top < caret.height) return;
      if (caret.bottom > bottom) viewport.scrollTop += caret.bottom - bottom + 4;
      else if (caret.top < top) viewport.scrollTop -= top - caret.top + 4;
    };
    const observer = new ResizeObserver(revealCaret);
    observer.observe(viewport);
    const toolbar = document.querySelector('.mobile-editor-toolbar');
    if (toolbar) observer.observe(toolbar);
    const unlisten = isFindReplaceOpen && window.visualViewport
      ? registerEventEntries([{ target: window.visualViewport, type: 'resize', listener: revealCaret }])
      : undefined;
    return () => { observer.disconnect(); unlisten?.(); };
  }, [showMobileToolbar, isFindReplaceOpen, noteId, revealSearchMatch]);

  const { mobileToolbarCollapsed, handleMobileToolbarScroll } = useMobileEditorViewport(
    scrollViewportRef, showMobileToolbar, noteId, restoringScrollRef, programmaticUpdateRef, hasMobileSelection,
  );

  const captureViewportMetrics = useCallback(() => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return null;
    return { scrollTop: Math.round(viewport.scrollTop), scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight };
  }, []);

  const applyWindowExpansion = useCallback((result: MarkdownLoadMoreResult) => {
    if (!editorApi || !noteId) return;
    const wasDirty = isCurrentNoteDirty();
    if (currentRenderedNoteRef.current !== noteId || lifecycleApiRef.current !== editorApi) return;
    const selection = editorApi.captureSelection?.() ?? null;
    const viewportMetrics = captureViewportMetrics();
    cancelDebounce();
    programmaticUpdateRef.current = true;
    editorApi.setMarkdown(result.loadedMarkdown);
    contentRef.current = result.loadedMarkdown;
    draftByNoteRef.current.set(noteId, result.loadedMarkdown);
    if (!wasDirty) lastSavedMapRef.current.set(noteId, result.loadedMarkdown);
    try {
      const fullAfterExpand = editorApi.getFullMarkdown?.() ?? result.loadedMarkdown;
      setCharCount(countNoteChars(fullAfterExpand));
      setLiveTocMarkdown(fullAfterExpand);
    } catch {
      setCharCount(undefined);
      setLiveTocMarkdown(result.loadedMarkdown);
    }
    requestAnimationFrame(() => {
      if (currentRenderedNoteRef.current !== noteId || lifecycleApiRef.current !== editorApi) return;
      const viewport = scrollViewportRef.current;
      if (viewport && viewportMetrics) viewport.scrollTop = viewportMetrics.scrollTop;
      editorApi.restoreSelection?.(selection);
      lastAppliedWindowLineCountRef.current = result.loadedLineCount;
      programmaticUpdateRef.current = false;
      if (wasDirty) void queueSave(editorApi.getMarkdown(), noteId).catch(() => {});
    });
  }, [captureViewportMetrics, editorApi, noteId, isCurrentNoteDirty, queueSave, cancelDebounce, contentRef, draftByNoteRef, lastSavedMapRef]);

  const handleWindowScroll = useCallback(() => {
    if (!windowingState?.enabled || !windowingState.hasMore || editorApi?.isDocumentWindowed?.() === false || isFindReplaceOpen || windowingState.isLoadingMore || loadMoreInFlightRef.current || !editorApi || !onRequestLoadMore) return;
    const metrics = captureViewportMetrics();
    if (!metrics || !shouldRequestLoadMore(metrics, windowingState.preloadPx)) return;
    loadMoreInFlightRef.current = true;
    const source = editorApi.getMarkdown();
    void onRequestLoadMore(source)
      .then((result) => {
        if (result && !save.fullViewMaterializedRef.current && currentRenderedNoteRef.current === noteId && lifecycleApiRef.current === editorApi) {
          applyWindowExpansion({ ...result, loadedMarkdown: mergeExpandedMarkdown(source, editorApi.getMarkdown(), result.loadedMarkdown) });
        }
      })
      .catch((error) => showGlobalNotification('error', getErrorMessage(error)))
      .finally(() => { loadMoreInFlightRef.current = false; });
  }, [applyWindowExpansion, captureViewportMetrics, editorApi, onRequestLoadMore, windowingState, noteId, isFindReplaceOpen, save.fullViewMaterializedRef]);

  const activeHeadingRafRef = useRef<number | null>(null);
  const lastActiveHeadingKeyRef = useRef<string | null>(null);
  const publishActiveHeading = useCallback(() => {
    if (activeHeadingRafRef.current !== null) return;
    activeHeadingRafRef.current = requestAnimationFrame(() => {
      activeHeadingRafRef.current = null;
      const viewport = scrollViewportRef.current;
      const container = dropZoneRef.current;
      const currentNoteId = save.noteIdRef.current;
      if (!viewport || !container || !currentNoteId || save.isUnmountedRef.current) return;
      const headingEls = container.querySelectorAll<HTMLElement>('.crepe-editor-wrapper h1, .crepe-editor-wrapper h2, .crepe-editor-wrapper h3, .crepe-editor-wrapper h4, .crepe-editor-wrapper h5, .crepe-editor-wrapper h6');
      if (headingEls.length === 0) return;
      const anchorTop = viewport.getBoundingClientRect().top + 96;
      let current: HTMLElement | null = null;
      for (const el of headingEls) {
        if (el.getBoundingClientRect().top <= anchorTop) current = el;
        else break;
      }
      const target = current ?? headingEls[0];
      const text = normalizeActiveHeadingText(target.textContent ?? '');
      if (!text) return;
      const level = Number(target.tagName.slice(1)) || 0;
      let occurrence = 0;
      for (const el of headingEls) {
        if (el === target) break;
        if (el.tagName === target.tagName && normalizeActiveHeadingText(el.textContent ?? '') === text) occurrence += 1;
      }
      const key = `${currentNoteId}:${level}:${occurrence}:${text}`;
      if (key === lastActiveHeadingKeyRef.current) return;
      lastActiveHeadingKeyRef.current = key;
      dispatchTypedEvent(NOTES_ACTIVE_HEADING_EVENT, { noteId: currentNoteId, text, level, occurrence } satisfies NotesActiveHeadingDetail);
    });
  }, [save.noteIdRef, save.isUnmountedRef]);
  publishActiveHeadingRef.current = publishActiveHeading;

  useEffect(() => () => { if (activeHeadingRafRef.current !== null) { cancelAnimationFrame(activeHeadingRafRef.current); activeHeadingRafRef.current = null; } }, []);
  useEffect(() => { lastActiveHeadingKeyRef.current = null; }, [noteId]);

  const cancelPendingScrollRestore = useCallback(() => {
    restoringScrollRef.current = false;
    while (restoreScrollRafsRef.current.length > 0) {
      const id = restoreScrollRafsRef.current.pop();
      if (id !== undefined) cancelAnimationFrame(id);
    }
  }, []);

  const scheduleRememberedScrollRestore = useCallback((targetNoteId: string | undefined) => {
    if (!targetNoteId || findReplaceContainerRef.current?.querySelector('[role="search"]')) return;
    if (Date.now() - explicitNavAtRef.current < 400) return;
    const savedTop = getRememberedNoteScrollPosition(targetNoteId);
    if (savedTop === undefined || savedTop <= 0) return;

    cancelPendingScrollRestore();
    restoringScrollRef.current = true;
    const apply = () => {
      if (save.isUnmountedRef.current || save.noteIdRef.current !== targetNoteId) return;
      if (Date.now() - explicitNavAtRef.current < 400) return;
      const viewport = scrollViewportRef.current;
      if (!viewport) return;
      viewport.scrollTop = savedTop;
      notesShellRef.current?.toggleAttribute('data-scrolled', savedTop > 4);
    };

    apply();
    // Run across two frames so focus-on-active (editor.focus()) cannot snap the viewport back to top/caret.
    const raf1 = requestAnimationFrame(() => {
      apply();
      const raf2 = requestAnimationFrame(() => {
        apply();
        restoringScrollRef.current = false;
      });
      restoreScrollRafsRef.current.push(raf2);
    });
    restoreScrollRafsRef.current.push(raf1);
  }, [cancelPendingScrollRestore, save.isUnmountedRef, save.noteIdRef]);

  useEffect(() => cancelPendingScrollRestore, [cancelPendingScrollRestore]);

  // Preserve scroll position when losing focus/active state (e.g. clicking PDF citation) and restore on return.
  useEffect(() => {
    const wasActive = prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!noteId) return;
    if (wasActive && !isActive) {
      // A swipe/back can leave the editor mounted. Read the live document before
      // the delayed Markdown callback so the library sees the last edit.
      if (!effectiveReadOnly && (isCurrentNoteDirty() || isComposingRef.current)) {
        void flushNoteDraftRef.current(noteId).catch((error) => {
          showGlobalNotification('error', getErrorMessage(error));
        });
      }
      const top = scrollViewportRef.current?.scrollTop ?? 0;
      if (top > 0) rememberNoteScrollPosition(noteId, top);
      cancelPendingScrollRestore();
      return;
    }
    if (!wasActive && isActive) {
      scheduleRememberedScrollRestore(noteId);
    }
  }, [isActive, noteId, cancelPendingScrollRestore, scheduleRememberedScrollRestore,
    effectiveReadOnly, isCurrentNoteDirty, isComposingRef, flushNoteDraftRef]);

  // Restore saved scrollTop when a previously viewed note remounts and its editor becomes ready.
  useEffect(() => {
    if (!noteId || !editorApi || !isActive) return;
    if (lastRestoredNoteRef.current === noteId) return;
    lastRestoredNoteRef.current = noteId;
    scheduleRememberedScrollRestore(noteId);
  }, [noteId, editorApi, isActive, scheduleRememberedScrollRestore]);

  useEffect(() => {
    lastRestoredNoteRef.current = null;
  }, [noteId]);

  // Capture-phase PDF citation interceptor:
  // 1) Snapshots note scrollTop before focus shifts to the PDF pane.
  // 2) For `pdfref://` links, preserves exact `pageNumber`, `highlightId`/`annotationId`, `quote`,
  //    and `sourceWindowId` via ack-retried dispatch so page/highlight params are never dropped.
  useEffect(() => {
    const shell = notesShellRef.current;
    if (!shell) return;
    const onCaptureClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest<HTMLAnchorElement>('a[href]');
      if (!anchor) return;
      const href = readCrepeLinkHref(anchor, resolveCrepeEditorView(editorApi?.getCrepe?.()));
      if (!isPdfCitationHref(href)) return;

      const currentNoteId = save.noteIdRef.current;
      const viewport = scrollViewportRef.current;
      if (currentNoteId && viewport) {
        rememberNoteScrollPosition(currentNoteId, viewport.scrollTop);
      }

      const parsed = parsePdfCitationHref(href);
      if (!parsed) return;

      event.preventDefault();
      event.stopPropagation();
      const sourceWindowId = acrWindowId ?? resolveClosestWorkbenchWindowId(anchor);
      dispatchPdfCitationNavigation(parsed, { sourceWindowId });
    };

    shell.addEventListener('click', onCaptureClick, true);
    return () => shell.removeEventListener('click', onCaptureClick, true);
  }, [acrWindowId, save.noteIdRef, editorApi]);

  const handleViewportScroll = useCallback(() => {
    const viewport = scrollViewportRef.current;
    if (viewport) {
      notesShellRef.current?.toggleAttribute('data-scrolled', viewport.scrollTop > 4);
      if (isActiveRef.current && !restoringScrollRef.current && save.noteIdRef.current) {
        rememberNoteScrollPosition(save.noteIdRef.current, viewport.scrollTop);
      }
    }
    handleWindowScroll();
    publishActiveHeading();
    handleMobileToolbarScroll();
  }, [handleWindowScroll, publishActiveHeading, handleMobileToolbarScroll, save.noteIdRef]);

  useEffect(() => {
    const handleScrollToHeading = async (e: CustomEvent<{ text: string; normalizedText?: string; level: number; occurrence?: number; noteId?: string }>) => {
      if (e.detail.noteId && save.noteIdRef.current && e.detail.noteId !== save.noteIdRef.current) return;
      explicitNavAtRef.current = Date.now();
      cancelPendingScrollRestore();
      const viewportMetrics = captureViewportMetrics();
      emitOutlineDebugLog({ category: 'event', action: 'scrollToHeading:received', details: { heading: e.detail, noteId: save.noteIdRef.current || null, hasEditor: !!editorApi, viewportMetrics } });
      emitOutlineDebugSnapshot({
        noteId: save.noteIdRef.current || null,
        heading: { text: e.detail.text, normalized: e.detail.normalizedText, level: e.detail.level },
        scrollEvent: { reason: 'scrollToHeading:received', targetPos: null, resolvedPos: null, exactMatch: undefined },
        editorState: { hasView: !!editorApi, hasSelection: false, containerScrollTop: viewportMetrics?.scrollTop ?? null, containerScrollHeight: viewportMetrics?.scrollHeight ?? null, containerClientHeight: viewportMetrics?.clientHeight ?? null },
        domState: { viewportExists: !!viewportMetrics, viewportSelector: '.notes-editor .scroll-area__viewport' },
      });
      if (editorApi?.scrollToHeading) {
        try { await (editorApi as FullDocumentSearchApi).materializeFullDocument(); }
        catch (error) { showGlobalNotification('error', getErrorMessage(error)); return; }
        editorApi.scrollToHeading(e.detail.text, e.detail.level, e.detail.normalizedText, undefined, e.detail.occurrence ?? 0);
      }
    };
    return registerEventEntries([{ target: 'window', type: 'notes:scroll-to-heading', listener: handleScrollToHeading as unknown as EventListener }]);
  }, [cancelPendingScrollRestore, captureViewportMetrics, editorApi, save.noteIdRef]);

  // ── 页面级操作栏与菜单 ──
  const handleToggleReadingMode = useCallback(async () => {
    if (readOnly || togglingReadingModeRef.current || lectureSessionActiveRef.current) return;
    if (readingMode) {
      setReadingMode(false);
      return;
    }
    const targetNoteId = save.noteIdRef.current;
    let needsFlush = save.isCurrentNoteDirty();
    if (!needsFlush && targetNoteId && !sourceModeRef.current && editorNoteIdRef.current === targetNoteId) {
      const liveApi = lifecycleApiRef.current;
      if (liveApi?.getCrepe()) {
        const readResult = readCrepeMarkdownSafe(liveApi);
        const lastSavedSnapshot = save.lastSavedMapRef.current.get(targetNoteId) ?? '';
        if (!readResult.ok || readResult.markdown !== lastSavedSnapshot) {
          needsFlush = true;
        }
      }
    }
    if (!needsFlush) {
      save.cancelDebounce();
      setReadingMode(true);
      return;
    }
    togglingReadingModeRef.current = true;
    try {
      await save.flushNoteDraft(targetNoteId);
      if (save.isUnmountedRef.current || save.noteIdRef.current !== targetNoteId || lectureSessionActiveRef.current) return;
      setReadingMode(true);
    } catch (error) {
      if (!save.isUnmountedRef.current) {
        showGlobalNotification('error', getErrorMessage(error));
      }
    } finally {
      togglingReadingModeRef.current = false;
    }
  }, [readOnly, readingMode, save]);

  const readingModeLabel = readingMode ? t('notes:toolbar.editing_mode') : t('notes:toolbar.reading_mode');
  const readingModeAction = !readOnly && (
    <DsButton variant="ghost" size="sm" className="notes-chrome-text-button"
      role={hasMobileResourceMenu ? 'menuitem' : undefined}
      disabled={!readingMode && lectureSessionActive}
      aria-label={readingModeLabel}
      title={readingModeLabel}
      aria-pressed={readingMode}
      onClick={() => { void handleToggleReadingMode(); }}>
      {readingMode ? <PencilLine size={15} /> : <BookOpen size={15} />}
      <span>{readingMode ? t('notes:chrome.edit') : t('notes:chrome.read')}</span>
    </DsButton>
  );

  const handleMoveToTrash = useCallback(async () => {
    if (!noteId || readOnly || hostBusy || movingToTrash) return;
    setMovingToTrash(true);
    try {
      const { moveNoteToTrash } = await import('./moveNoteToTrash');
      await moveNoteToTrash({
        noteId,
        noteTitle: initialTitle,
        beforeDelete: () => {
          save.discardDraftForDelete(noteId);
        },
        onDeleteFailed: () => {
          save.clearDeleteGuard(noteId);
        },
      });
    } finally {
      if (!save.isUnmountedRef.current) {
        setMovingToTrash(false);
      }
    }
  }, [hostBusy, initialTitle, movingToTrash, noteId, readOnly, save]);

  const showTopBarPrintAction = !isTouchEditingSurface && !hasMobileResourceMenu && Boolean(noteId);
  const printPreviewLabel = t('notes:chrome.export_pdf_print', '导出 PDF / 打印预览');

  const pageActions = (
    <NotesPageActionsMenu
      noteId={noteId} noteTitle={initialTitle} readOnly={readOnly} effectiveReadOnly={effectiveReadOnly} editorReady={!!editorApi}
      hasMobileResourceMenu={hasMobileResourceMenu} isTouchEditingSurface={isTouchEditingSurface}
      templateMenuOpen={templateMenuOpen} templatePanelId={templatePanelId}
      onToggleTemplateMenu={() => {
        if (!templateMenuOpen && editorApi) {
          try { templateInsertionRef.current = captureTemplateInsertion(editorApi as FullDocumentSearchApi); }
          catch (error) { templateInsertionRef.current = null; showGlobalNotification('error', getErrorMessage(error)); }
        }
        setTemplateMenuOpen((prev) => !prev);
      }}
      generatingCards={generatingCards} onGenerateCards={handleGenerateCards}
      generatingMindmap={generatingMindmap} onGenerateMindmap={handleGenerateMindmap}
      syncingHandout={syncingHandout} onSyncHandoutToMindmap={handleSyncHandoutToMindmap}
      onOpenHistory={() => setHistoryOpen(true)}
      onOpenPrintPreview={() => setPrintPreviewOpen(true)}
      hidePrintPreviewAction={showTopBarPrintAction}
      isFindReplaceOpen={isFindReplaceOpen}
      onToggleFindReplace={() => {
        if (sourceModeRef.current) {
          openSourceSearchWithQuery(findInitialQuery || undefined);
        } else if (isFindReplaceOpen) {
          setIsFindReplaceOpen(false);
        } else {
          openLocalFind();
        }
      }}
      readingModeAction={readingModeAction} focusMode={focus.focusMode} onToggleFocusMode={focus.toggleFocusMode}
      extraViewActions={(
        <>
          {!effectiveReadOnly && (
            <DsButton
              variant="ghost"
              size="sm"
              role={hasMobileResourceMenu ? 'menuitem' : undefined}
              data-no-focus-return="true"
              data-testid="notes-menu-inline-copilot"
              aria-pressed={inlineCopilotOpen}
              onClick={() => {
                if (inlineCopilotOpen) setInlineCopilotOpen(false);
                else openInlineCopilot();
              }}
            >
              <MagicWand size={16} />
              <span>{t('notes:inlineCopilot.menuLabel', 'AI 原位微指令')}</span>
              <kbd>{isMacOS() ? '⌘J' : 'Ctrl+J'}</kbd>
            </DsButton>
          )}
          {!sourceMode && (
            <DsButton
              variant="ghost"
              size="sm"
              role={hasMobileResourceMenu ? 'menuitem' : undefined}
              data-no-focus-return="true"
              data-testid="notes-menu-active-recall"
              aria-pressed={activeRecallOpen}
              onClick={() => {
                if (activeRecallOpen) setActiveRecallOpen(false);
                else activateAuxiliaryBar('activeRecall');
              }}
            >
              <EyeSlash size={16} />
              <span>{activeRecallOpen ? t('notes:activeRecall.exit', '退出主动回忆') : t('notes:activeRecall.enter', '主动回忆遮罩')}</span>
            </DsButton>
          )}
          {!effectiveReadOnly && (
            <DsButton
              variant="ghost"
              size="sm"
              role={hasMobileResourceMenu ? 'menuitem' : undefined}
              data-no-focus-return="true"
              data-testid="notes-menu-lecture-recorder"
              aria-pressed={lectureRecorderOpen}
              disabled={lectureRecorderOpen && lectureSessionActive}
              onClick={() => {
                if (lectureRecorderOpen) setLectureRecorderOpen(false);
                else activateAuxiliaryBar('lectureRecorder');
              }}
            >
              <Microphone size={16} />
              <span>{lectureRecorderOpen ? t('notes:lectureRecorder.hide', '收起课堂录音') : t('notes:lectureRecorder.open', '课堂录音同步')}</span>
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="sm"
            role={hasMobileResourceMenu ? 'menuitem' : undefined}
            data-no-focus-return="true"
            onClick={handleToggleSourceMode}
            aria-pressed={sourceMode}
          >
            <Code size={16} />
            <span>{sourceMode ? t('notes:sourceMode.exit', '返回可视化编辑') : t('notes:sourceMode.toggle', 'Markdown 源码')}</span>
            {!notionEditing && <kbd>{isMacOS() ? '⌘⇧M' : 'Ctrl+Shift+M'}</kbd>}
          </DsButton>
        </>
      )}
      hasMoreWindowedContent={windowingState?.hasMore} hostBusy={hostBusy}
      onMaterializeFullDocument={() => {
        if (editorApi) void (editorApi as FullDocumentSearchApi).materializeFullDocument().catch((error) => showGlobalNotification('error', getErrorMessage(error)));
      }}
      onMoveToTrash={handleMoveToTrash}
      movingToTrash={movingToTrash}
      acrWindowId={acrWindowId}
      charCount={charCount}
      saveStatus={save.saveStatus}
      lastSaved={save.lastSaved}
    />
  );

  const chromeSlotActive = notesChromeSlotVisible ?? isActive;
  const hasPortalChromeHost = chromeSlotActive && Boolean(notesChromeSlot) && shellInViewport && !hasMobileResourceMenu;
  const portalChrome = hasPortalChromeHost && !focus.focusMode;
  const pageActionsLabel = t('notes:toolbar.page_actions', 'More note actions');
  const chromeActions = (
    <>
      <NotesSaveIndicator saveStatus={save.saveStatus} lastSaved={save.lastSaved} charCount={charCount}
        readOnly={effectiveReadOnly} onRetrySave={effectiveReadOnly ? undefined : save.handleManualSave} />
      {!isTouchEditingSurface && readingModeAction}
      {showTopBarPrintAction && (
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              disabled={hostBusy}
              aria-label={printPreviewLabel}
              data-testid="notes-topbar-print-button"
              onClick={() => setPrintPreviewOpen(true)}
            >
              <Printer size={16} aria-hidden="true" />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="bottom">{printPreviewLabel}</TooltipContent>
        </Tooltip>
      )}
      <Popover open={pageActionsOpen} onOpenChange={setPageActionsOpen}>
        <PopoverTrigger asChild>
          <DsButton ref={templateTriggerRef} variant="ghost" size="sm" className="notes-chrome-text-button"
            aria-haspopup="dialog" aria-label={pageActionsLabel} title={pageActionsLabel}>
            <DotsThree size={16} weight="bold" className="notes-chrome-compact-icon" aria-hidden="true" />
            <span>{t('notes:chrome.page')}</span><CaretDown size={12} className="notes-chrome-caret" />
          </DsButton>
        </PopoverTrigger>
        <PopoverContent ref={pageActionsRef} align="end" className="w-64 max-h-[min(80vh,600px)] overflow-y-auto p-1"
          aria-label={t('notes:toolbar.page_actions', 'More note actions')}
          aria-hidden={!pageActionsOpen || undefined}
          {...(!pageActionsOpen ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
            event.preventDefault(); event.stopPropagation();
            setPageActionsOpen(false); templateTriggerRef.current?.focus();
          }}
          onClick={(event) => {
            const btn = (event.target as HTMLElement).closest('button:not([data-keep-open])') as HTMLElement | null;
            if (!btn) return;
            const skipFocusReturn = btn.hasAttribute('data-no-focus-return');
            setPageActionsOpen(false);
            if (!skipFocusReturn) {
              templateTriggerRef.current?.focus();
            }
          }}>
          {pageActions}
        </PopoverContent>
      </Popover>
      {headerActions}
    </>
  );

  // ★ R1 修复：key 只由 noteId 决定，避免窗口化或自动保存触发编辑器重挂载。
  const contentVersionKey = `dstu:${noteId || 'new'}`;

  // 顶部横幅单槽位优先级仲裁：同一时刻主区域只渲染最高优先级横幅，避免多横幅雪崩挤压正文
  const rawActiveBannerIds: BannerId[] = [];
  if (conflict.conflictAction) rawActiveBannerIds.push('conflict');
  if (hostRefreshError) rawActiveBannerIds.push('host-refresh-error');
  if (save.draftPersistenceError) rawActiveBannerIds.push('draft-persistence-error');
  if (save.recoveryDraft && save.recoveryDraft.noteId === noteId) rawActiveBannerIds.push('recovery-draft');
  if (save.recoveredDrafts.length > 0) rawActiveBannerIds.push('recovered-drafts');
  if (aiPersistenceError || aiRecoveryOptions.length > 0) rawActiveBannerIds.push('ai-recovery');
  if (aiEditState.isActive && !aiReview?.collapsed) rawActiveBannerIds.push('ai-diff');
  if (aiReview?.collapsed) rawActiveBannerIds.push('ai-collapsed');
  if (agentWrite && !aiEditState.isActive) rawActiveBannerIds.push('agent-write');
  if (aiCheckpoint && !aiEditState.isActive) rawActiveBannerIds.push('ai-checkpoint');
  if (!systemWriteLocked && !focus.focusMode && isReviewDue) rawActiveBannerIds.push('review-due');
  const activeBannerIds = focus.focusMode
    ? rawActiveBannerIds.filter((id) => FOCUS_MODE_CRITICAL_BANNERS.has(id))
    : rawActiveBannerIds;
  const bannerSlots = resolveBannerSlots(activeBannerIds, {
    coVisibleBanners: ['ai-diff', 'agent-write'],
  });
  const shouldCollapseQueue = bannerSlots.hiddenCount >= 1;
  useEffect(() => {
    if (!shouldCollapseQueue && bannerQueueExpanded) {
      setBannerQueueExpanded(false);
    }
  }, [shouldCollapseQueue, bannerQueueExpanded]);
  const showBanner = (id: BannerId): boolean =>
    bannerSlots.primary === id ||
    bannerSlots.secondary.includes(id) ||
    (bannerSlots.queued.includes(id) && bannerQueueExpanded);

  const showMobileSaveAttentionBar =
    hasMobileResourceMenu &&
    !focus.focusMode &&
    save.saveStatus === 'failed';

  const otherAuxiliaryBarOpen =
    isFindReplaceOpen ||
    (activeRecallOpen && !sourceMode) ||
    (inlineCopilotOpen && !effectiveReadOnly);

  const outerMenuTogglesVisible = !focus.focusMode && !hasMobileResourceMenu && pageActionsOpen;
  const hideFindClose = outerMenuTogglesVisible || Boolean(visibleAuxiliaryToggles?.findReplace);
  const hideRecallClose = outerMenuTogglesVisible || Boolean(visibleAuxiliaryToggles?.activeRecall);
  const hideLectureClose = outerMenuTogglesVisible || Boolean(visibleAuxiliaryToggles?.lectureRecorder);
  const hideCopilotClose = outerMenuTogglesVisible || Boolean(visibleAuxiliaryToggles?.inlineCopilot);

  return (
    <ErrorBoundary name="NotesEditor">
      <div
        ref={notesShellRef}
        className={cn('notes-crepe-shell flex-1 min-h-0 flex flex-col bg-background relative', className)}
        data-note-id={noteId}
        data-note-window-id={acrWindowId}
        data-note-command-host={shellInViewport && !historyOpen && !printPreviewOpen && !occlusionOpen
          ? isActive ? 'active' : 'visible'
          : undefined}
        data-focus-mode={focus.isChromeHidden ? 'true' : 'false'}
        data-focus-chrome={focus.focusChromePhase}
      >
        {hasMobileResourceMenu && mobileResourceMenu?.element && shellInViewport && !suppressMobileToolbar && createPortal(
          <div
            className="max-h-[calc(100dvh-5rem)] overflow-y-auto overscroll-contain"
            onClick={(event) => { if ((event.target as HTMLElement).closest('button:not([data-keep-open])')) mobileResourceMenu.close(); }}
          >
            {pageActions}{headerActions}
          </div>,
          mobileResourceMenu.element,
        )}

        {isDraggingOver && (
          <div className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none ui-rise-in"
            style={{ backgroundColor: 'hsl(var(--background) / 0.72)' }}>
            <div className="flex flex-col items-center gap-3 px-7 py-5 rounded-[var(--radius-shell-control,12px)] pointer-events-none"
              style={{ backgroundColor: 'hsl(var(--background))', border: '1px dashed hsl(var(--border))', boxShadow: 'var(--notes-popup-shadow, 0 4px 16px hsl(var(--shadow-base) / 0.12))' }}>
              <div className="w-9 h-9 rounded-sm flex items-center justify-center" style={{ backgroundColor: 'hsl(var(--muted))' }}>
                <ImageSquare size={20} style={{ color: 'hsl(var(--muted-foreground))' }} />
              </div>
              <div className="flex flex-col items-center gap-1.5">
                <span className="text-sm font-medium" style={{ color: 'hsl(var(--foreground))' }}>{t('notes:editor.image_upload.drop_overlay_title')}</span>
                <span className="text-xs" style={{ color: 'hsl(var(--muted-foreground))' }}>{t('notes:editor.image_upload.drop_overlay_hint')}</span>
              </div>
            </div>
          </div>
        )}

        {showBanner('conflict') && (
          <>
            <NotesConflictBanner
              conflictAction={conflict.conflictAction}
              conflictDiffOpen={conflict.conflictDiffOpen}
              onToggleDiffOpen={() => conflict.setConflictDiffOpen((open) => !open)}
              conflictDiffRegionId={conflict.conflictDiffRegionId}
              conflictDiffLines={conflict.conflictDiffLines}
              conflictDiffStats={conflict.conflictDiffStats}
              conflictRemoteStatus={conflict.conflictRemoteStatus}
              onRetryFetchRemote={() => { void conflict.fetchConflictRemote(); }}
              onResolve={conflict.resolveConflict}
              onKeepBoth={handleConflictKeepBoth}
            />
            {conflict.conflictAction && conflict.conflictMergedCandidate !== null && (
              <div
                className="notes-banner border-b border-border/60 bg-muted/30"
                role="region"
                aria-label={t('notes:editorV2.conflict_auto_merge_region', '三路自动合并建议')}
                data-testid="notes-conflict-merge-bar"
              >
                <div className="notes-column notes-banner-row flex items-center gap-2 py-1.5 text-xs">
                  <GitDiff size={14} className="shrink-0 text-primary" aria-hidden="true" />
                  <span className="min-w-0 flex-1 text-foreground/90">
                    {t('notes:editorV2.conflict_clean_merge_ready', '检测到本地与云端修改位于不同段落，可一键无损合并双方内容')}
                  </span>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="border border-border/60 bg-background px-2.5 text-xs hover:bg-accent"
                    data-testid="notes-conflict-apply-merged"
                    onClick={() => {
                      if (conflict.conflictAction && conflict.conflictMergedCandidate !== null) {
                        conflict.resolveConflict('merged', conflict.conflictAction, conflict.conflictMergedCandidate);
                      }
                    }}
                  >
                    {t('notes:editorV2.conflict_apply_merged', '自动无损合并')}
                  </DsButton>
                </div>
              </div>
            )}
          </>
        )}

        {portalChrome && notesChromeSlot && createPortal(chromeActions, notesChromeSlot)}

        {!readOnly && (
          <NotesTemplatePanel
            key={`templates:${noteId}`} open={templateMenuOpen} onRequestClose={() => setTemplateMenuOpen(false)}
            onApplyTemplate={applyTemplate} disabled={effectiveReadOnly || !editorApi}
            panelId={templatePanelId} triggerRef={templateTriggerRef}
            documentHost={editorApi && !effectiveReadOnly ? templateDocumentHost(
              editorApi as FullDocumentSearchApi, () => templateInsertionRef.current,
              { title: initialTitle ?? '', locale: i18n?.resolvedLanguage ?? i18n?.language },
            ) : undefined}
            learningPropsHost={!effectiveReadOnly ? learningPropsHost : undefined}
          />
        )}

        <div
          className={cn(
            'notes-editor-header-section sticky top-0 z-10 w-full flex-shrink-0 bg-background',
            (!(!hasMobileResourceMenu && !hasPortalChromeHost)
              && !showMobileSaveAttentionBar
              && !showBanner('review-due')
              && !(agentWrite && !aiEditState.isActive && showBanner('agent-write'))
              && !(aiCheckpoint && !aiEditState.isActive && showBanner('ai-checkpoint')))
              && 'hidden',
          )}
          data-mobile-hosted={hasMobileResourceMenu || undefined}
          data-chrome-portaled={hasPortalChromeHost || undefined}
        >
          {!hasMobileResourceMenu && !hasPortalChromeHost && (
            <div className="notes-editor-chrome-row notes-column flex items-center gap-1">
              <div className="ml-auto flex shrink-0 items-center gap-1">{chromeActions}</div>
            </div>
          )}
          {showMobileSaveAttentionBar && (
            <div className="notes-mobile-save-bar notes-column flex items-center justify-end gap-1 py-1" data-testid="notes-mobile-save-bar">
              <NotesSaveIndicator saveStatus={save.saveStatus} lastSaved={save.lastSaved} charCount={charCount}
                readOnly={effectiveReadOnly} onRetrySave={effectiveReadOnly ? undefined : save.handleManualSave} />
            </div>
          )}

          <NotesReviewCheckinBanner
            noteId={noteId}
            effectiveReadOnly={effectiveReadOnly}
            readOnly={readOnly}
            readingMode={readingMode}
            locked={systemWriteLocked}
            focusMode={focus.focusMode}
            hidden={!showBanner('review-due')}
            onDueChange={setIsReviewDue}
          />

          {agentWrite && !aiEditState.isActive && showBanner('agent-write') && (
            <div className="notes-ai-checkpoint-bar w-full border-t border-border/50 bg-[hsl(var(--primary)/0.05)] ui-rise-in" role="status">
              <div className="notes-column flex items-center gap-2 py-1.5">
                <Robot size={14} className="text-primary shrink-0" />
                <span className="min-w-0 truncate text-xs text-foreground">
                  {agentWrite.stale ? t('notes:agentWrite.stale_short', 'AI 修改后笔记又有改动，撤销请用历史版本') : t('notes:agentWrite.applied', 'AI 刚修改了这篇笔记')}
                </span>
                <div className="ml-auto flex flex-shrink-0 items-center gap-1">
                  <DsButton variant="ghost" size="sm" disabled={agentWrite.stale || effectiveReadOnly}
                    className="px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => { void undoAgentWrite(); }}>
                    <ArrowCounterClockwise size={12} className="mr-1" />{t('notes:agentWrite.undo', '撤销本次修改')}
                  </DsButton>
                  <DsButton variant="ghost" size="sm" iconOnly
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => setAgentWrite(null)} aria-label={t('notes:agentWrite.keep', '保留修改')}>
                    <X size={12} />
                  </DsButton>
                </div>
              </div>
            </div>
          )}

          {aiCheckpoint && !aiEditState.isActive && showBanner('ai-checkpoint') && (
            <div className="notes-ai-checkpoint-bar w-full border-t border-border/50 bg-[hsl(var(--primary)/0.05)] ui-rise-in" role="status">
              <div className="notes-column flex items-center gap-2 py-1.5">
                <Robot size={14} className="text-primary shrink-0" />
                <span className="min-w-0 truncate text-xs text-foreground">
                  {aiCheckpoint.stale ? t('notes:aiCheckpoint.stale')
                    : aiCheckpoints.length > 1 ? t('notes:aiCheckpoint.appliedCount', { count: aiCheckpoints.length })
                      : t('notes:aiCheckpoint.applied')}
                </span>
                <div className="ml-auto flex flex-shrink-0 items-center gap-1">
                  <DsButton variant="ghost" size="sm" disabled={aiCheckpoint.stale}
                    className="px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => { void rollbackCheckpoint(); }}>
                    <ArrowCounterClockwise size={12} className="mr-1" />{t('notes:aiCheckpoint.rollback')}
                  </DsButton>
                  <DsButton variant="ghost" size="sm" iconOnly
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => dismissCheckpoint()} aria-label={t('notes:aiCheckpoint.keep')}>
                    <X size={12} />
                  </DsButton>
                </div>
              </div>
            </div>
          )}
        </div>

        {focus.focusMode && (
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton variant="ghost" iconOnly size="sm"
                className="notes-focus-exit"
                onClick={focus.toggleFocusMode} aria-label={t('notes:toolbar.exit_focus_mode', 'Exit focus mode')}>
                <CornersIn size={17} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="left">
              {t('notes:toolbar.exit_focus_mode', 'Exit focus mode')}{!notionEditing && (isMacOS() ? ' (⌘⇧U)' : ' (Ctrl+Shift+U)')}
            </TooltipContent>
          </Tooltip>
        )}

        <div className="relative shrink-0" ref={findReplaceContainerRef}>
          {isFindReplaceOpen && (
            <FindReplacePanel
              editorApi={editorApi}
              onRevealMatch={isTouchEditingSurface ? revealSearchMatch : undefined}
              onClose={handleFindReplaceClose}
              readOnly={effectiveReadOnly}
              initialQuery={findInitialQuery}
              initialMatch={findInitialMatch}
              readFirst={findReadFirst}
              hideCloseButton={hideFindClose}
            />
          )}
        </div>

        <NoteActiveRecallBar
          active={activeRecallOpen && !sourceMode}
          containerRef={selectionContainerRef}
          onExit={() => setActiveRecallOpen(false)}
          noteId={noteId}
          hideCloseButton={hideRecallClose}
        />

        {lecturePlayback && (
          <NoteLecturePlayback target={lecturePlayback} onClose={() => setLecturePlayback(null)} />
        )}
        {!readOnly && (
          <NoteLectureRecorderBar
            open={lectureRecorderOpen && (!effectiveReadOnly || lectureSessionActive)}
            noteId={noteId}
            onClose={() => setLectureRecorderOpen(false)}
            onFinishRecording={handleFinishLectureRecording}
            onInsertConfusedSpot={effectiveReadOnly ? undefined : handleInsertConfusedSpot}
            liveMarkdown={liveTocMarkdown}
            activeContextSnippet={resolveSelectionHeading() ?? undefined}
            compact={otherAuxiliaryBarOpen}
            hideCloseButton={hideLectureClose}
            onSessionActiveChange={handleLectureSessionActiveChange}
          />
        )}

        {inlineCopilotOpen && !effectiveReadOnly && (
          <div className="notes-column w-full shrink-0 py-1.5">
            <NoteInlineCopilotBar
              open={inlineCopilotOpen}
              onClose={() => {
                setInlineCopilotOpen(false);
                editorApi?.focus?.();
              }}
              onSubmitIntent={handleSubmitInlineCopilot}
              noteId={noteId}
              noteTitle={initialTitle}
              selectedText={inlineCopilotContext.selectedText}
              activeHeading={inlineCopilotContext.activeHeading}
              surroundingExcerpt={inlineCopilotContext.surroundingExcerpt}
              focusSignal={inlineCopilotFocusSignal}
              hideCloseButton={hideCopilotClose}
            />
          </div>
        )}

        {hostRefreshError && showBanner('host-refresh-error') && (
          <div role="alert" className="notes-banner" data-tone="warning"><div className="notes-column notes-banner-row">
            <span className="flex-1">{hostRefreshError}</span>
            <DsButton variant="ghost" size="sm" disabled={hostBusy} onClick={() => {
              if (noteId) void noteHostCoordinator.withLockedNotes([noteId], () => noteHostCoordinator.refreshNotes([noteId])).catch((error) => showGlobalNotification('error', getErrorMessage(error)));
            }}>{t('notes:host.retry_refresh', '重试刷新')}</DsButton>
          </div></div>
        )}
        {save.draftPersistenceError && showBanner('draft-persistence-error') && (
          <div role="alert" className="notes-banner" data-tone="warning"><div className="notes-column notes-banner-row">
            <span className="flex-1">{t('notes:host.draft_persist_failed', { defaultValue: '草稿持久化失败：{{error}}', error: save.draftPersistenceError })}</span>
            <DsButton variant="ghost" size="sm" onClick={save.retryDraftPersistence}>{t('notes:host.retry_draft_store', '重试草稿存储')}</DsButton>
          </div></div>
        )}
        {save.recoveredDrafts.length > 0 && showBanner('recovered-drafts') && (
          <div className="notes-banner" role="status"><div className="notes-column notes-banner-row">
            <span className="flex-1">{t('notes:host.drafts_found', '已找到未保存草稿')}</span>
            {save.recoveredDrafts.map((draft, index) => (
              <DsButton key={draft.persistenceId} variant="ghost" size="sm" onClick={() => { if (noteId) save.setRecoveryDraft({ ...draft, noteId }); }}>
                {t('notes:host.view_draft', { defaultValue: '查看草稿 {{index}}', index: index + 1 })}
              </DsButton>
            ))}
          </div></div>
        )}
        {save.recoveryDraft && save.recoveryDraft.noteId === noteId && showBanner('recovery-draft') && (
          <div role="alert" className="notes-banner max-h-[45dvh] overflow-y-auto" data-tone="warning">
            <div className="notes-column">
              <div className="line-clamp-2 break-words">{save.recoveryDraft.error}</div>
              <div className="flex flex-wrap items-center gap-1">
                <DsButton variant="ghost" size="sm" onClick={() => { void save.copyRecoveryDraft(); }}>{t('notes:editor.copy_retained_draft', '复制保留草稿')}</DsButton>
                <DsButton variant="ghost" size="sm" onClick={() => { void save.saveRecoveryAs(); }}>{t('notes:host.save_draft_as_note', '草稿另存为笔记')}</DsButton>
              </div>
              <details>
                <summary className="cursor-pointer py-2">{t('notes:host.draft_actions')}</summary>
                <p className="line-clamp-3 whitespace-pre-wrap break-words">{save.recoveryDraft.markdown}</p>
                <div className="flex flex-wrap items-center gap-1">
                  <DsButton variant="ghost" size="sm" disabled={effectiveReadOnly || save.isSaving} onClick={() => { void save.handleManualSave().catch(() => {}); }}>{t('notes:editor.retry_current_draft', '重试保存当前正文')}</DsButton>
                  <DsButton variant="ghost" size="sm" disabled={effectiveReadOnly || save.isSaving} onClick={() => { void save.restoreRecoveryDraft(); }}>{t('notes:editor.restore_retained_draft', '恢复保留草稿并保存')}</DsButton>
                  {save.recoveryDraft.previousMarkdown !== undefined && <>
                    <DsButton variant="ghost" size="sm" onClick={() => { void save.copyRecoveryDraft(true); }}>{t('notes:editor.copy_previous_draft', '复制操作前草稿')}</DsButton>
                    <DsButton variant="ghost" size="sm" disabled={effectiveReadOnly || save.isSaving} onClick={() => { void save.restoreRecoveryDraft(true); }}>{t('notes:editor.restore_previous_draft', '恢复操作前草稿')}</DsButton>
                  </>}
                  <DsButton variant="ghost" size="sm" onClick={() => { void save.discardRecoveryDraft(); }}>{t('notes:editor.discard_retained_draft', '丢弃保留草稿')}</DsButton>
                </div>
              </details>
            </div>
          </div>
        )}
        {(aiPersistenceError || aiRecoveryOptions.length > 0) && showBanner('ai-recovery') && (
          <div role="alert" className="notes-banner" data-tone="warning"><div className="notes-column notes-banner-row">
            <span className="flex-1">{aiPersistenceError ?? t('notes:aiReview.recovery_available')}</span>
            {aiRecoveryOptions.map((option, index) => (
              <DsButton key={option.id} variant="ghost" size="sm" disabled={aiPersistenceStatus === 'loading'}
                onClick={() => { void restoreAICandidate(option.id); }}>
                {t('notes:aiReview.restore_candidate', { index: index + 1, date: new Date(option.createdAt).toLocaleString() })}
              </DsButton>
            ))}
            <DsButton variant="ghost" size="sm" disabled={aiPersistenceStatus === 'loading' || aiPersistenceStatus === 'saving'}
              onClick={() => { void retryAIReviewPersistence(); }}>{t('common:retry')}</DsButton>
          </div></div>
        )}
        {aiReview?.collapsed && showBanner('ai-collapsed') && (
          <div role="status" className="notes-banner"><div className="notes-column notes-banner-row">
            <span className="flex-1">{t('notes:aiDiff.suspended', 'AI 建议已收起，候选与分组决定已保留。')}</span>
            <DsButton variant="ghost" size="sm" onClick={() => setAIReviewCollapsed(false)}>{t('notes:aiDiff.reopen', '继续审阅')}</DsButton>
            <DsButton variant="ghost" size="sm" onClick={() => { void copyAICandidate(); }}>{t('notes:aiDiff.copy_candidate', '复制候选')}</DsButton>
            <DsButton variant="ghost" size="sm" disabled={isAIEditApplying} onClick={() => { void handleReject(); }}>{t('notes:aiDiff.discard', '丢弃建议')}</DsButton>
          </div></div>
        )}
        {aiEditState.isActive && !aiReview?.collapsed && showBanner('ai-diff') && (
          <AIDiffPanel
            {...officialReviewProps} {...scopeProps}
            state={aiEditState} review={aiReview} noteTitle={initialTitle}
            onAccept={() => { void handleAccept(); }}
            onApplySelected={() => { void handleAccept(false); }}
            onReject={handleReject}
            onSuspend={() => setAIReviewCollapsed(true)}
            onCopy={() => { void copyAICandidate(); }}
            onDecideGroup={decideAIReviewGroup}
            readOnly={effectiveReadOnly} isApplying={isAIEditApplying}
            suspendShortcuts={historyOpen || printPreviewOpen || isFindReplaceOpen || templateMenuOpen || pageActionsOpen || conflict.conflictDiffOpen}
            canHandleShortcut={() => !save.isComposingRef.current && !!notesShellRef.current?.contains(document.activeElement)}
          />
        )}
        {shouldCollapseQueue && (
          <div className="notes-banner" role="status">
            <div className="notes-column notes-banner-row">
              <DsButton
                variant="ghost"
                size="sm"
                className="notes-banner-queue-toggle text-xs"
                aria-expanded={bannerQueueExpanded}
                onClick={() => setBannerQueueExpanded((expanded) => !expanded)}
              >
                {bannerQueueExpanded
                  ? t('notes:bannerQueue.collapse', '收起其余通知')
                  : t('notes:bannerQueue.more', { defaultValue: '还有 {{count}} 条通知', count: bannerSlots.hiddenCount })}
              </DsButton>
            </div>
          </div>
        )}

        <ScrollArea
          className="notes-editor-content-scroll flex-1"
          applyDefaultViewportClassName={false}
          viewportClassName="scroll-area__viewport overflow-x-visible"
          viewportRef={scrollViewportRef}
          viewportProps={{
            onScroll: handleViewportScroll,
            style: isFindReplaceOpen ? { scrollPaddingBottom: 'var(--keyboard-inset, 0px)' } : undefined,
          }}
        >
          <div
            className="notes-editor-content notes-column w-full min-w-0 min-h-full relative flex flex-col"
            style={{
              paddingBottom: showMobileToolbar
                ? 'calc(var(--mobile-toolbar-height, 52px) + var(--mobile-toolbar-keyboard-offset, 0px) + var(--mobile-safe-area-bottom, 0px) + 12vh)'
                : isFindReplaceOpen ? 'calc(30vh + var(--keyboard-inset, 0px))' : '30vh',
            }}
            data-studying={activeRecallOpen || isFindReplaceOpen || undefined}
            ref={attachEditorSurfaceRefs}
            onPointerDownCapture={(event) => {
              // Milkdown's task label calls view.focus() before toggling. For a tap
              // while reading, dispatch the same transaction without opening the IME.
              if (effectiveReadOnly || event.pointerType !== 'touch' || !event.isPrimary) return;
              const target = event.target;
              if (!(target instanceof Element)) return;
              const item = target.closest('.label-wrapper')?.closest('.milkdown-list-item-block');
              const parent = item?.parentElement;
              if (!parent || !item) return;
              const view = editorApi?.getCrepe?.()?.editor.ctx.get(editorViewCtx);
              if (!view?.editable || view.hasFocus() || !view.dom.contains(item)) return;
              const pos = view.posAtDOM(parent, Array.prototype.indexOf.call(parent.childNodes, item));
              const checked = view.state.doc.nodeAt(pos)?.attrs.checked;
              if (typeof checked !== 'boolean') return;
              event.preventDefault();
              event.stopPropagation();
              view.dispatch(view.state.tr.setNodeAttribute(pos, 'checked', !checked));
            }}
            onBlurCapture={(event) => {
              if (event.target.matches('.notes-document-header :is(input, textarea)')) setEditingHeader(false);
            }}
            onFocusCapture={(event) => {
              setEditingHeader(event.target.matches('.notes-document-header :is(input, textarea)'));
              if (isFindReplaceOpen && findReadFirst && !effectiveReadOnly &&
                event.target.matches('.ProseMirror, .notes-document-title')) {
                handleFindReplaceClose();
              }
            }}
            onMouseDown={(event) => {
              if (event.button !== 0 || effectiveReadOnly || activeRecallOpen) return;
              const target = event.target as HTMLElement;
              if (sourceMode) {
                if (target.closest('.cm-editor, button, input, textarea, a, [role="menu"], [role="dialog"], .notes-document-header, .notes-source-editor-bar')) return;
                const sourceEl = event.currentTarget.querySelector<HTMLElement>('.notes-source-editor');
                if (!sourceEl) return;
                if (event.clientY > sourceEl.getBoundingClientRect().bottom || target.closest('.notes-source-editor-body')) {
                  event.preventDefault();
                  if (sourceEditorRef.current) {
                    sourceEditorRef.current.focus();
                  } else {
                    sourceEl.querySelector<HTMLElement>('.cm-content')?.focus();
                  }
                }
                return;
              }
              if (target.closest('.ProseMirror, button, input, textarea, a, [role="menu"], [role="dialog"], .notes-document-header, .milkdown-block-handle')) return;
              const editorEl = event.currentTarget.querySelector<HTMLElement>('.ProseMirror');
              if (!editorEl) return;
              if (event.clientY > editorEl.getBoundingClientRect().bottom) {
                event.preventDefault();
                if (editorApi?.focusEnd) {
                  editorApi.focusEnd();
                } else if (editorApi?.focus) {
                  editorApi.focus();
                } else {
                  editorEl.focus();
                }
              } else if (target.closest('.crepe-editor-wrapper')) {
                event.preventDefault();
                if (editorApi?.focus) {
                  editorApi.focus();
                } else {
                  editorEl.focus();
                }
              }
            }}
          >
            {effectiveReadOnly && !sourceMode && (
              <SelectionToolbar
                selectedText={noteSelection.selectedText} selectionRect={noteSelection.selectionRect}
                isVisible={noteSelection.isVisible} containerRef={selectionContainerRef} onClear={noteSelection.clear}
                onAddAsContext={noteId ? handleSelectionAddAsContext : undefined}
                extraActions={noteId ? [
                  {
                    key: 'ask-ai',
                    label: t('notes:selection.askAi', '问 AI'),
                    icon: ({ touchTarget }) => <ChatTeardropText size={touchTarget ? 16 : 14} />,
                    run: handleSelectionAskAi,
                  },
                  {
                    key: 'excerpt-to-mindmap',
                    label: t('notes:selection.excerptToMindmap', '摘录到导图'),
                    icon: ({ touchTarget }) => <TreeStructure size={touchTarget ? 16 : 14} />,
                    run: handleSelectionExcerptToMindmap,
                  },
                ] : undefined}
                hideUnavailableActions dismissOnLeaveView={null}
              />
            )}
            <NotesEditorHeader
              key={noteId ?? 'no-note'}
              titleSaveRef={titleSaveRef}
              lastSaved={save.lastSaved} saveStatus={save.saveStatus}
              onRetrySave={effectiveReadOnly ? undefined : save.handleManualSave}
              charCount={charCount} initialTitle={initialTitle}
              onTitleChange={!effectiveReadOnly ? onTitleChange : undefined}
              noteId={noteId} readOnly={effectiveReadOnly} tags={tags}
              onTagsChange={effectiveReadOnly ? undefined : onTagsChange}
              breadcrumbs={breadcrumbs}
              onBreadcrumbClick={onBreadcrumbClick}
              onExitToBody={() => {
                if (sourceModeRef.current) {
                  if (sourceEditorRef.current) {
                    sourceEditorRef.current.focus();
                  } else {
                    dropZoneRef.current?.querySelector<HTMLElement>('.notes-source-editor .cm-content')?.focus();
                  }
                } else if (editorApi?.focusStart) {
                  editorApi.focusStart();
                } else if (editorApi?.focus) {
                  editorApi.focus();
                } else {
                  dropZoneRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus();
                }
              }}
              // RUST-FIX(RF-W09-new-note-title-focus): 等正文编辑器就绪后再聚焦标题
              autoFocusTitle={!effectiveReadOnly && editorApi !== null && !initialContent.trim()}
            />
            {sourceMode && (
              <React.Suspense fallback={<div className="py-8 text-xs text-muted-foreground">{t('common:loading')}</div>}>
                <NoteSourceEditor
                  ref={handleSourceEditorRef}
                  value={sourceDraft}
                  readOnly={effectiveReadOnly}
                  onChange={handleSourceChange}
                  onExitSourceMode={handleToggleSourceMode}
                  className="flex-1 min-h-[40vh]"
                />
              </React.Suspense>
            )}
            <div
              className={cn('w-full min-w-0 flex-1 flex-col min-h-0', sourceMode ? 'hidden' : 'flex')}
              hidden={sourceMode}
              onClickCapture={(event) => {
                const target = lectureTarget(event.target);
                if (!target) return;
                event.preventDefault();
                event.stopPropagation();
                setLecturePlayback(target);
              }}
            >
              <CrepeEditor
                key={contentVersionKey} noteId={noteId} className="w-full min-w-0 max-w-full flex-1 min-h-[40vh] ui-rise-in"
                defaultValue={initialContent} onChange={handleRichEditorChange}
                onDocumentChange={save.handleDocumentChange} onFormattingChange={handleFormattingChange}
                onReady={handleEditorReady} readonly={effectiveReadOnly || activeRecallOpen} selectionActions={selectionActions}
                plugins={{
                  wikilink: {
                    ...buildWikilinkPluginHostConfig(noteId),
                    createNote: createNoteFromWikilinkTitle,
                    onCreateDetached: (title: string) => showGlobalNotification('info', t('notes:wikilink.createdDetached', {
                      title, defaultValue: '笔记「{{title}}」已创建，原文位置已变化，未插入链接。',
                    })),
                  },
                  inlineCards: noteId ? { noteId } : true,
                  highlight: true,
                }}
              />
            </div>
            {windowingState?.enabled && (windowingState.hasMore || windowingState.isLoadingMore || windowingState.loadMoreError) && (
              <div className="mt-6 flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground/70">
                {windowingState.isLoadingMore ? (
                  <><CircleNotch size={14} className="animate-spin text-primary" /><span>{t('notes:editor.windowing.loading_more')}</span></>
                ) : windowingState.loadMoreError ? (
                  <>
                    <span>{t('notes:editor.windowing.load_more_failed')}</span>
                    <DsButton variant="ghost" size="sm" className="px-2 text-xs" onClick={onRetryLoadMore}>
                      {t('notes:editor.windowing.retry')}
                    </DsButton>
                  </>
                ) : null}
              </div>
            )}
          </div>
        </ScrollArea>

        <NoteFloatingToc
          noteId={noteId}
          markdown={liveTocMarkdown}
          hidden={suppressFloatingToc || sourceMode || focus.focusMode || isTouchEditingSurface}
          onNavigateHeading={(target) => {
            if (!editorApi?.scrollToHeading) return;
            explicitNavAtRef.current = Date.now();
            cancelPendingScrollRestore();
            void (editorApi as FullDocumentSearchApi).materializeFullDocument?.()
              .then(() => editorApi.scrollToHeading(target.text, target.level, undefined, undefined, target.occurrence))
              .catch(() => editorApi.scrollToHeading(target.text, target.level, undefined, undefined, target.occurrence));
          }}
        />

        {selectedCharCount > 0 && !sourceMode && !activeRecallOpen && !isFindReplaceOpen && (
          <div
            className="notes-selection-counter"
            role="status"
            aria-live="polite"
            data-testid="notes-selection-counter"
            data-above-mobile-toolbar={showMobileToolbar && !mobileToolbarCollapsed ? 'true' : undefined}
          >
            {t('notes:selection.count', { defaultValue: '已选 {{count}} 字', count: selectedCharCount })}
          </div>
        )}

        {noteId && (
          <NoteHistoryPanel
            noteId={noteId} open={historyOpen} onOpenChange={setHistoryOpen}
            withOverwrite={(operation) => noteHostCoordinator.withLockedNotes([noteId], operation)}
            beforeOverwrite={async () => { await noteHostCoordinator.flushPendingSaves([noteId]); return true; }}
            onRestoredCurrent={async () => { noteHostCoordinator.invalidateNotes([noteId]); await noteHostCoordinator.refreshNotes([noteId]); }}
            onRestoredCopy={() => { void refreshWikilinkNotesCache(); }}
          />
        )}

        {noteId && printPreviewOpen && (
          <React.Suspense fallback={null}>
            <NotePrintPreviewDialog
              open={printPreviewOpen}
              onOpenChange={setPrintPreviewOpen}
              noteId={noteId}
              noteTitle={initialTitle}
              windowId={acrWindowId}
            />
          </React.Suspense>
        )}

        {qaDraft && qaDraft.noteId === noteId && !sourceMode && editorApi && (
          <NoteSelectionCardDialog draft={qaDraft} onClose={() => setQaDraft(null)}
            onSubmit={async (text, links, upgrade) => {
              if (effectiveReadOnly || currentRenderedNoteRef.current !== noteId) return false;
              if (!await insertSelectionCard(editorApi, qaDraft, text, links, upgrade)) return false;
              // The usual save path owns card sync. An insertion alone never
              // claims persistence or enrollment before the host confirms it.
              void save.flushNoteDraft(noteId).catch(error => showGlobalNotification('error', getErrorMessage(error)));
              return true;
            }} />
        )}

        <MobileEditorToolbar
          key={noteId}
          visible={showMobileToolbar}
          collapsed={mobileToolbarCollapsed}
          commands={mobileCommands}
          activeStates={formattingState}
          hasSelection={hasMobileSelection}
          selectionActions={mobileSelectionActions}
        />
        {occlusionOpen && (
          <React.Suspense fallback={null}>
            <ImageOcclusionBuilderModal
              key={occlusionSessionKey}
              open={occlusionOpen}
              onOpenChange={setOcclusionOpen}
              initialDetail={occlusionDetail}
              defaultDeckName={initialTitle || undefined}
              isActive={isActive}
            />
          </React.Suspense>
        )}
      </div>
    </ErrorBoundary>
  );
};

export default NotesCrepeEditor;

import { insertImageFromDevice, runEditorCommand } from '@/features/notes/mobileEditorCommands';
/**
 * NoteContentView - 笔记内容视图
 *
 * 统一应用面板中的笔记编辑视图。
 * 通过 DSTU 协议获取笔记数据，直接传递给编辑器组件。
 * 
 * 改造后移除了对 NotesProvider/NotesContext 的依赖，
 * 所有数据通过 DSTU 节点和 API 获取。
 */

import React, { useEffect, useId, useLayoutEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretLeft, SidebarSimple, WarningCircle, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { NotesCrepeEditor } from '@/features/notes/NotesCrepeEditor';
import { useNotesChromeSlot } from '@/features/notes/notesChromeSlot';
import {
  getWikilinkNotesCache,
  preserveSystemNoteTags,
  publishNotesHeadingTarget,
  resolveWikilinkTarget,
  resolveWikilinkTargetWithRefresh,
  setWikilinkCreateContext,
  shouldWorkbenchHandleOpenNote,
  updateFocusModeOwners,
  type DstuOpenNoteDetail,
  type NotesFocusModeEventDetail,
} from '@/features/notes';
import { invoke } from '@tauri-apps/api/core';
import { noteNeedsColumnsWriter } from '@/features/notes/noteEditorHost';
import { NotesContextPanel } from '@/features/notes/NotesContextPanel';
import { NoteLearningPropertiesSection } from '@/features/notes/components/NoteLearningPropertiesSection';
import { reportError, toVfsError, VfsError, VfsErrorCode, type Result } from '@/shared/result';
import i18n from '@/i18n';
import { dstu, updatedAtToVersionToken, type DstuNode } from '@/dstu';
import { addTypedEventListener } from '@/events';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { syncWikiLinksAfterNoteRename } from '@/features/workbench/apps/notes/wikilinkRenameSync';
import { requestLearningHubIntent } from '../../navigation/pendingLearningHubIntent';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { ContentViewProps } from '../UnifiedAppPanel';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useMobileSubviewChrome } from '@/components/layout';
import { CommonTooltip } from '@/components/shared/CommonTooltip';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { COMMAND_EVENTS, useCommandEvents } from '@/command-palette/hooks/useCommandEvents';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import type { CrepeEditorApi } from '@/components/crepe';
import { assertFullDocumentBaseline, assertNoteContentSize, type FullDocumentViewHost } from '@/features/notes/fullDocument';
import {
  DEFAULT_INITIAL_LINE_WINDOW,
  composeWindowedSave,
  createMarkdownWindow,
  expandMarkdownWindow,
  getLoadMoreLineChunk,
  shouldWindowMarkdown,
  type MarkdownLoadMoreResult,
  type MarkdownWindow,
} from '@/features/notes/markdownWindow';
import { loadInitialLineWindowSetting } from '@/features/notes/markdownWindowSettings';
import {
  registerNoteEditor,
  unregisterNoteEditor,
} from '@/features/workbench/agent/drivers/noteDriver';
import {
  isContentDirty,
  registerContentSaveHandler,
} from '@/features/workbench/apps/content/contentDirtyRegistry';
import { normalizeResourceInstanceKey } from '@/features/workbench/apps/content/resourceIdentity';
// 顶部 SWR 刷新条依赖 progress-indeterminate 关键帧（设计系统 Progress 样式），
// 显式引入确保本视图独立加载时关键帧可用
import '@/components/ui/shad/Progress.css';

function getMarkdownLineCount(markdown: string): number {
  return markdown.split('\n').length;
}

function projectMarkdownWindow(markdown: string, requestedLines: number): MarkdownWindow {
  const projected = createMarkdownWindow(markdown, requestedLines);
  if (!shouldWindowMarkdown(projected.totalLineCount, requestedLines)) {
    return {
      loadedMarkdown: markdown,
      loadedLineCount: projected.totalLineCount,
      totalLineCount: projected.totalLineCount,
      hasMore: false,
    };
  }
  return projected;
}

/**
 * Read the OCC token before reading content. The two calls are not an atomic
 * database snapshot, but this order preserves the safety invariant: a write
 * racing the reads can only leave us with an older token, so the next save is
 * rejected. Starting both calls together could pair a newer token with older
 * content and let a later save silently overwrite that newer content.
 */
async function readOccSafeNoteSnapshot(path: string) {
  const nodeResult = await dstu.get(path);
  const contentResult = await dstu.getContent(path);
  return { nodeResult, contentResult };
}

/**
 * 标题/标签写回。在途的正文自动保存会先推进 updated_at，拿旧基线的元数据写回必然 CONFLICT；
 * 磁盘上该字段仍是修改前的值时冲突与它无关，以最新基线重试一次。字段已被别处改过则照常返回冲突。
 * `retried` 为真时，调用方不得据此推进正文的乐观锁基线：重试只核对了这一个字段，
 * 越过的那次写入可能是别处的正文，要由下一次正文保存的冲突路径比对磁盘正文。
 */
async function setNoteMetadataWithOcc(
  path: string,
  metadata: Record<string, unknown>,
  expectedUpdatedAt: number | null,
  untouchedOnDisk: (latest: DstuNode) => boolean,
) {
  const first = await dstu.setMetadata(path, metadata, updatedAtToVersionToken(expectedUpdatedAt));
  if (first.ok || first.error.code !== VfsErrorCode.CONFLICT) return { result: first, retried: false };
  // RUST-FIX(RF-W09-note-metadata-conflict-retry): the Tauri frontend surfaced this conflict and rolled the title/tags input back
  const latest = await dstu.get(path);
  if (!latest.ok || !latest.value || !untouchedOnDisk(latest.value)) return { result: first, retried: false };
  const result = await dstu.setMetadata(path, metadata, updatedAtToVersionToken(latest.value.updatedAt ?? null));
  return { result, retried: true };
}

const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((tag, i) => tag === b[i]);

/**
 * 笔记编辑器骨架屏。
 * 模拟真实编辑器的标题 + 工具栏 + 正文行结构，并与 NotesCrepeEditor 的
 * 与编辑器可读内容列完全对齐，加载完成时内容原位淡入、无布局跳动
 * （此前的居中 spinner 会在编辑器挂载时产生整屏布局突变）。
 */
const NoteEditorSkeleton: React.FC<{ label: string }> = ({ label }) => (
  <div className="flex-1 min-h-0 overflow-hidden" role="status" aria-label={label}>
    {/* 📱 <768：真实编辑器头部为 44px（min-h-11），骨架同高避免加载完成时跳动 */}
    <div className="flex h-9 max-[767.98px]:h-11 items-center border-b border-border px-5 sm:px-12">
      <Skeleton className="h-7 w-7" />
      <div className="ml-auto flex gap-1">
        <Skeleton className="h-7 w-7" />
        <Skeleton className="h-7 w-7" />
        <Skeleton className="h-7 w-7" />
      </div>
    </div>
    <div className="notes-column pt-10 flex flex-col">
      {/* 标题行 */}
      <Skeleton className="h-9 w-1/2" />
      {/* 正文行 */}
      <div className="mt-10 flex flex-col gap-3">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-9/12" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  </div>
);

/**
 * 笔记内容视图
 * 
 * 直接使用 DSTU 协议获取和保存笔记数据，
 * 不再依赖 NotesProvider/NotesContext。
 */
const NoteContentView: React.FC<ContentViewProps> = ({
  node,
  onClose,
  onTitleChange,
  readOnly = false,
  isActive = false,
  focusOnActive = false,
  onSaveStateChange,
  hostWindowId,
  propertiesPanelDisabled = false,
  noteBreadcrumbs,
  onNoteBreadcrumbClick,
  suppressFloatingToc = false,
}) => {
  const { t } = useTranslation(['notes', 'common']);
  const focusOnActiveRef = useRef(focusOnActive);
  const isActiveRef = useRef(isActive);
  const readOnlyRef = useRef(readOnly);
  const onSaveStateChangeRef = useRef(onSaveStateChange);
  focusOnActiveRef.current = focusOnActive;
  isActiveRef.current = isActive;
  readOnlyRef.current = readOnly;
  onSaveStateChangeRef.current = onSaveStateChange;

  // Fallback path-derived breadcrumbs when rendered outside NotesWorkspaceApp (e.g. standalone Learning Hub)
  const resolvedBreadcrumbs = useMemo(() => {
    if (noteBreadcrumbs !== undefined) return noteBreadcrumbs;
    const rawSegments = node.path.split('/').filter(Boolean);
    if (rawSegments.length <= 1) return undefined;
    const folderSegments = rawSegments.slice(0, -1).filter((seg) => seg !== '__system__' && seg !== 'notes');
    if (folderSegments.length === 0) return undefined;
    let accum = '';
    return folderSegments.map((seg) => {
      accum += `/${seg}`;
      return { id: accum, title: seg, type: 'folder' as const };
    });
  }, [noteBreadcrumbs, node.path]);
  // N-1: 与 App shell 的 <768 断点对齐（useIsMobile 为 min-width:768 的精确取反）
  const contentHostRef = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(0);
  const prevContentWidthRef = useRef(0);
  const isViewportMobile = useIsMobile();
  // 「手机交互」只看真实移动视口；桌面窗口里的窄笔记栏（分栏/右侧栏）仍是桌面交互，
  // 只在布局上收窄——否则会拿到手机端的菜单项文案、全屏子页与返回键接管（窄栏下按钮图文挤压的根因）。
  const isSmallScreen = isViewportMobile;
  // 宽编辑面属性栏并排；窄编辑面（<900）属性栏改为右侧浮层抽屉，正文保持可编辑。
  const [rightPanelVisible, setRightPanelVisible] = useState(false);
  // 专注模式期间收起独立 NoteContentView 的右侧属性/大纲栏
  const fallbackFocusScopeId = useId();
  const effectiveFocusScopeId = hostWindowId ?? fallbackFocusScopeId;
  const focusModeOwnersRef = useRef<Set<string>>(new Set());
  const [focusModeActive, setFocusModeActive] = useState(false);
  useEffect(() => {
    focusModeOwnersRef.current = new Set();
    setFocusModeActive(false);
    return addTypedEventListener<NotesFocusModeEventDetail>('notes:focus-mode-changed', (detail) => {
      if (!detail || detail.scopeId !== effectiveFocusScopeId) return;
      const normalizedDetail: NotesFocusModeEventDetail = detail.ownerId?.trim()
        ? detail
        : { ...detail, ownerId: '__default__' };
      const next = updateFocusModeOwners(focusModeOwnersRef.current, normalizedDetail, effectiveFocusScopeId);
      focusModeOwnersRef.current = next;
      setFocusModeActive(next.size > 0);
    });
  }, [effectiveFocusScopeId]);
  // 移动端：上下文面板（大纲/标签）以 inline 子屏形式全屏呈现（移动端契约：禁用 Sheet/抽屉浮层）
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const propertiesOverlay = !propertiesPanelDisabled && !isSmallScreen && rightPanelVisible && !focusModeActive && contentWidth > 0 && contentWidth < 900;
  const propertiesReplaceEditor = !propertiesPanelDisabled && isSmallScreen && mobilePanelOpen;
  const editorInteractive = isActive && !propertiesReplaceEditor;

  // 移动端子屏打开时接管 Android 返回键：先关子屏，不退出笔记
  // （isActive 守卫：保活隐藏的笔记 tab 不注册，避免消费当前活跃视图的返回键）
  useEffect(() => {
    if (!isActive || !isSmallScreen || !mobilePanelOpen) return;
    return registerBackHandler(() => {
      setMobilePanelOpen(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isActive, isSmallScreen, mobilePanelOpen]);

  // 📱 小屏 learning-hub 承载：上下文子屏的标题/返回上移 App 级统一顶栏，
  // 页内不再自绘第二条返回行（同 QuestionBankExportDialog / QuestionHistoryView /
  // ImageCropDialog 的 subview chrome 通道）。返回箭头与上方系统返回键同语义。
  // 无宿主（桌面分栏 / workbench 窗口等无统一顶栏的承载）返回 false，保持自绘返回行。
  // 注意：通道只接管顶栏，不注册返回键——上面的 registerBackHandler 必须保留。
  const subviewChromeHosted = useMobileSubviewChrome(
    {
      title: t('notes:contextPanel.title'),
      onBack: () => setMobilePanelOpen(false),
    },
    isActive && isSmallScreen && mobilePanelOpen,
  );

  const toggleRightPanel = useCallback(() => {
    setRightPanelVisible((visible) => !visible);
  }, []);
  const notesChromeSlot = useNotesChromeSlot();

  const parentFolderId = useMemo(() => {
    const segments = (node.path || '').split('/').filter(Boolean);
    if (segments.length <= 1) return null;
    const candidate = segments[segments.length - 2];
    return candidate && candidate !== '_trash' ? candidate : null;
  }, [node.path]);

  // 经典壳与移动端（无 hostWindowId）：注册双链新建上下文，并直连 DSTU_OPEN_NOTE -> LearningHub 打开目标笔记，
  // 修复移动端 `< 768px` 下 workbenchActive 仍为 true 导致全局壳层忽略双链点击事件的问题。
  useEffect(() => {
    if (!isActive || hostWindowId) return undefined;
    return setWikilinkCreateContext({
      folderId: parentFolderId,
      onCreated: (createdNoteId) => {
        setMobilePanelOpen(false);
        requestLearningHubIntent('learningHubOpenNote', {
          noteId: createdNoteId,
          source: 'wikilink',
        });
      },
    });
  }, [hostWindowId, isActive, parentFolderId]);

  const navigateToResolvedWikilinkNote = useCallback((
    targetNoteId: string,
    source: string | undefined,
    heading?: string,
  ) => {
    if (!targetNoteId) return;
    if (heading) {
      publishNotesHeadingTarget({ noteId: targetNoteId, heading });
    }
    setMobilePanelOpen(false);
    requestLearningHubIntent('learningHubOpenNote', {
      noteId: targetNoteId,
      source: source ?? 'wikilink',
    });
  }, []);

  const handleOpenWikilinkNoteEvent = useCallback((event: Event) => {
    if (!isActive || hostWindowId) return;
    const detail = (event as CustomEvent<DstuOpenNoteDetail>).detail;
    if (!shouldWorkbenchHandleOpenNote(detail)) return;
    const rawId = detail.noteId.trim();
    const rawTarget = (detail.target ?? detail.noteId).trim();
    const cached = getWikilinkNotesCache();
    if (rawId.startsWith('note_') || cached.some((item) => item.id === rawId)) {
      navigateToResolvedWikilinkNote(rawId, detail.source, detail.heading);
      return;
    }
    const syncResolved = resolveWikilinkTarget(rawTarget);
    if (syncResolved.resolved && syncResolved.noteId) {
      navigateToResolvedWikilinkNote(syncResolved.noteId, detail.source, detail.heading);
      return;
    }
    void resolveWikilinkTargetWithRefresh(rawTarget).then((refreshed) => {
      navigateToResolvedWikilinkNote(refreshed.noteId ?? rawId, detail.source, detail.heading);
    });
  }, [hostWindowId, isActive, navigateToResolvedWikilinkNote]);

  useEventRegistry(
    isActive && !hostWindowId
      ? [{ target: 'window', type: 'DSTU_OPEN_NOTE', listener: handleOpenWikilinkNoteEvent }]
      : [],
    [handleOpenWikilinkNoteEvent, hostWindowId, isActive],
  );

  useEffect(() => {
    if (!isActive || hostWindowId) return undefined;
    const host = contentHostRef.current;
    if (!host) return undefined;
    const handleUnresolvedChipCapture = (event: Event) => {
      const targetEl = event.target instanceof Element
        ? event.target.closest<HTMLElement>('.crepe-wikilink[data-resolved="false"]')
        : null;
      if (!targetEl) return;
      if (targetEl.dataset.wikilinkRefreshBypass === '1') {
        delete targetEl.dataset.wikilinkRefreshBypass;
        return;
      }
      const rawAttr = (targetEl.getAttribute('data-target') || '').trim();
      if (!rawAttr) return;
      const hashIdx = rawAttr.indexOf('#');
      const noteTarget = (hashIdx >= 0 ? rawAttr.slice(0, hashIdx) : rawAttr).trim();
      const heading = hashIdx >= 0 ? rawAttr.slice(hashIdx + 1).trim() || undefined : undefined;
      if (!noteTarget) return;

      event.preventDefault();
      event.stopPropagation();
      void resolveWikilinkTargetWithRefresh(noteTarget).then((res) => {
        if (res.resolved && res.noteId) {
          navigateToResolvedWikilinkNote(res.noteId, 'wikilink', heading);
          return;
        }
        targetEl.dataset.wikilinkRefreshBypass = '1';
        targetEl.click();
      });
    };

    host.addEventListener('click', handleUnresolvedChipCapture, true);
    return () => {
      host.removeEventListener('click', handleUnresolvedChipCapture, true);
    };
  }, [hostWindowId, isActive, navigateToResolvedWikilinkNote]);

  // ========== 状态 ==========
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<VfsError | null>(null);
  useLayoutEffect(() => {
    const host = contentHostRef.current;
    if (!host) return;
    const applyMeasuredWidth = (measuredWidth: number) => {
      if (measuredWidth <= 0) return;
      const prevWidth = prevContentWidthRef.current;
      prevContentWidthRef.current = measuredWidth;
      setContentWidth(measuredWidth);
      if (prevWidth > 560 && measuredWidth <= 560) {
        setRightPanelVisible(false);
      }
    };
    applyMeasuredWidth(host.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect?.width;
      const nextWidth = typeof entryWidth === 'number' && entryWidth > 0 ? entryWidth : host.clientWidth;
      applyMeasuredWidth(nextWidth);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [isLoading]);
  
  // 笔记内容状态
  // 🔧 修复：使用 null 表示"未加载"，空字符串表示"已加载但内容为空"
  const [content, setContent] = useState<string | null>(null);
  const [markdownWindow, setMarkdownWindowState] = useState<MarkdownWindow | null>(null);
  const markdownWindowRef = useRef<MarkdownWindow | null>(null);
  const [initialLineWindow, setInitialLineWindow] = useState(DEFAULT_INITIAL_LINE_WINDOW);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  // ★ 并发守卫用 ref 而非 state：回调闭包里的 state 可能过期，
  // 也避免 handleRequestLoadMore 随 isLoadingMore 变化重建
  const isLoadingMoreRef = useRef(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const fullContentRef = useRef<string>('');
  // 每次窗口投影变化都推进 revision。保存发起后若又加载了更多内容，
  // 成功回流只能更新持久化基线，不能把编辑器窗口回退到旧快照。
  const markdownWindowRevisionRef = useRef(0);
  const setMarkdownWindow = useCallback((nextWindow: MarkdownWindow | null) => {
    markdownWindowRevisionRef.current += 1;
    markdownWindowRef.current = nextWindow;
    setMarkdownWindowState(nextWindow);
  }, []);
  // ★ R1 修复：记录 content 归属的笔记 ID。
  // SWR 切换笔记时旧内容会短暂保留，若直接传给编辑器会把旧笔记内容
  // 初始化进新笔记的草稿（数据污染）。归属不匹配时编辑器渲染 loading。
  const [contentNoteId, setContentNoteId] = useState<string | null>(null);
  const [title, setTitle] = useState<string>(node.name || '');
  const titleRef = useRef(title);
  titleRef.current = title;
  const [tags, setTags] = useState<string[]>((node.metadata?.tags as string[]) || []);
  const tagsRef = useRef(tags);
  tagsRef.current = tags;
  const editorApiRef = useRef<CrepeEditorApi | null>(null);
  
  // 🔧 追踪当前加载的笔记 ID，用于防止竞态条件
  const loadingNoteIdRef = React.useRef<string | null>(null);

  // ★ R3 修复：乐观锁基线。记录当前已知的笔记 updated_at（毫秒），
  // 保存时传给后端做冲突检测；watch 事件中用于区分自身保存与外部更新。
  const lastKnownUpdatedAtRef = useRef<number | null>(null);
  // ★ F8：基线的 state 镜像，供侧栏"更新时间"实时显示
  const [lastKnownUpdatedAt, setLastKnownUpdatedAt] = useState<number | null>(null);
  const updateKnownBaseline = useCallback((ms: number | null) => {
    lastKnownUpdatedAtRef.current = ms;
    setLastKnownUpdatedAt(ms);
  }, []);
  // ★ R3：当前已落盘的内容快照（用于冲突时判断外部是否真的改了内容）
  const persistedContentRef = useRef<string | null>(null);
  // 外部 watch 在本窗口 dirty / saving 时只记住新版本，绝不能提前推进
  // expectedUpdatedAt 基线，否则下一次自动保存会静默覆盖外部内容。
  const pendingExternalUpdatedAtRef = useRef<number | null>(null);
  // 维护模式保存拦截的提示节流（自动保存每 1.5s 触发一次，避免通知刷屏）
  const maintenanceWarnedAtRef = useRef(0);
  // ★ F9/R4：正在保存内容的笔记 ID。自身保存触发的 watch 事件无需整页刷新。
  // 按笔记 ID 记录（而非布尔值）：切换笔记时旧笔记的 unmount-flush 保存
  // 仍在途，不应压制新笔记的外部更新刷新。
  const savingContentNoteIdRef = useRef<string | null>(null);
  // 正在保存元数据（标题/标签）的按笔记计数守卫，防止自身 setMetadata 触发的 watch 回声误刷新编辑器
  const savingMetadataCountsRef = useRef<Map<string, number>>(new Map());
  const isSavingMetadataForNote = useCallback(
    (targetNoteId: string) => (savingMetadataCountsRef.current.get(targetNoteId) ?? 0) > 0,
    [],
  );
  const beginMetadataSave = useCallback((targetNoteId: string) => {
    const prev = savingMetadataCountsRef.current.get(targetNoteId) ?? 0;
    savingMetadataCountsRef.current.set(targetNoteId, prev + 1);
  }, []);
  const endMetadataSave = useCallback((targetNoteId: string) => {
    const prev = savingMetadataCountsRef.current.get(targetNoteId) ?? 0;
    if (prev <= 1) {
      savingMetadataCountsRef.current.delete(targetNoteId);
    } else {
      savingMetadataCountsRef.current.set(targetNoteId, prev - 1);
    }
  }, []);

  const noteId = node.id;
  const renderedNoteIdRef = useRef(noteId);
  renderedNoteIdRef.current = noteId;

  // ========== 加载笔记内容（提取为可复用函数，支持重试） ==========
  const loadNoteContent = useCallback(async () => {
    // 🔧 修复：记录当前加载的笔记 ID
    const currentNoteId = node.id;
    loadingNoteIdRef.current = currentNoteId;
    
    setIsLoading(true);
    setError(null);
    // ★ 优化体验：不再粗暴地 setContent(null)，保留旧内容（Stale-While-Revalidate），
    // 配合顶部的透明 Loading 指示器，实现无缝切换

    // ★ R3：设置读取可并行；node/content 必须由 OCC-safe helper 顺序读取。
    let nodeResult: Awaited<ReturnType<typeof dstu.get>>;
    let result: Awaited<ReturnType<typeof dstu.getContent>>;
    let settingValue: number;
    try {
      const [snapshot, loadedSettingValue] = await Promise.all([
        readOccSafeNoteSnapshot(node.path),
        loadInitialLineWindowSetting(),
      ]);
      nodeResult = snapshot.nodeResult;
      result = snapshot.contentResult;
      settingValue = loadedSettingValue;
    } catch (unexpected) {
      // dstu API 均为 Result 语义、正常不抛异常；此处兜底防止
      // 意外 throw 让 isLoading 永远卡住（无重试入口的死加载态）
      if (loadingNoteIdRef.current !== currentNoteId) return;
      setError(toVfsError(unexpected, i18n.t('backend_errors:note_content.load_note_failed', { defaultValue: '加载笔记内容失败' })));
      setIsLoading(false);
      return;
    }

    // 🔧 修复：检查是否仍在加载同一笔记（防止竞态条件）
    if (loadingNoteIdRef.current !== currentNoteId) {
      return;
    }

    if (!result.ok) {
      console.error('[NoteContentView] ❌ 加载笔记内容失败:', result.error);
      if (result.error.code !== VfsErrorCode.NOT_FOUND) {
        reportError(result.error, i18n.t('backend_errors:note_content.load_note_action', { defaultValue: '加载笔记内容' }));
      }
      setError(result.error);
      setIsLoading(false);
      return;
    }

    const contentStr = typeof result.value === 'string' ? result.value : '';
    const freshNode = nodeResult.ok ? nodeResult.value : null;
    const nextWindow = projectMarkdownWindow(contentStr, settingValue);

    fullContentRef.current = contentStr;
    setContent(contentStr);
    setContentNoteId(currentNoteId);
    setInitialLineWindow(settingValue);
    setMarkdownWindow(nextWindow);
    isLoadingMoreRef.current = false;
    setIsLoadingMore(false);
    setLoadMoreError(null);
    persistedContentRef.current = contentStr;
    pendingExternalUpdatedAtRef.current = null;
    updateKnownBaseline(freshNode?.updatedAt ?? node.updatedAt ?? null);
    setTitle(freshNode?.name ?? node.name ?? '');
    // 重新加载时同步最新的 tags（node 可能已更新）
    setTags(((freshNode?.metadata?.tags ?? node.metadata?.tags) as string[]) || []);
    setIsLoading(false);
  }, [node.id, node.path, node.name, node.updatedAt, node.metadata?.tags, setMarkdownWindow, updateKnownBaseline]);

  const loadNoteContentRef = useRef(loadNoteContent);
  loadNoteContentRef.current = loadNoteContent;

  useEffect(() => {
    // ★ R4：切换笔记时立即用目标节点的元数据填充侧栏（标题/标签/时间基线），
    // 避免加载期间侧栏短暂显示上一篇笔记的元数据（跨笔记信息串扰）。
    // 加载完成后 loadNoteContent 会用磁盘上的新鲜值覆盖。
    setTitle(node.name || '');
    setTags((node.metadata?.tags as string[]) || []);
    pendingExternalUpdatedAtRef.current = null;
    updateKnownBaseline(node.updatedAt ?? null);
    void loadNoteContent();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]); // 只依赖 node.id，避免对象引用变化导致无限循环

  // ========== 外部更新刷新（R3） ==========
  // 从磁盘重新拉取最新内容并通知编辑器原位刷新（不重挂载）。
  // forceApply=true：强制覆盖编辑器（冲突解决，外部版本胜出）；
  // forceApply=false：仅在编辑器无未保存修改时应用（watch 静默同步）。
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const refreshFromDisk = useCallback(async (forceApply: boolean, requireSuccess = false) => {
    const currentNoteId = node.id;
    const { nodeResult, contentResult } = await readOccSafeNoteSnapshot(node.path);
    // 防竞态：期间切换了笔记则放弃
    if (loadingNoteIdRef.current !== null && loadingNoteIdRef.current !== currentNoteId) {
      if (requireSuccess) throw new Error(i18n.t('backend_errors:note_content.refresh_after_note_switch', { defaultValue: '笔记已切换，无法刷新原编辑器。' }));
      return;
    }
    const diskUpdatedAt = nodeResult.ok && nodeResult.value
      ? (nodeResult.value.updatedAt ?? null)
      : null;
    // 请求发起时可能还是 clean，但 I/O 返回前用户已经开始输入。此时整次
    // 刷新都必须放弃，包括 metadata/baseline/full-content refs。
    if (
      !forceApply &&
      (
        savingContentNoteIdRef.current === currentNoteId ||
        isSavingMetadataForNote(currentNoteId) ||
        isContentDirty('note', currentNoteId)
      )
    ) {
      if (diskUpdatedAt !== null) {
        pendingExternalUpdatedAtRef.current = Math.max(
          pendingExternalUpdatedAtRef.current ?? 0,
          diskUpdatedAt,
        );
      }
      return;
    }
    if (requireSuccess && (!nodeResult.ok || !nodeResult.value || !contentResult.ok)) {
      throw new Error(i18n.t('backend_errors:note_content.refresh_after_commit_failed', { defaultValue: '笔记更新已提交，但刷新失败；请重试刷新后继续编辑。' }));
    }
    if (!contentResult.ok) {
      if (diskUpdatedAt !== null) {
        pendingExternalUpdatedAtRef.current = Math.max(
          pendingExternalUpdatedAtRef.current ?? 0,
          diskUpdatedAt,
        );
      }
      return;
    }
    if (nodeResult.ok && nodeResult.value) {
      updateKnownBaseline(nodeResult.value.updatedAt ?? lastKnownUpdatedAtRef.current);
      setTitle(nodeResult.value.name || '');
      setTags((nodeResult.value.metadata?.tags as string[]) || []);
      onTitleChangeRef.current?.(nodeResult.value.name || '');
    }
    const latest = typeof contentResult.value === 'string' ? contentResult.value : '';
    const nextWindow = projectMarkdownWindow(latest, initialLineWindow);
    fullContentRef.current = latest;
    setContent(latest);
    setContentNoteId(currentNoteId);
    setMarkdownWindow(nextWindow);
    persistedContentRef.current = latest;
    pendingExternalUpdatedAtRef.current = null;
    // 通知编辑器原位刷新（由 NotesCrepeEditor 监听，带脏检查）
    window.dispatchEvent(new CustomEvent('notes:external-updated', {
      detail: { noteId: currentNoteId, content: nextWindow.loadedMarkdown, force: forceApply, windowId: hostWindowId },
    }));
  }, [hostWindowId, initialLineWindow, isSavingMetadataForNote, node.id, node.path, setMarkdownWindow, updateKnownBaseline]);

  const refreshFromDiskRef = useRef(refreshFromDisk);
  refreshFromDiskRef.current = refreshFromDisk;

  // ★ R3：监听 DSTU watch 事件，外部更新（其他面板/AI 工具/同步）时自动刷新
  useEffect(() => {
    const currentNoteId = node.id;
    const currentNotePath = node.path;
    const unwatch = dstu.watch('*', (event) => {
      // ★ R4：当前笔记被外部删除时立即切换到"不存在"错误态。
      // 之前用户可继续编辑幽灵笔记，直到自动保存反复失败才有噪音提示。
      if (
        (event.type === 'deleted' || event.type === 'purged') &&
        (
          event.node?.id === currentNoteId ||
          event.path === currentNotePath ||
          normalizeResourceInstanceKey(event.path) === currentNoteId
        )
      ) {
        if (isContentDirty('note', currentNoteId)) {
          showGlobalNotification(
            'warning',
            i18n.t(
              'backend_errors:note_content.deleted_with_unsaved_changes',
              { defaultValue: '资源已被删除；窗口保留未保存内容，请复制内容后再关闭。' },
            ),
          );
          return;
        }
        setError(new VfsError(VfsErrorCode.NOT_FOUND, 'Note was deleted externally', true, { noteId: currentNoteId }));
        return;
      }
      // 从回收站恢复：自动走出错误态，重新加载（免去用户手动点重试）
      if (
        event.type === 'restored' &&
        (event.node?.id === currentNoteId || event.path === currentNotePath)
      ) {
        void loadNoteContentRef.current();
        return;
      }
      if (event.type !== 'updated' || !event.node) return;
      if (event.node.id !== currentNoteId) return;
      const known = lastKnownUpdatedAtRef.current ?? 0;
      const incoming = event.node.updatedAt ?? 0;
      // 等于/早于已知基线的事件来自自身保存或重复派发，忽略
      if (incoming <= known) return;
      // ★ F9：当前笔记自身保存进行中时跳过刷新。
      // 事件若来自自身保存（emit 先于 invoke 返回），applySuccess 会完成基线同步；
      // 若来自真正的外部更新，进行中的保存会被乐观锁拒绝并走冲突刷新流程。
      // R4：按笔记 ID 比较——旧笔记的在途保存不应压制新笔记的刷新。
      if (
        savingContentNoteIdRef.current === currentNoteId ||
        isSavingMetadataForNote(currentNoteId) ||
        isContentDirty('note', currentNoteId)
      ) {
        pendingExternalUpdatedAtRef.current = Math.max(
          pendingExternalUpdatedAtRef.current ?? 0,
          incoming,
        );
        return;
      }
      void refreshFromDiskRef.current(false);
    });
    return unwatch;
  }, [isSavingMetadataForNote, node.id, node.path, t, updateKnownBaseline]);

  const handleRequestLoadMore = useCallback(async (
    currentMarkdown: string,
  ): Promise<MarkdownLoadMoreResult | null> => {
    // 内容未加载时 markdownWindowRef 必为 null，无需再检查 content state
    const currentWindow = markdownWindowRef.current;
    if (!currentWindow || !currentWindow.hasMore || isLoadingMoreRef.current) {
      return null;
    }

    setLoadMoreError(null);
    isLoadingMoreRef.current = true;
    setIsLoadingMore(true);
    try {
      const result = expandMarkdownWindow(
        fullContentRef.current,
        currentMarkdown,
        currentWindow.loadedLineCount,
        getLoadMoreLineChunk(initialLineWindow),
      );
      setMarkdownWindow(result);
      return result;
    } catch (err) {
      console.error('[NoteContentView] Failed to load more markdown lines:', err);
      setLoadMoreError(t('notes:editor.windowing.load_more_failed'));
      return null;
    } finally {
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
    }
  }, [initialLineWindow, setMarkdownWindow, t]);

  // ========== 保存回调 ==========
  // 内容保存
  const handleSave = useCallback(async (newContent: string) => {
    if (readOnly) return;
    // S-003: 维护模式拦截，防止 Learning Hub 入口绕过写入。
    // ★ R4：必须 throw（且不可重试）而非静默 return——否则编辑器会把
    // 未写入的内容标记为"已保存"，beforeunload 不再拦截，内容可能丢失。
    if (useSystemStatusStore.getState().maintenanceMode) {
      const msg = t('common:maintenance.blocked_note_save');
      const now = Date.now();
      if (now - maintenanceWarnedAtRef.current > 10_000) {
        maintenanceWarnedAtRef.current = now;
        showGlobalNotification('warning', msg);
      }
      const blocked = new Error(msg);
      (blocked as Error & { isNonRetryable?: boolean }).isNonRetryable = true;
      throw blocked;
    }
    // ★ R4：调用时点快照。切换笔记时编辑器 unmount-flush 会让本次保存
    // 与新笔记的加载并发，await 之后的共享 ref（persistedContentRef 等）
    // 可能已归属新笔记，必须使用保存发起时的快照做冲突判断。
    const savedNoteId = node.id;
    const persistedSnapshot = persistedContentRef.current;
    // 视图状态是否仍归属本次保存的笔记（快速切换后禁止回写视图）
    const isViewStillCurrent = () => loadingNoteIdRef.current === savedNoteId;
    // ★ R3：携带乐观锁基线，防止静默覆盖其他位置的更新
    const currentWindow = markdownWindowRef.current;
    const currentWindowRevision = markdownWindowRevisionRef.current;
    const fullContentSnapshot = fullContentRef.current;
    const saveContent = currentWindow
      ? composeWindowedSave(newContent, fullContentSnapshot, currentWindow.loadedLineCount, currentWindow.hasMore)
      : newContent;
    const applySuccess = (updatedAt?: number) => {
      // ★ R4：磁盘写入已成功；但若用户已切换笔记，绝不能把旧笔记内容
      // 回写进当前视图（会顶掉新笔记的 content/window/基线，编辑器卡骨架屏）
      if (!isViewStillCurrent()) return;
      fullContentRef.current = saveContent;
      setContent(saveContent);
      setContentNoteId(savedNoteId);
      persistedContentRef.current = saveContent;
      if (currentWindow) {
        if (markdownWindowRevisionRef.current !== currentWindowRevision) {
          const liveWindow = markdownWindowRef.current;
          if (liveWindow) {
            const editorMarkdown = editorApiRef.current?.getMarkdown();
            // load-more 已更新 parent ref、但编辑器可能尚未应用返回值；这种
            // 极短窗口内旧 editor markdown 等于保存入参，应采用新投影。
            const liveMarkdown = editorMarkdown && (
              editorMarkdown !== newContent || liveWindow.loadedMarkdown === newContent
            )
              ? editorMarkdown
              : liveWindow.loadedMarkdown;
            const totalLineCount = getMarkdownLineCount(saveContent);
            const previousTotalLineCount = getMarkdownLineCount(fullContentSnapshot);
            const hiddenSuffixLineCount = liveWindow.hasMore
              ? Math.max(0, previousTotalLineCount - liveWindow.loadedLineCount)
              : 0;
            const loadedLineCount = Math.max(0, totalLineCount - hiddenSuffixLineCount);
            setMarkdownWindow({
              loadedMarkdown: liveMarkdown,
              loadedLineCount,
              totalLineCount,
              hasMore: hiddenSuffixLineCount > 0,
            });
          }
        } else if (currentWindow.hasMore) {
          const loadedLineCount = getMarkdownLineCount(newContent);
          const totalLineCount = getMarkdownLineCount(saveContent);
          setMarkdownWindow({
            loadedMarkdown: newContent,
            loadedLineCount,
            totalLineCount,
            hasMore: loadedLineCount < totalLineCount,
          });
        } else {
          const totalLineCount = getMarkdownLineCount(saveContent);
          setMarkdownWindow({
            loadedMarkdown: saveContent,
            loadedLineCount: totalLineCount,
            totalLineCount,
            hasMore: false,
          });
        }
      }
      updateKnownBaseline(updatedAt ?? lastKnownUpdatedAtRef.current);
      if (
        updatedAt !== undefined &&
        (pendingExternalUpdatedAtRef.current ?? 0) <= updatedAt
      ) {
        pendingExternalUpdatedAtRef.current = null;
      }
    };

    const writeContent = async (expectedUpdatedAtMs: number | undefined): Promise<Result<{ updatedAt: number | undefined }>> => {
      if (noteNeedsColumnsWriter(savedNoteId)) {
        try {
          const saved = await invoke<{ updated_at: string }>('notes_update', { note: {
            id: savedNoteId, content_md: saveContent,
            expected_updated_at: updatedAtToVersionToken(expectedUpdatedAtMs), capabilities: ['ds-columns-v1'],
          } });
          return { ok: true, value: { updatedAt: new Date(saved.updated_at).getTime() } };
        } catch (error) {
          return { ok: false, error: toVfsError(error) };
        }
      }
      return dstu.update(node.path, saveContent, node.type, { expectedUpdatedAtMs });
    };
    savingContentNoteIdRef.current = savedNoteId;
    try {
      let result = await writeContent(lastKnownUpdatedAtRef.current ?? undefined);
      if (result.ok) {
        applySuccess(result.value.updatedAt);
        return;
      }

      let latestStr: string | null = null;
      if (result.error.code === VfsErrorCode.CONFLICT) {
        // 冲突：先判断磁盘内容是否真的变化。
        // 标题/标签更新（setMetadata）也会推进 updated_at，但内容基线未变，
        // 此时以最新基线重试最多 3 次，避免并发元数据写回误判为正文冲突。
        const MAX_METADATA_OCC_RETRIES = 3;
        for (let attempt = 0; attempt < MAX_METADATA_OCC_RETRIES; attempt += 1) {
          const {
            nodeResult: latestNode,
            contentResult: latestContent,
          } = await readOccSafeNoteSnapshot(node.path);
          latestStr = latestContent.ok && typeof latestContent.value === 'string'
            ? latestContent.value
            : null;

          if (
            !latestNode.ok ||
            !latestNode.value ||
            latestStr === null ||
            // ★ R4：与保存发起时的快照比较（await 后共享 ref 可能已归属新笔记）
            latestStr !== persistedSnapshot
          ) {
            break;
          }

          const nextExpectedUpdatedAt = latestNode.value.updatedAt ?? lastKnownUpdatedAtRef.current ?? undefined;
          if (isViewStillCurrent()) {
            updateKnownBaseline(latestNode.value.updatedAt ?? lastKnownUpdatedAtRef.current);
            setTitle(latestNode.value.name || '');
            setTags((latestNode.value.metadata?.tags as string[]) || []);
          }
          result = await writeContent(nextExpectedUpdatedAt);
          if (result.ok) {
            applySuccess(result.value.updatedAt);
            return;
          }
          if (result.error.code !== VfsErrorCode.CONFLICT) {
            break;
          }
        }
      }

      if (result.error.code === VfsErrorCode.CONFLICT) {
        // 真实内容冲突：外部已写入更新版本。以外部版本为准刷新编辑器，
        // 但用户版本不丢弃——通知中提供"恢复我的版本"动作。
        console.warn('[NoteContentView] 保存冲突，刷新为最新版本:', result.error);
        const conflictNoteId = savedNoteId;
        const conflictNotePath = node.path;
        const userVersionFull = saveContent;
        const restoreMine = () => {
          if (isViewStillCurrent()) {
            // 把用户版本写回编辑器（force 路径会同步草稿基线），
            // 并显式入队保存：以已刷新的乐观锁基线覆盖外部版本。
            const userWindow = projectMarkdownWindow(userVersionFull, initialLineWindow);
            fullContentRef.current = userVersionFull;
            setContent(userVersionFull);
            setContentNoteId(conflictNoteId);
            setMarkdownWindow(userWindow);
            persistedContentRef.current = userVersionFull;
            window.dispatchEvent(new CustomEvent('notes:external-updated', {
              detail: { noteId: conflictNoteId, content: userWindow.loadedMarkdown, force: true, windowId: hostWindowId },
            }));
            window.dispatchEvent(new CustomEvent('notes:request-save', {
              detail: { noteId: conflictNoteId, content: userWindow.loadedMarkdown, windowId: hostWindowId },
            }));
            return;
          }
          // 用户已切换到其他笔记时，直接以磁盘最新基线恢复原路径。
          void (async () => {
            const latest = await dstu.get(conflictNotePath);
            const expected = latest.ok && latest.value ? latest.value.updatedAt : undefined;
            const restore = await writeContent(expected ?? undefined);
            if (restore.ok) showGlobalNotification('success', t('notes:actions.save_success'));
            else showGlobalNotification('error', restore.error.toUserMessage());
          })();
        };
        // serverContent：可选新增字段（向后兼容——旧监听方忽略即可）。
        // 上方 OCC 快照刚读到的磁盘最新内容即远端胜出版本，随事件带给
        // 编辑器冲突横幅的「对比」直接展示；读取失败时缺省，监听方降级自行拉取。
        window.dispatchEvent(new CustomEvent('notes:content-conflict', {
          detail: { noteId: conflictNoteId, restoreMine, serverContent: latestStr ?? undefined },
        }));
        showGlobalNotification(
          'warning',
          t('notes:editor.conflict_refreshed'),
          undefined,
          {
            action: {
              label: t('notes:editor.conflict_restore_mine'),
              onClick: restoreMine,
            },
          }
        );
        await refreshFromDisk(true);
        const conflictError = new Error(result.error.toUserMessage());
        (conflictError as Error & { isNoteConflict?: boolean }).isNoteConflict = true;
        throw conflictError;
      }

      console.error('[NoteContentView] ❌ 保存笔记失败:', result.error);
      reportError(result.error, i18n.t('backend_errors:note_content.save_note_action', { defaultValue: '保存笔记' }));
      throw new Error(result.error.toUserMessage());
    } finally {
      // 并发保存（强制保存 + 自动保存）时避免误清对方的标志
      if (savingContentNoteIdRef.current === savedNoteId) {
        savingContentNoteIdRef.current = null;
      }
    }
  }, [hostWindowId, initialLineWindow, node.id, node.path, node.type, readOnly, t, refreshFromDisk, setMarkdownWindow, updateKnownBaseline]);

  // 标题变更
  const handleTitleChange = useCallback(async (newTitle: string) => {
    if (readOnly) return;
    // S-003: 维护模式拦截。
    // ★ R4：throw 让 NotesEditorHeader 回滚输入框——静默 return 会让
    // 界面一直显示一个从未持久化的标题。
    if (useSystemStatusStore.getState().maintenanceMode) {
      const msg = t('common:maintenance.blocked_note_save');
      showGlobalNotification('warning', msg);
      throw new Error(msg);
    }
    const savedNoteId = node.id;
    const previousTitle = titleRef.current;
    // C14：重命名前快照标题表（含本篇旧标题），供 [[旧标题]] 解析消歧
    const knownNotes = getWikilinkNotesCache().map((entry) => ({ id: entry.id, title: entry.title }));
    beginMetadataSave(savedNoteId);
    try {
      const { result, retried } = await setNoteMetadataWithOcc(
        node.path,
        { title: newTitle },
        lastKnownUpdatedAtRef.current,
        (latest) => (latest.name || '') === (previousTitle || ''),
      );
      if (!result.ok) {
        console.error('[NoteContentView] Failed to update title:', result.error);
        reportError(result.error, i18n.t('backend_errors:note_content.update_title_action', { defaultValue: '更新标题' }));
        throw new Error(result.error.toUserMessage());
      }
      // ★ R4：await 期间可能已切换笔记，禁止把旧笔记标题回写进当前视图
      if (loadingNoteIdRef.current !== savedNoteId) return;
      setTitle(newTitle);
      // C13：未发生重试时直接推进基线；发生 OCC 重试时仅在磁盘正文未发生外部变更时才推进基线，
      // 既防止自触发标题连击导致后续正文保存冲突，也绝不吞掉别处并发写入的正文冲突。
      const refreshed = await dstu.get(node.path);
      if (refreshed.ok && loadingNoteIdRef.current === savedNoteId) {
        let safeToAdvanceBaseline = !retried;
        if (retried) {
          const latestBody = await dstu.getContent(node.path);
          safeToAdvanceBaseline = latestBody.ok
            && typeof latestBody.value === 'string'
            && latestBody.value === persistedContentRef.current;
        }
        if (safeToAdvanceBaseline && loadingNoteIdRef.current === savedNoteId) {
          updateKnownBaseline(refreshed.value.updatedAt ?? null);
        }
      }
    } finally {
      endMetadataSave(savedNoteId);
    }
    // 通知父级面板标题已更新
    onTitleChange?.(newTitle);
    // C14：正文标题改名与文件树改名走同一双链维护路径（此前标题入口完全不做回写）
    const trimmedPrevious = previousTitle?.trim();
    if (trimmedPrevious && trimmedPrevious !== newTitle) {
      void syncWikiLinksAfterNoteRename({
        noteId: savedNoteId,
        oldTitle: trimmedPrevious,
        newTitle,
        knownNotes,
      }).then((summary) => {
        if (summary.scanFailed) {
          showGlobalNotification('warning', t('notes:renameSync.scanFailed', {
            defaultValue: '标题已更新，但未能扫描引用来源，双链可能未同步，请手动检查。',
          }));
          return;
        }
        if (summary.updatedSources > 0) {
          showGlobalNotification('success', t('notes:renameSync.updated', {
            defaultValue: '已同步更新 {{count}} 篇笔记中的双链',
            count: summary.updatedSources,
          }));
        }
        if (summary.skippedDirtySources > 0 || summary.failedSources > 0 || summary.truncated) {
          showGlobalNotification('warning', t('notes:renameSync.incomplete', {
            defaultValue: '部分笔记中的双链未同步（有未保存修改、写回失败或超出单批上限），请手动检查。',
          }));
        }
      });
    }
  }, [node.id, node.path, readOnly, onTitleChange, t, updateKnownBaseline, beginMetadataSave, endMetadataSave]);

  // 标签变更
  const handleTagsChange = useCallback(async (newTags: string[]) => {
    if (readOnly) return;
    const savedNoteId = node.id;
    const previousTags = tagsRef.current;
    const mergedTags = preserveSystemNoteTags(previousTags, newTags);
    beginMetadataSave(savedNoteId);
    try {
      const { result, retried } = await setNoteMetadataWithOcc(
        node.path,
        { tags: mergedTags },
        lastKnownUpdatedAtRef.current,
        (latest) => sameTags((latest.metadata?.tags as string[] | undefined) ?? [], previousTags),
      );
      if (!result.ok) {
        console.error('[NoteContentView] Failed to update tags:', result.error);
        reportError(result.error, i18n.t('backend_errors:note_content.update_tags_action', { defaultValue: '更新标签' }));
        throw new Error(result.error.toUserMessage());
      }
      if (loadingNoteIdRef.current !== savedNoteId) return;
      setTags(mergedTags);
      const refreshed = await dstu.get(node.path);
      if (refreshed.ok && loadingNoteIdRef.current === savedNoteId) {
        let safeToAdvanceBaseline = !retried;
        if (retried) {
          const latestBody = await dstu.getContent(node.path);
          safeToAdvanceBaseline = latestBody.ok
            && typeof latestBody.value === 'string'
            && latestBody.value === persistedContentRef.current;
        }
        if (safeToAdvanceBaseline && loadingNoteIdRef.current === savedNoteId) {
          updateKnownBaseline(refreshed.value.updatedAt ?? null);
        }
      }
    } finally {
      endMetadataSave(savedNoteId);
    }
  }, [node.id, node.path, readOnly, updateKnownBaseline, beginMetadataSave, endMetadataSave]);

  const isFocusAlreadyInsideHost = useCallback(() => {
    if (typeof document === 'undefined') return false;
    const active = document.activeElement;
    const host = contentHostRef.current;
    return Boolean(active && active !== document.body && active !== host && host?.contains(active));
  }, []);

  // ★ 关键修复：onEditorReady 必须是稳定引用。
  // NotesCrepeEditor 在该 prop 变化时会先执行 cleanup 调用 onEditorReady(null)，
  // 之前的内联箭头函数导致每次重渲染（含每次自动保存回流 setContent）
  // 都把 editorApiRef 清空，Ctrl+S 强制保存与插入类命令随即静默失效。
  const handleEditorReady = useCallback((api: CrepeEditorApi | null) => {
    editorApiRef.current = api;
    // 可写的空白笔记由 NotesEditorHeader 在正文就绪后自动聚焦标题；这里先聚焦正文，标题会看到正文已有焦点而放弃。
    // RUST-FIX(RF-W09-new-note-title-focus-yield): the Tauri frontend focused the body here unconditionally
    const titleTakesFocus = !readOnlyRef.current && !fullContentRef.current.trim();
    if (api && focusOnActiveRef.current && isActiveRef.current && !titleTakesFocus) {
      window.requestAnimationFrame(() => {
        if (!isFocusAlreadyInsideHost()) api.focus();
      });
    }
  }, [isFocusAlreadyInsideHost]);

  useEffect(() => {
    if (!focusOnActive || !isActive) return;
    const editor = editorApiRef.current;
    if (editor) {
      window.requestAnimationFrame(() => {
        if (!isFocusAlreadyInsideHost()) editor.focus();
      });
    }
  }, [focusOnActive, isActive, node.id, isFocusAlreadyInsideHost]);

  // Share full-document operations with toolbar, AI edits and the noteDriver registry.
  const extendEditorApi = useCallback((api: CrepeEditorApi): CrepeEditorApi => {
      const assertCurrentNote = () => {
        if (renderedNoteIdRef.current !== node.id || loadingNoteIdRef.current !== node.id) {
          throw new Error(i18n.t('backend_errors:note_content.stale_editor_write_rejected', { defaultValue: '笔记实例已切换，拒绝写入过期编辑器' }));
        }
      };
      const getLiveFullMarkdown = () => {
        assertCurrentNote();
        const visible = api.getMarkdown();
        const currentWindow = markdownWindowRef.current;
        return currentWindow
          ? composeWindowedSave(
              visible,
              fullContentRef.current,
              currentWindow.loadedLineCount,
              currentWindow.hasMore,
            )
          : visible;
      };
      const acrApi: FullDocumentViewHost = {
        ...api,
        getStorageUpdatedAt: () => updatedAtToVersionToken(lastKnownUpdatedAtRef.current) ?? undefined,
        refreshDocumentFromDisk: () => refreshFromDiskRef.current(true, true),
        acceptFullDocumentView: (markdown) => {
          assertCurrentNote();
          fullContentRef.current = markdown;
          const lines = getMarkdownLineCount(markdown);
          setMarkdownWindow({ loadedMarkdown: markdown, loadedLineCount: lines, totalLineCount: lines, hasMore: false });
          setContent(markdown);
        },
        getFullMarkdown: getLiveFullMarkdown,
        isDocumentWindowed: () => markdownWindowRef.current?.hasMore === true,
        replaceFullMarkdown: async (markdown, options) => {
          assertCurrentNote();
          if (api.isReadonly()) {
            throw new Error(i18n.t('backend_errors:note_content.editor_readonly', { defaultValue: '笔记编辑器为只读状态' }));
          }

          // Snapshot the LIVE draft before changing either the editor or its projection.
          // loadedMarkdown is a saved/projected value and may omit the last unsaved edits.
          const owner = editorApiRef.current;
          const previousDocument = owner?.getFullDocument?.();
          if (options.baseline && previousDocument) {
            assertFullDocumentBaseline(previousDocument, options.baseline);
          }
          const previousFull = previousDocument?.markdown ?? getLiveFullMarkdown();
          const previousVisible = api.getMarkdown();
          if (previousFull !== options.expectedMarkdown) {
            throw new Error(i18n.t('backend_errors:note_content.full_write_occ_failed', { defaultValue: '笔记正文已变化，全文写入 OCC 校验失败' }));
          }
          assertNoteContentSize(markdown);
          // A legal serializer rewrite is expected; dropped AST content is rejected by preflight.
          markdown = api.normalizeMarkdown?.(markdown) ?? markdown;
          assertNoteContentSize(markdown);
          if (!api.flushPendingSave) {
            throw new Error(i18n.t('backend_errors:note_content.flush_capability_missing', { defaultValue: '编辑器未提供持久化确认能力' }));
          }

          const previousWindow = markdownWindowRef.current;
          const lineCount = getMarkdownLineCount(markdown);
          const fullWindow: MarkdownWindow = {
            loadedMarkdown: markdown,
            loadedLineCount: lineCount,
            totalLineCount: lineCount,
            hasMore: false,
          };

          // Make the editor and save composer operate on the same complete document.
          // Keeping the full document loaded after an ACR mutation is intentional: re-windowing
          // immediately would enqueue a prefix-only onChange before the persisted baseline settles.
          fullContentRef.current = markdown;
          setContent(markdown);
          setContentNoteId(node.id);
          setMarkdownWindow(fullWindow);

          try {
            if (!api.setMarkdown(markdown) || api.getMarkdown() !== markdown) {
              throw new Error(i18n.t('backend_errors:note_content.full_replace_not_confirmed', { defaultValue: '编辑器未确认全文替换' }));
            }
          } catch (error) {
            // This rollback is synchronous: only the attempted parser transaction has run.
            // Storage failures below retain the candidate via the shared host recovery flow.
            assertCurrentNote();
            if (editorApiRef.current === owner) {
              fullContentRef.current = previousFull;
              setContent(previousFull);
              const totalLineCount = getMarkdownLineCount(previousFull);
              setMarkdownWindow({
                loadedMarkdown: previousVisible,
                loadedLineCount: getMarkdownLineCount(previousVisible),
                totalLineCount,
                hasMore: previousWindow?.hasMore ?? false,
              });
              api.setMarkdown(previousVisible);
            }
            throw error;
          }

          await api.flushPendingSave();
          assertCurrentNote();
          if (persistedContentRef.current !== markdown) {
            throw new Error(i18n.t('backend_errors:note_content.full_replace_persist_failed', { defaultValue: '笔记全文替换未通过持久化验证' }));
          }
          return true;
        },
      };
      return acrApi;
  }, [node.id, setMarkdownWindow]);

  const handleEditorApiReady = useCallback((api: CrepeEditorApi | null, previousApi?: CrepeEditorApi) => {
    if (api) {
      registerNoteEditor(node.id, api, hostWindowId);
    } else {
      if (previousApi && editorApiRef.current === previousApi) editorApiRef.current = null;
      if (previousApi) unregisterNoteEditor(node.id, previousApi, hostWindowId);
    }
  }, [hostWindowId, node.id]);

  // 「保存并关闭」挂点：把编辑器现有 flushPendingSave（自动保存队列冲刷）接到
  // contentDirtyRegistry；不新增保存路径、不动 OCC/保存队列。flush 后若仍 dirty
  //（保存被拒/失败，或标题等其他编辑面未落盘——flush 只覆盖正文），
  // 则抛错让 saveContentNow 报失败、窗口保持打开（fail-closed，不静默丢数据）。
  useEffect(() => {
    const noteKey = node.id;
    return registerContentSaveHandler('note', noteKey, async () => {
      const editor = editorApiRef.current;
      if (!editor?.flushPendingSave) {
        throw new Error('[NoteContentView] editor flush capability unavailable');
      }
      await editor.flushPendingSave();
      if (isContentDirty('note', noteKey)) {
        throw new Error('[NoteContentView] note still dirty after flush');
      }
    });
  }, [node.id]);

  const handleRetryLoadMore = useCallback(() => {
    setLoadMoreError(null);
  }, []);

  // 稳定 windowingState 引用，避免每次渲染生成新对象导致编辑器内
  // 滚动回调链（handleWindowScroll 等）无谓重建
  const editorWindowingState = useMemo(
    () => (markdownWindow ? {
      enabled: true,
      loadedLineCount: markdownWindow.loadedLineCount,
      totalLineCount: markdownWindow.totalLineCount,
      hasMore: markdownWindow.hasMore,
      isLoadingMore,
      loadMoreError,
    } : undefined),
    [markdownWindow, isLoadingMore, loadMoreError],
  );

  useCommandEvents(
    {
      [COMMAND_EVENTS.NOTES_FORCE_SAVE]: () => {
        if (!isActive || readOnly) return;
        const editor = editorApiRef.current;
        if (!editor || editor.isReadonly()) return;
        // C2：手动保存必须走编辑器的统一持久化协调器（flush 队列 / OCC / 状态更新），
        // 不再直接 setMarkdown→handleSave，避免与自动保存在途请求产生两条竞争路径。
        if (editor.flushPendingSave) {
          void editor
            .flushPendingSave()
            .then(() => {
              showGlobalNotification('success', t('notes:actions.save_success'));
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : t('notes:actions.save_failed');
              showGlobalNotification('error', msg);
            });
          return;
        }
        void handleSave(editor.getMarkdown())
          .then(() => {
            showGlobalNotification('success', t('notes:actions.save_success'));
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : t('notes:actions.save_failed');
            showGlobalNotification('error', msg);
          });
      },
      [COMMAND_EVENTS.NOTES_TOGGLE_OUTLINE]: () => {
        if (!isActive) return;
        if (isSmallScreen) {
          setMobilePanelOpen(prev => !prev);
        } else {
          toggleRightPanel();
        }
      },
      [COMMAND_EVENTS.NOTES_INSERT_MATH]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        // 与斜杠菜单「公式」同一命令（LaTeX 块），不再插入字面 $$
        runEditorCommand(editorApiRef.current, 'math');
      },
      [COMMAND_EVENTS.NOTES_INSERT_TABLE]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertTable();
      },
      [COMMAND_EVENTS.NOTES_INSERT_CODEBLOCK]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertCodeBlock();
      },
      [COMMAND_EVENTS.NOTES_INSERT_LINK]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        editorApiRef.current?.insertLink();
      },
      [COMMAND_EVENTS.NOTES_INSERT_IMAGE]: () => {
        if (!editorInteractive || readOnly || editorApiRef.current?.isReadonly()) return;
        void insertImageFromDevice(editorApiRef.current, noteId);
      },
    },
    true
  );

  // ========== 渲染 ==========
  // 🔧 优化：Stale-While-Revalidate
  // 当有旧内容 (content !== null) 但正在加载新内容 (isLoading) 时，不要白屏，而是保留旧内容+顶部透明进度条
  
  // ★ R1 修复：内容必须归属当前笔记才能传给编辑器。
  // 切换笔记的过渡期（content 还是旧笔记的）渲染 loading，
  // 防止旧笔记内容被初始化进新笔记的草稿并被自动保存。
  const isContentReady = content !== null && contentNoteId === node.id;
  const visibleContent = markdownWindow?.loadedMarkdown ?? (content ?? '');
  let outlineContent = isContentReady ? (content ?? '') : '';
  if (isContentReady) {
    try { outlineContent = editorApiRef.current?.getFullMarkdown?.() ?? outlineContent; }
    catch { /* The previous editor can still be disposing during a note switch. */ }
  }

  // 首次加载直接渲染单内容区骨架，加载完成时内容原位替换，避免布局跳动。

  if (error) {
    const message = error.code === VfsErrorCode.NOT_FOUND
      ? t('notes:error.notFound')
      : error.toUserMessage();
    return (
      <div className="flex flex-col items-center justify-center h-full px-6" role="alert">
        <WarningCircle size={32} className="text-destructive mb-2" aria-hidden="true" />
        {/* 📱 长错误信息（含路径/ID）在 375px 窄屏必须可换行，避免横向溢出 */}
        <span className="text-destructive text-center break-words max-w-md">{message}</span>
        <div className="flex flex-wrap justify-center gap-2 mt-3">
          <DsButton variant="primary" onClick={() => loadNoteContent()}>
            {t('common:retry')}
          </DsButton>
          {onClose && (
            <DsButton variant="ghost" onClick={onClose}>
              {t('common:close')}
            </DsButton>
          )}
        </div>
      </div>
    );
  }
  
  return (
    <div ref={contentHostRef} className="flex h-full min-w-0 bg-background relative overflow-hidden">
      {/* 注意：不能用 role="progressbar"，全局样式会对其强制 min-height:8px，改变此 4px 细条的视觉 */}
      {isLoading && content !== null && (
        <div
          className="absolute top-0 left-0 right-0 h-1 bg-primary/20 z-50 overflow-hidden"
          role="status"
          aria-label={t('notes:editor.windowing.loading_note')}
        >
          {/* 🔧 修复：原引用的 indeterminate 关键帧不存在，进度条从未动画过；
              改用设计系统既有的 progress-indeterminate 关键帧 */}
          <div className="h-full w-2/5 bg-primary animate-[progress-indeterminate_1.5s_ease-in-out_infinite]" />
        </div>
      )}
      <div className={cn("flex-1 min-w-0 min-h-0 flex-col", propertiesReplaceEditor ? "hidden" : "flex")} data-note-content-area>
        {isContentReady ? (
          <NotesCrepeEditor
            initialContent={visibleContent}
            initialTitle={title}
            onSave={readOnly ? undefined : handleSave}
            onTitleChange={readOnly ? undefined : handleTitleChange}
            noteId={noteId}
            className="flex-1 min-h-0"
            readOnly={readOnly}
            onEditorReady={handleEditorReady}
            extendEditorApi={extendEditorApi}
            onEditorApiReady={handleEditorApiReady}
            onSaveStateChange={(state) => onSaveStateChangeRef.current?.(state)}
            tags={tags}
            onTagsChange={readOnly ? undefined : handleTagsChange}
            breadcrumbs={resolvedBreadcrumbs}
            onBreadcrumbClick={onNoteBreadcrumbClick}
            suppressFloatingToc={suppressFloatingToc || (rightPanelVisible && !focusModeActive)}
            dirtyRegistryKey={{ typeId: 'note', instanceKey: node.id }}
            acrWindowId={hostWindowId}
            focusModeScopeId={effectiveFocusScopeId}
            windowingState={editorWindowingState}
            onRequestLoadMore={handleRequestLoadMore}
            onRetryLoadMore={handleRetryLoadMore}
            // 📱 移动子屏打开时隐藏 body 级底部编辑工具条，避免遮挡子屏且误改正文（沿用历史 NotesHome——已下线——的用法）；
            // tab 不活跃时同样抑制（P0 泄漏修复的同步兜底，编辑器内部另有壳层可见性观察器异步兜底）
            suppressMobileToolbar={propertiesReplaceEditor || !isActive}
            isActive={isActive}
            headerActions={propertiesPanelDisabled ? undefined : (
              <CommonTooltip content={t('notes:contextPanel.title')} position="bottom">
                <DsButton
                  variant="ghost"
                  iconOnly
                  size="sm"
                  className={cn(
                    'h-7 w-7 text-muted-foreground hover:text-foreground',
                    // 📱 编辑器工具栏高度固定，28px 视觉按钮走共享 coarseHit 逃生舱。
                    coarseHitClassFor28,
                    (rightPanelVisible || mobilePanelOpen) && 'bg-[var(--interactive-hover)] text-foreground',
                  )}
                  onClick={() => isSmallScreen ? setMobilePanelOpen(true) : toggleRightPanel()}
                  aria-label={t('notes:contextPanel.title')}
                  role={isSmallScreen ? 'menuitem' : undefined}
                  aria-expanded={isSmallScreen ? mobilePanelOpen : rightPanelVisible}
                >
                  <SidebarSimple size={15} aria-hidden="true" />
                  {isSmallScreen && <span>{t('notes:contextPanel.title')}</span>}
                </DsButton>
              </CommonTooltip>
            )}
          />
        ) : (
          <NoteEditorSkeleton label={t('notes:editor.windowing.loading_note')} />
        )}
      </div>

      {!propertiesPanelDisabled && !isSmallScreen && rightPanelVisible && !focusModeActive && (
        <aside
          className={cn("notes-properties-panel min-w-0 flex flex-col overflow-hidden bg-background border-l border-[var(--notes-hairline,hsl(var(--border)))]",
            propertiesOverlay ? "notes-properties-panel--overlay absolute inset-y-0 right-0 z-30 w-[min(320px,100%)] shadow-[-8px_0_24px_hsl(var(--shadow-base)/0.12)]" : "w-72 shrink-0")}
          aria-label={t('notes:contextPanel.title')}
          onKeyDown={propertiesOverlay ? (event) => {
            // 浮层抽屉：Esc 先关抽屉，不落到正文（否则会触发正文的块选择）
            if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            setRightPanelVisible(false);
          } : undefined}
        >
          {propertiesOverlay && !notesChromeSlot && (
            <div className="flex h-9 flex-shrink-0 items-center justify-between border-b border-[var(--notes-hairline,hsl(var(--border)))] px-2.5">
              <span className="text-xs font-medium text-foreground/80">{t('notes:contextPanel.title')}</span>
              <DsButton variant="ghost" iconOnly size="sm" className="h-6 w-6 text-muted-foreground hover:text-foreground" onClick={toggleRightPanel} aria-label={t('common:close')}>
                <X size={13} aria-hidden="true" />
              </DsButton>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <NotesContextPanel noteId={noteId} title={title} createdAt={node.createdAt} updatedAt={lastKnownUpdatedAt ?? node.updatedAt} tags={tags} content={outlineContent} onTagsChange={readOnly ? undefined : handleTagsChange}
              beforeOutline={(
                <NoteLearningPropertiesSection key={`${noteId}:${node.path}`} node={node} readOnly={readOnly} />
              )} />
          </div>
        </aside>
      )}

      {/* 移动端：上下文 inline 子屏（大纲/标签/元信息）——全屏替换内容 + Android 返回键；
          标题/返回由 App 级统一顶栏接管（subview chrome 通道），无宿主时回退页内自绘返回行 */}
      {!propertiesPanelDisabled && isSmallScreen && mobilePanelOpen && (
        <div className="absolute inset-0 z-40 flex flex-col bg-background">
          {!subviewChromeHosted && (
            <div className="flex items-center gap-1 px-2 py-1 border-b border-border/40 flex-shrink-0">
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => setMobilePanelOpen(false)}
                aria-label={t('common:back')}
                className="gap-1 min-h-11 px-2"
              >
                <CaretLeft size={16} aria-hidden="true" />
                {t('common:back')}
              </DsButton>
              <span className="text-sm font-medium truncate text-foreground/90">
                {t('notes:contextPanel.title')}
              </span>
            </div>
          )}
          <div className="flex-1 min-h-0 overflow-hidden pb-[var(--mobile-safe-area-bottom,0px)]">
            <NotesContextPanel
              noteId={noteId}
              title={title}
              createdAt={node.createdAt}
              updatedAt={lastKnownUpdatedAt ?? node.updatedAt}
              tags={tags}
              content={outlineContent}
              onTagsChange={readOnly ? undefined : handleTagsChange}
              onHeadingNavigate={() => setMobilePanelOpen(false)}
              beforeOutline={(
                <NoteLearningPropertiesSection key={`${noteId}:${node.path}`} node={node} readOnly={readOnly} />
              )}
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default NoteContentView;

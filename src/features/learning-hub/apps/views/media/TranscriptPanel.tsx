/**
 * TranscriptPanel — 字幕面板（搜索 / 点击跳转 / 跟随高亮 / 复制 / 选段引用与制卡）
 *
 * - 桌面宽布局为播放器右侧侧栏，窄布局（手机 / 聊天右侧窄面板）在播放器下方。
 * - 跟随：当前段变化时把它滚入列表视口；手动浏览和选段期间留在阅读位置，
 *   「定位到当前播放」按钮可随时回到当前段。搜索时停止跟随。
 * - 选段：宿主提供 onQuoteSelection / onMakeCardsFromSelection 时可进入选择模式，
 *   点行勾选（Shift 连选），底部操作条把选中段引用到对话或制卡（同 PDF 划词闭环）。
 * - 行组件 memo 化：播放中只有新旧两个高亮行重渲染。
 */

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwise,
  CardsThree,
  CaretUp,
  CaretDown,
  ChatCircleText,
  CheckSquare,
  Copy,
  Crosshair,
  ListChecks,
  MagnifyingGlass,
  Square,
  TextAa,
  X,
  CircleNotch,
  DotsSixVertical,
  TreeStructure,
  Cards,
  NotePencil,
  Translate,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import type { AnchorEdgeRecord, AnchorEdgeSourceKind } from '@/ui-kernel/contracts/interop';
import { DsButton } from '@/components/ui/DsButton';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type {
  TranscriptProgress,
  TranscriptSegment,
  TranscriptStatus,
} from './mediaTranscriptApi';
import { formatTranscriptClock } from './mediaRefTime';
import { cueBounds, readingPosition, selectedCueText, type CuePosition } from './transcriptViewport';
import { highlightMatches, literalPattern, TranscriptMatchRail } from './TranscriptMatchRail';
import {
  backlinkCountParts,
  buildCueDragLabel,
  buildMediaExcerptPayload,
  buildMediaSemanticAnchor,
  CUE_PULSE_DURATION_MS,
  findCueIndexForMs,
  mediaAutoExcerptKey,
  setCompactCueDragImage,
  sharedMediaExcerptGuard,
  type AnchorBacklinkSummary,
} from './mediaInteropBridge';
import {
  enrichMediaExcerptWithKeyframe,
  type CueBranchTint,
} from './mediaKeyframeExcerpt';

/** 字幕区跨插件互操作上下文：拖拽引用 / 划选即入图的锚点资源 */
export interface TranscriptInteropOptions {
  /** 锚点主资源 id（VFS file_*） */
  resourceId: string;
  /** 别名资源 id（DSTU sourceId） */
  aliasResourceId?: string;
  /** 人类可读的音视频名（摘录来源标注） */
  mediaTitle?: string;
  /** 「划选即入图」：点选 / 划选字幕即送入当前导图或笔记 */
  autoExcerptActive?: boolean;
  /** 可选视频元素访问器：视频播放时自动附带当前关键帧缩略图 */
  getVideoElement?: () => HTMLVideoElement | null;
}

const SOURCE_ICON: Record<AnchorEdgeSourceKind, React.ElementType> = {
  mindmap: TreeStructure,
  flashcard: Cards,
  note: NotePencil,
  qbank: NotePencil,
};

const stopPropagation = (event: React.SyntheticEvent) => {
  event.stopPropagation();
};

/** 字幕段反向链接胶囊：`1 导图 · 2 闪卡`；单条直接回到引用方，多条展开列表 */
const CueBacklinkPill = memo(function CueBacklinkPill({ summary }: { summary: AnchorBacklinkSummary }) {
  const { t } = useTranslation(['mediaStudio']);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const parts = backlinkCountParts(summary);

  useEventRegistry(
    open
      ? [
          {
            target: 'document',
            type: 'pointerdown',
            options: true,
            listener: (event) => {
              if (rootRef.current && event.target instanceof Node && rootRef.current.contains(event.target)) return;
              setOpen(false);
            },
          },
          {
            target: 'window',
            type: 'keydown',
            options: true,
            listener: (event) => {
              if ((event as KeyboardEvent).key === 'Escape') setOpen(false);
            },
          },
        ]
      : [],
    [open],
  );

  const reveal = useCallback((edge: AnchorEdgeRecord) => {
    setOpen(false);
    void getAppKernel().anchors.reveal(edge.sourceAnchorUri, { splitIfClosed: true, pulse: true });
  }, []);

  if (parts.length === 0) return null;
  const countLabel = parts.map((part) => t(`mediaStudio:interop.backlink_${part.kind}`, { count: part.count })).join(' · ');

  return (
    <div ref={rootRef} className="relative" onPointerDown={stopPropagation} onMouseDown={stopPropagation} onMouseUp={stopPropagation} onDoubleClick={stopPropagation} onClick={stopPropagation}>
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        data-testid="cue-backlink-pill"
        aria-expanded={summary.edges.length > 1 ? open : undefined}
        onClick={() => {
          if (summary.edges.length === 1) reveal(summary.edges[0]);
          else setOpen((prev) => !prev);
        }}
        className="!h-auto !min-h-0 inline-flex items-center gap-1.5 rounded-full border border-border/35 bg-card/90 !px-2 !py-0.5 text-2xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
        <span className="font-mono tabular-nums">{countLabel}</span>
      </DsButton>
      {open && (
        <div className="absolute right-0 top-full z-20 mt-1 min-w-[180px] max-w-[260px] rounded-lg border border-border/35 bg-card p-1.5 text-xs shadow-sm">
          <ul>
            {summary.edges.map((edge, index) => {
              const Icon = SOURCE_ICON[edge.sourceKind] ?? NotePencil;
              return (
                <li key={edge.edgeId}>
                  {index > 0 && <div className="mx-1.5 h-px bg-border/35" aria-hidden="true" />}
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => reveal(edge)}
                    className="!h-auto w-full !justify-start gap-2 rounded-md !px-1.5 !py-1 text-left font-normal transition-colors hover:bg-foreground/[0.04]"
                  >
                    <Icon size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{edge.sourceLabel || countLabel}</span>
                  </DsButton>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
});

export type TranscriptTextSize = 'sm' | 'base' | 'lg';
const TEXT_SIZES: readonly TranscriptTextSize[] = ['sm', 'base', 'lg'];
const TEXT_SIZE_CLASS: Record<TranscriptTextSize, string> = {
  sm: 'text-sm leading-5',
  base: 'text-base leading-6',
  lg: 'text-lg leading-7',
};
const TEXT_SIZE_KEY = 'media-study.transcriptTextSize';
// Keep the native text and tab order of a long transcript. A separate, small
// result list can be discarded without remounting thousands of original cues.
const LONG_TRANSCRIPT = 100;

function readTextSize(): TranscriptTextSize {
  try {
    const stored = window.localStorage.getItem(TEXT_SIZE_KEY);
    return TEXT_SIZES.includes(stored as TranscriptTextSize) ? (stored as TranscriptTextSize) : 'sm';
  } catch {
    return 'sm';
  }
}

const STAGE_KEYS = new Set(['decode', 'vad', 'asr', 'indexing', 'pending']);

/** 面板展示的段：已完成且有文本 + 失败段（占位提示）；待转写段不展示 */
export function selectDisplaySegments(segments: readonly TranscriptSegment[]): TranscriptSegment[] {
  return segments.filter(
    (seg) => seg.status === 'failed' || (seg.status === 'done' && seg.text.trim().length > 0),
  );
}

// 导入新字幕可能复用序号，只有时间和原文也没变化的已完成段才能保留选择。
function sameCue(current: TranscriptSegment, original: TranscriptSegment | undefined): boolean {
  return original !== undefined && current.status === 'done' && current.idx === original.idx &&
    current.startMs === original.startMs && current.endMs === original.endMs && current.text === original.text;
}

export function filterSegments(
  segments: readonly TranscriptSegment[],
  query: string,
): TranscriptSegment[] {
  const pattern = literalPattern(query);
  if (!pattern) return segments as TranscriptSegment[];
  return segments.filter((seg) => seg.status === 'done' && pattern.test(seg.text));
}

/** 复制格式：每行 `[mm:ss] 文本`（与引用时间格式一致，便于粘贴后再引用） */
export function formatTranscriptForCopy(segments: readonly TranscriptSegment[]): string {
  return segments
    .filter((seg) => seg.status === 'done' && seg.text.trim())
    .map((seg) => `[${formatTranscriptClock(seg.startMs)}] ${seg.text.trim()}`)
    .join('\n');
}

interface RowProps {
  seg: TranscriptSegment;
  active: boolean;
  pattern: RegExp | null;
  matched: boolean;
  onSeek: (seg: TranscriptSegment, searching: boolean) => void;
  onCopy: (seg: TranscriptSegment) => void;
  /** 选择模式：点行勾选而非跳转 */
  selecting: boolean;
  selected: boolean;
  onToggle?: (seg: TranscriptSegment, range: boolean) => void;
  textSize: TranscriptTextSize;
  /** 提供时显示拖拽把手（拖入导图 / 笔记） */
  onExcerptDragStart?: (seg: TranscriptSegment, event: React.DragEvent<HTMLButtonElement>) => void;
  onExcerptDragEnd?: () => void;
  /** 定位脉冲（anchors.reveal 命中本段） */
  pulsed: boolean;
  backlinks?: AnchorBacklinkSummary;
  branchTint?: CueBranchTint;
}

const TranscriptRow = memo(function TranscriptRow({
  seg,
  active,
  pattern,
  matched,
  onSeek,
  onCopy,
  selecting,
  selected,
  onToggle,
  textSize,
  onExcerptDragStart,
  onExcerptDragEnd,
  pulsed,
  backlinks,
  branchTint,
}: RowProps) {
  const { t } = useTranslation(['learningHub', 'mediaStudio']);
  const time = formatTranscriptClock(seg.startMs);
  const failed = seg.status === 'failed';
  const selectable = selecting && !failed;
  return (
    <li
      className={cn(
        'group/row relative rounded-lg transition-colors duration-300 motion-reduce:transition-none',
        pulsed && 'bg-primary/12 ring-1 ring-primary/30',
      )}
      style={!pulsed && branchTint ? { backgroundColor: branchTint.tintBackground } : undefined}
      data-segment-idx={seg.idx}
      data-match-current={matched || undefined}
      data-cue-index={seg.idx}
      data-cue-pulse={pulsed ? 'true' : undefined}
      data-cue-branch-token={branchTint?.branchColorToken}
    >
      {branchTint && (
        <span
          aria-hidden="true"
          data-testid="cue-branch-tint"
          className="pointer-events-none absolute bottom-1.5 left-0.5 top-1.5 w-[2.5px] rounded-full"
          style={{ backgroundColor: branchTint.accentColor }}
        />
      )}
      {/* 使用 div[role="button"] + select-text：保持按钮语义与键盘可达，同时允许移动端长按选中字幕词句 */}
      <div
        role="button"
        tabIndex={selecting && !selectable ? -1 : 0}
        aria-disabled={selecting && !selectable ? true : undefined}
        onClick={(event) => {
          if (selecting) {
            if (selectable) onToggle?.(seg, event.shiftKey);
            return;
          }
          onSeek(seg, !!pattern);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          if (selecting && !selectable) return;
          event.preventDefault();
          if (selecting) {
            onToggle?.(seg, event.shiftKey);
          } else {
            onSeek(seg, !!pattern);
          }
        }}
        aria-current={active ? 'true' : undefined}
        aria-pressed={selectable ? selected : undefined}
        aria-label={`${selecting
          ? t('learningHub:mediaTranscript.selectSegment', { time })
          : t('learningHub:mediaTranscript.seekTo', { time })}: ${failed ? t('learningHub:mediaTranscript.segmentFailed') : seg.text}`}
        className={cn(
          'flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left',
          '[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-2.5',
          'transition-colors duration-150 motion-reduce:transition-none',
          'outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          selectable && selected
            ? 'bg-primary/[0.10] ring-1 ring-inset ring-primary/35'
            : active && !selecting
              ? 'bg-primary/[0.08] text-foreground font-medium rounded-lg'
              : 'hover:bg-foreground/[0.035]',
          selecting && !selectable && 'pointer-events-none opacity-50',
        )}
      >
        {selecting ? (
          selected
            ? <CheckSquare size={16} weight="fill" className="mt-0.5 shrink-0 text-primary" aria-hidden="true" />
            : <Square size={16} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : null}
        <span
          className={cn(
            'mt-0.5 inline-flex min-w-[3.4rem] shrink-0 select-none items-center justify-end rounded bg-foreground/[0.035] px-1.5 py-0.5 font-mono text-2xs tabular-nums leading-4 text-muted-foreground',
            active && 'bg-primary/12 text-primary font-semibold border-l-[3px] border-primary',
          )}
        >
          {time}
        </span>
        <span
          data-cue-text=""
          className={cn(
            'min-w-0 flex-1 select-text break-words pr-6 sm:pr-12',
            TEXT_SIZE_CLASS[textSize],
            failed ? 'italic text-muted-foreground' : active ? 'text-foreground font-medium' : 'text-foreground/85',
          )}
        >
          {failed ? t('learningHub:mediaTranscript.segmentFailed') : highlightMatches(seg.text, pattern)}
        </span>
      </div>
      {!failed && !selecting && (
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          onClick={() => onCopy(seg)}
          aria-label={t('learningHub:mediaTranscript.copySegment')}
          title={t('learningHub:mediaTranscript.copySegment')}
          className={cn(
            'absolute right-1 top-1 h-6 w-6 lg:h-6 lg:w-6 rounded-md text-muted-foreground',
            'opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 focus-visible:opacity-100',
            'hover:bg-[var(--interactive-hover)] hover:text-foreground',
            '[@media(pointer:coarse)]:hidden',
          )}
        >
          <Copy size={13} aria-hidden="true" />
        </DsButton>
      )}
      {!failed && !selecting && onExcerptDragStart && (
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          draggable
          onDragStart={(event) => onExcerptDragStart(seg, event)}
          onDragEnd={onExcerptDragEnd}
          aria-label={t('mediaStudio:interop.drag_cue')}
          title={t('mediaStudio:interop.drag_cue')}
          data-testid="cue-drag-handle"
          className={cn(
            'absolute right-8 top-1 h-6 w-6 lg:h-6 lg:w-6 cursor-grab rounded-md text-muted-foreground',
            'opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 focus-visible:opacity-100',
            'hover:bg-[var(--interactive-hover)] hover:text-foreground active:cursor-grabbing',
            '[@media(pointer:coarse)]:hidden',
          )}
        >
          <DotsSixVertical size={13} aria-hidden="true" />
        </DsButton>
      )}
      {backlinks && backlinks.total > 0 && (
        <div className="flex justify-end px-2.5 pb-1">
          <CueBacklinkPill summary={backlinks} />
        </div>
      )}
    </li>
  );
});

export interface TranscriptPanelProps {
  segments: readonly TranscriptSegment[];
  /** 当前播放段的 idx（-1 = 无） */
  activeSegmentIdx: number;
  onSeek: (seg: TranscriptSegment) => void;
  status: TranscriptStatus;
  progress: TranscriptProgress | null;
  error?: string | null;
  onCancel?: () => void;
  cancelling?: boolean;
  onRetry?: () => void;
  retrying?: boolean;
  layout: 'side' | 'bottom';
  /** 宿主已有分区标题（音视频子应用分段面板）时隐藏「字幕」标题 */
  hideTitle?: boolean;
  /** 宿主容器自带分隔线时关闭面板自身的边框 */
  bordered?: boolean;
  className?: string;
  /** 选中段 → 引用到对话（按时间排序）；与 onMakeCardsFromSelection 任一提供即可进入选择模式 */
  onQuoteSelection?: (segments: TranscriptSegment[]) => void;
  /** 选中段 → 制卡 */
  onMakeCardsFromSelection?: (segments: TranscriptSegment[]) => void;
  /** 选中段/划词 → 查词翻译 */
  onTranslateSelection?: (segments: TranscriptSegment[], selectedText?: string) => void;
  /** 选中段/划词 → 时间戳笔记 */
  onSaveNoteFromSelection?: (segments: TranscriptSegment[], selectedText?: string) => void;
  /** 跨插件互操作：拖拽引用与「划选即入图」 */
  interop?: TranscriptInteropOptions;
  /** 各段的反向链接汇总（key = 段 idx） */
  cueBacklinks?: ReadonlyMap<number, AnchorBacklinkSummary>;
  /** 各段关联思维导图分支语义微染色（key = 段 idx） */
  cueBranchTints?: ReadonlyMap<number, CueBranchTint>;
  /** 定位脉冲请求：nonce 单调递增，新请求取消旧脉冲 */
  pulsedCue?: { startMs: number; nonce: number } | null;
}

export const TranscriptPanel: React.FC<TranscriptPanelProps> = ({
  segments,
  activeSegmentIdx,
  onSeek,
  status,
  progress,
  error,
  onCancel,
  cancelling = false,
  onRetry,
  retrying = false,
  layout,
  hideTitle = false,
  bordered = true,
  className,
  onQuoteSelection,
  onMakeCardsFromSelection,
  onTranslateSelection,
  onSaveNoteFromSelection,
  interop,
  cueBacklinks,
  cueBranchTints,
  pulsedCue,
}) => {
  const { t } = useTranslation(['learningHub', 'common']);
  const [query, setQuery] = useState('');
  const [reuseFullList, setReuseFullList] = useState(true);
  // 记住主动定位的段，播放经过下一句后仍能继续找下一处。
  const [matchIdx, setMatchIdx] = useState<number | null>(null);
  const canSelect = Boolean(
    onQuoteSelection || onMakeCardsFromSelection || onTranslateSelection || onSaveNoteFromSelection,
  );
  const [textSize, setTextSize] = useState<TranscriptTextSize>(readTextSize);
  const cycleTextSize = useCallback(() => {
    setTextSize((prev) => {
      const next = TEXT_SIZES[(TEXT_SIZES.indexOf(prev) + 1) % TEXT_SIZES.length];
      try {
        window.localStorage.setItem(TEXT_SIZE_KEY, next);
      } catch {
        // 存储不可用时只在本次生效
      }
      return next;
    });
  }, []);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<ReadonlyMap<number, TranscriptSegment>>(() => new Map());
  const rangeAnchorRef = useRef<TranscriptSegment | undefined>(undefined);
  const listRef = useRef<HTMLDivElement | null>(null);
  const activeListRef = useRef<HTMLUListElement | null>(null);
  const [reading, setReading] = useState(false);
  const [shortPanel, setShortPanel] = useState(false);
  const position = useRef<CuePosition | null>(null);
  const beforeQuery = useRef<CuePosition | null>(null);
  const followRafRef = useRef<number | null>(null);

  const displaySegments = useMemo(() => selectDisplaySegments(segments), [segments]);
  const visibleSegments = useMemo(
    () => filterSegments(displaySegments, query),
    [displaySegments, query],
  );
  const searching = query.trim().length > 0;
  const pattern = useMemo(() => literalPattern(query), [query]);
  const doneCount = useMemo(
    () => segments.filter((s) => s.status === 'done').length,
    [segments],
  );
  const unfinishedCount = segments.length - doneCount;

  const findRow = useCallback((idx: number) =>
    activeListRef.current?.querySelector<HTMLElement>(`[data-cue-index="${idx}"]`), []);

  const scrollRowIntoView = useCallback((idx: number, force: boolean, align = 0.5, instant = false) => {
    const list = listRef.current;
    const row = findRow(idx);
    if (!list || !row) return;
    position.current = { idx, align };
    const { top: rowTop, height } = cueBounds(list, row);
    const rowBottom = rowTop + height;
    const viewTop = list.scrollTop;
    const viewBottom = viewTop + list.clientHeight;
    const bandPadding = list.clientHeight * 0.18;
    if (!force && rowTop >= viewTop + bandPadding && rowBottom <= viewBottom - bandPadding) return;
    const targetTop = Math.max(0, rowTop - (list.clientHeight - height) * align);
    const prefersReduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof list.scrollTo === 'function') {
      list.scrollTo({ top: targetTop, behavior: instant || prefersReduced ? 'auto' : 'smooth' });
    } else {
      list.scrollTop = targetTop;
    }
  }, [findRow]);

  const restorePosition = useCallback((instant: boolean) => {
    const anchor = position.current;
    const view = listRef.current;
    if (!view || !anchor) return;
    if ('align' in anchor) {
      scrollRowIntoView(anchor.idx, true, anchor.align, instant);
    } else {
      const row = findRow(anchor.idx);
      if (row) view.scrollTop = row.offsetTop + Math.min(anchor.offset, Math.max(0, row.offsetHeight - 16));
    }
  }, [scrollRowIntoView, findRow]);

  const emptyResults = visibleSegments.length === 0;
  // Once a broad search has replaced the main list, narrowing the query
  // must not rebuild the whole transcript behind the results.
  const separateResults = reuseFullList && searching && displaySegments.length > LONG_TRANSCRIPT
    && visibleSegments.length <= Math.min(LONG_TRANSCRIPT, displaySegments.length / 10);
  // Observe both the viewport (panel or toolbar) and the contents (font and
  // wrapping). A user's own scroll replaces the previous targeting intent.
  useLayoutEffect(() => {
    const view = listRef.current;
    if (!view || typeof ResizeObserver === 'undefined') return;
    const panel = view.closest('section');
    const observer = new ResizeObserver(() => {
      if (panel) setShortPanel(panel.clientHeight < 280);
      if (followRafRef.current === null) restorePosition(true);
    });
    if (panel) observer.observe(panel);
    observer.observe(view);
    if (activeListRef.current) observer.observe(activeListRef.current);
    return () => observer.disconnect();
  }, [restorePosition, emptyResults, separateResults]);

  // Browsing is an explicit state, not a timeout: a paused lecture cannot
  // tell us when the learner is done reading or selecting a later passage.
  const markUserScroll = useCallback(() => {
    position.current = readingPosition(listRef.current);
    setReading(true);
    if (followRafRef.current !== null) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (activeSegmentIdx < 0 || searching || selecting || reading || followRafRef.current !== null) return;
    scrollRowIntoView(activeSegmentIdx, false);
  }, [activeSegmentIdx, searching, selecting, reading, scrollRowIntoView]);

  const handleFollow = useCallback(() => {
    setReading(false);
    setQuery('');
    setMatchIdx(null);
    if (followRafRef.current !== null) window.cancelAnimationFrame(followRafRef.current);
    followRafRef.current = window.requestAnimationFrame(() => {
      followRafRef.current = null;
      scrollRowIntoView(activeSegmentIdx, true);
    });
  }, [activeSegmentIdx, scrollRowIntoView]);

  const changeQuery = (value: string) => {
    setMatchIdx(null);
    setReuseFullList(!searching || separateResults);
    setQuery(value);
    if (followRafRef.current !== null) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    if (value.trim()) {
      if (!searching) beforeQuery.current = reading ? readingPosition(listRef.current) : null;
      else if (reading && position.current) beforeQuery.current = position.current;
      position.current = null;
      if (listRef.current) listRef.current.scrollTop = 0;
    } else if (reading) {
      // Restore the last deliberate preview or scroll. Empty results cannot
      // provide an anchor, so retain the one from before filtering.
      position.current ??= beforeQuery.current;
      followRafRef.current = window.requestAnimationFrame(() => {
        followRafRef.current = null;
        restorePosition(false);
      });
    }
  };

  useEffect(() => () => {
    if (followRafRef.current !== null) window.cancelAnimationFrame(followRafRef.current);
  }, []);

  const copy = useCallback(
    async (text: string, successMessage?: string) => {
      if (!text) return;
      try {
        const ok = await copyTextToClipboard(text);
        showGlobalNotification(
          ok ? 'success' : 'error',
          ok ? successMessage ?? t('learningHub:mediaTranscript.copied') : t('learningHub:mediaTranscript.copyFailed'),
        );
      } catch {
        showGlobalNotification('error', t('learningHub:mediaTranscript.copyFailed'));
      }
    },
    [t],
  );

  const copyableCount = useMemo(
    () => visibleSegments.filter((segment) => segment.status === 'done' && segment.text.trim()).length,
    [visibleSegments],
  );
  const copyLabel = searching
    ? t('learningHub:mediaTranscript.copyMatches', { count: copyableCount })
    : t('learningHub:mediaTranscript.copyAll');

  const handleCopyAll = () => {
    if (!copyableCount) return;
    void copy(
      formatTranscriptForCopy(visibleSegments),
      t('learningHub:mediaTranscript.copiedSegments', { count: copyableCount }),
    );
  };

  const handleCopySegment = useCallback(
    (seg: TranscriptSegment) => {
      void copy(`[${formatTranscriptClock(seg.startMs)}] ${seg.text.trim()}`);
    },
    [copy],
  );

  // ---------------------------------------------------------------- 选段
  const exitSelecting = useCallback(() => {
    setSelecting(false);
    setSelection(new Map());
    rangeAnchorRef.current = undefined;
  }, []);

  const handleToggle = useCallback(
    (seg: TranscriptSegment, range: boolean) => {
      const anchor = rangeAnchorRef.current;
      setSelection((prev) => {
        const next = new Map(prev);
        if (range && anchor) {
          const from = visibleSegments.findIndex((s) => sameCue(s, anchor));
          const to = visibleSegments.indexOf(seg);
          if (from >= 0 && to >= 0) {
            for (const cue of visibleSegments.slice(Math.min(from, to), Math.max(from, to) + 1)) {
              if (cue.status === 'done') next.set(cue.idx, cue);
            }
            return next;
          }
        }
        if (sameCue(seg, next.get(seg.idx))) next.delete(seg.idx);
        else next.set(seg.idx, seg);
        return next;
      });
      rangeAnchorRef.current = seg;
    },
    [visibleSegments],
  );

  const selectedSegments = useMemo(
    () => selection.size === 0 ? [] : displaySegments
      .filter((seg) => sameCue(seg, selection.get(seg.idx)))
      .sort((a, b) => a.startMs - b.startMs),
    [displaySegments, selection],
  );
  useEffect(() => {
    // 被替换的段即使日后再次出现，也需要重新选择。
    if (selectedSegments.length < selection.size) {
      setSelection(new Map(selectedSegments.map((seg) => [seg.idx, seg])));
    }
    const anchor = rangeAnchorRef.current;
    if (anchor && !displaySegments.some((seg) => sameCue(seg, anchor))) rangeAnchorRef.current = undefined;
  }, [displaySegments, selectedSegments, selection]);
  const hiddenSelection = useMemo(() => {
    if (!searching || !selectedSegments.length) return [];
    const visible = new Set(visibleSegments.map((segment) => segment.idx));
    return selectedSegments.filter((segment) => !visible.has(segment.idx));
  }, [searching, selectedSegments, visibleSegments]);
  const selectionReady = selectedSegments.length > 0 && hiddenSelection.length === 0;

  const revealSelection = () => {
    const first = hiddenSelection[0];
    if (!first) return;
    markUserScroll();
    setQuery('');
    if (followRafRef.current !== null) window.cancelAnimationFrame(followRafRef.current);
    followRafRef.current = window.requestAnimationFrame(() => {
      followRafRef.current = null;
      findRow(first.idx)?.querySelector<HTMLElement>('[aria-pressed]')?.focus({ preventScroll: true });
      scrollRowIntoView(first.idx, true);
    });
  };

  const runSelectionAction = useCallback(
    (action: ((segments: TranscriptSegment[]) => void) | undefined) => {
      if (!action || !selectionReady) return;
      action(selectedSegments);
      exitSelecting();
    },
    [exitSelecting, selectedSegments, selectionReady],
  );

  // ---------------------------------------------------------------- 跨插件摘录
  const buildCuePayload = useCallback((cues: readonly TranscriptSegment[], text: string) => {
    if (!interop || cues.length === 0) return null;
    const first = cues[0];
    const anchor = buildMediaSemanticAnchor({
      resourceId: interop.resourceId,
      aliasResourceId: interop.aliasResourceId,
      startMs: first.startMs,
      endMs: Math.max(...cues.map((cue) => cue.endMs)),
      quote: text,
      mediaTitle: interop.mediaTitle,
    });
    const basePayload = buildMediaExcerptPayload({ text, anchor, mediaTitle: interop.mediaTitle });
    return enrichMediaExcerptWithKeyframe(basePayload, interop.getVideoElement?.(), { cues });
  }, [interop]);

  const emitAutoExcerpt = useCallback((cues: readonly TranscriptSegment[], text: string) => {
    if (!interop?.autoExcerptActive || cues.length === 0 || cues.some((cue) => cue.status !== 'done')
      || Array.from(text.replace(/\s/g, '')).length < 2) return;
    const key = mediaAutoExcerptKey(interop.resourceId, cues[0].startMs, text);
    if (!sharedMediaExcerptGuard.shouldEmitAuto(key)) return;
    const payload = buildCuePayload(cues, text.trim());
    if (payload) getAppKernel().dnd.emitAutoExcerpt(payload);
  }, [interop, buildCuePayload]);

  const handleSeekRow = useCallback((seg: TranscriptSegment, inResults: boolean) => {
    // 移动端长按/桌面划选字幕词句时，不把抬手误判为点击跳转
    const domSelection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (domSelection && !domSelection.isCollapsed && domSelection.toString().trim()
      && domSelection.anchorNode && listRef.current?.contains(domSelection.anchorNode)) return;
    if (inResults) setMatchIdx(seg.idx);
    setReading(false);
    onSeek(seg);
    emitAutoExcerpt([seg], seg.text);
  }, [onSeek, emitAutoExcerpt]);

  const matchIndex = searching && matchIdx !== null
    ? visibleSegments.findIndex((seg) => seg.idx === matchIdx)
    : -1;
  // The rail is a reading aid. It must not invoke play, seek or auto-excerpt.
  const locateMatch = (idx: number) => {
    markUserScroll();
    setMatchIdx(idx);
    scrollRowIntoView(idx, true, 0.35);
  };

  const jumpMatch = (step: 1 | -1) => {
    const count = visibleSegments.length;
    if (!searching || selecting || !count) return;
    const next = matchIndex < 0
      ? (step > 0 ? 0 : count - 1)
      : (matchIndex + step + count) % count;
    const seg = visibleSegments[next];
    setMatchIdx(seg.idx);
    // 查找只控制播放，不触发点击字幕时可选的自动摘录。
    onSeek(seg);
    scrollRowIntoView(seg.idx, false);
  };

  // 原生文本选区（移动端长按选词 / 桌面划词）快捷操作条状态
  const [nativeSelection, setNativeSelection] = useState<{
    text: string;
    segments: TranscriptSegment[];
    resourceId?: string;
  } | null>(null);

  const syncNativeSelection = useCallback(() => {
    const selection = selecting || typeof window === 'undefined'
      ? null : selectedCueText(activeListRef.current, visibleSegments, window.getSelection());
    if (selection) markUserScroll();
    // Keep an independent snapshot. A new transcript may reuse cue ids.
    setNativeSelection(selection && {
      text: selection.text,
      segments: selection.segments.map(seg => ({ ...seg })),
      resourceId: interop?.resourceId,
    });
  }, [selecting, visibleSegments, markUserScroll, interop?.resourceId]);

  useEventRegistry(
    [{ target: 'document', type: 'selectionchange', listener: syncNativeSelection }],
    [syncNativeSelection],
  );

  const clearNativeSelection = useCallback(() => {
    setNativeSelection(null);
    // A different panel or input may now own the document selection.
    const list = listRef.current;
    const selection = list?.ownerDocument.getSelection();
    if (!list || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (list.contains(range.commonAncestorContainer)) selection.removeAllRanges();
  }, []);

  // Replacing or removing selected text may not fire selectionchange. Do not
  // let the browser's adjusted range silently become a different excerpt.
  useLayoutEffect(() => {
    if (!nativeSelection) return;
    let next = 0;
    for (const seg of visibleSegments) {
      const original = nativeSelection.segments[next];
      if (seg.idx !== original.idx) continue;
      if (!sameCue(seg, original)) break;
      if (++next === nativeSelection.segments.length) break;
    }
    if (selecting || interop?.resourceId !== nativeSelection.resourceId ||
        next !== nativeSelection.segments.length) clearNativeSelection();
  }, [visibleSegments, nativeSelection, selecting, interop?.resourceId, clearNativeSelection]);

  const runNativeAction = (action: (cues: TranscriptSegment[], text: string) => void) => {
    // A click can arrive before the next selectionchange. Only submit a
    // still-identical range from this transcript, using the live cue objects.
    const current = selectedCueText(activeListRef.current, visibleSegments, window.getSelection());
    clearNativeSelection();
    if (!nativeSelection || !current || nativeSelection.resourceId !== interop?.resourceId ||
        nativeSelection.text !== current.text || nativeSelection.segments.length !== current.segments.length ||
        !current.segments.every((seg, i) => sameCue(seg, nativeSelection.segments[i]))) return;
    action(current.segments, current.text);
  };

  const endOwnedDragRef = useRef<(() => void) | null>(null);
  const handleExcerptDragStart = useCallback((seg: TranscriptSegment, event: React.DragEvent<HTMLButtonElement>) => {
    const payload = buildCuePayload([seg], seg.text.trim());
    if (!payload) {
      event.preventDefault();
      return;
    }
    endOwnedDragRef.current = sharedMediaExcerptGuard.beginDrag();
    if (!getAppKernel().dnd.startExcerptDrag(event.nativeEvent, payload)) {
      endOwnedDragRef.current?.();
      endOwnedDragRef.current = null;
      event.preventDefault();
      return;
    }
    setCompactCueDragImage(event.dataTransfer, buildCueDragLabel(formatTranscriptClock(seg.startMs), seg.text));
  }, [buildCuePayload]);

  const handleExcerptDragEnd = useCallback(() => {
    endOwnedDragRef.current?.();
    endOwnedDragRef.current = null;
  }, []);

  useEffect(() => handleExcerptDragEnd, [handleExcerptDragEnd, interop?.resourceId]);

  // 划选字幕文本：选区落在一段或连续几段内时送入（拖拽进行中不送）
  const handleListMouseUp = useCallback((event: React.MouseEvent) => {
    if (!interop?.autoExcerptActive || selecting) return;
    if (event.button !== 0 || !(event.target instanceof Element) || !event.target.closest('[data-cue-text]')) return;
    const selected = selectedCueText(activeListRef.current, visibleSegments, window.getSelection());
    if (selected) emitAutoExcerpt(selected.segments, selected.text);
  }, [interop, selecting, visibleSegments, emitAutoExcerpt]);

  // ---------------------------------------------------------------- 定位脉冲（anchors.reveal）
  const [pulsedIdx, setPulsedIdx] = useState<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const pulseTargetIdx = pulsedCue ? findCueIndexForMs(displaySegments, pulsedCue.startMs) : null;
  useEffect(() => {
    const idx = pulseTargetIdx;
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = null;
    if (idx === null) {
      setPulsedIdx(null);
      return;
    }
    setMatchIdx(null);
    // 搜索过滤掉目标段时先清空搜索，让目标行渲染出来
    if (query.trim() && !visibleSegments.some((seg) => seg.idx === idx)) setQuery('');
    setPulsedIdx(idx);
    setReading(false);
    const raf = window.requestAnimationFrame(() => {
      scrollRowIntoView(idx, true);
    });
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setPulsedIdx(null);
    }, CUE_PULSE_DURATION_MS);
    return () => {
      window.cancelAnimationFrame(raf);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = null;
    };
    // 字幕可能晚于定位请求到达；目标 idx 到位后才启动脉冲，不因无关段更新反复闪烁。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pulsedCue?.nonce, pulseTargetIdx]);

  const renderList = (rows: readonly TranscriptSegment[], inactive = false) => (
    <ul
      ref={inactive ? undefined : activeListRef}
      aria-label={t('learningHub:mediaTranscript.listLabel')}
      hidden={inactive}
      className="space-y-0.5 pb-2"
    >
      {rows.map((seg) => (
        <TranscriptRow
          key={seg.idx}
          seg={seg}
          active={seg.idx === activeSegmentIdx}
          pattern={inactive ? null : pattern}
          matched={!inactive && searching && seg.idx === matchIdx}
          onSeek={handleSeekRow}
          onCopy={handleCopySegment}
          selecting={selecting}
          selected={sameCue(seg, selection.get(seg.idx))}
          onToggle={selecting ? handleToggle : undefined}
          textSize={textSize}
          onExcerptDragStart={interop ? handleExcerptDragStart : undefined}
          onExcerptDragEnd={interop ? handleExcerptDragEnd : undefined}
          pulsed={pulsedIdx === seg.idx}
          backlinks={cueBacklinks?.get(seg.idx)}
          branchTint={cueBranchTints?.get(seg.idx)}
        />
      ))}
    </ul>
  );

  const compactStatus = shortPanel && selecting && layout === 'bottom';
  const running = status === 'running' || status === 'queued';
  const stageKey = progress?.stage && STAGE_KEYS.has(progress.stage) ? progress.stage : 'unknown';
  const percent = progress
    ? Math.round(
        progress.totalSegments > 0
          ? (progress.completedSegments / progress.totalSegments) * 100
          : progress.percent,
      )
    : 0;

  return (
    <section
      aria-label={t('learningHub:mediaTranscript.panelTitle')}
      className={cn(
        'flex min-h-0 flex-col bg-background',
        bordered && (layout === 'side' ? 'border-l border-border/35' : 'border-t border-border/35'),
        className,
      )}
    >
      {/* 匹配导航和输入框一起换行，触屏始终保留 44px 点击区域。 */}
      <div className={cn(
        'flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border/25 px-3 py-1 [@media(pointer:coarse)]:gap-y-0',
        selecting && 'max-sm:py-[2px]',
      )}>
        {!hideTitle && (
          <h3 className="shrink-0 text-sm font-medium text-foreground">
            {t('learningHub:mediaTranscript.panelTitle')}
          </h3>
        )}
        <div className={cn(
          'flex min-w-[min(100%,138px)] flex-1 items-center [@media(pointer:coarse)]:min-w-[min(100%,224px)]',
          selecting && !searching && 'max-sm:!min-w-0',
        )}>
          <div className="relative flex min-w-0 flex-1 items-center">
            <MagnifyingGlass
              size={13}
              className="pointer-events-none absolute left-2.5 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              enterKeyHint="search"
              onChange={(e) => changeQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isComposingKeyEvent(e) || e.altKey || e.metaKey || e.ctrlKey) return;
                if (e.key === 'Escape' && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  changeQuery('');
                } else if (e.key === 'Enter' && searching && !selecting) {
                  e.preventDefault();
                  e.stopPropagation();
                  jumpMatch(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder={t('learningHub:mediaTranscript.searchPlaceholder')}
              aria-label={t('learningHub:mediaTranscript.searchLabel')}
              className={cn(
                'h-7 w-full min-w-0 rounded-md border border-border/30 bg-foreground/[0.025] pl-7 pr-7 text-xs text-foreground',
                'placeholder:text-muted-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:pr-11 [@media(pointer:coarse)]:text-base',
                'outline-none focus-visible:ring-2 focus-visible:ring-ring/30',
                '[&::-webkit-search-cancel-button]:hidden',
              )}
            />
            {query && (
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => changeQuery('')}
                aria-label={t('learningHub:mediaTranscript.clearSearch')}
                className="absolute right-0 z-10 h-7 w-7 rounded text-muted-foreground hover:text-foreground"
              >
                <X size={11} aria-hidden="true" />
              </DsButton>
            )}
          </div>
          {searching && !selecting && ([-1, 1] as const).map((step) => {
            const previous = step < 0;
            const shortcut = previous ? 'Shift+Enter' : 'Enter';
            const Icon = previous ? CaretUp : CaretDown;
            const label = t(previous ? 'learningHub:mediaTranscript.previousMatch' : 'learningHub:mediaTranscript.nextMatch');
            return (
              <DsButton
                key={step}
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                aria-label={label}
                aria-keyshortcuts={shortcut}
                title={t('common:label_with_shortcut', { label, shortcut })}
                disabled={!visibleSegments.length}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpMatch(step)}
                className="h-7 w-7 shrink-0"
              >
                <Icon size={15} aria-hidden="true" />
              </DsButton>
            );
          })}
        </div>
        <div className={cn('ml-auto flex shrink-0 items-center gap-1 [@media(pointer:coarse)]:flex-auto', selecting && 'max-sm:!flex-none')}>
          <span aria-live="polite" className="mr-auto shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
            {selecting
              ? t('learningHub:mediaTranscript.selectedCount', { count: selectedSegments.length })
              : searching
              ? matchIndex >= 0
                ? `${matchIndex + 1} / ${visibleSegments.length}`
                : t('learningHub:mediaTranscript.searchResults', { count: visibleSegments.length })
              : t('learningHub:mediaTranscript.segmentCount', { count: displaySegments.length })}
          </span>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={cycleTextSize}
            aria-label={t('learningHub:mediaTranscript.textSize', { size: t(`learningHub:mediaTranscript.textSizeLabel.${textSize}`) })}
            title={t('learningHub:mediaTranscript.textSize', { size: t(`learningHub:mediaTranscript.textSizeLabel.${textSize}`) })}
            data-transcript-text-size={textSize}
            className={cn('h-7 w-7', selecting && 'max-sm:!hidden')}
          >
            <TextAa size={14} aria-hidden="true" />
          </DsButton>
          {canSelect && (
            <DsButton
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => {
                if (selecting) exitSelecting();
                else { setReading(true); setSelecting(true); }
              }}
              disabled={!selecting && doneCount === 0}
              aria-pressed={selecting}
              aria-label={selecting ? t('learningHub:mediaTranscript.selectDone') : t('learningHub:mediaTranscript.selectMode')}
              title={selecting ? t('learningHub:mediaTranscript.selectDone') : t('learningHub:mediaTranscript.selectMode')}
              data-transcript-select-toggle=""
              className={cn(
                'h-7 w-7',
                selecting && 'bg-primary/10 text-primary',
              )}
            >
              <ListChecks size={14} aria-hidden="true" />
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={handleFollow}
            disabled={activeSegmentIdx < 0}
            aria-label={t('learningHub:mediaTranscript.follow')}
            title={t('learningHub:mediaTranscript.follow')}
            className={cn('h-7 w-7', reading && 'bg-primary/10 text-primary', selecting && 'max-sm:!hidden')}
          >
            <Crosshair size={14} aria-hidden="true" />
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={handleCopyAll}
            disabled={!copyableCount}
            aria-label={copyLabel}
            title={copyLabel}
            className={cn('h-7 w-7', selecting && 'max-sm:!hidden')}
          >
            <Copy size={14} aria-hidden="true" />
          </DsButton>
        </div>
      </div>

      {/* 状态条：进行中 / 部分完成 / 失败 */}
      {running && (
        <div className="shrink-0 border-y border-border/35 bg-foreground/[0.025] px-3 py-2" role="status" aria-live="polite">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <CircleNotch size={13} className="animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />
            <span className="truncate">
              {status === 'queued' || progress?.stage === 'queued'
                ? t('learningHub:mediaTranscript.queued')
                : t(`learningHub:mediaTranscript.stage.${stageKey}`)}
            </span>
            {progress && progress.totalSegments > 0 && (
              <span className="font-mono tabular-nums">
                {t('learningHub:mediaTranscript.progressCount', {
                  completed: progress.completedSegments,
                  total: progress.totalSegments,
                })}
              </span>
            )}
            <div className="flex-1" />
            {onCancel && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={onCancel}
                disabled={cancelling}
                className="h-7 px-2 text-xs"
              >
                {t('learningHub:mediaTranscript.cancel')}
              </DsButton>
            )}
          </div>
          <div
            className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-foreground/[0.06]"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t('learningHub:mediaTranscript.running')}
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
      )}
      {!running && (status === 'partial' || status === 'failed') && (
        <div className={cn(
          'flex shrink-0 items-center gap-2 border-y border-border/35 bg-foreground/[0.025] px-3 py-2 text-xs',
          compactStatus && 'max-sm:py-0.5 max-sm:[&>span]:truncate',
        )} role="status">
          <span className={cn('min-w-0 flex-1', status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
            {status === 'failed'
              ? error || t('learningHub:mediaTranscript.failedHint')
              : t('learningHub:mediaTranscript.partialHint', { count: unfinishedCount })}
          </span>
          {onRetry && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={onRetry}
              disabled={retrying}
              className={cn('h-7 shrink-0 px-2 text-xs', compactStatus && 'max-sm:!hidden')}
            >
              <ArrowClockwise size={12} aria-hidden="true" />
              {t('learningHub:mediaTranscript.retryFailed')}
            </DsButton>
          )}
        </div>
      )}

      {/* 列表 */}
      <div className="transcript-results">
        <div
          ref={listRef}
          onScroll={(e) => {
            if (position.current && 'offset' in position.current) {
              position.current = readingPosition(e.currentTarget) ?? position.current;
            }
          }}
          onWheel={markUserScroll}
          onPointerDown={(e) => { if (e.target === e.currentTarget) markUserScroll(); }}
          onKeyDown={(e) => {
            if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab'].includes(e.key)) markUserScroll();
          }}
          onTouchMove={markUserScroll}
          onMouseUp={interop?.autoExcerptActive ? handleListMouseUp : undefined}
          className={cn('relative min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1', selecting && 'max-sm:py-px')}
        >
          {emptyResults && (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">
              {searching
                ? t('learningHub:mediaTranscript.noMatches')
                : running
                  ? t('learningHub:mediaTranscript.emptyRunning')
                  : null}
            </p>
          )}
          {separateResults && !emptyResults && renderList(visibleSegments)}
          {separateResults
            ? renderList(displaySegments, true)
            : !emptyResults && renderList(visibleSegments)}
        </div>

        {pattern && visibleSegments.length > 0 && (
          <TranscriptMatchRail viewport={listRef} segments={visibleSegments}
            pattern={pattern} current={matchIdx} onLocate={locateMatch} />
        )}
      </div>
      {/* 移动端长按选词 / 桌面划词快捷操作条 */}
      {!selecting && nativeSelection && (
        <div
          data-testid="transcript-text-selection-bar"
          onMouseDown={(e) => e.preventDefault()}
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border/35 bg-background/95 px-3 py-2 pb-[calc(0.5rem+var(--mobile-safe-area-bottom,0px))] backdrop-blur-sm"
          role="toolbar"
          aria-label={t('learningHub:mediaTranscript.textSelectionToolbar', { defaultValue: '选中字幕操作' })}
        >
          <span className="mr-auto max-w-[140px] truncate text-xs text-muted-foreground">
            {nativeSelection.text}
          </span>
          {onTranslateSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runNativeAction(onTranslateSelection)}
              className="gap-1.5"
            >
              <Translate size={14} aria-hidden="true" />
              {t('learningHub:mediaTranscript.translateSelection', { defaultValue: '查词翻译' })}
            </DsButton>
          )}
          {onSaveNoteFromSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runNativeAction(onSaveNoteFromSelection)}
              className="gap-1.5"
            >
              <NotePencil size={14} aria-hidden="true" />
              {t('learningHub:mediaTranscript.timestampNote', { defaultValue: '时间戳笔记' })}
            </DsButton>
          )}
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => runNativeAction((_, text) => { void copy(text); })}
            className="gap-1.5"
          >
            <Copy size={14} aria-hidden="true" />
            {t('common:actions.copy', { defaultValue: '复制' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            iconOnly
            onClick={clearNativeSelection}
            aria-label={t('common:close', { defaultValue: '关闭' })}
          >
            <X size={14} aria-hidden="true" />
          </DsButton>
        </div>
      )}

      {/* 选段操作条 */}
      {selecting && (
        <div
          className={cn(
            'flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border/35 bg-background/90 backdrop-blur-sm px-3 py-2 pb-[calc(0.5rem+var(--mobile-safe-area-bottom,0px))]',
            hiddenSelection.length === 0 && 'max-sm:flex-nowrap max-sm:gap-0 max-sm:px-1 max-sm:pt-1 max-sm:[&>button]:flex-1 max-sm:[&>button]:!min-w-0 max-sm:[&>button]:!px-0 max-sm:[&>button]:flex-col max-sm:[&>button]:!gap-0.5 max-sm:[&>button]:!text-xs',
          )}
          role="toolbar"
          aria-label={t('learningHub:mediaTranscript.selectionToolbar')}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              exitSelecting();
            }
          }}
        >
          <span className={cn('mr-auto text-xs tabular-nums text-muted-foreground', hiddenSelection.length === 0 && 'max-sm:hidden')} aria-live="polite">
            {hiddenSelection.length > 0
              ? t('learningHub:mediaTranscript.hiddenSelection', { total: selectedSegments.length, count: hiddenSelection.length })
              : !selectedSegments.length && t('learningHub:mediaTranscript.selectHint')}
          </span>
          {hiddenSelection.length > 0 && (
            <DsButton variant="outline" size="sm" onClick={revealSelection}>
              {t('learningHub:mediaTranscript.reviewSelection')}
            </DsButton>
          )}
          {hiddenSelection.length === 0 && onQuoteSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runSelectionAction(onQuoteSelection)}
              aria-label={t('learningHub:mediaTranscript.quoteSelection')}
              disabled={!selectionReady}
              className="gap-1.5"
            >
              <ChatCircleText size={14} aria-hidden="true" />
              <span className="max-sm:hidden">{t('learningHub:mediaTranscript.quoteSelection')}</span>
              <span className="sm:hidden">{t('learningHub:mediaTranscript.shortQuote')}</span>
            </DsButton>
          )}
          {hiddenSelection.length === 0 && onTranslateSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runSelectionAction(onTranslateSelection)}
              aria-label={t('learningHub:mediaTranscript.translateSelection')}
              disabled={!selectionReady}
              className="gap-1.5"
            >
              <Translate size={14} aria-hidden="true" />
              <span className="max-sm:hidden">{t('learningHub:mediaTranscript.translateSelection', { defaultValue: '查词翻译' })}</span>
              <span className="sm:hidden">{t('learningHub:mediaTranscript.shortTranslate')}</span>
            </DsButton>
          )}
          {hiddenSelection.length === 0 && onSaveNoteFromSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runSelectionAction(onSaveNoteFromSelection)}
              aria-label={t('learningHub:mediaTranscript.timestampNote')}
              disabled={!selectionReady}
              className="gap-1.5"
            >
              <NotePencil size={14} aria-hidden="true" />
              <span className="max-sm:hidden">{t('learningHub:mediaTranscript.timestampNote', { defaultValue: '时间戳笔记' })}</span>
              <span className="sm:hidden">{t('learningHub:mediaTranscript.shortNote')}</span>
            </DsButton>
          )}
          {hiddenSelection.length === 0 && onMakeCardsFromSelection && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => runSelectionAction(onMakeCardsFromSelection)}
              aria-label={t('learningHub:mediaTranscript.cardsFromSelection')}
              disabled={!selectionReady}
              className="gap-1.5"
            >
              <CardsThree size={14} aria-hidden="true" />
              <span className="max-sm:hidden">{t('learningHub:mediaTranscript.cardsFromSelection')}</span>
              <span className="sm:hidden">{t('learningHub:mediaTranscript.shortCards')}</span>
            </DsButton>
          )}
        </div>
      )}
    </section>
  );
};

export default TranscriptPanel;

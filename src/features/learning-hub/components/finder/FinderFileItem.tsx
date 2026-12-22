import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pageSummary } from '@/dstu/searchLocations';
import { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import { formatDistanceToNow } from 'date-fns';
import { zhCN, enUS } from 'date-fns/locale';
import { Star, DotsThree, Check, ArrowCounterClockwise, Trash } from '@phosphor-icons/react';
import {
  AudioFileIcon,
  DocxFileIcon,
  GenericFileIcon,
  ImageFileIcon,
  IllustratedNoteIcon,
  IllustratedTextbookIcon,
  IllustratedExamIcon,
  IllustratedEssayIcon,
  IllustratedTranslationIcon,
  IllustratedMindmapIcon,
  IllustratedFolderIcon,
  IllustratedImageIcon,
  IllustratedGenericFileIcon,
  NoteIcon,
  PdfFileIcon,
  PptxFileIcon,
  VideoFileIcon,
  XlsxFileIcon,
  getFileTypeIconByMime,
  type ResourceIconProps,
} from '../../icons';
import { searchExcerpt } from '@/shared/notes/searchExcerpt';
import { cn } from '@/lib/utils';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import type { DstuNode, DstuNodeType } from '@/dstu/types';
import type { ViewMode } from '../../stores/finderStore';
import { useFinderItemMenu } from './useFinderItemMenu';
import { InlineEditText } from '../InlineEditText';
import { localizeEssayTitle } from '@/essay-grading/modeI18n';
import { renderProceduralTextCoverDataUrl } from '../../utils/proceduralTextCover';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { useBreakpoint } from '@/hooks/useBreakpoint';

export interface FinderFileItemProps {
  item: DstuNode;
  viewMode: ViewMode;
  isSelected: boolean;
  /** ★ 当前在应用面板中打开（高亮显示） */
  isActive?: boolean;
  onSelect: (mode: 'single' | 'toggle' | 'range') => void;
  onOpen: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  isDragOverlay?: boolean;
  isDragging?: boolean;
  /** 拖拽悬停在此项上（只对文件夹有效） */
  isDropTarget?: boolean;
  /** spring-load 预备高亮（悬停文件夹倒计时中） */
  isSpringLoading?: boolean;
  /** 是否正在内联编辑 */
  isEditing?: boolean;
  /** 内联编辑确认回调 */
  onEditConfirm?: (newName: string) => void;
  /** 内联编辑取消回调 */
  onEditCancel?: () => void;
  /** ★ 紧凑模式（隐藏时间和大小列） */
  compact?: boolean;
  /** ★ 高亮标记（如已关联/已选中） */
  isHighlighted?: boolean;
  /** ★ 多选模式：触屏单击只切换选中，不再同时触发打开（避免文件夹 toggle+导航双触发） */
  multiSelectMode?: boolean;
  /** 仅显示用名称（如记忆系统文件夹本地化）；内联重命名仍编辑 item.name */
  displayName?: string;
  /** 回收站视图：展示显式行内「恢复」「永久删除」操作 */
  isTrashView?: boolean;
  onRestore?: () => void;
  onPermanentDelete?: () => void;
}

interface SortableFinderFileItemProps extends FinderFileItemProps {
  id: string;
  enableDrag?: boolean;
  /** 是否有活跃拖拽会话；false 时强制清零 isDropTarget/isSpringLoading 防止残留边框 */
  isDragActive?: boolean;
}

/** 有类型标签的资源类型（folder 不显示标签）；文案走 i18n indexStatus.resourceType.* */
const LABELED_TYPES: ReadonlySet<DstuNodeType> = new Set([
  'note', 'textbook', 'exam', 'translation', 'essay', 'image', 'file', 'mindmap', 'retrieval',
] as DstuNodeType[]);

// ★ 记忆系统改造：从笔记 tags 中提取记忆元数据（文案走 i18n finder.memoryMeta.*）
const MEMORY_TYPE_STYLES: Record<string, string> = {
  fact: 'bg-info/10 text-info',
  study: 'bg-success/10 text-success',
  note: 'bg-primary/10 text-primary',
};
const MEMORY_PURPOSE_STYLES: Record<string, string> = {
  internalized: 'bg-warning/10 text-warning',
  supplementary: 'bg-muted text-muted-foreground',
  systemic: 'bg-destructive/10 text-destructive',
};

function extractMemoryMeta(item: DstuNode) {
  if (item.type !== 'note' || item.metadata?.isMemory === false) return null;
  const rawTags = item.metadata?.tags;
  const tags = Array.isArray(rawTags) ? rawTags.filter((tag): tag is string => typeof tag === 'string') : [];
  const typeTag = tags.find(t => t.startsWith('_type:'));
  // Browsing older lists can still show their explicit type. Only the host's
  // placement check establishes the source or implies an untagged fact.
  if (!typeTag && item.metadata?.isMemory !== true) return null;
  const type = typeTag ? typeTag.slice(6).trim().toLowerCase() : 'fact';
  const memoryType = Object.hasOwn(MEMORY_TYPE_STYLES, type) ? type : undefined;
  if (!memoryType && item.metadata?.isMemory !== true) return null;
  const purposeTag = tags.find(t => t.startsWith('_purpose:'));
  const memoryPurpose = purposeTag ? purposeTag.slice(9).trim().toLowerCase() : 'memorized';
  const isImportant = tags.includes('_important');
  return { memoryType, memoryPurpose, isImportant };
}

/** 自定义 SVG 图标映射 */
const TYPE_CUSTOM_ICONS: Record<DstuNodeType, React.FC<ResourceIconProps>> = {
  folder: IllustratedFolderIcon,
  note: IllustratedNoteIcon,
  textbook: IllustratedTextbookIcon,
  exam: IllustratedExamIcon,
  translation: IllustratedTranslationIcon,
  essay: IllustratedEssayIcon,
  image: IllustratedImageIcon,
  file: IllustratedGenericFileIcon,
  retrieval: IllustratedGenericFileIcon,
  mindmap: IllustratedMindmapIcon,
};

const FILE_EXT_ICONS: ReadonlyArray<[RegExp, React.FC<ResourceIconProps>]> = [
  [/\.pdf$/i, PdfFileIcon],
  [/\.(?:docx?|rtf|odt)$/i, DocxFileIcon],
  [/\.(?:pptx?|key|odp)$/i, PptxFileIcon],
  [/\.(?:xlsx?|csv|tsv|ods)$/i, XlsxFileIcon],
  [/\.(?:mp3|wav|m4a|aac|ogg|oga|opus|flac|wma)$/i, AudioFileIcon],
  [/\.(?:mp4|mov|mkv|webm|avi|m4v|flv|bilibili)$/i, VideoFileIcon],
  [/\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i, IllustratedImageIcon],
  [/\.(?:srt|vtt|ass|ssa|lrc|txt|md|markdown)$/i, NoteIcon],
];

/**
 * 为资源节点解析对应图标：
 * 普通 `file` 节点按预览类型、扩展名与 MIME 分流到专用格式图标，
 * 避免音视频、字幕、表格与 Office 文档在网格/列表中全部撞脸。
 */
export function resolveFinderItemIcon(item: DstuNode): React.FC<ResourceIconProps> {
  if (item.type !== 'file') {
    return TYPE_CUSTOM_ICONS[item.type] || IllustratedGenericFileIcon;
  }

  switch (item.previewType) {
    case 'pdf':
      return PdfFileIcon;
    case 'docx':
      return DocxFileIcon;
    case 'pptx':
      return PptxFileIcon;
    case 'xlsx':
      return XlsxFileIcon;
    case 'audio':
      return AudioFileIcon;
    case 'video':
      return VideoFileIcon;
    case 'image':
      return IllustratedImageIcon;
    default:
      break;
  }

  const candidateNames = [
    item.name,
    typeof item.metadata?.fileName === 'string' ? item.metadata.fileName : '',
    typeof item.metadata?.originalName === 'string' ? item.metadata.originalName : '',
  ];
  for (const rawName of candidateNames) {
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    for (const [pattern, icon] of FILE_EXT_ICONS) {
      if (pattern.test(trimmed)) return icon;
    }
  }

  const rawMime =
    (typeof item.metadata?.mimeType === 'string' && item.metadata.mimeType)
    || (typeof item.metadata?.mime_type === 'string' && item.metadata.mime_type)
    || '';
  if (rawMime) {
    if (rawMime.toLowerCase().includes('csv')) return XlsxFileIcon;
    const byMime = getFileTypeIconByMime(rawMime);
    if (byMime === ImageFileIcon) return IllustratedImageIcon;
    if (byMime !== GenericFileIcon) return byMime;
  }

  return IllustratedGenericFileIcon;
}

export { splitFilenameForMiddleEllipsis } from '@/utils/splitFilenameForMiddleEllipsis';

type GridNameLayout = 'wrap' | 'trim' | 'split';
const gridNameListeners = new WeakMap<Element, (layout: GridNameLayout) => void>();
let gridNameObserver: ResizeObserver | undefined;

/** Observe a natural caption independent of the clipped display. A single
 * observer serves only the mounted rows and never resizes its own targets. */
function GridFilename({ parts, title, className }: {
  parts: { head: string; tail: string };
  title: string;
  className: string;
}) {
  const ref = React.useRef<HTMLSpanElement>(null);
  const [layout, setLayout] = useState<GridNameLayout>('wrap');
  const { head, tail } = parts;
  useEffect(() => {
    const probe = ref.current;
    if (!probe || typeof ResizeObserver === 'undefined') return;
    gridNameObserver ??= new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        const line = Number.parseFloat(getComputedStyle(target).lineHeight);
        const mode = target.scrollWidth > target.clientWidth ? 'split'
          : contentRect.height > Math.ceil(2 * line) ? 'trim' : 'wrap';
        gridNameListeners.get(target)?.(mode);
      }
    });
    gridNameListeners.set(probe, setLayout);
    gridNameObserver.observe(probe);
    return () => {
      gridNameObserver?.unobserve(probe);
      gridNameListeners.delete(probe);
    };
  }, [head, tail]);

  const dot = tail.lastIndexOf('.');
  return (
    <span className="relative block text-xs leading-[1.25]">
      <span
        ref={ref}
        aria-hidden="true"
        className="pointer-events-none invisible absolute inset-x-1 top-0 [overflow-wrap:anywhere] before:content-[attr(data-head)] after:whitespace-nowrap after:content-[attr(data-tail)]"
        data-head={head}
        data-tail={tail}
      />
      <span title={title} className={cn(className, 'line-clamp-2')}>
        {layout === 'split' && dot > 0 ? (
          <>
            <span className="flex"><span className="truncate">{head}</span><span className="shrink-0">{tail.slice(0, dot)}</span></span>
            <span>{tail.slice(dot)}</span>
          </>
        ) : (
          <>
            <span className={layout === 'trim' ? 'block truncate' : undefined}>{head}</span>
            <span>{tail}</span>
          </>
        )}
      </span>
    </span>
  );
}

/**
 * FinderFileItem - 文件列表项组件
 * 
 * 使用 React.memo 优化，避免父组件重渲染时不必要的子组件重渲染
 * 比较策略：默认浅比较（props 中的回调应由父组件使用 useCallback 稳定化）
 */
export const FinderFileItem = React.memo(function FinderFileItem({
  item,
  viewMode,
  isSelected,
  isActive = false,
  onSelect,
  onOpen,
  onContextMenu,
  isDragOverlay = false,
  isDragging = false,
  isDropTarget = false,
  isSpringLoading = false,
  isEditing = false,
  onEditConfirm,
  onEditCancel,
  compact = false,
  isHighlighted = false,
  multiSelectMode = false,
  displayName,
  isTrashView = false,
  onRestore,
  onPermanentDelete,
}: FinderFileItemProps) {
  const { t, i18n } = useTranslation(['learningHub', 'common']);
  const [confirmingPermanentDelete, setConfirmingPermanentDelete] = useState(false);

  useEffect(() => {
    setConfirmingPermanentDelete(false);
  }, [item.id, isTrashView, isEditing]);

  useEffect(() => {
    if (!confirmingPermanentDelete) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setConfirmingPermanentDelete(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [confirmingPermanentDelete]);

  const permanentDeleteLabel = t('common:delete_permanently', { defaultValue: '彻底删除' });
  const cancelLabel = t('common:cancel', { defaultValue: '取消' });
  const CustomIcon = resolveFinderItemIcon(item);
  const isFavorite = Boolean(item.metadata?.isFavorite);
  const snippet = typeof item.metadata?.snippet === 'string' ? item.metadata.snippet : undefined;
  const excerpt = typeof item.metadata?.snippetQuery === 'string'
    ? searchExcerpt(snippet, item.metadata.snippetQuery) : null;
  const pages = pageSummary(item);
  const matchSource = item.metadata?.matchSource as string | undefined;
  // ★ 记忆系统改造：提取记忆元数据
  const memoryMeta = extractMemoryMeta(item);
  const memorySource = memoryMeta && item.metadata?.isMemory === true
    ? t('learningHub:finder.memoryMeta.source') : undefined;
  const indexLabel = matchSource === 'index' ? t('learningHub:finder.matchFromIndex') : undefined;
  // 浏览时轻点打开，长按菜单。多选时长按留给拖动。
  const isTouchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const { isSmallScreen } = useBreakpoint();
  const menu = useFinderItemMenu(onContextMenu, isEditing || isDragOverlay || multiSelectMode);
  // 移动壳（<768）即使用鼠标，列表也走加高行；真实触屏（含横屏）同样加高
  const useComfortableList = isTouchPrimary || isSmallScreen;
  // Some Android WebViews report a fine pointer and keep :hover after a tap.
  const idleCheckbox = isTouchPrimary
    ? 'pointer-events-none opacity-0 focus-visible:opacity-100'
    : 'opacity-0 group-hover/select:opacity-100 focus-visible:opacity-100';

  const handleClick = useCallback((e: React.MouseEvent) => {
    // 编辑模式下不处理点击事件
    if (isEditing) return;
    
    e.stopPropagation();
    const rowEl = (e.currentTarget as HTMLElement | null)?.closest('[data-finder-item]') as HTMLElement | null;
    rowEl?.focus({ preventScroll: true });
    if (e.metaKey || e.ctrlKey) {
      onSelect('toggle');
    } else if (e.shiftKey) {
      onSelect('range');
    } else if (isTouchPrimary) {
      if (multiSelectMode || isTrashView) {
        // 多选模式或回收站：触屏单击只切换选中，不触发打开
        onSelect('toggle');
      } else {
        // 移动端范式：单击 = 打开（文件夹进入 / 文件打开），活跃态由 activeFileId 表达，不残留单选批量栏
        onOpen();
      }
    } else {
      onSelect('single');
    }
  }, [isEditing, isTouchPrimary, multiSelectMode, isTrashView, onSelect, onOpen]);

  const handleDoubleClick = useCallback((e: React.MouseEvent) => {
    // A second tap must not bypass selection/trash or open a second copy.
    if (isEditing) return;
    e.stopPropagation();
    if (!isTouchPrimary) onOpen();
  }, [isEditing, isTouchPrimary, onOpen]);

  const handleEditConfirm = useCallback((newName: string) => {
    onEditConfirm?.(newName);
  }, [onEditConfirm]);

  const handleEditCancel = useCallback(() => {
    onEditCancel?.();
  }, [onEditCancel]);

  // 格式化相对时间（locale 跟随界面语言）
  const relativeTime = useMemo(() => formatDistanceToNow(item.updatedAt, { 
    addSuffix: true, 
    locale: i18n.language?.startsWith('zh') ? zhCN : enUS 
  }), [item.updatedAt, i18n.language]);

  const compactTime = useMemo(() => {
    const diffSec = Math.max(0, Math.floor((Date.now() - item.updatedAt) / 1000));
    const isZh = i18n.language?.startsWith('zh');
    if (diffSec < 60) return isZh ? '刚刚' : 'now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return isZh ? `${diffMin}分` : `${diffMin}m`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return isZh ? `${diffHour}时` : `${diffHour}h`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay < 30) return isZh ? `${diffDay}天` : `${diffDay}d`;
    const date = new Date(item.updatedAt);
    return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }, [item.updatedAt, i18n.language]);

  const typeLabel = LABELED_TYPES.has(item.type)
    ? t(`learningHub:indexStatus.resourceType.${item.type}`)
    : undefined;
  const childCountLabel = item.type === 'folder' && item.childCount !== undefined
    ? t('learningHub:finder.childCount', { count: item.childCount })
    : undefined;
  // 仅展示用名称（重命名编辑框仍用库内原名 item.name）：调用方传入的显示名（如记忆系统文件夹本地化）优先；
  // 旧作文标题里落库的中文预置模式名按界面语言显示
  const shownName = displayName || (item.type === 'essay' ? localizeEssayTitle(item.name, t) : item.name);
  // 回收站的笔记标题仍沿用原始可换行文本，便于检查和恢复。
  const middleEllipsisParts = useMemo(
    () => isTrashView && !['file', 'image', 'textbook'].includes(item.type)
      ? null
      : splitFilenameForMiddleEllipsis(shownName),
    [isTrashView, item.type, shownName],
  );
  const fileVersion = displayName && displayName !== item.name && (item.type === 'file' || item.type === 'textbook')
    ? new Date(item.createdAt).toLocaleString(i18n.language)
    : undefined;
  const titleWithSource = memorySource ? `${shownName} · ${memorySource}` : shownName;
  const rowTitle = snippet
    ? `${titleWithSource}\n${indexLabel ? `${indexLabel} ` : ''}${snippet}`
    : fileVersion ? `${shownName} · ${fileVersion}` : titleWithSource;

  if (viewMode === 'list') {
    const activeDropTarget = isDropTarget && item.type === 'folder';
    const activeSpringLoading = isSpringLoading && item.type === 'folder' && !activeDropTarget;
    return (
      <div
        data-drop-target={activeDropTarget ? 'true' : undefined}
        data-spring-loading={activeSpringLoading ? 'true' : undefined}
        className={cn(
          // 触屏/移动壳行高 64px（LIST_ITEM_HEIGHT_TOUCH），用 px 而非 rem，避免根字号把 4rem 缩成 56px
          "@container/finder-row group group/select relative flex h-full min-h-10 min-w-0 overflow-hidden items-center gap-2 px-3 py-1.5 cursor-default select-none",
          "max-md:min-h-[64px] max-md:gap-2.5 max-md:px-3.5 max-md:py-2",
          "[@media(pointer:coarse)]:min-h-[64px] [@media(pointer:coarse)]:gap-2.5 [@media(pointer:coarse)]:px-3.5 [@media(pointer:coarse)]:py-2",
          "transition-[background-color,opacity] duration-100 ease-out",
          // 触屏按压即时反馈（无 hover 心智，点按瞬间需要可见响应）
          !isSelected && (isTouchPrimary
            ? "active:bg-[var(--interactive-hover)]"
            : "hover:bg-[var(--interactive-hover)]/70"),
          isSelected && "bg-primary text-primary-foreground",
          isActive && !isSelected && "bg-[var(--interactive-selected)]",
          isDragging && "opacity-40",
          isDragOverlay && "bg-primary text-primary-foreground shadow-lg",
          activeDropTarget && "outline outline-2 outline-primary outline-offset-[-2px] bg-primary/10",
          activeSpringLoading && "outline outline-2 outline-primary/60 outline-offset-[-2px] bg-primary/10"
        )}
        title={rowTitle}
        onClick={handleClick}
        onDoubleClick={handleDoubleClick}
        {...menu}
      >
        
        {/* 多选勾选框：空闲态脱离文档流悬停叠放，避免常态白占 24px 左侧死区 */}
        <button
          type="button"
          role="checkbox"
          aria-checked={isSelected}
          data-testid="finder-item-select-checkbox"
          aria-label={t('learningHub:finder.multiSelect.selectItem', {
            name: shownName,
            defaultValue: '选择 {{name}}',
          })}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onSelect('toggle');
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className={cn(
            'flex h-4 w-4 items-center justify-center rounded border transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            isSelected
              ? cn('relative shrink-0 opacity-100 border-primary-foreground/80 bg-primary-foreground text-primary', coarseHitClassForBadge16)
              : multiSelectMode
                ? cn('relative shrink-0 opacity-100 border-border bg-background/80 text-transparent hover:border-primary/70', coarseHitClassForBadge16)
                : cn('absolute left-1.5 top-1/2 -translate-y-1/2 z-10 border-border bg-background/95 shadow-xs text-transparent hover:border-primary/70', idleCheckbox),
          )}
        >
          {isSelected && <Check size={11} strokeWidth={3} aria-hidden="true" />}
        </button>

        {/* 自定义 SVG 图标 */}
        <div className="shrink-0">
          <CustomIcon size={useComfortableList ? 28 : 24} />
        </div>
        
        {/* 已关联标记 */}
        {isHighlighted && (
          <div className="shrink-0 flex items-center justify-center w-4 h-4 rounded-full bg-primary text-primary-foreground">
            <Check size={10} strokeWidth={3} />
          </div>
        )}

        {/* 名称 + 收藏（窄屏/触屏下第二行紧凑展示类型与修改时间，避免右侧元数据挤压主标题） */}
        <div className="flex-1 min-w-0 flex flex-col justify-center gap-0.5" title={isEditing ? undefined : rowTitle}>
          <div className="min-w-0 flex items-center gap-1.5">
            {!isEditing && middleEllipsisParts ? (
              <span
                data-middle-ellipsis="true"
                className={cn(
                  'min-w-0 flex-1 inline-flex items-baseline text-ui font-normal',
                  'max-md:!text-base max-md:leading-5 [@media(pointer:coarse)]:!text-base [@media(pointer:coarse)]:leading-5',
                  isSelected ? 'text-primary-foreground' : 'text-foreground/90'
                )}
              >
                <span className="min-w-0 truncate">{middleEllipsisParts.head}</span>
                <span className="shrink-0 whitespace-pre">{middleEllipsisParts.tail}</span>
              </span>
            ) : (
              <InlineEditText
                value={item.name}
                displayValue={shownName}
                isEditing={isEditing}
                onConfirm={handleEditConfirm}
                onCancel={handleEditCancel}
                selectNameOnly={item.type !== 'folder'}
                ariaLabel={
                  item.type === 'folder' && !item.name.trim()
                    ? t('learningHub:finder.toolbar.newFolder')
                    : t('learningHub:contextMenu.rename')
                }
                placeholder={item.type === 'folder' ? t('learningHub:finder.toolbar.newFolder') : undefined}
                textClassName={cn(
                  'min-w-0 flex-1 truncate block text-ui font-normal',
                  'max-md:!text-base max-md:leading-5 [@media(pointer:coarse)]:!text-base [@media(pointer:coarse)]:leading-5',
                  isSelected ? 'text-primary-foreground' : 'text-foreground/90'
                )}
                // 统一 16px：<16px 的输入框在 iOS 聚焦时会触发页面自动缩放
                inputClassName="h-6 text-ui max-md:!h-9 max-md:!text-base [@media(pointer:coarse)]:!h-9 [@media(pointer:coarse)]:!text-base"
              />
            )}
            {isFavorite && (
              <Star size={useComfortableList ? 14 : 12} className="text-warning shrink-0" />
            )}
            {/* ★ 记忆 badge */}
            {memoryMeta && !isEditing && (
              <>
                <span className={cn('px-1 py-0 rounded text-2xs font-medium shrink-0 whitespace-nowrap',
                  isSelected ? 'bg-primary-foreground/15 text-primary-foreground' : memoryMeta.memoryType ? MEMORY_TYPE_STYLES[memoryMeta.memoryType] : 'bg-muted')}>
                  {memorySource}
                  {memoryMeta.memoryType && <span className={memorySource ? 'hidden @[270px]/finder-row:inline' : undefined}>
                    {memorySource && ' · '}{t(`learningHub:finder.memoryMeta.type.${memoryMeta.memoryType}`, memoryMeta.memoryType)}
                  </span>}
                </span>
                {Object.hasOwn(MEMORY_PURPOSE_STYLES, memoryMeta.memoryPurpose) && (
                  <span className={cn('hidden @[540px]/finder-row:inline px-1 py-0 rounded text-2xs shrink-0', MEMORY_PURPOSE_STYLES[memoryMeta.memoryPurpose])}>
                    {t(`learningHub:finder.memoryMeta.purpose.${memoryMeta.memoryPurpose}`, memoryMeta.memoryPurpose)}
                  </span>
                )}
                {memoryMeta.isImportant && (
                  <Star size={10} className="text-warning shrink-0" />
                )}
              </>
            )}
          </div>
          {!isEditing && (excerpt || (indexLabel && snippet)) ? (
            <div className={cn('min-w-0 truncate text-caption leading-4', excerpt && 'flex',
              isSelected ? 'text-primary-foreground' : 'text-muted-foreground')}>
              {excerpt ? (
                <>
                  {pages && <span className="mr-2 max-w-[42%] shrink-0 truncate font-medium tabular-nums">{pages}</span>}
                  <span className="min-w-0 max-w-[40%] truncate whitespace-pre">{excerpt.before}</span>
                  <mark className="max-w-[52%] shrink-0 truncate rounded-sm bg-amber-200 px-0.5 font-medium text-amber-950">{excerpt.match}</mark>
                  <span className="min-w-0 flex-1 truncate whitespace-pre">{excerpt.after}</span>
                </>
              ) : `${indexLabel} ${snippet}`}
            </div>
          ) : !compact && useComfortableList && (
            <div className={cn(
              'min-w-0 truncate text-caption leading-4 @[440px]/finder-row:hidden',
              isSelected ? 'text-primary-foreground' : 'text-muted-foreground',
            )}>
              {[typeLabel, fileVersion ?? childCountLabel ?? (item.type !== 'folder' && item.size !== undefined ? formatSize(item.size) : undefined), fileVersion ? undefined : relativeTime]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
        </div>
        
        {/* 右侧元数据 - 宽容器同行展示，窄容器退让给主标题 */}
        {(!compact || useComfortableList) && (
          <div className={cn(
            'items-center gap-2.5 shrink-0 empty:hidden',
            isTouchPrimary && !isTrashView ? 'hidden @[440px]/finder-row:flex' : 'flex',
          )}>
            {!compact && !useComfortableList && !isTrashView && (
              <span
                className={cn(
                  'hidden @[280px]/finder-row:inline-block @[440px]/finder-row:hidden text-caption tabular-nums shrink-0',
                  isSelected ? 'text-primary-foreground' : 'text-muted-foreground',
                )}
              >
                {compactTime}
              </span>
            )}
            {!compact && (
              <div className="hidden @[440px]/finder-row:flex items-center gap-2.5 shrink-0">
                {/* 子项数量（文件夹）或文件大小（文件类） */}
                {(childCountLabel || (item.type !== 'folder' && item.size !== undefined)) && (
                  <span className={cn('text-caption tabular-nums min-w-12 whitespace-nowrap text-right', isSelected ? 'text-primary-foreground' : 'text-muted-foreground')}>
                    {childCountLabel ?? formatSize(item.size)}
                  </span>
                )}
                {/* 类型标签 */}
                {typeLabel && (
                  <span className={cn('text-2xs shrink-0', isSelected ? 'text-primary-foreground' : 'text-muted-foreground')}>
                    {typeLabel}
                  </span>
                )}
                {/* 修改时间 */}
                <span className={cn('text-caption tabular-nums shrink-0', isSelected ? 'text-primary-foreground' : 'text-muted-foreground')}>
                  {fileVersion ?? relativeTime}
                </span>
              </div>
            )}
            {/* 回收站行内显式操作：恢复 / 彻底删除（含行内二次确认） */}
            {isTrashView && (
              <div className="flex items-center gap-1 shrink-0">
                {confirmingPermanentDelete && onPermanentDelete ? (
                  <div
                    role="group"
                    data-testid="finder-trash-permanent-delete-confirm"
                    aria-label={t('learningHub:finder.trash.confirmPermanentDelete')}
                    className={cn(
                      'flex items-center gap-1 rounded-md border px-1.5 py-0.5',
                      isSelected
                        ? 'border-destructive-foreground/40 bg-background/95 text-foreground'
                        : 'border-destructive/35 bg-destructive/5',
                    )}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-testid="finder-trash-permanent-delete-cancel"
                      className="h-5 px-1.5 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmingPermanentDelete(false);
                      }}
                    >
                      {cancelLabel}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      data-testid="finder-trash-permanent-delete-confirm-action"
                      className="h-5 px-2 gap-1 text-xs font-medium bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmingPermanentDelete(false);
                        onPermanentDelete();
                      }}
                      aria-label={`${permanentDeleteLabel} ${shownName}`}
                      title={permanentDeleteLabel}
                    >
                      <Trash size={12} aria-hidden="true" />
                      <span>{permanentDeleteLabel}</span>
                    </DsButton>
                  </div>
                ) : (
                  <>
                    {onRestore && (
                      <DsButton
                        variant="ghost"
                        size="sm"
                        className={cn(
                          'h-6 px-2 gap-1 text-xs',
                          isSelected ? 'text-primary-foreground hover:bg-primary-foreground/15' : 'text-primary hover:bg-primary/10',
                        )}
                        onClick={(e) => { e.stopPropagation(); onRestore(); }}
                        aria-label={`${t('learningHub:finder.contextMenu.restore')} ${shownName}`}
                        title={t('learningHub:finder.contextMenu.restore')}
                      >
                        <ArrowCounterClockwise size={13} aria-hidden="true" />
                        <span>{t('learningHub:finder.contextMenu.restore')}</span>
                      </DsButton>
                    )}
                    {onPermanentDelete && (
                      <DsButton
                        variant="ghost"
                        size="sm"
                        data-testid="finder-trash-permanent-delete"
                        className={cn(
                          'h-6 px-2 gap-1 text-xs font-medium',
                          isSelected
                            ? 'bg-destructive/90 text-destructive-foreground hover:bg-destructive'
                            : 'text-destructive hover:bg-destructive/10',
                        )}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmingPermanentDelete(true);
                        }}
                        aria-label={`${permanentDeleteLabel} ${shownName}`}
                        title={permanentDeleteLabel}
                      >
                        <Trash size={13} aria-hidden="true" />
                        <span>{permanentDeleteLabel}</span>
                      </DsButton>
                    )}
                  </>
                )}
              </div>
            )}
            {!isTouchPrimary && onContextMenu && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={cn(
                  'shrink-0 transition-opacity duration-150',
                  isSelected
                    ? '!text-primary-foreground hover:!bg-primary-foreground/15 hover:!text-primary-foreground'
                    : 'text-muted-foreground/70 hover:bg-[var(--interactive-hover)] hover:text-foreground',
                  '!h-6 !w-6 !p-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
                )}
                onClick={(e) => { e.stopPropagation(); onContextMenu?.(e); }}
                aria-haspopup="menu"
                aria-label={t('common:more')}
              >
                <DotsThree size={16} />
              </DsButton>
            )}
          </div>
        )}
      </div>
    );
  }

  // Grid View - Finder-style icon layout
  const gridNameClass = cn(
    'mx-auto block w-fit max-w-full overflow-hidden rounded px-1 text-xs font-normal break-words [overflow-wrap:anywhere]',
    isTrashView ? 'leading-[1.35]' : 'leading-[1.25]',
    isSelected ? 'bg-primary text-primary-foreground' : 'text-foreground/85',
  );
  const activeGridDropTarget = isDropTarget && item.type === 'folder';
  const activeGridSpringLoading = isSpringLoading && item.type === 'folder' && !activeGridDropTarget;
  return (
    <div
      data-drop-target={activeGridDropTarget ? 'true' : undefined}
      data-spring-loading={activeGridSpringLoading ? 'true' : undefined}
      className={cn(
        "group group/select relative flex flex-col items-center justify-start cursor-default select-none",
        isTrashView
          ? "p-1.5 box-border w-full max-w-[132px] h-[108px] shrink-0"
          : "p-2 box-border w-full max-w-[132px] h-[108px] shrink-0",
        // ui-press-coarse：触屏按压缩放反馈（仅 pointer:coarse 生效，桌面不变）
        "ui-press-coarse transition-opacity duration-100 ease-out",
        isDragging && "opacity-40",
        isDragOverlay && "drop-shadow-lg",
        activeGridDropTarget && "rounded-lg bg-primary/10 outline outline-2 outline-primary",
        activeGridSpringLoading && "rounded-lg bg-primary/10 outline outline-2 outline-primary/60"
      )}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      {...menu}
      title={isEditing ? undefined : rowTitle}
    >
      {/* 多选勾选框（hover/focus-visible/已选中/多选模式下可见，单击累加切换） */}
      <button
        type="button"
        role="checkbox"
        aria-checked={isSelected}
        data-testid="finder-item-select-checkbox"
        aria-label={t('learningHub:finder.multiSelect.selectItem', {
          name: shownName,
          defaultValue: '选择 {{name}}',
        })}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onSelect('toggle');
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        className={cn(
          'absolute top-1.5 left-1.5 z-20 flex h-4 w-4 items-center justify-center rounded border transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          // 网格模式下仅向卡片内侧扩出 44x44 触控区（top/left 贴齐卡片边缘，避免越界抢占相邻卡片点击）
          (isSelected || multiSelectMode) &&
            "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-top-1.5 [@media(pointer:coarse)]:after:-left-1.5 [@media(pointer:coarse)]:after:-right-5 [@media(pointer:coarse)]:after:-bottom-5 [@media(pointer:coarse)]:after:content-['']",
          isSelected
            ? 'opacity-100 border-primary bg-primary text-primary-foreground'
            : multiSelectMode
              ? 'opacity-100 border-border bg-background/90 text-transparent hover:border-primary/70'
              : cn('border-border bg-background/90 text-transparent hover:border-primary/70', idleCheckbox),
        )}
      >
        {isSelected && <Check size={11} strokeWidth={3} aria-hidden="true" />}
      </button>
      {/* 自定义 SVG 图标或程序化封面：52x52px 图标盒，收藏与关联微标贴附底角防撞 */}
      <div className={cn(
        'relative flex shrink-0 items-center justify-center rounded-lg',
        isTrashView ? 'mb-1 h-[36px] w-[36px]' : 'mb-1.5 h-[52px] w-[52px]',
        isActive && !isSelected && 'bg-[var(--interactive-selected)]'
      )}>
        <div className="flex h-full w-full items-center justify-center overflow-hidden rounded-lg">
          {item.metadata?.coverMode === 'procedural' && item.type !== 'folder' ? (
            <img
              src={renderProceduralTextCoverDataUrl({
                title: shownName.replace(/\.(md|markdown|txt)$/i, ''),
                preview: snippet ?? (typeof item.metadata?.contentPreview === 'string' ? item.metadata.contentPreview : ''),
              })}
              alt={shownName}
              data-testid="finder-item-procedural-cover"
              className="h-full w-full rounded-md object-cover"
              draggable={false}
            />
          ) : (
            <CustomIcon
              size={isTrashView ? 36 : 52}
              className={isTrashView ? 'h-[36px] w-[36px] max-w-full shrink-0' : 'h-[52px] w-[52px] max-w-full shrink-0'}
            />
          )}
        </div>
        {isFavorite && (
          <span className="pointer-events-none absolute -bottom-0.5 -left-0.5 z-10 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-background/90 shadow-2xs">
            <Star size={11} className="text-warning fill-current" />
          </span>
        )}
        {isHighlighted && (
          <span className="pointer-events-none absolute -bottom-0.5 -right-0.5 z-10 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground ring-1 ring-background">
            <Check size={9} strokeWidth={3} />
          </span>
        )}
        {pages && !isTrashView && (
          <span className="pointer-events-none absolute -bottom-0.5 max-w-[85px] truncate rounded bg-background px-1 text-2xs font-medium tabular-nums text-foreground shadow-2xs">
            {pages}
          </span>
        )}
        {memorySource && (
          <span className="pointer-events-none absolute -top-1 -right-4 rounded bg-background px-1 text-2xs font-medium text-foreground shadow-2xs">
            {memorySource}
          </span>
        )}
      </div>
      
      {/* Reserve two lines in the actual font without letting flex crop the second line. */}
      <div className={cn(
        'min-w-0 overflow-hidden text-center',
        isTrashView || isEditing ? 'w-full' : 'w-[calc(100%+1rem)] shrink-0',
        isEditing && !isTrashView && (useComfortableList ? 'h-11 shrink-0' : 'h-[33px]'),
      )}>
        {isEditing ? (
          <InlineEditText
            value={item.name}
            isEditing={isEditing}
            onConfirm={handleEditConfirm}
            onCancel={handleEditCancel}
            selectNameOnly={item.type !== 'folder'}
            ariaLabel={
              item.type === 'folder' && !item.name.trim()
                ? t('learningHub:finder.toolbar.newFolder')
                : t('learningHub:contextMenu.rename')
            }
            placeholder={item.type === 'folder' ? t('learningHub:finder.toolbar.newFolder') : undefined}
            autoSize
            className="mx-auto text-center"
            // 统一 16px：<16px 的输入框在 iOS 聚焦时会触发页面自动缩放（编辑框调高到 44px 触达）
            inputClassName={cn(
              '!rounded !border-primary/70 !bg-background !px-1 !py-0 !text-center !leading-tight !shadow-none focus:!ring-0 focus-visible:!ring-0 focus-visible:!ring-offset-0',
              useComfortableList ? '!h-11 !text-base' : '!h-[18px] !text-xs',
            )}
          />
        ) : middleEllipsisParts && !isTrashView ? (
          <GridFilename parts={middleEllipsisParts} title={rowTitle} className={gridNameClass} />
        ) : (
          <span
            title={rowTitle}
            className={cn(gridNameClass, middleEllipsisParts ? '!flex items-end' : isTrashView ? 'line-clamp-1' : 'line-clamp-2')}
          >
            {middleEllipsisParts ? (
              <>
                <span className="min-w-0 truncate">{middleEllipsisParts.head}</span>
                <span className="shrink-0 whitespace-pre">{middleEllipsisParts.tail}</span>
              </>
            ) : shownName}
          </span>
        )}
      </div>
      {isTrashView && !isEditing && (onRestore || onPermanentDelete) && (
        confirmingPermanentDelete && onPermanentDelete ? (
          <div
            role="group"
            data-testid="finder-trash-permanent-delete-confirm"
            aria-label={t('learningHub:finder.trash.confirmPermanentDelete')}
            className="absolute inset-x-0.5 bottom-0.5 z-30 flex flex-col items-center gap-1 rounded-md border border-destructive/40 bg-background/95 p-1 shadow-sm backdrop-blur-sm"
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="finder-trash-permanent-delete-confirm-action"
              className="h-5 w-full justify-center px-1 gap-0.5 text-2xs font-medium bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.stopPropagation();
                setConfirmingPermanentDelete(false);
                onPermanentDelete();
              }}
              aria-label={`${permanentDeleteLabel} ${shownName}`}
              title={permanentDeleteLabel}
            >
              <Trash size={10} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{permanentDeleteLabel}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              size="sm"
              data-testid="finder-trash-permanent-delete-cancel"
              className="h-5 w-full justify-center px-1 text-2xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]"
              onClick={(e) => {
                e.stopPropagation();
                setConfirmingPermanentDelete(false);
              }}
            >
              {cancelLabel}
            </DsButton>
          </div>
        ) : (
          <div className="mt-1 flex w-full items-center justify-center gap-0.5">
            {onRestore && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className="!h-5 !w-5 !p-0.5 shrink-0 text-primary hover:bg-primary/10"
                onClick={(e) => { e.stopPropagation(); onRestore(); }}
                aria-label={`${t('learningHub:finder.contextMenu.restore')} ${shownName}`}
                title={t('learningHub:finder.contextMenu.restore')}
              >
                <ArrowCounterClockwise size={12} />
              </DsButton>
            )}
            {onPermanentDelete && (
              <DsButton
                variant="ghost"
                size="sm"
                data-testid="finder-trash-permanent-delete"
                className="h-5 min-w-0 px-1 gap-0.5 text-2xs font-medium whitespace-nowrap text-destructive hover:bg-destructive/10"
                onClick={(e) => {
                  e.stopPropagation();
                  setConfirmingPermanentDelete(true);
                }}
                aria-label={`${permanentDeleteLabel} ${shownName}`}
                title={permanentDeleteLabel}
              >
                <Trash size={10} className="shrink-0" aria-hidden="true" />
                <span>{permanentDeleteLabel}</span>
              </DsButton>
            )}
          </div>
        )
      )}
    </div>
  );
});

/**
 * 可拖放的 FinderFileItem 包装组件
 *
 * 使用 useDraggable + useDroppable（仅文件夹可 drop），
 * 不再使用 sortable，避免列表项在拖拽时产生排序位移。
 * 使用 React.memo 优化虚拟滚动列表重渲染。
 */
export const SortableFinderFileItem = React.memo(function SortableFinderFileItem({
  id,
  enableDrag = true,
  isDragActive = true,
  ...props
}: SortableFinderFileItemProps) {
  const isFolder = props.item.type === 'folder';
  const { t } = useTranslation('learningHub');
  const label = props.displayName || props.item.name;
  const source = props.item.type === 'note' && props.item.metadata?.isMemory === true
    ? t('finder.memoryMeta.source') : undefined;

  const {
    attributes,
    listeners,
    setNodeRef: setDragRef,
    isDragging,
  } = useDraggable({
    id,
    disabled: !enableDrag,
    data: {
      type: props.item.type,
      itemId: id,
    },
  });

  const {
    setNodeRef: setDropRef,
    isOver,
  } = useDroppable({
    id,
    disabled: !isFolder || isDragging,
    data: {
      type: 'folder',
      accepts: 'finder-item',
      itemId: id,
    },
  });

  // 合并 drag/drop ref（文件夹同时是拖源与放置目标）
  const setNodeRef = useCallback(
    (node: HTMLElement | null) => {
      setDragRef(node);
      setDropRef(node);
    },
    [setDragRef, setDropRef]
  );

  // 仅在拖拽活跃时允许展示 drop-target / spring-load 高亮，彻底防止拖拽异常取消后残留边框
  const isDropTarget = isDragActive && Boolean(props.isDropTarget || isOver) && isFolder && !isDragging;
  const isSpringLoading = isDragActive && Boolean(props.isSpringLoading) && isFolder && !isDragging;
  // ★ 剥离 @dnd-kit 在 disabled={!enableDrag} 时注入的 aria-disabled="true" 与 role="button"：
  // 否则内联新建/重命名输入框以及回收站条目会被无障碍树与 Playwright 判定为 disabled！
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    'aria-disabled': _dragAriaDisabled,
    ...dragAttributes
  } = attributes;

  return (
    <div
      ref={setNodeRef}
      {...dragAttributes}
      {...(enableDrag ? listeners : undefined)}
      data-finder-item
      data-item-id={id}
      data-agent-entity={`files:${id}`}
      role="option"
      tabIndex={0}
      aria-selected={props.isSelected}
      aria-haspopup={props.onContextMenu && !props.isEditing ? 'menu' : undefined}
      onContextMenu={(event) => {
        if (event.target === event.currentTarget && !props.isEditing) props.onContextMenu?.(event);
      }}
      aria-label={source ? `${label} · ${source}` : label || undefined}
      className={cn(
        'min-w-0 outline-none focus-visible:relative focus-visible:z-10 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        props.isSelected && 'focus-visible:outline-primary-foreground',
        props.viewMode === 'grid' ? 'flex w-full max-w-[132px] justify-center' : 'h-full',
      )}
    >
      <FinderFileItem
        {...props}
        isDragging={isDragActive && isDragging}
        isDropTarget={isDropTarget}
        isSpringLoading={isSpringLoading}
      />
    </div>
  );
});

function formatSize(bytes?: number): string {
    if (bytes === undefined) return '--';
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

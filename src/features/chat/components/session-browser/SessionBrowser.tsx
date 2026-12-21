/**
 * SessionBrowser - 会话历史全宽多列浏览视图
 *
 * 类似 简洁 Gallery View 的极简设计风格
 */

import type { ChatSearchTarget } from '@/features/chat/navigation/pendingChatNavigation';
import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { useTranslation } from 'react-i18next';
import {
  Chat,
  MagnifyingGlass,
  Plus,
  Trash,
  PencilSimple,
  Check,
  X,
  Clock,
  Stack,
  CalendarBlank,
  Folder,
  CaretDown,
  Tag,
  CircleNotch,
  DownloadSimple,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useInputViewport } from '@/hooks/useInputViewport';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { getSessionTitleText } from '@/features/chat/utils/sessionTitle';
import { useContentSearch } from '../../hooks/useContentSearch';
import { useSidebarFilterPrefs, isVisibleHistorySession } from '../../hooks/useSidebarFilterPrefs';
import { selectSessionListFailure, useSessionListStore } from '../../stores/sessionListStore';
import { SessionListLoadError, SessionPageError } from '@/components/sidebar/SessionListLoadError';
import { useSessionTags } from '../../hooks/useSessionTags';
import { SearchResultList } from './SearchResultList';
import { TagFilterPanel, SessionTagBadges, AddTagInput } from './TagFilter';
import { Input } from '@/components/ui/shad/Input';
import { groupTaskSessions, summarizeTaskSession } from './taskCenter';
import { exportSessionToFile, importConversationSnapshotFromFile } from './sessionExport';
import { useSessionSearch } from './useSessionSearch';

// ============================================================================
// 类型定义
// ============================================================================

// ★ 文档28清理：移除 subject 字段
export interface SessionItem {
  id: string;
  mode: string;
  title?: string;
  /** 会话简介（自动生成） */
  description?: string;
  createdAt: string;
  updatedAt: string;
  groupId?: string;
  groupName?: string;
  metadata?: Record<string, unknown>;
  workspaceKey?: string;
}

/** 分组信息（用于按分组浏览） */
export interface BrowserGroupInfo {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  sortOrder: number;
}

/** 浏览视图分组模式 */
export type BrowseGroupMode = 'time' | 'group' | 'workspace';

/** 从会话浏览器打开会话后跳转的目标视图（'sidebar' = 返回聊天侧栏视图） */
export type SessionOpenTarget = 'sidebar' | 'browser';

interface SessionBrowserProps {
  /** 会话列表 */
  sessions: SessionItem[];
  /** 分组信息列表（用于按分组浏览） */
  groups?: BrowserGroupInfo[];
  /** 是否加载中 */
  isLoading?: boolean;
  /** 选择会话 */
  onSelectSession: (sessionId: string, target?: ChatSearchTarget) => void;
  /** 删除会话 */
  onDeleteSession: (sessionId: string) => void;
  /** 创建新会话 */
  onCreateSession: () => void;
  /** 重命名会话 */
  onRenameSession?: (sessionId: string, newTitle: string) => void | Promise<boolean | void>;
  /** 额外的 className */
  className?: string;
  /** 嵌入模式：不显示头部，由父组件控制顶栏（用于移动端） */
  embeddedMode?: boolean;
  /** 左侧边栏已展示新建入口时隐藏重复的新建会话 CTA */
  hideCreateAction?: boolean;
  /** 搜索查询（嵌入模式下由父组件控制） */
  externalSearchQuery?: string;
  /** 搜索查询变化回调（嵌入模式下使用） */
  onSearchQueryChange?: (query: string) => void;
}

// 时间分组类型
type TimeGroup = 'today' | 'yesterday' | 'previous7Days' | 'previous30Days' | 'older';

// 获取会话的时间分组
// 使用日历运算（而非固定 86400000ms 偏移）计算本地日界，避免夏令时切换日产生 1 小时偏差
const getTimeGroup = (isoString: string): TimeGroup => {
  const date = new Date(isoString);
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const startOfToday = new Date(year, month, day);
  const startOfYesterday = new Date(year, month, day - 1);
  const startOf7DaysAgo = new Date(year, month, day - 7);
  const startOf30DaysAgo = new Date(year, month, day - 30);

  if (date >= startOfToday) return 'today';
  if (date >= startOfYesterday) return 'yesterday';
  if (date >= startOf7DaysAgo) return 'previous7Days';
  if (date >= startOf30DaysAgo) return 'previous30Days';
  return 'older';
};

// 按时间分组会话
const groupSessionsByTime = (sessions: SessionItem[]): Map<TimeGroup, SessionItem[]> => {
  const groups = new Map<TimeGroup, SessionItem[]>();
  const order: TimeGroup[] = ['today', 'yesterday', 'previous7Days', 'previous30Days', 'older'];
  order.forEach((g) => groups.set(g, []));

  sessions.forEach((session) => {
    const group = getTimeGroup(session.updatedAt);
    groups.get(group)?.push(session);
  });

  return groups;
};

// ============================================================================
// 会话卡片组件 (Clean Style)
// ============================================================================

interface SessionEdit {
  id: string;
  title: string;
  status: 'editing' | 'saving' | 'error';
}

interface SessionCardProps {
  session: SessionItem;
  edit?: SessionEdit;
  tags?: string[];
  onSelect: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  onStartEdit?: (session: SessionItem) => void;
  onSaveEdit: (edit: SessionEdit) => void;
  onCancelEdit: () => void;
  onEditTitleChange: (value: string) => void;
  onAddTag?: (sessionId: string, tag: string) => void;
  onRemoveTag?: (sessionId: string, tag: string) => void;
}

// 🚀 性能：React.memo + 稳定回调，避免任一卡片状态变化时全网格重渲
const SessionCard: React.FC<SessionCardProps> = React.memo(({
  session,
  edit,
  tags,
  onSelect,
  onDelete,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onEditTitleChange,
  onAddTag,
  onRemoveTag,
}) => {
  const { t, i18n } = useTranslation(['chatV2', 'common']);
  const isEditing = Boolean(edit);
  const saving = edit?.status === 'saving';
  const titleButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !isEditing && document.activeElement === document.body) {
      titleButton.current?.focus({ preventScroll: true });
    }
    wasEditing.current = isEditing;
  }, [isEditing]);
  const fallbackTitle = t('page.untitled');
  const sessionTitle = getSessionTitleText(session.title, fallbackTitle);
  // 🚀 性能：按 session 引用缓存任务摘要，避免每次渲染重新解析 metadata
  const taskSummary = useMemo(() => summarizeTaskSession(session), [session]);
  const hasTaskSummary = taskSummary.status !== 'unknown'
    || taskSummary.artifactCount > 0
    || taskSummary.changeCount > 0
    || Boolean(taskSummary.lastArtifact);
  const deleteConfirmTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [exporting, setExporting] = useState(false);
  // 触屏无 hover:重命名/删除按钮常显(与 FinderFileItem N-4 同范式)
  const isTouchPrimary = useMediaQuery('(pointer: coarse)');

  const clearDeleteConfirmTimeout = useCallback(() => {
    if (!deleteConfirmTimeoutRef.current) return;
    clearTimeout(deleteConfirmTimeoutRef.current);
    deleteConfirmTimeoutRef.current = null;
  }, []);

  const resetDeleteConfirmation = useCallback(() => {
    setConfirmingDelete(false);
    clearDeleteConfirmTimeout();
  }, [clearDeleteConfirmTimeout]);

  // 格式化时间 - 简化版
  const formatTime = useCallback((isoString: string) => {
    const date = new Date(isoString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / 86400000);
    const locale = i18n.resolvedLanguage ?? i18n.language;

    if (diffDays === 0) {
        return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
    } else if (diffDays < 7) {
        return t('common.daysAgo', { count: diffDays });
    } else {
        return date.toLocaleDateString(locale);
    }
  }, [i18n.language, i18n.resolvedLanguage, t]);

  const handleCardClick = useCallback(() => {
    if (!isEditing) {
      onSelect(session.id);
    }
  }, [isEditing, onSelect, session.id]);

  const handleDeleteClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (confirmingDelete) {
        resetDeleteConfirmation();
        onDelete(session.id);
        return;
      }

      setConfirmingDelete(true);
      clearDeleteConfirmTimeout();
      deleteConfirmTimeoutRef.current = setTimeout(() => {
        resetDeleteConfirmation();
      }, 2500);
    },
    [clearDeleteConfirmTimeout, confirmingDelete, onDelete, resetDeleteConfirmation, session.id]
  );

  const handleEditClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      resetDeleteConfirmation();
      onStartEdit?.(session);
    },
    [onStartEdit, resetDeleteConfirmation, session]
  );

  const handleAddTag = useCallback(
    (tag: string) => onAddTag?.(session.id, tag),
    [onAddTag, session.id]
  );

  const handleRemoveTag = useCallback(
    (tag: string) => onRemoveTag?.(session.id, tag),
    [onRemoveTag, session.id]
  );

  // 导出会话（Markdown）：chat_v2_export_session → 保存对话框
  const handleExportClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (exporting) return;
      resetDeleteConfirmation();
      setExporting(true);
      void exportSessionToFile({
        sessionId: session.id,
        title: sessionTitle === fallbackTitle ? undefined : sessionTitle,
        format: 'markdown',
      }).finally(() => setExporting(false));
    },
    [exporting, fallbackTitle, resetDeleteConfirmation, session.id, sessionTitle]
  );

  useEffect(() => clearDeleteConfirmTimeout, [clearDeleteConfirmTimeout]);

  useEffect(() => {
    if (!isEditing) return;
    resetDeleteConfirmation();
  }, [isEditing, resetDeleteConfirmation]);

  return (
    <div
      onClick={handleCardClick}
      onMouseLeave={resetDeleteConfirmation}
      className={cn(
        'group relative flex flex-col justify-between',
        'min-w-0 p-3 pb-1 sm:p-3.5 sm:pb-2 min-h-[120px] sm:min-h-[140px]',
        'rounded-xl border border-border/50 focus-within:border-primary/50',
        'hover:bg-muted/30 hover:border-border transition-colors',
        !isEditing && 'cursor-pointer'
      )}
    >
      {/* 顶部内容：图标 + 标题 */}
      <div className="flex-1 min-h-0">
        {edit ? (
          <div data-input-actions className="flex flex-col gap-1.5" onClick={(e) => e.stopPropagation()}>
            <Input
              type="text"
              value={edit.title}
              readOnly={saving}
              aria-label={t('page.sessionNamePlaceholder')}
              aria-invalid={edit.status === 'error'}
              enterKeyHint="done"
              onChange={(e) => onEditTitleChange(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                // IME 安全：中文输入法组合期间的 Enter/Escape 只作用于候选词
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                }
                if (saving || e.repeat) return;
                if (e.key === 'Enter') {
                  onSaveEdit(edit);
                } else if (e.key === 'Escape') {
                  onCancelEdit();
                }
              }}
              autoFocus
              className="min-w-0 h-8 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base"
              placeholder={t('page.sessionNamePlaceholder')}
            />
            <div className="flex items-center justify-end gap-1.5" aria-busy={saving}>
              {edit.status === 'error' && (
                <span className="mr-auto text-xs text-danger" role="alert">{t('page.renameFailed')}</span>
              )}
              <DsButton variant="ghost" size="sm" disabled={saving} onClick={onCancelEdit}>
                {t('page.cancelEdit')}
              </DsButton>
              <DsButton variant="default" size="sm" disabled={saving || !edit.title.trim()} onClick={() => onSaveEdit(edit)} className="text-primary">
                {saving ? <CircleNotch size={15} className="animate-spin" /> : <Check size={15} />}
                {t('page.saveSessionName')}
              </DsButton>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {/* 标题 */}
            <h3>
              <DsButton variant="nav"
                type="button"
                ref={titleButton}
                data-session-open={session.id}
                title={sessionTitle}
                className={cn(
                  'w-full !whitespace-normal !min-h-0 !p-0 text-left text-sm font-medium text-foreground leading-relaxed rounded-sm hover:bg-transparent hover:text-primary focus-visible:ring-2 focus-visible:ring-primary',
                  sessionTitle === fallbackTitle && 'text-muted-foreground italic',
                )}
                onClick={(event) => { event.stopPropagation(); onSelect(session.id); }}
              >
                <span className="line-clamp-2 [overflow-wrap:anywhere]">{sessionTitle}</span>
              </DsButton>
            </h3>
            {session.groupName && (
              <span className="inline-block w-fit max-w-full truncate text-2xs px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground">
                {session.groupName}
              </span>
            )}
            {hasTaskSummary && <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <span className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5',
                taskSummary.status === 'running' && 'bg-info/10 text-info',
                taskSummary.status === 'blocked' && 'bg-warning/10 text-warning',
                taskSummary.status === 'completed' && 'bg-success/10 text-success',
              )}>
                {taskSummary.status === 'running' && <CircleNotch size={10} className="animate-spin" />}
                {t(`browser.taskStatus.${taskSummary.status}`)}
              </span>
              {taskSummary.artifactCount > 0 && <span>{t('browser.taskArtifacts', { count: taskSummary.artifactCount })}</span>}
              {taskSummary.changeCount > 0 && <span>{t('browser.taskChanges', { count: taskSummary.changeCount })}</span>}
            </div>}
            {taskSummary.lastArtifact && (
              <p className="truncate text-2xs text-muted-foreground" title={taskSummary.lastArtifact}>
                {taskSummary.lastArtifact}
              </p>
            )}
            {/* 简介 */}
            {session.description && (
              <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed [overflow-wrap:anywhere]">
                {session.description}
              </p>
            )}
            {/* 标签 */}
            <div className="flex items-center gap-0.5 flex-wrap">
              {tags && tags.length > 0 && (
                <SessionTagBadges tags={tags} maxDisplay={3} onRemove={onRemoveTag ? handleRemoveTag : undefined} />
              )}
              {onAddTag && (
                <AddTagInput onAdd={handleAddTag} />
              )}
            </div>
          </div>
        )}
      </div>

      {/* 操作和时间共用底行，悬浮时不遮标题、不改变行高。 */}
      <div className="mt-auto pt-1 flex items-center justify-between gap-1">
        <div className="flex items-center text-xs text-muted-foreground">
          <Clock size={12} className="mr-1" />
          {formatTime(session.updatedAt)}
        </div>
        {!isEditing && (
          <div
            className={cn(
              'flex gap-0.5 transition-opacity',
              isTouchPrimary ? 'opacity-100' : 'opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
            )}
          >
            {Boolean(onStartEdit) && (
              <DsButton variant="ghost" size="icon" iconOnly onClick={handleEditClick} aria-label={t('page.renameSession')} title={t('page.renameSession')} className={isTouchPrimary ? '!h-11 !w-11' : '!h-7 !w-7'}>
                <PencilSimple size={isTouchPrimary ? 16 : 14} />
              </DsButton>
            )}
            <DsButton variant="ghost" size="icon" iconOnly onClick={handleExportClick} disabled={exporting} aria-label={t('browser.exportSession')} title={t('browser.exportSession')} className={isTouchPrimary ? '!h-11 !w-11' : '!h-7 !w-7'}>
              {exporting ? <CircleNotch size={isTouchPrimary ? 16 : 14} className="animate-spin" /> : <DownloadSimple size={isTouchPrimary ? 16 : 14} />}
            </DsButton>
            <DsButton variant="ghost" size="icon" iconOnly onClick={handleDeleteClick} className={cn(isTouchPrimary ? '!h-11 !w-11' : '!h-7 !w-7', confirmingDelete ? 'text-danger bg-danger/10' : 'hover:text-danger hover:bg-danger/10')} aria-label={confirmingDelete ? t('common:confirm_delete') : t('page.deleteSession')} title={confirmingDelete ? t('common:confirm_delete') : t('page.deleteSession')}>
              <Trash size={isTouchPrimary ? 16 : 14} weight={confirmingDelete ? 'fill' : 'regular'} />
            </DsButton>
          </div>
        )}
      </div>
    </div>
  );
});

SessionCard.displayName = 'SessionCard';

const sessionGridClass = (embeddedMode: boolean) => embeddedMode
  ? 'grid grid-cols-1 gap-2'
  : 'grid grid-cols-1 xs:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-3 sm:gap-4';

// ============================================================================
// 骨架屏组件
// ============================================================================

const SessionCardSkeleton: React.FC = () => (
  <div className="flex flex-col justify-between p-3 sm:p-3.5 min-h-[120px] sm:min-h-[140px] rounded-lg">
    <div className="flex flex-col gap-2">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-3 w-1/2" />
    </div>
    <div className="mt-auto pt-2 flex items-center gap-1">
      <Skeleton className="h-3 w-3 rounded" />
      <Skeleton className="h-3 w-12" />
    </div>
  </div>
);

// ============================================================================
// 主组件
// ============================================================================

/** 搜索模式：标题搜索 or 内容搜索 */
type SearchMode = 'title' | 'content';

export const SessionBrowser: React.FC<SessionBrowserProps> = ({
  sessions,
  groups = [],
  isLoading = false,
  onSelectSession,
  onDeleteSession,
  onCreateSession,
  onRenameSession,
  className,
  embeddedMode = false,
  hideCreateAction = false,
  externalSearchQuery,
  onSearchQueryChange,
}) => {
  const { t } = useTranslation(['chatV2']);

  // 搜索状态（嵌入模式下使用外部控制）
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const searchQuery = embeddedMode && externalSearchQuery !== undefined ? externalSearchQuery : internalSearchQuery;
  const setSearchQuery = embeddedMode && onSearchQueryChange ? onSearchQueryChange : setInternalSearchQuery;

  // 搜索模式：标题 / 内容
  const [searchMode, setSearchMode] = useState<SearchMode>('title');
  const query = searchQuery.trim();
  const contentMode = searchMode === 'content';
  const browsing = !contentMode || !query;
  const showSubagents = useSidebarFilterPrefs((state) => state.showSubagentSessions);
  const contentSearch = useContentSearch(contentMode ? query : '', 300, sessions, showSubagents);
  const hasMore = useSessionListStore((state) => state.hasMoreUngrouped);
  const loadingMore = useSessionListStore((state) => state.isLoadingMore);
  const listFailure = useSessionListStore(selectSessionListFailure);
  const refresh = useSessionListStore(state => state.refresh);
  const pageFailed = useSessionListStore(state => state.loadMoreError !== null);
  const searchInput = useRef<HTMLInputElement>(null);
  const clearSearch = () => {
    setSearchQuery('');
    searchInput.current?.focus();
  };
  const handleHistoryKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    const fromSearch = target === searchInput.current;
    if (!(target instanceof HTMLElement) || (!fromSearch && !target.hasAttribute('data-session-open'))) return;
    if (event.key === 'Escape' && (!fromSearch || searchQuery)) {
      event.preventDefault();
      event.stopPropagation();
      if (fromSearch) clearSearch();
      else searchInput.current?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' &&
        !(fromSearch && event.key === 'Enter' && query)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-session-open]'));
    const index = buttons.indexOf(target);
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') {
      if (!event.repeat) buttons[0]?.click();
    } else if (event.key === 'ArrowUp' && index <= 0) {
      searchInput.current?.focus();
    } else {
      buttons[index + (event.key === 'ArrowUp' ? -1 : 1)]?.focus();
    }
  };

  // 标题模式下的会话元信息搜索（chat_v2_search_sessions，命中标题/描述/标签），
  // 补充纯前端的标题子串过滤
  const sessionSearch = useSessionSearch(searchQuery, searchMode === 'title');

  // 标签系统
  const sessionTags = useSessionTags();
  const [showTagFilter, setShowTagFilter] = useState(false);

  // 当 sessions 变化时加载标签
  const visibleSessions = useMemo(() => sessions.filter((session) =>
    isVisibleHistorySession(session, showSubagents)), [sessions, showSubagents]);
  const visibleHits = useMemo(() => sessionSearch.results.filter((session) =>
    isVisibleHistorySession(session, showSubagents)), [sessionSearch.results, showSubagents]);
  const sessionIds = useMemo(
    () => Array.from(new Set([...visibleSessions, ...visibleHits].map((s) => s.id))),
    [visibleSessions, visibleHits],
  );
  const loadTags = sessionTags.loadTagsForSessions;
  useEffect(() => {
    if (sessionIds.length > 0) void loadTags(sessionIds);
  }, [sessionIds, loadTags]);

  const [edit, setEdit] = useState<SessionEdit>();
  const viewportRef = useInputViewport(embeddedMode && Boolean(edit));
  const handleEditTitleChange = useCallback((title: string) => {
    setEdit((current) => current && { ...current, title, status: 'editing' });
  }, []);

  // 分组模式状态
  const [groupMode, setGroupMode] = useState<BrowseGroupMode>(
    groups.length > 0 ? 'group' : 'time'
  );

  // 分组折叠状态（key = groupId 或 '__ungrouped__'）
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // 搜索临时展开命中分组，清空后恢复用户原来的折叠选择。
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(new Set());
  useEffect(() => {
    setSearchCollapsed((prev) => prev.size ? new Set() : prev);
  }, [query]);
  const visibleCollapsed = query ? searchCollapsed : collapsedGroups;
  const toggleGroupCollapse = (groupId: string) => {
    const update = query ? setSearchCollapsed : setCollapsedGroups;
    update((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };

  // 时间分组标签
  const timeGroupLabels: Record<TimeGroup, string> = useMemo(() => ({
    today: t('page.timeGroups.today'),
    yesterday: t('page.timeGroups.yesterday'),
    previous7Days: t('page.timeGroups.previous7Days'),
    previous30Days: t('page.timeGroups.previous30Days'),
    older: t('page.timeGroups.older'),
  }), [t]);

  // 搜索过滤 + 标签过滤
  const filteredSessions = useMemo(() => {
    let filtered = visibleSessions;

    // 标题搜索（仅标题模式）：
    // 前端标题子串过滤即时响应，chat_v2_search_sessions 的结果（命中描述/标签）异步补充
    if (searchMode === 'title' && searchQuery.trim()) {
      const term = searchQuery.trim().toLowerCase();
      const titleMatched = filtered.filter((s) =>
        getSessionTitleText(s.title, '').toLowerCase().includes(term)
      );

      const seenIds = new Set(titleMatched.map((s) => s.id));
      const sessionById = new Map(visibleSessions.map((s) => [s.id, s]));
      const backendExtra: SessionItem[] = [];
      for (const hit of visibleHits) {
        if (seenIds.has(hit.id)) continue;
        seenIds.add(hit.id);
        // 优先复用列表里已有的会话对象（带 groupName 等展示字段），否则从后端结果映射
        const known = sessionById.get(hit.id);
        backendExtra.push(
          known ?? {
            id: hit.id,
            mode: hit.mode,
            title: hit.title,
            description: hit.description,
            createdAt: hit.createdAt,
            updatedAt: hit.updatedAt,
            groupId: hit.groupId,
            metadata: hit.metadata,
          }
        );
      }
      filtered = [...titleMatched, ...backendExtra];
    }

    // 标签过滤
    if (sessionTags.selectedFilterTags.size > 0) {
      filtered = filtered.filter((s) => {
        const tags = sessionTags.tagsBySession.get(s.id) || [];
        return Array.from(sessionTags.selectedFilterTags).every((ft) => tags.includes(ft));
      });
    }

    return filtered;
  }, [visibleSessions, searchQuery, searchMode, visibleHits, sessionTags.selectedFilterTags, sessionTags.tagsBySession]);

  // 按时间分组会话
  const timeGroupedSessions = useMemo(() => {
    return groupSessionsByTime(filteredSessions);
  }, [filteredSessions]);

  // 按分组归类会话
  const sessionGroupedByGroup = useMemo(() => {
    const sortedGroups = [...groups].sort((a, b) => a.sortOrder - b.sortOrder);
    const grouped: { group: BrowserGroupInfo; sessions: SessionItem[] }[] = [];
    const groupMap = new Map<string, SessionItem[]>();

    filteredSessions.forEach((session) => {
      if (!session.groupId) return;
      const list = groupMap.get(session.groupId) ?? [];
      list.push(session);
      groupMap.set(session.groupId, list);
    });

    sortedGroups.forEach((group) => {
      const groupSessions = groupMap.get(group.id) ?? [];
      // 组内按 updatedAt 降序排列
      groupSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      grouped.push({ group, sessions: groupSessions });
    });

    // 未分组会话只展示真正没有 groupId 的会话。
    // 有 groupId 但分组缺失通常代表归档/删除后的 stale state，不能降级成全局会话。
    const ungrouped = filteredSessions
      .filter((s) => !s.groupId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return { grouped, ungrouped };
  }, [filteredSessions, groups]);

  const sessionsGroupedByWorkspace = useMemo(() => {
    return [...groupTaskSessions(filteredSessions).entries()]
      .map(([workspaceKey, workspaceSessions]) => ({
        workspaceKey,
        sessions: [...workspaceSessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      }))
      .sort((a, b) => a.workspaceKey.localeCompare(b.workspaceKey));
  }, [filteredSessions]);

  // 计算过滤后的数量
  const filteredCount = filteredSessions.length;

  const handleStartEdit = useCallback((session: SessionItem) => {
    setEdit({ id: session.id, title: getSessionTitleText(session.title, ''), status: 'editing' });
  }, []);
  const handleCancelEdit = useCallback(() => setEdit(undefined), []);
  const handleSaveEdit = useCallback(async (draft: SessionEdit) => {
    const title = draft.title.trim();
    if (!title || !onRenameSession || draft.status === 'saving') return;
    const pending: SessionEdit = { ...draft, status: 'saving' };
    setEdit(pending);
    let saved = false;
    try {
      saved = (await onRenameSession(draft.id, title)) !== false;
    } catch (error) {
      console.error('[SessionBrowser] Rename failed', error);
    }
    // 切换到另一条会话编辑后，前一次保存不得关闭新编辑框。
    setEdit((current) => {
      if (current !== pending) return current;
      return saved ? undefined : { ...draft, status: 'error' };
    });
  }, [onRenameSession]);

  const renderCard = (session: SessionItem) => (
    <SessionCard
      key={session.id}
      session={session}
      edit={edit?.id === session.id ? edit : undefined}
      tags={sessionTags.tagsBySession.get(session.id)}
      onSelect={onSelectSession}
      onDelete={onDeleteSession}
      onStartEdit={onRenameSession ? handleStartEdit : undefined}
      onSaveEdit={handleSaveEdit}
      onCancelEdit={handleCancelEdit}
      onEditTitleChange={handleEditTitleChange}
      onAddTag={sessionTags.addTag}
      onRemoveTag={sessionTags.removeTag}
    />
  );

  const placeholder = contentMode ? t('search.contentPlaceholder') : t('page.searchPlaceholder');
  const searchField = (
    <div className={embeddedMode ? 'relative flex-1 min-w-0' : 'relative w-48 md:w-56'}>
      <MagnifyingGlass size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={searchInput}
        type="search"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder={embeddedMode ? t('common:search') : placeholder}
        aria-label={placeholder}
        enterKeyHint="search"
        className="w-full h-9 pl-9 pr-11 [&::-webkit-search-cancel-button]:appearance-none [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:text-base"
      />
      {searchQuery && (
        <DsButton variant="nav" type="button" onClick={clearSearch} aria-label={t('page.clearSearch')}
          className="absolute inset-y-0 right-0 !w-11 !p-0 !min-h-0 !rounded-md flex items-center !justify-center text-muted-foreground hover:text-foreground">
          <X size={16} />
        </DsButton>
      )}
    </div>
  );
  const groupModes = browsing && (
    <div className="flex items-center h-9 [@media(pointer:coarse)]:h-12 rounded-lg bg-muted/50 p-0.5">
      {([
        ['time', CalendarBlank, t('browser.groupByTime'), t('browser.time')],
        ['group', Stack, t('browser.groupByGroup'), t('page.groups')],
        ['workspace', Folder, t('browser.groupByWorkspace'), t('workspace.title')],
      ] as const).map(([mode, Icon, label, shortLabel]) => (
        <DsButton
          key={mode}
          variant="nav"
          onClick={() => setGroupMode(mode)}
          aria-pressed={groupMode === mode}
          aria-label={label}
          title={label}
          className={cn(
            '!w-auto flex-1 sm:flex-initial !min-h-0 h-full !justify-center !gap-1.5 !px-1.5 sm:!px-2.5 !rounded-md text-xs font-medium',
            groupMode === mode ? '!bg-background shadow-sm !text-foreground' : 'text-muted-foreground',
          )}
        >
          <Icon size={14} />
          <span className="truncate">{embeddedMode ? shortLabel : label}</span>
        </DsButton>
      ))}
    </div>
  );
  const searchModes = (
    <div className="shrink-0 flex items-center h-9 [@media(pointer:coarse)]:h-12 rounded-lg bg-muted/50 p-0.5">
      {(['title', 'content'] as const).map((mode) => (
        <DsButton variant="nav"
          key={mode}
          type="button"
          aria-pressed={searchMode === mode}
          onClick={() => setSearchMode(mode)}
          className={cn(
            'flex !w-auto !min-h-0 items-center !justify-center !px-2 h-full !rounded-md text-xs font-medium transition-colors [@media(pointer:coarse)]:min-w-[var(--touch-target-size)]',
            searchMode === mode ? '!bg-background shadow-sm !text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {mode === 'content' ? t('search.contentMode') : t('search.titleMode')}
        </DsButton>
      ))}
    </div>
  );

  return (
    <div onKeyDown={handleHistoryKeys} className={cn('flex flex-col h-full bg-background/50', className)}>
      {/* 顶部工具栏 - 简洁风格，响应式布局（嵌入模式下不显示） */}
      {!embeddedMode && (
        <div className="flex-shrink-0 border-b border-border/40 bg-background/95 backdrop-blur-sm px-3 sm:px-6 sticky top-0 z-20">
          {/* 主行：标题、操作按钮 */}
          <div className="flex flex-wrap items-center min-h-14 py-2 gap-2 sm:gap-3">
            {/* 标题 */}
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <h1 className="text-sm sm:text-base font-medium text-foreground whitespace-nowrap">
                {t('browser.title')}
              </h1>
              {browsing && <span className="text-xs px-1.5 py-0.5 rounded-md bg-muted/50 text-muted-foreground shrink-0">
                {filteredCount}
              </span>}
            </div>

            {groupModes}

            <div className="flex-1 min-w-0" />

            {/* 标签过滤按钮 */}
            {browsing && sessionTags.allTags.length > 0 && (
              <DsButton
                variant={showTagFilter || sessionTags.selectedFilterTags.size > 0 ? 'default' : 'ghost'}
                size="sm"
                onClick={() => setShowTagFilter(!showTagFilter)}
                aria-label={t('tags.filterTitle')}
                className={cn('shrink-0 min-w-[var(--touch-target-size)]', sessionTags.selectedFilterTags.size > 0 && 'text-primary')}
              >
                <Tag size={14} />
                {sessionTags.selectedFilterTags.size > 0 && (
                  <span className="text-2xs px-1 rounded-full bg-primary/10">{sessionTags.selectedFilterTags.size}</span>
                )}
              </DsButton>
            )}

            {/* 桌面端搜索框 + 模式切换 */}
            <div className="hidden sm:flex items-center gap-1.5">
              {searchModes}
              {searchField}
            </div>

            {/* 导入迁移快照 */}
            <DsButton variant="ghost" size="sm" onClick={() => void importConversationSnapshotFromFile()} className="shrink-0" aria-label={t('browser.importSession')} title={t('browser.importSession')}>
              <DownloadSimple size={16} className="rotate-180" />
              <span className="hidden xs:inline">{t('browser.importSession')}</span>
            </DsButton>

            {/* 新建按钮（左侧栏可见时隐藏，避免同屏重复新建入口） */}
            {!hideCreateAction && (
              <DsButton variant="ghost" size="sm" onClick={onCreateSession} className="text-primary hover:bg-primary/10 shrink-0">
                <Plus size={16} />
                <span className="hidden xs:inline">{t('page.newSession')}</span>
              </DsButton>
            )}
          </div>

          {/* （原 sm:hidden 移动端搜索行为死代码：非嵌入形态仅在 ≥768px 渲染，已移除；
              移动端搜索/模式切换统一走下方 embeddedMode 分支） */}
        </div>
      )}

      {/* 嵌入模式下的搜索框 + 模式切换 + 标签过滤 + 分组滑块切换：
          sm+ 单行收紧；窄屏保持紧凑两行，减少顶部工具栏占高 */}
      {embeddedMode && (
        <div className={cn(
          'flex-shrink-0 border-b border-border/35 px-3 py-2 flex flex-col gap-1.5 sm:flex-row sm:items-center',
          edit && '[@media(max-height:420px)]:hidden',
        )}>
          <div className="flex items-center gap-1.5 flex-1 min-w-0">
            {searchField}
            {searchModes}
            {/* 标签过滤入口（补齐移动端与桌面的功能对等） */}
            {browsing && sessionTags.allTags.length > 0 && (
              <DsButton
                variant={showTagFilter || sessionTags.selectedFilterTags.size > 0 ? 'default' : 'ghost'}
                size="sm"
                onClick={() => setShowTagFilter(!showTagFilter)}
                className={cn('shrink-0', sessionTags.selectedFilterTags.size > 0 && 'text-primary')}
                aria-label={t('tags.filterTitle')}
                title={t('tags.filterTitle')}
              >
                <Tag size={14} />
                {sessionTags.selectedFilterTags.size > 0 && (
                  <span className="text-2xs px-1 rounded-full bg-primary/10">{sessionTags.selectedFilterTags.size}</span>
                )}
              </DsButton>
            )}
          </div>
          {groupModes}
        </div>
      )}

      {/* 标签过滤面板 */}
      {browsing && showTagFilter && sessionTags.allTags.length > 0 && (
        <div className="flex-shrink-0 border-b border-border/40 px-3 sm:px-6 py-3">
          <TagFilterPanel
            allTags={sessionTags.allTags}
            selectedTags={sessionTags.selectedFilterTags}
            onToggleTag={sessionTags.toggleFilterTag}
            onClear={sessionTags.clearFilter}
          />
        </div>
      )}

      {/* 内容区域 */}
      <CustomScrollArea viewportRef={viewportRef} className="min-h-0 flex-1" viewportClassName={cn("p-3 sm:p-6", embeddedMode && "pb-20")}>
        {browsing && <SessionListLoadError failure={listFailure} onRetry={refresh} />}
        {/* 内容搜索结果 */}
        {sessionSearch.error && (
          <div role="alert" className="flex items-center justify-center gap-2 py-2 text-sm text-muted-foreground">
            {t('search.metadataSearchFailed')}
            <DsButton variant="ghost" size="sm" onClick={sessionSearch.retry}>
              {t('error.retry')}
            </DsButton>
          </div>
        )}
        {!browsing ? (
          <SearchResultList
            key={query}
            sessions={sessions}
            results={contentSearch.results}
            loading={contentSearch.loading}
            error={contentSearch.error}
            query={query}
            onRetry={contentSearch.retry}
            onSelectResult={onSelectSession}
          />
        ) : isLoading ? (
          // 加载状态骨架屏
          <div className={sessionGridClass(embeddedMode)} role="status" aria-label={t('page.loading')}>
            {Array.from({ length: 9 }).map((_, i) => (
              <SessionCardSkeleton key={i} />
            ))}
          </div>
        ) : filteredCount === 0 && sessionSearch.loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
            <CircleNotch size={18} className="animate-spin" />
            {t('search.searching')}
          </div>
        ) : filteredCount === 0 && (sessionSearch.error || listFailure || (!query && hasMore)) ? null : filteredCount === 0 ? (
          // 空状态 - 简洁风格简洁设计（搜索或标签过滤导致的空结果不应提示"暂无会话"）
          (() => {
            const hasActiveFilter = Boolean(searchQuery.trim()) || sessionTags.selectedFilterTags.size > 0;
            return (
              <div className="flex flex-col items-center justify-center py-16 text-muted-foreground" role="status">
                <Chat size={40} className="mb-3 opacity-40" />
                <span className="text-sm mb-2">
                  {hasActiveFilter
                    ? t('browser.noResults')
                    : t('page.noSessions')}
                </span>
                <span className="text-xs text-muted-foreground/60 mb-4">
                  {hasActiveFilter
                    ? t('browser.tryDifferentKeyword')
                    : t('page.selectOrCreate')}
                </span>
                {!hasActiveFilter && (
                  <DsButton variant="ghost" size="sm" onClick={onCreateSession} className="text-primary hover:underline">
                    {t('page.createFirst')}
                  </DsButton>
                )}
              </div>
            );
          })()
        ) : groupMode === 'time' ? (
          // 按时间分组显示会话卡片
          <div className="space-y-6 sm:space-y-8">
            {(['today', 'yesterday', 'previous7Days', 'previous30Days', 'older'] as TimeGroup[]).map(
              (timeGroup) => {
                const timeSessions = timeGroupedSessions.get(timeGroup) || [];
                if (timeSessions.length === 0) return null;

                return (
                  <div key={timeGroup}>
                    {/* 分组标题 - 极简风格 */}
                    <div className="mb-4 flex items-center gap-2 group/header">
                      <span className="min-w-0 truncate text-sm font-medium text-muted-foreground group-hover/header:text-foreground transition-colors">
                        {timeGroupLabels[timeGroup]}
                      </span>
                      <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground/60">
                        {timeSessions.length}
                      </span>
                      <div className="flex-1 h-px bg-border/35 group-hover/header:bg-border/60 transition-colors" />
                    </div>

                    {/* 会话卡片网格 */}
                    <div className={sessionGridClass(embeddedMode)}>
                      {timeSessions.map(renderCard)}
                    </div>
                  </div>
                );
              }
            )}
          </div>
        ) : groupMode === 'workspace' ? (
          <div className="space-y-6 sm:space-y-8">
            {sessionsGroupedByWorkspace.map(({ workspaceKey, sessions: workspaceSessions }) => {
              const summaryCounts = workspaceSessions.reduce(
                (counts, session) => {
                  counts[summarizeTaskSession(session).status] += 1;
                  return counts;
                },
                { running: 0, blocked: 0, completed: 0, unknown: 0 },
              );
              return (
                <section key={workspaceKey}>
                  <div className="mb-4 flex flex-wrap items-center gap-2 group/header">
                    <Folder size={16} className="text-muted-foreground/60 group-hover/header:text-foreground transition-colors" />
                    <span className="min-w-0 truncate text-sm font-medium text-muted-foreground group-hover/header:text-foreground transition-colors">
                      {workspaceKey === 'default' ? t('browser.defaultWorkspace') : workspaceKey}
                    </span>
                    <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground/60">
                      {workspaceSessions.length}
                    </span>
                    {(['running', 'blocked', 'completed'] as const).map(status => (
                      summaryCounts[status] > 0 && (
                        <span key={status} className="text-2xs font-mono tabular-nums text-muted-foreground">
                          {t(`browser.taskStatus.${status}`)} {summaryCounts[status]}
                        </span>
                      )
                    ))}
                    <div className="h-px min-w-8 flex-1 bg-border/35 group-hover/header:bg-border/60 transition-colors" />
                  </div>
                  <div className={sessionGridClass(embeddedMode)}>
                    {workspaceSessions.map(renderCard)}
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          // 按分组显示会话卡片
          <div className="space-y-6 sm:space-y-8">
            {sessionGroupedByGroup.grouped.map(({ group: sessionGroup, sessions: groupSessions }) => {
              if (groupSessions.length === 0) return null;

              // 分组标题带图标/emoji
              const displayIcon = sessionGroup.icon;
              const isEmoji = displayIcon && !/^[a-zA-Z]/.test(displayIcon);
              const groupColor = sessionGroup.color;

              const isCollapsed = visibleCollapsed.has(sessionGroup.id);

              return (
                <div key={sessionGroup.id}>
                  <DsButton variant="nav" type="button" aria-expanded={!isCollapsed}
                    className="mb-2 w-full !px-0 !rounded-md flex items-center gap-2 group/header cursor-pointer select-none"
                    onClick={() => toggleGroupCollapse(sessionGroup.id)}
                  >
                    <CaretDown size={14} className={cn(
                      'text-muted-foreground/60 transition-transform duration-200',
                      isCollapsed && '-rotate-90'
                    )} />
                    {isEmoji ? (
                      <span className="text-sm" style={groupColor ? { color: groupColor } : undefined}>{displayIcon}</span>
                    ) : (
                      <Folder size={16} className="text-muted-foreground/60 group-hover/header:text-foreground transition-colors" style={groupColor ? { color: groupColor } : undefined} />
                    )}
                    <span className="min-w-0 truncate text-sm font-medium text-muted-foreground group-hover/header:text-foreground transition-colors">
                      {sessionGroup.name}
                    </span>
                    <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground/60">
                      {groupSessions.length}
                    </span>
                    <div className="flex-1 h-px bg-border/35 group-hover/header:bg-border/60 transition-colors" />
                  </DsButton>

                  {!isCollapsed && (
                    <div className={sessionGridClass(embeddedMode)}>
                      {groupSessions.map(renderCard)}
                    </div>
                  )}
                </div>
              );
            })}

            {/* 未分组会话 */}
            {sessionGroupedByGroup.ungrouped.length > 0 && (() => {
              const isUngroupedCollapsed = visibleCollapsed.has('__ungrouped__');
              return (
                <div>
                  <DsButton variant="nav" type="button" aria-expanded={!isUngroupedCollapsed}
                    className="mb-2 w-full !px-0 !rounded-md flex items-center gap-2 group/header cursor-pointer select-none"
                    onClick={() => toggleGroupCollapse('__ungrouped__')}
                  >
                    <CaretDown className={cn(
                      'w-3.5 h-3.5 text-muted-foreground/60 transition-transform duration-200',
                      isUngroupedCollapsed && '-rotate-90'
                    )} />
                    <Folder size={16} className="text-muted-foreground/60 group-hover/header:text-foreground transition-colors" />
                    <span className="min-w-0 truncate text-sm font-medium text-muted-foreground group-hover/header:text-foreground transition-colors">
                      {t('browser.ungrouped')}
                    </span>
                    <span className="text-xs font-mono tabular-nums px-1.5 py-0.5 rounded bg-muted/50 text-muted-foreground/60">
                      {sessionGroupedByGroup.ungrouped.length}
                    </span>
                    <div className="flex-1 h-px bg-border/35 group-hover/header:bg-border/60 transition-colors" />
                  </DsButton>

                  {!isUngroupedCollapsed && (
                    <div className={sessionGridClass(embeddedMode)}>
                      {sessionGroupedByGroup.ungrouped.map(renderCard)}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
        {browsing && !query && !isLoading && hasMore && (
          <div className="py-3 text-center">
            {pageFailed && <SessionPageError />}
            <DsButton
              variant="ghost"
              size="sm"
              disabled={loadingMore}
              onClick={() => void useSessionListStore.getState().loadMoreUngrouped().catch(() => {})}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {loadingMore ? t('page.loading') : t('page.loadMore')}
            </DsButton>
          </div>
        )}
      </CustomScrollArea>
    </div>
  );
};

export default SessionBrowser;

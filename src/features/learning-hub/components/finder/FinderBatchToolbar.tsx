import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { 
  ArrowsClockwise,
  Trash, 
  FolderOpen, 
  ArrowSquareOut,
  Eye,
  PencilSimple,
  Chat, 
  X, 
  CheckSquare,
  Square,
  SquaresFour,
  List,
  SortAscending,
  SortDescending,
  Check,
  ListChecks,
  SidebarSimple,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
} from '@/components/ui/app-menu/AppMenu';
import type { SortBy, SortOrder, ViewMode } from '../../stores/finderStore';

interface FinderBatchToolbarProps {
  selectedCount: number;
  totalCount: number;
  onSelectAll: () => void;
  onClearSelection: () => void;
  /** 批量删除；未传则不显示删除按钮（受 VIEW_CAPABILITY 门禁） */
  onBatchDelete?: () => void;
  /** 回收站视图批量还原 */
  onBatchRestore?: () => void;
  onBatchMove?: () => void;
  onBatchAddToChat?: () => void;
  isProcessing?: boolean;
  className?: string;
  /** 视图模式（columns 视图仅桌面全屏宿主使用，本工具栏只提供 grid/list 切换） */
  viewMode?: ViewMode;
  /** 视图模式切换回调 */
  onViewModeChange?: (mode: ViewMode) => void;
  /** 当前排序字段 */
  sortBy?: SortBy;
  /** 当前排序顺序 */
  sortOrder?: SortOrder;
  /** 排序变更回调 */
  onSortChange?: (sortBy: SortBy, sortOrder: SortOrder) => void;
  /** 是否有应用打开 */
  hasOpenApp?: boolean;
  /** 关闭应用回调 */
  onCloseApp?: () => void;
  /** 右侧应用面板折叠时后台保留的打开标签数量 */
  collapsedAppTabCount?: number;
  /** 恢复已折叠的右侧应用面板 */
  onRestoreAppPanel?: () => void;
  /** ★ 2026-06-12（审阅问题 FE-S3）：多选模式开关（触屏设备） */
  multiSelectMode?: boolean;
  /** 多选模式切换回调（传入时显示开关按钮） */
  onToggleMultiSelectMode?: () => void;
  /** 回收站视图：删除按钮文案改为永久删除 */
  isTrashView?: boolean;
  /** 单选打开、快速预览与重命名入口 */
  onOpenSelected?: () => void;
  onQuickLookSelected?: () => void;
  hasSearchExcerpts?: boolean;
  onRenameSelected?: () => void;
}

const SORT_OPTIONS: { value: SortBy; labelKey: string }[] = [
  { value: 'name', labelKey: 'finder.sort.name' },
  { value: 'updatedAt', labelKey: 'finder.sort.updatedAt' },
  { value: 'createdAt', labelKey: 'finder.sort.createdAt' },
  { value: 'type', labelKey: 'finder.sort.type' },
  { value: 'size', labelKey: 'finder.sort.size' },
];

/**
 * FinderBatchToolbar 批量操作工具栏
 * 使用 React.memo 优化，避免文件列表滚动等操作导致不必要的重渲染
 */
export const FinderBatchToolbar = React.memo(function FinderBatchToolbar({
  selectedCount,
  totalCount,
  onSelectAll,
  onClearSelection,
  onBatchDelete,
  onBatchRestore,
  onBatchMove,
  onBatchAddToChat,
  isProcessing = false,
  className,
  viewMode = 'grid',
  onViewModeChange,
  sortBy = 'updatedAt',
  sortOrder = 'desc',
  onSortChange,
  hasOpenApp = false,
  onCloseApp,
  collapsedAppTabCount = 0,
  onRestoreAppPanel,
  multiSelectMode = false,
  onToggleMultiSelectMode,
  isTrashView = false,
  onOpenSelected,
  onQuickLookSelected,
  hasSearchExcerpts = false,
  onRenameSelected,
}: FinderBatchToolbarProps) {
  const { t } = useTranslation(['learningHub', 'common']);

  const hasSelection = selectedCount > 0;
  const permanentDeleteLabel = t('common:delete_permanently', { defaultValue: '彻底删除' });
  const cancelLabel = t('common:cancel', { defaultValue: '取消' });
  const deleteLabel = isTrashView
    ? permanentDeleteLabel
    : t('finder.multiSelect.delete');

  const [confirmingBatchPurge, setConfirmingBatchPurge] = useState(false);

  useEffect(() => {
    if (!isTrashView || selectedCount === 0) {
      setConfirmingBatchPurge(false);
    }
  }, [isTrashView, selectedCount]);

  useEffect(() => {
    if (!confirmingBatchPurge) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setConfirmingBatchPurge(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [confirmingBatchPurge]);

  const allSelected = selectedCount === totalCount && totalCount > 0;

  // 触屏与小屏移动壳：底部工具栏是移动端主要操作入口（多选/排序/批量操作），
  // 放大触控目标（契约第 6 条）；桌面保持原紧凑尺寸。
  const isTouchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const { isSmallScreen } = useBreakpoint();
  const isTouchOrSmall = isTouchPrimary || isSmallScreen;
  const smallIconBtnClass = isTouchOrSmall
    ? 'relative !h-9 !w-9 !p-0 after:absolute after:-inset-1 after:content-[""]'
    : '!h-6 !w-6 !p-1';
  const actionIconBtnClass = isTouchOrSmall
    ? 'relative !h-9 !w-9 !p-0 shrink-0 after:absolute after:-inset-1 after:content-[""]'
    : '!h-7 !w-7 !p-0 shrink-0';

  // Android 返回键：排序菜单（AppMenu 自绘浮层）打开时先关闭菜单（契约第 4 条）
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  useEffect(() => {
    if (!sortMenuOpen) return;
    return registerBackHandler(() => {
      setSortMenuOpen(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [sortMenuOpen]);

  return (
    <div 
      data-testid="finder-batch-toolbar"
      className={cn(
        "@container/batch-toolbar relative -mr-px flex h-10 flex-nowrap items-center gap-1 px-2.5 border-t text-sm shrink-0 overflow-hidden",
        "max-md:min-h-[var(--touch-target-size)] max-md:h-auto max-md:px-2 max-md:py-0.5",
        // 触屏：保持单行零高度跳变，底部留出手势导航安全区
        "[@media(pointer:coarse)]:h-auto [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:px-2 [@media(pointer:coarse)]:py-0.5 [@media(pointer:coarse)]:pb-[var(--mobile-safe-area-bottom,env(safe-area-inset-bottom,0px))]",
        "bg-[color:var(--shell-toolbar-surface,var(--background))]",
        className
      )}
    >
      {/* 左侧：项目计数 + 视图切换 - 允许在窄屏下收缩 */}
      <div className="flex items-center gap-2 min-w-0 shrink">
        {/* 项目计数（data-agent-entity：ACR 搜索/导航后 flash 锚点） */}
        <span data-agent-entity="files:results" className="rounded-md text-xs text-muted-foreground truncate min-w-0">
          {selectedCount > 0
            ? t('finder.statusBar.selectedOfTotal', {
                selected: selectedCount,
                total: totalCount,
              })
            : t('finder.statusBar.itemCount', { count: totalCount })}
        </span>

        {/* 视图切换按钮组 - 在有选中项时可能被隐藏 */}
        {onViewModeChange && !hasSelection && (
          <div className="flex items-center bg-muted/50 rounded-lg p-0.5 gap-0.5 shrink-0">
            <DsButton variant="ghost" size="icon" iconOnly onClick={() => onViewModeChange('grid')} className={cn(smallIconBtnClass, viewMode === 'grid' ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground')} title={t('finder.viewMode.grid')} aria-label={t('finder.viewMode.grid')} aria-pressed={viewMode === 'grid'}>
              <SquaresFour size={isTouchOrSmall ? 18 : 14} />
            </DsButton>
            <DsButton variant="ghost" size="icon" iconOnly onClick={() => onViewModeChange('list')} className={cn(smallIconBtnClass, viewMode === 'list' ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground')} title={t('finder.viewMode.list')} aria-label={t('finder.viewMode.list')} aria-pressed={viewMode === 'list'}>
              <List size={isTouchOrSmall ? 18 : 14} />
            </DsButton>
          </div>
        )}

        {/* ★ 多选模式开关（触屏设备，由父组件决定是否传入） */}
        {onToggleMultiSelectMode && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={onToggleMultiSelectMode}
            className={cn(
              smallIconBtnClass,
              'shrink-0',
              multiSelectMode
                ? 'bg-primary/10 text-primary hover:bg-primary/15'
                : 'text-muted-foreground hover:text-foreground'
            )}
            title={multiSelectMode ? t('multiSelect.exit') : t('multiSelect.enable')}
            aria-label={multiSelectMode ? t('multiSelect.exit') : t('multiSelect.enable')}
            aria-pressed={multiSelectMode}
          >
            <ListChecks size={isTouchOrSmall ? 18 : 14} />
          </DsButton>
        )}

        {/* 排序菜单 - 在有选中项时隐藏 */}
        {onSortChange && !hasSelection && (
          <AppMenu open={sortMenuOpen} onOpenChange={setSortMenuOpen}>
            <AppMenuTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={cn(smallIconBtnClass, 'text-muted-foreground hover:text-foreground shrink-0')}
                title={t('finder.sort.title')}
                aria-label={t('finder.sort.title')}
              >
                {sortOrder === 'asc' ? <SortAscending size={isTouchOrSmall ? 18 : 14} /> : <SortDescending size={isTouchOrSmall ? 18 : 14} />}
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent align="start" width={170}>
              {SORT_OPTIONS.map((opt) => (
                <AppMenuItem
                  key={opt.value}
                  onClick={() => onSortChange(opt.value, sortOrder)}
                  icon={sortBy === opt.value ? <Check size={14} /> : <span className="w-3.5" />}
                >
                  {t(opt.labelKey)}
                </AppMenuItem>
              ))}
              <AppMenuSeparator />
              <AppMenuItem
                onClick={() => onSortChange(sortBy, 'asc')}
                icon={sortOrder === 'asc' ? <Check size={14} /> : <span className="w-3.5" />}
              >
                {t('finder.sort.asc')}
              </AppMenuItem>
              <AppMenuItem
                onClick={() => onSortChange(sortBy, 'desc')}
                icon={sortOrder === 'desc' ? <Check size={14} /> : <span className="w-3.5" />}
              >
                {t('finder.sort.desc')}
              </AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        )}
      </div>

      {/* 全选开关（有选中项时显示）：不可收缩，窄栏里被裁掉一半会只剩一道「[」 */}
      {hasSelection && (
        <div className="flex items-center gap-1 text-accent-foreground shrink-0 ml-1">
          <DsButton variant="ghost" size="icon" iconOnly onClick={allSelected ? onClearSelection : onSelectAll} className={cn(smallIconBtnClass, 'shrink-0')} title={allSelected ? t('finder.batch.deselectAll') : t('finder.batch.selectAll')} aria-label={allSelected ? t('finder.batch.deselectAll') : t('finder.batch.selectAll')}>
            {allSelected ? (
              <CheckSquare size={16} />
            ) : (
              <Square size={16} />
            )}
          </DsButton>
          {/* 计数已由左侧 selectedOfTotal 文案展示，这里不再重复渲染 */}
        </div>
      )}

      {/* 右侧操作区域：保持单行 40px 零跳动，窄容器下仅展示精简图标动作 */}
      <div
        data-testid="finder-batch-actions"
        className="flex flex-nowrap items-center justify-end gap-0.5 ml-auto shrink-0"
      >
        {/* 批量操作按钮 - 仅在有选中项时显示 */}
        {hasSelection && (
          <>
            {!isTrashView && selectedCount === 1 && onOpenSelected && (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={onOpenSelected}
                disabled={isProcessing}
                className={cn(
                  'shrink-0 text-xs text-primary hover:bg-primary/10',
                  isTouchOrSmall
                    ? 'relative !h-9 !w-9 !px-0 !gap-0 after:absolute after:-inset-1 after:content-[""] @[520px]/batch-toolbar:!w-auto @[520px]/batch-toolbar:!px-2.5 @[520px]/batch-toolbar:!gap-1 max-md:!w-9 max-md:!px-0 max-md:!gap-0'
                    : '!h-7 !w-7 !px-0 !gap-0 @[520px]/batch-toolbar:!w-auto @[520px]/batch-toolbar:!px-2 @[520px]/batch-toolbar:!gap-1',
                )}
                title={t('contextMenu.open')}
                aria-label={t('contextMenu.open')}
              >
                <ArrowSquareOut size={isTouchOrSmall ? 16 : 14} aria-hidden="true" />
                <span className="hidden @[520px]/batch-toolbar:inline max-md:!hidden">{t('contextMenu.open')}</span>
              </DsButton>
            )}
            {!isTrashView && selectedCount === 1 && onQuickLookSelected && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={onQuickLookSelected}
                disabled={isProcessing}
                className={cn(
                  actionIconBtnClass, 'text-accent-foreground hover:bg-[var(--interactive-hover)]',
                  hasSearchExcerpts && '@[650px]/batch-toolbar:!w-auto @[650px]/batch-toolbar:!px-2 @[650px]/batch-toolbar:!gap-1',
                )}
                title={t(hasSearchExcerpts ? 'finder.previewExcerpts' : 'finder.quickLook.title')}
                aria-label={t(hasSearchExcerpts ? 'finder.previewExcerpts' : 'finder.quickLook.title')}
              >
                <Eye size={16} />
                {hasSearchExcerpts && (
                  <span className="hidden text-xs @[650px]/batch-toolbar:inline">{t('finder.previewExcerpts')}</span>
                )}
              </DsButton>
            )}
            {!isTrashView && selectedCount === 1 && onRenameSelected && (
              <DsButton
                variant="ghost"
                size="sm"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onRenameSelected}
                disabled={isProcessing}
                data-testid="finder-toolbar-rename"
                className={cn(
                  'shrink-0 text-xs text-accent-foreground hover:bg-[var(--interactive-hover)]',
                  isTouchOrSmall
                    ? 'relative !h-9 !w-9 !px-0 !gap-0 after:absolute after:-inset-1 after:content-[""] @[520px]/batch-toolbar:!w-auto @[520px]/batch-toolbar:!px-2.5 @[520px]/batch-toolbar:!gap-1 max-md:!w-9 max-md:!px-0 max-md:!gap-0'
                    : '!h-7 !w-7 !px-0 !gap-0 @[520px]/batch-toolbar:!w-auto @[520px]/batch-toolbar:!px-2 @[520px]/batch-toolbar:!gap-1',
                )}
                title={t('contextMenu.rename')}
                aria-label={t('contextMenu.rename')}
              >
                <PencilSimple size={isTouchOrSmall ? 16 : 14} aria-hidden="true" />
                <span className="hidden @[520px]/batch-toolbar:inline max-md:!hidden">{t('contextMenu.rename')}</span>
              </DsButton>
            )}
            {onBatchAddToChat && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={onBatchAddToChat}
                disabled={isProcessing}
                className={cn(actionIconBtnClass, 'text-accent-foreground hover:bg-[var(--interactive-hover)]')}
                title={t('finder.multiSelect.addToChat')}
                aria-label={t('finder.multiSelect.addToChat')}
              >
                <Chat size={16} />
              </DsButton>
            )}

            {onBatchMove && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={onBatchMove}
              disabled={isProcessing}
              className={cn(actionIconBtnClass, 'text-accent-foreground hover:bg-[var(--interactive-hover)]')}
              title={t('finder.multiSelect.move')}
              aria-label={t('finder.multiSelect.move')}
            >
              <FolderOpen size={16} />
            </DsButton>
            )}

            {isTrashView && onBatchRestore && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={onBatchRestore}
              disabled={isProcessing}
              className={cn(
                'h-7 px-2 gap-1 text-xs text-primary hover:bg-primary/10',
                isTouchPrimary && '!h-[var(--touch-target-size)] px-3',
              )}
              title={t('finder.contextMenu.restore')}
              aria-label={t('finder.contextMenu.restore')}
            >
              <ArrowsClockwise size={14} aria-hidden="true" />
              <span>{t('finder.contextMenu.restore')}</span>
            </DsButton>
            )}

            {onBatchDelete && (
              isTrashView ? (
                confirmingBatchPurge ? (
                  <div
                    role="group"
                    data-testid="finder-batch-permanent-delete-confirm"
                    aria-label={t('finder.trash.confirmBatchPermanentDelete', { count: selectedCount })}
                    className="flex items-center gap-1 rounded-md border border-destructive/35 bg-destructive/5 px-1.5 py-0.5"
                  >
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmingBatchPurge(false)}
                      disabled={isProcessing}
                      data-testid="finder-batch-permanent-delete-cancel"
                      className={cn(
                        'h-6 px-2 text-xs text-muted-foreground hover:text-foreground hover:bg-[var(--interactive-hover)]',
                        isTouchPrimary && '!h-9 px-2.5',
                      )}
                    >
                      {cancelLabel}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setConfirmingBatchPurge(false);
                        onBatchDelete();
                      }}
                      disabled={isProcessing}
                      data-testid="finder-batch-permanent-delete-confirm-action"
                      className={cn(
                        'h-6 px-2 gap-1 text-xs font-medium bg-destructive text-destructive-foreground hover:bg-destructive/90',
                        isTouchPrimary && '!h-9 px-2.5',
                      )}
                      title={permanentDeleteLabel}
                      aria-label={permanentDeleteLabel}
                    >
                      <Trash size={13} aria-hidden="true" />
                      <span>{permanentDeleteLabel}</span>
                    </DsButton>
                  </div>
                ) : (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmingBatchPurge(true)}
                    disabled={isProcessing}
                    data-testid="finder-batch-permanent-delete"
                    className={cn(
                      'h-7 px-2 gap-1 text-xs font-medium text-destructive hover:bg-destructive/10',
                      isTouchPrimary && '!h-[var(--touch-target-size)] px-3',
                    )}
                    title={permanentDeleteLabel}
                    aria-label={permanentDeleteLabel}
                  >
                    <Trash size={14} aria-hidden="true" />
                    <span>{permanentDeleteLabel}</span>
                  </DsButton>
                )
              ) : (
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  onClick={onBatchDelete}
                  disabled={isProcessing}
                  className={cn(actionIconBtnClass, 'text-destructive hover:bg-destructive/10')}
                  title={deleteLabel}
                  aria-label={deleteLabel}
                >
                  <Trash size={16} />
                </DsButton>
              )
            )}

            {/* 清除选择按钮 */}
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={onClearSelection}
              className={cn(actionIconBtnClass, 'hover:bg-[var(--interactive-hover)]')}
              title={t('common:close')}
              aria-label={t('common:close')}
            >
              <X size={16} className="text-accent-foreground" />
            </DsButton>
          </>
        )}

        {/* 恢复已折叠的右侧应用面板 - 无选中项且右侧栏被拖压收起时显示 */}
        {!hasSelection && collapsedAppTabCount > 0 && onRestoreAppPanel && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onRestoreAppPanel}
            data-testid="finder-restore-app-panel"
            className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            title={t('finder.appPanel.restoreTitle')}
            aria-label={t('finder.appPanel.restoreTitle')}
          >
            <SidebarSimple size={14} aria-hidden="true" />
            <span>{t('finder.appPanel.restore', { count: collapsedAppTabCount })}</span>
          </DsButton>
        )}

        {/* 关闭应用按钮 - 无选中项但有应用打开时显示 */}
        {!hasSelection && hasOpenApp && onCloseApp && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onCloseApp}
            className={cn(
              'gap-1.5 text-xs text-muted-foreground hover:text-foreground',
              isTouchPrimary ? '!h-[var(--touch-target-size)]' : 'h-7',
            )}
          >
            <X size={14} />
            {t('finder.appPanel.close')}
          </DsButton>
        )}
      </div>
    </div>
  );
});

import React from 'react';
import { createPortal } from 'react-dom';
import { X, CheckSquare, ListChecks, CaretLeft, CaretRight, House } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import type { DstuNode } from '@/dstu';
import type { FinderPath } from '../stores/finderStore';
import type { LearningHubSidebarProps } from '../types';
import type { SidebarT } from './sidebarConstants';
import type { useMemoryFolderDisplay } from './useMemoryFolderDisplay';

export interface SidebarCanvasNavBarProps {
  t: SidebarT;
  isSmallScreen: boolean;
  goBack: () => void;
  goForward: () => void;
  historyIndex: number;
  history: FinderPath[];
  jumpToBreadcrumb: (index: number) => void;
  displayBreadcrumbs: ReturnType<typeof useMemoryFolderDisplay>['displayBreadcrumbs'];
}

/** Canvas 模式导航栏（保留导出以兼容旧引用） */
export function SidebarCanvasNavBar({
  t,
  isSmallScreen,
  goBack,
  goForward,
  historyIndex,
  history,
  jumpToBreadcrumb,
  displayBreadcrumbs,
}: SidebarCanvasNavBarProps) {
  return (
    <div className="study-shell-toolbar flex items-center gap-1 px-1.5 py-1 border-b shrink-0 min-w-0">
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        className={cn('p-0 shrink-0', !isSmallScreen && 'h-6 w-6')}
        onClick={goBack}
        disabled={historyIndex <= 0}
        title={t('finder.toolbar.back')}
      >
        <CaretLeft className={isSmallScreen ? 'w-5 h-5' : 'w-3.5 h-3.5'} />
      </DsButton>
      <DsButton
        variant="ghost"
        size="icon"
        iconOnly
        className={cn('p-0 shrink-0', !isSmallScreen && 'h-6 w-6')}
        onClick={goForward}
        disabled={historyIndex >= history.length - 1}
        title={t('finder.toolbar.forward')}
      >
        <CaretRight className={isSmallScreen ? 'w-5 h-5' : 'w-3.5 h-3.5'} />
      </DsButton>
      <div className="flex items-center gap-0.5 min-w-0 overflow-hidden text-xs">
        <DsButton variant="ghost" size="icon" iconOnly onClick={() => jumpToBreadcrumb(-1)} className={cn('shrink-0 !p-0', !isSmallScreen && '!h-4 !w-4')} title={t('learningHub:title')} aria-label={t('breadcrumb.home')}>
          <House className={isSmallScreen ? 'w-4 h-4' : 'w-3 h-3'} />
        </DsButton>
        {displayBreadcrumbs.map((crumb, index) => (
          <React.Fragment key={crumb.id}>
            <span className="text-muted-foreground/50 shrink-0">/</span>
            {index === displayBreadcrumbs.length - 1 ? (
              <span className="truncate text-foreground font-medium">{crumb.name}</span>
            ) : (
              <DsButton
                variant="ghost"
                size="sm"
                onClick={() => jumpToBreadcrumb(index)}
                className={cn(
                  '!h-auto !p-0 truncate text-muted-foreground hover:text-foreground',
                  isSmallScreen
                    ? '!px-2'
                    : '[@media(pointer:coarse)]:!px-2',
                )}
              >
                {crumb.name}
              </DsButton>
            )}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
}

export interface SidebarCanvasToolbarProps {
  t: SidebarT;
  isSmallScreen: boolean;
  isMultiSelectMode: boolean;
  selectedIds: Set<string>;
  items: DstuNode[];
  handleClearSelection: () => void;
  handleSelectAll: () => void;
  canAddToChatInCurrentView: boolean;
  handleBatchAddToChat: () => Promise<void>;
  isBatchProcessing: boolean;
  isInjecting: boolean;
  toggleMultiSelect: () => void;
  onClose?: () => void;
}

/** Canvas 模式顶部工具栏（保留导出以兼容旧引用） */
export function SidebarCanvasToolbar({
  t,
  isSmallScreen,
  isMultiSelectMode,
  selectedIds,
  items,
  handleClearSelection,
  handleSelectAll,
  canAddToChatInCurrentView,
  handleBatchAddToChat,
  isBatchProcessing,
  isInjecting,
  toggleMultiSelect,
  onClose,
}: SidebarCanvasToolbarProps) {
  return (
    <div className="study-shell-toolbar flex items-center justify-between px-2 py-1.5 border-b shrink-0">
      <div className="flex items-center gap-1.5 min-w-0">
        {isMultiSelectMode ? (
          <>
            <span className="text-xs font-medium whitespace-nowrap">
              {selectedIds.size > 0
                ? t('finder.canvas.selected', { count: selectedIds.size })
                : t('finder.canvas.selectHint')}
            </span>
            {selectedIds.size > 0 && (
              <>
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="h-6 text-xs px-1.5"
                  onClick={selectedIds.size === items.length ? handleClearSelection : handleSelectAll}
                  title={selectedIds.size === items.length ? t('finder.batch.deselectAll') : t('finder.batch.selectAll')}
                >
                  {selectedIds.size === items.length
                    ? <CheckSquare className="w-3.5 h-3.5" />
                    : t('finder.batch.selectAll')}
                </DsButton>
                {canAddToChatInCurrentView && (
                <DsButton
                  variant="primary"
                  size="sm"
                  className="h-6 text-xs px-2"
                  onClick={handleBatchAddToChat}
                  disabled={isBatchProcessing || isInjecting}
                >
                  {isInjecting
                    ? t('finder.canvas.adding')
                    : t('finder.canvas.addToChat')}
                </DsButton>
                )}
              </>
            )}
          </>
        ) : (
          <span className="text-xs text-muted-foreground whitespace-nowrap">
            {t('finder.statusBar.itemCount', { count: items.length })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-0.5 shrink-0">
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className={cn(
            'p-0',
            !isSmallScreen && 'h-7 w-7',
            isMultiSelectMode && 'bg-primary/10 text-primary hover:bg-primary/15',
          )}
          onClick={toggleMultiSelect}
          title={isMultiSelectMode ? t('finder.canvas.exitMultiSelect') : t('finder.canvas.multiSelect')}
        >
          <ListChecks className={isSmallScreen ? 'w-5 h-5' : 'w-4 h-4'} />
        </DsButton>
        {onClose && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className={cn('p-0', !isSmallScreen && 'h-7 w-7')}
            onClick={onClose}
            title={t('common:close')}
          >
            <X className={isSmallScreen ? 'w-5 h-5' : 'w-4 h-4'} />
          </DsButton>
        )}
      </div>
    </div>
  );
}

export type SidebarCanvasBarProps = SidebarCanvasNavBarProps & SidebarCanvasToolbarProps
  & Pick<LearningHubSidebarProps, 'toolbarHost'>;

/** Canvas 模式合并单行顶栏：导航面包屑/多选状态 + 多选切换与关闭按钮 */
export function SidebarCanvasBar({
  toolbarHost,
  t,
  isSmallScreen,
  goBack,
  goForward,
  historyIndex,
  history,
  jumpToBreadcrumb,
  displayBreadcrumbs,
  isMultiSelectMode,
  selectedIds,
  items,
  handleClearSelection,
  handleSelectAll,
  canAddToChatInCurrentView,
  handleBatchAddToChat,
  isBatchProcessing,
  isInjecting,
  toggleMultiSelect,
  onClose,
}: SidebarCanvasBarProps) {
  const showNav = displayBreadcrumbs.length > 0 || historyIndex > 0 || history.length > 1;
  const toggleLabel = isMultiSelectMode ? t('finder.canvas.exitMultiSelect') : t('finder.canvas.multiSelect');
  const navIconClass = toolbarHost ? '!w-[28px] !rounded-full' : !isSmallScreen && 'h-6 w-6';

  const toolbar = (
    <div
      data-wb-no-drag={toolbarHost ? '' : undefined}
      onPointerDown={toolbarHost ? event => event.stopPropagation() : undefined}
      onDoubleClick={toolbarHost ? event => event.stopPropagation() : undefined}
      className={cn(
        'flex min-w-0 items-center justify-between',
        toolbarHost
          ? 'pointer-events-none h-full w-full gap-1 pl-2 pr-1 [&_button:enabled]:pointer-events-auto [&_button]:!h-[28px]'
          : 'study-shell-toolbar gap-1.5 px-2 py-1.5 border-b border-border/60 shrink-0',
      )}
    >
      <div className="flex items-center gap-1 min-w-0 flex-1">
        {isMultiSelectMode ? (
          <>
            <span className={cn('text-xs font-medium whitespace-nowrap', toolbarHost && 'truncate')}>
              {selectedIds.size > 0
                ? t('finder.canvas.selected', { count: selectedIds.size })
                : t('finder.canvas.selectHint')}
            </span>
            {selectedIds.size > 0 && (
              <>
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="h-6 text-xs px-1.5"
                  onClick={selectedIds.size === items.length ? handleClearSelection : handleSelectAll}
                  title={selectedIds.size === items.length ? t('finder.batch.deselectAll') : t('finder.batch.selectAll')}
                  aria-label={selectedIds.size === items.length ? t('finder.batch.deselectAll') : undefined}
                >
                  {selectedIds.size === items.length
                    ? <CheckSquare className="w-3.5 h-3.5" />
                    : t('finder.batch.selectAll')}
                </DsButton>
                {canAddToChatInCurrentView && (
                  <DsButton
                    variant="primary"
                    size="sm"
                    className="h-6 text-xs px-2"
                    onClick={handleBatchAddToChat}
                    disabled={isBatchProcessing || isInjecting}
                  >
                    {isInjecting
                      ? t('finder.canvas.adding')
                      : t('finder.canvas.addToChat')}
                  </DsButton>
                )}
              </>
            )}
          </>
        ) : showNav ? (
          <>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className={cn('p-0 shrink-0', navIconClass)}
              onClick={goBack}
              disabled={historyIndex <= 0}
              title={t('finder.toolbar.back')}
              aria-label={t('finder.toolbar.back')}
            >
              <CaretLeft className={isSmallScreen ? 'w-5 h-5' : 'w-3.5 h-3.5'} />
            </DsButton>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className={cn('p-0 shrink-0', navIconClass)}
              onClick={goForward}
              disabled={historyIndex >= history.length - 1}
              title={t('finder.toolbar.forward')}
              aria-label={t('finder.toolbar.forward')}
            >
              <CaretRight className={isSmallScreen ? 'w-5 h-5' : 'w-3.5 h-3.5'} />
            </DsButton>
            <div className="flex items-center gap-0.5 min-w-0 overflow-hidden text-xs">
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                onClick={() => jumpToBreadcrumb(-1)}
                className={cn('shrink-0 !p-0', toolbarHost ? navIconClass : !isSmallScreen && '!h-5 !w-5')}
                title={t('learningHub:title')}
                aria-label={t('breadcrumb.home')}
              >
                <House className={isSmallScreen ? 'w-4 h-4' : 'w-3 h-3'} />
              </DsButton>
              {toolbarHost && !displayBreadcrumbs.length && (
                <span className="truncate font-medium">{t('learningHub:title')}</span>
              )}
              {displayBreadcrumbs.map((crumb, index) => (
                <React.Fragment key={crumb.id}>
                  <span className="text-muted-foreground/50 shrink-0">/</span>
                  {index === displayBreadcrumbs.length - 1 ? (
                    <span className={cn('truncate text-foreground font-medium', toolbarHost && 'shrink-0 max-w-[60%]')}>{crumb.name}</span>
                  ) : (
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => jumpToBreadcrumb(index)}
                      title={toolbarHost ? crumb.name : undefined}
                      className={cn(
                        '!h-auto !p-0 truncate text-muted-foreground hover:text-foreground',
                        toolbarHost && 'min-w-0 !shrink',
                        isSmallScreen ? '!px-2' : '[@media(pointer:coarse)]:!px-2',
                      )}
                    >
                      {toolbarHost ? <span className="truncate">{crumb.name}</span> : crumb.name}
                    </DsButton>
                  )}
                </React.Fragment>
              ))}
            </div>
          </>
        ) : (
          <span className={cn('text-xs text-muted-foreground whitespace-nowrap', toolbarHost && 'truncate pl-1')}>
            {toolbarHost && <span className="mr-2 text-ui font-medium text-foreground">{t('learningHub:title')}</span>}
            {t('finder.statusBar.itemCount', { count: items.length })}
          </span>
        )}
      </div>
      <div className="flex items-center gap-0.5 shrink-0">
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          className={cn(
            'p-0',
            toolbarHost ? navIconClass : !isSmallScreen && 'h-7 w-7',
            isMultiSelectMode && 'bg-primary/10 text-primary hover:bg-primary/15',
          )}
          onClick={toggleMultiSelect}
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-pressed={isMultiSelectMode}
        >
          <ListChecks className={isSmallScreen ? 'w-5 h-5' : 'w-4 h-4'} />
        </DsButton>
        {onClose && !toolbarHost && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className={cn('p-0', !isSmallScreen && 'h-7 w-7')}
            onClick={onClose}
            title={t('common:close')}
            aria-label={t('common:close')}
          >
            <X className={isSmallScreen ? 'w-5 h-5' : 'w-4 h-4'} />
          </DsButton>
        )}
      </div>
    </div>
  );

  return toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar;
}

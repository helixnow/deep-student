/**
 * FinderMoveFolderDialog — 「移动到…」文件夹选择对话框
 *
 * 每个可选目标（包括「根目录」及所有可移动文件夹）均为可交互 `<button>`，
 * 带有 `aria-selected`、高亮状态与当前目标提示，避免非交互节点导致键盘或辅助技术无法选中。
 */
import React, { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Folder,
  CaretRight,
  CaretLeft,
  House,
  CircleNotch,
  FolderOpen as FolderInputIcon,
} from '@phosphor-icons/react';
import { DsDialog, DsDialogHeader, DsDialogTitle, DsDialogFooter } from '@/components/ui/DsDialog';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { touchTargetCoarseClassName } from '@/components/ui/TouchTarget';
import type { FolderTreeNode } from '@/dstu/types/folder';
import { useFolderPicker } from '../hooks/useFolderPicker';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ResourceName } from '../components/ResourceName';
import { BACK_PRIORITY, hasOpenRadixOverlayBesides, registerVisibilityGuardedBackHandler } from '@/app/navigation/androidBackCoordinator';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { readCssDurationMs, useMotionPresence } from '@/hooks/useMotionPresence';
import { useMobileSubviewChrome } from '@/components/layout';
import { isInternalMemoryVfsName } from '../memoryFolderLabels';
import '../components/finder/finder-animations.css';

export interface FinderMoveFolderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  excludeFolderIds?: string[];
  onConfirm: (targetFolderId: string | null) => void;
  title?: string;
  inline?: boolean;
  footerStart?: React.ReactNode;
  confirmLabel?: string;
}

/** Keep the path only for the selected folder, even in a deeply nested tree. */
function findFolderPath(
  nodes: FolderTreeNode[], id: string, excluded: ReadonlySet<string>, path: string[] = [],
): string[] | undefined {
  for (const { folder, children } of nodes) {
    // A source can become excluded while the move dialog is open, including an ancestor.
    if (excluded.has(folder.id)) continue;
    path.push(folder.title);
    if (folder.id === id || (children?.length && findFolderPath(children, id, excluded, path))) return path;
    path.pop();
  }
  return undefined;
}

function DestinationPath({ path }: { path: string[] }) {
  const name = path[path.length - 1];
  const parent = path[path.length - 2];
  const fullPath = path.join('/');
  return (
    <details className="group min-w-0 flex-1">
      <summary
        tabIndex={0}
        aria-label={fullPath}
        className={cn(
          'flex min-w-0 cursor-pointer items-center rounded-sm focus-visible:ring-2 focus-visible:ring-ring',
          touchTargetCoarseClassName,
        )}
      >
        <span className="flex min-w-0 flex-1 items-baseline">
          {path.length > 2 && (
            <>
              <span className="min-w-[1em] max-w-max flex-1 truncate">{path.slice(0, -2).join('/')}</span>
              <span className="shrink-0">/</span>
            </>
          )}
          {parent && (
            <>
              <ResourceName name={parent} />
              <span className="shrink-0">/</span>
            </>
          )}
          <ResourceName name={name} className={cn('font-medium text-foreground', parent && 'max-w-[55%] shrink-0')} />
        </span>
        <CaretRight size={14} aria-hidden className="ml-1 shrink-0 group-open:rotate-90" />
      </summary>
      <ScrollArea
        className="flex max-h-[20dvh] flex-col"
        viewportClassName="max-h-[inherit] overscroll-contain"
        viewportProps={{ tabIndex: 0 }}
      >
        <div className="py-1 pr-4 text-foreground [overflow-wrap:anywhere]" data-selectable="true">{fullPath}</div>
      </ScrollArea>
    </details>
  );
}

interface FolderNodeRowProps {
  node: FolderTreeNode;
  level: number;
  selectedId: string | null;
  excludeIds: Set<string>;
  expandedIds: Set<string>;
  onSelect: (id: string) => void;
  onToggleExpand: (id: string) => void;
  parentExcluded?: boolean;
}

const FolderNodeRow: React.FC<FolderNodeRowProps> = ({
  node,
  level,
  selectedId,
  excludeIds,
  expandedIds,
  onSelect,
  onToggleExpand,
  parentExcluded = false,
}) => {
  const { t } = useTranslation('learningHub');
  const isExcluded = parentExcluded || excludeIds.has(node.folder.id);
  const isSelected = !isExcluded && selectedId === node.folder.id;
  const isExpanded = expandedIds.has(node.folder.id);
  const hasChildren = (node.children?.length ?? 0) > 0;

  return (
    <div role="none">
      <div
        className="flex items-center gap-1"
        style={{ paddingInlineStart: `min(25%, ${level * 18}px)` }}
      >
        {hasChildren ? (
          <button
            type="button"
            className={cn(
              'w-7 h-7 shrink-0 inline-flex items-center justify-center rounded hover:bg-[var(--interactive-hover)] transition-colors',
              touchTargetCoarseClassName,
            )}
            onClick={() => onToggleExpand(node.folder.id)}
            aria-expanded={isExpanded}
            aria-label={isExpanded ? t('finder.folderPicker.collapseFolder') : t('finder.folderPicker.expandFolder')}
          >
            <CaretRight
              size={12}
              className={cn(
                'text-muted-foreground transition-transform duration-150',
                isExpanded && 'rotate-90',
              )}
            />
          </button>
        ) : (
          <span className={cn("w-7 shrink-0", touchTargetCoarseClassName)} aria-hidden="true" />
        )}

        <button
          type="button"
          disabled={isExcluded}
          aria-label={node.folder.title}
          aria-selected={isSelected}
          aria-pressed={isSelected}
          data-selected={isSelected ? 'true' : undefined}
          data-folder-option-id={node.folder.id}
          onClick={() => {
            if (!isExcluded) onSelect(node.folder.id);
          }}
          className={cn(
            'flex-1 min-w-0 flex items-center justify-start gap-2 py-2 px-2.5 rounded-md text-left',
            touchTargetCoarseClassName,
            'transition-all duration-150 ease-out active:scale-[0.99]',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
            isExcluded && 'opacity-40 cursor-not-allowed',
            !isExcluded && !isSelected && 'cursor-pointer hover:bg-[var(--interactive-hover)]',
            isSelected && 'bg-primary/10 text-primary font-medium ring-1 ring-primary/35',
          )}
        >
          <Folder
            size={16}
            className={cn(
              'shrink-0 transition-colors duration-150',
              isSelected ? 'text-primary' : 'text-warning',
            )}
          />
          <ResourceName name={node.folder.title} title={node.folder.title} className="text-sm" />
        </button>
      </div>

      {hasChildren && isExpanded && (
        <div role="group">
          {node.children.map((child) => (
            <FolderNodeRow
              key={child.folder.id}
              node={child}
              level={level + 1}
              selectedId={selectedId}
              excludeIds={excludeIds}
              expandedIds={expandedIds}
              onSelect={onSelect}
              onToggleExpand={onToggleExpand}
              parentExcluded={isExcluded}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export const FinderMoveFolderDialog: React.FC<FinderMoveFolderDialogProps> = ({
  open,
  onOpenChange,
  excludeFolderIds = [],
  onConfirm,
  title,
  inline = false,
  footerStart,
  confirmLabel,
}) => {
  const { t } = useTranslation(['learningHub', 'common', 'dstu']);
  const {
    tree, isLoading, error, retry, selectedId, setSelectedId, expandedIds, handleToggleExpand,
  } = useFolderPicker(open, isInternalMemoryVfsName, 'all');

  const excludeSet = useMemo(() => new Set(excludeFolderIds), [excludeFolderIds]);
  const rootLabel = t('learningHub:folder.root');

  const selectedPath = useMemo(
    () => selectedId === null ? undefined : findFolderPath(tree, selectedId, excludeSet),
    [tree, selectedId, excludeSet],
  );

  const canConfirm = open && !isLoading && !error && (selectedId === null || Boolean(selectedPath));
  const handleConfirm = () => {
    if (!canConfirm) return;
    onConfirm(selectedId);
    onOpenChange(false);
  };

  const resolvedTitle = title || t('learningHub:finder.folderPicker.title');

  const subviewChromeHosted = useMobileSubviewChrome(
    {
      title: resolvedTitle,
      onBack: () => onOpenChange(false),
      screen: 'center',
    },
    inline && open,
  );

  const treeBody = isLoading ? (
    <div className="flex items-center justify-center h-32 px-5">
      <CircleNotch size={20} className="animate-spin text-muted-foreground" />
    </div>
  ) : error ? (
    <div className="flex flex-col items-center justify-center gap-2 h-32 px-5 text-sm text-destructive">
      <span role="alert">{error.message || t('learningHub:finder.folderPicker.loadFailed')}</span>
      <DsButton size="sm" onClick={retry}>{t('common:retry')}</DsButton>
    </div>
  ) : (
    <div
      className={cn('py-1 space-y-1', inline ? 'px-3' : 'px-5')}
      role="listbox"
      aria-label={resolvedTitle}
    >
      <button
        type="button"
        aria-selected={selectedId === null}
        aria-pressed={selectedId === null}
        data-selected={selectedId === null ? 'true' : undefined}
        data-folder-option-id="root"
        onClick={() => setSelectedId(null)}
        className={cn(
          'w-full flex items-center justify-start gap-2 py-2 px-3 rounded-md text-left',
          touchTargetCoarseClassName,
          'transition-all duration-150 ease-out active:scale-[0.99]',
          'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50',
          selectedId === null
            ? 'bg-primary/10 text-primary font-medium ring-1 ring-primary/35'
            : 'cursor-pointer hover:bg-[var(--interactive-hover)]',
        )}
      >
        <House
          size={16}
          className={cn(
            'shrink-0 transition-colors duration-150',
            selectedId === null ? 'text-primary' : 'text-muted-foreground',
          )}
        />
        <span className="text-sm">{rootLabel}</span>
      </button>

      {tree.length === 0 ? (
        <div className="text-center py-6 text-xs text-muted-foreground">
          {t('learningHub:finder.folderPicker.noSubfolders')}
        </div>
      ) : (
        <div className="space-y-0.5">
          {tree.map((node) => (
            <FolderNodeRow
              key={node.folder.id}
              node={node}
              level={0}
              selectedId={selectedId}
              excludeIds={excludeSet}
              expandedIds={expandedIds}
              onSelect={setSelectedId}
              onToggleExpand={handleToggleExpand}
            />
          ))}
        </div>
      )}
    </div>
  );

  const destinationSummary = (
    <div
      className={cn(
        'flex min-w-0 shrink-0 items-baseline gap-1.5 text-caption text-muted-foreground',
        inline ? 'px-4 py-1.5' : 'px-5 pb-2',
      )}
      data-testid="finder-move-selected-destination"
    >
      <span className="shrink-0">{t('dstu:finder.selectedTarget', { defaultValue: '当前目标：' })}</span>
      {selectedId === null ? (
        <span className="font-medium text-foreground">{rootLabel}</span>
      ) : selectedPath ? (
        <DestinationPath key={selectedId} path={selectedPath} />
      ) : (
        <span role="status">{t('learningHub:finder.folderPicker.title')}</span>
      )}
    </div>
  );

  const inlinePresence = useMotionPresence(inline && open, {
    exitMs: readCssDurationMs('--modal-exit-dur', 150),
    enter: 'transition',
  });

  const inlineActive = inline && open && inlinePresence.mounted;
  const inlineRoot = useFocusTrap<HTMLDivElement>(inlineActive);
  const onOpenChangeRef = useRef(onOpenChange);
  React.useLayoutEffect(() => { onOpenChangeRef.current = onOpenChange; }, [onOpenChange]);

  // Keep our original stack position when the selection or host callback changes.
  useEffect(() => {
    if (!inlineActive) return;
    return registerVisibilityGuardedBackHandler(inlineRoot, () => {
      if (hasOpenRadixOverlayBesides(inlineRoot.current)) return false;
      onOpenChangeRef.current(false);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [inlineActive, inlineRoot]);

  if (inline) {
    if (!inlinePresence.mounted) return null;
    return (
      <div
        className="absolute inset-0 z-40 flex min-h-0 flex-col overflow-hidden bg-background finder-fade-in"
        ref={inlineRoot}
        tabIndex={-1}
        data-state={inlinePresence.exiting ? 'closed' : undefined}
        onKeyDown={event => {
          // Keep the shell's Back shortcut. Isolate Finder shortcuts while preserving native browser actions.
          if (event.altKey && event.key === 'ArrowLeft') return;
          event.stopPropagation();
          if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event) || event.repeat) return;
          event.preventDefault();
          if (open) onOpenChange(false);
        }}
        role="dialog"
        aria-modal="true"
        aria-label={resolvedTitle}
        aria-hidden={inlinePresence.exiting || undefined}
      >
        {!subviewChromeHosted && (
          <div className="flex items-center gap-1 border-b border-border/50 pl-1 pr-2 py-1.5 shrink-0">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
              aria-label={t('common:back')}
              className="gap-1 px-2 shrink-0"
            >
              <CaretLeft className="h-4 w-4" aria-hidden="true" />
              {t('common:back')}
            </DsButton>
            <FolderInputIcon size={16} className="text-muted-foreground shrink-0" />
            <h2 className="text-sm font-semibold truncate">{resolvedTitle}</h2>
          </div>
        )}

        <ScrollArea className="flex-1">
          {treeBody}
        </ScrollArea>

        {destinationSummary}

        <div className="flex items-center justify-end gap-2 border-t border-border/50 px-3 py-2 shrink-0 bg-background pb-[calc(0.5rem+var(--mobile-safe-area-bottom,0px))]">
          {footerStart && <div className="mr-auto min-w-0">{footerStart}</div>}
          <DsButton variant="ghost" size="sm" onClick={() => onOpenChange(false)} className="px-4">
            {t('common:cancel')}
          </DsButton>
          <DsButton variant="primary" size="sm" onClick={handleConfirm} disabled={!canConfirm} className="px-4">
            {confirmLabel ?? t('learningHub:finder.folderPicker.confirm')}
          </DsButton>
        </div>
      </div>
    );
  }

  return (
    <DsDialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidth="max-w-md"
    >
      <DsDialogHeader>
        <DsDialogTitle className="flex items-center gap-2">
          <FolderInputIcon size={16} className="text-muted-foreground" />
          {resolvedTitle}
        </DsDialogTitle>
      </DsDialogHeader>

      <div className="h-[320px] overflow-hidden mb-3">
        <ScrollArea className="h-full">
          {treeBody}
        </ScrollArea>
      </div>

      {destinationSummary}

      <DsDialogFooter>
        {footerStart && <div className="mr-auto min-w-0">{footerStart}</div>}
        <DsButton variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
          {t('common:cancel')}
        </DsButton>
        <DsButton variant="primary" size="sm" onClick={handleConfirm} disabled={!canConfirm}>
          {confirmLabel ?? t('learningHub:finder.folderPicker.confirm')}
        </DsButton>
      </DsDialogFooter>
    </DsDialog>
  );
};

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleNotch, Copy, GitDiff, WarningCircle } from '@phosphor-icons/react';
import { BACK_PRIORITY, registerBackHandler } from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/shad/ScrollArea';
import { cn } from '@/utils/cn';
import { DiffHunksView } from '../AIDiffPanel';
import type { DiffLine } from '../hooks/useAIEditState';
import type {
  ConflictDiffStats,
  ConflictRemoteStatus,
  NoteConflictAction,
} from '../hooks/useNoteConflict';

export interface NotesConflictBannerProps {
  conflictAction: NoteConflictAction | null;
  conflictDiffOpen: boolean;
  onToggleDiffOpen: () => void;
  conflictDiffRegionId: string;
  conflictDiffLines: DiffLine[] | null;
  conflictDiffStats: ConflictDiffStats | null;
  conflictRemoteStatus: ConflictRemoteStatus;
  onRetryFetchRemote: () => void;
  onResolve: (mode: 'mine' | 'remote', action: NoteConflictAction) => void;
  /** 可选：另存为冲突副本（Keep Both），同时保留远端版本与本地未保存草稿 */
  onKeepBoth?: (action: NoteConflictAction) => void | Promise<void>;
}

export const NotesConflictBanner: React.FC<NotesConflictBannerProps> = ({
  conflictAction,
  conflictDiffOpen,
  onToggleDiffOpen,
  conflictDiffRegionId,
  conflictDiffLines,
  conflictDiffStats,
  conflictRemoteStatus,
  onRetryFetchRemote,
  onResolve,
  onKeepBoth,
}) => {
  const { t } = useTranslation(['notes']);
  const [isKeepingBoth, setIsKeepingBoth] = useState(false);
  const keepingBothRef = useRef(false);

  const toggleRef = useRef(onToggleDiffOpen);
  toggleRef.current = onToggleDiffOpen;

  // Android 返回键：展开内联冲突对比区时先收起对比，不退出当前笔记
  useEffect(() => {
    if (!conflictAction || !conflictDiffOpen) return;
    return registerBackHandler(() => {
      toggleRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [conflictAction, conflictDiffOpen]);

  useEffect(() => {
    if (!conflictAction) {
      keepingBothRef.current = false;
      setIsKeepingBoth(false);
    }
  }, [conflictAction]);

  const handleKeepBoth = useCallback(async () => {
    if (!conflictAction || !onKeepBoth || keepingBothRef.current) return;
    keepingBothRef.current = true;
    setIsKeepingBoth(true);
    try {
      await onKeepBoth(conflictAction);
    } finally {
      keepingBothRef.current = false;
      setIsKeepingBoth(false);
    }
  }, [conflictAction, onKeepBoth]);

  if (!conflictAction) return null;

  const keepBothLabel = t('notes:editorV2.conflict_keep_both', {
    defaultValue: '另存为冲突副本',
  });

  return (
    <>
      <div
        className="notes-conflict-banner flex-shrink-0 flex-wrap"
        role="alert"
      >
        <WarningCircle
          size={16}
          weight="fill"
          className="shrink-0 text-[hsl(var(--warning,38_70%_45%))]"
          aria-hidden
        />
        <span className="min-w-[160px] font-medium text-foreground/90">
          {t('notes:editor.conflict_refreshed')}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <DsButton
            variant="ghost"
            size="sm"
            className={cn(
              'px-2 text-xs',
              conflictDiffOpen
                ? 'bg-[var(--interactive-hover)] text-foreground'
                : 'text-muted-foreground hover:text-foreground',
            )}
            onClick={() => onToggleDiffOpen()}
            aria-expanded={conflictDiffOpen}
            aria-controls={conflictDiffRegionId}
          >
            <GitDiff size={13} className="mr-1" aria-hidden />
            {conflictDiffOpen
              ? t('notes:editorV2.conflict_compare_hide', 'Hide comparison')
              : t('notes:editorV2.conflict_compare', 'Compare')}
          </DsButton>
          {!conflictDiffOpen && (
            <>
              {onKeepBoth && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="px-2 text-xs text-foreground"
                  disabled={isKeepingBoth}
                  aria-busy={isKeepingBoth || undefined}
                  onClick={() => {
                    void handleKeepBoth();
                  }}
                >
                  <Copy size={13} className="mr-1" aria-hidden />
                  {keepBothLabel}
                </DsButton>
              )}
              <DsButton
                variant="ghost"
                size="sm"
                className="px-2 text-xs"
                disabled={isKeepingBoth}
                onClick={() => onResolve('mine', conflictAction)}
              >
                {t('notes:editor.conflict_restore_mine')}
              </DsButton>
              <DsButton
                variant="ghost"
                size="sm"
                className="px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={isKeepingBoth}
                onClick={() => onResolve('remote', conflictAction)}
              >
                {t('notes:editor.conflict_keep_remote', 'Keep remote')}
              </DsButton>
            </>
          )}
        </div>
      </div>

      {/* 冲突「对比」：编辑器上方内联展开的只读 diff 区（grid-rows 0fr→1fr） */}
      <div
        id={conflictDiffRegionId}
        className={cn(
          'grid flex-shrink-0 transition-[grid-template-rows] duration-200 ease-[var(--dropdown-ease,cubic-bezier(0.22,1,0.36,1))] motion-reduce:transition-none',
          conflictDiffOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
        aria-hidden={!conflictDiffOpen}
        {...(!conflictDiffOpen
          ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>)
          : {})}
      >
        <div
          className={cn(
            'min-h-0 overflow-hidden bg-background',
            conflictDiffOpen && 'border-b border-border',
          )}
        >
          <div className="notes-column py-2">
            <section
              aria-label={t('notes:editorV2.conflict_diff_title', 'My version vs remote version')}
              className="@container flex max-h-[min(42vh,380px)] flex-col overflow-hidden rounded-[var(--radius-shell-control,12px)] border border-border bg-card shadow-[0_1px_3px_hsl(var(--shadow-base)/0.08)]"
            >
              <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5">
                <GitDiff size={14} className="shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 truncate text-xs font-medium">
                  {t('notes:editorV2.conflict_diff_title', 'My version vs remote version')}
                </span>
                {conflictDiffStats && (
                  <span className="text-xs font-mono tabular-nums text-muted-foreground">
                    <span className="text-[hsl(var(--success))]">+{conflictDiffStats.added}</span>
                    {' / '}
                    <span className="text-[hsl(var(--destructive))]">-{conflictDiffStats.removed}</span>
                  </span>
                )}
                <span className="ml-auto shrink-0 text-xs text-muted-foreground/80">
                  {t('notes:editorV2.conflict_diff_legend', '+ mine · − remote')}
                </span>
              </div>

              {conflictDiffLines ? (
                conflictDiffStats && (conflictDiffStats.added > 0 || conflictDiffStats.removed > 0) ? (
                  <ScrollArea
                    className="min-h-0 flex-1"
                    applyDefaultViewportClassName={false}
                    viewportClassName="min-h-0 min-w-0 py-1"
                  >
                    <DiffHunksView lines={conflictDiffLines} />
                  </ScrollArea>
                ) : (
                  <div className="p-4 text-center text-sm text-muted-foreground">
                    {t('notes:editorV2.conflict_diff_identical', 'Both versions are identical')}
                  </div>
                )
              ) : conflictRemoteStatus === 'error' ? (
                <div className="flex items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
                  <span>{t('notes:editorV2.conflict_diff_load_failed', 'Could not load the remote version')}</span>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="px-2 text-xs"
                    onClick={() => onRetryFetchRemote()}
                  >
                    {t('notes:editorV2.conflict_diff_retry', 'Retry')}
                  </DsButton>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
                  <CircleNotch size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
                  <span>{t('notes:editorV2.conflict_diff_loading', 'Loading remote version…')}</span>
                </div>
              )}

              <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-1.5 border-t border-border/60 bg-muted/20 px-3 py-2">
                {onKeepBoth && (
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="mr-auto border-border text-foreground"
                    disabled={isKeepingBoth}
                    aria-busy={isKeepingBoth || undefined}
                    onClick={() => {
                      void handleKeepBoth();
                    }}
                  >
                    <Copy size={13} className="mr-1" aria-hidden />
                    {keepBothLabel}
                  </DsButton>
                )}
                <DsButton
                  variant="ghost"
                  size="sm"
                  disabled={isKeepingBoth}
                  onClick={() => onResolve('remote', conflictAction)}
                >
                  {t('notes:editor.conflict_keep_remote', 'Keep remote')}
                </DsButton>
                <DsButton
                  variant="ghost"
                  size="sm"
                  className="border-border bg-secondary/50 text-foreground"
                  disabled={isKeepingBoth}
                  onClick={() => onResolve('mine', conflictAction)}
                >
                  {t('notes:editor.conflict_restore_mine')}
                </DsButton>
              </div>
            </section>
          </div>
        </div>
      </div>
    </>
  );
};

/**
 * MessageActions - 消息操作按钮组件
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CopySimple, Check, ArrowCounterClockwise, Trash, PencilSimple, BookmarkSimple, Cards, CheckSquare, GitBranch, DotsThree, FileArrowDown, SpeakerHigh, Stop } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { computeCacheHitPercent, sanitizePositiveTokens } from '@/utils/promptCacheMetrics';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { DsButton } from '@/components/ui/DsButton';
import { IconSwap } from '@/components/ui/IconSwap';
import { AppMenu, AppMenuTrigger, AppMenuContent, AppMenuItem, AppMenuSeparator } from '@/components/ui/app-menu/AppMenu';
import { useOptionalSlot, useOptionalUiKernel } from '@/ui-kernel/react';
import { SlotEntryScope, runSlotCallback } from '@/ui-kernel/outlet';
import type { ChatMessageActionContribution, ChatMessageRole } from '@/ui-kernel/contracts/surfaces';
import type { SlotEntry } from '@/ui-kernel/slots';
import { formatTokenCount } from '../TokenUsageDisplay';
import type { TokenUsage } from '../../core/types';

export interface MessageActionsProps {
  messageId: string;
  sessionId?: string;
  getMessageContent?: () => string;
  isUser: boolean;
  isLocked: boolean;
  canEdit: boolean;
  canDelete: boolean;
  alwaysExpanded?: boolean;
  anchorCopyToEnd?: boolean;
  onCopy: () => Promise<void>;
  onRetry?: () => Promise<void>;
  onResend?: () => Promise<void>;
  onEdit?: () => void;
  onDelete: () => Promise<void>;
  /** 保存为 VFS 笔记 */
  onSaveAsNote?: () => Promise<void>;
  /** 将整条 AI 回复送入闪卡制作流程 */
  onMakeCards?: () => Promise<void>;
  /** 将整条 AI 回复创建为待办 */
  onCreateTodo?: () => Promise<void>;
  /** 导出为 Markdown 文件 */
  onExportMarkdown?: () => Promise<void>;
  onToggleReading?: () => Promise<void>;
  reading?: boolean;
  /** 会话分支 */
  onBranchSession?: () => Promise<void>;
  /** 移动端紧凑模式：仅展示主操作，其余进入更多菜单 */
  compactMobile?: boolean;
  /** 长按操作条已接管复制与重试，保留其余操作的菜单入口。 */
  primaryInTouchBar?: boolean;
  /** M-1: 移动端 Token 用量入口——桌面在操作行内联展示，移动端放进更多菜单 */
  tokenUsage?: TokenUsage;
  className?: string;
}

export const MessageActions: React.FC<MessageActionsProps> = ({
  messageId,
  sessionId,
  getMessageContent,
  isUser,
  isLocked,
  canEdit,
  canDelete,
  alwaysExpanded = false,
  anchorCopyToEnd = false,
  onCopy,
  onRetry,
  onResend,
  onEdit,
  onDelete,
  onSaveAsNote,
  onMakeCards,
  onCreateTodo,
  onExportMarkdown,
  onToggleReading,
  reading,
  onBranchSession,
  compactMobile = false,
  primaryInTouchBar = false,
  tokenUsage,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const [copied, setCopied] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [isMakingCards, setIsMakingCards] = useState(false);
  const [isCreatingTodo, setIsCreatingTodo] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isBranching, setIsBranching] = useState(false);

  const [menuOpen, setMenuOpen] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const suppressMenuCloseRef = useRef(false);
  const deleteArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const disarmDelete = useCallback(() => {
    if (deleteArmTimerRef.current) {
      clearTimeout(deleteArmTimerRef.current);
      deleteArmTimerRef.current = null;
    }
    setDeleteArmed(false);
  }, []);

  useEffect(() => () => {
    if (deleteArmTimerRef.current) clearTimeout(deleteArmTimerRef.current);
  }, []);

  const handleMenuOpenChange = useCallback((next: boolean) => {
    if (!next && suppressMenuCloseRef.current) {
      suppressMenuCloseRef.current = false;
      return;
    }
    setMenuOpen(next);
    if (!next) disarmDelete();
  }, [disarmDelete]);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
  }, []);

  const handleCopy = useCallback(async () => {
    if (copied) return;
    try {
      await onCopy();
    } catch {
      return;
    }
    setCopied(true);
    copiedTimerRef.current = setTimeout(() => setCopied(false), 2000);
  }, [copied, onCopy]);

  const handleSaveAsNote = useCallback(async () => {
    if (!onSaveAsNote || isSavingNote) return;
    setIsSavingNote(true);
    try {
      await onSaveAsNote();
    } finally {
      setIsSavingNote(false);
    }
  }, [onSaveAsNote, isSavingNote]);

  const handleMakeCards = useCallback(async () => {
    if (!onMakeCards || isMakingCards) return;
    setIsMakingCards(true);
    try {
      await onMakeCards();
    } finally {
      setIsMakingCards(false);
    }
  }, [onMakeCards, isMakingCards]);

  const handleCreateTodo = useCallback(async () => {
    if (!onCreateTodo || isCreatingTodo) return;
    setIsCreatingTodo(true);
    try {
      await onCreateTodo();
    } finally {
      setIsCreatingTodo(false);
    }
  }, [onCreateTodo, isCreatingTodo]);

  const handleExportMarkdown = useCallback(async () => {
    if (!onExportMarkdown || isExporting) return;
    setIsExporting(true);
    try {
      await onExportMarkdown();
    } finally {
      setIsExporting(false);
    }
  }, [onExportMarkdown, isExporting]);

  const handleBranch = useCallback(async () => {
    if (!onBranchSession || isBranching) return;
    setIsBranching(true);
    try {
      await onBranchSession();
    } finally {
      setIsBranching(false);
    }
  }, [onBranchSession, isBranching]);

  const handleRetry = useCallback(async () => {
    if (!onRetry || isLocked || isRetrying) return;
    setIsRetrying(true);
    try {
      await onRetry();
    } finally {
      setIsRetrying(false);
    }
  }, [onRetry, isLocked, isRetrying]);

  const handleResend = useCallback(async () => {
    if (!onResend || isLocked || isResending) return;
    setIsResending(true);
    try {
      await onResend();
    } finally {
      setIsResending(false);
    }
  }, [onResend, isLocked, isResending]);

  const handleDelete = useCallback(async () => {
    if (!canDelete || isDeleting) return;
    setIsDeleting(true);
    try {
      await onDelete();
    } finally {
      setIsDeleting(false);
    }
  }, [canDelete, isDeleting, onDelete]);

  const handleDeleteMenuItemClick = useCallback(() => {
    if (!deleteArmed) {
      suppressMenuCloseRef.current = true;
      setDeleteArmed(true);
      deleteArmTimerRef.current = setTimeout(() => {
        deleteArmTimerRef.current = null;
        setDeleteArmed(false);
      }, 3500);
      return;
    }
    disarmDelete();
    handleDelete();
  }, [deleteArmed, disarmDelete, handleDelete]);

  const compactButtonClassName = compactMobile
    ? '!h-9 !w-9 rounded-full [&_svg]:h-3.5 [&_svg]:w-3.5 relative after:absolute after:-inset-1 after:rounded-full after:content-[\'\']'
    : undefined;

  const kernel = useOptionalUiKernel();
  const slotEntries = useOptionalSlot('chat.message.actions');
  const role: ChatMessageRole = isUser ? 'user' : 'assistant';
  const reportedFilterErrorsRef = useRef(new WeakSet<SlotEntry<unknown>>());
  const failedFilters: Array<{ entry: SlotEntry<ChatMessageActionContribution>; error: unknown }> = [];
  const contributedActions = (slotEntries ?? []).filter((entry) => {
    try {
      return !entry.value.roles || entry.value.roles.includes(role);
    } catch (error) {
      failedFilters.push({ entry, error });
      return false;
    }
  });
  useEffect(() => {
    for (const { entry, error } of failedFilters) {
      if (reportedFilterErrorsRef.current.has(entry)) continue;
      reportedFilterErrorsRef.current.add(entry);
      kernel?.errors.report({
        pluginId: entry.owner,
        origin: entry.origin,
        version: entry.version,
        phase: 'filter',
        slot: 'chat.message.actions',
        entryId: entry.id,
        error,
      });
    }
  });

  const showInlineCopyOnly = !compactMobile;
  const showInlineRetry = !isUser && Boolean(onRetry);
  const showInlineEdit = !compactMobile && isUser && Boolean(onEdit);
  const hasSecondaryActions = Boolean(
    canDelete ||
    onSaveAsNote ||
    onMakeCards ||
    onCreateTodo ||
    onExportMarkdown ||
    onToggleReading ||
    onBranchSession ||
    contributedActions.length > 0 ||
    (isUser && onResend) ||
    (!isUser && onRetry && !showInlineRetry)
  );
  const showOverflowMenu = compactMobile || hasSecondaryActions;
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const showDesktopSecondaryActions = compactMobile || alwaysExpanded || isCoarsePointer;
  const desktopSecondaryActionsClassName = showDesktopSecondaryActions
    ? 'flex items-center gap-0.5 transition-opacity'
    : 'flex items-center gap-0.5 transition-opacity md:pointer-events-none md:w-0 md:overflow-hidden md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:w-auto md:group-hover:overflow-visible md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:w-auto md:group-focus-within:overflow-visible md:group-focus-within:opacity-100';
  const desktopCopyButton = showInlineCopyOnly ? (
    <DsButton variant="ghost" size="icon" iconOnly className="h-7 w-7" onClick={handleCopy} aria-label={t('messageItem.actions.copy')} title={t('messageItem.actions.copy')}>
      <IconSwap
        active={copied}
        a={<CopySimple className="w-4 h-4" />}
        b={<Check className="w-4 h-4 text-success" />}
      />
    </DsButton>
  ) : null;

  const actionsMenu = (
    <AppMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          aria-label={t('common:more')}
          title={t('common:more')}
          className={compactButtonClassName ?? 'h-7 w-7'}
        >
          <DotsThree className="w-4 h-4" weight="bold" />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent
        align="end"
        width="max-content"
        style={{
          minWidth: compactMobile ? 'min(168px, calc(100vw - 16px))' : 'min(188px, calc(100vw - 16px))',
          maxWidth: 'min(280px, calc(100vw - 16px))',
        }}
        className={compactMobile ? '[&_.app-menu-item]:text-xs [&_.app-menu-item]:!min-h-[var(--touch-target-size)] [&_.app-menu-item-icon_svg]:h-3.5 [&_.app-menu-item-icon_svg]:w-3.5' : undefined}
      >
        {compactMobile && isUser && onEdit && (
          <AppMenuItem onClick={onEdit} disabled={!canEdit} icon={<PencilSimple size={16} />}>
            {t('messageItem.actions.edit')}
          </AppMenuItem>
        )}
        {!isUser && onRetry && !showInlineRetry && (
          <AppMenuItem onClick={handleRetry} disabled={isLocked || isRetrying} icon={<ArrowCounterClockwise size={16} />}>
            {t('messageItem.actions.regenerate')}
          </AppMenuItem>
        )}
        {isUser && onResend && (
          <AppMenuItem onClick={handleResend} disabled={isLocked || isResending} icon={<ArrowCounterClockwise size={16} />}>
            {t('messageItem.actions.resend')}
          </AppMenuItem>
        )}
        {onSaveAsNote && (
          <AppMenuItem onClick={handleSaveAsNote} disabled={isSavingNote} icon={<BookmarkSimple size={16} />}>
            {t('messageItem.actions.saveAsNote')}
          </AppMenuItem>
        )}
        {onMakeCards && (
          <AppMenuItem onClick={handleMakeCards} disabled={isMakingCards} icon={<Cards size={16} />}>
            {t('messageItem.actions.makeCards', { defaultValue: '存为闪卡' })}
          </AppMenuItem>
        )}
        {onCreateTodo && (
          <AppMenuItem onClick={handleCreateTodo} disabled={isCreatingTodo} icon={<CheckSquare size={16} />}>
            {t('messageItem.actions.createTodo', { defaultValue: '创建待办' })}
          </AppMenuItem>
        )}
        {onExportMarkdown && (
          <AppMenuItem onClick={handleExportMarkdown} disabled={isExporting} icon={<FileArrowDown size={16} />}>
            {t('messageItem.actions.exportMarkdown')}
          </AppMenuItem>
        )}
        {onToggleReading && (
          <AppMenuItem onClick={onToggleReading} icon={reading ? <Stop size={16} /> : <SpeakerHigh size={16} />}>
            {t(reading ? 'messageItem.actions.stopReading' : 'messageItem.actions.readAloud')}
          </AppMenuItem>
        )}
        {onBranchSession && (
          <AppMenuItem onClick={handleBranch} disabled={isBranching || isLocked} icon={<GitBranch size={16} />}>
            {t('messageItem.actions.branch')}
          </AppMenuItem>
        )}
        {contributedActions.map((entry) => {
          const Icon = entry.value.icon;
          return (
            <AppMenuItem
              key={`${entry.owner}\u0000${entry.id}`}
              onClick={() => {
                runSlotCallback(kernel, 'chat.message.actions', entry, () =>
                  entry.value.run({
                    messageId,
                    role,
                    ...(sessionId !== undefined ? { sessionId } : {}),
                    content: getMessageContent?.() ?? '',
                  })
                );
              }}
              icon={Icon ? (
                <SlotEntryScope slot="chat.message.actions" entry={entry}>
                  <Icon size={16} />
                </SlotEntryScope>
              ) : undefined}
            >
              {entry.origin === 'builtin'
                ? t(`messageItem.contributedActions.${entry.owner}.${entry.id}`, { defaultValue: entry.value.label })
                : entry.value.label}
            </AppMenuItem>
          );
        })}
        <AppMenuSeparator />
        <AppMenuItem
          onClick={handleDeleteMenuItemClick}
          disabled={!canDelete || isDeleting}
          destructive
          icon={<Trash size={16} />}
          aria-live="polite"
          className={deleteArmed ? 'bg-destructive/10 font-medium' : undefined}
        >
          {deleteArmed ? t('messageItem.actions.deleteConfirmTitle') : t('messageItem.actions.delete')}
        </AppMenuItem>
        {compactMobile && tokenUsage && tokenUsage.totalTokens > 0 && (() => {
          const cachedTokens = sanitizePositiveTokens(tokenUsage.cachedTokens);
          const cacheWriteTokens = sanitizePositiveTokens(tokenUsage.cacheWriteTokens);
          const cacheHitPercent =
            cachedTokens !== undefined
              ? computeCacheHitPercent(tokenUsage.promptTokens, cachedTokens, cacheWriteTokens)
              : null;

          return (
            <>
              <AppMenuSeparator />
              <div
                className="px-2.5 py-1.5 font-mono text-xs tabular-nums text-[color:var(--text-muted)] select-none"
                aria-label={t('tokenUsage.title')}
              >
                <div>
                  <span className="font-medium text-[color:var(--text-primary)] opacity-80">
                    {formatTokenCount(tokenUsage.totalTokens)}
                  </span>
                  <span className="text-[color:var(--accent-primary)]">
                    {' '}↑{formatTokenCount(tokenUsage.promptTokens)}
                  </span>
                  <span className="text-[color:var(--brand-secondary)]">
                    {' '}↓{formatTokenCount(tokenUsage.completionTokens)}
                  </span>
                </div>
                {(cachedTokens !== undefined || cacheWriteTokens !== undefined) && (
                  <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[color:var(--text-muted)]">
                    {cachedTokens !== undefined && (
                      <span className="whitespace-nowrap">
                        {t('tokenUsage.cached')} {formatTokenCount(cachedTokens)}
                        {cacheHitPercent !== null && ` (${cacheHitPercent.toFixed(0)}%)`}
                      </span>
                    )}
                    {cacheWriteTokens !== undefined && (
                      <span className="whitespace-nowrap">
                        {t('tokenUsage.cacheWrite')} {formatTokenCount(cacheWriteTokens)}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </>
          );
        })()}
      </AppMenuContent>
    </AppMenu>
  );

  if (compactMobile) {
    return (
      <div className={cn('flex shrink-0 items-center gap-0.5 whitespace-nowrap', className)}>
        {!primaryInTouchBar && (
          <>
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              className={compactButtonClassName}
              onClick={handleCopy}
              aria-label={t('messageItem.actions.copy')}
              title={t('messageItem.actions.copy')}
            >
              <IconSwap
                active={copied}
                a={<CopySimple className="w-4 h-4" />}
                b={<Check className="w-4 h-4 text-success" />}
              />
            </DsButton>
            {!isUser && onRetry && (
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                className={compactButtonClassName}
                onClick={handleRetry}
                disabled={isLocked || isRetrying}
                aria-label={t('messageItem.actions.regenerate')}
                title={t('messageItem.actions.regenerate')}
                data-testid="message-regenerate-button"
              >
                <ArrowCounterClockwise className={cn('w-4 h-4', isRetrying && 'animate-spin')} />
              </DsButton>
            )}
          </>
        )}
        {actionsMenu}
      </div>
    );
  }

  return (
    <div className={cn('flex h-7 shrink-0 items-center gap-0.5 whitespace-nowrap', className)}>
      {!anchorCopyToEnd && desktopCopyButton}

      <div className={desktopSecondaryActionsClassName}>
        {showInlineRetry && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="h-7 w-7"
            onClick={handleRetry}
            disabled={isLocked || isRetrying}
            aria-label={t('messageItem.actions.regenerate')}
            title={t('messageItem.actions.regenerate')}
            data-testid="message-regenerate-button"
          >
            <ArrowCounterClockwise className={cn('w-4 h-4', isRetrying && 'animate-spin')} />
          </DsButton>
        )}

        {showInlineEdit && (
          <DsButton variant="ghost" size="icon" iconOnly className="h-7 w-7" onClick={onEdit} disabled={!canEdit} aria-label={t('messageItem.actions.edit')} title={t('messageItem.actions.edit')}>
            <PencilSimple className="w-4 h-4" />
          </DsButton>
        )}

        {showOverflowMenu && actionsMenu}
      </div>
      {anchorCopyToEnd && desktopCopyButton}
    </div>
  );
};

export default MessageActions;

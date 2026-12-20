/**
 * MessageTouchActionBar — 移动端长按消息呼出的内联操作条（P0-2）
 *
 * 契约：非 Sheet / 非 Portal / 非模态。操作条插在消息 DOM 流内（消息下方），
 * 用 .chat-collapse 栅格行高过渡做轻量展开动画（reduced-motion 下自动关闭）。
 *
 * 操作：复制 / 编辑（用户消息）/ 重试（助手消息）/ 删除（行内两步确认）。
 * 删除确认 3.5s 未二次点击自动复原；点击操作条外任意位置或 Escape 关闭。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CopySimple, Check, ArrowCounterClockwise, BookmarkSimple, PencilSimple, Trash, X } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { IconSwap } from '@/components/ui/IconSwap';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';

export interface MessageTouchActionBarProps {
  /** 是否展开 */
  open: boolean;
  /** 是否用户消息（决定 编辑 vs 重试） */
  isUser: boolean;
  /** 会话锁定（流式中）时禁用重试/删除 */
  isLocked: boolean;
  canEdit: boolean;
  canDelete: boolean;
  onCopy: () => Promise<void>;
  onEdit?: () => void;
  onRetry?: () => Promise<void>;
  /** 保存为 VFS 笔记（助手消息长按操作条直出） */
  onSaveAsNote?: () => Promise<void>;
  onDelete: () => Promise<void>;
  /** 关闭操作条（外点 / Escape / 操作完成后调用） */
  onClose: () => void;
}

const DELETE_ARM_TIMEOUT_MS = 3500;

export const MessageTouchActionBar: React.FC<MessageTouchActionBarProps> = ({
  open,
  isUser,
  isLocked,
  canEdit,
  canDelete,
  onCopy,
  onEdit,
  onRetry,
  onSaveAsNote,
  onDelete,
  onClose,
}) => {
  const { t } = useTranslation('chatV2');
  const rootRef = useRef<HTMLDivElement>(null);

  const [copied, setCopied] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deleteArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    if (deleteArmTimerRef.current) clearTimeout(deleteArmTimerRef.current);
  }, []);

  const disarmDelete = useCallback(() => {
    if (deleteArmTimerRef.current) {
      clearTimeout(deleteArmTimerRef.current);
      deleteArmTimerRef.current = null;
    }
    setDeleteArmed(false);
  }, []);

  // 关闭时复位内部瞬态，避免下次打开残留"确认删除"红态
  useEffect(() => {
    if (!open) {
      disarmDelete();
      setCopied(false);
    }
  }, [open, disarmDelete]);

  // 📱 Android 系统返回键：操作条展开时先收起操作条（overlay 级），避免返回键
  // 穿透直接切走聊天视图；模式与 InputBarUI 组合面板 / DsDialog 的注册一致
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    return registerBackHandler(() => {
      onCloseRef.current();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [open]);

  // Keep the active row inside the message viewport when it expands or a
  // larger font, keyboard or composer changes the space above the input.
  useEffect(() => {
    const row = rootRef.current;
    const list = row?.closest('[data-slot="message-list"]');
    if (!open || !row || !list) return;
    const reveal = () => {
      const bounds = list.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      if (bounds.height && rect.height && (rect.top < bounds.top || rect.bottom > bounds.bottom)) {
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    observer.observe(row);
    return () => observer.disconnect();
  }, [open]);

  // 外点关闭（pointerdown：触摸滚动/拖选不产生 mousedown）+ Escape 关闭
  const handleDocumentPointerDown = useCallback((e: Event) => {
    const target = (e as PointerEvent).target as Node | null;
    if (target && rootRef.current?.contains(target)) return;
    onClose();
  }, [onClose]);

  const handleDocumentKeyDown = useCallback((e: Event) => {
    if ((e as KeyboardEvent).key === 'Escape') onClose();
  }, [onClose]);

  useEventRegistry(
    open
      ? [
          { target: 'document', type: 'pointerdown', listener: handleDocumentPointerDown },
          { target: 'document', type: 'keydown', listener: handleDocumentKeyDown },
        ]
      : [],
    [open, handleDocumentPointerDown, handleDocumentKeyDown],
  );

  const handleCopy = useCallback(async () => {
    if (copied) return;
    try {
      await onCopy();
    } catch {
      return; // 失败提示由 onCopy 内部展示，不显示成功对勾
    }
    setCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopied(false);
      onClose();
    }, 900);
  }, [copied, onCopy, onClose]);

  const handleEdit = useCallback(() => {
    if (!onEdit || !canEdit) return;
    onClose();
    onEdit();
  }, [onEdit, canEdit, onClose]);

  const handleRetry = useCallback(async () => {
    if (!onRetry || isLocked || isRetrying) return;
    setIsRetrying(true);
    try {
      await onRetry();
    } finally {
      setIsRetrying(false);
      onClose();
    }
  }, [onRetry, isLocked, isRetrying, onClose]);

  const handleSaveAsNote = useCallback(async () => {
    if (!onSaveAsNote || isSavingNote) return;
    setIsSavingNote(true);
    try {
      await onSaveAsNote();
    } finally {
      setIsSavingNote(false);
      onClose();
    }
  }, [onSaveAsNote, isSavingNote, onClose]);

  // 行内两步删除：第一次点击进入红色「确认删除」，超时自动复原
  const handleDelete = useCallback(async () => {
    if (!canDelete || isDeleting) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      deleteArmTimerRef.current = setTimeout(() => {
        deleteArmTimerRef.current = null;
        setDeleteArmed(false);
      }, DELETE_ARM_TIMEOUT_MS);
      return;
    }
    disarmDelete();
    setIsDeleting(true);
    try {
      await onDelete();
    } finally {
      setIsDeleting(false);
      onClose();
    }
  }, [canDelete, isDeleting, deleteArmed, disarmDelete, onDelete, onClose]);

  // Narrow rows keep Copy, then Save as Note, before the secondary labels.
  // Each icon keeps its full touch target and name. Confirmation gets the row.
  const barButtonClassName = 'grow min-w-[var(--touch-target-size)] justify-center gap-1 !px-1 font-medium';
  const deleteLabel = t(deleteArmed ? 'messageItem.actions.deleteConfirmTitle' : 'messageItem.actions.delete');

  return (
    <div
      ref={rootRef}
      className="chat-collapse"
      data-open={open ? 'true' : 'false'}
      data-slot="message-touch-action-bar"
      aria-hidden={!open}
    >
      <div className={cn(!open && 'pointer-events-none')}>
        <div
          role="toolbar"
          aria-label={t('messageItem.touchBar.ariaLabel')}
          className={cn(
            'mt-2 flex flex-wrap items-stretch gap-[min(0.25rem,4px)] rounded-2xl border p-1 [container-type:inline-size]',
            'border-[color:var(--composer-panel-border,hsl(var(--border)))]',
            'bg-[color:var(--surface-root,hsl(var(--background)))]',
            'shadow-[var(--shadow-shell-soft)]'
          )}
        >
          {!deleteArmed && (
            <>
              <DsButton
                variant="ghost"
                size="sm"
                className={barButtonClassName}
                onClick={handleCopy}
                tabIndex={open ? 0 : -1}
                aria-label={t('messageItem.actions.copy')}
                title={t('messageItem.actions.copy')}
              >
                <IconSwap
                  active={copied}
                  a={<CopySimple className="h-4 w-4" />}
                  b={<Check className="h-4 w-4 text-success" />}
                />
                <span className="[@container(max-width:16rem)]:hidden">{t('messageItem.actions.copy')}</span>
              </DsButton>

              {isUser && onEdit && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  className={barButtonClassName}
                  onClick={handleEdit}
                  disabled={!canEdit}
                  tabIndex={open ? 0 : -1}
                  aria-label={t('messageItem.actions.edit')}
                  title={t('messageItem.actions.edit')}
                >
                  <PencilSimple className="h-4 w-4" />
                  <span className="[@container(max-width:16rem)]:hidden">{t('messageItem.actions.edit')}</span>
                </DsButton>
              )}

              {!isUser && onSaveAsNote && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  className={barButtonClassName}
                  onClick={handleSaveAsNote}
                  disabled={isSavingNote}
                  tabIndex={open ? 0 : -1}
                  aria-label={t('messageItem.actions.saveAsNote')}
                  title={t('messageItem.actions.saveAsNote')}
                >
                  <BookmarkSimple className="h-4 w-4 shrink-0" />
                  <span className="[@container(max-width:20rem)]:hidden">{t('messageItem.actions.saveAsNote')}</span>
                </DsButton>
              )}

              {!isUser && onRetry && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  className={barButtonClassName}
                  onClick={handleRetry}
                  disabled={isLocked || isRetrying}
                  tabIndex={open ? 0 : -1}
                  aria-label={t('messageItem.actions.regenerate')}
                  title={t('messageItem.actions.regenerate')}
                >
                  <ArrowCounterClockwise className={cn('h-4 w-4', isRetrying && 'animate-spin')} />
                  <span className="[@container(max-width:29rem)]:hidden">{t('messageItem.actions.regenerate')}</span>
                </DsButton>
              )}
            </>
          )}

          <DsButton
            variant="ghost"
            size="sm"
            className={cn(
              barButtonClassName,
              deleteArmed
                ? '!bg-destructive/10 !text-destructive font-medium'
                : 'hover:!text-destructive'
            )}
            onClick={handleDelete}
            disabled={!canDelete || isDeleting}
            tabIndex={open ? 0 : -1}
            aria-live="polite"
            aria-label={deleteLabel}
            title={deleteLabel}
          >
            <Trash className={cn('h-4 w-4', isDeleting && 'animate-pulse')} />
            <span className={deleteArmed ? 'whitespace-normal' : '[@container(max-width:29rem)]:hidden'}>{deleteLabel}</span>
          </DsButton>

          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            className="ml-auto shrink-0"
            onClick={deleteArmed ? disarmDelete : onClose}
            tabIndex={open ? 0 : -1}
            aria-label={t('common.cancel')}
            title={t('common.cancel')}
          >
            <X className="h-4 w-4" />
          </DsButton>
        </div>
      </div>
    </div>
  );
};

export default MessageTouchActionBar;

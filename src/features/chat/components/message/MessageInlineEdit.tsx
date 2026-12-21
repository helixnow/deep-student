/**
 * MessageInlineEdit - 消息内联编辑组件
 */
import React, { useRef, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { Textarea } from '@/components/ui/shad/Textarea';

export interface MessageInlineEditConfirmPrompt {
  count: number;
  onConfirm: () => void;
  onBranchAndConfirm?: () => void;
  onCancel: () => void;
}

export interface MessageInlineEditProps {
  value: string;
  onChange: (value: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  isSubmitting?: boolean;
  canSubmit?: boolean;
  confirmPrompt?: MessageInlineEditConfirmPrompt | null;
}

export const MessageInlineEdit: React.FC<MessageInlineEditProps> = ({
  value,
  onChange,
  onConfirm,
  onCancel,
  isSubmitting,
  canSubmit = true,
  confirmPrompt = null,
}) => {
  const { t } = useTranslation(['chatV2', 'common']);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const warningId = React.useId();
  const confirming = Boolean(confirmPrompt);
  const blocked = isSubmitting || !canSubmit || !value.trim();

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    // 光标定位到末尾
    const len = el.value.length;
    el.setSelectionRange(len, len);
    // 初始高度适配内容（上限 320px），保留 resize-y 手动调整能力
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 320)}px`;
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || document.activeElement === el) return;
    if (confirming) cancelRef.current?.focus();
    else el.focus();
  }, [confirming]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 || isSubmitting) return;
    const submit = e.target === textareaRef.current && e.key === 'Enter' && (e.ctrlKey || e.metaKey);
    if (!submit && e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    // A held shortcut must not confirm the destructive action it just opened.
    if (e.repeat) return;
    if (submit) {
      if (!blocked) (confirmPrompt?.onConfirm ?? onConfirm)();
    } else {
      (confirmPrompt?.onCancel ?? onCancel)();
    }
  }, [blocked, confirmPrompt, isSubmitting, onConfirm, onCancel]);

  return (
    <div className="flex min-w-0 flex-col items-end gap-2" onKeyDown={handleKeyDown}>
      <Textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full min-w-0 max-h-[40dvh] border-2 border-primary focus-visible:ring-primary/50 resize-y"
        placeholder={t('chatV2:messageItem.actions.editPlaceholder')}
        aria-label={t('chatV2:messageItem.actions.editDialogTitle')}
        aria-describedby={confirming ? warningId : undefined}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        disabled={isSubmitting}
      />
      {confirmPrompt ? (
        <div
          data-testid="edit-downstream-confirm"
          className="w-full flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--chat-radius-md,12px)] border border-border/60 bg-muted/40 px-3 py-2"
        >
          <span role="alert" id={warningId} className="min-w-0 text-ui leading-relaxed text-foreground/85">
            <strong className="mr-2">{t('chatV2:messageItem.rawRequest.stats.messages', { count: confirmPrompt.count })}</strong>
            {t('chatV2:messageItem.editConfirm.message', { count: confirmPrompt.count })}
          </span>
          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
            <DsButton
              variant="ghost"
              size="sm"
              ref={cancelRef}
              onClick={confirmPrompt.onCancel}
              disabled={isSubmitting}
              data-testid="edit-downstream-cancel"
            >
              {t('chatV2:messageItem.editConfirm.cancel')}
            </DsButton>
            {confirmPrompt.onBranchAndConfirm && (
              <DsButton
                variant="secondary"
                size="sm"
                onClick={confirmPrompt.onBranchAndConfirm}
                disabled={blocked}
                data-testid="edit-downstream-branch-button"
              >
                {t('chatV2:messageItem.editConfirm.branchAndSend')}
              </DsButton>
            )}
            <DsButton
              variant="primary"
              size="sm"
              className="!border-destructive !bg-destructive !text-destructive-foreground hover:!bg-destructive/90"
              onClick={confirmPrompt.onConfirm}
              disabled={blocked}
              data-testid="edit-downstream-confirm-button"
            >
              {t('chatV2:messageItem.editConfirm.confirm')}
            </DsButton>
          </div>
        </div>
      ) : (
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          <DsButton
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={isSubmitting}
          >
            {t('common:actions.cancel')}
          </DsButton>
          <DsButton
            variant="primary"
            size="sm"
            onClick={onConfirm}
            disabled={blocked}
          >
            {t('chatV2:messageItem.actions.send')}
          </DsButton>
        </div>
      )}
    </div>
  );
};

export default MessageInlineEdit;

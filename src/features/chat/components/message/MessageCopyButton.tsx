import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CopySimple } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { IconSwap } from '@/components/ui/IconSwap';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { StoreApi } from 'zustand';
import { shallow } from 'zustand/shallow';
import type { ChatStore, Variant } from '../../core/types';

interface CopyRequest {
  pending: boolean;
  blockIds?: string[];
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface MessageCopyButtonProps {
  onCopy?: () => Promise<void>;
  className?: string;
  label?: string;
  disabled?: boolean;
  /** A card and the selected-answer toolbar may point to different variants. */
  source?: { store: StoreApi<ChatStore>; variant: Variant };
  /** The long-press toolbar closes after showing its own successful copy. */
  touchBar?: { open: boolean; onClose: () => void };
}

export function MessageCopyButton({ onCopy, className, touchBar, label, disabled, source }: MessageCopyButtonProps) {
  const { t } = useTranslation('chatV2');
  const [status, setStatus] = useState<'idle' | 'pending' | 'copied'>('idle');
  const requestRef = useRef<CopyRequest>();
  const onClose = useRef(touchBar?.onClose);
  onClose.current = touchBar?.onClose;
  const open = touchBar?.open ?? true;
  const store = source?.store;
  const variant = source?.variant;
  const target = variant?.id ?? onCopy;
  const available = open && !disabled && !!onCopy;

  const release = useCallback(() => {
    requestRef.current?.unsubscribe?.();
    clearTimeout(requestRef.current?.timer);
    requestRef.current = undefined;
  }, []);

  // An outstanding clipboard promise may outlive the selected answer or toolbar.
  useEffect(() => {
    setStatus('idle');
    return release;
  }, [available, target, store, release]);

  // Republished histories may have fresh arrays. Only a real reorder or
  // replacement invalidates the request for an otherwise identical answer.
  useEffect(() => {
    const ids = requestRef.current?.blockIds;
    if (ids && variant && !shallow(variant.blockIds, ids)) {
      release();
      setStatus('idle');
    }
  }, [variant, release]);

  if (!onCopy) return null;
  const handleCopy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    // Another row may already have replaced the clipboard while the check is visible.
    if (!available || requestRef.current?.pending) return;
    const trigger = event.currentTarget;
    const hadFocus = document.activeElement === trigger;
    release();
    const request: CopyRequest = { pending: true, blockIds: variant?.blockIds };
    requestRef.current = request;
    setStatus('pending');
    // Listen before starting the write. A stream can flush while the same
    // block's clipboard request is pending, without re-rendering its card.
    if (store && variant) {
      const ids = variant.blockIds;
      request.unsubscribe = store.subscribe((state, previous) => {
        if (state.blocks === previous.blocks) return;
        if (ids.some(id => {
          const before = previous.blocks.get(id);
          const after = state.blocks.get(id);
          return (before?.type === 'content' || after?.type === 'content')
            && (before?.content !== after?.content || before?.type !== after?.type);
        })) {
          release();
          setStatus('idle');
        }
      });
    }
    let copied = false;
    try {
      await onCopy();
      copied = true;
    } catch {
      // Show a failure only if this is still the visible request.
    }
    if (requestRef.current !== request) return;
    // The legacy clipboard fallback temporarily focuses a textarea.
    if (hadFocus && document.activeElement === document.body && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    }
    if (!copied) {
      release();
      setStatus('idle');
      showGlobalNotification('error', t('codeBlock.copyFailed'));
      return;
    }
    request.pending = false;
    setStatus('copied');
    request.timer = setTimeout(() => {
      release();
      setStatus('idle');
      onClose.current?.();
    }, onClose.current ? 900 : 2000);
    showGlobalNotification('success', t('messageItem.actions.copySuccess'));
  };
  const copyLabel = label ?? t('messageItem.actions.copy');
  const selectedModel = !label && source?.variant.modelId;
  return (
    <DsButton
      variant="ghost"
      size={touchBar ? 'sm' : 'icon'}
      iconOnly={!touchBar}
      className={className}
      onClick={handleCopy}
      disabled={disabled}
      tabIndex={open ? undefined : -1}
      aria-busy={status === 'pending'}
      aria-disabled={disabled || status === 'pending'}
      aria-label={copyLabel}
      title={selectedModel ? `${copyLabel} · ${selectedModel}` : copyLabel}
    >
      <IconSwap
        active={status === 'copied'}
        a={<CopySimple className="w-4 h-4" />}
        b={<Check className="w-4 h-4 text-success" />}
      />
      {touchBar && <span className="[@container(max-width:16rem)]:hidden">{copyLabel}</span>}
    </DsButton>
  );
}

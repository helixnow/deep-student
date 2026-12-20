import React from 'react';
import { useTranslation } from 'react-i18next';
import { Warning } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import type { QueuedMessage } from '../../core/types/queue';

interface Props {
  failedItem: QueuedMessage;
  onRetry: () => void;
  onRetrySteer?: () => void;
  onSkip: () => void;
  onClearAll: () => void;
}

/**
 * 队列错误条：在某条排队项发送失败、队列被 halt 时显示。
 * 外部纠偏失败时，重试原线程和改为普通排队由用户分别选择。
 */
export const QueueErrorBar: React.FC<Props> = React.memo(({
  failedItem, onRetry, onRetrySteer, onSkip, onClearAll,
}) => {
  const { t } = useTranslation('chatV2');
  const alertRef = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    // A failure can arrive while the reader is inspecting the queue tail.
    const slot = alertRef.current?.closest('.chat-queue-slot');
    if (slot) slot.scrollTop = 0;
  }, [failedItem.id]);
  return (
    <div
      ref={alertRef}
      role="alert"
      className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl bg-danger/5 border border-danger/30 text-sm ui-rise-in"
    >
      <Warning size={14} weight="fill" className="text-danger shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere] text-danger/90">
        {t('chatV2:queue.error.tooltipPrefix')}{failedItem.error ?? t('chatV2:queue.error.unknown')}
      </span>
      {onRetrySteer && (
        <DsButton variant="ghost" size="sm" onClick={onRetrySteer}>
          {t('chatV2:queue.error.retryGuidance')}
        </DsButton>
      )}
      <DsButton variant="ghost" size="sm" onClick={onRetry}>
        {failedItem.failedSteerThreadId ? t('chatV2:queue.error.queueNormally') : t('chatV2:queue.error.retry')}
      </DsButton>
      <DsButton variant="ghost" size="sm" onClick={onSkip}>
        {t('chatV2:queue.error.skip')}
      </DsButton>
      <DsButton variant="ghost" size="sm" onClick={onClearAll}>
        {t('chatV2:queue.error.clearAll')}
      </DsButton>
    </div>
  );
});

QueueErrorBar.displayName = 'QueueErrorBar';

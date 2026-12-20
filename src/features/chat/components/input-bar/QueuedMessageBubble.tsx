import React from 'react';
import { ArrowBendDownRight, ArrowCircleRight, Trash, WarningCircle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { QueuedMessage } from '../../core/types/queue';

interface Props {
  item: QueuedMessage;
  allowSteer: boolean;
  onClick: () => void;
  onSteer: () => void;
  textOnly?: boolean;
  onDelete: () => void;
}

/**
 * 单条排队消息气泡。
 * - 点击气泡正文 → 召回为草稿（由父级处理）。
 * - 「引导」按钮 → 立即打断当前回复并优先发送（仅 allowSteer 时显示）。
 * - 垃圾桶 → 删除此条。
 * - 失败态：红色边框 + 告警图标，hover tooltip 显示错误。
 */
export const QueuedMessageBubble: React.FC<Props> = React.memo(({
  item, allowSteer, textOnly, onClick, onSteer, onDelete,
}) => {
  const { t } = useTranslation('chatV2');
  const draft = item.status === 'draft';
  const steering = item.status === 'steering';
  const failed = item.status === 'failed';
  const tooltip = failed
    ? t('chatV2:queue.error.tooltip', { error: item.error ?? '' })
    : undefined;

  return (
    <div
      role="button"
      tabIndex={steering ? -1 : 0}
      aria-busy={steering}
      aria-disabled={steering}
      onClick={steering ? undefined : onClick}
      onKeyDown={(e) => {
        if (steering || e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      className={cn(
        'group flex items-center gap-2 px-3 py-2 rounded-xl cursor-pointer [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
        'bg-muted/70 border border-transparent',
        'transition-colors duration-200',
        'ui-rise-in',
        steering ? 'cursor-progress' : 'hover:bg-muted',
        failed && 'border-danger/40',
      )}
      title={tooltip}
      aria-label={[t(draft ? 'chatV2:queue.bubble.unsent' : 'chatV2:queue.bubble.recall'), item.content || item.attachments[0]?.name || item.contextRefs[0]?.displayName || t('chatV2:queue.bubble.attachmentsOnly')].join(' ')}
    >
      <ArrowBendDownRight size={14} className="shrink-0 text-muted-foreground" weight="regular" />
      <div className="flex-1 min-w-0 text-sm text-foreground/90 break-words">
        <div className="line-clamp-2">
          {failed && (
            <WarningCircle
              size={13}
              className="inline-block shrink-0 text-destructive mr-1 align-middle"
              aria-hidden="true"
            />
          )}
          {item.content || (
            <span className="text-muted-foreground italic">
              {/* No body text — only attachments / context refs */}
              ({item.attachments.length > 0 || item.contextRefs.length > 0
                ? t('chatV2:queue.bubble.attachmentsOnly')
                : t('chatV2:queue.bubble.empty')})
            </span>
          )}
        </div>
        {draft && (
          <span className="block text-xs text-muted-foreground">{t('chatV2:queue.bubble.unsent')}</span>
        )}
        {steering && (
          <span role="status" className="block text-xs text-muted-foreground">{t('chatV2:queue.bubble.steering')}</span>
        )}
        {allowSteer && textOnly && (
          <span className="block text-xs text-muted-foreground">{t('chatV2:queue.bubble.textOnlySteer')}</span>
        )}
      </div>
      {/* ★ M5：触屏（pointer:coarse）时按钮撑到 ≥44px 触控目标（气泡本体可点，不用外扩伪元素避免重叠误触） */}
      {allowSteer && !textOnly && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onSteer(); }}
          className="flex items-center gap-1 text-xs px-2 py-1 rounded hover:bg-foreground/5 shrink-0 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-w-[var(--touch-target-size)] [@media(pointer:coarse)]:justify-center"
          aria-label={t('chatV2:queue.bubble.steer')}
        >
          <ArrowCircleRight size={14} weight="regular" />
          <span>{t('chatV2:queue.bubble.steer')}</span>
        </button>
      )}
      <button
        type="button"
        disabled={steering}
        onClick={(e) => { e.stopPropagation(); onDelete(); }}
        className="p-1 rounded hover:bg-foreground/5 shrink-0 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-w-[var(--touch-target-size)] [@media(pointer:coarse)]:flex [@media(pointer:coarse)]:items-center [@media(pointer:coarse)]:justify-center"
        aria-label={t('chatV2:queue.bubble.delete')}
      >
        <Trash size={14} className="text-muted-foreground" weight="regular" />
      </button>
    </div>
  );
});

QueuedMessageBubble.displayName = 'QueuedMessageBubble';

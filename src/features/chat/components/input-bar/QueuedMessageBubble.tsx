import React from 'react';
import { ArrowBendDownRight, ArrowCircleRight, CaretDown, CaretUp, Trash, WarningCircle } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { formatFileSize } from '../../core/constants';
import { ComposerResourceName } from './ComposerResourceName';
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

  const summaryId = React.useId();
  const previewId = React.useId();
  const textRef = React.useRef<HTMLSpanElement>(null);
  const [clamped, setClamped] = React.useState(false);
  const [expanded, setExpanded] = React.useState(false);
  React.useLayoutEffect(() => {
    const text = textRef.current;
    if (!text || expanded || !item.content) return;
    const measure = () => setClamped(text.clientHeight > 0 && text.scrollHeight > text.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [expanded, item.content, failed]);

  const first = item.attachments[0];
  const name = first?.name || item.contextRefs[0]?.displayName;
  const fileSize = first && Number.isFinite(first.size) ? formatFileSize(first.size) : '';
  const materials = item.attachments.length
    ? item.attachments.map(file => [file.fileCue, file.name, Number.isFinite(file.size) && formatFileSize(file.size)]
        .filter(Boolean).join(' · ')).join(', ')
    : item.contextRefs.map(ref => ref.displayName).filter(Boolean).join(', ');
  const fallback = t(item.attachments.length || item.contextRefs.length
    ? 'chatV2:queue.bubble.attachmentsOnly' : 'chatV2:queue.bubble.empty');
  const summary = [item.content, materials].filter(Boolean).join(' · ') || fallback;
  const action = t(draft ? 'chatV2:queue.bubble.unsent' : 'chatV2:queue.bubble.recall');

  return (
    <div
      role="group"
      data-queue-id={item.id}
      aria-label={summary}
      className={cn(
        'group flex flex-wrap min-w-0 items-center gap-2 px-3 py-2 rounded-xl',
        'bg-muted/70 border border-transparent',
        'transition-colors duration-200',
        'ui-rise-in',
        steering ? 'cursor-progress' : 'hover:bg-muted',
        failed && 'border-danger/40',
      )}
      title={tooltip}
    >
      {(materials || expanded) && <span id={summaryId} hidden>{summary}</span>}
      <DsButton
        variant="ghost"
        size="sm"
        disabled={steering}
        aria-busy={steering}
        onClick={onClick}
        aria-label={`${action} ${summary}`}
        className="h-auto min-w-0 flex-1 shrink justify-start whitespace-normal border-transparent p-0 text-left text-sm font-normal leading-normal text-foreground/90 lg:h-auto lg:text-sm"
      >
        <ArrowBendDownRight size={14} className="shrink-0 text-muted-foreground" weight="regular" aria-hidden="true" />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span ref={textRef} id={materials || expanded ? undefined : summaryId} className="line-clamp-2 whitespace-pre-wrap">
            {failed && (
              <WarningCircle
                size={13}
                className="inline-block shrink-0 text-destructive mr-1 align-middle"
                aria-hidden="true"
              />
            )}
            {expanded ? action : item.content || (!name && <span className="text-muted-foreground italic">({fallback})</span>)}
          </span>
          {name && (
            <span className={cn('flex min-w-0 items-center gap-1', item.content && 'text-xs text-muted-foreground')}>
              <ComposerResourceName name={first?.fileCue ? `${first.fileCue} · ${name}` : name} className="overflow-hidden" />
              {fileSize && <span className="shrink-0 tabular-nums">{fileSize}</span>}
              {item.attachments.length > 1 && <span className="shrink-0 tabular-nums">+{item.attachments.length - 1}</span>}
            </span>
          )}
          {draft && !expanded && (
            <span className="block text-xs text-muted-foreground">{action}</span>
          )}
          {steering && (
            <span role="status" className="block text-xs text-muted-foreground">{t('chatV2:queue.bubble.steering')}</span>
          )}
          {allowSteer && textOnly && (
            <span className="block text-xs text-muted-foreground">{t('chatV2:queue.bubble.textOnlySteer')}</span>
          )}
        </span>
      </DsButton>
      {clamped && (
        <DsButton
          variant="ghost"
          size="sm"
          iconOnly
          aria-expanded={expanded}
          aria-controls={expanded ? previewId : undefined}
          aria-describedby={summaryId}
          aria-label={t(expanded ? 'chatV2:messageItem.bubble.collapse' : 'chatV2:messageItem.bubble.expand')}
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? <CaretUp size={14} /> : <CaretDown size={14} />}
        </DsButton>
      )}
      {allowSteer && !textOnly && (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={onSteer}
          aria-describedby={summaryId}
          className="gap-1 px-2"
          aria-label={t('chatV2:queue.bubble.steer')}
        >
          <ArrowCircleRight size={14} weight="regular" />
          <span>{t('chatV2:queue.bubble.steer')}</span>
        </DsButton>
      )}
      <DsButton
        variant="ghost"
        size="sm"
        iconOnly
        disabled={steering}
        onClick={onDelete}
        aria-describedby={summaryId}
        aria-label={t('chatV2:queue.bubble.delete')}
      >
        <Trash size={14} className="text-muted-foreground" weight="regular" />
      </DsButton>
      {/* Keep the measured recall button short even when a long preview is open. */}
      {expanded && (
        <p id={previewId} className="min-w-0 basis-full select-text whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {item.content}
        </p>
      )}
    </div>
  );
});

QueuedMessageBubble.displayName = 'QueuedMessageBubble';

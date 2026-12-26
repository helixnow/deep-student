/**
 * 流式批注文本渲染组件 - 简洁风格设计
 *
 * 交互模型（行内批注高亮）：
 * - hover 批注 → 轻量 Tooltip 提示（类型 + 简要说明）
 * - 点击批注 → 选中高亮，并在其所在段落下方展开内联批注详情卡
 *   （文档流内，非 portal / 浮层），再次点击或点其他批注收起/切换
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/utils/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { EssayWords, EssayExcerpt, useEssaySelectionGuard } from './EssayText';
import {
  parseStreamingContent,
  hasScoreMarker,
  type StreamingMarker,
  type StreamingParseResult,
} from '@/essay-grading/streamingMarkerParser';
import {
  buildSuggestionChange,
  extractErrSuggestedReplacement,
  type SuggestionChange,
} from '@/essay-grading/suggestionAnchors';
import { APP_EVENTS, dispatchAppEvent } from '@/events';
import { getErrorMessage } from '@/utils/errorUtils';
import { ScoreCard } from './ScoreCard';
import {
  ArrowClockwise,
  ArrowBendUpLeft,
  ArrowCounterClockwise,
  ArrowRight,
  CaretLeft,
  CaretRight,
  ChatCircleText,
  Check,
  Copy,
  Plus,
  Trash,
  Warning,
  ArrowsLeftRight,
  CircleNotch,
  X,
} from '@phosphor-icons/react';
import type { Icon } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';

interface StreamingAnnotatedTextProps {
  text: string;
  isStreaming: boolean;
  className?: string;
  showScore?: boolean;
  markerFilter?: 'all' | 'errors' | 'suggestions' | 'highlights';
  /** 父组件已解析的结果，传入后跳过内部重复解析 */
  preParsedResult?: StreamingParseResult;
  /** 当前选中的批注（parseStreamingContent().markers 原始下标），受控 */
  activeMarkerIndex?: number | null;
  /** 批注选中回调；点击已选中批注传 null（收起） */
  onMarkerSelect?: (index: number | null) => void;
  /** 应用批注中的修改建议到输入区（replace/del 可用，前后文锚定） */
  onApplySuggestion?: (change: SuggestionChange) => void;
  /** 撤销已采纳的建议（反向锚定替换） */
  onUndoSuggestion?: (change: SuggestionChange) => void;
  /** 已采纳建议的稳定 key 集合（据此渲染已采纳态） */
  appliedSuggestionKeys?: ReadonlySet<string>;
  /** 当前批阅模式 ID：评分卡里预置模式的维度名按界面语言显示（仅展示） */
  gradingModeId?: string | null;
  /** 评分缺失或解析失败时的重试回调 */
  onRetry?: () => void;
}

type TFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * 获取错误类型的翻译键
 */
const getErrorTypeKey = (type?: string): string => {
  if (type) return `essay_grading:markers.error.${type}`;
  return 'essay_grading:markers.error.grammar';
};

const ANNOTATED_TYPES = new Set<StreamingMarker['type']>(['del', 'ins', 'replace', 'note', 'good', 'err']);
const isAnnotated = (type: StreamingMarker['type']) => ANNOTATED_TYPES.has(type);

/**
 * err 子类型中偏「建议」性质的类型（用词/表达/修辞），
 * 行内配色与筛选分组归入建议系而非错误系。
 * SentenceDetailView / GradingStreamRenderer 共用此判定保持三视图一致。
 */
export const ERR_SUGGESTION_TYPES: ReadonlySet<string> = new Set(['word_choice', 'expression', 'rhetoric']);

export const isSuggestionErr = (marker: StreamingMarker): boolean =>
  marker.type === 'err' && !!marker.errorType && ERR_SUGGESTION_TYPES.has(marker.errorType);

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * pending 片段的降级展示：剥掉已到达的标签头/闭合标签与末尾未完成的标签片段，
 * 只留正文文字，避免流式中原始 <del ...> 等协议文本闪现。
 */
function sanitizePendingText(raw: string): string {
  return raw
    .replace(/<\/?[a-zA-Z][a-zA-Z-]*(?:\s[^>]*)?>/g, '')
    .replace(/<\/?[a-zA-Z][a-zA-Z-]*(?:\s[^>]*)?$/, '')
    .replace(/<\/?$/, '');
}

// ---------------------------------------------------------------------------
// 已完成 marker 的引用稳定化：流式重解析时复用上一轮内容一致的对象，
// 配合 React.memo 避免已完成前缀在每个 chunk 到达时重复渲染/闪烁。
// ---------------------------------------------------------------------------

function markersEqual(a: StreamingMarker, b: StreamingMarker): boolean {
  return (
    a.type === b.type &&
    a.content === b.content &&
    a.verbatimText === b.verbatimText &&
    a.isComplete === b.isComplete &&
    a.reason === b.reason &&
    a.oldText === b.oldText &&
    a.newText === b.newText &&
    a.comment === b.comment &&
    a.errorType === b.errorType &&
    a.explanation === b.explanation &&
    a.inferredInsertion === b.inferredInsertion
  );
}

function useStableMarkers(markers: StreamingMarker[]): StreamingMarker[] {
  const prevRef = useRef<StreamingMarker[]>([]);
  return useMemo(() => {
    const prev = prevRef.current;
    let changed = markers.length !== prev.length;
    const next = markers.map((marker, i) => {
      if (i < prev.length && markersEqual(prev[i], marker)) return prev[i];
      changed = true;
      return marker;
    });
    const result = changed ? next : prev;
    prevRef.current = result;
    return result;
  }, [markers]);
}

// ---------------------------------------------------------------------------
// 行内批注 span（memo：已完成 marker 引用稳定时跳过重渲染）
// ---------------------------------------------------------------------------

interface MarkerSpanProps {
  marker: StreamingMarker;
  index: number;
  isActive: boolean;
  /** 该批注建议已采纳时的替换文本（del 为 ''；未采纳为 undefined） */
  appliedReplacement?: string;
  /** 流式期间新确认的批注淡入浮现（历史回看不触发） */
  animateIn: boolean;
  onSelect: (index: number | null) => void;
  t: TFn;
  detailId?: string;
}

const TooltipBody: React.FC<{ title: React.ReactNode; description?: string; hint: string }> = ({ title, description, hint }) => (
  <div className="text-xs">
    <div className="font-medium mb-0.5">{title}</div>
    {description && <div className="text-muted-foreground leading-relaxed"><EssayExcerpt text={description} /></div>}
    <div className="text-muted-foreground/60 mt-1">{hint}</div>
  </div>
);

const MarkerTooltip: React.FC<{
  content: React.ReactNode;
  children: React.ReactElement;
}> = ({ content, children }) => (
  <Tooltip disabled={children.props['aria-expanded']}>
    <TooltipTrigger asChild>{children}</TooltipTrigger>
    <TooltipContent side="top" className="max-w-[320px]">
      {content}
    </TooltipContent>
  </Tooltip>
);

function focusOriginal(marker: HTMLElement, immediate = false) {
  marker.focus({ preventScroll: true });
  // Esc 要打断仍在进行的展开滚动。焦点即使原本就在该节点，也必须把它带回视区。
  marker.scrollIntoView?.({ block: 'nearest', behavior: immediate || prefersReducedMotion() ? 'instant' : 'smooth' });
}

const MarkerSpanImpl: React.FC<MarkerSpanProps> = ({ marker, index, isActive, appliedReplacement, animateIn, onSelect, t, detailId }) => {
  const selectionGuard = useEssaySelectionGuard();
  if (marker.type === 'text') {
    return <span><EssayWords text={marker.content} /></span>;
  }
  if (marker.type === 'pending') {
    const visible = sanitizePendingText(marker.content);
    if (!visible) return null;
    return (
      <span className="text-muted-foreground/60 animate-pulse motion-reduce:animate-none">
        <EssayWords text={visible} />
      </span>
    );
  }

  const handleClick = () => onSelect(isActive ? null : index);
  const interactiveProps = {
    ...selectionGuard,
    role: 'button' as const,
    tabIndex: 0,
    'aria-expanded': isActive,
    'aria-controls': detailId,
    'data-marker-index': index,
    onClick: handleClick,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleClick();
      } else if (e.key === 'Escape' && isActive) {
        e.stopPropagation();
        focusOriginal(e.currentTarget, true);
        onSelect(null);
      }
    },
  };
  const clickHint = t('essay_grading:annotation_card.click_hint');
  const baseInteractive = cn(
    'cursor-pointer rounded-sm transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
    animateIn && 'motion-safe:animate-chat-fade-in'
  );

  // 已采纳修改：批注总览立即渲染采纳后的正确文本（不再显示旧错词），仍可点击展开详情卡撤销
  if (appliedReplacement !== undefined) {
    const originalForTip = marker.type === 'replace' ? marker.oldText : marker.content;
    const appliedDesc = appliedReplacement
      ? (originalForTip ? `${originalForTip} → ${appliedReplacement}` : appliedReplacement)
      : originalForTip;
    return (
      <MarkerTooltip
        content={
          <TooltipBody
            title={
              <span className="inline-flex items-center gap-1 text-success">
                <Check size={12} weight="bold" />
                {t('essay_grading:markers.applied')}
              </span>
            }
            description={appliedDesc}
            hint={clickHint}
          />
        }
      >
        <span
          {...interactiveProps}
          data-marker-applied="true"
          className={cn(
            appliedReplacement
              ? 'inline text-success bg-success/10 rounded-sm px-1 font-medium'
              : 'inline-flex items-center align-baseline mx-0.5 rounded-sm px-1 py-0 text-success bg-success/10',
            baseInteractive,
            isActive
              ? 'bg-success/20 ring-1 ring-success/50'
              : 'hover:bg-success/15'
          )}
          aria-label={appliedReplacement ? undefined : t('essay_grading:markers.applied')}
        >
          {appliedReplacement ? <EssayWords text={appliedReplacement} /> : <Check size={11} weight="bold" aria-hidden="true" />}
        </span>
      </MarkerTooltip>
    );
  }

  switch (marker.type) {
    case 'del':
      return (
        <MarkerTooltip
          content={<TooltipBody title={<span className="text-destructive">{t('essay_grading:markers.delete')}</span>} description={marker.reason} hint={clickHint} />}
        >
          <span
            {...interactiveProps}
            className={cn(
              'inline text-destructive',
              'line-through decoration-destructive/60 decoration-1',
              baseInteractive,
              isActive
                ? 'bg-destructive/15 ring-1 ring-destructive/50'
                : 'hover:bg-destructive/10'
            )}
          >
            <EssayWords text={marker.content} />
          </span>
        </MarkerTooltip>
      );

    case 'ins':
      return (
        <MarkerTooltip
          content={
            <TooltipBody
              title={<span className="text-warning">{t('essay_grading:markers.insert')}</span>}
              description={marker.inferredInsertion ? t('essay_grading:markers.inferred_insert_hint') : undefined}
              hint={clickHint}
            />
          }
        >
          <span
            {...interactiveProps}
            data-marker-type="ins"
            data-inferred-insertion={marker.inferredInsertion ? 'true' : undefined}
            className={cn(
              'inline rounded px-1 py-0.5 text-warning',
              'bg-warning/10 border border-dashed border-warning/45',
              baseInteractive,
              isActive
                ? 'bg-warning/20 ring-1 ring-warning/50'
                : 'hover:bg-warning/15'
            )}
          >
            <span
              className="mr-1 inline-flex items-center rounded bg-warning/20 px-1 py-0 text-2xs font-medium leading-4 text-warning align-baseline select-none"
              aria-hidden="true"
            >
              +{t('essay_grading:markers.insert_badge')}
            </span>
            <EssayWords text={marker.content} />
          </span>
        </MarkerTooltip>
      );

    case 'replace':
      return (
        <MarkerTooltip
          content={<TooltipBody title={<span className="text-warning">{t('essay_grading:markers.replace')}</span>} description={marker.reason} hint={clickHint} />}
        >
          <span
            {...interactiveProps}
            className={cn(
              'inline rounded px-0.5 break-words',
              baseInteractive,
              isActive
                ? 'bg-warning/15 ring-1 ring-warning/50'
                : 'hover:bg-warning/10'
            )}
          >
            <span className="break-words text-muted-foreground line-through decoration-1"><EssayWords text={marker.oldText} /></span>
            <span className="mx-1 text-muted-foreground/50 text-xs" aria-hidden="true">→</span>
            <span className="break-words text-warning font-medium"><EssayWords text={marker.newText} /></span>
          </span>
        </MarkerTooltip>
      );

    case 'note':
      return (
        <MarkerTooltip
          content={<TooltipBody title={<span className="text-warning">{t('essay_grading:markers.note')}</span>} description={marker.comment} hint={clickHint} />}
        >
          <span
            {...interactiveProps}
            className={cn(
              'inline text-warning',
              'border-b border-dashed border-warning/70',
              baseInteractive,
              isActive
                ? 'bg-warning/15 ring-1 ring-warning/50'
                : 'hover:bg-warning/10'
            )}
          >
            <EssayWords text={marker.content} />
          </span>
        </MarkerTooltip>
      );

    case 'good':
      return (
        <MarkerTooltip
          content={
            <TooltipBody
              title={
                <span className="inline-flex items-center gap-1 text-success">
                  <Check size={12} weight="bold" />
                  {t('essay_grading:markers.good')}
                </span>
              }
              description={marker.comment}
              hint={clickHint}
            />
          }
        >
          <span
            {...interactiveProps}
            className={cn(
              'inline text-success bg-success/10 rounded-sm px-1',
              baseInteractive,
              isActive
                ? 'bg-success/20 ring-1 ring-success/50'
                : 'hover:bg-success/15'
            )}
          >
            <EssayWords text={marker.content} />
          </span>
        </MarkerTooltip>
      );

    case 'err': {
      const asSuggestion = isSuggestionErr(marker);
      return (
        <MarkerTooltip
          content={
            <TooltipBody
              title={
                <span className={asSuggestion ? 'text-warning' : 'text-destructive'}>
                  {t(getErrorTypeKey(marker.errorType))}
                </span>
              }
              description={marker.explanation}
              hint={clickHint}
            />
          }
        >
          <span
            {...interactiveProps}
            className={cn(
              'decoration-wavy underline underline-offset-4',
              baseInteractive,
              asSuggestion
                ? cn(
                    'inline text-warning decoration-warning/60',
                    isActive
                      ? 'bg-warning/15 ring-1 ring-warning/50'
                      : 'hover:bg-warning/10'
                  )
                : cn(
                    'inline text-destructive decoration-destructive/50',
                    isActive
                      ? 'bg-destructive/15 ring-1 ring-destructive/50'
                      : 'hover:bg-destructive/10'
                  )
            )}
          >
            <EssayWords text={marker.content} />
          </span>
        </MarkerTooltip>
      );
    }

    default:
      return <span><EssayWords text={marker.content} /></span>;
  }
};

const MarkerSpan = React.memo(MarkerSpanImpl);

// ---------------------------------------------------------------------------
// 内联批注详情卡（文档流内，展开在批注所在段落下方）
// ---------------------------------------------------------------------------

const BADGE_ERROR_CLASS = 'bg-destructive/10 text-destructive border-destructive/20';
const BADGE_SUGGESTION_CLASS = 'bg-warning/10 text-warning border-warning/20';
const BADGE_HIGHLIGHT_CLASS = 'bg-success/10 text-success border-success/20';

const CARD_BADGES: Partial<Record<StreamingMarker['type'], { icon: Icon; i18nKey: string; className: string }>> = {
  del: { icon: Trash, i18nKey: 'essay_grading:markers.delete', className: BADGE_ERROR_CLASS },
  ins: { icon: Plus, i18nKey: 'essay_grading:markers.insert', className: BADGE_SUGGESTION_CLASS },
  replace: { icon: ArrowsLeftRight, i18nKey: 'essay_grading:markers.replace', className: BADGE_SUGGESTION_CLASS },
  note: { icon: ChatCircleText, i18nKey: 'essay_grading:markers.note', className: BADGE_SUGGESTION_CLASS },
  good: { icon: Check, i18nKey: 'essay_grading:markers.good', className: BADGE_HIGHLIGHT_CLASS },
  err: { icon: Warning, i18nKey: 'essay_grading:markers.error.grammar', className: BADGE_ERROR_CLASS },
};

interface MarkerCardNav {
  position: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onLocate: () => void;
}

const MarkerDetailCard: React.FC<{
  marker: StreamingMarker;
  t: TFn;
  anchorLabel?: string;
  nav?: MarkerCardNav;
  /** 可直接落回原文的修改（含前后文锚点与稳定 key），由父组件从未过滤 markers 构造 */
  applyChange?: SuggestionChange | null;
  /** 该修改是否已被采纳（据 key 判定） */
  isApplied?: boolean;
  onApplySuggestion?: (change: SuggestionChange) => void;
  onUndoSuggestion?: (change: SuggestionChange) => void;
}> = ({ marker, t, anchorLabel, nav, applyChange, isApplied = false, onApplySuggestion, onUndoSuggestion }) => {
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const suggestionText =
    marker.type === 'replace'
      ? marker.newText
      : marker.type === 'ins'
        ? marker.content
        : marker.type === 'err'
          ? (marker.newText?.trim() || extractErrSuggestedReplacement(marker.content, marker.explanation))
          : undefined;
  const originalText = marker.type === 'replace' ? marker.oldText : marker.type === 'ins' ? undefined : marker.content;
  const explanation =
    marker.explanation
    || marker.reason
    || marker.comment
    || (marker.type === 'ins' && marker.inferredInsertion ? t('essay_grading:markers.inferred_insert_hint') : undefined);

  const handleCopy = async () => {
    if (!suggestionText) return;
    try {
      await copyTextToClipboard(suggestionText);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (error: unknown) {
      showGlobalNotification('error', getErrorMessage(error));
    }
  };

  const badge = CARD_BADGES[marker.type];
  const badgeLabel = marker.type === 'err'
    ? t(getErrorTypeKey(marker.errorType))
    : badge
      ? t(badge.i18nKey)
      : '';
  const badgeClassName = isSuggestionErr(marker) ? BADGE_SUGGESTION_CLASS : badge?.className;
  const BadgeIcon = badge?.icon;

  const handleAskAi = () => {
    const lines: string[] = [
      t('essay_grading:annotation_card.ask_ai_intro', {
        defaultValue: '请帮我深入讲解我作文里的这处批注：',
      }),
    ];
    if (badgeLabel) lines.push(`${t('essay_grading:annotation_card.type_label', { defaultValue: '批注类型' })}：${badgeLabel}`);
    if (originalText) lines.push(`${t('essay_grading:annotation_card.original')}：「${originalText}」`);
    if (suggestionText) lines.push(`${t('essay_grading:annotation_card.suggestion')}：「${suggestionText}」`);
    if (explanation) lines.push(`${t('essay_grading:annotation_card.detail_label', { defaultValue: '批注说明' })}：${explanation}`);
    lines.push(
      t('essay_grading:annotation_card.ask_ai_outro', {
        defaultValue: '为什么这里需要这样修改/关注？请给出 2 个同类示范例句帮我巩固。',
      }),
    );
    dispatchAppEvent(APP_EVENTS.PREFILL_CHAT_INPUT, {
      content: lines.join('\n'),
      autoSend: false,
    });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
  };

  return (
    <div className="mt-2.5 rounded-r-lg border-l-2 border-primary/60 bg-primary/[0.04] px-3 py-2.5 text-sm">
      {/* 锚点编号 + 类型徽章 + 批注导航 */}
      {(badge && BadgeIcon) || nav || anchorLabel ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5">
          {anchorLabel && nav && (
            <DsButton
              variant="ghost"
              size="sm"
              className="gap-1 px-1 font-mono tabular-nums text-primary"
              aria-label={`${t('essay_grading:annotation_card.original')} ${anchorLabel}`}
              onClick={nav.onLocate}
            >
              <ArrowBendUpLeft size={14} />
              {anchorLabel}
            </DsButton>
          )}
          {badge && BadgeIcon && (
            <span className={cn('inline-flex items-center gap-1 px-1.5 py-0.5 text-2xs font-medium rounded', badgeClassName)}>
              <BadgeIcon size={11} weight={marker.type === 'good' ? 'bold' : 'regular'} />
              {badgeLabel}
            </span>
          )}
          {nav && (
            <div className="ml-auto flex items-center gap-0.5">
              <span className="text-xs font-mono text-muted-foreground tabular-nums mr-1">
                {nav.position}/{nav.total}
              </span>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('essay_grading:result_ui.annotation_prev')}
                data-essay-nav="prev"
                onClick={nav.onPrev}
                disabled={nav.total <= 1}
                className="text-muted-foreground hover:text-foreground"
              >
                <CaretLeft size={14} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('essay_grading:result_ui.annotation_next')}
                data-essay-nav="next"
                onClick={nav.onNext}
                disabled={nav.total <= 1}
                className="text-muted-foreground hover:text-foreground"
              >
                <CaretRight size={14} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('essay_grading:result_ui.annotation_close')}
                onClick={nav.onClose}
                className="text-muted-foreground hover:text-foreground"
              >
                <X size={14} />
              </DsButton>
            </div>
          )}
        </div>
      ) : null}

      {/* 原文 → 建议 */}
      <div className="space-y-1.5">
        {originalText && (
          <div className="flex items-start gap-2 min-w-0">
            <span className="shrink-0 text-xs text-muted-foreground mt-0.5 min-w-8 whitespace-nowrap">
              {t('essay_grading:annotation_card.original')}
            </span>
            <span
              className={cn(
                'min-w-0 flex-1 break-words',
                marker.type === 'del' && 'text-destructive line-through',
                marker.type === 'replace' && 'text-muted-foreground line-through',
                marker.type === 'err' && (isSuggestionErr(marker)
                  ? 'text-warning'
                  : 'text-destructive'),
                marker.type === 'good' && 'text-success',
                marker.type === 'note' && 'text-foreground/85'
              )}
            >
              <EssayExcerpt text={originalText} />
            </span>
          </div>
        )}
        {suggestionText && (
          <div className="flex items-start gap-2 min-w-0">
            <span className="shrink-0 text-xs text-muted-foreground mt-0.5 min-w-8 whitespace-nowrap">
              {t('essay_grading:annotation_card.suggestion')}
            </span>
            <span className="inline-flex items-baseline gap-1.5 min-w-0 flex-1">
              {marker.type === 'replace' && <ArrowRight size={12} className="shrink-0 text-muted-foreground" />}
              <span className="min-w-0 break-words font-medium text-warning">
                <EssayExcerpt text={suggestionText} />
              </span>
            </span>
          </div>
        )}
      </div>

      {/* 原因 / 解释 */}
      {explanation && (
        <div className="mt-2 border-t border-border/25 pt-2 text-sm text-muted-foreground leading-relaxed">
          <EssayExcerpt text={explanation} />
        </div>
      )}

      {/* 应用修改（含已采纳态与撤销）/ 复制建议 / 追问 AI */}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1">
        {applyChange && onApplySuggestion && (
          isApplied ? (
            <>
              <span className="inline-flex items-center gap-1 px-2 text-xs text-success select-none">
                <Check size={12} weight="bold" />
                {t('essay_grading:markers.applied')}
              </span>
              {onUndoSuggestion && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => onUndoSuggestion(applyChange)}
                  className="gap-1 px-2 text-muted-foreground hover:text-foreground"
                >
                  <ArrowCounterClockwise size={12} />
                  {t('essay_grading:markers.undo')}
                </DsButton>
              )}
            </>
          ) : (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => onApplySuggestion(applyChange)}
              className="gap-1 px-2 bg-primary/10 text-primary hover:bg-primary/15"
            >
              <Check size={12} />
              {t('essay_grading:markers.apply')}
            </DsButton>
          )
        )}
        {suggestionText && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => { void handleCopy(); }}
            className="gap-1 px-2 text-muted-foreground hover:text-foreground"
          >
            {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            {copied ? t('essay_grading:annotation_card.copied') : t('essay_grading:annotation_card.copy_suggestion')}
          </DsButton>
        )}
        <DsButton
          variant="ghost"
          size="sm"
          data-testid="annotation-ask-ai"
          onClick={handleAskAi}
          className="gap-1 px-2 text-muted-foreground hover:text-primary hover:bg-primary/10"
        >
          <ChatCircleText size={12} />
          {t('essay_grading:annotation_card.ask_ai', { defaultValue: '追问 AI' })}
        </DsButton>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 段落拆分：把扁平 marker 流按换行拆成段落块，便于把详情卡内联锚定在段落下方
// ---------------------------------------------------------------------------

interface RenderItem {
  key: string;
  marker: StreamingMarker;
  /** parseStreamingContent().markers 原始下标（跨组件的 marker 身份） */
  index: number;
}

interface ParagraphBlock {
  key: string;
  items: RenderItem[];
  isHanBody: boolean;
}

export function buildParagraphs(markers: StreamingMarker[]): ParagraphBlock[] {
  const blocks: ParagraphBlock[] = [];
  let current: RenderItem[] = [];
  const flush = () => {
    // 整行仅有空白时不编号。保留批注前的缩进、标记间的空格和单独成行的批注。
    if (current.some(({ marker }) => isAnnotated(marker.type) || /\S/u.test(marker.content))) {
      // 只对中文为主的长段落做两端对齐。取样上限避免流式输出时反复扫描全文。
      let sample = '';
      for (const { marker } of current) {
        sample += marker.content.slice(0, 128 - sample.length);
        if (sample.length >= 128) break;
      }
      const han = sample.match(/\p{Script=Han}/gu)?.length ?? 0;
      const isHanBody = han >= 15 && han > sample.length / 2;
      blocks.push({ key: `p-${blocks.length}`, items: current, isHanBody });
    }
    current = [];
  };
  markers.forEach((marker, index) => {
    if (marker.type === 'text' || marker.type === 'pending') {
      const parts = marker.content.split(/(?:\r?\n)+/);
      parts.forEach((part, segIdx) => {
        if (segIdx > 0) flush();
        if (!part) return;
        // 未拆分时复用原对象，保持 memo 引用稳定
        const segMarker = parts.length === 1 ? marker : { ...marker, content: part };
        current.push({ key: `${marker.type}-${index}-${segIdx}`, marker: segMarker, index });
      });
    } else {
      current.push({ key: `${marker.type}-${index}`, marker, index });
    }
  });
  flush();
  return blocks;
}

/** 批注和纯文本共用同高的评分行，生成分数时正文无需重新定位。 */
export function EssayScoreSummary({
  text, isStreaming, score, scorePending, gradingModeId, onRetry,
}: Pick<StreamingAnnotatedTextProps, 'text' | 'isStreaming' | 'gradingModeId' | 'onRetry'> &
  Pick<StreamingParseResult, 'score' | 'scorePending'>) {
  const { t } = useTranslation('essay_grading');
  if (score) return <ScoreCard score={score} gradingModeId={gradingModeId} collapsible />;
  if (isStreaming) {
    return (
      <div className="mb-6 flex h-12 items-center gap-2 border-b border-border/35 text-xs text-muted-foreground" role="status">
        <span className="font-medium">{t('essay_grading:score.total')}</span>
        <span className="font-mono text-xl">—</span>
        <CircleNotch size={14} className="ml-auto animate-spin motion-reduce:animate-none" />
        {scorePending ? t('essay_grading:score_generating') : t('essay_grading:progress.grading')}
      </div>
    );
  }
  if (!text.trim()) return null;
  return (
    <div
      data-testid="essay-score-missing-notice"
      className="mb-6 flex flex-wrap items-center justify-between gap-2 px-4 py-3 rounded-lg border border-warning/35 bg-warning/5 text-sm text-foreground/85"
      role="status"
    >
      <span className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
        {hasScoreMarker(text)
          ? t('essay_grading:score.parse_failed')
          : t('essay_grading:score.missing_notice')}
      </span>
      {onRetry && (
        <DsButton
          variant="outline"
          size="sm"
          onClick={onRetry}
          className="h-7 shrink-0 text-xs"
        >
          <ArrowClockwise size={12} />
          {t('essay_grading:score.retry_grading')}
        </DsButton>
      )}
    </div>
  );
}

/**
 * 流式批注文本组件 - 简洁风格
 */
export const StreamingAnnotatedText: React.FC<StreamingAnnotatedTextProps> = ({
  text,
  isStreaming,
  className,
  showScore = true,
  markerFilter,
  preParsedResult,
  activeMarkerIndex,
  onMarkerSelect,
  onApplySuggestion,
  onUndoSuggestion,
  appliedSuggestionKeys,
  gradingModeId,
  onRetry,
}) => {
  const { t } = useTranslation(['essay_grading']);

  const internalParseResult = useMemo(
    () => preParsedResult ? null : parseStreamingContent(text, !isStreaming),
    [text, isStreaming, preParsedResult]
  );

  const { markers: rawMarkers, score, scorePending } = preParsedResult ?? internalParseResult!;
  const markers = useStableMarkers(rawMarkers);

  // 未受控时退化为内部选中态（组件独立使用时交互仍可用）
  const [internalActive, setInternalActive] = useState<number | null>(null);
  const activeIndex = activeMarkerIndex !== undefined ? activeMarkerIndex : internalActive;
  const handleSelect = useCallback((index: number | null) => {
    if (onMarkerSelect) {
      onMarkerSelect(index);
    } else {
      setInternalActive(index);
    }
  }, [onMarkerSelect]);

  // 已采纳建议下标 → 替换文本映射（基于未过滤 markers 构造，与 buildSuggestionChange key 口径一致）
  const appliedReplacementByIndex = useMemo(() => {
    const map = new Map<number, string>();
    if (!appliedSuggestionKeys || appliedSuggestionKeys.size === 0) return map;
    for (let i = 0; i < markers.length; i += 1) {
      const change = buildSuggestionChange(markers, i);
      if (change?.key && appliedSuggestionKeys.has(change.key)) {
        map.set(i, change.replacement);
      }
    }
    return map;
  }, [markers, appliedSuggestionKeys]);

  const filteredMarkers = useMemo(() => {
    if (!markerFilter || markerFilter === 'all') return markers;
    return markers.map((marker, idx) => {
      if (marker.type === 'text' || marker.type === 'pending') return marker;
      // 与 SentenceDetailView.groupOfMarker 一致：偏建议的 err 子类型归入建议组
      const matchesFilter =
        markerFilter === 'errors'
          ? marker.type === 'del' || (marker.type === 'err' && !isSuggestionErr(marker))
          : markerFilter === 'suggestions'
            ? ['ins', 'replace', 'note'].includes(marker.type) || isSuggestionErr(marker)
            : marker.type === 'good';
      if (matchesFilter) return marker;
      // ins 是 AI 建议补充内容而非学生原文：隐藏筛选时必须置空，绝不能降级为普通原文文本
      if (marker.type === 'ins') {
        return { ...marker, type: 'text' as const, content: '' };
      }
      // 已采纳的批注在筛选隐藏时展示采纳后的文本，避免退回旧错词
      if (appliedReplacementByIndex.has(idx)) {
        return { ...marker, type: 'text' as const, content: appliedReplacementByIndex.get(idx) ?? '' };
      }
      // 被筛选隐藏的批注退化为作文原文：replace 取 oldText（content 是 "old → new" 组合串）
      const plainContent = marker.type === 'replace'
        ? (marker.oldText ?? marker.content)
        : (marker.content || marker.oldText || '');
      return { ...marker, type: 'text' as const, content: plainContent };
    });
  }, [markers, markerFilter, appliedReplacementByIndex]);

  const paragraphs = useMemo(() => buildParagraphs(filteredMarkers), [filteredMarkers]);

  // 原文全篇连续批注序号（#1, #2...），与逐句详解卡片的阅读顺序锚点 1-to-1 对齐
  const globalOrderByIndex = useMemo(() => {
    const map = new Map<number, number>();
    let seq = 0;
    markers.forEach((m, idx) => {
      if (!isAnnotated(m.type)) return;
      const hasBody = m.type === 'replace'
        ? Boolean(m.oldText?.trim() || m.newText?.trim())
        : Boolean(m.content?.trim());
      if (!hasBody) return;
      seq += 1;
      map.set(idx, seq);
    });
    return map;
  }, [markers]);

  // 当前筛选视图下可见批注的原始下标序列（详情卡上一条/下一条导航用）
  const annotatedIndices = useMemo(() => {
    const list: number[] = [];
    filteredMarkers.forEach((marker, i) => {
      if (isAnnotated(marker.type)) list.push(i);
    });
    return list;
  }, [filteredMarkers]);

  // 收起动画期间保留最近一次选中的卡片内容（grid-rows 过渡需要内容仍在文档流中）
  const lastSelectedRef = useRef<number | null>(null);
  if (activeIndex != null) lastSelectedRef.current = activeIndex;
  const cardIndex = lastSelectedRef.current;
  const cardMarker = cardIndex != null && cardIndex < filteredMarkers.length && isAnnotated(filteredMarkers[cardIndex].type)
    ? filteredMarkers[cardIndex]
    : null;
  const isCardOpen = activeIndex != null && activeIndex === cardIndex && !!cardMarker;

  // ★ 可采纳修改从「未过滤的」markers 构造：前后文锚点按原文贡献重建，
  // 筛选视图把 ins 内容降级为 text，混入锚点会破坏定位
  const cardApplyChange = useMemo(
    () => (cardIndex != null ? buildSuggestionChange(markers, cardIndex) : null),
    [markers, cardIndex]
  );
  const cardIsApplied = Boolean(
    cardApplyChange?.key && appliedSuggestionKeys?.has(cardApplyChange.key)
  );

  const detailId = React.useId();
  const detailRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<'prev' | 'next' | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const locateMarker = useCallback((index: number, immediate = false) => {
    const marker = rootRef.current?.querySelector<HTMLElement>(`[data-marker-index="${index}"]`);
    if (marker) focusOriginal(marker, immediate);
  }, []);
  const cardNav = useMemo<MarkerCardNav | undefined>(() => {
    if (cardIndex == null) return undefined;
    const pos = annotatedIndices.indexOf(cardIndex);
    if (pos === -1) return undefined;
    const total = annotatedIndices.length;
    return {
      position: pos + 1,
      total,
      onPrev: () => {
        pendingFocus.current = 'prev';
        handleSelect(annotatedIndices[(pos - 1 + total) % total]);
      },
      onNext: () => {
        pendingFocus.current = 'next';
        handleSelect(annotatedIndices[(pos + 1) % total]);
      },
      onLocate: () => locateMarker(cardIndex),
      onClose: () => {
        locateMarker(cardIndex, true);
        handleSelect(null);
      },
    };
  }, [cardIndex, annotatedIndices, handleSelect, locateMarker]);

  // 长段落中原句与详情可能不在同一屏。先展示批注，段号可回到原句。
  // 跨段时旧卡会卸载，将键盘焦点还给新卡中的同一导航按钮。
  React.useLayoutEffect(() => {
    const card = detailRef.current;
    const direction = pendingFocus.current;
    pendingFocus.current = null;
    if (!isCardOpen || !card) return;
    if (direction) {
      card.querySelector<HTMLButtonElement>(`[data-essay-nav="${direction}"]`)?.focus({ preventScroll: true });
    }
    const reveal = () => {
      card.scrollIntoView?.({
        block: card.offsetHeight > window.innerHeight * 0.6 ? 'start' : 'nearest',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    };
    reveal();
    const onExpanded = (event: TransitionEvent) => {
      if (event.target === card && event.propertyName === 'grid-template-rows') reveal();
    };
    card.addEventListener('transitionend', onExpanded);
    return () => card.removeEventListener('transitionend', onExpanded);
  }, [activeIndex, isCardOpen]);

  const streamingCursor = (
    <span className="inline-block w-0.5 h-[1.1em] bg-foreground/40 animate-pulse motion-reduce:animate-none ml-0.5 align-middle" />
  );

  return (
    <div ref={rootRef} className={cn('space-y-6', className)}>
      {showScore && (
        <EssayScoreSummary
          text={text}
          isStreaming={isStreaming}
          score={score}
          scorePending={scorePending}
          gradingModeId={gradingModeId}
          onRetry={onRetry}
        />
      )}

      {/* 批注文本 - 段落化排版，多段文章左侧展示 ¶N 段落锚点，详情卡内联锚定在所属段落下方 */}
      <div className="essay-annotations text-base leading-[1.8] text-foreground max-w-none space-y-3.5">
        {paragraphs.map((para, pi) => {
          const hasCard = cardMarker != null && para.items.some(item => item.index === cardIndex);
          const cardSeq = cardIndex != null ? globalOrderByIndex.get(cardIndex) : undefined;
          const cardAnchorLabel =
            cardSeq != null
              ? paragraphs.length > 1
                ? `#${cardSeq} · ¶${pi + 1}`
                : `#${cardSeq}`
              : paragraphs.length > 1
                ? `¶${pi + 1}`
                : undefined;
          return (
            <div key={para.key} data-essay-paragraph={pi + 1}>
              <div className={cn(paragraphs.length > 1 && 'flex items-baseline gap-2.5')}>
                {paragraphs.length > 1 && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'w-6 shrink-0 select-none text-right font-mono text-2xs tabular-nums',
                      hasCard && isCardOpen ? 'text-primary font-semibold underline underline-offset-4' : 'text-muted-foreground',
                    )}
                  >
                    ¶{pi + 1}
                  </span>
                )}
                <div className="essay-line min-w-0 flex-1">
                  <div className="essay-reading whitespace-pre-wrap" data-han={para.isHanBody} data-selectable="true">
                    {para.items.map(item => (
                      <MarkerSpan
                        key={item.key}
                        marker={item.marker}
                        index={item.index}
                        isActive={activeIndex === item.index}
                        detailId={activeIndex === item.index ? detailId : undefined}
                        appliedReplacement={appliedReplacementByIndex.get(item.index)}
                        animateIn={isStreaming}
                        onSelect={handleSelect}
                        t={t}
                      />
                    ))}
                    {isStreaming && !scorePending && pi === paragraphs.length - 1 && streamingCursor}
                  </div>
                </div>
              </div>
              {hasCard && (
                <div
                  id={detailId}
                  ref={detailRef}
                  aria-hidden={!isCardOpen}
                  onKeyDown={event => {
                    if (event.key === 'Escape' && isCardOpen) {
                      event.stopPropagation();
                      cardNav?.onClose();
                    }
                  }}
                  className={cn(
                    'grid min-w-0 grid-cols-1 scroll-my-3 transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
                    paragraphs.length > 1 && 'sm:pl-8',
                    isCardOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                  )}
                >
                  <div className={cn('min-h-0 overflow-hidden', !isCardOpen && 'invisible')}>
                    <MarkerDetailCard
                      marker={cardMarker!}
                      t={t}
                      anchorLabel={cardAnchorLabel}
                      nav={cardNav}
                      applyChange={cardApplyChange}
                      isApplied={cardIsApplied}
                      onApplySuggestion={onApplySuggestion}
                      onUndoSuggestion={onUndoSuggestion}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {isStreaming && paragraphs.length === 0 && <div>{streamingCursor}</div>}
      </div>
    </div>
  );
};

export default StreamingAnnotatedText;

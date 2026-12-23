/**
 * 复习卡面：单实例模板卡面 + 3D 翻面/入场动画（内容同步切换，动画纯装饰，
 * 尊重 prefers-reduced-motion）。
 *
 * 滑动评分（可选）：翻面后卡片支持拖动跟手 + 边缘方向色带 + 松手评分飞出；
 * 手势逻辑见 hooks/useSwipeRating（左=Again 右=Good 上=Easy 下=Hard）。
 */
import React from 'react';
import { ArrowClockwise } from '@phosphor-icons/react';
import { clozeIndexForCard } from '../../../../contracts/anki-cloze';
import { extractAccessibleCardText } from '@/components/anki/utils/cardAccessibleText';
import { AnkiTemplateCardFace } from '@/components/anki/AnkiTemplateCardFace';
import { renderCardInlineHtml } from '@/components/anki/utils/cardFaceLatex';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import type { CustomAnkiTemplate } from '@/types';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { hasValidCloze, renderClozeText } from '../cloze';
import { withoutCardMediaSourceRefs } from '../library/cardMediaSource';
import type {
  SwipeDirection,
  SwipeRatingState,
  UseSwipeRatingResult,
} from '../hooks/useSwipeRating';
import { normalizeReviewBackPunctuation, toRenderableReviewCard } from '../reviewCardEditFields';
import type { ReviewCard } from '../store/fsrsReviewStore';

/** 滑动方向 → 边缘色带视觉（四色语义与评分按钮 tone 对齐） */
const SWIPE_BANDS: Record<SwipeDirection, {
  ratingLabelKey: string;
  strip: string;
  pill: string;
  pillPosition: string;
}> = {
  left: {
    ratingLabelKey: 'session.again',
    strip: 'inset-y-2 left-1 w-1 bg-destructive',
    pill: 'bg-destructive/15 text-destructive',
    pillPosition: 'left-3 top-1/2 -translate-y-1/2',
  },
  down: {
    ratingLabelKey: 'session.hard',
    strip: 'inset-x-2 bottom-1 h-1 bg-warning',
    pill: 'bg-warning/15 text-warning',
    pillPosition: 'bottom-3 left-1/2 -translate-x-1/2',
  },
  right: {
    ratingLabelKey: 'session.good',
    strip: 'inset-y-2 right-1 w-1 bg-success',
    pill: 'bg-success/15 text-success',
    pillPosition: 'right-3 top-1/2 -translate-y-1/2',
  },
  up: {
    ratingLabelKey: 'session.easy',
    strip: 'inset-x-2 top-1 h-1 bg-info',
    pill: 'bg-info/15 text-info',
    pillPosition: 'top-3 left-1/2 -translate-x-1/2',
  },
};

function stripHtmlTagsForAccessibleSummary(raw: string): string {
  const cleaned = raw.replace(/\[sound:[^\]]*\]/gi, '');
  const html = /<[^>]+>|&(?:#(?:x[0-9a-f]+|\d+)|[a-z]+);/i.test(cleaned)
    ? cleaned
    : renderCardInlineHtml(cleaned, () => null);
  return extractAccessibleCardText(html ?? cleaned).replace(/\s+/g, ' ').trim();
}

/** 拖动跟手 / 飞出 / 回弹的内联变换（回弹与飞出的过渡由 .wb-fc-swipe-card 提供） */
function swipeTransformStyle(state: SwipeRatingState): React.CSSProperties {
  if (state.flyout) {
    const transform = {
      left: 'translate(-130%, 6%) rotate(-12deg)',
      right: 'translate(130%, 6%) rotate(12deg)',
      up: 'translate(0, -130%)',
      down: 'translate(0, 130%)',
    }[state.flyout];
    return { transform, opacity: 0 };
  }
  if (state.dragging) {
    return {
      transform: `translate(${state.dx * 0.9}px, ${state.dy * 0.9}px) rotate(${state.dx * 0.04}deg)`,
      transition: 'none',
    };
  }
  return {};
}

export interface ReviewCardSurfaceProps {
  card: ReviewCard;
  template: CustomAnkiTemplate | null;
  templateLoading: boolean;
  flipped: boolean;
  disabled: boolean;
  onFlip: () => void;
  frontLabel: string;
  backLabel: string;
  flipAriaLabel: string;
  flipHint: string;
  noFrontText: string;
  noBackText: string;
  /** 滑动评分手势（可选；不传则行为与原版一致） */
  swipe?: UseSwipeRatingResult;
  /** 手势是否生效（翻面后且未在评分/编辑中） */
  swipeEnabled?: boolean;
  /** 色带评分标签翻译（key 属于 flashcards 命名空间） */
  ratingLabel?: (key: string) => string;
  /**
   * ACR 实体锚点值（`flashcards:{ankiCardId}`）：挂到卡面容器供
   * agentFlash 定位当前复习卡（agent 改卡/入队后的实体级演出）。
   */
  agentEntityId?: string;
  /** 翻面后卡面下方的出处操作，可水平滚动，不触发翻面与滑动手势 */
  backAccessory?: React.ReactNode;
  /** 正反面均常驻浮在卡面右上角的语音操作（如 APKG 音频重播）；不触发翻面与滑动手势 */
  audioAccessory?: React.ReactNode;
}

type AnimPhase = 'none' | 'a' | 'b';

export const ReviewCardSurface: React.FC<ReviewCardSurfaceProps> = ({
  card,
  template,
  templateLoading,
  flipped,
  disabled,
  onFlip,
  frontLabel,
  backLabel,
  flipAriaLabel,
  flipHint,
  noFrontText,
  noBackText,
  swipe,
  swipeEnabled = false,
  ratingLabel,
  agentEntityId,
  backAccessory,
  audioAccessory,
}) => {
  const side = flipped ? 'back' : 'front';
  // 媒体出处锚点由 backAccessory 的回看按钮承载，卡面不再露出原文
  const displayCard = React.useMemo(() => withoutCardMediaSourceRefs(card), [card]);
  const clozeSource = template?.note_type?.toLowerCase() === 'basic'
    ? undefined
    : [displayCard.extraFields?.Text, displayCard.text, displayCard.front].find(hasValidCloze);
  const isCloze = !!clozeSource;
  const activeClozeIndex = clozeIndexForCard(displayCard.extraFields);
  const revealedClozeText = isCloze ? renderClozeText(clozeSource, flipped, activeClozeIndex) : '';
  const clozeExtraText = isCloze && flipped
    ? normalizeReviewBackPunctuation(displayCard.extraFields?.Extra ?? displayCard.back ?? '').trim()
    : '';
  const showClozeExtra = Boolean(
    clozeExtraText
    && clozeExtraText !== clozeSource?.trim()
    && clozeExtraText !== revealedClozeText.trim()
    && !hasValidCloze(clozeExtraText),
  );
  const fallbackText = isCloze
    ? (showClozeExtra ? `${revealedClozeText}\n\n${clozeExtraText}` : revealedClozeText)
    : flipped
      ? normalizeReviewBackPunctuation(displayCard.back || displayCard.text || '')
      : displayCard.front || displayCard.text || '';
  const renderCard = React.useMemo(() => toRenderableReviewCard(displayCard, template), [displayCard, template]);
  const accessibleFrontSummary = React.useMemo(
    () => stripHtmlTagsForAccessibleSummary(
      isCloze
        ? revealedClozeText
        : (displayCard.front || displayCard.text || ''),
    ),
    [isCloze, revealedClozeText, displayCard.front, displayCard.text],
  );

  // 交替使用两个等价动画类以重启 CSS 动画；卡片切换时用入场动画而非翻面动画。
  const cardKey = `${card.id}:${card.ankiCardId ?? ''}`;
  const [flipAnim, setFlipAnim] = React.useState<AnimPhase>('none');
  const [enterAnim, setEnterAnim] = React.useState<AnimPhase>('none');
  const prevRef = React.useRef<{ cardKey: string; side: 'front' | 'back' } | null>(null);
  React.useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = { cardKey, side };
    if (!prev) return;
    if (prev.cardKey !== cardKey) {
      setEnterAnim((phase) => (phase === 'a' ? 'b' : 'a'));
      return;
    }
    if (prev.side !== side) {
      setFlipAnim((phase) => (phase === 'a' ? 'b' : 'a'));
    }
  }, [cardKey, side]);

  // Only the review viewport needs the answer first. The source template and
  // export keep their original order, and the question remains available below.
  const reviewTemplate = React.useMemo(() => {
    if (displayCard.templateId && !renderCard.template_id) return null;
    if (template?.id !== 'design-footnote') return template;
    return {
      ...template,
      css_style: `${template.css_style}
        @media (max-width: 480px) {
          .card, .card1 { padding: 8px; }
          .fn-page { padding: 14px 16px; }
          .fn-page.open { display: flex; flex-direction: column; }
          .fn-page.open .fn-area { order: -1; margin: 0 0 14px; }
          .fn-page.open .fn-sep { display: none; }
        }`,
    };
  }, [template, displayCard.templateId, renderCard.template_id]);

  // 卡面内容是否可滚动：不可滚动时四方向手势全交给指针（touch-action:none）；
  // 可滚动时纵向让位给内容滚动（pan-y），上/下滑评分退化为鼠标/触控板专属，按钮兜底。
  const [scrollElement, setScrollElement] = React.useState<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const [contentFits, setContentFits] = React.useState(true);
  // Do not carry a long question's scroll offset to the answer or the next card.
  React.useLayoutEffect(() => {
    if (scrollElement) scrollElement.scrollTop = 0;
  }, [scrollElement, cardKey, side]);
  React.useEffect(() => {
    if (!scrollElement) return;
    const measure = () => {
      setContentFits(scrollElement.scrollHeight <= scrollElement.clientHeight + 1);
    };
    const frame = requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    observer.observe(scrollElement);
    // iframe 异步增高只改变 scrollHeight，固定高度的 viewport 不会触发 resize。
    if (contentRef.current) observer.observe(contentRef.current);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [cardKey, side, template, templateLoading, scrollElement]);

  // 舞台高度：模板的 .card 背景铺满整个舞台（与 Anki 复习窗口一致，不再另套卡片框）
  const [stageHeight, setStageHeight] = React.useState(0);
  React.useEffect(() => {
    if (!scrollElement) return;
    const measure = () => setStageHeight(Math.floor(scrollElement.clientHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scrollElement);
    return () => observer.disconnect();
  }, [scrollElement]);
  const templateMode = Boolean(reviewTemplate);

  // 交互式卡面（含提示折叠 / 音频 / 链接 / 脚本）的 iframe 会吃掉指针事件，
  // 文档自身滚不动时由卡面辅助脚本把滚轮转发出来：落到统一 viewport 上。
  // WebKit 不会把 iframe 里的滚轮链回宿主，不转发就只能拖滚动条。
  const handleFrameWheel = React.useCallback((deltaY: number, deltaMode: number) => {
    if (!scrollElement || !deltaY) return;
    const factor = deltaMode === 1 ? 16 : deltaMode === 2 ? scrollElement.clientHeight : 1;
    scrollElement.scrollBy(0, deltaY * factor);
  }, [scrollElement]);

  const [imageLightboxOpen, setImageLightboxOpen] = React.useState(false);

  const swipeState = swipe?.state ?? null;
  const hasSources = flipped && Boolean(backAccessory);
  const touchStyle = swipe && swipeEnabled && !imageLightboxOpen
    ? { touchAction: contentFits ? 'none' : 'pan-y' }
    : undefined;
  const band = swipeState && swipeState.dragging && swipeState.direction
    ? SWIPE_BANDS[swipeState.direction]
    : null;

  return (
    <div
      className="wb-fc-card-stage relative"
      data-agent-entity={agentEntityId}
      {...(swipe
        ? swipeEnabled && !imageLightboxOpen
          ? swipe.handlers
          // 保留捕获阶段，只拦截上次拖动收尾的 click，下一次按下即可翻面。
          : {
            onPointerDownCapture: swipe.handlers.onPointerDownCapture,
            onClickCapture: swipe.handlers.onClickCapture,
          }
        : {})}
      style={hasSources ? undefined : touchStyle}
    >
      <div
        className={cn('relative flex min-h-0 min-w-0 flex-1', hasSources && 'flex-col', swipe && 'wb-fc-swipe-card')}
        style={swipeState ? swipeTransformStyle(swipeState) : undefined}
      >
        <CustomScrollArea
          viewportRef={setScrollElement}
          // The browser checks touch-action only up to the nearest scrollable element.
          viewportProps={{ style: touchStyle }}
          style={hasSources ? touchStyle : undefined}
          role="button"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled}
          aria-busy={templateLoading}
          aria-label={flipAriaLabel}
          aria-keyshortcuts="Space Enter"
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || disabled || imageLightboxOpen) return;
            if (event.defaultPrevented || isComposingKeyEvent(event)
              || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            if (!event.repeat) onFlip();
          }}
          onClick={disabled || imageLightboxOpen ? undefined : (event) => {
            if (
              event.target instanceof Element
              && event.target.closest('.os-scrollbar, [data-anki-image-lightbox], [data-anki-zoom-trigger]')
            ) {
              return;
            }
            onFlip();
          }}
          data-side={side}
          data-enter={enterAnim === 'none' ? undefined : enterAnim}
          className={cn(
            'wb-fc-card relative min-h-0 min-w-0 flex-1 cursor-pointer transition-[border-color,box-shadow,transform] duration-150 ease-standard motion-reduce:transition-none',
            !templateMode && 'rounded-[20px] border bg-card shadow-shell',
            !templateMode && !flipped && 'border-border/55 hover:border-border/85 active:scale-[0.996] motion-reduce:active:scale-100',
            !templateMode && flipped && 'border-border/80',
            'text-center',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            disabled && 'cursor-default opacity-70 active:scale-100',
          )}
        >
          <div
            ref={contentRef}
            className={cn(
              'wb-fc-card-content relative flex min-h-full flex-col',
              !templateMode && 'px-6 py-8 sm:px-10 sm:py-10',
              flipped && 'pb-12 sm:pb-14',
            )}
            data-template-mode={templateMode ? 'true' : undefined}
            data-flipped={flipped ? 'true' : undefined}
          >
            {/* 正/背面由内容本身表达；仅保留给读屏与 DOM 文本可达性，定位在卡面内部避免 -1px 越出顶边 */}
            <span className="sr-only left-1 top-1 !m-0">
              {flipped ? backLabel : frontLabel}
            </span>
            {flipped && accessibleFrontSummary ? (
              <span
                className="sr-only select-text left-1 top-1 !m-0"
                data-testid="review-card-front-accessible"
              >
                {`${frontLabel}: ${accessibleFrontSummary}`}
              </span>
            ) : null}
            <div
              data-flip={flipAnim === 'none' ? undefined : flipAnim}
              className="wb-fc-card-face flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {/* 不再对 iframe 设 max-h 上限：iframe 高度随内容自适应，
                  超长卡片由外层 .wb-fc-card 的统一 viewport 滚动。
                  卡面只在含提示折叠 / 音频 / 图片放大 / 链接 / 脚本时接收指针（点空白处仍翻面），
                  其余卡面整块透传，保持点击翻面与滑动评分。 */}
              <AnkiTemplateCardFace
                card={renderCard}
                template={reviewTemplate}
                side={side}
                compact={false}
                fallbackText={fallbackText}
                emptyText={flipped ? noBackText : noFrontText}
                stageHeight={templateMode ? stageHeight : undefined}
                interactiveFrame
                onFrameClick={disabled || imageLightboxOpen ? undefined : onFlip}
                onFrameWheel={handleFrameWheel}
                onImageLightboxChange={setImageLightboxOpen}
                className={cn(
                  'flex min-h-0 flex-1 flex-col',
                  contentFits && 'justify-center',
                  !templateMode && 'items-center',
                )}
              />
            </div>
            <span className="wb-fc-card-flip-hint" aria-hidden="true">
              <ArrowClockwise size={13} />
              {flipHint}
            </span>
          </div>
        </CustomScrollArea>
        {audioAccessory ? (
          <div
            className="wb-fc-card-audio-accessory"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            {audioAccessory}
          </div>
        ) : null}
        {hasSources ? (
          <div
            className="wb-fc-card-accessory"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            {backAccessory}
          </div>
        ) : null}
      </div>

      {/* 拖动方向色带反馈（边缘细条 + 评分标签），随进度增强 */}
      {band && swipeState ? (
        <>
          <div
            aria-hidden="true"
            className={cn('pointer-events-none absolute rounded-full', band.strip)}
            style={{ opacity: 0.25 + swipeState.progress * 0.75 }}
          />
          {ratingLabel ? (
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute rounded-md px-2 py-0.5 text-xs font-medium',
                band.pill,
                band.pillPosition,
              )}
              style={{ opacity: 0.4 + swipeState.progress * 0.6 }}
            >
              {ratingLabel(band.ratingLabelKey)}
            </span>
          ) : null}
        </>
      ) : null}
    </div>
  );
};

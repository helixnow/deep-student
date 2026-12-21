import React, { useState, useRef, useEffect, useCallback } from 'react';
import { DsButton } from '@/components/ui/DsButton';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { AnkiCard, AnkiCardTemplate, CustomAnkiTemplate } from '../types';
import { TemplateRenderService } from '../services/templateRenderService';
import { applyClozeMarkup, extractClozeOrdinals } from '../services/ankiTemplateEngine';
import { ShadowDomPreview } from './ShadowDomPreview';
import { resolveClozeOrdinal } from './anki/utils/cardHelpers';
import { cardHtmlNeedsKatex, renderCardTemplateMath } from './anki/utils/cardFaceLatex';
import { CARD_FACE_HELPER_SCRIPT } from './anki/utils/cardMedia';
import { useKatexSandboxCss } from './anki/utils/katexSandboxCss';
import { buildCardFaceCss, useCardFaceSurfaceColor, useDocumentDarkMode } from './anki/utils/cardFaceStyles';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import './Card3DPreview.css';

/** 默认展示前 4 张卡，超过时折叠其余卡片，保持聊天流清晰易扫读 */
const DEFAULT_VISIBLE_CARDS = 4;

interface Card3DPreviewProps {
  cards: AnkiCard[];
  /** 单模板（向后兼容） */
  template?: AnkiCardTemplate;
  /** 多模板映射：templateId → 模板对象（优先使用） */
  templateMap?: Map<string, CustomAnkiTemplate>;
  /** 调试上下文（用于定位 UI 与数据源不一致） */
  debugContext?: {
    blockId?: string;
    documentId?: string;
  };
  onCardClick?: (card: AnkiCard, index: number) => void;
}

function renderTemplateCard(card: AnkiCard, template: AnkiCardTemplate) {
  return TemplateRenderService.renderCardDetailed(card, template as CustomAnkiTemplate, {
    clozeOrdinal: resolveClozeOrdinal(card, template),
  });
}

function renderFallbackFace(card: AnkiCard, side: 'front' | 'back'): string {
  const question = card.front || card.text || '';
  let face = side === 'front' ? question : card.back;
  if (extractClozeOrdinals(question).length) {
    face = applyClozeMarkup(question, { side, ordinal: resolveClozeOrdinal(card) });
    if (side === 'back' && card.back && card.back !== question) {
      face += `<hr id="answer">${card.back}`;
    }
  }
  return `<div style="padding:16px;font-size:14px;">${face || '—'}</div>`;
}

function extractQuestion(card: AnkiCard): string {
  const fields = (card.fields ?? {}) as Record<string, unknown>;
  const extraFields = (card.extra_fields ?? {}) as Record<string, unknown>;
  const fieldQuestion =
    fields.question ??
    fields.Question ??
    extraFields.question ??
    extraFields.Question;
  if (typeof fieldQuestion === 'string' && fieldQuestion.trim()) return fieldQuestion.trim();
  const front = card.front ?? '';
  if (front.trim().startsWith('{') && front.trim().endsWith('}')) {
    try {
      const parsed = JSON.parse(front) as Record<string, unknown>;
      const q = parsed.Question ?? parsed.question ?? parsed.front;
      if (typeof q === 'string' && q.trim()) return q.trim();
    } catch {
      // ignore
    }
  }
  return front.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function buildSignature(input: AnkiCard[]): string {
  return input
    .map((card) => `${card.id ?? 'no-id'}::${card.template_id ?? 'no-template'}::${extractQuestion(card)}`)
    .join('|');
}

function updateScrollBottomCue(itemEl: HTMLElement | null): void {
  if (!itemEl) return;
  const shellEl = itemEl.closest<HTMLElement>('.card-3d-flat-shell');
  if (!shellEl) return;
  const maxScroll = itemEl.scrollHeight - itemEl.clientHeight;
  const hasMoreBelow = maxScroll > 4 && itemEl.scrollTop < maxScroll - 4;
  shellEl.setAttribute('data-scroll-bottom', hasMoreBelow ? 'true' : 'false');
}

export const Card3DPreview: React.FC<Card3DPreviewProps> = ({
  cards,
  template,
  templateMap,
  debugContext,
  onCardClick,
}) => {
  const { t } = useTranslation('common');
  const [flippedCards, setFlippedCards] = useState<Set<string>>(() => new Set());
  const [showAllCards, setShowAllCards] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  // Streaming can reorder or replace cards in place. Anonymous cards have no
  // persistent identity, and two siblings can share both a note and its Text.
  const cardKeys = React.useMemo(() => {
    const occurrences = new Map<string, number>();
    return cards.map((card) => {
      const identity = JSON.stringify([
        debugContext?.blockId, debugContext?.documentId, card.template_id,
        card.id?.trim() || [card.front, card.text, card.back, card.fields, card.extra_fields],
        card.extra_fields?.AnkiCardOrd ?? card.fields?.AnkiCardOrd,
      ]);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      return `${identity}:${occurrence}`;
    });
  }, [cards, debugContext?.blockId, debugContext?.documentId]);
  useEffect(() => {
    setFlippedCards((prev) => {
      if (!prev.size) return prev;
      const remaining = new Set(cardKeys.filter((key) => prev.has(key)));
      return remaining.size === prev.size ? prev : remaining;
    });
  }, [cardKeys]);

  // 卡面 CSS 走 buildCardFaceCss：辅助样式 + overflow 归一化 + 暗色兜底
  const darkMode = useDocumentDarkMode();
  const surfaceColor = useCardFaceSurfaceColor();

  // 增量渲染日志：卡片数量变化时记录
  const prevCardsLenRef = useRef(0);
  useEffect(() => {
    if (cards.length !== prevCardsLenRef.current) {
      const added = cards.length - prevCardsLenRef.current;
      if (added > 0) {
        try {
          const newCards = cards.slice(prevCardsLenRef.current);
          const templateIds = [...new Set(newCards.map((c) => c.template_id).filter(Boolean))];
          const resolvedCount = newCards.filter((c) => {
            if (templateMap && c.template_id) return templateMap.has(c.template_id);
            return !!template;
          }).length;
          window.dispatchEvent(new CustomEvent('chatanki-debug-lifecycle', {
            detail: {
              level: resolvedCount < added ? 'warn' : 'debug',
              phase: 'render:card3d',
              summary: `Flat preview render +${added} cards (total=${cards.length}) | templates=${templateIds.join(',') || 'null'} | resolved=${resolvedCount}/${added}`,
              detail: {
                added,
                total: cards.length,
                templateIds,
                resolved: resolvedCount,
                hasTemplateMap: !!(templateMap && templateMap.size > 0),
                hasFallback: !!template,
              },
            },
          }));
        } catch { /* debug only */ }
      }
      prevCardsLenRef.current = cards.length;
    }
  }, [cards.length, cards, templateMap, template]);

  useEffect(() => {
    const blockId = debugContext?.blockId;
    if (!blockId) return;

    const uiSignature = buildSignature(cards);
    const uiIds = cards.map((card) => card.id ?? 'no-id');
    const canonical = (window as { __chatankiCardSourceByBlock?: Record<string, {
      source: string;
      blockStatus?: string;
      documentId?: string;
      cardIds: string[];
      signature: string;
      updatedAt: string;
    }> }).__chatankiCardSourceByBlock?.[blockId];

    const firstCard = cards[0];
    const currentQuestion = firstCard ? extractQuestion(firstCard) : '';

    try {
      if (canonical) {
        const canonicalIds = canonical.cardIds ?? [];
        const missingInUi = canonicalIds.filter((id) => !uiIds.includes(id));
        const extraInUi = uiIds.filter((id) => !canonicalIds.includes(id));
        const signatureMismatch = canonical.signature !== uiSignature;
        window.dispatchEvent(
          new CustomEvent('chatanki-debug-lifecycle', {
            detail: {
              level: signatureMismatch || missingInUi.length || extraInUi.length ? 'error' : 'debug',
              phase: 'render:ui-source-check',
              summary:
                signatureMismatch || missingInUi.length || extraInUi.length
                  ? `UI/source mismatch block=${blockId.slice(0, 8)} uiCards=${cards.length} sourceCards=${canonicalIds.length}`
                  : `UI/source aligned block=${blockId.slice(0, 8)} cards=${cards.length}`,
              detail: {
                blockId,
                documentId: debugContext?.documentId ?? null,
                sourceDocumentId: canonical.documentId ?? null,
                sourceUpdatedAt: canonical.updatedAt,
                source: canonical.source,
                sourceBlockStatus: canonical.blockStatus ?? null,
                uiCardsCount: cards.length,
                sourceCardsCount: canonicalIds.length,
                missingInUi,
                extraInUi,
                uiSignature,
                sourceSignature: canonical.signature,
                currentCardId: firstCard?.id ?? null,
                currentQuestion,
              },
            },
          }),
        );
      } else {
        window.dispatchEvent(
          new CustomEvent('chatanki-debug-lifecycle', {
            detail: {
              level: 'warn',
              phase: 'render:ui-source-check',
              summary: `No source snapshot for block=${blockId.slice(0, 8)} while UI is rendering ${cards.length} cards`,
              detail: {
                blockId,
                documentId: debugContext?.documentId ?? null,
                uiCardsCount: cards.length,
                uiIds,
                uiSignature,
                currentCardId: firstCard?.id ?? null,
                currentQuestion,
              },
            },
          }),
        );
      }
    } catch {
      // debug only
    }
  }, [cards, debugContext?.blockId, debugContext?.documentId]);

  const visibleCards = showAllCards ? cards : cards.slice(0, DEFAULT_VISIBLE_CARDS);
  const hiddenCount = Math.max(0, cards.length - visibleCards.length);

  // 监测每张可见卡面高度变化，更新底部柔和渐隐滚动提示
  const syncAllScrollCues = useCallback(() => {
    const root = containerRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>('.card-3d-flat-item').forEach((itemEl) => {
      updateScrollBottomCue(itemEl);
    });
  }, []);

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'resize',
        listener: syncAllScrollCues,
      },
    ],
    [syncAllScrollCues],
  );

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const rafId = requestAnimationFrame(syncAllScrollCues);
    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => syncAllScrollCues())
      : null;

    if (resizeObserver) {
      resizeObserver.observe(root);
      root.querySelectorAll<HTMLElement>('.card-3d-flat-item').forEach((itemEl) => {
        resizeObserver.observe(itemEl);
        const frame = itemEl.querySelector('iframe');
        if (frame) resizeObserver.observe(frame);
      });
    }

    const handleShadowLoaded = () => syncAllScrollCues();
    root.addEventListener('shadowContentLoaded', handleShadowLoaded as EventListener);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      root.removeEventListener('shadowContentLoaded', handleShadowLoaded as EventListener);
    };
  }, [visibleCards.length, cardKeys, flippedCards, syncAllScrollCues]);

  /**
   * 根据卡片的 template_id 解析出对应的模板对象
   * 优先级：templateMap[card.template_id] → template（单模板 fallback）
   */
  const resolveTemplate = (card: AnkiCard): CustomAnkiTemplate | AnkiCardTemplate | undefined => {
    if (card.template_id) {
      // The stack's default may belong to a different, already loaded card.
      return templateMap?.get(card.template_id)
        ?? (template?.id === card.template_id ? template : undefined);
    }
    if (templateMap && templateMap.size > 1) {
      // 多模板场景下，缺少 template_id 的卡片不做模糊回退，避免“预览模板串台”。
      return undefined;
    }
    return template;
  };

  const renderCardFront = (card: AnkiCard) => {
    try {
      const cardTemplate = resolveTemplate(card);
      if (!cardTemplate) {
        try {
          window.dispatchEvent(new CustomEvent('chatanki-debug-lifecycle', {
            detail: {
              level: 'warn',
              phase: 'render:card3d',
              summary: `No template for card ${(card.id || '?').slice(0, 8)} | template_id=${card.template_id ?? 'null'} → fallback to plain text`,
              detail: {
                cardId: card.id,
                templateId: card.template_id,
                hasTemplateMap: !!(templateMap && templateMap.size > 0),
              },
            },
          }));
        } catch { /* debug only */ }
        return renderFallbackFace(card, 'front');
      }
      return renderTemplateCard(card, cardTemplate).front.html;
    } catch (error: unknown) {
      debugLog.error('Card3DPreview renderCardFront error', {
        error,
        cardId: card.id,
      });
      try {
        window.dispatchEvent(new CustomEvent('chatanki-debug-lifecycle', {
          detail: {
            level: 'error',
            phase: 'render:card3d',
            summary: `Render FAILED for card ${(card.id || '?').slice(0, 8)} | template_id=${card.template_id ?? 'null'}: ${error instanceof Error ? error.message : String(error)}`,
            detail: { cardId: card.id, templateId: card.template_id, error: String(error) },
          },
        }));
      } catch { /* debug only */ }
      return `<div class="render-error">${t('card3DPreview.errorRenderingCard')}</div>`;
    }
  };

  const renderCardBack = (card: AnkiCard) => {
    try {
      const cardTemplate = resolveTemplate(card);
      if (!cardTemplate) {
        return renderFallbackFace(card, 'back');
      }
      // The template service has already expanded FrontSide. Any remaining
      // placeholders are literal field content.
      return renderTemplateCard(card, cardTemplate).back.html;
    } catch (error: unknown) {
      debugLog.error('Card3DPreview renderCardBack error', { error, cardId: card.id });
      return `<div class="render-error">${t('card3DPreview.errorRenderingCard')}</div>`;
    }
  };

  // 为所有可见内联沙箱卡面注入 KaTeX 排版与内联字体，避免原始 `$` 裸露
  const needsKatex = visibleCards.some((card) => (
    cardHtmlNeedsKatex(renderCardFront(card)) || cardHtmlNeedsKatex(renderCardBack(card))
  ));
  const katexCss = useKatexSandboxCss(needsKatex);
  const katexOutput = katexCss ? 'htmlAndMathml' : 'mathml';
  const renderFaceWithMath = (rawHtml: string, includeHelper = true) => {
    if (!rawHtml) return '';
    const rendered = renderCardTemplateMath(rawHtml, katexOutput);
    return includeHelper ? `${rendered}${CARD_FACE_HELPER_SCRIPT}` : rendered;
  };

  if (cards.length === 0) {
    return (
      <div className="card-3d-preview-empty">
        <p>{t('card3DPreview.noCardsToPreview')}</p>
      </div>
    );
  }

  return (
    <div className="card-3d-preview-container card-3d-preview-flat" ref={containerRef}>
      <div className="card-3d-flat-list">
        {visibleCards.map((card, index) => {
          const cardTemplate = resolveTemplate(card);
          const key = cardKeys[index];
          const flipped = !onCardClick && flippedCards.has(key);
          const toggleFlatCard = () => {
            if (onCardClick) {
              onCardClick(card, index);
              return;
            }
            const itemEl = containerRef.current?.querySelector<HTMLElement>(
              `.card-3d-flat-item[data-flat-index="${index}"]`,
            );
            if (itemEl) {
              if (itemEl.contains(document.activeElement)) itemEl.focus({ preventScroll: true });
              itemEl.scrollTop = 0;
              updateScrollBottomCue(itemEl);
            }
            setFlippedCards((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            });
          };
          const handleFlatFrameWheel = (deltaY: number, deltaMode: number) => {
            if (!deltaY || !containerRef.current) return;
            const itemEl = containerRef.current.querySelector<HTMLElement>(
              `.card-3d-flat-item[data-flat-index="${index}"]`,
            );
            if (!itemEl) return;
            const factor = deltaMode === 1 ? 16 : deltaMode === 2 ? itemEl.clientHeight : 1;
            const maxScroll = itemEl.scrollHeight - itemEl.clientHeight;
            if (maxScroll > 1) {
              const canScrollDown = deltaY > 0 && itemEl.scrollTop < maxScroll - 1;
              const canScrollUp = deltaY < 0 && itemEl.scrollTop > 1;
              if (canScrollDown || canScrollUp) {
                itemEl.scrollBy(0, deltaY * factor);
                updateScrollBottomCue(itemEl);
              }
            }
          };
          const handleFlatItemWheel = (e: React.WheelEvent<HTMLDivElement>) => {
            const el = e.currentTarget;
            const maxScroll = el.scrollHeight - el.clientHeight;
            if (maxScroll <= 1) return;
            const canScrollDown = e.deltaY > 0 && el.scrollTop < maxScroll - 1;
            const canScrollUp = e.deltaY < 0 && el.scrollTop > 1;
            if (canScrollDown || canScrollUp) {
              e.stopPropagation();
            }
          };

          return (
            <div
              key={key}
              className="card-3d-flat-shell"
              data-scroll-bottom="false"
            >
              <div
                data-flat-index={index}
                className={`card-3d-flat-item${flipped ? ' card-3d-flat-flipped' : ''}`}
                role="button"
                tabIndex={0}
                title={onCardClick ? undefined : t('card3DPreview.flipCard')}
                aria-label={t(onCardClick ? 'card3DPreview.goToCard' : 'card3DPreview.flipCardAria', { index: index + 1 })}
                aria-pressed={onCardClick ? undefined : flipped}
                onClick={toggleFlatCard}
                onWheel={handleFlatItemWheel}
                onScroll={(e) => updateScrollBottomCue(e.currentTarget)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || e.defaultPrevented || isComposingKeyEvent(e)
                    || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  if (!e.repeat) toggleFlatCard();
                }}
              >
                <ShadowDomPreview
                  htmlContent={renderFaceWithMath(flipped ? renderCardBack(card) : renderCardFront(card))}
                  cssContent={buildCardFaceCss((cardTemplate as { css_style?: string } | undefined)?.css_style, { darkMode, surfaceColor })}
                  fidelity="anki"
                  darkMode={darkMode}
                  trustedCss={katexCss ?? undefined}
                  onFrameClick={toggleFlatCard}
                  onFrameWheel={handleFlatFrameWheel}
                />
              </div>
              <div className="card-3d-flat-fade" aria-hidden="true" />
            </div>
          );
        })}
      </div>

      {cards.length > DEFAULT_VISIBLE_CARDS && (
        <div className="card-3d-flat-more">
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={showAllCards}
            onClick={() => setShowAllCards((prev) => !prev)}
            className="text-xs text-muted-foreground"
          >
            {showAllCards ? <CaretUp size={14} /> : <CaretDown size={14} />}
            {showAllCards
              ? t('card3DPreview.collapseCards', { count: DEFAULT_VISIBLE_CARDS })
              : t('card3DPreview.expandRemaining', { count: hiddenCount })}
          </DsButton>
        </div>
      )}
    </div>
  );
};

export default Card3DPreview;

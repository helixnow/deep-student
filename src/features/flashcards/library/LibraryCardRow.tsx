/**
 * 卡片库单行：hover 浮现操作、状态徽标、行内展开详情 + 原地编辑 + 行内删除确认。
 * 所有交互均内联，无任何弹窗。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  BracketsCurly,
  CaretDown,
  Eraser,
  Image as ImageIcon,
  Pause,
  PencilSimple,
  Play,
  PlusCircle,
  SpeakerHigh,
  Trash,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import { extractAccessibleCardText } from '@/components/anki/utils/cardAccessibleText';
import { AnkiCardPreviewPanel } from '@/components/anki/AnkiCardPreviewPanel';
import { AnkiTemplateCardFace } from '@/components/anki/AnkiTemplateCardFace';
import { useAnkiTemplateLoader } from '@/hooks/useAnkiTemplateLoader';
import type { AnkiLibraryCard, AnkiLibraryCardPatch } from '@/types';
import type { LibraryRowWindow } from './libraryRowWindow';
import { useFlashcardsLibraryStore } from '../store/libraryStore';
import { hasMissingTemplateFields, TemplateFieldInputs } from '../components/TemplateFieldInputs';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { cardDisplayHeading, getVisibleCardTags } from '../cardDisplay';
import { hasValidCloze, insertClozeDeletion, nextClozeIndex } from '../cloze';
import { CardMathText, summarizeCardMedia } from '../cardMathPreview';
import { cardMediaSourceTexts, openCardMediaSource, stripCardMediaSourceRefs } from './cardMediaSource';
import {
  openCardSourceTarget,
  resolveCardMediaSource,
  resolveCardSource,
  resolveCardUnderlyingAnchors,
} from '../cardSource';
import {
  getReviewCardEditValues,
  getTemplateEditFields,
  restoreLibraryTemplateFields,
  isClozeReviewCard,
  type EditableReviewCard,
  type ReviewEditTemplate,
} from '../reviewCardEditFields';
import {
  formatAbsoluteTime,
  formatCreatedAt,
  formatRelativeDue,
  getCardBack,
  getCardFront,
  getCardStatus,
  isReviewDue,
  parseTagsInput,
  tagsEqual,
} from './libraryView';

type Translate = (key: string, options?: Record<string, unknown>) => string;

const STATUS_LABEL_KEY: Record<string, string> = {
  notEnqueued: 'library.state.notEnqueued',
  suspended: 'library.state.suspended',
  new: 'library.state.new',
  learning: 'library.state.learning',
  review: 'library.state.review',
  relearning: 'library.state.relearning',
  enqueued: 'library.state.enqueued',
};

const RATING_LABEL_KEY: Record<number, string> = {
  1: 'session.again',
  2: 'session.hard',
  3: 'session.good',
  4: 'session.easy',
};

const RESET_DISARM_MS = 4000;

/** 来源类型 → 展示文案 key；未知来源不展示。 */
function sourceLabelKey(
  sourceType: string | null | undefined,
  sourceOrigin?: string | null,
): string | null {
  const normalizedOrigin = sourceOrigin?.trim().toLowerCase();
  if (normalizedOrigin === 'manual') return 'library.source.manual';
  if (normalizedOrigin === 'csv_import') return 'library.source.csv';
  switch (sourceType) {
    case 'manual':
      return 'library.source.manual';
    case 'csv_import':
      return 'library.source.csv';
    case 'chat_message':
    case 'chat_session':
      return 'library.source.chat';
    case 'document':
    case 'task':
      return 'library.source.task';
    case 'apkg_import':
      return 'library.source.apkg';
    default:
      return null;
  }
}

export interface LibraryCardRowProps {
  card: AnkiLibraryCard;
  rowWindow?: LibraryRowWindow;
  index?: number;
  busy: boolean;
  deleting: boolean;
  selected: boolean;
  expanded: boolean;
  confirmingDelete: boolean;
  onToggleSelect: (cardId: string, shiftKey: boolean) => void;
  onToggleExpand: (cardId: string) => void;
  onStartReview: (card: AnkiLibraryCard) => void;
  onEnqueue: (cardId: string) => void;
  onToggleSuspended: (card: AnkiLibraryCard) => void;
  onRequestDelete: (cardId: string) => void;
  onCancelDelete: (cardId: string) => void;
  onConfirmDelete: (cardId: string) => void;
  onSaveEdit: (
    cardId: string,
    patch: AnkiLibraryCardPatch,
    template?: ReviewEditTemplate | null,
  ) => Promise<boolean>;
  onUndoReview: (cardId: string) => void;
  /** 危险操作：清除该卡全部复习历史并重建 New 状态（行内二次确认后触发）。 */
  onResetProgress: (cardId: string) => void;
  onRowKeyDown: (event: React.KeyboardEvent<HTMLLIElement>, cardId: string) => void;
  rowRef: (cardId: string, element: HTMLLIElement | null) => void;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    ? Boolean(target.closest('button, a, input, textarea, select, label, [role="checkbox"]'))
    : false;
}

// A comparison such as x<y 和 z>t also looks like a start tag to the HTML parser.
// Only paired elements and standalone markup should consume a less-than sign.
const STANDALONE_MARKUP = /^(?:br|hr|img|input|link|meta|source|wbr|script|style|audio|video)$/i;
const SUMMARY_TOKEN = /<!--[\s\S]*?-->|<!doctype\b[^>]*>|<\/?([a-z][\w:-]*)(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>|</gi;

function summaryText(front: string): string {
  let hasMarkup = /&(?:#\w+|[a-z]+);/i.test(front);
  if (!front.includes('<')) return hasMarkup ? extractAccessibleCardText(front) : front;
  const closing = new Map<string, number>();
  for (const match of front.matchAll(/<\/([a-z][\w:-]*)\s*>/gi)) {
    closing.set(match[1].toLowerCase(), match.index);
  }
  const html = front.replace(SUMMARY_TOKEN, (token, name: string | undefined, offset: number) => {
    if (token === '<' || (name && !STANDALONE_MARKUP.test(name) && (closing.get(name.toLowerCase()) ?? -1) < offset)) {
      return '&lt;' + token.slice(1);
    }
    hasMarkup = true;
    return token;
  });
  return hasMarkup ? extractAccessibleCardText(html) : front;
}

const summaryCache = new WeakMap<AnkiLibraryCard, string>();

function summaryQuestion(card: AnkiLibraryCard): string {
  const cached = summaryCache.get(card);
  if (cached !== undefined) return cached;
  const front = stripCardMediaSourceRefs(getCardFront(card)).replace(/<img\b[^>]*>|\[sound:[^\]]*\]/gi, ' ');
  const question = summaryText(front)
    .replace(/\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)/g, '$1$2')
    .replace(/(?<!\\)\$\$([^$]+)\$\$|(?<!\\)\$(?!\s)([^$]*?[^\s$\\])\$(?!\d)/g, '$1$2')
    .trim();
  summaryCache.set(card, question);
  return question;
}

function MediaSummary({ card }: { card: AnkiLibraryCard }) {
  const { t } = useTranslation('flashcards');
  const { imageCount, audioCount } = summarizeCardMedia(card);
  const labels = [
    imageCount && t('library.media.images', { count: imageCount }),
    audioCount && t('library.media.audio', { count: audioCount }),
  ].filter(Boolean);
  return <>{labels.join(' · ') || t('card.untitled')}</>;
}

// Focus or an intersection can reveal the controls between press and release.
// Keep the original event targets attached until the browser dispatches click.
const CardRowSummary = React.memo(({ card, index, active }: {
  card: AnkiLibraryCard;
  index: number;
  active: boolean;
}) => {
  return (
    <div hidden={!active} className="mx-8 min-w-0 text-muted-foreground">
      <div className={active ? 'wb-fc-row-front' : undefined}>
        {active && (summaryQuestion(card) || <MediaSummary card={card} />)}
      </div>
      <div className={active ? 'wb-fc-row-back' : undefined}>
        {active && [index + 1, ...getVisibleCardTags(card.tags).slice(0, 3)].join(' · ')}
      </div>
    </div>
  );
});

// Keep each list item in the tab order and the keyboard/return-position map.
// Offscreen cards retain their measured height without keeping math or controls mounted.
export const LibraryCardRow: React.FC<LibraryCardRowProps> = (props) => {
  const { card, index = 0, rowWindow, expanded, selected, rowRef, onRowKeyDown } = props;
  const elementRef = useRef<HTMLLIElement | null>(null);
  const register = useCallback((element: HTMLLIElement | null) => {
    elementRef.current = element;
    rowRef(card.id, element);
  }, [card.id, rowRef]);
  // 展开内容按需挂载：收起时延迟卸载，让高度过渡先播完。
  const [renderBody, setRenderBody] = useState(expanded);

  useEffect(() => {
    if (expanded) {
      setRenderBody(true);
      return;
    }
    if (!renderBody) return;
    const timer = window.setTimeout(() => setRenderBody(false), 220);
    return () => window.clearTimeout(timer);
  }, [expanded, renderBody]);

  const [focused, setFocused] = useState(false);
  const pinned = expanded || renderBody || focused || props.confirmingDelete || props.deleting;
  const [height, setHeight] = useState<number | null>(() =>
    rowWindow && index >= rowWindow.initialRows ? rowWindow.estimatedHeight : null,
  );

  useEffect(() => {
    if (!rowWindow || !elementRef.current) return;
    if (pinned) {
      setHeight(null);
      return;
    }
    return rowWindow.observe(elementRef.current, setHeight);
  }, [pinned, rowWindow]);

  const deferred = Boolean(rowWindow) && !pinned && height !== null;
  return (
    <li
      ref={register}
      className="wb-fc-row fc-lib-row"
      data-agent-entity={`flashcards:${card.id}`}
      data-selected={selected ? 'true' : undefined}
      data-expanded={expanded ? 'true' : undefined}
      tabIndex={0}
      onClick={(event) => {
        if (props.busy || event.defaultPrevented || isInteractiveTarget(event.target)) return;
        props.onToggleExpand(card.id);
      }}
      onKeyDown={(event) => onRowKeyDown(event, card.id)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setFocused(false);
      }}
      style={deferred ? { height: height ?? undefined } : undefined}
      aria-busy={deferred || undefined}
    >
      {rowWindow && <CardRowSummary card={card} index={index} active={deferred} />}
      {!deferred && <LibraryCardContent {...props} renderBody={renderBody} />}
    </li>
  );
};

const LibraryCardContent: React.FC<LibraryCardRowProps & { renderBody: boolean }> = ({
  renderBody,
  card,
  busy,
  deleting,
  selected,
  expanded,
  confirmingDelete,
  onToggleSelect,
  onToggleExpand,
  onStartReview,
  onEnqueue,
  onToggleSuspended,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onSaveEdit,
  onUndoReview,
  onResetProgress,
}) => {
  const { t, i18n } = useTranslation('flashcards');
  const translate = t as Translate;
  const locale = i18n?.language || 'en';
  const frontId = React.useId();

  // The row may unmount on a page change, a queue change, or a failed refresh.
  // Keep its draft in memory until the user cancels or the write succeeds.
  const draft = useFlashcardsLibraryStore((state) => state.editDrafts.get(card.id));
  const setEditDraft = useFlashcardsLibraryStore((state) => state.setEditDraft);
  const [editError, setEditError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const saving = submitting || deleting;
  const editFrontRef = useRef<HTMLTextAreaElement | null>(null);
  // 重置进度的行内二次确认（超时自动解除武装）
  const [resetArmed, setResetArmed] = useState(false);
  // 模板懒加载：仅展开且卡片带模板时请求（loader 内部有缓存），
  // 用于展开区的模板化卡面预览（AnkiCardPreviewPanel）。
  const { template, loading: templateLoading } = useAnkiTemplateLoader(renderBody ? card.template_id : null);

  useEffect(() => {
    if (!expanded) {
      setEditError(null);
      setResetArmed(false);
    }
  }, [expanded]);

  // 重置确认超时自动解除
  useEffect(() => {
    if (!resetArmed) return;
    const timer = window.setTimeout(() => setResetArmed(false), RESET_DISARM_MS);
    return () => window.clearTimeout(timer);
  }, [resetArmed]);

  const status = getCardStatus(card);
  const front = getCardFront(card);
  const back = getCardBack(card);
  const heading = cardDisplayHeading(card, front, back);
  const visibleTags = useMemo(() => getVisibleCardTags(card.tags), [card.tags]);
  const cardMedia = useMemo(() => summarizeCardMedia(card), [card]);
  const hasEmbeddedMedia = cardMedia.imageCount > 0 || cardMedia.audioCount > 0;

  // 编辑视图模型：与复习会话共用字段别名映射（Cloze 卡编辑 text/Extra 而非 Front/Back）
  const editable = useMemo<EditableReviewCard>(() => ({
    ankiCardId: card.id,
    front: card.front,
    back: card.back,
    text: card.text,
    tags: card.tags,
    images: card.images,
    templateId: card.template_id ?? null,
    extraFields: { ...(card.fields ?? {}), ...(card.extra_fields ?? {}) },
  }), [card]);
  const previewCard = useMemo(() => restoreLibraryTemplateFields(card, template), [card, template]);
  const isCloze = isClozeReviewCard(editable, previewCard.template_id ? template : null);
  const draftClozeMode = !card.template_id && Boolean(draft?.clozeMode);
  const effectiveIsCloze = isCloze || draftClozeMode;
  const editValues = useMemo(
    () => getReviewCardEditValues(editable, template),
    [editable, template],
  );

  const draftFront = draft?.front?.value ?? editValues.front;
  const draftBack = draft?.back?.value ?? editValues.back;
  const draftTags = draft?.tags?.value ?? card.tags.join(', ');
  const layout = draft && template ? getTemplateEditFields(editable, template) : null;
  const namedFields = layout?.additional ?? [];
  const fieldChanges = Object.fromEntries(Object.entries(draft?.templateFields ?? {}).map(([name, field]) => [name, field.value]));
  const missingFields = hasMissingTemplateFields(namedFields, fieldChanges);
  const fieldConflicts = namedFields.filter(({ name, value }) => {
    const change = draft?.templateFields?.[name];
    return change && change.original !== value && change.value !== value;
  });
  const frontConflict = draft?.front && draft.front.original !== editValues.front && draftFront !== editValues.front;
  const backConflict = draft?.back && draft.back.original !== editValues.back && draftBack !== editValues.back;
  const tagsConflict = draft?.tags && !tagsEqual(draft.tags.original, card.tags) && draftTags !== card.tags.join(', ');
  const conflict = frontConflict || backConflict || tagsConflict || fieldConflicts.length > 0;

  // 来源优先级：语义锚点 / 带时间戳音视频出处 > 制卡来源笔记 / 资料页 > 生成它的聊天会话 > 旧版 chat_session 来源。
  // 统一走 resolveCardSource / resolveCardMediaSource，确保「查看出处」与「▶ mm:ss」都不丢失时间戳。
  const sourceRef = card.sourceRef && typeof card.sourceRef.id === 'string' && card.sourceRef.id ? card.sourceRef : null;
  const legacySessionId = card.sourceType === 'chat_session' && typeof card.sourceId === 'string' && card.sourceId.trim()
    ? card.sourceId.trim() : null;
  const sourceSessionId = sourceRef ? null : (card.sourceSessionId?.trim() || legacySessionId);
  const sourceTexts = useMemo(() => renderBody ? cardMediaSourceTexts(card) : null, [card, renderBody]);
  const sourceTarget = useMemo(() => sourceTexts && resolveCardSource(card, sourceTexts), [card, sourceTexts]);
  const openSource = async (target: NonNullable<typeof sourceTarget>) => {
    try {
      await openCardSourceTarget(target, 'flashcards-library');
    } catch {
      showGlobalNotification('warning', translate('session.sourceFailed'));
    }
  };
  const mediaSource = useMemo(() => sourceTexts && resolveCardMediaSource(card, sourceTexts), [card, sourceTexts]);
  const { primaryLocator, underlyingAnchors } = useMemo(() => {
    if (!sourceTexts) return { primaryLocator: undefined, underlyingAnchors: [] };
    const anchors = resolveCardUnderlyingAnchors(card, sourceTexts, true);
    const primary = sourceTarget?.kind === 'anchor'
      ? anchors.find(anchor => anchor.anchorUri === sourceTarget.anchorUri)
      : undefined;
    return {
      primaryLocator: primary?.locatorLabel,
      underlyingAnchors: anchors.filter(anchor => anchor !== primary).map(anchor => ({
        ...anchor,
        locatorLabel: anchor.locatorLabel || translate('session.sourceKind.' + anchor.kind),
      })),
    };
  }, [card, sourceTexts, sourceTarget, translate]);
  const sourceOrigin = card.extra_fields?._source_origin ?? card.fields?._source_origin ?? null;
  const sourceKey = sourceTarget?.kind === 'anchor'
    ? (sourceTarget.anchorUri.startsWith('ds-anchor://v1/note/') ? 'library.source.note' : 'library.source.resource')
    : sourceRef
      ? (sourceRef.kind === 'note' ? 'library.source.note' : 'library.source.resource')
      : sourceSessionId ? 'library.source.chat'
        : sourceLabelKey(card.sourceType, sourceOrigin) ?? (mediaSource ? 'library.source.resource' : null);
  const showDue = card.enqueued && (renderBody || (!card.suspended && status !== 'new'));
  const relativeDue = showDue && !card.suspended
    ? formatRelativeDue(card.dueMs, locale)
    : null;
  const absoluteDue = showDue ? formatAbsoluteTime(card.dueMs, locale) : null;
  const createdAt = renderBody ? formatCreatedAt(card, locale) : null;
  const canUndo = Boolean(card.latestReview?.undoable && card.stateId);
  const ratingKey = typeof card.latestReview?.rating === 'number'
    ? RATING_LABEL_KEY[card.latestReview.rating]
    : undefined;

  const handleInsertCloze = useCallback(() => {
    const textarea = editFrontRef.current;
    const { nextValue, nextSelectionStart, nextSelectionEnd } = insertClozeDeletion(
      draftFront,
      textarea?.selectionStart,
      textarea?.selectionEnd,
      translate('library.create.clozePlaceholder', { defaultValue: 'Cloze text' }),
    );
    setEditDraft(card.id, {
      ...draft,
      front: { original: draft?.front?.original ?? editValues.front, value: nextValue },
      clozeMode: true,
    });
    requestAnimationFrame(() => {
      const el = editFrontRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextSelectionStart, nextSelectionEnd);
    });
  }, [card.id, draft, draftFront, editValues.front, setEditDraft, translate]);

  const beginEdit = useCallback(() => {
    setEditDraft(card.id, {});
    setEditError(null);
    requestAnimationFrame(() => editFrontRef.current?.focus());
  }, [card.id, setEditDraft]);

  const handleSave = async () => {
    if (!draft || conflict || saving || busy || missingFields || templateLoading) return;
    const nextFront = draftFront.trim();
    const nextBack = draftBack.trim();
    // Cloze 卡：back（Extra）允许为空，但正面必须含有效挖空标记
    if (!nextFront || (!effectiveIsCloze && !nextBack)) {
      setEditError(translate('library.editEmpty'));
      return;
    }
    if (effectiveIsCloze && !hasValidCloze(nextFront)) {
      setEditError(translate('session.invalidClozeEdit'));
      return;
    }
    const patch: AnkiLibraryCardPatch = {};
    if (draftFront !== editValues.front) patch.front = nextFront;
    if (draftBack !== editValues.back) patch.back = nextBack;
    if (draft.tags && draftTags !== card.tags.join(', ')) patch.tags = parseTagsInput(draftTags);
    if (namedFields.some(({ name, value }) => name in fieldChanges && fieldChanges[name] !== value)) {
      patch.templateFields = fieldChanges;
    }
    if (Object.keys(patch).length === 0) {
      setEditDraft(card.id, null);
      return;
    }
    setSubmitting(true);
    setEditError(null);
    try {
      const effectiveTemplate: ReviewEditTemplate | null | undefined =
        draftClozeMode && !isCloze
          ? { fields: template?.fields ?? [], note_type: 'Cloze' }
          : template;
      const ok = await onSaveEdit(card.id, patch, effectiveTemplate);
      if (ok && useFlashcardsLibraryStore.getState().editDrafts.get(card.id) === draft) {
        setEditDraft(card.id, null);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="fc-lib-row-main">
        <div
          className="fc-lib-row-check"
          onClick={(event) => event.stopPropagation()}
          onMouseDown={(event) => {
            // shift 连选时避免拖出文字选区
            if (event.shiftKey) event.preventDefault();
          }}
        >
          <Checkbox
            checked={selected}
            aria-label={translate('library.selectCard')}
            aria-describedby={frontId}
            disabled={busy}
            onClick={(event) => onToggleSelect(card.id, event.shiftKey)}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="wb-fc-row-front" id={frontId}>
            {heading && (
              <>
                <strong className="fc-lib-row-heading"><CardMathText text={heading} inline allowBasicHtml /></strong>
                {' · '}
              </>
            )}
            {front ? <CardMathText text={front} inline allowBasicHtml /> : t('card.untitled')}
          </div>
          <div className="wb-fc-row-back">
            {back ? <CardMathText text={back} inline allowBasicHtml /> : t('card.noBack')}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span
              className="fc-lib-badge"
              data-status={status}
              data-testid={`schedule-state-${card.id}`}
            >
              {translate(STATUS_LABEL_KEY[status])}
            </span>
            {isReviewDue(card) ? (
              <span className="fc-lib-badge" data-status="due">
                {t('library.state.due')}
              </span>
            ) : null}
            {/* 新卡没有「到期时间」可言（入队即可学），不显示「2 小时前」 */}
            {card.enqueued && !card.suspended && status !== 'new' ? (
              relativeDue ? (
                <span title={absoluteDue ?? t('library.dueTime')}>{relativeDue}</span>
              ) : absoluteDue ? (
                <span title={t('library.dueTime')}>
                  {card.isDue ? t('library.dueNow') : absoluteDue}
                </span>
              ) : null
            ) : null}
            {cardMedia.imageCount > 0 ? (
              <span
                className="wb-fc-tag inline-flex items-center gap-0.5 tabular-nums"
                data-testid={`fc-lib-media-images-${card.id}`}
                aria-label={translate('library.media.images', {
                  count: cardMedia.imageCount,
                  defaultValue: cardMedia.imageCount === 1 ? '{{count}} image' : '{{count}} images',
                })}
                title={translate('library.media.images', {
                  count: cardMedia.imageCount,
                  defaultValue: cardMedia.imageCount === 1 ? '{{count}} image' : '{{count}} images',
                })}
              >
                <ImageIcon size={11} aria-hidden="true" />
                <span>{cardMedia.imageCount}</span>
              </span>
            ) : null}
            {cardMedia.audioCount > 0 ? (
              <span
                className="wb-fc-tag inline-flex items-center gap-0.5 tabular-nums"
                data-testid={`fc-lib-media-audio-${card.id}`}
                aria-label={translate('library.media.audio', {
                  count: cardMedia.audioCount,
                  defaultValue: cardMedia.audioCount === 1 ? '{{count}} audio clip' : '{{count}} audio clips',
                })}
                title={translate('library.media.audio', {
                  count: cardMedia.audioCount,
                  defaultValue: cardMedia.audioCount === 1 ? '{{count}} audio clip' : '{{count}} audio clips',
                })}
              >
                <SpeakerHigh size={11} aria-hidden="true" />
                <span>{cardMedia.audioCount}</span>
              </span>
            ) : null}
            {visibleTags.slice(0, 3).map((tag) => (
              <span key={tag} className="wb-fc-tag">{tag}</span>
            ))}
            {visibleTags.length > 3 ? (
              <span className="wb-fc-tag">+{visibleTags.length - 3}</span>
            ) : null}
          </div>
        </div>

        <div className="fc-lib-row-actions" onClick={(event) => event.stopPropagation()}>
          {card.enqueued ? (
            <DsButton
              type="button"
              variant="default"
              size="sm"
              disabled={busy || card.suspended}
              onClick={() => onStartReview(card)}
              aria-label={t('library.startReview')}
              className="fc-lib-primary-action text-xs"
            >
              <Play size={14} weight="fill" />
              <span>{t('library.startReview')}</span>
            </DsButton>
          ) : (
            <DsButton
              type="button"
              variant="default"
              size="sm"
              disabled={busy}
              onClick={() => onEnqueue(card.id)}
              aria-label={t('library.enqueue')}
              className="fc-lib-primary-action text-xs"
            >
              <PlusCircle size={14} />
              <span>{t('library.enqueue')}</span>
            </DsButton>
          )}

          {card.enqueued ? (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              disabled={busy}
              onClick={() => onToggleSuspended(card)}
              className="fc-lib-secondary-action"
              aria-label={card.suspended ? t('library.resume') : t('library.suspend')}
              title={card.suspended ? t('library.resume') : t('library.suspend')}
            >
              {card.suspended ? <Play size={14} /> : <Pause size={14} />}
            </DsButton>
          ) : null}

          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            disabled={busy}
            onClick={() => onRequestDelete(card.id)}
            className="fc-lib-secondary-action"
            aria-label={t('library.delete')}
            aria-describedby={frontId}
            title={t('library.delete')}
          >
            <Trash size={14} />
          </DsButton>

          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => onToggleExpand(card.id)}
            aria-expanded={expanded}
            aria-label={expanded ? translate('library.collapse') : translate('library.expand')}
            title={expanded ? translate('library.collapse') : translate('library.expand')}
          >
            <CaretDown
              size={14}
              style={{
                transform: expanded ? 'rotate(180deg)' : undefined,
                transition: 'transform 160ms ease-out',
              }}
            />
          </DsButton>
        </div>
      </div>

      {confirmingDelete ? (
        <div
          role="alertdialog"
          aria-label={t('library.delete')}
          aria-describedby={`${frontId} ${frontId}-confirm`}
          className="fc-lib-confirm"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !isComposingKeyEvent(event)) {
              event.preventDefault();
              event.stopPropagation();
              onCancelDelete(card.id);
            }
          }}
        >
          <span id={`${frontId}-confirm`} className="fc-lib-confirm-text">{t('library.confirmDelete')}</span>
          <DsButton
            autoFocus
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || deleting}
            onClick={() => onCancelDelete(card.id)}
            className="text-xs"
          >
            {t('common:cancel')}
          </DsButton>
          <DsButton
            type="button"
            variant="danger"
            size="sm"
            disabled={busy || deleting}
            onClick={() => onConfirmDelete(card.id)}
            className="text-xs"
          >
            <Trash size={13} />
            {t('library.delete')}
          </DsButton>
        </div>
      ) : null}

      <div className="fc-lib-expand">
        <div className="fc-lib-expand-inner" aria-hidden={!expanded}>
          {renderBody ? (
          <div className="fc-lib-expand-body" onClick={(event) => event.stopPropagation()}>
            {draft ? (
              <div className="fc-lib-edit">
                <div>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <label className="fc-lib-edit-label !mb-0" htmlFor={`fc-lib-front-${card.id}`}>
                      {layout && layout.front !== 'Front' && !effectiveIsCloze ? layout.front : translate('library.editFront')}
                    </label>
                    {(!card.template_id || isCloze) && <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={saving}
                      onClick={handleInsertCloze}
                      className="min-h-[32px] gap-1 text-xs"
                    >
                      <BracketsCurly size={13} aria-hidden="true" />
                      <span>
                        {translate('library.create.insertCloze', { defaultValue: 'Insert cloze' })}
                        {' '}
                        <code className="font-mono">{`{{c${nextClozeIndex(draftFront)}::...}}`}</code>
                      </span>
                    </DsButton>}
                  </div>
                  <Textarea
                    ref={editFrontRef}
                    id={`fc-lib-front-${card.id}`}
                    value={draftFront}
                    rows={3}
                    disabled={saving}
                    onChange={(event) => setEditDraft(card.id, {
                      ...draft,
                      front: { original: draft.front?.original ?? editValues.front, value: event.target.value },
                    })}
                    className="min-h-[56px] text-base sm:text-sm"
                  />
                </div>
                <div>
                  <label className="fc-lib-edit-label" htmlFor={`fc-lib-back-${card.id}`}>
                    {layout && layout.back !== 'Back' && !effectiveIsCloze ? layout.back : translate('library.editBack')}
                  </label>
                  <Textarea
                    id={`fc-lib-back-${card.id}`}
                    value={draftBack}
                    rows={3}
                    disabled={saving}
                    onChange={(event) => setEditDraft(card.id, {
                      ...draft,
                      back: { original: draft.back?.original ?? editValues.back, value: event.target.value },
                    })}
                    className="min-h-[56px] text-base sm:text-sm"
                  />
                </div>
                <TemplateFieldInputs
                  fields={namedFields}
                  changes={fieldChanges}
                  disabled={saving}
                  onChange={({ name, value: original }, value) => setEditDraft(card.id, {
                    ...draft,
                    templateFields: {
                      ...draft.templateFields,
                      [name]: { original: draft.templateFields?.[name]?.original ?? original, value },
                    },
                  })}
                />
                {missingFields && <p className="text-xs text-muted-foreground">{t('library.create.missingFields')}</p>}
                <div>
                  <label className="fc-lib-edit-label" htmlFor={`fc-lib-tags-${card.id}`}>
                    {translate('library.editTags')}
                  </label>
                  <Input
                    id={`fc-lib-tags-${card.id}`}
                    value={draftTags}
                    disabled={saving}
                    onChange={(event) => setEditDraft(card.id, {
                      ...draft,
                      tags: { original: draft.tags?.original ?? card.tags, value: event.target.value },
                    })}
                    className="h-9 text-base sm:h-8 sm:text-sm"
                  />
                </div>
                {conflict && !saving ? (
                  <div role="alert" className="fc-lib-edit-error">
                    <p>{t('common:vfsErrors.versionConflict')}</p>
                    {frontConflict && <p>{t('library.editFront')} · {editValues.front}</p>}
                    {backConflict && <p>{t('library.editBack')} · {editValues.back}</p>}
                    {fieldConflicts.map(({ name, value }) => <p key={name}>{name} · {value}</p>)}
                    {tagsConflict && <p>{t('library.meta.tags')} · {card.tags.join(', ')}</p>}
                    <DsButton
                      type="button"
                      variant="default"
                      size="sm"
                      disabled={busy}
                      onClick={() => setEditDraft(card.id, {
                        ...draft,
                        front: draft.front && { original: editValues.front, value: draftFront },
                        back: draft.back && { original: editValues.back, value: draftBack },
                        templateFields: {
                          ...draft.templateFields,
                          ...Object.fromEntries(fieldConflicts.map(({ name, value }) =>
                            [name, { original: value, value: fieldChanges[name] }])),
                        },
                        tags: draft.tags && { original: card.tags, value: draftTags },
                      })}
                    >
                      {t('common:confirm')}
                    </DsButton>
                  </div>
                ) : null}
                {editError ? (
                  <p role="alert" className="fc-lib-edit-error">{editError}</p>
                ) : null}
                <div className="fc-lib-expand-actions">
                  <DsButton
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={saving || busy || conflict || missingFields || templateLoading}
                    onClick={() => void handleSave()}
                    className="wb-fcx-cta-primary text-xs"
                  >
                    {translate('library.save')}
                  </DsButton>
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => {
                      setEditDraft(card.id, null);
                      setEditError(null);
                    }}
                    className="text-xs"
                  >
                    {translate('library.cancel')}
                  </DsButton>
                </div>
              </div>
            ) : (
              <>
                {template ? (
                  /* 带模板的卡片：模板化正反面预览（含字段/标签与内嵌媒体），替代纯文本卡面 */
                  <AnkiCardPreviewPanel card={previewCard} template={previewCard.template_id ? template : null} />
                ) : hasEmbeddedMedia ? (
                  /* 带嵌入式图片/音频的导入卡：展开时渲染真实图片与可播放音频 */
                  <div className="fc-lib-paper">
                    <div className="fc-lib-face">
                      <span className="fc-lib-face-label">{t('session.front')}</span>
                      <AnkiTemplateCardFace
                        card={card}
                        template={null}
                        side="front"
                        compact
                        interactiveFrame
                        emptyText={t('card.untitled')}
                      />
                    </div>
                    <div className="fc-lib-face">
                      <span className="fc-lib-face-label">{t('session.back')}</span>
                      <AnkiTemplateCardFace
                        card={card}
                        template={null}
                        side="back"
                        compact
                        interactiveFrame
                        emptyText={t('card.noBack')}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="fc-lib-paper">
                    <div className="fc-lib-face">
                      <span className="fc-lib-face-label">{t('session.front')}</span>
                      {front ? <CardMathText text={front} allowBasicHtml /> : t('card.untitled')}
                    </div>
                    <div className="fc-lib-face">
                      <span className="fc-lib-face-label">{t('session.back')}</span>
                      {back ? <CardMathText text={back} allowBasicHtml /> : t('card.noBack')}
                    </div>
                  </div>
                )}
                <dl className="fc-lib-meta">
                  <div>
                    <dt>{translate('library.meta.status')}</dt>
                    <dd>{translate(STATUS_LABEL_KEY[status])}</dd>
                  </div>
                  {card.enqueued && absoluteDue ? (
                    <div>
                      <dt>{translate('library.meta.due')}</dt>
                      <dd>{relativeDue ? `${relativeDue} · ${absoluteDue}` : absoluteDue}</dd>
                    </div>
                  ) : null}
                  {createdAt ? (
                    <div>
                      <dt>{translate('library.meta.created')}</dt>
                      <dd>{createdAt}</dd>
                    </div>
                  ) : null}
                  {ratingKey ? (
                    <div>
                      <dt>{translate('library.meta.lastReview')}</dt>
                      <dd>{translate(ratingKey)}</dd>
                    </div>
                  ) : null}
                  {sourceKey ? (
                    <div>
                      <dt>{translate('library.meta.source')}</dt>
                      <dd className="flex flex-wrap items-center gap-1.5">
                        {translate(sourceKey)}{sourceRef?.title ? ` · ${sourceRef.title}` : ''}
                        {sourceTarget && (sourceRef || sourceSessionId || sourceTarget.kind === 'anchor') ? (
                          <DsButton
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="!h-auto !min-h-0 !min-w-0 !border-0 !bg-transparent !px-1 !py-0 gap-0.5 text-xs font-normal text-primary hover:underline"
                            onClick={() => void openSource(sourceTarget)}
                          >
                            <ArrowSquareOut size={11} aria-hidden="true" />
                            {translate(sourceKey === 'library.source.note' ? 'session.backToNote' : 'library.viewSource')}
                            {primaryLocator && sourceKey !== 'library.source.note' ? ' · ' + primaryLocator : ''}
                          </DsButton>
                        ) : null}
                        {mediaSource ? (
                          <DsButton
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="!h-auto !min-h-0 !min-w-0 !border-0 !bg-transparent !px-1 !py-0 gap-0.5 text-xs font-normal text-primary hover:underline tabular-nums"
                            aria-label={translate('library.playMediaSource', { time: mediaSource.label })}
                            title={translate('library.playMediaSource', { time: mediaSource.label })}
                            onClick={() => openCardMediaSource(mediaSource.resourceId, mediaSource.seconds)}
                          >
                            <Play size={11} weight="fill" aria-hidden="true" />
                            {mediaSource.label}
                          </DsButton>
                        ) : null}
                        {underlyingAnchors.map((anchor) => (
                          <DsButton
                            key={anchor.anchorUri}
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="!h-auto !min-h-0 !min-w-0 !border-0 !bg-transparent !px-1 !py-0 gap-0.5 text-xs font-normal text-primary hover:underline tabular-nums"
                            aria-label={`${translate('library.viewSource')} ${anchor.locatorLabel}`}
                            title={anchor.locatorLabel}
                            onClick={() => void openSource({
                              kind: 'anchor', anchorUri: anchor.anchorUri, locatorLabel: anchor.locatorLabel,
                            })}
                          >
                            <ArrowSquareOut size={11} aria-hidden="true" />
                            {anchor.locatorLabel}
                          </DsButton>
                        ))}
                      </dd>
                    </div>
                  ) : null}
                  {/* 模板预览面板内部已展示标签，避免重复 */}
                  {!template && visibleTags.length > 0 ? (
                    <div>
                      <dt>{translate('library.meta.tags')}</dt>
                      <dd>{visibleTags.join(', ')}</dd>
                    </div>
                  ) : null}
                </dl>
                <div className="fc-lib-expand-actions">
                  <DsButton
                    type="button"
                    variant="default"
                    size="sm"
                    disabled={busy || templateLoading}
                    onClick={beginEdit}
                    className="text-xs"
                  >
                    <PencilSimple size={13} />
                    {translate('library.edit')}
                  </DsButton>
                  {canUndo ? (
                    <DsButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => onUndoReview(card.id)}
                      className="text-xs"
                    >
                      <ArrowCounterClockwise size={13} />
                      {translate('library.undoReview')}
                    </DsButton>
                  ) : null}
                  {card.enqueued && card.stateId ? (
                    <DsButton
                      type="button"
                      variant={resetArmed ? 'danger' : 'ghost'}
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        if (!resetArmed) {
                          setResetArmed(true);
                          return;
                        }
                        setResetArmed(false);
                        onResetProgress(card.id);
                      }}
                      className="text-xs"
                    >
                      <Eraser size={13} />
                      {resetArmed
                        ? translate('library.resetProgressConfirm')
                        : translate('library.resetProgress')}
                    </DsButton>
                  ) : null}
                </div>
              </>
            )}
          </div>
          ) : null}
        </div>
      </div>
    </>
  );
};

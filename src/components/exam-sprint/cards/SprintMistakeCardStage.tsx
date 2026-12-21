import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp, Check, GitBranch, X } from '@phosphor-icons/react';
import { practiceAnswerText } from '@/components/practice/practiceAnswerText';
import { QuestionSourceImages } from '@/components/question-bank/QuestionImages';
import { QuestionMaterialView } from '@/components/QuestionMaterialView';
import { normalizeQuestionImageRole } from '@/api/questionBankApi';
import { DsButton } from '@/components/ui/DsButton';
import { Textarea } from '@/components/ui/shad/Textarea';
import {
  loadQuestionImageUrls,
  QUESTION_IMAGE_LOAD_ERROR,
} from '@/components/questionImageLoader';
import { cn } from '@/utils/cn';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { parseCompoundSprintItem } from '../compoundCardModel';
import { resolveItemSourceAnchors } from '../sourceAnchorBridge';
import type {
  ResolvedSprintSourceAnchor,
  SprintCompoundMistakeItem,
  SprintMistakeItem,
  SprintMistakeQuestionOption,
} from '../sprintContracts';
import {
  SprintBreadcrumbHeader,
  SprintCompoundEvidenceBlocks,
  SprintMathOrPlainText,
  SprintProvenanceBar,
} from './SprintCompoundChrome';

export interface SprintMistakeCardStageProps {
  item: SprintCompoundMistakeItem;
  revealed: boolean;
  resolvedAnchors?: readonly ResolvedSprintSourceAnchor[];
  selectedOptionKeys: string[];
  scratchpadText: string;
  onSelectOptionKey: (key: string) => void;
  onScratchpadChange: (value: string) => void;
  onReveal: () => void;
  onRevealAnchor?: (anchor: ResolvedSprintSourceAnchor) => void;
}

const MULTI_CHOICE_TYPES = new Set(['multiple_choice', 'indefinite_choice']);

export function isMultiChoiceMistake(item: SprintMistakeItem): boolean {
  return MULTI_CHOICE_TYPES.has(item.questionType);
}

export function normalizeChoiceAnswerToken(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (
    lower === 'true'
    || lower === 't'
    || lower === '\u221a'
    || trimmed === '\u6b63\u786e'
    || trimmed === '\u5bf9'
  ) {
    return 'T';
  }
  if (
    lower === 'false'
    || lower === 'f'
    || lower === '\u00d7'
    || trimmed === '\u9519\u8bef'
    || trimmed === '\u9519'
  ) {
    return 'F';
  }
  const letters = trimmed.toUpperCase().match(/[A-Z]/g);
  if (letters && letters.length > 0) {
    return [...new Set(letters)].sort().join('');
  }
  return trimmed.toUpperCase();
}

export function evaluateMistakeChoiceAnswer(
  item: SprintMistakeItem,
  selectedKeys: readonly string[],
): boolean | null {
  if (!item.answer) return null;
  const canonical = normalizeChoiceAnswerToken(item.answer);
  if (!canonical) return null;
  // An unanswered objective question is a miss. Free responses still use self-assessment.
  if (selectedKeys.length === 0) {
    return item.options?.length || item.questionType === 'true_false' ? false : null;
  }
  const picked = [...new Set(selectedKeys.map((k) => normalizeChoiceAnswerToken(k)).filter(Boolean))]
    .sort()
    .join('');
  return picked.length > 0 ? picked === canonical : null;
}

export const SprintMistakeCardStage: React.FC<SprintMistakeCardStageProps> = ({
  item,
  revealed,
  resolvedAnchors: externalAnchors,
  selectedOptionKeys,
  scratchpadText,
  onSelectOptionKey,
  onScratchpadChange,
  onReveal,
  onRevealAnchor,
}) => {
  const { t } = useTranslation('review');
  const [originalExpanded, setOriginalExpanded] = useState(false);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const legacyItemId = (item as { id?: string }).id;

  useEffect(() => {
    setOriginalExpanded(false);
  }, [item.sprintItemId, item.questionId, legacyItemId]);

  const visibleImages = useMemo(
    () =>
      Array.isArray(item.images)
        ? item.images.filter((img) => {
            const role = normalizeQuestionImageRole(img.role);
            return role !== 'source' && role !== 'answer';
          })
        : [],
    [item.images],
  );
  const answerImages = useMemo(
    () =>
      Array.isArray(item.images)
        ? item.images.filter((img) => normalizeQuestionImageRole(img.role) === 'answer')
        : [],
    [item.images],
  );

  const visibleMaterials = useMemo(
    () => (Array.isArray(item.materials) ? item.materials : []),
    [item.materials],
  );

  useEffect(() => {
    const imagesToLoad = revealed ? [...visibleImages, ...answerImages] : visibleImages;
    if (imagesToLoad.length === 0) {
      setImageUrls({});
      return undefined;
    }
    let cancelled = false;
    const directUrls: Record<string, string> = {};
    const toFetch = imagesToLoad.filter((img) => {
      if (/^(?:data:image\/|https?:\/\/|blob:)/i.test(img.id)) {
        directUrls[img.id] = img.id;
        return false;
      }
      return true;
    });
    if (Object.keys(directUrls).length > 0) {
      setImageUrls(directUrls);
    }
    if (toFetch.length === 0) return undefined;
    void loadQuestionImageUrls(toFetch).then((loaded) => {
      if (!cancelled) {
        setImageUrls({ ...directUrls, ...loaded });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [answerImages, revealed, visibleImages]);

  const anchors = useMemo(
    () => externalAnchors ?? resolveItemSourceAnchors(item),
    [externalAnchors, item],
  );
  const compound = useMemo(
    () => parseCompoundSprintItem(item, anchors),
    [anchors, item],
  );

  const effectiveOptions = useMemo<SprintMistakeQuestionOption[]>(() => {
    if (Array.isArray(item.options) && item.options.length > 0) {
      return item.options;
    }
    if (item.questionType === 'true_false') {
      return [
        { key: 'T', content: t('structured.trueLabel') },
        { key: 'F', content: t('structured.falseLabel') },
      ];
    }
    return [];
  }, [item.options, item.questionType, t]);

  const canonicalToken = useMemo(() => normalizeChoiceAnswerToken(item.answer), [item.answer]);
  const objectiveMatched = useMemo(
    () => (effectiveOptions.length > 0 ? evaluateMistakeChoiceAnswer(item, selectedOptionKeys) : null),
    [effectiveOptions.length, item, selectedOptionKeys],
  );

  const questionTypeLabel = t(`questionType.${item.questionType}`, {
    defaultValue: item.questionType,
  });

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4" data-testid="sprint-mistake-stage">
      <div className="rounded-xl border border-border/35 bg-card p-5">
        {compound.hasBreadcrumb ? (
          <SprintBreadcrumbHeader
            originKind={compound.originKind}
            crumbs={compound.breadcrumbCrumbs}
            anchorCount={anchors.length}
          />
        ) : null}

        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-border/35 pb-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {item.examName ? (
              <span className="max-w-[240px] truncate font-medium text-foreground">
                {item.examName}
              </span>
            ) : null}
            <span className="rounded border border-border/35 bg-muted/40 px-2 py-0.5 text-2xs">
              {questionTypeLabel}
            </span>
          </div>

          {item.isVariant ? (
            <span
              data-testid="sprint-variant-badge"
              className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/[0.08] px-2 py-0.5 text-xs font-medium text-primary"
            >
              <GitBranch size={12} weight="bold" aria-hidden="true" />
              <span>{t('examSprint.player.variantBadge')}</span>
            </span>
          ) : null}
        </div>

        {visibleMaterials.length > 0 ? (
          <div className="mb-4" data-testid="sprint-mistake-materials">
            <QuestionMaterialView materials={visibleMaterials} mode="view" compact canRevealAnswer={revealed} />
          </div>
        ) : null}

        <SprintMathOrPlainText text={item.content} className="text-base" />

        {visibleImages.length > 0 ? (
          <div className="mt-3 flex flex-col gap-2" data-testid="sprint-mistake-images">
            {visibleImages.map((image) => {
              const src = imageUrls[image.id];
              if (src && src !== QUESTION_IMAGE_LOAD_ERROR) {
                return (
                  <div
                    key={image.id}
                    className="overflow-hidden rounded-lg border border-border/35 bg-background/60 p-1.5"
                  >
                    <img
                      src={src}
                      alt={image.name || image.id}
                      data-testid="sprint-mistake-image"
                      className="block max-h-72 max-w-full rounded object-contain"
                    />
                  </div>
                );
              }
              if (src === QUESTION_IMAGE_LOAD_ERROR) {
                return (
                  <div
                    key={image.id}
                    data-testid="sprint-mistake-image-error"
                    className="rounded-lg border border-border/35 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                  >
                    {t('examSprint.player.imageLoadFailed', { defaultValue: '题图加载失败' })}
                  </div>
                );
              }
              return (
                <div
                  key={image.id}
                  aria-hidden="true"
                  className="h-24 w-full animate-pulse rounded-lg border border-border/35 bg-muted/30 motion-reduce:animate-none"
                />
              );
            })}
          </div>
        ) : null}

        <QuestionSourceImages key={item.sprintItemId} images={item.images ?? []} />

        {effectiveOptions.length > 0 ? (
          <div className="mt-4 flex flex-col gap-2" role="group" aria-label={t('card.question')}>
            {effectiveOptions.map((option, index) => {
              const normalizedOptionKey = normalizeChoiceAnswerToken(option.key) || option.key;
              const isSelected = selectedOptionKeys.includes(option.key);
              const isCorrectOption =
                revealed && canonicalToken.length > 0 && canonicalToken.includes(normalizedOptionKey);
              const isWrongSelection = revealed && isSelected && objectiveMatched === false && !isCorrectOption;

              return (
                <DsButton
                  key={`${option.key}-${index}`}
                  type="button"
                  variant="ghost"
                  disabled={revealed}
                  data-testid={`sprint-option-${option.key}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectOptionKey(option.key)}
                  className={cn(
                    '!h-auto flex min-h-[44px] w-full items-start !justify-start gap-3 !whitespace-normal rounded-lg border px-3.5 py-2.5 text-left text-sm font-normal transition-all duration-150 ease-standard active:scale-[0.985] active:opacity-90 disabled:!cursor-default disabled:!opacity-100 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:active:scale-100',
                    !revealed && !isSelected && 'border-border/35 bg-background/50 hover:bg-muted/50',
                    isSelected && (!revealed || objectiveMatched === null) && 'border-primary/50 bg-primary/[0.08] text-foreground',
                    isCorrectOption && 'border-success/40 bg-success/10 text-foreground',
                    isWrongSelection && 'border-destructive/40 bg-destructive/10 text-foreground',
                    revealed && !isCorrectOption && !isSelected && 'border-border/35',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border font-mono text-xs tabular-nums',
                      isCorrectOption
                        ? 'border-success/50 bg-success/15 text-success'
                        : isWrongSelection
                          ? 'border-destructive/50 bg-destructive/15 text-destructive'
                          : isSelected
                            ? 'border-primary/50 bg-primary/15 text-primary'
                            : 'border-border/35 bg-muted/40 text-muted-foreground',
                    )}
                  >
                    {option.key}
                  </span>
                  <div className="min-w-0 flex-1">
                    <SprintMathOrPlainText text={option.content} className="text-sm" />
                  </div>
                  {revealed && isCorrectOption ? (
                    <Check
                      size={16}
                      weight="bold"
                      className="mt-0.5 shrink-0 text-success"
                      aria-hidden="true"
                    />
                  ) : revealed && isWrongSelection ? (
                    <X
                      size={16}
                      weight="bold"
                      className="mt-0.5 shrink-0 text-destructive"
                      aria-hidden="true"
                    />
                  ) : null}
                </DsButton>
              );
            })}
          </div>
        ) : !revealed ? (
          <div className="mt-4 space-y-1.5">
            <label
              htmlFor="sprint-mistake-scratchpad"
              className="block text-xs font-medium text-muted-foreground"
            >
              {t('examSprint.player.scratchpadLabel')}
            </label>
            <Textarea
              id="sprint-mistake-scratchpad"
              data-testid="sprint-mistake-scratchpad"
              rows={3}
              value={scratchpadText}
              onChange={(event) => onScratchpadChange(event.target.value)}
              onFocus={(event) => {
                if (typeof event.currentTarget.scrollIntoView === 'function') {
                  event.currentTarget.scrollIntoView({ block: 'nearest' });
                }
              }}
              onKeyDown={(event) => {
                if (isComposingKeyEvent(event)) return;
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  onReveal();
                }
              }}
              placeholder={t('examSprint.player.scratchpadPlaceholder')}
              className="w-full resize-y rounded-lg border border-border/35 bg-background/70 px-3 py-2 text-lg sm:text-sm [@media(pointer:coarse)]:text-lg text-foreground placeholder:text-muted-foreground/70"
            />
          </div>
        ) : null}

        {revealed ? (
          <div className="mt-4 space-y-3 border-t border-border/35 pt-4 animate-chat-rise-in motion-reduce:animate-none">
            {objectiveMatched !== null ? (
              <div
                data-testid="sprint-mistake-feedback"
                className={cn(
                  'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium',
                  objectiveMatched
                    ? 'border-success/25 bg-success/10 text-success'
                    : 'border-destructive/25 bg-destructive/10 text-destructive',
                )}
              >
                {objectiveMatched ? (
                  <Check size={14} weight="bold" className="shrink-0" aria-hidden="true" />
                ) : (
                  <X size={14} weight="bold" className="shrink-0" aria-hidden="true" />
                )}
                <span>
                  {selectedOptionKeys.length === 0
                    ? t('examSprint.player.suggestedUnanswered')
                    : objectiveMatched
                    ? t('examSprint.player.suggestedGood')
                    : t('examSprint.player.suggestedAgain')}
                </span>
              </div>
            ) : null}

            {(item.answer || answerImages.length > 0) ? (
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">
                  {t('examSprint.player.canonicalAnswer')}
                </div>
                {item.answer ? (
                  <div className="font-mono text-sm font-semibold tabular-nums text-foreground">
                    <SprintMathOrPlainText
                      text={item.questionType === 'fill_blank'
                        ? practiceAnswerText({ questionType: 'fill_blank' }, item.answer)
                        : item.answer}
                      className="whitespace-pre-wrap font-sans"
                    />
                  </div>
                ) : null}
                {answerImages.length > 0 ? (
                  <div className="mt-2 flex flex-col gap-2" data-testid="sprint-mistake-answer-images">
                    {answerImages.map((image) => {
                      const src = imageUrls[image.id];
                      if (src && src !== QUESTION_IMAGE_LOAD_ERROR) {
                        return (
                          <div
                            key={image.id}
                            className="overflow-hidden rounded-lg border border-border/35 bg-background/60 p-1.5"
                          >
                            <img
                              src={src}
                              alt={image.name || image.id}
                              className="block max-h-72 max-w-full rounded object-contain"
                            />
                          </div>
                        );
                      }
                      if (src === QUESTION_IMAGE_LOAD_ERROR) {
                        return (
                          <div
                            key={image.id}
                            className="rounded-lg border border-border/35 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                          >
                            {t('examSprint.player.imageLoadFailed', { defaultValue: '题图加载失败' })}
                          </div>
                        );
                      }
                      return null;
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            {item.explanation ? (
              <div className="space-y-1">
                <div className="text-xs font-medium text-muted-foreground">
                  {t('examSprint.player.explanation')}
                </div>
                <SprintMathOrPlainText
                  text={item.explanation}
                  className="text-sm text-muted-foreground"
                />
              </div>
            ) : null}

            <SprintCompoundEvidenceBlocks
              personalNote={compound.personalNote}
              excerpts={compound.excerpts}
              childBullets={compound.childBullets}
              onRevealAnchor={onRevealAnchor}
            />

            {item.isVariant && item.originalPromptPreview ? (
              <div className="border-t border-border/35 pt-2">
                <DsButton
                  type="button"
                  variant="ghost"
                  data-testid="sprint-compare-original"
                  aria-expanded={originalExpanded}
                  onClick={() => setOriginalExpanded((prev) => !prev)}
                  className="!h-auto flex min-h-[40px] w-full items-center justify-between gap-2 px-1 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-transparent hover:text-foreground"
                >
                  <span>{t('examSprint.player.compareOriginal')}</span>
                  {originalExpanded ? (
                    <CaretUp size={14} aria-hidden="true" />
                  ) : (
                    <CaretDown size={14} aria-hidden="true" />
                  )}
                </DsButton>
                {originalExpanded ? (
                  <div className="mt-1.5 space-y-2 border-l-2 border-border/60 pl-3 text-xs text-muted-foreground animate-chat-fade-in motion-reduce:animate-none">
                    <SprintMathOrPlainText text={item.originalPromptPreview} className="text-xs" />
                    {item.originalAnswerPreview ? (
                      <div className="pt-1 font-mono tabular-nums text-foreground">
                        {t('examSprint.player.originalAnswerLabel')}: {item.originalAnswerPreview}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {onRevealAnchor ? (
        <SprintProvenanceBar
          anchors={anchors}
          revealed={revealed}
          primaryButtonTestId="sprint-mistake-reveal-source"
          onRevealAnchor={onRevealAnchor}
        />
      ) : null}
    </div>
  );
};

export default SprintMistakeCardStage;

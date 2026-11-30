import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { AnkiTemplateCardFace, OcclusionCardStage } from '@/components/anki/AnkiTemplateCardFace';
import {
  normalizeOcclusionSpec,
  parseOcclusionSpec,
  type OcclusionSpec,
} from '@/components/anki/utils/imageOcclusion';
import type { AnkiCard } from '@/types';
import { cn } from '@/utils/cn';
import { parseCompoundSprintItem, resolveSprintImageSrc } from '../compoundCardModel';
import { resolveItemSourceAnchors } from '../sourceAnchorBridge';
import type {
  ResolvedSprintSourceAnchor,
  SprintCompoundFsrsCardItem,
} from '../sprintContracts';
import {
  SprintBreadcrumbHeader,
  SprintCompoundEvidenceBlocks,
  SprintMathOrPlainText,
  SprintProvenanceBar,
} from './SprintCompoundChrome';

export interface SprintFsrsCardStageProps {
  item: SprintCompoundFsrsCardItem;
  revealed: boolean;
  resolvedAnchors?: readonly ResolvedSprintSourceAnchor[];
  onReveal: () => void;
  onRevealAnchor?: (anchor: ResolvedSprintSourceAnchor) => void;
}

interface ClozeToken {
  kind: 'text' | 'cloze';
  text: string;
  hint: string | null;
}

const CLOZE_TOKEN_RE = /\{\{c\d+::([\s\S]*?)(?:::([\s\S]*?))?\}\}/gi;
const HTML_TAG_RE = /<\/?[a-z][\s\S]*?>/i;

function countUnescapedSingleDollars(input: string): number {
  let count = 0;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '$') {
      if (input[i + 1] === '$') {
        i += 1;
        continue;
      }
      count += 1;
    }
  }
  return count;
}

function normalizeClozeMathTokens(tokens: ClozeToken[]): ClozeToken[] {
  let inInlineDollar = false;
  return tokens.map((token) => {
    if (token.kind === 'text') {
      let text = token.text;
      if (inInlineDollar) {
        const leadingCloseIdx = text.search(/(?<!\\)\$(?!\$)/);
        if (leadingCloseIdx >= 0) {
          const beforeClose = text.slice(0, leadingCloseIdx).trim();
          const afterClose = text.slice(leadingCloseIdx + 1);
          text = beforeClose.length > 0 ? `$${beforeClose}$${afterClose}` : afterClose;
          inInlineDollar = false;
        }
      }
      if (countUnescapedSingleDollars(text) % 2 === 1) {
        const lastDollar = text.lastIndexOf('$');
        const prefixBeforeDollar = text.slice(0, lastDollar);
        const tailAfterDollar = text.slice(lastDollar + 1).trim();
        text = tailAfterDollar.length > 0 ? `${prefixBeforeDollar}$${tailAfterDollar}$` : prefixBeforeDollar;
        inInlineDollar = true;
      }
      return { ...token, text };
    }
    if (inInlineDollar) {
      const inner = token.text.trim();
      const alreadyDelimited =
        (inner.startsWith('$') && inner.endsWith('$'))
        || (inner.startsWith('\\(') && inner.endsWith('\\)'))
        || (inner.startsWith('\\[') && inner.endsWith('\\]'));
      return {
        ...token,
        text: alreadyDelimited || inner.length === 0 ? token.text : `$${token.text}$`,
      };
    }
    return token;
  });
}

function parsePlainClozeTokens(source: string): ClozeToken[] | null {
  if (!CLOZE_TOKEN_RE.test(source)) return null;
  CLOZE_TOKEN_RE.lastIndex = 0;
  const tokens: ClozeToken[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null = CLOZE_TOKEN_RE.exec(source);
  while (match !== null) {
    if (match.index > cursor) {
      tokens.push({
        kind: 'text',
        text: source.slice(cursor, match.index),
        hint: null,
      });
    }
    tokens.push({
      kind: 'cloze',
      text: match[1] ?? '',
      hint: match[2]?.trim() ? match[2].trim() : null,
    });
    cursor = match.index + match[0].length;
    match = CLOZE_TOKEN_RE.exec(source);
  }
  if (cursor < source.length) {
    tokens.push({
      kind: 'text',
      text: source.slice(cursor),
      hint: null,
    });
  }
  return tokens.length > 0 ? normalizeClozeMathTokens(tokens) : null;
}

export function parseSprintOcclusionData(fields: Record<string, string>): OcclusionSpec | null {
  const fromStandard = parseOcclusionSpec(fields);
  if (fromStandard) return fromStandard;

  const jsonCandidates = [fields.ImageOcclusion, fields.OcclusionMasks];
  for (const raw of jsonCandidates) {
    if (!raw || !raw.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      const spec = normalizeOcclusionSpec(parsed);
      if (spec) return spec;
    } catch {
      // Try next candidate field.
    }
  }

  if (fields.Image && fields.Masks) {
    try {
      const boxes: unknown = JSON.parse(fields.Masks);
      const spec = normalizeOcclusionSpec({
        imageRef: fields.Image,
        boxes,
      });
      if (spec) return spec;
    } catch {
      return null;
    }
  }

  return null;
}

const INTERNAL_TECHNICAL_TAGS = new Set([
  'mindmap-card',
  'mindmap_card',
  'auto-generated',
  'fsrs-internal',
]);

/** 过滤面向系统的内部技术标签，避免把 `mindmap-card` 等裸露给学生 */
export function filterLearnerVisibleConceptTags(tags: readonly string[]): string[] {
  return tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0 && !tag.startsWith('_') && !INTERNAL_TECHNICAL_TAGS.has(tag.toLowerCase()));
}

function toAnkiCardModel(item: SprintCompoundFsrsCardItem, visibleTags: string[]): AnkiCard {
  return {
    id: item.ankiCardId,
    front: item.front,
    back: item.back,
    text: item.fields.Text ?? item.front,
    fields: item.fields,
    extra_fields: item.fields,
    template_id: item.templateId ?? undefined,
    tags: visibleTags,
    images: [],
  };
}

export const SprintFsrsCardStage: React.FC<SprintFsrsCardStageProps> = ({
  item,
  revealed,
  resolvedAnchors: externalAnchors,
  onReveal,
  onRevealAnchor,
}) => {
  const { t } = useTranslation('review');

  const anchors = useMemo(
    () => externalAnchors ?? resolveItemSourceAnchors(item),
    [externalAnchors, item],
  );
  const compound = useMemo(
    () => parseCompoundSprintItem(item, anchors),
    [anchors, item],
  );

  const occlusionSpec = useMemo(
    () => (item.cardFormat === 'image_occlusion' ? parseSprintOcclusionData(item.fields) : null),
    [item.cardFormat, item.fields],
  );
  const occlusionImageSrc = useMemo(
    () => (occlusionSpec ? resolveSprintImageSrc(occlusionSpec.imageRef) : null),
    [occlusionSpec],
  );
  const canRenderOcclusion = occlusionSpec && (occlusionImageSrc || /^vfs:\/\/[^\s]+$/i.test(occlusionSpec.imageRef));

  const clozeSource = compound.displayClozeSource;
  const plainClozeTokens = useMemo(() => {
    if (HTML_TAG_RE.test(clozeSource)) return null;
    return parsePlainClozeTokens(clozeSource);
  }, [clozeSource]);

  const usesHtmlFace = useMemo(
    () =>
      occlusionSpec === null
      && plainClozeTokens === null
      && (Boolean(item.templateId) || HTML_TAG_RE.test(item.front) || HTML_TAG_RE.test(item.back)),
    [item.back, item.front, item.templateId, occlusionSpec, plainClozeTokens],
  );

  const visibleConceptTags = useMemo(
    () => filterLearnerVisibleConceptTags(item.triage.conceptTags),
    [item.triage.conceptTags],
  );
  const ankiCard = useMemo(
    () => toAnkiCardModel(item, visibleConceptTags),
    [item, visibleConceptTags],
  );
  const rawClozeSource = item.fields.Text || item.front;
  const hasDistinctClozeProse =
    compound.proseBlocks.length > 0
    && compound.proseBlocks.join('\n').trim() !== rawClozeSource.trim()
    && compound.proseBlocks.join('\n').trim() !== clozeSource.trim();

  const hasStructuredEvidence =
    Boolean(compound.personalNote)
    || compound.excerpts.length > 0
    || compound.childBullets.length > 0;

  const trailingMeta =
    visibleConceptTags.length > 0
      ? visibleConceptTags.slice(0, 2).join(' · ')
      : item.deckName;

  return (
    <div
      className="mx-auto flex w-full max-w-2xl flex-col gap-4"
      data-testid="sprint-fsrs-stage"
      data-card-format={item.cardFormat}
    >
      <div
        onClick={!revealed ? onReveal : undefined}
        className={cn(
          'rounded-xl border bg-card p-5 transition-[border-color,background-color,transform] duration-150 ease-standard motion-reduce:transition-none',
          !revealed && 'cursor-pointer border-border/35 hover:border-border/60 hover:bg-card/90 active:scale-[0.996] motion-reduce:active:scale-100',
          revealed && 'border-primary/25',
        )}
      >
        {compound.hasBreadcrumb ? (
          <SprintBreadcrumbHeader
            originKind={compound.originKind}
            crumbs={compound.breadcrumbCrumbs}
            anchorCount={anchors.length}
            trailingMeta={trailingMeta}
          />
        ) : item.deckName ? (
          <div className="mb-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate">{item.deckName}</span>
            {visibleConceptTags.length > 0 ? (
              <span className="truncate font-mono text-2xs tabular-nums text-muted-foreground">
                {visibleConceptTags.slice(0, 2).join(' · ')}
              </span>
            ) : null}
          </div>
        ) : null}

        {canRenderOcclusion ? (
          <div className="space-y-3">
            {compound.displayFront && !compound.displayFront.includes('data-occlusion') ? (
              <SprintMathOrPlainText text={compound.displayFront} className="text-sm font-medium" />
            ) : null}
            <OcclusionCardStage
              key={item.ankiCardId}
              spec={occlusionSpec}
              imageSrc={occlusionImageSrc}
              side={revealed ? 'back' : 'front'}
              mode={item.fields._occlusion_mode === 'hide-all' ? 'hide-all' : 'hide-one'}
              targetClozeIndex={Number(item.fields._occlusion_target) || 1}
            />
            {revealed && (compound.proseBlocks.length > 0 || hasStructuredEvidence) ? (
              <div className="space-y-3 border-t border-border/35 pt-3 text-sm animate-chat-rise-in motion-reduce:animate-none">
                {compound.proseBlocks.map((block, idx) => (
                  <SprintMathOrPlainText key={idx} text={block} />
                ))}
                <SprintCompoundEvidenceBlocks
                  personalNote={compound.personalNote}
                  excerpts={compound.excerpts}
                  childBullets={compound.childBullets}
                  onRevealAnchor={onRevealAnchor}
                />
              </div>
            ) : null}
          </div>
        ) : plainClozeTokens ? (
          <div className="space-y-4">
            <div className="whitespace-pre-wrap break-words text-base leading-relaxed text-foreground">
              {plainClozeTokens.map((token, idx) => {
                if (token.kind === 'text') {
                  if (!token.text) return null;
                  return <SprintMathOrPlainText key={idx} text={token.text} inline />;
                }
                if (!revealed) {
                  return (
                    <span
                      key={idx}
                      data-testid="sprint-cloze-masked"
                      className="mx-0.5 inline-flex items-center rounded border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-sm text-primary"
                    >
                      {token.hint ? (
                        <SprintMathOrPlainText text={`[${token.hint}]`} inline />
                      ) : (
                        '[ ... ]'
                      )}
                    </span>
                  );
                }
                return (
                  <span
                    key={idx}
                    data-testid="sprint-cloze-revealed"
                    className="mx-0.5 inline-flex items-center rounded border border-primary/30 bg-primary/[0.12] px-1.5 py-0.5 font-medium text-primary animate-chat-fade-in motion-reduce:animate-none"
                  >
                    <SprintMathOrPlainText text={token.text} inline />
                  </span>
                );
              })}
            </div>
            {revealed && (hasDistinctClozeProse || hasStructuredEvidence) ? (
              <div className="space-y-3 border-t border-border/35 pt-3 text-sm text-muted-foreground animate-chat-rise-in motion-reduce:animate-none">
                {hasDistinctClozeProse
                  ? compound.proseBlocks.map((block, idx) => (
                      <SprintMathOrPlainText key={idx} text={block} />
                    ))
                  : null}
                <SprintCompoundEvidenceBlocks
                  personalNote={compound.personalNote}
                  excerpts={compound.excerpts}
                  childBullets={compound.childBullets}
                  onRevealAnchor={onRevealAnchor}
                />
              </div>
            ) : null}
          </div>
        ) : usesHtmlFace ? (
          <div className="space-y-4">
            <AnkiTemplateCardFace
              card={ankiCard}
              side={revealed ? 'back' : 'front'}
              compact={false}
              showRenderIssues={false}
            />
            {revealed && hasStructuredEvidence ? (
              <div className="border-t border-border/35 pt-3 animate-chat-rise-in motion-reduce:animate-none">
                <SprintCompoundEvidenceBlocks
                  personalNote={compound.personalNote}
                  excerpts={compound.excerpts}
                  childBullets={compound.childBullets}
                  onRevealAnchor={onRevealAnchor}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            <SprintMathOrPlainText text={compound.displayFront} className="text-base font-medium" />
            {revealed ? (
              <div className="space-y-3.5 border-t border-border/35 pt-4 animate-chat-rise-in motion-reduce:animate-none">
                {compound.proseBlocks.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('card.answer')}
                    </div>
                    {compound.proseBlocks.map((block, idx) => (
                      <SprintMathOrPlainText key={idx} text={block} className="text-sm" />
                    ))}
                  </div>
                ) : null}
                <SprintCompoundEvidenceBlocks
                  personalNote={compound.personalNote}
                  excerpts={compound.excerpts}
                  childBullets={compound.childBullets}
                  onRevealAnchor={onRevealAnchor}
                />
              </div>
            ) : null}
          </div>
        )}
      </div>

      {onRevealAnchor ? (
        <SprintProvenanceBar
          anchors={anchors}
          revealed={revealed}
          primaryButtonTestId="sprint-fsrs-reveal-source"
          onRevealAnchor={onRevealAnchor}
        />
      ) : null}
    </div>
  );
};

export default SprintFsrsCardStage;

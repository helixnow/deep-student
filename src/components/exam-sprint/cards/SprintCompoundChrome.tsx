import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, ArrowUUpLeft, CaretRight } from '@phosphor-icons/react';
import { renderCardFaceLatexHtml } from '@/components/anki/utils/cardFaceLatex';
import { DsButton } from '@/components/ui/DsButton';
import { ReviewSourceRow, reviewSourceLinkClass } from '@/components/review/ReviewSourceRow';
import { cn } from '@/utils/cn';
import type { NormalizedCompoundExcerpt } from '../compoundCardModel';
import { distinguishReviewLabels } from '@/platform/navigation/reviewAnchorLabels';
import { formatProvenancePillLabel } from '../sourceAnchorBridge';
import {
  type ResolvedSprintSourceAnchor,
  type SemanticAnchorKind,
} from '../sprintContracts';

export const SprintMathOrPlainText: React.FC<{
  text: string;
  className?: string;
  inline?: boolean;
}> = ({ text, className, inline = false }) => {
  const latexHtml = useMemo(() => renderCardFaceLatexHtml(text), [text]);
  if (latexHtml) {
    if (inline) {
      return (
        <span
          className={cn('inline break-words', className)}
          dangerouslySetInnerHTML={{ __html: latexHtml }}
        />
      );
    }
    return (
      <div
        className={cn('prose prose-sm dark:prose-invert max-w-none break-words', className)}
        dangerouslySetInnerHTML={{ __html: latexHtml }}
      />
    );
  }
  if (inline) {
    return (
      <span className={cn('whitespace-pre-wrap break-words', className)}>
        {text}
      </span>
    );
  }
  return (
    <div className={cn('whitespace-pre-wrap break-words leading-relaxed text-foreground', className)}>
      {text}
    </div>
  );
};

export interface SprintBreadcrumbHeaderProps {
  originKind: SemanticAnchorKind;
  crumbs: readonly string[];
  anchorCount: number;
  trailingMeta?: string | null;
  navTestId?: string;
  ariaLabel?: string;
}

export const SprintBreadcrumbHeader: React.FC<SprintBreadcrumbHeaderProps> = ({
  originKind,
  crumbs,
  anchorCount,
  trailingMeta = null,
  navTestId,
  ariaLabel,
}) => {
  const { t } = useTranslation('review');
  const originLabel = t(`examSprint.player.sourceKind.${originKind}`);

  return (
    <div
      data-testid="sprint-card-breadcrumb"
      data-origin-kind={originKind}
      className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-border/35 pb-3 text-xs text-muted-foreground"
    >
      <nav
        aria-label={ariaLabel ?? originLabel}
        data-testid={navTestId}
        className="flex min-w-0 flex-wrap items-center gap-1.5"
      >
        <span className="inline-flex shrink-0 items-center font-medium text-foreground/85">
          <span>{originLabel}</span>
        </span>

        {crumbs.map((crumb, index) => (
          <React.Fragment key={`${crumb}-${index}`}>
            <CaretRight size={11} className="shrink-0 text-muted-foreground/60" aria-hidden="true" />
            <span className="max-w-[220px] truncate text-muted-foreground">{crumb}</span>
          </React.Fragment>
        ))}
      </nav>

      {anchorCount > 1 ? (
        <span
          data-testid="sprint-breadcrumb-source-count"
          className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground"
        >
          {t('examSprint.player.provenance.multiCount', { count: anchorCount })}
        </span>
      ) : trailingMeta ? (
        <span className="max-w-[200px] truncate font-mono text-2xs tabular-nums text-muted-foreground">
          {trailingMeta}
        </span>
      ) : null}
    </div>
  );
};

export interface SprintCompoundEvidenceBlocksProps {
  personalNote?: string | null;
  excerpts: readonly NormalizedCompoundExcerpt[];
  childBullets: readonly string[];
  onRevealAnchor?: (anchor: ResolvedSprintSourceAnchor) => void;
}

export const SprintCompoundEvidenceBlocks: React.FC<SprintCompoundEvidenceBlocksProps> = ({
  personalNote,
  excerpts,
  childBullets,
  onRevealAnchor,
}) => {
  const { t } = useTranslation('review');

  if (!personalNote && excerpts.length === 0 && childBullets.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3.5" data-testid="sprint-compound-back-evidence">
      {personalNote ? (
        <div className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">
            {t('examSprint.player.personalNote')}
          </div>
          <SprintMathOrPlainText text={personalNote} className="text-sm" />
        </div>
      ) : null}

      {excerpts.length > 0 ? (
        <div className="space-y-2" data-testid="sprint-compound-excerpts">
          <div className="text-xs font-medium text-muted-foreground">
            {t('examSprint.player.evidenceExcerpts')}
          </div>
          <div className="flex flex-col gap-2">
            {excerpts.map((excerpt) => {
              const pillLabel = excerpt.anchor
                ? formatProvenancePillLabel(excerpt.anchor, t)
                : null;

              const target = excerpt.anchor;
              const sourceLink = target && pillLabel && onRevealAnchor ? (
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn(reviewSourceLinkClass, '!h-auto min-h-7 max-w-[45%] whitespace-normal break-all font-mono')}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRevealAnchor(target);
                  }}
                >
                  {pillLabel}
                </DsButton>
              ) : null;

              if (excerpt.imageSrc) {
                return (
                  <div
                    key={excerpt.id}
                    data-testid="sprint-excerpt-block"
                    data-excerpt-kind="image"
                    className="space-y-2 border-l-2 border-border/60 pl-3 py-1"
                  >
                    <img
                      src={excerpt.imageSrc}
                      alt={excerpt.text ?? excerpt.sourceLabel ?? excerpt.id}
                      data-testid="sprint-excerpt-image"
                      className="block max-h-56 w-full rounded-md object-contain"
                    />
                    {excerpt.text || excerpt.latex || pillLabel ? (
                      <div className="flex items-start justify-between gap-2 text-xs">
                        <div className="min-w-0 flex-1 space-y-1">
                          {excerpt.text ? (
                            <SprintMathOrPlainText
                              text={excerpt.text}
                              className="text-xs text-muted-foreground"
                            />
                          ) : null}
                          {excerpt.latex ? (
                            <SprintMathOrPlainText
                              text={`$$${excerpt.latex}$$`}
                              className="text-xs"
                            />
                          ) : null}
                        </div>
                        {sourceLink}
                      </div>
                    ) : null}
                  </div>
                );
              }

              return (
                <div
                  key={excerpt.id}
                  data-testid="sprint-excerpt-block"
                  data-excerpt-kind={excerpt.kind}
                  className="flex items-start justify-between gap-2.5 border-l-2 border-border/60 pl-3 py-1"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    {excerpt.text ? (
                      <SprintMathOrPlainText
                        text={excerpt.text}
                        className="text-xs text-foreground/90"
                      />
                    ) : null}
                    {excerpt.latex ? (
                      <SprintMathOrPlainText text={`$$${excerpt.latex}$$`} className="text-xs" />
                    ) : null}
                  </div>

                  {sourceLink}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {childBullets.length > 0 ? (
        <div className="space-y-1.5" data-testid="sprint-compound-bullets">
          <div className="text-xs font-medium text-muted-foreground">
            {t('examSprint.player.childSummaries')}
          </div>
          <ul className="list-disc space-y-1.5 pl-4 text-sm text-foreground marker:text-muted-foreground/60">
            {childBullets.map((bullet, idx) => (
              <li
                key={`${idx}-${bullet.slice(0, 24)}`}
                data-testid="sprint-child-bullet"
                className="min-w-0"
              >
                <SprintMathOrPlainText text={bullet} className="text-sm" />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
};

export interface SprintProvenanceBarProps {
  anchors: readonly ResolvedSprintSourceAnchor[];
  revealed: boolean;
  primaryButtonTestId: string;
  accentPrimary?: boolean;
  leadingLabel?: string | null;
  onRevealAnchor: (anchor: ResolvedSprintSourceAnchor) => void;
}

export const SprintProvenanceBar: React.FC<SprintProvenanceBarProps> = ({
  anchors,
  revealed,
  primaryButtonTestId,
  accentPrimary = false,
  leadingLabel = null,
  onRevealAnchor,
}) => {
  const { t } = useTranslation('review');

  const multiple = anchors.length > 1;
  if (!anchors.length || (!multiple && !revealed)) return null;

  const label = t('examSprint.player.provenance.label');
  const locations = distinguishReviewLabels(anchors.map(anchor => ({
    label: formatProvenancePillLabel(anchor, t),
    hint: revealed ? anchor.quote || anchor.label : null,
  })));
  const SourceIcon = accentPrimary ? ArrowUUpLeft : ArrowSquareOut;
  return (
    <div data-testid="sprint-provenance-bar" className="min-w-0 max-w-full">
      <ReviewSourceRow label={label}>
        {multiple && <span className="text-xs text-muted-foreground">{label}</span>}
        {anchors.map((anchor, index) => {
          const primary = index === 0;
          const showLocation = multiple || anchor.kind === 'pdf' || anchor.kind === 'media';
          return (
            <DsButton
              key={anchor.canonicalUri}
              type="button"
              variant="ghost"
              size="sm"
              data-testid={primary ? primaryButtonTestId : `sprint-provenance-pill-${index}`}
              data-provenance-index={index}
              data-anchor-uri={anchor.canonicalUri}
              aria-keyshortcuts={primary ? 'O' : undefined}
              className={cn(reviewSourceLinkClass, 'min-h-[44px] lg:min-h-[38px]', multiple && 'font-mono')}
              onClick={() => onRevealAnchor(anchor)}
            >
              {!multiple && (
                <>
                  <SourceIcon size={14} aria-hidden="true" />
                  <span>{t('examSprint.player.revealSource')}</span>
                </>
              )}
              {showLocation && <span className="font-mono">{locations[index]}</span>}
              {primary && (
                <kbd aria-hidden="true" className="ml-0.5 hidden font-mono text-2xs text-muted-foreground sm:inline-block">
                  O
                </kbd>
              )}
            </DsButton>
          );
        })}
        {!multiple && leadingLabel && <span className="text-xs text-muted-foreground">{leadingLabel}</span>}
      </ReviewSourceRow>
    </div>
  );
};

import React, { useCallback, useEffect, useRef, useState } from 'react';
import i18next from 'i18next';
import { ArrowClockwise } from '@phosphor-icons/react';
import { createOfficialDiffAdapter } from '@/components/crepe/officialDiffAdapter';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import type { AIReviewSession } from './aiReviewModel';
import type { OfficialReviewControls, OfficialReviewDecision } from './officialDiffContract';
import '@milkdown/crepe/theme/common/diff.css';
import { noteHostError } from './noteHostErrors';
import { useOptionalSlot, useOptionalUiKernel } from '@/ui-kernel/react';

export interface OfficialDiffReviewProps {
  review: AIReviewSession;
  onReviewDecision: (decision: OfficialReviewDecision) => Promise<string | void>;
  onReviewReady: (controls: OfficialReviewControls | null) => void;
  onReviewError: (error: unknown) => void;
  onReread?: () => void | Promise<void>;
}

export function OfficialDiffReview({ review, onReread, ...callbacks }: OfficialDiffReviewProps) {
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef(callbacks);
  latest.current = callbacks;
  const latestReview = useRef(review);
  latestReview.current = review;
  const [isRereading, setIsRereading] = useState(false);

  // editor.extensions: snapshot when the review opens; only entries listing 'diff' join the fixed stack.
  // RUST-FIX(RF-W18-diff-extension-purpose): snapshot contributions when opening review.
  const extensionEntries = useOptionalSlot('editor.extensions');
  const kernel = useOptionalUiKernel();
  const contributions = useRef({ extensionEntries, kernel });
  contributions.current = { extensionEntries, kernel };

  const rereadHandler = onReread ?? review.onReread;
  const handleRereadClick = useCallback(() => {
    if (!rereadHandler || isRereading) return;
    setIsRereading(true);
    Promise.resolve(rereadHandler())
      .catch((error) => {
        latest.current.onReviewError(error);
      })
      .finally(() => {
        setIsRereading(false);
      });
  }, [isRereading, rereadHandler]);

  const findings = review.findings ?? [];
  const hasFindings = findings.length > 0;
  const hasCandidateDiff = review.target !== (review.request.landing === 'save-as'
    ? review.savedAs?.markdown ?? ''
    : review.baseline.markdown);
  const shouldMountDiffEditor = !review.collapsed && !review.conflict && !review.resolution
    && (!hasFindings || hasCandidateDiff);

  useEffect(() => {
    if (!root.current || !shouldMountDiffEditor) return;
    let cancelled = false;
    let adapter: Awaited<ReturnType<typeof createOfficialDiffAdapter>> | undefined;
    // A private child prevents an older asynchronous destroy from touching the new instance.
    const container = document.createElement('div');
    root.current.append(container);
    const currentSnapshot = latestReview.current;
    void createOfficialDiffAdapter({
      root: container,
      baseline: currentSnapshot.request.landing === 'save-as'
        ? currentSnapshot.savedAs?.markdown ?? ''
        : currentSnapshot.baseline.markdown,
      target: currentSnapshot.target,
      onDecision: (decision) => {
        if (
          cancelled
          || latestReview.current.persistenceId !== currentSnapshot.persistenceId
          || latestReview.current.generation !== currentSnapshot.generation
        ) {
          return Promise.reject(new Error(noteHostError('review_closed', '审阅实例已关闭。')));
        }
        return latest.current.onReviewDecision(decision);
      },
      onError: (error) => {
        if (!cancelled) latest.current.onReviewError(error);
      },
      extensions: contributions.current.extensionEntries,
      onContributionError: (entry, error) => {
        const current = contributions.current.kernel;
        if (current) {
          current.errors.report({
            pluginId: entry.owner,
            origin: entry.origin,
            phase: 'render',
            error,
            slot: 'editor.extensions',
            entryId: entry.id,
          });
        } else {
          console.error(`[editor.extensions] "${entry.id}" failed`, error);
        }
      },
    })
      .then(async (result) => {
        adapter = result;
        if (cancelled) {
          await result.destroy();
          container.remove();
        } else {
          latest.current.onReviewReady(result);
        }
      })
      .catch((error) => {
        container.remove();
        if (!cancelled) latest.current.onReviewError(error);
      });
    return () => {
      cancelled = true;
      latest.current.onReviewReady(null);
      if (adapter) {
        adapter.suspend();
        void adapter.destroy().finally(() => container.remove());
      }
    };
    // Decisions are applied by the mounted adapter after the host confirms persistence.
    // Recreate only on reopen/new session; not during an in-flight per-group commit.
  }, [review.persistenceId, review.generation, shouldMountDiffEditor]);

  if (!hasFindings && !review.conflict) {
    return (
      <div
        ref={root}
        className="notes-official-diff"
        aria-label={i18next.t('notes:aiDiff.official_review_label', '候选内容逐组审阅')}
      />
    );
  }

  if (review.collapsed || review.resolution) {
    return (
      <div
        ref={root}
        className="notes-official-diff"
        aria-label={i18next.t('notes:aiDiff.official_review_label', '候选内容逐组审阅')}
      />
    );
  }

  return (
    <div className="@container flex min-w-0 flex-col gap-3">
      {review.conflict ? (
        <div
          role="status"
          data-testid="review-outdated-banner"
          className="flex min-w-0 flex-col gap-2 border-b border-border/60 pb-2.5 @[420px]:flex-row @[420px]:items-center @[420px]:justify-between"
        >
          <p className="min-w-0 text-xs leading-relaxed text-muted-foreground">
            {i18next.t(
              'notes:aiDiff.outdated_baseline_notice',
              '正文版本已更新，以下审阅批注与原句引用仍完整保留；如需采纳修改建议，请先重新读取最新内容。',
            )}
          </p>
          {rereadHandler ? (
            <div className="shrink-0">
              <DsButton
                variant="ghost"
                size="sm"
                disabled={isRereading}
                onClick={handleRereadClick}
                data-testid="review-reread-button"
              >
                <ArrowClockwise className="size-3.5 shrink-0" />
                <span>
                  {i18next.t('notes:aiDiff.reread_latest', '重新读取最新内容')}
                </span>
              </DsButton>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasFindings ? (
        <section
          aria-label={i18next.t('notes:aiDiff.findings_region_label', '审阅批注列表')}
          data-testid="review-structured-findings"
          className="flex min-w-0 flex-col divide-y divide-border/60"
        >
          {review.summary ? (
            <p className="pb-2 text-xs leading-relaxed text-muted-foreground">
              {review.summary}
            </p>
          ) : null}
          {findings.map((finding) => {
            const locator = finding.nodeId
              ? i18next.t('notes:aiDiff.finding_node_locator', {
                  nodeId: finding.nodeId,
                  defaultValue: `导图节点 ${finding.nodeId}`,
                })
              : finding.section
                ? i18next.t('notes:aiDiff.finding_section_locator', {
                    section: finding.section,
                    defaultValue: `章节：${finding.section}`,
                  })
                : null;
            return (
              <div
                key={finding.id}
                data-testid={`review-finding-${finding.id}`}
                className="flex min-w-0 flex-col gap-1.5 py-2.5 first:pt-1 last:pb-1"
              >
                {locator ? (
                  <div className="min-w-0 truncate text-xs font-medium text-muted-foreground">
                    {locator}
                  </div>
                ) : null}
                {finding.quotedText ? (
                  <blockquote className="min-w-0 break-words border-l border-border pl-2.5 text-xs leading-relaxed text-muted-foreground">
                    <span className="mr-1 font-medium text-foreground/80">
                      {i18next.t('notes:aiDiff.finding_original_quote', '原文：')}
                    </span>
                    <span>{finding.quotedText}</span>
                  </blockquote>
                ) : null}
                <p className="min-w-0 break-words text-sm leading-relaxed text-foreground">
                  {finding.explanation}
                </p>
                {finding.suggestedReplacement ? (
                  <div className={cn('min-w-0 break-words bg-muted/30 px-2.5 py-1.5 text-xs leading-relaxed text-foreground')}>
                    <span className="mr-1 font-medium text-muted-foreground">
                      {i18next.t('notes:aiDiff.finding_suggested_replacement', '参考修改：')}
                    </span>
                    <span>{finding.suggestedReplacement}</span>
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}

      <div
        ref={root}
        className={cn('notes-official-diff', !shouldMountDiffEditor && 'hidden')}
        aria-label={i18next.t('notes:aiDiff.official_review_label', '候选内容逐组审阅')}
      />
    </div>
  );
}

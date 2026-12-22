import React, { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { addTypedEventListener } from '@/events';
import { DsButton } from '@/components/ui/DsButton';
import { cn } from '@/utils/cn';
import type { ExamReadinessSnapshot } from './sprintContracts';
import type { useSprintPreview } from './useSprintPreview';

type Preview = ReturnType<typeof useSprintPreview>;
type Selection = NonNullable<ExamReadinessSnapshot['selectedByKind']>;
const TRANSITION_MS = 260;

function useSelectionFrame(target: Selection) {
  const root = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState(target);
  const displayed = useRef(target);
  const { cards, mistakes, mindmap } = target;
  useLayoutEffect(() => {
    const from = displayed.current;
    if (from.cards === cards && from.mistakes === mistakes && from.mindmap === mindmap) return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let raf = 0;
    function paint(value: Selection) {
      displayed.current = value;
      setFrame(value);
    }
    function finish() {
      if (raf) cancelAnimationFrame(raf);
      paint({ cards, mistakes, mindmap });
    }
    if (document.hidden || motion?.matches || !root.current?.getClientRects().length) {
      finish();
      return;
    }
    const start = performance.now();
    function tick(now: number) {
      const t = Math.max(0, (now - start) / TRANSITION_MS);
      if (t >= 1 || !root.current?.getClientRects().length) {
        finish();
        return;
      }
      const mix = (a: number, b: number) => Math.round(a + (b - a) * (1 - (1 - t) ** 3));
      paint({ cards: mix(from.cards, cards), mistakes: mix(from.mistakes, mistakes), mindmap: mix(from.mindmap, mindmap) });
      raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
    const unsubscribe = addTypedEventListener('visibilitychange', finish, undefined, 'document');
    motion?.addEventListener?.('change', finish);
    return () => {
      cancelAnimationFrame(raf);
      unsubscribe();
      motion?.removeEventListener?.('change', finish);
    };
  }, [cards, mistakes, mindmap]);
  return { root, frame };
}

const kinds = ['cards', 'mistakes', 'mindmap'] as const;

function SelectedCounts({ selected, pool, total, controls }: {
  controls: React.ReactNode;
  selected: Selection;
  pool: Selection;
  total: number;
}) {
  const { t, i18n } = useTranslation('review');
  const { root, frame } = useSelectionFrame(selected);
  const sum = frame.cards + frame.mistakes + frame.mindmap;
  const later = Math.max(0, total - sum);
  const settled = kinds.every((k) => frame[k] === selected[k]);
  const format = React.useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);
  const rows = kinds.filter((k) => pool[k] > 0);
  return (
    <div ref={root} data-testid="sprint-selection">
      <span className="sr-only select-none" role="status" aria-atomic="true">
        {settled && [t('examSprint.hud.selection', { selected: sum, deferred: later }),
          ...rows.map((k) => t('examSprint.hud.' + k) + ' ' + format.format(frame[k]) + ' / ' + format.format(pool[k]))].join(' · ')}
      </span>
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div aria-hidden="true" data-selectable="true" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs tabular-nums">
          <span className="font-medium text-primary">
            {t('examSprint.hud.selected')}{' '}
            <b className="inline-block text-end font-mono text-lg font-semibold" style={{ minWidth: format.format(total).length + 'ch' }}>{format.format(sum)}</b>
          </span>
          <span className="text-muted-foreground" data-testid="hud-mobile-deferred">
            {t('examSprint.hud.deferred')}{' '}
            <b className="inline-block text-end font-mono text-sm font-medium" style={{ minWidth: format.format(total).length + 'ch' }}>{format.format(later)}</b>
          </span>
        </div>
        {controls}
      </div>
      <div aria-hidden="true" data-selectable="true" className="mt-1.5 grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-x-4 gap-y-2">
        {rows.map((k) => (
          <div key={k} data-kind={k}>
            <div className="flex flex-wrap items-baseline justify-between gap-x-1 text-xs text-muted-foreground">
              {t('examSprint.hud.' + k)}
              <span className="font-mono tabular-nums"><strong className="font-medium text-foreground">{format.format(frame[k])}</strong> / {format.format(pool[k])}</span>
            </div>
            <div className="mt-1 h-[5px] overflow-hidden rounded-full bg-muted">
              <div className={cn('h-full rounded-full', k === 'cards' ? 'bg-primary' : k === 'mistakes' ? 'bg-success' : 'bg-warning')}
                style={{ width: (100 * frame[k] / pool[k]) + '%' }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Candidate totals are never used to guess the selected mix on older hosts. */
export function SprintSelection({ plan, hasTodo = false, errorInSummary = false }: {
  plan: Preview; hasTodo?: boolean; errorInSummary?: boolean;
}) {
  const { t } = useTranslation('review');
  const r = plan.readiness;
  if (plan.resumeLabel || !r?.breakdown || !r.selectedSprintCount) return null;
  const { fsrsDueCount, fsrsNewCount, mistakeDueCount, mindmapWeakCount } = r.breakdown;
  // Deferred refers only to due work. Count new cards in the bar only if admitted.
  const newCards = r.selectedNewCardCount;
  const pool = {
    cards: fsrsDueCount + (newCards ?? fsrsNewCount),
    mistakes: mistakeDueCount,
    mindmap: mindmapWeakCount,
  };
  const selected = r.selectedByKind;
  const total = r.selectedSprintCount + r.deferredBacklogCount;
  const complete = selected && (!fsrsNewCount || newCards !== undefined)
    && kinds.every((k) => selected[k] <= pool[k])
    && selected.cards + selected.mistakes + selected.mindmap === r.selectedSprintCount;
  const controls = plan.canReserve && (
    <div className="flex gap-0.5 rounded-lg border border-border/40 bg-muted/50 p-0.5"
      role="group" aria-busy={plan.loading} aria-label={t('examSprint.hud.roundOnly')}>
      {[plan.shorter, plan.budget].map((minutes) => {
        const short = minutes === plan.shorter;
        const active = short === (plan.reserved || plan.loading);
        return (
          <DsButton key={minutes} type="button" size="sm" variant="ghost"
            aria-pressed={active} data-budget={minutes} onClick={() => { if (!active) void plan.choose(short); }}
            className={cn('min-h-8 rounded-md px-2.5 text-xs tabular-nums [@media(pointer:coarse)]:min-h-11 motion-reduce:transition-none',
              short && plan.loading && 'underline decoration-dotted underline-offset-4',
              active ? 'bg-card font-medium text-primary shadow-sm hover:bg-card hover:text-primary' : 'text-muted-foreground')}>
            {t('examSprint.hud.budgetMinutesOption', { minutes })}
            {short && plan.loading && (
              <span role="status" className="sr-only">{t('examSprint.hud.previewPending')}</span>
            )}
          </DsButton>
        );
      })}
    </div>
  );
  return (
    <div data-testid="sprint-plan" className="space-y-2 text-xs">
      {complete ? (
        <SelectedCounts key={JSON.stringify([r.spaceId, total, pool])} selected={selected} pool={pool} total={total} controls={controls} />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span data-testid="hud-mobile-deferred" data-selectable="true" className="tabular-nums text-foreground" role="status">
            {t('examSprint.hud.selection', { selected: r.selectedSprintCount, deferred: r.deferredBacklogCount })}
          </span>
          {controls}
        </div>
      )}
      {fsrsNewCount > 0 && (
        <p className="text-muted-foreground tabular-nums">
          {newCards === undefined
            ? t('examSprint.hud.newPool', { count: fsrsNewCount })
            : newCards === 0 ? t('examSprint.hud.noNewSelected', { count: fsrsNewCount })
            : t('examSprint.hud.newSelection', { due: fsrsDueCount, added: newCards, excluded: fsrsNewCount - newCards })}
        </p>
      )}
      {plan.failed && !errorInSummary ? (
        <p className="text-foreground" role="alert">{t('examSprint.hud.previewError')}</p>
      ) : hasTodo && plan.canReserve ? (
        <p className="text-muted-foreground">{t(plan.reserved ? 'examSprint.hud.timeReserved' : 'examSprint.hud.reserveTime',
          { minutes: plan.shorter, saved: plan.reserveMinutes })}</p>
      ) : null}
    </div>
  );
}

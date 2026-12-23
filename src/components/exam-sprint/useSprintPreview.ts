import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchExamReadiness } from './sprintBridge';
import { clampSprintBudgetMinutes, type ExamReadinessSnapshot, type SprintLauncherSnapshot } from './sprintContracts';
import {
  getLocalSprintDateKey,
  parseSprintCheckpoint,
  readSprintCheckpoint,
  subscribeSprintCheckpoints,
} from './sprintCheckpointStorage';
import { decideTodayReview, type TodayReviewCounts } from './todayReviewDecision';
import { getSprintLauncherSnapshot, openDailySprint, refreshSprintReadiness } from './sprintLauncherStore';

const RESERVE_MINUTES = 5;

interface Preview {
  scope: string;
  base: ExamReadinessSnapshot;
  result: ExamReadinessSnapshot | null;
}

function resumeFor(raw: string | null, spaceId: string | null, dateKey: string) {
  const saved = parseSprintCheckpoint(raw);
  if (!saved || (!saved.settlementPending && saved.dateKey !== dateKey)) return null;
  const config = saved.plan.config;
  return {
    options: {
      spaceId,
      rootFolderId: config?.rootFolderId ?? null,
      defaultDeckIdOverride: config?.defaultDeckId ?? null,
      examDateOverride: config?.examDate ?? null,
      sprintBudgetMinutesOverride: config?.sprintBudgetMinutes ?? null,
    },
    position: saved.cursor + 1,
    total: saved.queue.length,
    answered: saved.completedRecords.length,
    pending: saved.settlementPending || saved.cursor >= saved.queue.length,
  };
}

function selectResume(local: string | null, global: string | null, spaceId: string | null, dateKey: string) {
  const scoped = resumeFor(local, spaceId, dateKey);
  const fallback = resumeFor(global, null, dateKey);
  return fallback?.pending && !scoped?.pending ? fallback : scoped ?? fallback;
}

function useCheckpoint(scope: string | null, enabled: boolean) {
  return useSyncExternalStore(
    subscribeSprintCheckpoints,
    () => enabled ? readSprintCheckpoint(scope) : null,
    () => null,
  );
}

/** A workbench action can run with no mounted readiness or Today subscriber. */
export async function startTodayReview(readCounts: () => Promise<TodayReviewCounts>) {
  function snapshot() {
    const launcher = getSprintLauncherSnapshot();
    const scope = launcher.spaceId;
    const resume = selectResume(readSprintCheckpoint(scope), scope ? readSprintCheckpoint(null) : null,
      scope, getLocalSprintDateKey());
    return { isOpen: launcher.isOpen, loadingReadiness: launcher.loadingReadiness, readiness: launcher.readiness, resume };
  }
  let state = snapshot();
  if (!state.isOpen && !state.resume && !state.loadingReadiness) {
    const refreshed = await refreshSprintReadiness();
    state = snapshot();
    // A failed refresh can leave the previous readiness in the store.
    if (!refreshed && !state.resume) state.readiness = null;
  }
  let counts: TodayReviewCounts = { cards: 0, mistakes: 0, notes: 0 };
  if (!state.isOpen && !state.resume && !state.loadingReadiness && state.readiness?.selectedSprintCount === 0) {
    counts = await readCounts();
    state = snapshot();
  }
  const decision = decideTodayReview(counts, state);
  if ('options' in decision) openDailySprint({ source: 'programmatic', ...decision.options });
  return decision;
}

/** Preview the same scope as the launcher. Never persist a one-round choice. */
export function useSprintPreview(launcher: SprintLauncherSnapshot, enabled = true) {
  const { t } = useTranslation('review');
  const { readiness: base, config, rootFolderId, defaultDeckId, launchSeq, isOpen } = launcher;
  const dateKey = getLocalSprintDateKey();
  const spaceId = launcher.spaceId ?? base?.spaceId ?? null;
  const local = useCheckpoint(spaceId, !isOpen);
  const global = useCheckpoint(null, !isOpen && !!spaceId);
  const resume = useMemo(() => selectResume(local, global, spaceId, dateKey), [local, global, spaceId, dateKey]);
  const budget = clampSprintBudgetMinutes(config?.sprintBudgetMinutes);
  const shorter = budget - RESERVE_MINUTES;
  const scope = JSON.stringify([base?.spaceId, rootFolderId, defaultDeckId, config?.rootFolderId,
    config?.defaultDeckId, base?.examDate, config?.examDate, budget, launchSeq, dateKey]);
  const canReserve = Boolean(enabled && !resume && !launcher.configUnavailable && config
    && base?.selectedSprintCount && shorter >= 5);

  // Intent belongs to this round. Only the fetched counts belong to a specific snapshot.
  const [shortScope, setShortScope] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview>();
  const active = canReserve && scope === shortScope;
  const current = preview?.scope === scope && preview.base === base ? preview : undefined;
  const failed = canReserve && current?.result === null;
  const reserved = active && Boolean(current?.result);
  const loading = active && (!current || launcher.loadingReadiness);

  useEffect(() => {
    if (!canReserve || (shortScope !== null && shortScope !== scope)) {
      setShortScope(null);
      setPreview(undefined);
    }
  }, [canReserve, scope, shortScope]);

  useEffect(() => {
    if (!active || !base || current || launcher.loadingReadiness) return;
    let stale = false;
    void fetchExamReadiness({
      spaceId: base.spaceId,
      rootFolderId,
      defaultDeckIdOverride: defaultDeckId,
      sprintBudgetMinutesOverride: shorter,
    }).then((reply) => {
      if (stale) return;
      const valid = reply?.selectedSprintCount && reply.spaceId === base.spaceId && reply.examDate === base.examDate;
      if (!valid) setShortScope(null);
      setPreview({ base, scope, result: valid ? reply : null });
    }).catch(() => {
      if (stale) return;
      setShortScope(null);
      setPreview({ base, scope, result: null });
    });
    return () => { stale = true; };
  }, [active, base, current, scope, rootFolderId, defaultDeckId, shorter, launcher.loadingReadiness]);

  function choose(short: boolean) {
    if (failed) setPreview(undefined);
    setShortScope(short ? scope : null);
  }

  const resumeLabel = resume && (resume.pending
    ? t('examSprint.hud.settleProgress', { answered: resume.answered })
    : t('examSprint.hud.resumeProgress', { position: resume.position, total: resume.total }));
  const launchOptions = resume?.options ?? (reserved ? { sprintBudgetMinutesOverride: shorter } : {});

  return {
    resume, isOpen, loadingReadiness: launcher.loadingReadiness,
    readiness: reserved ? current?.result ?? base : loading && preview?.scope === scope ? preview.result ?? base : base,
    canReserve, loading, reserved, budget, shorter, reserveMinutes: RESERVE_MINUTES,
    failed, choose, launchOptions, resumeLabel,
  };
}

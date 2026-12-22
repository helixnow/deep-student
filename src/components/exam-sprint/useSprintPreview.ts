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

const RESERVE_MINUTES = 5;

interface Preview {
  scope: string;
  base: ExamReadinessSnapshot;
  result: ExamReadinessSnapshot | null;
}

function useResume(spaceId: string | null, enabled: boolean, dateKey: string) {
  const raw = useSyncExternalStore(
    subscribeSprintCheckpoints,
    () => enabled ? readSprintCheckpoint(spaceId) : null,
    () => null,
  );
  const saved = useMemo(() => parseSprintCheckpoint(raw), [raw]);
  if (!saved || saved.dateKey !== dateKey) return null;
  return {
    spaceId,
    position: saved.cursor + 1,
    total: saved.queue.length,
    answered: saved.completedRecords.length,
    pending: saved.settlementPending || saved.cursor >= saved.queue.length,
  };
}

/** Preview the same scope as the launcher. Never persist a one-round choice. */
export function useSprintPreview(launcher: SprintLauncherSnapshot, enabled = true) {
  const { t } = useTranslation('review');
  const { readiness: base, config, rootFolderId, defaultDeckId, launchSeq, isOpen } = launcher;
  const dateKey = getLocalSprintDateKey();
  const local = useResume(base?.spaceId ?? null, !isOpen && Boolean(base), dateKey);
  // Empty spaces launch the global queue when it has work.
  const global = useResume(null, !isOpen && !local && Boolean(base?.spaceId) && !base?.selectedSprintCount, dateKey);
  const resume = local ?? global;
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
  const launchOptions = resume && resume.spaceId !== base?.spaceId
    ? { spaceId: null, rootFolderId: null, defaultDeckIdOverride: null }
    : reserved ? { sprintBudgetMinutesOverride: shorter } : {};

  return {
    readiness: reserved ? current?.result ?? base : loading && preview?.scope === scope ? preview.result ?? base : base,
    canReserve, loading, reserved, budget, shorter, reserveMinutes: RESERVE_MINUTES,
    failed, choose, launchOptions, resumeLabel,
  };
}

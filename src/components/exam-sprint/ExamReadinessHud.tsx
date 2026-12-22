import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarBlank, Play } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  DsDialog,
  DsDialogBody,
  DsDialogFooter,
  DsDialogHeader,
  DsDialogTitle,
} from '@/components/ui/DsDialog';
import { coarseHitClassFor28 } from '@/components/ui/coarseHit';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  SPRINT_BUDGET_PRESETS,
  clampSprintBudgetMinutes,
  formatReadinessPercent,
  type DailySprintLaunchSource,
  type ExamReadinessSnapshot,
} from './sprintContracts';
import { SprintSelection } from './SprintSelection';
import { useSprintPreview } from './useSprintPreview';
import { fetchExamReadiness } from './sprintBridge';
import {
  openDailySprint,
  updateSprintHorizonSettings,
  useSprintLauncherSnapshot,
} from './sprintLauncherStore';

export type ExamReadinessHudVariant = 'study-space-header' | 'agenda-strip' | 'mobile-banner';

export interface ExamReadinessHudProps {
  variant: ExamReadinessHudVariant;
  className?: string;
}

function formatCountdownLabel(
  readiness: ExamReadinessSnapshot,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (readiness.daysUntilExam === null || readiness.examDate === null) {
    return t('examSprint.hud.readyUnscheduled');
  }
  if (readiness.daysUntilExam === 0) {
    return t('examSprint.hud.countdownToday');
  }
  if (readiness.daysUntilExam > 0) {
    return t('examSprint.hud.countdownDays', { count: readiness.daysUntilExam });
  }
  return `${t('examSprint.hud.countdownPost', { count: Math.abs(readiness.daysUntilExam) })} · ${t('examSprint.hud.phase.maintenance')}`;
}

export const ExamReadinessHud: React.FC<ExamReadinessHudProps> = ({ variant, className }) => {
  const { t } = useTranslation('review');
  const launcher = useSprintLauncherSnapshot();
  const { config } = launcher;
  const plan = useSprintPreview(launcher, variant === 'mobile-banner');
  const { readiness } = plan;
  const [configOpen, setConfigOpen] = useState(false);
  const [draftExamDate, setDraftExamDate] = useState('');
  const [draftBudget, setDraftBudget] = useState(15);
  const [savingConfig, setSavingConfig] = useState(false);
  const [globalReadiness, setGlobalReadiness] = useState<ExamReadinessSnapshot | null>(null);
  const savingRef = useRef(false);
  const configSessionRef = useRef(0);
  const prevConfigOpenRef = useRef(false);

  const shouldProbeGlobal = Boolean(
    !plan.resumeLabel && readiness && readiness.spaceId !== null && readiness.selectedSprintCount === 0,
  );

  useEffect(() => {
    if (!shouldProbeGlobal) {
      setGlobalReadiness(null);
      return undefined;
    }
    let cancelled = false;
    fetchExamReadiness({
      spaceId: null,
      rootFolderId: null,
      defaultDeckIdOverride: null,
    })
      .then((snap) => {
        if (!cancelled) setGlobalReadiness(snap);
      })
      .catch(() => {
        if (!cancelled) setGlobalReadiness(null);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldProbeGlobal, readiness?.spaceId, readiness?.computedAtMs]);

  useEffect(() => {
    configSessionRef.current += 1;
    savingRef.current = false;
    setSavingConfig(false);
    setConfigOpen(false);
    return () => { configSessionRef.current += 1; };
  }, [config?.spaceId]);

  useEffect(() => {
    const wasOpen = prevConfigOpenRef.current;
    prevConfigOpenRef.current = configOpen;
    if (configOpen && !wasOpen) {
      setDraftExamDate(readiness?.examDate ?? config?.examDate ?? '');
      setDraftBudget(clampSprintBudgetMinutes(config?.sprintBudgetMinutes, 15));
    }
  }, [config?.examDate, config?.sprintBudgetMinutes, configOpen, readiness?.examDate]);

  const handleCloseConfig = (nextOpen: boolean) => {
    if (!nextOpen && savingRef.current) return;
    setConfigOpen(nextOpen);
  };

  if (!readiness) return null;

  const hasExamDate = readiness.examDate !== null;
  const hasSprintItems = Boolean(plan.resumeLabel || readiness.selectedSprintCount > 0);
  const globalHasSprintItems = Boolean(
    !hasSprintItems && globalReadiness && globalReadiness.selectedSprintCount > 0,
  );

  if (variant === 'study-space-header' || variant === 'agenda-strip') {
    if (!hasExamDate && !hasSprintItems) return null;
  } else if (!hasExamDate && !hasSprintItems && readiness.totalActiveItems === 0) {
    return null;
  }

  const readinessPct = formatReadinessPercent(readiness.predictedExamRetrievability);
  const countdownText = formatCountdownLabel(readiness, t);
  const displayMinutes =
    readiness.estimatedSprintMinutes > 0
      ? readiness.estimatedSprintMinutes
      : hasSprintItems
        ? Math.max(1, Math.ceil(readiness.estimatedSprintSeconds / 60))
        : 0;
  const globalDisplayMinutes =
    globalReadiness && globalReadiness.estimatedSprintMinutes > 0
      ? globalReadiness.estimatedSprintMinutes
      : globalReadiness && globalReadiness.selectedSprintCount > 0
        ? Math.max(1, Math.ceil(globalReadiness.estimatedSprintSeconds / 60))
        : 0;
  const sprintButtonDisabled = (!hasSprintItems && !globalHasSprintItems)
    || plan.loading;
  const ctaText = plan.resumeLabel ?? (hasSprintItems
    ? displayMinutes > 0
      ? t('examSprint.hud.startCta', { minutes: displayMinutes })
      : t('examSprint.hud.startCtaIdle')
    : globalHasSprintItems
      ? t('examSprint.hud.startGlobalCta', { minutes: Math.max(1, globalDisplayMinutes) })
      : t('examSprint.hud.caughtUpCta'));

  const handleStartSprint = (source: DailySprintLaunchSource) => {
    if (sprintButtonDisabled) return;
    if (hasSprintItems) {
      openDailySprint({ source, ...plan.launchOptions });
      return;
    }
    openDailySprint({
      source,
      spaceId: null,
      rootFolderId: null,
      defaultDeckIdOverride: null,
    });
  };

  const forecastLabel =
    readinessPct !== null
      ? hasExamDate
        ? t('examSprint.hud.readinessForecast', { value: readinessPct })
        : t('examSprint.hud.readinessSevenDay', { value: readinessPct })
      : t('examSprint.hud.readinessPending');

  const handleSaveConfig = async () => {
    if (savingRef.current || launcher.configUnavailable) return;
    savingRef.current = true;
    const session = configSessionRef.current;
    setSavingConfig(true);
    try {
      await updateSprintHorizonSettings({
        examDate: draftExamDate.trim() ? draftExamDate.trim() : null,
        sprintBudgetMinutes: draftBudget,
      });
      if (session === configSessionRef.current) setConfigOpen(false);
    } catch (error) {
      if (session === configSessionRef.current) showGlobalNotification('error', getErrorMessage(error));
    } finally {
      if (session === configSessionRef.current) {
        savingRef.current = false;
        setSavingConfig(false);
      }
    }
  };

  const configDialog = (
    <DsDialog
      open={configOpen}
      onOpenChange={handleCloseConfig}
      closeOnOverlay={!savingConfig}
      showClose={!savingConfig}
      maxWidth="max-w-[400px]"
      aria-label={t('examSprint.hud.editConfigLabel')}
    >
      <div data-testid="exam-horizon-config-dialog">
        <DsDialogHeader>
          <DsDialogTitle>{t('examSprint.hud.editConfigLabel')}</DsDialogTitle>
        </DsDialogHeader>

        <DsDialogBody>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="exam-sprint-date-input"
                  className="text-xs font-medium text-foreground"
                >
                  {t('examSprint.hud.examDateField')}
                </label>
                {draftExamDate ? (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setDraftExamDate('')}
                    className="!h-6 !min-h-0 !px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('examSprint.hud.clearExamDate')}
                  </DsButton>
                ) : null}
              </div>
              <input
                id="exam-sprint-date-input"
                type="date"
                value={draftExamDate}
                onChange={(event) => setDraftExamDate(event.target.value)}
                className="min-h-[44px] w-full rounded-lg border border-border/35 bg-background px-3 py-2 font-mono text-base tabular-nums text-foreground focus:border-primary/50 focus:outline-none sm:text-sm"
              />
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                {t('examSprint.hud.budgetField')}
              </span>
              <div className="grid grid-cols-4 gap-2">
                {SPRINT_BUDGET_PRESETS.map((minutes) => {
                  const active = draftBudget === minutes;
                  return (
                    <DsButton
                      key={minutes}
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-pressed={active}
                      onClick={() => setDraftBudget(minutes)}
                      className={cn(
                        'min-h-[44px] w-full justify-center rounded-lg border px-2 py-1.5 font-mono text-xs font-medium tabular-nums transition-colors active:scale-95 active:opacity-80',
                        active
                          ? 'border-primary/50 bg-primary/12 text-primary hover:bg-primary/15 hover:text-primary'
                          : 'border-border/35 bg-card text-foreground hover:bg-muted/50',
                      )}
                    >
                      {t('examSprint.hud.budgetMinutesOption', { minutes })}
                    </DsButton>
                  );
                })}
              </div>
            </div>
          </div>
        </DsDialogBody>

        <DsDialogFooter>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={savingConfig}
            onClick={() => handleCloseConfig(false)}
            className="min-h-[44px] rounded-lg border border-border/35 bg-card px-4 py-2 text-xs font-medium text-foreground hover:bg-muted/50 disabled:opacity-50"
          >
            {t('examSprint.hud.cancelConfig')}
          </DsButton>
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={savingConfig}
            onClick={() => void handleSaveConfig()}
            className="min-h-[44px] rounded-lg border-transparent bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground disabled:opacity-50"
          >
            {t('examSprint.hud.saveConfig')}
          </DsButton>
        </DsDialogFooter>
      </div>
    </DsDialog>
  );

  if (variant === 'study-space-header') {
    return (
      <>
        <div
          data-no-drag
          data-testid="exam-readiness-hud-header"
          className={cn(
            'hidden h-7 shrink-0 items-center gap-2 rounded-lg border border-border/35 bg-card/80 px-2.5 text-xs md:inline-flex',
            className,
          )}
        >
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid="hud-header-exam-trigger"
            aria-label={t('examSprint.hud.editConfigLabel')}
            disabled={launcher.configUnavailable}
            title={launcher.configUnavailable ? t('examSprint.hud.configUnavailable') : undefined}
            onClick={() => setConfigOpen(true)}
            className={cn(
              coarseHitClassFor28,
              '!h-5 !min-h-0 gap-1.5 rounded px-1 py-0 text-xs font-normal hover:bg-muted/60',
            )}
          >
            <span className="font-mono font-medium tabular-nums text-foreground">
              {countdownText}
            </span>
          </DsButton>

          <span className="h-3 w-px shrink-0 bg-border/35" aria-hidden="true" />

          <span className="font-mono tabular-nums text-muted-foreground">{forecastLabel}</span>

          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={sprintButtonDisabled}
            data-testid="hud-header-sprint-cta"
            onClick={() => handleStartSprint('study-space-header')}
            className={cn(
              coarseHitClassFor28,
              '!h-5 !min-h-0 gap-1 rounded-md bg-primary/12 px-2 font-mono text-2xs font-medium tabular-nums text-primary hover:bg-primary/20 hover:text-primary disabled:bg-muted/60 disabled:text-muted-foreground',
            )}
          >
            {!sprintButtonDisabled ? <Play size={12} weight="fill" aria-hidden="true" /> : null}
            <span>{ctaText}</span>
          </DsButton>
        </div>
        {configDialog}
      </>
    );
  }

  if (variant === 'agenda-strip') {
    const agendaSummary = hasExamDate
      ? readinessPct !== null
        ? `${countdownText} · ${t('examSprint.hud.readinessShort', { value: readinessPct })}`
        : countdownText
      : t('examSprint.hud.readyUnscheduled');

    return (
      <>
        <div
          data-testid="exam-readiness-hud-agenda"
          className={cn(
            'wb-agenda-sprint-strip mb-2.5 flex items-center justify-between gap-2 pb-2.5 text-xs',
            className,
          )}
        >
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={launcher.configUnavailable}
            title={launcher.configUnavailable ? t('examSprint.hud.configUnavailable') : undefined}
            onClick={() => setConfigOpen(true)}
            aria-label={t('examSprint.hud.editConfigLabel')}
            className={cn(
              coarseHitClassFor28,
              'wb-agenda-sprint-summary !h-auto !min-h-0 min-w-0 justify-start gap-1.5 rounded-full px-1.5 py-0.5 text-left text-xs font-normal',
            )}
          >
            <span className="truncate font-medium tabular-nums">
              {agendaSummary}
            </span>
          </DsButton>

          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={sprintButtonDisabled}
            data-testid="wb-agenda-sprint-cta"
            onClick={() => handleStartSprint('desktop-agenda')}
            className={cn(
              coarseHitClassFor28,
              'wb-agenda-sprint-cta !h-auto !min-h-0 shrink-0 gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium tabular-nums disabled:opacity-60',
            )}
          >
            {!sprintButtonDisabled ? <Play size={10} weight="fill" aria-hidden="true" /> : null}
            <span>{ctaText}</span>
          </DsButton>
        </div>
        {configDialog}
      </>
    );
  }

  const cardsBreakdownCount = readiness.breakdown.fsrsDueCount
    + (readiness.newIntakeFrozen ? 0 : readiness.breakdown.fsrsNewCount);
  const breakdownParts = [
    cardsBreakdownCount > 0 ? t('examSprint.hud.breakdownCards', { count: cardsBreakdownCount }) : null,
    readiness.breakdown.mistakeDueCount > 0 ? t('examSprint.hud.breakdownMistakes', { count: readiness.breakdown.mistakeDueCount }) : null,
    // mindmapWeakCount 统计的是待复习导图挖空节点数而非导图份数，使用「导图节点 N」避免把 1 张导图内的 6 个挖空误显为「导图 6」
    readiness.breakdown.mindmapWeakCount > 0
      ? `${t('examSprint.player.provenance.mindmapNode')} ${readiness.breakdown.mindmapWeakCount}`
      : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <>
      <section
        data-testid="exam-readiness-hud-mobile"
        className={cn(
          'flex flex-col gap-2 border-t border-border/40 bg-transparent px-1 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4',
          className,
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-sm font-medium text-foreground">
                {countdownText}
              </span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {forecastLabel}
              </span>
            </div>

            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              data-testid="hud-mobile-set-exam"
              disabled={launcher.configUnavailable}
              title={launcher.configUnavailable ? t('examSprint.hud.configUnavailable') : undefined}
              onClick={() => setConfigOpen(true)}
              className={cn(
                coarseHitClassFor28,
                '!h-7 !min-h-0 shrink-0 gap-1 rounded-md !px-2 text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              <CalendarBlank size={13} aria-hidden="true" />
              <span className="whitespace-nowrap">
                {hasExamDate ? readiness.examDate : t('examSprint.hud.setExamDate')}
              </span>
            </DsButton>
          </div>

          <div data-testid="hud-mobile-breakdown" className="space-y-1.5 text-xs text-muted-foreground">
            {!plan.resumeLabel && !readiness.selectedByKind && breakdownParts.length > 0 && (
              <span className="font-mono tabular-nums">{breakdownParts.join(' · ')}</span>
            )}
            <SprintSelection plan={plan} />
            {launcher.configUnavailable && <p>{t('examSprint.hud.configUnavailable')}</p>}
            {readiness.newIntakeFrozen && (
              <p className="text-foreground">{t('examSprint.hud.frozenIntake')}</p>
            )}
          </div>
        </div>

        <div className="flex items-center sm:shrink-0">
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={sprintButtonDisabled}
            data-testid="hud-mobile-sprint-cta"
            onClick={() => handleStartSprint('mobile-banner')}
            className="min-h-[48px] w-full justify-center gap-1.5 rounded-lg border border-primary/30 bg-primary/10 px-3 text-xs font-medium tabular-nums text-primary hover:bg-primary/15 hover:text-primary active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:border-border/40 disabled:bg-muted/50 disabled:text-muted-foreground sm:h-8 sm:min-h-0 sm:w-auto sm:whitespace-nowrap"
          >
            {!sprintButtonDisabled ? <Play size={12} weight="fill" aria-hidden="true" className="text-primary" /> : null}
            <span>{ctaText}</span>
          </DsButton>
        </div>
      </section>
      {configDialog}
    </>
  );
};

export default ExamReadinessHud;

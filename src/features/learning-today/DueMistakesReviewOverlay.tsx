import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, CircleNotch, WarningCircle } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { DsDialog } from '@/components/ui/DsDialog';
import { ReviewSession } from '@/components/ReviewSession';
import { UnifiedMobileHeader } from '@/components/layout';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useReviewPlanStore } from '@/stores/reviewPlanStore';
import { getErrorMessage } from '@/utils/errorUtils';
import { DUE_MISTAKES_SESSION_KEY, closeDueMistakesReview, loadDueMistakeItems } from './dueMistakesReview';
import { refreshTodayLearning } from './todayLearningStore';

type Phase =
  | { kind: 'loading' }
  | { kind: 'ready'; missing: number; failed?: number }
  | { kind: 'empty'; missing: number }
  | { kind: 'occupied' }
  | { kind: 'error'; message: string };

/** 跨题目集的到期题库复习：挂在应用根部，经典壳 / 学习桌面 / 手机端共用。 */
export const DueMistakesReviewOverlay: React.FC = () => {
  const { t } = useTranslation(['review', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [exitArmed, setExitArmed] = useState(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startSession = useReviewPlanStore((state) => state.startSession);
  const endSession = useReviewPlanStore((state) => state.endSession);

  useEffect(() => () => {
    if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadDueMistakeItems(controller.signal)
      .then(({ items, missing, failed }) => {
        if (controller.signal.aborted) return;
        if (items.length === 0) {
          setPhase({ kind: 'empty', missing });
          return;
        }
        // A question-set review can start while the cross-set queue is loading.
        const session = useReviewPlanStore.getState().session;
        if (session.isActive && session.examId !== DUE_MISTAKES_SESSION_KEY) {
          setPhase({ kind: 'occupied' });
          return;
        }
        startSession(items, DUE_MISTAKES_SESSION_KEY);
        setPhase({ kind: 'ready', missing, failed });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setPhase({ kind: 'error', message: getErrorMessage(error) });
      });
    return () => controller.abort();
  }, [startSession, attempt]);

  const disarmExit = useCallback(() => {
    if (exitTimerRef.current) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setExitArmed(false);
  }, []);

  const close = useCallback(() => {
    disarmExit();
    if (useReviewPlanStore.getState().session.examId === DUE_MISTAKES_SESSION_KEY) endSession();
    closeDueMistakesReview();
    void refreshTodayLearning();
  }, [disarmExit, endSession]);

  const hasActiveRemainingSession = useCallback(() => {
    if (phase.kind !== 'ready') return false;
    const session = useReviewPlanStore.getState().session;
    return (
      session.isActive
      && session.examId === DUE_MISTAKES_SESSION_KEY
      && session.currentIndex < session.queue.length
    );
  }, [phase.kind]);

  // 移动端顶栏返回按钮与物理返回键走二次确认，避免单手误触丢弃剩余队列
  const requestExitWithConfirm = useCallback(() => {
    if (!hasActiveRemainingSession()) {
      close();
      return;
    }
    if (!exitArmed) {
      setExitArmed(true);
      if (exitTimerRef.current) clearTimeout(exitTimerRef.current);
      exitTimerRef.current = setTimeout(() => {
        exitTimerRef.current = null;
        setExitArmed(false);
      }, 4000);
      return;
    }
    close();
  }, [close, exitArmed, hasActiveRemainingSession]);

  // 今天没有到期的也可能有没掌握的错题：去跨题目集错题本
  const openAllMistakes = useCallback(() => {
    close();
    void import('@/features/learning-hub/mistakeBook/mistakeBookNavigation').then(({ openMistakeBook }) => openMistakeBook());
  }, [close]);

  // 原生壳直接派发到 window 的 Escape，普通按键由 DsDialog 的焦点栈处理。
  useEventRegistry(
    phase.kind === 'ready'
      ? []
      : [{
          target: 'window',
          type: 'keydown',
          listener: (event) => {
            if (event.eventPhase === Event.AT_TARGET && (event as KeyboardEvent).key === 'Escape' && !event.defaultPrevented) close();
          },
        }],
    [close, phase.kind],
  );

  const title = t('review:dueAll.title', { defaultValue: '题库复习' });
  const baseSubtitle = t('review:dueAll.subtitle', { defaultValue: '所有题目集里今天到期的题目' });
  const subtitle =
    phase.kind === 'ready' && phase.missing > 0
      ? phase.failed
        ? t('review:dueAll.unavailable', { count: phase.missing })
        : t('review:dueAll.skipped', { count: phase.missing })
      : baseSubtitle;

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) return;
      if (phase.kind === 'ready') {
        requestExitWithConfirm();
      } else {
        close();
      }
    },
    [close, phase.kind, requestExitWithConfirm],
  );

  return (
    <DsDialog
      open
      onOpenChange={handleDialogOpenChange}
      closeOnOverlay={phase.kind !== 'ready'}
      showClose={false}
      aria-label={title}
      maxWidth="max-w-[920px]"
      className="h-full w-full !max-h-none rounded-none border-0 p-0 md:h-[min(860px,calc(100dvh-6rem))] md:w-[min(920px,calc(100vw-3rem))] md:rounded-dialog md:border"
    >
      <div
        data-testid="due-mistakes-review"
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        {isSmallScreen ? (
          <UnifiedMobileHeader
            className="relative shrink-0"
            configOverride={{
              title,
              subtitle,
              showBackArrow: true,
              onMenuClick: requestExitWithConfirm,
            }}
          />
        ) : (
          <div className="flex shrink-0 items-center gap-2 border-b border-border/50 px-4 py-2.5">
            <h2 className="shrink-0 text-sm font-semibold text-foreground">{title}</h2>
            <span className="min-w-0 text-xs text-muted-foreground">{subtitle}</span>
            {phase.kind === 'ready' && (
              <DsButton variant="ghost" size="sm" onClick={openAllMistakes} className="ml-auto shrink-0 lg:h-7 px-2 text-xs">
                {t('review:dueAll.openMistakeBook', { defaultValue: '查看全部错题' })}
              </DsButton>
            )}
          </div>
        )}
        {exitArmed ? (
          <div
            role="status"
            data-testid="due-mistakes-exit-confirm"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground"
          >
            <span className="min-w-0 flex-1">
              {t('review:dueAll.exitConfirmHint', {
                defaultValue: '再按一次返回退出复习（已评题目已保存）',
              })}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={disarmExit}
                className="px-2.5 text-xs"
              >
                {t('review:dueAll.continueReview', { defaultValue: '继续复习' })}
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="due-mistakes-confirm-exit"
                onClick={close}
                className="border-destructive/40 px-2.5 text-xs text-destructive hover:bg-destructive/10"
              >
                {t('review:dueAll.confirmExit', { defaultValue: '确认退出' })}
              </DsButton>
            </div>
          </div>
        ) : null}
        {phase.kind === 'ready' ? (
          <ReviewSession
            examId={DUE_MISTAKES_SESSION_KEY}
            isActive
            onClose={close}
            hideExitButton={isSmallScreen}
            className="min-h-0 flex-1"
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-y-auto p-4 text-center [&>*]:shrink-0 [&>:first-child]:mt-auto [&>:last-child]:mb-auto">
            {phase.kind === 'loading' && (
              <>
                <CircleNotch size={24} className="motion-safe:animate-spin text-muted-foreground" aria-hidden="true" />
                <p role="status" className="text-sm text-muted-foreground">
                  {t('review:dueAll.loading', { defaultValue: '正在准备到期题目…' })}
                </p>
              </>
            )}
            {phase.kind === 'occupied' && <p role="status">{t('review:dueAll.occupied')}</p>}
            {phase.kind === 'empty' && phase.missing > 0 && (
              <p role="status" className="text-sm">{t('review:dueAll.skipped', { count: phase.missing })}</p>
            )}
            {phase.kind === 'empty' && !phase.missing && (
              <>
                <CheckCircle size={28} weight="duotone" className="text-success" aria-hidden="true" />
                <p role="status" className="text-sm font-medium text-foreground">
                  {t('review:dueAll.empty', { defaultValue: '今天没有到期的题目' })}
                </p>
                <p className="max-w-sm text-xs text-muted-foreground">
                  {t('review:dueAll.emptyHint', { defaultValue: '这里显示各题目集里到期的复习计划，包括自动加入的错题。' })}
                </p>
              </>
            )}
            {phase.kind === 'error' && (
              <>
                <WarningCircle size={28} className="text-warning" aria-hidden="true" />
                <p role="alert" className="text-sm font-medium text-foreground">
                  {t('review:dueAll.loadFailed', { defaultValue: '加载到期题目失败' })}
                </p>
                <details className="w-full max-w-sm text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  <summary className="cursor-pointer py-2">{t('review:dueAll.details')}</summary>
                  <p>{phase.message}</p>
                </details>
              </>
            )}
            <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
              {phase.kind === 'error' && (
                <DsButton size="sm" onClick={() => {
                  setPhase({ kind: 'loading' });
                  setAttempt(value => value + 1);
                }}>
                  {t('common:retry')}
                </DsButton>
              )}
              {phase.kind === 'empty' && (
                <DsButton variant="ghost" size="sm" onClick={openAllMistakes}>
                  {t('review:dueAll.openMistakeBook', { defaultValue: '查看全部错题' })}
                </DsButton>
              )}
              <DsButton variant="ghost" size="sm" onClick={close}>
                {t('common:close')}
              </DsButton>
            </div>
          </div>
        )}
      </div>
    </DsDialog>
  );
};

export default DueMistakesReviewOverlay;

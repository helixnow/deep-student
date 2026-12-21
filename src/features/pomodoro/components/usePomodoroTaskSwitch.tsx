import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { usePomodoroStore } from '../stores/usePomodoroStore';
import type { PomodoroState } from '../types';
import { formatClock } from '../utils/focusDuration';

interface SwitchRequest {
  taskId: string | null;
  taskTitle: string | null;
  previousId: string | null;
  session: string | null;
  phaseId?: string | null;
}

type TaskTarget = { id: string; title: string } | null;

function matchesSession(state: PomodoroState, request: SwitchRequest) {
  return state.mode === 'work' && state.currentTaskId === request.previousId &&
    state.sessionStartTime === request.session && state.phaseId === request.phaseId;
}

/** Only the open dialog follows the timer. A list of idle task rows needs no tick subscription. */
function TaskSwitchDialog({ request, targetTask, close }: {
  request: SwitchRequest;
  targetTask?: TaskTarget;
  close: () => void;
}) {
  const { t } = useTranslation('todo');
  const state = usePomodoroStore();
  const { taskId, taskTitle } = request;
  const isCurrent = matchesSession(state, request) && (targetTask === undefined ||
    (targetTask?.id === taskId && targetTask.title === taskTitle));
  useEffect(() => {
    if (!isCurrent) close();
  }, [close, isCurrent]);
  if (!isCurrent) return null;

  const countUp = state.sessionCountUp ?? state.settings.countUp;
  const planned = (state.sessionDuration ?? state.settings.workDuration) + state.phaseExtraSeconds;
  const elapsed = countUp ? state.timeLeft : Math.max(0, planned - state.timeLeft);
  const free = t('pomodoro.taskSwitch.free');
  const current = state.currentTaskTitle || free;
  const target = taskTitle || free;
  const nextDuration = state.settings.countUp ? t('pomodoro.countUpLabel') : formatClock(state.settings.workDuration);

  const choose = (restart: boolean) => {
    close();
    const timer = usePomodoroStore.getState();
    if (!matchesSession(timer, request)) return;
    if (timer.phaseEndsAt != null && timer.phaseEndsAt <= Date.now()) {
      timer.syncWallClock();
      return;
    }
    if (!restart) {
      timer.bindTask(taskId, taskTitle);
    } else if (taskId) {
      timer.start(taskId, taskTitle ?? taskId);
    } else {
      timer.stop(true);
      timer.bindTask(null, null);
      timer.start();
    }
  };

  return (
    <DsAlertDialog
      open
      onOpenChange={(open) => { if (!open) close(); }}
      title={t('pomodoro.taskSwitch.title')}
      description={t('pomodoro.taskSwitch.elapsed', { current, elapsed: formatClock(elapsed) })}
      secondaryText={t('pomodoro.taskSwitch.restart')}
      secondaryVariant="utility"
      onSecondary={() => choose(true)}
      confirmText={t('pomodoro.taskSwitch.transfer')}
      confirmVariant="primary"
      onConfirm={() => choose(false)}
    >
      <div className="space-y-2 text-sm">
        <p>{t('pomodoro.taskSwitch.restartHint', { current, target, duration: nextDuration })}</p>
        <p>{t('pomodoro.taskSwitch.transferHint', { target })}</p>
      </div>
    </DsAlertDialog>
  );
}

/** Todo rows and details supply their live target, or null when it can no longer be started. */
export function usePomodoroTaskSwitch(targetTask?: TaskTarget) {
  const { t } = useTranslation('todo');
  const nextFocusDuration = usePomodoroStore((s) =>
    s.mode === 'work' ? null : s.settings.countUp ? t('pomodoro.countUpLabel') : formatClock(s.settings.workDuration),
  );
  const [request, setRequest] = useState<SwitchRequest | null>(null);
  const chooseTask = (taskId: string | null, taskTitle: string | null, action: 'bind' | 'start') => {
    const timer = usePomodoroStore.getState();
    if (timer.mode === 'work' && taskId !== timer.currentTaskId) {
      setRequest({
        taskId, taskTitle, previousId: timer.currentTaskId,
        session: timer.sessionStartTime, phaseId: timer.phaseId,
      });
    } else if (action === 'bind') {
      timer.bindTask(taskId, taskTitle);
    } else {
      timer.start(taskId ?? undefined, taskTitle ?? undefined);
    }
  };
  const taskDialog = request && (
    <TaskSwitchDialog request={request} targetTask={targetTask} close={() => setRequest(null)} />
  );
  return { chooseTask, taskDialog, nextFocusDuration };
}

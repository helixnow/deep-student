import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DsAlertDialog } from '@/components/ui/DsDialog';
import { usePomodoroStore } from '../stores/usePomodoroStore';
import { formatClock } from '../utils/focusDuration';

interface SwitchRequest {
  taskId: string | null;
  taskTitle: string | null;
  previousId: string | null;
  session: string | null;
}

/** Only the open dialog follows the timer. A list of idle task rows needs no tick subscription. */
function TaskSwitchDialog({ request, close }: { request: SwitchRequest; close: () => void }) {
  const { t } = useTranslation('todo');
  const state = usePomodoroStore();
  const { taskId, taskTitle, previousId, session } = request;
  const isCurrent = state.mode === 'work' && state.sessionStartTime === session && state.currentTaskId === previousId;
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
    if (timer.sessionStartTime !== session || timer.currentTaskId !== previousId || timer.mode !== 'work') return;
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

export function usePomodoroTaskSwitch() {
  const { t } = useTranslation('todo');
  const nextFocusDuration = usePomodoroStore((s) =>
    s.mode === 'work' ? null : s.settings.countUp ? t('pomodoro.countUpLabel') : formatClock(s.settings.workDuration),
  );
  const [request, setRequest] = useState<SwitchRequest | null>(null);
  const chooseTask = (taskId: string | null, taskTitle: string | null, action: 'bind' | 'start') => {
    const timer = usePomodoroStore.getState();
    if (timer.mode === 'work' && taskId !== timer.currentTaskId) {
      setRequest({ taskId, taskTitle, previousId: timer.currentTaskId, session: timer.sessionStartTime });
    } else if (action === 'bind') {
      timer.bindTask(taskId, taskTitle);
    } else {
      timer.start(taskId ?? undefined, taskTitle ?? undefined);
    }
  };
  const taskDialog = request && <TaskSwitchDialog request={request} close={() => setRequest(null)} />;
  return { chooseTask, taskDialog, nextFocusDuration };
}

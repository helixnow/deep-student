import { useEffect, useState } from 'react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { getPomodoroTodayStats, type PomodoroTodayStats } from '../api';
import { POMODORO_RECORD_SAVED_EVENT, usePomodoroStore } from '../stores/usePomodoroStore';
import { isRecordAcknowledgement } from '../stores/recordJournal';
import { useLocalDateKey } from '../utils/localDate';

/** 计时切换先于数据库提交，收到本窗口或另一窗口的落库回执时再取一次事实。 */
export function usePomodoroRecordRevision(): number {
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);
  useEventRegistry([
    { target: 'window', type: POMODORO_RECORD_SAVED_EVENT, listener: refresh },
    { target: 'window', type: 'storage', listener: (event) => {
      if (isRecordAcknowledgement(event as StorageEvent)) refresh();
    } },
  ], []);
  return revision;
}

export function usePomodoroTodayStats(visible = true): PomodoroTodayStats | null {
  const day = useLocalDateKey();
  const mode = usePomodoroStore((s) => s.mode);
  const completed = usePomodoroStore((s) => s.completedPomodorosToday);
  const syncDay = usePomodoroStore((s) => s.syncCalendarDay);
  const revision = usePomodoroRecordRevision();
  const [snapshot, setSnapshot] = useState<{ day: string; stats: PomodoroTodayStats } | null>(null);

  useEffect(() => {
    if (!visible) return;
    syncDay();
    let cancelled = false;
    getPomodoroTodayStats().then((stats) => {
      if (!cancelled) setSnapshot({ day, stats });
    }).catch(() => { /* 保留本日上一次成功结果，首屏用计时器计数兜底。 */ });
    return () => { cancelled = true; };
  }, [day, mode, completed, revision, syncDay, visible]);

  return snapshot?.day === day ? snapshot.stats : null;
}

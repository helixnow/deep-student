import { useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { usePomodoroStore, usePomodoroTaskSwitch } from '@/features/pomodoro';
import type { TodoItem } from '../../types';

function preventKeyRepeat(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}

/** 列表行可发起或继续专注，详情还允许暂停。两处都只操作当前按钮所示的任务和阶段。 */
export function useTodoFocus(item: TodoItem, source: 'row' | 'detail') {
  const { chooseTask, taskDialog, nextFocusDuration } = usePomodoroTaskSwitch(
    item.status === 'completed' ? null : item,
  );
  const focusStatus = usePomodoroStore((s) =>
    s.mode === 'work' && s.currentTaskId === item.id ? s.status : null,
  );
  const phase = usePomodoroStore((s) => s.currentTaskId === item.id ? s.phaseId : null);
  const lastPointer = useRef('');
  const startFocus = () => chooseTask(item.id, item.title, 'start');

  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (source === 'row') event.stopPropagation();
    // 浏览器可把鼠标双击后紧接的一次触摸也记为多击。只合并同一种指针的连续点击。
    const pointer = (event.nativeEvent as PointerEvent).pointerType ?? '';
    const repeated = event.detail > 1 && lastPointer.current === pointer;
    lastPointer.current = pointer;
    if (repeated) return;
    if (!focusStatus) return startFocus();
    const timer = usePomodoroStore.getState();
    if (timer.mode !== 'work' || timer.currentTaskId !== item.id ||
        timer.phaseId !== phase || timer.status !== focusStatus) return;
    if (focusStatus === 'running' && source === 'detail') timer.pause();
    else if (focusStatus === 'paused') timer.resume();
  };

  return {
    focusStatus, startFocus, taskDialog, nextFocusDuration,
    focusButtonEvents: { onClick, onKeyDown: preventKeyRepeat },
  };
}

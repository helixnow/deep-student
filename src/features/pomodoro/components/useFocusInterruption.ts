import { useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes } from 'react';
import { MIN_FOCUS_SECONDS_FOR_CREDIT } from '../utils/focusDuration';
import { usePomodoroStore } from '../stores/usePomodoroStore';
import type { PomodoroState } from '../types';

type Exit = 'stop' | 'rest';
type Request = { target: Exit; key: string };
const sessionKey = (s: PomodoroState) =>
  JSON.stringify([s.mode, s.status, s.currentTaskId, s.phaseId, s.sessionStartTime]);

/** A decision is scoped to the action and live phase, not merely to the visible task. */
export function useFocusInterruption(elapsed: number, onStopped: () => void, enabled = true) {
  const key = usePomodoroStore(sessionKey);
  const [request, setRequest] = useState<Request | null>(null);
  // 结束预览和完成共用同一操作位。按下时记录意图，不在松开时替用户改成完成。
  // 保留原按钮，跨分钟取消本次激活后，焦点和下一次明确点击仍然有效。
  const finishPress = useRef<string | null>(null);
  const finishIntent = key + (elapsed >= MIN_FOCUS_SECONDS_FOR_CREDIT ? ':finish' : ':preview');
  const finishGuard: ButtonHTMLAttributes<HTMLButtonElement> = {
    onPointerDown: () => { finishPress.current = finishIntent; },
    onPointerCancel: () => { finishPress.current = null; },
    onKeyDown: event => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      finishPress.current = finishIntent;
    },
    onClickCapture: event => {
      const started = finishPress.current;
      finishPress.current = null;
      // 读屏和程序化单击可能没有按下事件，仍按当前可见的操作处理。
      if ((started !== null && started !== finishIntent) || sessionKey(usePomodoroStore.getState()) !== key) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
  const live = useRef<Request | null>(null);
  const cancel = useCallback(() => {
    live.current = null;
    setRequest(null);
  }, []);
  const pending = enabled && request?.key === key ? request.target : null;
  useEffect(() => {
    if (!pending) {
      if (request) cancel();
      return;
    }
    const timer = window.setTimeout(cancel, 15000);
    return () => window.clearTimeout(timer);
  }, [request, pending, cancel]);

  function apply(target: Exit) {
    const state = usePomodoroStore.getState();
    if (!enabled || sessionKey(state) !== key || state.mode === 'idle') return;
    if (state.mode === 'work' && state.phaseEndsAt != null && state.phaseEndsAt <= Date.now()) {
      state.syncWallClock();
      return;
    }
    if (target === 'rest') {
      if (state.mode === 'work') state.skipPhase();
      return;
    }
    state.stop(true);
    onStopped();
  }

  function begin(target: Exit = 'stop') {
    const state = usePomodoroStore.getState();
    if (live.current || !enabled || sessionKey(state) !== key) return;
    if (state.mode === 'work' && (elapsed > 10 || target === 'rest')) {
      const next = { target, key };
      live.current = next;
      setRequest(next);
    } else {
      apply(target);
    }
  }

  function confirm(event?: { detail: number }) {
    if ((event?.detail ?? 0) > 1 || !pending || live.current !== request) return;
    cancel();
    apply(pending);
  }

  return { pending, begin, cancel, confirm, finishGuard };
}

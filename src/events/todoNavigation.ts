import { create } from 'zustand';
import { useViewStore } from '@/stores/viewStore';
import { APP_EVENTS, addAppEventListener, dispatchAppEvent } from './app';

/** 跨越页面懒加载，只保留当前一次「今日待办」导航。 */
interface TodayEntry {
  dispose: () => void;
}

export const usePendingTodoToday = create<TodayEntry | null>(() => null);

/** 迟到的页面只能领取它曾看到的那次请求。 */
export function takePendingTodoToday(entry: TodayEntry | null): boolean {
  if (!entry || usePendingTodoToday.getState() !== entry) return false;
  entry.dispose();
  usePendingTodoToday.setState(null, true);
  return true;
}

/** 用户的新选择撤销尚未领取的导航，即使重选的视图与当前相同。 */
export function cancelPendingTodoToday(): void {
  takePendingTodoToday(usePendingTodoToday.getState());
}

export function navigateToTodoToday(): void {
  const request = { view: 'todo' };
  let dispatching = true;
  let accepted = useViewStore.getState().currentView === 'todo';
  const entry: TodayEntry = { dispose: () => stops.forEach(stop => stop()) };
  const cancel = () => takePendingTodoToday(entry);
  const stops = [
    addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, detail => {
      if (detail !== request) cancel();
    }),
    addAppEventListener(APP_EVENTS.VIEW_SWITCHED, ({ to }) => {
      if (dispatching && to === 'todo') accepted = true;
      else cancel();
    }),
    addAppEventListener(APP_EVENTS.WORKBENCH_MODE_CHANGED, cancel),
  ];

  // 同步替换旧请求，不向订阅者发布中间态。订阅者也可能立即改道。
  usePendingTodoToday.getState()?.dispose();
  try {
    usePendingTodoToday.setState(entry, true);
    if (usePendingTodoToday.getState() !== entry) return;
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, request);
    dispatching = false;
  } finally {
    if (!accepted || dispatching) cancel();
  }
}

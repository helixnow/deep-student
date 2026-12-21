import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore, type StoreApi } from 'zustand';
import type { ChatStore } from '../core/types';

const LOAD_EARLIER_DISTANCE = 120;

/** 顶部自动补页和手动重试共用 store 的在途请求。定位另走 waitForPending。 */
export function useMessageListPagination(
  store: StoreApi<ChatStore>,
  viewport: HTMLDivElement | null,
  active: boolean,
  order: readonly string[],
) {
  const hasMoreHistory = useStore(store, (s) => s.hasMoreHistory);
  const isLoadingEarlier = useStore(store, (s) => s.isLoadingEarlier);
  const loadEarlierError = useStore(store, (s) => s.loadEarlierError);
  const earlierHistoryExhausted = useStore(store, (s) => s.earlierHistoryExhausted);
  const [stalledOrder, setStalledOrder] = useState<readonly string[] | null>(null);
  const historyFailed = !!loadEarlierError || (hasMoreHistory && stalledOrder === order);
  const request = useRef(0);
  useLayoutEffect(() => {
    setStalledOrder(null);
    return () => { request.current += 1; };
  }, [store, active, viewport]);

  const loadEarlier = useCallback(async (button?: HTMLButtonElement) => {
    const state = store.getState();
    if (!active || !state.hasMoreHistory || state.isLoadingEarlier) return;
    if (!button && (historyFailed || state.loadEarlierError)) return;
    const attempt = ++request.current;
    const focused = button && document.activeElement === button;
    try {
      await state.loadEarlierMessages();
    } catch {
      // 适配器未绑定时 action 在写入 loadEarlierError 前就会 reject。
      if (attempt === request.current) setStalledOrder(order);
      return;
    }
    if (attempt !== request.current) return;
    const next = store.getState();
    if (next.loadEarlierError || next.sessionId !== state.sessionId) return;
    if (next.hasMoreHistory && next.messageOrder.length === state.messageOrder.length
      && next.messageOrder.every((id, index) => id === state.messageOrder[index])) {
      // 空页或重复页不再由 isLoadingEarlier 的变化循环触发，保留手动重试。
      setStalledOrder(order);
      return;
    }
    if (focused && viewport?.isConnected && (document.activeElement === button
      || (!button.isConnected && document.activeElement === document.body))) {
      // 补页会把按钮移出视口，末页还会移除它。键盘继续在原阅读位置滚动。
      viewport.focus({ preventScroll: true });
    }
  }, [active, historyFailed, order, store, viewport]);

  useEffect(() => {
    if (!viewport || !active || !hasMoreHistory || isLoadingEarlier || historyFailed) return;
    const onScroll = () => {
      if (viewport.clientHeight > 0 && viewport.scrollTop <= LOAD_EARLIER_DISTANCE) void loadEarlier();
    };
    // 不足一屏时不会有 scroll，键盘收起、窗口变高后也需复查。
    const fillViewport = () => {
      if (viewport.clientHeight > 0 && viewport.scrollHeight <= viewport.clientHeight + LOAD_EARLIER_DISTANCE) {
        void loadEarlier();
      }
    };
    fillViewport();
    const observer = new ResizeObserver(fillViewport);
    observer.observe(viewport);
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', onScroll);
    };
  }, [viewport, active, hasMoreHistory, isLoadingEarlier, historyFailed, loadEarlier]);

  return { hasMoreHistory, isLoadingEarlier, historyFailed, earlierHistoryExhausted, loadEarlier };
}

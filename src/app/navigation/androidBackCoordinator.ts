/**
 * Android 系统返回键全局协调器（A-5 P0 修复）
 *
 * 链路：
 *   MainActivity.OnBackPressedCallback
 *     → webView.evaluateJavascript('window.__DEEP_STUDENT_HANDLE_BACK__()')
 *     → handleAndroidBack()（本模块）
 *     → 按优先级分发：已显示的软键盘 → 显式 overlay handler 栈 → Radix 浮层 Escape 兜底
 *       → 显式 view/navigation handler → 返回 false 时 native 执行
 *       moveTaskToBack（应用退到后台，不杀进程）
 *
 * Radix 兜底的插入位置（2026-07 移动端审计 残留#2）：
 * 未显式注册 handler 的 Radix 浮层（shad/Sheet、shad/Select 下拉等）语义上属
 * overlay 层，兜底探测必须先于 view（页内导航）与 navigation（应用级历史）
 * handler 执行，否则「浮层还开着，返回键却先切走了视图」。显式注册的 overlay
 * handler 仍然最先执行（栈语义不变）；探测只在真的存在 data-state="open" 的
 * Radix 浮层时消费事件，无浮层时行为与旧实现完全一致。
 *
 * 接入方式：
 * - overlay/抽屉等组件在打开时调用 registerBackHandler(close, priority) 注册，
 *   关闭/卸载时调用返回的注销函数。
 * - App 层注册 priority 最低的导航 fallback（canGoBack ? goBack : false）。
 */

import { flushSync } from 'react-dom';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { addTypedEventListener } from '@/events/registry';
import { dispatchBack, isDispatchingBack } from '@/platform/navigation/backHandlers';
import {
  getBrowserHistoryTracking,
  isBrowserHistorySyncEnabled,
  isHandlingBrowserPopState,
  notifyPageHistoryStepBack,
  notifyPageHistoryStepForward,
  setBrowserHistoryTracking,
  setHandlingBrowserPopState,
  syncBrowserHistoryState,
} from '@/utils/browserHistoryBridge';

export {
  isBrowserHistorySyncEnabled,
  isHandlingBrowserPopState,
  notifyPageHistoryStepBack,
  notifyPageHistoryStepForward,
  syncBrowserHistoryState,
};

// 旧调用点仍通过应用入口注册，与平台组件、快捷键使用同一个返回栈。
export {
  BACK_PRIORITY,
  dispatchBackEscape,
  handleBackWithinView,
  hasOpenRadixOverlayBesides,
  isDispatchingBack,
  isElementVisibleForBack,
  registerBackHandler,
  registerVisibilityGuardedBackHandler,
  type BackHandler,
  type BackHandlerElementRef,
} from '@/platform/navigation/backHandlers';

/** 系统和浏览器返回在视图未消费时继续尝试应用级导航。 */
export function handleAndroidBack(): boolean {
  const consumed = dispatchBack(true);
  debugLog.log(consumed ? '[AndroidBack] consumed' : '[AndroidBack] not consumed, native will moveTaskToBack');
  return consumed;
}

declare global {
  interface Window {
    __DEEP_STUDENT_HANDLE_BACK__?: () => boolean;
  }
}

function dispatchBridgeBack(): boolean {
  if (isDispatchingBack()) return true;
  // Escape 与宿主返回可能在同一任务内到达。flushSync 在回调结束后才提交，
  // 先提交上一事件的关闭和注销，按新栈分发，再提交本次变更后交还宿主。
  flushSync(() => undefined);
  return flushSync(handleAndroidBack);
}

/** 挂载 Android native 的同步入口，旧实例卸载时不移除新壳的桥。 */
export function installAndroidBackBridge(): () => void {
  const bridge = () => dispatchBridgeBack();
  window.__DEEP_STUDENT_HANDLE_BACK__ = bridge;
  return () => {
    if (window.__DEEP_STUDENT_HANDLE_BACK__ === bridge) delete window.__DEEP_STUDENT_HANDLE_BACK__;
  };
}

// ==================== Web / PWA History API 协同 ====================

let unifiedBackRunner: (() => boolean) | null = null;
let unifiedForwardRunner: (() => boolean) | null = null;

/** 注册应用级统一后退执行器（供 useViewLayer 等页面的 onBack 复用，优先返回来源页）。 */
export function registerUnifiedBackRunner(runner: () => boolean): () => void {
  unifiedBackRunner = runner;
  return () => {
    if (unifiedBackRunner === runner) unifiedBackRunner = null;
  };
}

/** 注册应用级统一前进执行器（供浏览器前进按钮 popstate 复用）。 */
export function registerUnifiedForwardRunner(runner: () => boolean): () => void {
  unifiedForwardRunner = runner;
  return () => {
    if (unifiedForwardRunner === runner) unifiedForwardRunner = null;
  };
}

/** 优先执行应用级 unifiedGoBack()；若无历史则返回 false，由调用方兜底回 chat-v2。 */
export function runUnifiedBack(): boolean {
  if (!unifiedBackRunner) return false;
  try {
    return unifiedBackRunner();
  } catch (err) {
    debugLog.error('[AndroidBack] unifiedBackRunner threw:', err);
    return false;
  }
}

/** 执行应用级 unifiedGoForward()。 */
export function runUnifiedForward(): boolean {
  if (!unifiedForwardRunner) return false;
  try {
    return unifiedForwardRunner();
  } catch (err) {
    debugLog.error('[AndroidBack] unifiedForwardRunner threw:', err);
    return false;
  }
}

/**
 * 为 Web / PWA 环境安装 popstate 监听：
 * 系统返回键 / 浏览器后退优先走 handleAndroidBack()（先关浮层，再退回上一学习视图），
 * 防止一次返回手势直接退出 PWA。返回清理函数。
 */
export function installBrowserBackBridge(): () => void {
  if (!isBrowserHistorySyncEnabled()) {
    return () => undefined;
  }

  return addTypedEventListener<unknown>('popstate', (_detail, rawEvent) => {
    const event = rawEvent as unknown as PopStateEvent;
    const rawState = event.state as { __dsNav?: unknown; view?: unknown; index?: unknown } | null;
    const isDsState = Boolean(rawState && rawState.__dsNav === true);
    const targetIndex = isDsState && typeof rawState?.index === 'number' ? rawState.index : null;
    const before = getBrowserHistoryTracking();

    if (targetIndex !== null && targetIndex > before.index) {
      setHandlingBrowserPopState(true);
      try {
        if (runUnifiedForward()) {
          setBrowserHistoryTracking(
            typeof rawState?.view === 'string' ? rawState.view : before.view,
            targetIndex,
          );
        }
      } finally {
        setHandlingBrowserPopState(false);
      }
      return;
    }

    const stepBefore = before.stepBackCount;
    setHandlingBrowserPopState(true);
    let consumed = false;
    try {
      consumed = dispatchBridgeBack();
    } finally {
      setHandlingBrowserPopState(false);
    }
    if (!consumed) return;

    const after = getBrowserHistoryTracking();
    const didStepPageBack = after.stepBackCount > stepBefore;
    if (!didStepPageBack) {
      // 由浮层或视图内子历史消费（未弹掉应用级页面栈）：补回当前栈项，确保下次返回继续生效。
      syncBrowserHistoryState('push', after.view, after.index);
    } else if (!isDsState && after.index > 0) {
      // 浏览器已退到站外基线，但应用内仍有剩余可退视图：补一条守卫项避免下次直接退出 PWA。
      syncBrowserHistoryState('push', after.view, after.index);
    }
  });
}

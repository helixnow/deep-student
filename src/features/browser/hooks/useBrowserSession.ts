/**
 * Browser session 生命周期 hook（B2a）
 *
 * chrome 挂载时 hydrate；卸载不自动关 session（由 canClose / 显式 close 负责）。
 * R2-10：订阅 browser:control-mode-changed，镜像与 Rust 权威一致。
 */
import { useCallback, useEffect } from 'react';

import {
  interpretBrowserChildGateEnabled,
  interpretWorkbenchModeEnabled,
  resolveBrowserLaunchability,
  WORKBENCH_MODE_SETTING_KEY,
} from '../gates';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { ensureBrowserControlModeSync } from '../controlModeSync';
import { BROWSER_SETTING_KEYS } from '../navigationPolicy';
import { getBrowserSnapshotGeneration, useBrowserSessionStore } from '../sessionStore';
import type { BrowserLaunchPayload } from '../types';

export function shouldCloseBrowserForGateChange(eventType: string, detail: unknown): boolean {
  if (!detail || typeof detail !== 'object') return false;
  const value = detail as { enabled?: unknown; key?: unknown; value?: unknown };
  if (eventType === 'workbench:mode-changed') return !interpretWorkbenchModeEnabled(value.enabled);
  if (eventType !== 'workbench:settings-changed') return false;
  if (
    value.key !== WORKBENCH_MODE_SETTING_KEY &&
    value.key !== BROWSER_SETTING_KEYS.enabled
  ) {
    return false;
  }
  return value.key === WORKBENCH_MODE_SETTING_KEY
    ? !interpretWorkbenchModeEnabled(value.value)
    : !interpretBrowserChildGateEnabled(value.value);
}

export function useBrowserSession(options?: {
  /** 挂载时从 Rust 拉状态 */
  hydrateOnMount?: boolean;
  launchPayload?: unknown;
}) {
  const hydrateOnMount = options?.hydrateOnMount ?? true;
  const hydrateFromRust = useBrowserSessionStore((s) => s.hydrateFromRust);
  const applyLaunchPayload = useBrowserSessionStore((s) => s.applyLaunchPayload);
  const sessionId = useBrowserSessionStore((s) => s.sessionId);
  const currentUrl = useBrowserSessionStore((s) => s.currentUrl);
  const title = useBrowserSessionStore((s) => s.title);
  const canGoBack = useBrowserSessionStore((s) => s.canGoBack);
  const canGoForward = useBrowserSessionStore((s) => s.canGoForward);
  const controlMode = useBrowserSessionStore((s) => s.controlMode);
  const loading = useBrowserSessionStore((s) => s.loading);
  const lastError = useBrowserSessionStore((s) => s.lastError);
  const addressDraft = useBrowserSessionStore((s) => s.addressDraft);
  const contentVisible = useBrowserSessionStore((s) => s.contentVisible);
  const tabs = useBrowserSessionStore((s) => s.tabs);
  const activeTabId = useBrowserSessionStore((s) => s.activeTabId);
  const screencastFrame = useBrowserSessionStore((s) => s.screencastFrame);
  const userTakeover = useBrowserSessionStore((s) => s.userTakeover);
  const takeoverReason = useBrowserSessionStore((s) => s.takeoverReason);
  const sharedTab = useBrowserSessionStore((s) => s.sharedTab);
  const pendingHandoff = useBrowserSessionStore((s) => s.pendingHandoff);
  const endedHandoffNotice = useBrowserSessionStore((s) => s.endedHandoffNotice);
  const handbackBusy = useBrowserSessionStore((s) => s.handbackBusy);
  const remoteDisconnected = useBrowserSessionStore((s) => s.remoteDisconnected);
  const remoteDisconnectReason = useBrowserSessionStore((s) => s.remoteDisconnectReason);

  const navigate = useBrowserSessionStore((s) => s.navigate);
  const back = useBrowserSessionStore((s) => s.back);
  const forward = useBrowserSessionStore((s) => s.forward);
  const reload = useBrowserSessionStore((s) => s.reload);
  const stopLoading = useBrowserSessionStore((s) => s.stopLoading);
  const takeOver = useBrowserSessionStore((s) => s.takeOver);
  const shareTab = useBrowserSessionStore((s) => s.shareTab);
  const resumeAgentControl = useBrowserSessionStore((s) => s.resumeAgentControl);
  const cancelHandback = useBrowserSessionStore((s) => s.cancelHandback);
  const dismissEndedHandoffNotice = useBrowserSessionStore((s) => s.dismissEndedHandoffNotice);
  const showContent = useBrowserSessionStore((s) => s.showContent);
  const setAddressDraft = useBrowserSessionStore((s) => s.setAddressDraft);
  const closeSession = useBrowserSessionStore((s) => s.closeSession);
  const refreshTabs = useBrowserSessionStore((s) => s.refreshTabs);
  const createTab = useBrowserSessionStore((s) => s.createTab);
  const switchTab = useBrowserSessionStore((s) => s.switchTab);
  const closeTab = useBrowserSessionStore((s) => s.closeTab);
  const sendRemoteInput = useBrowserSessionStore((s) => s.sendRemoteInput);
  const reconnectRemote = useBrowserSessionStore((s) => s.reconnectRemote);
  const promoteToInteractive = useBrowserSessionStore((s) => s.promoteToInteractive);
  const clearError = useBrowserSessionStore((s) => s.clearError);

  const handleGateChange = useCallback(
    (event: Event) => {
      if (!shouldCloseBrowserForGateChange(event.type, (event as CustomEvent).detail)) return;
      void closeSession().catch((error) => {
        console.warn('[BrowserSession] gate-close cleanup failed:', error);
      });
    },
    [closeSession],
  );

  useEventRegistry(
    [
      {
        target: 'window',
        type: 'workbench:mode-changed',
        listener: handleGateChange,
      },
      {
        target: 'window',
        type: 'workbench:settings-changed',
        listener: handleGateChange,
      },
    ],
    [handleGateChange],
  );

  useEffect(() => {
    if (!hydrateOnMount) return;
    let cancelled = false;
    const generation = getBrowserSnapshotGeneration();
    void (async () => {
      const snap = await resolveBrowserLaunchability();
      if (cancelled) return;
      if (!snap.open) {
        useBrowserSessionStore.setState({
          lastError: snap.closeMessage,
          error: snap.closeMessage,
          loading: false,
        });
        return;
      }
      // A launch or address submission may already have finished (or failed)
      // while the settings read was in flight. Keep its result and retry draft.
      if (generation === getBrowserSnapshotGeneration()) await hydrateFromRust();
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrateFromRust, hydrateOnMount]);

  useEffect(() => {
    return ensureBrowserControlModeSync();
  }, []);

  useEffect(() => {
    if (options?.launchPayload == null) return;
    applyLaunchPayload(options.launchPayload as BrowserLaunchPayload);
  }, [applyLaunchPayload, options?.launchPayload]);

  return {
    sessionId,
    currentUrl,
    title,
    canGoBack,
    canGoForward,
    controlMode,
    loading,
    lastError,
    addressDraft,
    contentVisible,
    tabs,
    activeTabId,
    screencastFrame,
    userTakeover,
    takeoverReason,
    sharedTab,
    pendingHandoff,
    endedHandoffNotice,
    handbackBusy,
    remoteDisconnected,
    remoteDisconnectReason,
    navigate,
    back,
    forward,
    reload,
    stopLoading,
    takeOver,
    shareTab,
    resumeAgentControl,
    cancelHandback,
    dismissEndedHandoffNotice,
    showContent,
    setAddressDraft,
    closeSession,
    refreshTabs,
    createTab,
    switchTab,
    closeTab,
    sendRemoteInput,
    reconnectRemote,
    promoteToInteractive,
    clearError,
    hydrateFromRust,
  };
}

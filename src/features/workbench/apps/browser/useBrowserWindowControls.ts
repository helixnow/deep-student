/**
 * useBrowserWindowControls — browser window launchability gate, navigation,
 * tab focus & provisional-title lifecycle, tab sharing, and agent handback.
 */
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  activateBrowserCoVision,
  resolveBrowserLaunchability,
  resolveEffectiveBrowserCapability,
  type BrowserSurfaceHostMode,
  type useBrowserSession,
} from '@/features/browser';
import { useWindowStore } from '../../core/windowStore';
import { sourcePage } from './browserSource';

export type BrowserSessionHandle = ReturnType<typeof useBrowserSession>;

export interface BrowserWindowControlsOptions {
  session: BrowserSessionHandle;
  hostMode: BrowserSurfaceHostMode | null;
  recordHostMode: (mode: BrowserSurfaceHostMode) => void;
  refreshHostMode: () => Promise<BrowserSurfaceHostMode | null>;
  isActive: boolean;
  isVisible: boolean;
  addressRef: React.RefObject<HTMLInputElement | null>;
  titlebarTarget: HTMLElement | null;
  rootEl: HTMLDivElement | null;
  gatesDisabled: boolean;
  refreshLaunchability: () => void;
}

export function useBrowserLaunchabilityGate(hydrateFromRust: () => Promise<void>) {
  const [gatesDisabled, setGatesDisabled] = useState(false);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const prevDisabledRef = useRef<boolean | null>(null);

  const refreshLaunchability = useCallback(() => {
    const seq = ++seqRef.current;
    void resolveBrowserLaunchability()
      .then((snap) => {
        if (!mountedRef.current || seq !== seqRef.current) return;
        const nextDisabled = !snap.open;
        const becameEnabled = prevDisabledRef.current === true && !nextDisabled;
        prevDisabledRef.current = nextDisabled;
        setGatesDisabled(nextDisabled);
        if (becameEnabled) {
          void hydrateFromRust().catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }, [hydrateFromRust]);

  useEffect(() => {
    mountedRef.current = true;
    refreshLaunchability();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshLaunchability]);

  useEventRegistry(
    [
      { target: 'window', type: 'workbench:settings-changed', listener: refreshLaunchability },
      { target: 'window', type: 'workbench:mode-changed', listener: refreshLaunchability },
    ],
    [refreshLaunchability],
  );

  return { gatesDisabled, refreshLaunchability };
}

export function useBrowserWindowControls({
  session,
  hostMode,
  recordHostMode,
  refreshHostMode,
  isActive,
  isVisible,
  addressRef,
  titlebarTarget,
  rootEl,
  gatesDisabled,
  refreshLaunchability,
}: BrowserWindowControlsOptions) {
  const { t } = useTranslation('workbench');
  const [activatingBrowser, setActivatingBrowser] = useState(false);
  const [sharingBusy, setSharingBusy] = useState(false);

  const pendingNavigateUrlRef = useRef<string | null>(null);
  const pendingTabFocusRef = useRef<{
    closing?: string;
    previousTabId: string | null;
    trigger: Element | null;
  } | null>(null);

  const handleNavigate = useCallback(
    (url: string) => {
      if (gatesDisabled) {
        // Queue navigation submitted during activation so it replays once unlocked.
        pendingNavigateUrlRef.current = url;
        return;
      }
      pendingNavigateUrlRef.current = null;
      // loading 期允许直接改道：先停止在途导航，再发起新导航（Chrome 语义）
      if (session.loading) session.stopLoading();
      void session.navigate(url).catch(() => undefined);
    },
    [gatesDisabled, session],
  );

  useEffect(() => {
    if (gatesDisabled) return;
    const queuedUrl = pendingNavigateUrlRef.current;
    if (!queuedUrl) return;
    pendingNavigateUrlRef.current = null;
    void session.navigate(queuedUrl).catch(() => undefined);
  }, [gatesDisabled, session]);

  const handleBack = useCallback(() => {
    if (session.loading) session.stopLoading();
    void session.back().catch(() => undefined);
  }, [session]);

  const handleForward = useCallback(() => {
    if (session.loading) session.stopLoading();
    void session.forward().catch(() => undefined);
  }, [session]);

  const handleReload = useCallback(() => {
    if (gatesDisabled || !session.sessionId) return;
    void session.reload().catch(() => undefined);
  }, [gatesDisabled, session]);

  const handleStop = useCallback(() => {
    session.stopLoading();
  }, [session]);

  const resolveActiveChatSessionId = useCallback(async (): Promise<string | null> => {
    const winState = useWindowStore.getState();
    for (let idx = winState.focusStack.length - 1; idx >= 0; idx -= 1) {
      const candidateId = winState.focusStack[idx];
      const win = candidateId ? winState.windows[candidateId] : undefined;
      if (
        win &&
        (win.typeId === 'chat' || win.typeId === 'chat-session') &&
        typeof win.instanceKey === 'string' &&
        win.instanceKey.trim() !== ''
      ) {
        return win.instanceKey.trim();
      }
    }
    try {
      const { sessionManager } = await import('@/features/chat');
      const current = sessionManager.getCurrentSessionId();
      return typeof current === 'string' && current.trim() !== '' ? current.trim() : null;
    } catch {
      return null;
    }
  }, []);

  const handleToggleShareTab = useCallback(() => {
    if (gatesDisabled || !session.sessionId || sharingBusy) return;
    setSharingBusy(true);
    void (async () => {
      try {
        if (session.sharedTab?.kind === 'user_tab') {
          await session.shareTab(session.sharedTab.chatSessionId, true);
          showGlobalNotification('success', t('browser.shareTabRevoked'));
          return;
        }
        const chatSessionId = await resolveActiveChatSessionId();
        if (!chatSessionId) {
          showGlobalNotification('error', t('browser.shareRequiresActiveChat'));
          return;
        }
        let capability = await resolveEffectiveBrowserCapability();
        if (capability.status === 'needs_activation') {
          const activation = await activateBrowserCoVision();
          capability = activation.capability;
        }
        if (capability.status !== 'available') {
          showGlobalNotification(
            'error',
            capability.closeMessage ?? t('browser.needBrowserEnabled'),
          );
          return;
        }
        await session.shareTab(chatSessionId, false);
        showGlobalNotification('success', t('browser.shareTabSuccess'));
      } catch (err: unknown) {
        showGlobalNotification('error', getErrorMessage(err));
      } finally {
        setSharingBusy(false);
      }
    })();
  }, [gatesDisabled, resolveActiveChatSessionId, session, sharingBusy, t]);

  const handleResumeAgentControl = useCallback(() => {
    if (gatesDisabled || !session.sessionId || session.handbackBusy) return;
    void session
      .resumeAgentControl()
      .then((result) => {
        if (result.resumed) {
          showGlobalNotification('success', t('browser.handbackResumed'));
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      });
  }, [gatesDisabled, session, t]);

  const handleCancelHandback = useCallback(() => {
    if (gatesDisabled || !session.sessionId || session.handbackBusy) return;
    void session
      .cancelHandback()
      .then((result) => {
        if (result.cancelled) {
          showGlobalNotification('info', t('browser.handbackCancelled'));
        }
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      });
  }, [gatesDisabled, session, t]);

  const handleActivateBrowser = useCallback(() => {
    if (activatingBrowser) return;
    setActivatingBrowser(true);
    void activateBrowserCoVision()
      .then(async ({ ok, capability }) => {
        if (!ok) {
          showGlobalNotification(
            'error',
            capability.closeMessage ?? t('browser.needBrowserEnabled'),
          );
          return;
        }
        dispatchTypedEvent('workbench:settings-changed', {
          key: 'desktop.workbenchBrowserEnabled',
          value: true,
        });
        refreshLaunchability();
        await session.hydrateFromRust().catch(() => undefined);
        showGlobalNotification(
          'success',
          t('browser.activateSuccess', { defaultValue: '已开启内置学习浏览器' }),
        );
      })
      .catch((err: unknown) => {
        showGlobalNotification('error', getErrorMessage(err));
      })
      .finally(() => {
        setActivatingBrowser(false);
      });
  }, [activatingBrowser, refreshLaunchability, session, t]);

  const handleTakeOver = useCallback(() => {
    void session.takeOver().catch(() => undefined);
  }, [session]);

  const handleShowContent = useCallback(() => {
    void session.showContent();
  }, [session]);

  const handlePromoteToInteractive = useCallback(() => {
    void session
      .promoteToInteractive()
      .then((mode) => {
        if (mode) recordHostMode(mode);
        return refreshHostMode();
      })
      .catch(() => undefined);
  }, [recordHostMode, refreshHostMode, session]);

  useEffect(() => {
    if (!session.sessionId || !session.userTakeover || hostMode !== 'headless') return;
    handlePromoteToInteractive();
  }, [handlePromoteToInteractive, hostMode, session.sessionId, session.userTakeover]);

  const handleSelectTab = useCallback(
    (tabId: string) => {
      void session.switchTab(tabId).catch(() => undefined);
    },
    [session],
  );

  useLayoutEffect(() => {
    const request = pendingTabFocusRef.current;
    if (!request) return;
    if (
      request.closing
        ? session.tabs.some((tab) => tab.tabId === request.closing)
        : session.activeTabId === request.previousTabId && session.sessionId
    ) {
      return;
    }
    pendingTabFocusRef.current = null;
    if (
      !isActive ||
      !isVisible ||
      (document.activeElement !== document.body && document.activeElement !== request.trigger)
    ) {
      return;
    }
    if (request.closing && session.tabs.length) {
      (titlebarTarget ?? rootEl)
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.focus();
    } else if (!session.sessionId || session.currentUrl === 'about:blank') {
      addressRef.current?.focus();
    }
  }, [
    addressRef,
    isActive,
    isVisible,
    rootEl,
    session.activeTabId,
    session.currentUrl,
    session.sessionId,
    session.tabs,
    titlebarTarget,
  ]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const request = {
        closing: tabId,
        previousTabId: session.activeTabId,
        trigger: document.activeElement,
      };
      pendingTabFocusRef.current = request;
      void session.closeTab(tabId).catch(() => {
        if (pendingTabFocusRef.current === request) pendingTabFocusRef.current = null;
      });
    },
    [session],
  );

  const handleNewTab = useCallback(() => {
    const request = { previousTabId: session.activeTabId, trigger: document.activeElement };
    pendingTabFocusRef.current = request;
    if (!session.sessionId) addressRef.current?.focus();
    void session.createTab().catch(() => {
      if (pendingTabFocusRef.current === request) pendingTabFocusRef.current = null;
    });
  }, [addressRef, session]);

  const refreshTabs = session.refreshTabs;
  useEffect(() => {
    if (!session.sessionId) return;
    void refreshTabs();
  }, [refreshTabs, session.sessionId, session.currentUrl, session.title]);

  // Chromium can publish a provisional URL as the tab title before the
  // document's title reaches the target list. Recheck that metadata once.
  const provisionalTitle =
    hostMode === 'remote' &&
    !session.loading &&
    session.tabs.some(
      (tab) =>
        tab.tabId === session.activeTabId &&
        Boolean(sourcePage(tab.url)) &&
        (!tab.title.trim() ||
          tab.title.trim() === tab.url ||
          tab.title.trim() === tab.url.replace(/^https?:\/\//i, '')),
    );
  useEffect(() => {
    if (!provisionalTitle || !session.sessionId || !isVisible || gatesDisabled) return;
    const timer = setTimeout(() => void refreshTabs(), 600);
    return () => clearTimeout(timer);
  }, [
    provisionalTitle,
    session.sessionId,
    session.activeTabId,
    session.currentUrl,
    isVisible,
    gatesDisabled,
    refreshTabs,
  ]);

  return {
    activatingBrowser,
    sharingBusy,
    handleNavigate,
    handleBack,
    handleForward,
    handleReload,
    handleStop,
    handleToggleShareTab,
    handleResumeAgentControl,
    handleCancelHandback,
    handleActivateBrowser,
    handleTakeOver,
    handleShowContent,
    handlePromoteToInteractive,
    handleSelectTab,
    handleCloseTab,
    handleNewTab,
  };
}

import { addAppEventListener, APP_EVENTS, type NavigateToSessionDetail } from '@/events';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installWorkbenchHost, uninstallWorkbenchHost } from '@/app/workbench/host-runtime';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { resetWindowStoreForTests, useWindowStore } from '@/features/workbench/core/windowStore';
import '@/features/workbench/apps/chat/register';
import {
  isChatPageReady,
  markChatPageReady,
  peekPendingChatNavigation,
  resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';

const { listenMock, showGlobalNotificationMock } = vi.hoisted(() => ({
  listenMock: vi.fn(),
  showGlobalNotificationMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => showGlobalNotificationMock(...args),
}));

vi.mock('react-i18next', () => {
  const dict: Record<string, string> = {
    'automation.title': 'Scheduled Tasks',
    'automation.runCompletedTitle': '{{name}} completed',
    'automation.runFailedTitle': '{{name}} failed',
    'automation.runCompletedFallback': 'The scheduled task completed.',
    'automation.runFailedFallback': 'The scheduled task failed.',
    'automation.runFailedReason': 'Reason: {{reason}}',
    'automation.viewSession': 'View conversation',
    'automation.status.retrying': 'Waiting to retry',
  };
  return {
    initReactI18next: { type: '3rdParty' as const, init: () => undefined },
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) => {
        const template = dict[key] ?? String(options?.defaultValue ?? key);
        return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(options?.[k] ?? ''));
      },
      i18n: { language: 'en-US', resolvedLanguage: 'en-US' },
    }),
  };
});

import { useAutomationRunNotifications } from '../useAutomationRunNotifications';
import type { AutomationRunCompletedPayload } from '@/features/settings/components/automationSettingsApi';

describe('useAutomationRunNotifications', () => {
  let handler: ((event: { payload: AutomationRunCompletedPayload }) => void) | null = null;

  beforeEach(() => {
    handler = null;
    showGlobalNotificationMock.mockReset();
    listenMock.mockReset();
    listenMock.mockImplementation(async (_event: string, cb: (e: { payload: AutomationRunCompletedPayload }) => void) => {
      handler = cb;
      return () => undefined;
    });
  });

  it.each([
    { desktop: true, ready: true },
    { desktop: true, ready: false },
    { desktop: false, ready: false },
  ])('routes to the requested session in the shell active at click time (%o)', async ({ desktop, ready }) => {
    installWorkbenchHost();
    workbenchBus.setEnabled(true);
    const previous = workbenchBus.launch({ typeId: 'chat', instanceKey: 'session-a', reason: 'api' });
    expect(previous).toBeTruthy();
    const launch = vi.spyOn(workbenchBus, 'launch');
    const view = vi.fn();
    const stop = addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, view);
    let current = 'session-a';
    const navigate = vi.fn(({ sessionId }: NavigateToSessionDetail) => {
      if (isChatPageReady()) current = sessionId;
    });
    let release = ready ? markChatPageReady() : undefined;
    const stopNavigation = addAppEventListener(APP_EVENTS.NAVIGATE_TO_SESSION, navigate);
    try {
      workbenchBus.setEnabled(!desktop);
      renderHook(() => useAutomationRunNotifications());
      await vi.waitFor(() => expect(handler).not.toBeNull());
      handler!({ payload: {
        automationId: 'morning', runId: `${desktop}-${ready}`, attempt: 1, status: 'success',
        sessionId: 'session-b', osNotificationDelivered: false,
      } });
      workbenchBus.setEnabled(desktop);
      showGlobalNotificationMock.mock.calls[0][3].action.onClick();
      expect(navigate).toHaveBeenCalledTimes(1);
      if (desktop) {
        expect(launch).toHaveBeenCalledWith({ typeId: 'chat', instanceKey: 'session-b', reason: 'api' });
        expect(launch.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
        expect(Object.keys(useWindowStore.getState().windows)).toEqual([previous]);
        expect(view).not.toHaveBeenCalled();
      } else {
        expect(launch).not.toHaveBeenCalled();
        expect(view.mock.calls[0][0]).toEqual({ view: 'chat-v2' });
        expect(view.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
      }
      if (!ready) {
        expect(current).toBe('session-a');
        expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'session-b' });
        release = markChatPageReady();
        expect(navigate).toHaveBeenCalledTimes(2);
      }
      expect(current).toBe('session-b');
      expect(peekPendingChatNavigation()).toBeNull();
    } finally {
      stopNavigation();
      release?.();
      resetChatNavigationHandshakeForTest();
      stop();
      launch.mockRestore();
      workbenchBus.setEnabled(false);
      uninstallWorkbenchHost();
      resetWindowStoreForTests();
    }
  });

  it('shows an error toast with reason for spawn_error including heartbeat runs', async () => {
    renderHook(() => useAutomationRunNotifications());
    await vi.waitFor(() => expect(handler).not.toBeNull());

    handler!({
      payload: {
        automationId: 'auto_heartbeat_default',
        automationName: 'Study Heartbeat Check',
        runId: 'run_spawn_1',
        attempt: 1,
        status: 'spawn_error',
        summary: 'No enabled model configured',
        heartbeat: true,
        osNotificationDelivered: false,
      },
    });

    expect(showGlobalNotificationMock).toHaveBeenCalledWith(
      'error',
      'Reason: No enabled model configured',
      'Study Heartbeat Check failed',
      undefined,
    );
  });

  it('shows a warning toast with failure reason when a non-heartbeat run enters retrying', async () => {
    renderHook(() => useAutomationRunNotifications());
    await vi.waitFor(() => expect(handler).not.toBeNull());

    handler!({
      payload: {
        automationId: 'auto_morning',
        automationName: 'Morning review',
        runId: 'run_retry_1',
        attempt: 1,
        status: 'retrying',
        summary: 'HTTP 503 Service Unavailable',
        heartbeat: false,
        osNotificationDelivered: false,
      },
    });

    expect(showGlobalNotificationMock).toHaveBeenCalledWith(
      'warning',
      'Reason: HTTP 503 Service Unavailable',
      'Morning review · Waiting to retry',
      undefined,
    );
  });

  it('silences heartbeat_ok and heartbeat retrying events', async () => {
    renderHook(() => useAutomationRunNotifications());
    await vi.waitFor(() => expect(handler).not.toBeNull());

    handler!({
      payload: {
        automationId: 'auto_heartbeat_default',
        automationName: 'Study Heartbeat Check',
        runId: 'run_hb_ok',
        attempt: 1,
        status: 'heartbeat_ok',
        summary: 'HEARTBEAT_OK',
        heartbeat: true,
        osNotificationDelivered: false,
      },
    });
    handler!({
      payload: {
        automationId: 'auto_heartbeat_default',
        automationName: 'Study Heartbeat Check',
        runId: 'run_hb_retry',
        attempt: 1,
        status: 'retrying',
        summary: 'temporary glitch',
        heartbeat: true,
        osNotificationDelivered: false,
      },
    });

    expect(showGlobalNotificationMock).not.toHaveBeenCalled();
  });

  it('suppresses duplicate in-app toast when backend already delivered OS notification', async () => {
    renderHook(() => useAutomationRunNotifications());
    await vi.waitFor(() => expect(handler).not.toBeNull());

    handler!({
      payload: {
        automationId: 'auto_morning',
        automationName: 'Morning review',
        runId: 'run_os_1',
        attempt: 1,
        status: 'success',
        summary: 'All done',
        heartbeat: false,
        osNotificationDelivered: true,
      },
    });

    expect(showGlobalNotificationMock).not.toHaveBeenCalled();
  });
});

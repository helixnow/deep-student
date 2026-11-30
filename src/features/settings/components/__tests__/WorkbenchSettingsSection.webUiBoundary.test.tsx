import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>();
  return {
    ...actual,
    isDesktop: () => false,
    isWebUiShell: () => true,
    isAndroidMobile: () => false,
    isMobile: () => false,
  };
});

vi.mock('@/utils/settingsApi', () => ({
  getSetting: vi.fn(async () => null),
  saveSetting: vi.fn(async () => undefined),
}));

vi.mock('@/features/workbench', () => ({
  WORKBENCH_MODE_CHANGED_EVENT: 'workbench:mode-changed',
  WORKBENCH_MODE_SETTING_KEY: 'ui.workbench_mode',
  resolveWorkbenchModeEnabled: vi.fn(async () => true),
  setWorkbenchModeEnabled: vi.fn(async () => undefined),
  WORKBENCH_AGENT_CONTROL_CHANGED_EVENT: 'wb:agent-control',
  WORKBENCH_AGENT_CONTROL_SETTING_KEY: 'ui.workbench_agent_control',
  resolveWorkbenchAgentControlEnabled: vi.fn(async () => true),
  setWorkbenchAgentControlEnabled: vi.fn(async () => undefined),
  WORKBENCH_AGENT_PACING_CHANGED_EVENT: 'wb:agent-pacing',
  WORKBENCH_AGENT_PACING_SETTING_KEY: 'ui.workbench_agent_pacing',
  resolveWorkbenchAgentPacing: vi.fn(async () => 'auto'),
  setWorkbenchAgentPacing: vi.fn(async () => undefined),
  WORKBENCH_DOCK_AUTOHIDE_CHANGED_EVENT: 'wb:dock-autohide',
  WORKBENCH_DOCK_AUTOHIDE_SETTING_KEY: 'ui.workbench_dock_autohide',
  resolveWorkbenchDockAutohide: vi.fn(async () => false),
  setWorkbenchDockAutohide: vi.fn(async () => undefined),
  WORKBENCH_BROWSER_ENABLED_CHANGED_EVENT: 'wb:browser-enabled',
  WORKBENCH_BROWSER_ENABLED_SETTING_KEY: 'ui.workbench_browser_enabled',
  resolveWorkbenchBrowserEnabled: vi.fn(async () => true),
  setWorkbenchBrowserEnabled: vi.fn(async () => undefined),
  WORKBENCH_BROWSER_NETWORK_MODE_CHANGED_EVENT: 'wb:browser-net',
  WORKBENCH_BROWSER_NETWORK_MODE_SETTING_KEY: 'ui.workbench_browser_network_mode',
  resolveWorkbenchBrowserNetworkMode: vi.fn(async () => 'system'),
  setWorkbenchBrowserNetworkMode: vi.fn(async () => undefined),
  WORKBENCH_BROWSER_AGENT_CONTROL_CHANGED_EVENT: 'wb:browser-agent',
  WORKBENCH_BROWSER_AGENT_CONTROL_SETTING_KEY: 'ui.workbench_browser_agent_control',
  resolveWorkbenchBrowserAgentControlEnabled: vi.fn(async () => true),
  setWorkbenchBrowserAgentControlEnabled: vi.fn(async () => undefined),
  WORKBENCH_BROWSER_CDP_URL_CHANGED_EVENT: 'wb:browser-cdp',
  WORKBENCH_BROWSER_CDP_URL_SETTING_KEY: 'ui.workbench_browser_cdp_url',
  resolveWorkbenchBrowserCdpUrl: vi.fn(async () => ''),
  setWorkbenchBrowserCdpUrl: vi.fn(async () => undefined),
  WORKBENCH_BROWSER_FEATURE_FLAG: 'ui.workbench_browser',
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

import { WorkbenchSettingsSection } from '../WorkbenchSettingsSection';

describe('WorkbenchSettingsSection WebUI built-in browser boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'is_feature_enabled') return false;
      return null;
    });
  });

  it('disables built-in browser toggle on WebUI when ui.workbench_browser feature flag is off', async () => {
    render(<WorkbenchSettingsSection />);

    await waitFor(() => {
      const browserSwitch = screen.getByRole('switch', {
        name: /settings\.browserEnabled\.title/,
      });
      expect(browserSwitch).toBeDisabled();
      expect(browserSwitch).toHaveAttribute('aria-checked', 'false');
    });

    expect(screen.getAllByText(/settings\.browserEnabled\.webUiUnavailable/).length).toBeGreaterThanOrEqual(1);
  });
});

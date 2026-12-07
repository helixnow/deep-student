import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const platformState = vi.hoisted(() => ({
  isMobilePlatform: false,
  isWebUiShell: false,
  isWindows: true,
}));

const invokeMock = vi.hoisted(() => vi.fn());
const getSettingMock = vi.hoisted(() => vi.fn());
const saveSettingMock = vi.hoisted(() => vi.fn());
const deleteSettingMock = vi.hoisted(() => vi.fn());
const notifyMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>();
  return {
    ...actual,
    isMobilePlatform: () => platformState.isMobilePlatform,
    isWebUiShell: () => platformState.isWebUiShell,
    isWindows: () => platformState.isWindows,
  };
});

vi.mock('@/utils/settingsApi', () => ({
  getSetting: (...args: unknown[]) => getSettingMock(...args),
  saveSetting: (...args: unknown[]) => saveSettingMock(...args),
  deleteSetting: (...args: unknown[]) => deleteSettingMock(...args),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => notifyMock(...args),
}));

vi.mock('@/features/workbench/components/AgentControlCenter', () => ({
  AgentCapabilitySummary: () => <div data-testid="agent-capability-summary" />,
}));

vi.mock('@/features/settings/components/workbenchMode', () => ({
  resolveWorkbenchModeEnabled: vi.fn(async () => ({ enabled: true, migratedNow: false })),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => undefined },
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

import { WorkbenchSettingsSection } from '@/features/settings/components/WorkbenchSettingsSection';

describe('Multi-shell honest browser settings boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformState.isMobilePlatform = false;
    platformState.isWebUiShell = false;
    platformState.isWindows = true;
    getSettingMock.mockResolvedValue(null);
    saveSettingMock.mockResolvedValue(undefined);
    deleteSettingMock.mockResolvedValue(undefined);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'is_feature_enabled') return true;
      if (cmd === 'browser_get_surface_host_mode') return 'embedded';
      return null;
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('completely hides built-in browser settings block on native mobile instead of rendering dead switches', async () => {
    platformState.isMobilePlatform = true;
    platformState.isWebUiShell = false;

    render(<WorkbenchSettingsSection />);

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /workbench:settings\.mode\.title/ })).toBeTruthy();
    });
    expect(screen.queryByText('workbench:settings.browserEnabled.title')).toBeNull();
    expect(screen.queryByText('workbench:settings.browserNetworkMode.title')).toBeNull();
    expect(screen.queryByText('workbench:settings.browserAgentControl.title')).toBeNull();
    expect(screen.queryByText('workbench:settings.browserAdvanced')).toBeNull();
  });

  it('hides Windows-only browserCdpWindows toggle on non-Windows desktop platforms', async () => {
    platformState.isMobilePlatform = false;
    platformState.isWebUiShell = false;
    platformState.isWindows = false;

    render(<WorkbenchSettingsSection />);

    const advancedBtn = await screen.findByRole('button', {
      name: /workbench:settings\.browserAdvanced/,
    });
    fireEvent.click(advancedBtn);

    expect(await screen.findByLabelText('settings:workbenchBrowserCdpUrl.title')).toBeTruthy();
    expect(screen.queryByText('workbench:settings.browserCdpWindows.title')).toBeNull();
  });

  it('keeps Remote CDP URL editable on unconfigured WebUI when browserEnabled is off and unlocks browserEnabled after saving', async () => {
    platformState.isMobilePlatform = false;
    platformState.isWebUiShell = true;
    platformState.isWindows = false;

    let currentHostMode = 'unsupported';
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'is_feature_enabled') return true;
      if (cmd === 'browser_get_surface_host_mode') return currentHostMode;
      return null;
    });

    render(<WorkbenchSettingsSection />);

    const browserSwitch = await screen.findByRole('switch', {
      name: /workbench:settings\.browserEnabled\.title/,
    });
    await waitFor(() => {
      expect(browserSwitch).toBeDisabled();
    });

    // Advanced toggle and Remote CDP input MUST NOT be deadlocked when WebUI is unconfigured
    const advancedBtn = screen.getByRole('button', {
      name: /workbench:settings\.browserAdvanced/,
    });
    expect(advancedBtn).not.toBeDisabled();
    fireEvent.click(advancedBtn);

    const cdpInput = (await screen.findByLabelText(
      'settings:workbenchBrowserCdpUrl.title',
    )) as HTMLInputElement;
    expect(cdpInput).not.toBeDisabled();
    expect(screen.queryByText('workbench:settings.browserCdpWindows.title')).toBeNull();

    currentHostMode = 'remote';
    fireEvent.change(cdpInput, { target: { value: 'http://127.0.0.1:9222' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings:workbenchBrowserCdpUrl.save' }));

    await waitFor(() => {
      expect(saveSettingMock).toHaveBeenCalledWith(
        'desktop.workbenchBrowserCdpUrl',
        'http://127.0.0.1:9222',
      );
      expect(browserSwitch).not.toBeDisabled();
    });
  });
});

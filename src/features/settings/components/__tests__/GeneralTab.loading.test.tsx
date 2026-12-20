import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { saveSetting } from '@/utils/settingsApi';

import { GeneralTab } from '../GeneralTab';
import { useSettingsGeneralSection } from '../useSettingsGeneralSection';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) => (
      typeof fallback === 'string'
        ? fallback
        : fallback?.defaultValue ?? key
    ),
    i18n: {
      language: 'zh-CN',
      changeLanguage: vi.fn(),
    },
  }),
}));

vi.mock('@/features/chat/queue/useQueueSettings', () => ({
  useQueueSettings: () => ({
    mode: 'queue',
    loading: true,
    queueEnabled: true,
    allowSteer: false,
    setMode: vi.fn(),
  }),
}));

vi.mock('@/features/chat/hooks/useDevShowRawRequest', async () => {
  const actual = await vi.importActual<typeof import('@/features/chat/hooks/useDevShowRawRequest')>('@/features/chat/hooks/useDevShowRawRequest');
  return {
    ...actual,
    getDefaultConfig: () => ({
      preset: 'standard',
      images: 'placeholder',
      tools: 'summary',
      messages: 'full',
      messageTruncateLength: 2000,
      thinking: 'full',
    }),
    configFromPreset: () => ({
      preset: 'full',
      images: 'full',
      tools: 'full',
      messages: 'full',
      messageTruncateLength: 2000,
      thinking: 'full',
    }),
  };
});

vi.mock('@/debug-panel/debugMasterSwitch', () => ({
  debugLog: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  debugMasterSwitch: {
    isEnabled: () => false,
    addListener: () => () => undefined,
    enable: vi.fn(),
    disable: vi.fn(),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/settingsApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/settingsApi')>(),
  getSetting: vi.fn().mockResolvedValue(null),
  saveSetting: vi.fn(),
}));

vi.mock('@/utils/pendingSettingsTab', () => ({
  setPendingSettingsTab: vi.fn(),
}));

vi.mock('../VoiceInputSettingsSection', () => ({
  VoiceInputSettingsSection: () => <div>VoiceInputSettingsSection</div>,
}));

vi.mock('../MemorySettingsSection', () => ({
  MemorySettingsSection: () => <div>MemorySettingsSection</div>,
}));

vi.mock('../SystemPermissionsSection', () => ({
  SystemPermissionsSection: () => <div>SystemPermissionsSection</div>,
}));

vi.mock('@/components/legal/UserAgreementDialog', () => ({
  UserAgreementDialog: () => null,
}));

const marginKey = 'topbar.top_margin';
const requestKey = 'dev.show_raw_request';
const invoke = vi.fn();

function Harness({ visible = true }: { visible?: boolean }) {
  const bridge = invoke as typeof tauriInvoke;
  const section = useSettingsGeneralSection({ invoke: bridge });
  return visible ? <GeneralTab
    {...section}
    showRawRequest={section.showRawRequest ?? false}
    showRawRequestLoaded={section.showRawRequest !== null}
    invoke={bridge}
  /> : null;
}

beforeEach(() => {
  invoke.mockReset().mockImplementation(async (_command, { key }) => key === marginKey ? '8' : 'false');
  vi.mocked(saveSetting).mockReset().mockResolvedValue(undefined);
});

describe('GeneralTab loading states', () => {
  it('hides async switches and queue selector until their settings have loaded', () => {
    render(
      <GeneralTab
        topbarTopMargin=""
        topbarTopMarginLoaded={false}
        setTopbarTopMargin={vi.fn()}
        logTypeForOpen="backend"
        setLogTypeForOpen={vi.fn()}
        showRawRequest={false}
        showRawRequestLoaded={false}
        setShowRawRequest={vi.fn()}
        invoke={null}
      />,
    );

    expect(screen.queryByRole('switch', { name: '显示消息请求体' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '匿名错误报告' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'queue' })).not.toBeInTheDocument();
  });

  it('does not persist defaults when a margin read fails, and retries only the failed read', async () => {
    invoke.mockImplementationOnce(async () => { throw new Error('read failed'); });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'common:retry' }));
    const margin = await screen.findByDisplayValue('8');
    fireEvent.blur(margin);
    expect(saveSetting).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(([, args]) => args.key)).toEqual([marginKey, requestKey, marginKey]);
  });

  it('rolls back to the committed margin after remounting during a failed save', async () => {
    let fail!: (reason: Error) => void;
    vi.mocked(saveSetting).mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    const view = render(<Harness />);
    const margin = await screen.findByDisplayValue('8');
    fireEvent.change(margin, { target: { value: '16' } });
    fireEvent.blur(margin);
    expect(saveSetting).toHaveBeenCalledWith(marginKey, '16');
    view.rerender(<Harness visible={false} />);
    view.rerender(<Harness />);
    expect(screen.getByDisplayValue('16')).toBeDisabled();
    await act(async () => fail(new Error('write failed')));
    expect(screen.getByDisplayValue('8')).toBeEnabled();
    vi.mocked(saveSetting).mockRejectedValueOnce(new Error('second failure'));
    const retry = screen.getByDisplayValue('8');
    fireEvent.change(retry, { target: { value: '24' } });
    fireEvent.blur(retry);
    await waitFor(() => expect(retry).toHaveValue(8));
  });

  it('guards the raw-request switch until save completes and enables another try on failure', async () => {
    let fail!: (reason: Error) => void;
    vi.mocked(saveSetting).mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    const view = render(<Harness />);
    const toggle = () => screen.getByRole('switch', { name: 'settings:developer.show_raw_request.title' });
    await screen.findByDisplayValue('8');
    fireEvent.click(toggle());
    view.rerender(<Harness visible={false} />);
    view.rerender(<Harness />);
    expect(toggle()).toBeDisabled();
    await act(async () => fail(new Error('write failed')));
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle());
    await waitFor(() => expect(toggle()).toBeEnabled());
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(vi.mocked(saveSetting).mock.calls).toEqual([[requestKey, 'true'], [requestKey, 'true']]);
  });
});

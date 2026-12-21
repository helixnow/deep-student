import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { DataMaintenanceSection } from '../data-governance/DataMaintenanceSection';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/utils/shared', () => ({ isTauriRuntime: true, invokeWithDebug: vi.fn() }));
vi.mock('@/utils/settingsApi', () => ({ getSetting: vi.fn(), saveSetting: vi.fn() }));
vi.mock('@/utils/tauriApi', async () => ({ TauriAPI: await import('@/utils/systemApi') }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string, values?: { error?: string }) => values?.error ?? key }),
}));

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

const info = {
  active_slot: 'slotA', inactive_slot: 'slotB', pending_slot: null,
  active_dir: '/tmp/slots/slotA', inactive_dir: '/tmp/slots/slotB',
};
const switchButton = () => screen.getByRole('button', { name: 'data:data_space.switch_button' });

it('keeps a rejected slot switch visible and reports success only for the accepted retry', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'linux' });
  invoke.mockResolvedValueOnce(info)
    .mockRejectedValueOnce({ error_type: 'FileSystem', message: '核心数据库无法激活' })
    .mockResolvedValueOnce('slotB ready')
    .mockResolvedValueOnce({ ...info, pending_slot: 'slotB' });
  render(<DataMaintenanceSection />);
  await screen.findByText('slotB');
  switchButton().focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('核心数据库无法激活');
  expect(notify).not.toHaveBeenCalledWith('success', expect.anything());
  expect(invoke).toHaveBeenCalledTimes(2);
  await user.pointer([{ keys: '[TouchA]', target: switchButton() }]);
  await waitFor(() => expect(switchButton()).toBeDisabled());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('slotB ready'));
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
    'get_data_space_info', 'mark_data_space_pending_switch_to_inactive',
    'mark_data_space_pending_switch_to_inactive', 'get_data_space_info',
  ]);
});

it('does not guess slot A or enable a switch if slot information is unavailable', async () => {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'linux' });
  invoke.mockRejectedValueOnce(new Error('state unavailable')).mockResolvedValueOnce(info);
  render(<DataMaintenanceSection />);
  expect(await screen.findByRole('alert')).toHaveTextContent('state unavailable');
  expect(switchButton()).toBeDisabled();
  expect(screen.queryByText('A')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'data:data_space.refresh_button' }));
  expect(await screen.findByText('slotB')).toBeInTheDocument();
  expect(switchButton()).toBeEnabled();
});

it('does not offer the unsupported desktop slot command on the mobile Host', () => {
  vi.stubGlobal('__DS_PLATFORM__', { kind: 'mobile', os: 'android' });
  render(<DataMaintenanceSection />);
  expect(screen.queryByText('data:data_space.switch_button')).toBeNull();
  expect(screen.getByTestId('data-maintenance-clear-all')).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
});

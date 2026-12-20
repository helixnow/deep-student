import { act, cleanup, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSystemStatusSync } from '@/app/hooks/useSystemStatusSync';
import { useSystemStatusStore } from '@/stores/systemStatusStore';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/hooks/useNetworkStatus', () => ({ useNetworkStatus: () => ({ isOnline: true }) }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/debug-panel/debugMasterSwitch', () => ({ debugLog: { warn: vi.fn() } }));

const translate = (locale: string) => ((key: string) => locale + '/' + key) as TFunction;
const active = (kind: string) => ({
  is_in_maintenance_mode: true,
  current_operation: { kind, operation_id: 'id' },
  blocked_components: ['main'],
  component_issues: [],
});
const idle = { is_in_maintenance_mode: false, current_operation: null, blocked_components: [] };
const staged = { ...active('restore'), current_operation: null };
const state = useSystemStatusStore.getState;

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState(), true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each(['backup', 'restore', 'sync'])('releases a temporary %s lock when the host finishes without a restart', async kind => {
  invoke.mockResolvedValueOnce(active(kind)).mockResolvedValue(idle);
  const t = translate('zh');
  renderHook(() => useSystemStatusSync(t));
  await act(async () => {});
  expect(state()).toMatchObject({ maintenanceMode: true, maintenanceRequiresRestart: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(state()).toMatchObject({ maintenanceMode: false, maintenanceRequiresRestart: false });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps checking a running restore through a temporary error and preserves its final restart barrier', async () => {
  invoke.mockResolvedValueOnce(active('restore')).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(staged);
  const t = translate('en');
  renderHook(() => useSystemStatusSync(t));
  await act(async () => {});
  expect(state().maintenanceRequiresRestart).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(state()).toMatchObject({
    maintenanceMode: true,
    maintenanceRequiresRestart: true,
    maintenanceReason: 'en/common:maintenance.recovery_required',
  });
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('does not promote a running dashboard restore to a permanent lock when switching languages', async () => {
  state().enterMaintenanceMode('restoring');
  const generation = state().maintenanceGeneration;
  invoke.mockResolvedValue(active('restore'));
  const { rerender } = renderHook(t => useSystemStatusSync(t), { initialProps: translate('zh') });
  await act(async () => {});
  await act(async () => { rerender(translate('en')); });
  expect(state()).toMatchObject({
    maintenanceGeneration: generation,
    maintenanceReason: 'restoring',
    maintenanceRequiresRestart: false,
  });
  state().exitMaintenanceMode();
  expect(state().maintenanceMode).toBe(false);
});

it('ignores an obsolete language request and a late result from before a newer operation', async () => {
  let settle!: (result: typeof staged) => void;
  invoke.mockReturnValueOnce(new Promise<typeof staged>(resolve => { settle = resolve; })).mockResolvedValue(idle);
  const { rerender } = renderHook(t => useSystemStatusSync(t), { initialProps: translate('zh') });
  await act(async () => { rerender(translate('en')); });
  await act(async () => { settle(staged); });
  expect(state().maintenanceMode).toBe(false);

  invoke.mockReturnValueOnce(new Promise<typeof staged>(resolve => { settle = resolve; }));
  await act(async () => { rerender(translate('zh')); });
  state().enterMaintenanceMode('new backup');
  await act(async () => { settle(staged); });
  expect(state()).toMatchObject({ maintenanceReason: 'new backup', maintenanceRequiresRestart: false });
});

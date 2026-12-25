import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataGovernanceDashboard } from '@/features/settings/components/DataGovernanceDashboard';
import data from '@/locales/zh-CN/data.json';
import { SYNC_PROGRESS_EVENT, type MergeStrategy } from '@/types/dataGovernance';
import { CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY } from '@/utils/cloudStorageApi';
import { useSystemStatusStore } from '../systemStatusStore';
import {
  __resetSyncProgressListenerForTests,
  __resetSyncStrategyHydrationForTests,
  AUTO_SYNC_REVOCATION_BARRIER_KEY,
  AUTO_SYNC_STARTUP_DELAY_MS,
  AUTO_SYNC_STORAGE_KEY,
  SYNC_MERGE_STRATEGY_SETTING_KEY,
  pauseAutoSyncAfterRestore,
  useAutoSyncStore,
  useGlobalSyncStore,
} from '../syncStatusStore';

const host = vi.hoisted(() => ({ listen: vi.fn(), invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: host.listen }));
vi.mock('@/shared/studyTimeSession', () => ({ checkpointStudyTime: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: host.notify }));
vi.mock('@/features/settings/components/MediaCacheSection', () => ({ MediaCacheSection: () => null }));
vi.mock('@/features/settings/components/IndexMaintenanceSection', () => ({ LanceOptimizationPanel: () => null }));
vi.mock('@/features/settings/components/DevicePairingSection', () => ({ DevicePairingSection: () => null }));
vi.mock('@/features/settings/components/data-governance/UnsyncedItemsPanel', () => ({ UnsyncedItemsPanel: () => null }));
vi.mock('@/features/settings/components/data-governance/RecordConflictsPanel', () => ({ RecordConflictsPanel: () => null }));

const bindingKey = AUTO_SYNC_STORAGE_KEY;
const listenerTimeoutMs = 2_000;
const account = {
  provider: 'webdav',
  root: 'course',
  webdav: { endpoint: 'https://dav.example.test', username: 'learner' },
};
const transfer = vi.fn();
const gap = vi.fn();
let device: string;
let target: typeof account;
let storedStrategy: MergeStrategy | null;
let releaseListener: (() => void) | undefined;

function holdListener(event: string) {
  let ready!: () => void;
  const pending = new Promise<void>(resolve => { ready = resolve; });
  releaseListener = ready;
  host.listen.mockImplementation(async (name: string) => {
    if (name === event) await pending;
    return () => {};
  });
  return ready;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  localStorage.clear();
  __resetSyncProgressListenerForTests();
  __resetSyncStrategyHydrationForTests();
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState());
  useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
  useAutoSyncStore.setState(useAutoSyncStore.getInitialState());
  device = 'original-device';
  target = account;
  storedStrategy = null;
  localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(account));
  host.listen.mockResolvedValue(() => {});
  gap.mockResolvedValue({ has_gap: false });
  transfer.mockResolvedValue({ success: true, conflicts_detected: 0, skipped_changes: 0, error_message: null });
  host.invoke.mockImplementation(async (command: string, args: unknown) => {
    const record = (args && typeof args === 'object') ? args as Record<string, unknown> : {};
    switch (command) {
      case 'get_settings_by_prefix':
        if (record.prefix === SYNC_MERGE_STRATEGY_SETTING_KEY) {
          return storedStrategy ? [[SYNC_MERGE_STRATEGY_SETTING_KEY, storedStrategy, '2026-12-25T00:00:01Z']] : [];
        }
        return [];
      case 'get_setting':
        return record.key === SYNC_MERGE_STRATEGY_SETTING_KEY ? storedStrategy : null;
      case 'cloud_sync_get_device_id': return device;
      case 'cloud_config_ssot_get': return { configured: true, config: target };
      case 'secure_get_cloud_credentials': return { webdavPasswordConfigured: true };
      case 'data_governance_detect_prune_gap': return gap();
      case 'data_governance_run_sync_with_progress': return transfer(args);
      case 'data_governance_cancel_sync': return transfer.mock.calls.length > 0;
      case 'data_governance_count_record_conflicts': return { total_groups: 0, per_database: {} };
      case 'data_governance_list_quarantine': return [];
      case 'data_governance_get_maintenance_status': return { is_in_maintenance_mode: false };
      case 'data_governance_get_sync_status': return {
        databases: [{ id: 'vfs', has_change_log: true, pending_changes: 0, synced_changes: 1 }],
        device_id: device, total_pending_changes: 0, total_synced_changes: 1,
      };
      case 'get_backup_config': return { autoBackupEnabled: false, maxBackupCount: 10, autoBackupIntervalHours: 24 };
      case 'data_governance_list_backup_jobs':
      case 'data_governance_list_resumable_jobs':
      case 'data_governance_get_backup_list': return [];
      case 'data_governance_get_audit_logs': return { logs: [], total: 0 };
      default: return null;
    }
  });
});

afterEach(async () => {
  cleanup();
  pauseAutoSyncAfterRestore();
  releaseListener?.();
  releaseListener = undefined;
  await vi.advanceTimersByTimeAsync(0);
  __resetSyncProgressListenerForTests();
  __resetSyncStrategyHydrationForTests();
  localStorage.clear();
  vi.useRealTimers();
});

// Preserve the actual scheduler, command adapter and preflight checks.
async function startPendingSync({
  event = SYNC_PROGRESS_EVENT,
  enable = () => useAutoSyncStore.getState().setEnabled(true),
}: { event?: string; enable?: () => void } = {}) {
  const ready = holdListener(event);
  enable();
  await vi.dynamicImportSettled();
  expect(useAutoSyncStore.getState().enabledForDevice).toBe(device);
  await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS);
  await vi.dynamicImportSettled();
  expect(host.listen).toHaveBeenCalledWith(event, expect.any(Function));
  expect(useGlobalSyncStore.getState()).toMatchObject({ isSyncing: true, source: 'auto-sync' });
  expect(transfer).not.toHaveBeenCalled();
  return ready;
}

describe('automatic sync while the host is still registering listeners', () => {
  it.each(['disable', 'device change', 'removal in another tab', 'revocation barrier'])('prevents submission after %s', async change => {
    const ready = await startPendingSync();
    if (change === 'disable') useAutoSyncStore.getState().setEnabled(false);
    if (change === 'device change') device = 'replacement-device';
    if (change === 'removal in another tab') localStorage.removeItem(bindingKey);
    if (change === 'revocation barrier') {
      localStorage.setItem(
        AUTO_SYNC_REVOCATION_BARRIER_KEY,
        JSON.stringify({ reason: 'revoke', deviceId: device, createdAtMs: Date.now() }),
      );
    }
    ready();
    await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
    expect(transfer).not.toHaveBeenCalled();
    expect(host.invoke.mock.calls.map(([command]) => command)).not.toContain('data_governance_cancel_sync');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(useAutoSyncStore.getState().enabled).toBe(false);
    if (change === 'removal in another tab') expect(localStorage.getItem(bindingKey)).toBeNull();
    if (change === 'revocation barrier') expect(useAutoSyncStore.getState().revocationPending).toBe(true);
  });

  it('submits exactly once after the listener is ready with unchanged authorization', async () => {
    const ready = await startPendingSync();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(transfer).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'bidirectional' }));
    expect(useAutoSyncStore.getState().lastOutcome).toBe('success');
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it.each([false, true])('checks authorization at the progress listener timeout (revoked: %s)', async revoked => {
    const ready = await startPendingSync({ event: SYNC_PROGRESS_EVENT });
    await vi.advanceTimersByTimeAsync(listenerTimeoutMs - 1);
    expect(transfer).not.toHaveBeenCalled();
    if (revoked) localStorage.removeItem(bindingKey);
    await vi.advanceTimersByTimeAsync(1);
    expect(transfer).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(transfer).toHaveBeenCalledTimes(revoked ? 0 : 1);
    if (revoked) expect(localStorage.getItem(bindingKey)).toBeNull();
  });

  it('rechecks the saved account before submitting after listener registration settles', async () => {
    const ready = await startPendingSync();
    target = { ...account, webdav: { ...account.webdav, username: 'other' } };
    ready();
    await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
    expect(transfer).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState()).toMatchObject({
      enabled: true, lastOutcome: 'skipped_unconfigured', consecutiveFailures: 0,
    });
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it('does not revive the pending round when the same device opts back in', async () => {
    const ready = await startPendingSync();
    useAutoSyncStore.getState().setEnabled(false);
    useAutoSyncStore.getState().setEnabled(true);
    await vi.dynamicImportSettled();
    expect(useAutoSyncStore.getState().enabledForDevice).toBe(device);
    ready();
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_STARTUP_DELAY_MS - 1);
    expect(transfer).not.toHaveBeenCalled();
    expect(useAutoSyncStore.getState().lastOutcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'bidirectional' }));
    expect(useAutoSyncStore.getState().lastOutcome).toBe('success');
  });

  it('keeps the failed manual download and its retry button across a cancelled background check and remount', async () => {
    const open = async () => {
      const view = render(createElement(DataGovernanceDashboard, { embedded: true, tabTarget: { tab: 'sync', requestId: 1 } }));
      await act(async () => { await vi.dynamicImportSettled(); });
      return view;
    };
    const first = await open();
    gap.mockRejectedValueOnce(new Error('Unable to read download history'));
    const download = screen.getByText(data.governance.sync_download, { selector: 'button' });
    expect(download).toBeEnabled();
    await act(async () => { fireEvent.click(download); });
    const failed = useGlobalSyncStore.getState().progress;
    expect(failed).toMatchObject({ phase: 'failed', dashboardRequest: { direction: 'download' } });
    expect(screen.getByTestId('sync-terminal-retry-btn')).toBeEnabled();

    __resetSyncProgressListenerForTests();
    const toggle = screen.getByRole('switch');
    let ready!: () => void;
    await act(async () => {
      ready = await startPendingSync({ enable: () => { fireEvent.click(toggle); } });
    });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    await act(async () => {
      fireEvent.click(toggle);
      ready();
      await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
    });
    expect(toggle).not.toBeChecked();
    first.unmount();
    await open();
    expect(transfer).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().progress).toBe(failed);
    const banner = screen.queryByTestId('sync-terminal-error-banner');
    const retry = screen.queryByTestId('sync-terminal-retry-btn');
    expect(banner).toBeVisible();
    expect(retry).toBeEnabled();
    expect(banner).toHaveTextContent('Unable to read download history');
    await act(async () => { fireEvent.click(retry!); });
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      direction: 'download',
      cloudConfig: expect.objectContaining({ webdav: expect.objectContaining(account.webdav) }),
    }));
    expect(screen.queryByTestId('sync-terminal-error-banner')).toBeNull();
  });
});

describe('handoff between automatic and manual preflight', () => {
  const button = (label: string) => screen.getByText(label, { selector: 'button' });
  const hostCancels = () => host.invoke.mock.calls.filter(([name]) => name === 'data_governance_cancel_sync');
  const click = (label: string) => act(async () => {
    fireEvent.click(button(label));
    await vi.dynamicImportSettled();
  });

  async function beginHandoff() {
    render(createElement(DataGovernanceDashboard, { embedded: true, tabTarget: { tab: 'sync', requestId: 1 } }));
    await act(async () => { await vi.dynamicImportSettled(); });
    let ready!: () => void;
    await act(async () => { ready = await startPendingSync(); });
    expect(button(data.governance.sync_download)).toBeDisabled();
    // An independent store in another page revokes only automatic sync.
    vi.resetModules();
    const peer = await import('../syncStatusStore');
    expect(peer.useAutoSyncStore.getState().enabled).toBe(true);
    peer.useAutoSyncStore.getState().setEnabled(false);
    await click(data.sync_settings.cancel_sync);
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(button(data.governance.sync_download)).toBeEnabled();
    await click(data.governance.sync_download);
    expect(useGlobalSyncStore.getState()).toMatchObject({ isSyncing: true, source: 'data-governance' });
    expect(transfer).not.toHaveBeenCalled();
    expect(hostCancels()).toHaveLength(0);
    return ready;
  }

  it.each(['ready', 'timeout', 'draft'])('blocks a stale manual request at listener handoff (%s)', async stage => {
    const ready = await beginHandoff();
    host.notify.mockClear();
    await act(async () => {
      if (stage === 'draft') useGlobalSyncStore.getState().setHasUnsavedCloudDraft(true);
      else target = { ...account, root: 'other-course' };
      if (stage !== 'timeout') ready();
      await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transfer).not.toHaveBeenCalled();
    expect(hostCancels()).toHaveLength(0);
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
    expect(JSON.parse(localStorage.getItem(bindingKey)!).state.enabled).toBe(false);
    expect(host.notify.mock.calls.length).toBeLessThanOrEqual(1);
    expect(useGlobalSyncStore.getState().progress?.phase).toBe('failed');
  });

  it('cancels the final destination check locally and ignores its late response', async () => {
    const ready = await beginHandoff();
    const invoke = host.invoke.getMockImplementation()!;
    let finish!: () => void;
    const pending = new Promise(resolve => { finish = () => resolve({ configured: true, config: account }); });
    host.invoke.mockImplementation((name, args) => name === 'cloud_config_ssot_get' ? pending : invoke(name, args));
    await act(async () => { ready(); await vi.advanceTimersByTimeAsync(0); });
    expect(host.invoke).toHaveReturnedWith(pending);
    expect(transfer).not.toHaveBeenCalled();
    await click(data.sync_settings.cancel_sync);
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(hostCancels()).toHaveLength(0);
    target = { ...account, root: 'replacement' };
    localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(target));
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1); });
    expect(transfer).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY)!)).toEqual(target);
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });

  it('leaves the next manual download cancellable when the old listener completes', async () => {
    let finish!: () => void;
    transfer.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ success: false, error_message: 'sync cancelled' });
    }));
    const ready = await beginHandoff();
    await act(async () => {
      ready();
      await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'download' }));
    expect(hostCancels()).toHaveLength(0);
    await click(data.sync_settings.cancel_sync);
    expect(hostCancels()).toHaveLength(1);
    expect(useGlobalSyncStore.getState()).toMatchObject({ source: 'data-governance', cancelRequested: true });
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });
});

it.each(['registering', 'submitted'])('cancels a retried download while %s', async stage => {
  render(createElement(DataGovernanceDashboard, { embedded: true, tabTarget: { tab: 'sync', requestId: 1 } }));
  await act(async () => { await vi.dynamicImportSettled(); });
  gap.mockRejectedValueOnce(new Error('Unable to read download history'));
  await act(async () => {
    fireEvent.click(screen.getByText(data.governance.sync_download, { selector: 'button' }));
  });
  const retry = screen.getByTestId('sync-terminal-retry-btn');
  expect(retry).toBeEnabled();
  __resetSyncProgressListenerForTests();
  const ready = holdListener(SYNC_PROGRESS_EVENT);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  transfer.mockImplementationOnce(async () => {
    await pending;
    return { success: false, error_message: 'sync cancelled' };
  });
  await act(async () => {
    fireEvent.click(retry);
    await vi.dynamicImportSettled();
  });
  expect(host.listen).toHaveBeenCalledWith(SYNC_PROGRESS_EVENT, expect.any(Function));
  expect(useGlobalSyncStore.getState()).toMatchObject({ isSyncing: true, source: 'data-governance' });
  expect(transfer).not.toHaveBeenCalled();
  const submitted = stage === 'submitted';
  if (submitted) {
    await act(async () => {
      ready();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'download' }));
  }
  const cancel = screen.getByText(data.sync_settings.cancel_sync, { selector: 'button' });
  expect(cancel).toBeEnabled();
  await act(async () => {
    fireEvent.click(cancel);
    await vi.dynamicImportSettled();
  });
  const cancellations = host.invoke.mock.calls.filter(([name]) => name === 'data_governance_cancel_sync');
  expect(cancellations).toHaveLength(submitted ? 1 : 0);
  expect(useGlobalSyncStore.getState().isSyncing).toBe(submitted);
  await act(async () => {
    ready();
    finish();
    await vi.advanceTimersByTimeAsync(listenerTimeoutMs + 1);
  });
  expect(transfer).toHaveBeenCalledTimes(submitted ? 1 : 0);
  expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  expect(screen.queryByTestId('sync-terminal-error-banner')).toBeNull();
});

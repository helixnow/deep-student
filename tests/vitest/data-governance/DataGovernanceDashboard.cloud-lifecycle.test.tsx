import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataGovernanceDashboard } from '@/features/settings/components/DataGovernanceDashboard';
import { createFailedSyncProgress, performAutoSyncOnce, useAutoSyncStore, useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY } from '@/utils/cloudStorageApi';
import data from '@/locales/en-US/data.json';
import common from '@/locales/en-US/common.json';
import sync from '@/locales/en-US/sync.json';
import cloudStorage from '@/locales/en-US/cloudStorage.json';

// Keep the actual entry points, configuration cache, command adapters and stores.
// Only the host transport, notification sink and unrelated panels are substituted.
const host = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), paired: vi.fn(), listen: vi.fn(),
}));
vi.mock('react-i18next', () => vi.importActual(process.cwd() + '/node_modules/react-i18next/dist/es/index.js'));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: host.listen }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: host.notify }));
vi.mock('@/shared/studyTimeSession', () => ({ checkpointStudyTime: vi.fn() }));
vi.mock('@/features/settings/components/MediaCacheSection', () => ({ MediaCacheSection: () => null }));
vi.mock('@/features/settings/components/IndexMaintenanceSection', () => ({ LanceOptimizationPanel: () => null }));
vi.mock('@/features/settings/components/data-governance/UnsyncedItemsPanel', () => ({ UnsyncedItemsPanel: () => null }));
vi.mock('@/features/settings/components/data-governance/RecordConflictsPanel', () => ({ RecordConflictsPanel: () => null }));
vi.mock('@/features/settings/components/DevicePairingSection', () => ({
  DevicePairingSection: ({ onRunSync }: { onRunSync: (direction: 'download') => Promise<boolean> }) => (
    <button onClick={() => void onRunSync('download').then(host.paired)}>Pair and download</button>
  ),
}));

const i18n = createInstance();
const labels = data.governance;
const account = (username: string) => ({
  provider: 'webdav', root: 'shared',
  webdav: { endpoint: 'https://dav.example.test', username },
});
const ok = { success: true, error_message: null, skipped_changes: 0, conflicts_detected: 0 };
let target = account('first');
const gap = vi.fn();
const transfer = vi.fn();
const quarantine = vi.fn();
const counts = vi.fn();
const cancel = vi.fn();
const load = vi.fn();
const status = vi.fn();
const healthy = {
  databases: [{ id: 'vfs', has_change_log: true, pending_changes: 0, synced_changes: 2 }],
  device_id: 'device', total_pending_changes: 0, total_synced_changes: 2,
};

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { data, common, sync, cloudStorage } } });
  target = account('first');
  localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(target));
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState());
  useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
  load.mockImplementation(() => ({ configured: true, config: target }));
  gap.mockResolvedValue({ has_gap: false });
  transfer.mockResolvedValue(ok);
  quarantine.mockResolvedValue([]);
  counts.mockResolvedValue({ total_groups: 0, total_rows: 0, per_database: {} });
  cancel.mockResolvedValue(false);
  status.mockResolvedValue(healthy);
  host.listen.mockResolvedValue(() => {});
  host.invoke.mockImplementation(async (command, args) => {
    switch (command) {
      case 'cloud_config_ssot_get': return load();
      case 'secure_get_cloud_credentials': return { webdavPasswordConfigured: true };
      case 'cloud_sync_get_device_id': return 'device';
      case 'get_backup_config': return { autoBackupEnabled: false, maxBackupCount: 10, autoBackupIntervalHours: 24 };
      case 'data_governance_run_backup': return { job_id: 'local-copy' };
      case 'data_governance_get_maintenance_status': return { is_in_maintenance_mode: false };
      case 'data_governance_list_backup_jobs':
      case 'data_governance_list_resumable_jobs':
      case 'data_governance_get_backup_list': return [];
      case 'data_governance_get_audit_logs': return { logs: [], total: 0 };
      case 'data_governance_get_sync_status': return status();
      case 'data_governance_detect_conflicts': return {
        has_conflicts: false, needs_migration: false, record_conflict_count: 0, database_conflicts: [],
      };
      case 'data_governance_detect_prune_gap': return gap(args);
      case 'data_governance_run_sync_with_progress': return transfer(args);
      case 'data_governance_cancel_sync': return cancel();
      case 'data_governance_list_quarantine': return quarantine(args);
      case 'data_governance_count_record_conflicts': return counts();
      default: return null;
    }
  });
});

afterEach(() => {
  cleanup();
  useAutoSyncStore.getState().setEnabled(false);
  useGlobalSyncStore.getState().setUnresolvedConflictCount(0);
  localStorage.removeItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY);
});

const button = (name: string) => screen.getByRole('button', { name });
const click = async (control: HTMLElement) => { await act(async () => { fireEvent.click(control); }); };
async function openSync() {
  const view = render(
    <I18nextProvider i18n={i18n}>
      <DataGovernanceDashboard embedded tabTarget={{ tab: 'sync', requestId: 1 }} />
    </I18nextProvider>,
  );
  await waitFor(() => expect(button(labels.sync_download)).toBeEnabled());
  host.notify.mockClear();
  return view;
}

describe('sync completion receipts', () => {
  it.each(['unreadable', 'malformed', 'outstanding', 'skipped', 'warning', 'conflicts', 'count failed', 'complete'])(
    'returns an honest result to pairing when the completion check is %s', async state => {
      await openSync();
      if (state === 'unreadable') quarantine.mockRejectedValue(new Error('storage unavailable'));
      if (state === 'malformed') quarantine.mockResolvedValue(null);
      if (state === 'outstanding') quarantine.mockResolvedValue([{ id: 31 }]);
      if (state === 'skipped') transfer.mockResolvedValue({ ...ok, skipped_changes: 2 });
      if (state === 'warning') transfer.mockResolvedValue({ ...ok, error_message: 'media sync incomplete' });
      if (state === 'conflicts') transfer.mockResolvedValue({ ...ok, conflicts_detected: 3 });
      if (state === 'count failed') counts.mockRejectedValue(new Error('conflict database busy'));
      await click(button('Pair and download'));
      expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'download' }));
      expect(host.paired).toHaveBeenCalledExactlyOnceWith(state === 'complete');
      const statuses = host.notify.mock.calls.map(([severity]) => severity);
      if (state === 'complete') {
        expect(statuses).toEqual(['success']);
      } else {
        expect(statuses).toContain('warning');
        expect(statuses).not.toContain('success');
      }
      if (state === 'unreadable' || state === 'malformed') {
        expect(host.notify).toHaveBeenCalledWith('warning', labels.quarantine_read_error);
      }
      expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
      expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
      expect(button(labels.sync_download)).toBeEnabled();
    },
  );

  it.each(['skipped', 'warning', 'quarantine', 'unreadable', 'conflicts', 'count failed', 'complete'])(
    'checks the same %s receipt on an automatic run', async state => {
      if (state === 'skipped') transfer.mockResolvedValue({ ...ok, skipped_changes: 2 });
      if (state === 'warning') transfer.mockResolvedValue({ ...ok, error_message: 'media sync incomplete' });
      if (state === 'quarantine') quarantine.mockResolvedValue([{ id: 31 }]);
      if (state === 'unreadable') quarantine.mockRejectedValue(new Error('storage unavailable'));
      if (state === 'conflicts') counts.mockResolvedValue({ total_groups: 3, per_database: {} });
      if (state === 'count failed') counts.mockRejectedValue(new Error('conflict database busy'));
      expect(await performAutoSyncOnce()).toBe(state === 'complete' ? 'success' : 'failure');
      expect(transfer).toHaveBeenCalledOnce();
      expect(host.notify).not.toHaveBeenCalled();
      expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    },
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(release => { resolve = release; });
  return { promise, resolve };
}

describe('preflight and cancellation', () => {
  it.each(['manual', 'automatic'])('blocks the %s write if the destination account changes during history lookup', async mode => {
    await openSync();
    gap.mockImplementationOnce(async () => {
      target = account('second');
      return { has_gap: false };
    });
    if (mode === 'manual') {
      await click(button(labels.sync_download));
    } else {
      await act(async () => { await performAutoSyncOnce(); });
    }
    expect(gap).toHaveBeenCalledOnce();
    expect(transfer).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });

  it('blocks a manual sync if a cloud draft was edited after the first target check', async () => {
    await openSync();
    gap.mockImplementationOnce(async () => {
      useGlobalSyncStore.getState().setHasUnsavedCloudDraft(true);
      return { has_gap: false };
    });
    await click(button(labels.sync_download));
    expect(transfer).not.toHaveBeenCalled();
    expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  });

  it.each(['configuration', 'history'])('cancels a pending %s check immediately and ignores its late response after another sync', async stage => {
    await openSync();
    const pending = deferred<unknown>();
    const lookup = stage === 'configuration' ? load : gap;
    lookup.mockReturnValueOnce(pending.promise);
    await click(button(labels.sync_download));
    expect(button(labels.sync_upload)).toBeDisabled();
    await click(button(data.sync_settings.cancel_sync));
    const released = !useGlobalSyncStore.getState().isSyncing;
    if (released) await click(button(labels.sync_upload));
    await act(async () => pending.resolve(stage === 'configuration' ? { configured: true, config: target } : { has_gap: false }));
    expect(released).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(host.notify).toHaveBeenCalledWith('info', labels.sync_cancelled);
    expect(transfer.mock.calls.map(([args]) => args.direction)).toEqual(['upload']);
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });

  it('does not offer host cancellation after transfer has committed and only checks remain', async () => {
    await openSync();
    const check = deferred<unknown[]>();
    quarantine.mockReturnValueOnce(check.promise);
    await click(button(labels.sync_upload));
    expect(transfer).toHaveBeenCalledOnce();
    const cancellable = screen.queryByRole('button', { name: data.sync_settings.cancel_sync });
    await act(async () => check.resolve([]));
    expect(cancellable).toBeNull();
    expect(button(labels.sync_upload)).toBeEnabled();
  });

  it('reserves the store while an automatic run reads the target and honours cancel before host submission', async () => {
    await openSync();
    const pending = deferred<unknown>();
    load.mockReturnValueOnce(pending.promise);
    let tick!: Promise<string>;
    await act(async () => { tick = performAutoSyncOnce(); });
    await waitFor(() => expect(load).toHaveReturnedWith(pending.promise));
    const disabled = button(labels.sync_upload).hasAttribute('disabled');
    if (disabled) await click(button(data.sync_settings.cancel_sync));
    else await click(button(labels.sync_upload));
    await act(async () => {
      pending.resolve({ configured: true, config: target });
      await tick;
    });
    expect(disabled).toBe(true);
    expect(transfer).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(button(labels.sync_upload)).toBeEnabled();
  });

  it('keeps a later request pending when a previous cancel command was refused late', async () => {
    const first = deferred<boolean>();
    cancel.mockReturnValueOnce(first.promise).mockResolvedValueOnce(true);
    const store = useGlobalSyncStore.getState();
    store.beginSync('test');
    const pending = store.requestCancel();
    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    store.endSync();
    store.beginSync('test');
    await store.requestCancel();
    first.resolve(false);
    await pending;
    expect(useGlobalSyncStore.getState().cancelRequested).toBe(true);
    store.endSync();
  });

  it('does not send an obsolete cancellation when a new command acquires the same entry before the API is loaded', async () => {
    const store = useGlobalSyncStore.getState();
    store.beginSync('test');
    const pending = store.requestCancel();
    store.endSync();
    store.beginSync('test');
    await pending;
    expect(cancel).not.toHaveBeenCalled();
    store.endSync();
  });
});

describe('reporting and recovery', () => {
  it.each(['reject', 'partial'])('withholds completion if the local status refresh is %s', async state => {
    await openSync();
    status.mockClear();
    if (state === 'reject') status.mockRejectedValue(new Error('status read failed'));
    else status.mockResolvedValue({ ...healthy, partial: true, errors: ['vfs'] });
    await click(button('Pair and download'));
    expect(host.paired).toHaveBeenCalledExactlyOnceWith(false);
    expect(host.notify.mock.calls.map(([severity]) => severity)).not.toContain('success');
    expect(status).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(button(labels.sync_download)).toBeEnabled();
  });

  it('does not call a clean manifest conflict-free if record counts cannot be read', async () => {
    await openSync();
    counts.mockRejectedValue(new Error('conflict database unavailable'));
    await click(button(labels.detect_conflicts));
    expect(host.notify.mock.calls.map(([severity]) => severity)).toEqual(['warning']);
  });

  it('does not offer a guessed two-way retry for an error from the pairing entry', async () => {
    const store = useGlobalSyncStore.getState();
    store.beginSync('cloud-pairing');
    store.endSync(createFailedSyncProgress(null, 'first pull interrupted'));
    await openSync();
    expect(screen.getByTestId('sync-terminal-error-banner')).toBeVisible();
    expect(screen.queryByTestId('sync-terminal-retry-btn')).toBeNull();
  });

  it('shows the error and retry only for the failed account, including after opening another account and returning', async () => {
    transfer.mockRejectedValueOnce(new Error('first account interrupted'));
    const first = await openSync();
    await click(button(labels.sync_download));
    expect(screen.getByTestId('sync-terminal-retry-btn')).toBeEnabled();
    first.unmount();
    target = account('second');
    localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(target));
    const second = await openSync();
    expect(screen.queryByTestId('sync-terminal-error-banner')).toBeNull();
    second.unmount();
    target = account('first');
    localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(target));
    await openSync();
    await click(screen.getByTestId('sync-terminal-retry-btn'));
    expect(transfer.mock.calls.map(([args]) => [args.direction, args.cloudConfig.webdav.username]))
      .toEqual([['download', 'first'], ['download', 'first']]);
  });

  it('prevents an old account completion from acknowledging a newly paired target', async () => {
    const pending = deferred<typeof ok>();
    transfer.mockReturnValueOnce(pending.promise);
    const first = await openSync();
    await click(button('Pair and download'));
    first.unmount();
    target = account('second');
    localStorage.setItem(CLOUD_STORAGE_CONFIG_V2_STORAGE_KEY, JSON.stringify(target));
    render(<I18nextProvider i18n={i18n}>
      <DataGovernanceDashboard embedded tabTarget={{ tab: 'sync', requestId: 2 }} />
    </I18nextProvider>);
    await screen.findByTestId('active-sync-progress-panel');
    await act(async () => pending.resolve(ok));
    expect(host.paired).toHaveBeenCalledExactlyOnceWith(false);
    expect(host.notify.mock.calls.map(([severity]) => severity)).not.toContain('success');
    expect(button(labels.sync_upload)).toBeEnabled();
  });

  it('keeps a running manual sync in maintenance across a dashboard remount until its owner finishes', async () => {
    const pending = deferred<typeof ok>();
    transfer.mockReturnValueOnce(pending.promise);
    const first = await openSync();
    await click(button(labels.sync_download));
    const generation = useSystemStatusStore.getState().maintenanceGeneration;
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(true);
    first.unmount();
    render(<I18nextProvider i18n={i18n}>
      <DataGovernanceDashboard embedded tabTarget={{ tab: 'sync', requestId: 2 }} />
    </I18nextProvider>);
    await screen.findByTestId('active-sync-progress-panel');
    await act(async () => {});
    const active = useSystemStatusStore.getState();
    await act(async () => pending.resolve(ok));
    expect(active).toMatchObject({ maintenanceMode: true, maintenanceGeneration: generation });
    expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  });

  it('does not cancel a different task when the current host rejects cancellation', async () => {
    const pending = deferred<typeof ok>();
    transfer.mockReturnValueOnce(pending.promise);
    cancel.mockRejectedValueOnce(new Error('disconnected'));
    await openSync();
    await click(button(labels.sync_download));
    await click(button(data.sync_settings.cancel_sync));
    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(button(data.sync_settings.cancel_sync)).toBeEnabled();
    await act(async () => pending.resolve(ok));
    expect(host.notify).toHaveBeenCalledWith('warning', labels.backup_cancel_failed);
    expect(transfer).toHaveBeenCalledOnce();
    expect(button(labels.sync_download)).toBeEnabled();
  });
});

it('allows a failed completion check to be retried without submitting the transfer again', async () => {
  await openSync();
  quarantine.mockRejectedValue(new Error('temporarily unavailable'));
  await click(button(labels.sync_download));
  const check = screen.getByTestId('sync-verification-warning');
  expect(check).toHaveTextContent(labels.quarantine_read_error);
  expect(screen.queryByTestId('sync-terminal-retry-btn')).toBeNull();
  const pending = deferred<unknown[]>();
  quarantine.mockResolvedValue([]).mockReturnValueOnce(pending.promise);
  const reload = button(labels.quarantine_reload);
  reload.focus();
  await click(reload);
  expect(reload).toBeDisabled();
  await act(async () => pending.resolve([]));
  expect(screen.queryByTestId('sync-verification-warning')).toBeNull();
  expect(screen.getByRole('tabpanel', { name: labels.tab_sync })).toHaveFocus();
  expect(transfer).toHaveBeenCalledOnce();
  expect(button(labels.sync_upload)).toBeEnabled();
});

it('does not give the replacement account an automatic success for the previous account', async () => {
  transfer.mockImplementationOnce(async () => {
    target = account('second');
    return ok;
  });
  const outcome = await performAutoSyncOnce();
  expect(transfer).toHaveBeenCalledOnce();
  expect(transfer.mock.calls[0][0].cloudConfig.webdav.username).toBe('first');
  expect(outcome).not.toBe('success');
});

it('keeps the newer conflict badge when a boot-time query resolves after manual adjudication', async () => {
  const pending = deferred<unknown>();
  counts.mockReturnValueOnce(pending.promise);
  const store = useGlobalSyncStore.getState();
  const stale = store.refreshUnresolvedConflictCount();
  await waitFor(() => expect(counts).toHaveBeenCalledOnce());
  store.setUnresolvedConflictCount(2, { vfs: { groups: 2, rows: 4 } });
  pending.resolve({ total_groups: 0, per_database: {} });
  await stale;
  expect(useGlobalSyncStore.getState().unresolvedConflictCount).toBe(2);
  expect(localStorage.getItem('dstu-unresolved-conflicts-v1')).toBe('2');
});

it('waits for a slow authoritative target check before acknowledging a transfer after the account was cleared', async () => {
  const pending = deferred<unknown>();
  await openSync();
  transfer.mockImplementationOnce(async () => {
    load.mockReturnValueOnce(pending.promise).mockResolvedValue({ configured: false });
    return ok;
  });
  await click(button('Pair and download'));
  const settledEarly = host.paired.mock.calls.length;
  await act(async () => pending.resolve({ configured: false }));
  expect(settledEarly).toBe(0);
  expect(host.paired).toHaveBeenCalledExactlyOnceWith(false);
  expect(host.notify.mock.calls.map(([severity]) => severity)).not.toContain('success');
  expect(transfer).toHaveBeenCalledOnce();
});

it('waits for the real local backup entry to release maintenance before a new transfer', async () => {
  await openSync();
  await click(screen.getByRole('tab', { name: labels.tab_backup }));
  await click(button(labels.create_restore_point));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'local-copy' }));
  const progress = host.listen.mock.calls.find(([event]) => event === 'backup-job-progress')?.[1];
  expect(progress).toBeTypeOf('function');
  const generation = useSystemStatusStore.getState().maintenanceGeneration;
  await click(screen.getByRole('tab', { name: labels.tab_sync }));
  await click(button(labels.sync_download));
  expect(await performAutoSyncOnce()).toBe('skipped_busy');
  expect(transfer).not.toHaveBeenCalled();
  expect(gap).not.toHaveBeenCalled();
  expect(useSystemStatusStore.getState()).toMatchObject({ maintenanceMode: true, maintenanceGeneration: generation });
  await act(async () => progress({ payload: {
    job_id: 'local-copy', kind: 'export', status: 'completed', phase: 'completed', progress: 100,
    result: { success: true, requires_restart: false },
  } }));
  await waitFor(() => expect(useSystemStatusStore.getState().maintenanceMode).toBe(false));
  await click(button(labels.sync_download));
  expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: 'download' }));
});

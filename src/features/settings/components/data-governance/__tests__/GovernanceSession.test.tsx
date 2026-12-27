import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DATA_GOVERNANCE_EVENTS } from '@/events/dataGovernance';
import { dispatchTypedEvent } from '@/events/registry';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { DataGovernanceDashboard } from '../../DataGovernanceDashboard';
import type { SyncTabProps } from '../SyncTab';

const { api, notify, translate } = vi.hoisted(() => ({
  api: {
    getMigrationStatus: vi.fn().mockResolvedValue({ all_healthy: true, databases: [] }),
    runHealthCheck: vi.fn().mockResolvedValue({ overall_healthy: true, databases: [] }),
    getAuditLogs: vi.fn().mockResolvedValue([]),
    listBackupJobs: vi.fn().mockResolvedValue([]),
    listResumableJobs: vi.fn().mockResolvedValue([]),
    getBackupList: vi.fn(),
    getMaintenanceStatus: vi.fn(),
    getBackupJob: vi.fn().mockResolvedValue(null),
    restoreBackup: vi.fn(),
    listenBackupProgress: vi.fn(),
    listenResumable: vi.fn().mockResolvedValue(() => {}),
    checkDiskSpaceForRestore: vi.fn().mockResolvedValue({ has_enough_space: true, managed_record_count: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue({ is_syncing: false, total_pending_changes: 0, databases: [] }),
    detectConflicts: vi.fn(),
    loadDestination: vi.fn(),
    countRecordConflicts: vi.fn().mockResolvedValue({ total_groups: 0 }),
  },
  notify: vi.fn(),
  translate: (key: string) => key,
}));

vi.mock('@/api/dataGovernance', async original => ({
  ...await original<typeof import('@/api/dataGovernance')>(),
  DataGovernanceApi: api,
  getBackupConfig: vi.fn().mockResolvedValue({ autoBackupEnabled: false, autoBackupIntervalHours: 24 }),
}));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: translate }),
}));
vi.mock('@tauri-apps/api/event', async original => ({
  ...await original<typeof import('@tauri-apps/api/event')>(),
  listen: (name: string, listener: unknown) => name === 'backup-jobs-resumable'
    ? api.listenResumable(listener) : Promise.resolve(() => {}),
}));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/utils/cloudStorageApi', async original => ({
  ...await original<typeof import('@/utils/cloudStorageApi')>(),
  resolveCloudStorageConfig: vi.fn().mockResolvedValue(null),
  loadStoredCloudStorageConfigSafe: () => null,
  loadStoredCloudStorageConfigWithCredentials: api.loadDestination,
}));
vi.mock('../OverviewTab', () => ({ OverviewTab: () => null }));
vi.mock('../DataMaintenanceSection', () => ({ DataMaintenanceSection: () => null }));
vi.mock('@/features/data-recovery/RecoveryCenter', () => ({ RecoveryCenter: () => null }));
vi.mock('../SyncTab', () => ({
  SyncTab: ({ conflicts, onDetectConflicts, loading, externalConflictFocusSignal }: SyncTabProps) => (
    <button disabled={loading} onClick={onDetectConflicts}>
      Check {externalConflictFocusSignal} ({conflicts?.record_conflict_count ?? 0})
    </button>
  ),
}));

const created = '2026-02-07T12:00:00Z';
const idle = { is_in_maintenance_mode: false };
const release = vi.fn();
let progress: (event: unknown) => void;
const barrier = () => {
  const { maintenanceGeneration, maintenanceMode, maintenanceRequiresRestart } = useSystemStatusStore.getState();
  return { maintenanceGeneration, maintenanceMode, maintenanceRequiresRestart };
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getAuditLogs.mockReset().mockResolvedValue([]);
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState(), true);
  api.getMaintenanceStatus.mockReset().mockResolvedValue(idle);
  api.restoreBackup.mockReset().mockResolvedValue({ job_id: 'job-B' });
  api.listenBackupProgress.mockImplementation(async (_id, receive) => {
    progress = receive;
    return release;
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState(), true);
});

async function startRestore(path: 'space-A' | 'space-B') {
  const tab = path === 'space-A' ? 'backup' : 'recovery';
  api.getBackupList.mockResolvedValue([{
    path, created_at: created, size: 2048, backup_type: 'full', restorable: true, databases: ['vfs'],
  }]);
  const view = render(<DataGovernanceDashboard embedded tabTarget={{ tab, requestId: 1 }} />);
  const name = tab === 'backup' ? 'data:governance.restore' : 'data:governance.restore_snapshot_aria';
  const [open] = await screen.findAllByRole('button', { name });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  const dialog = within(await screen.findByRole('alertdialog'));
  const confirm = dialog.getByRole('button', { name: 'data:governance.restore' });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  await waitFor(() => expect(api.restoreBackup).toHaveBeenLastCalledWith(path));
  return view;
}

it.each(['accepted', 'rejected', 'running', 'unavailable'])(
  'keeps the next restore in charge when the previous reply is late (%s)', async scenario => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    api.restoreBackup.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    (await startRestore('space-A')).unmount();
    const view = await startRestore('space-B');
    const accept = () => act(async () => second.resolve({ job_id: 'job-B' }));
    const waiting = scenario === 'accepted' || scenario === 'rejected';
    if (!waiting) await accept();
    if (scenario === 'running') {
      api.getMaintenanceStatus.mockResolvedValueOnce({
        is_in_maintenance_mode: true, current_operation: { kind: 'restore', operation_id: 'job-B' },
      });
    } else if (scenario === 'unavailable') {
      api.getMaintenanceStatus.mockRejectedValueOnce(new Error('status unavailable'));
    }
    const current = barrier();
    expect(current).toMatchObject({ maintenanceMode: true, maintenanceRequiresRestart: false });
    notify.mockClear();
    api.getMaintenanceStatus.mockClear();
    await act(async () => {
      if (scenario === 'accepted') first.resolve({ job_id: 'job-A' });
      else first.reject(new Error('old restore failed'));
    });
    expect.soft(barrier()).toEqual(current);
    expect.soft(api.getMaintenanceStatus).not.toHaveBeenCalled();
    expect.soft(notify).not.toHaveBeenCalled();
    if (waiting) await accept();
    expect(api.listenBackupProgress.mock.calls.map(([id]) => id)).toEqual(['job-B']);
    expect.soft(barrier()).toEqual(current);

    const completed = {
      job_id: 'job-B', kind: 'import', status: 'completed', phase: 'completed', progress: 100,
      result: { success: true, requires_restart: true, stats: {} },
    };
    act(() => progress({ ...completed, job_id: 'job-A' }));
    expect(release).not.toHaveBeenCalled();
    act(() => progress(completed));
    const finished = barrier();
    expect(finished).toMatchObject({ maintenanceMode: true, maintenanceRequiresRestart: true });
    act(() => progress(completed));
    expect(barrier()).toEqual(finished);
    view.unmount();
    expect(release).toHaveBeenCalledTimes(1);
  },
);

it.each([false, true])('releases idle maintenance without a successor (unmounted %s)', async unmounted => {
  const first = Promise.withResolvers<unknown>();
  api.restoreBackup.mockReturnValueOnce(first.promise);
  const view = await startRestore('space-A');
  expect(barrier().maintenanceMode).toBe(true);
  if (unmounted) view.unmount();
  await act(async () => first.reject(new Error('start failed')));
  expect(barrier()).toMatchObject({ maintenanceMode: false, maintenanceRequiresRestart: false });
  expect(api.listenBackupProgress).not.toHaveBeenCalled();
});

it('checks ownership again when a maintenance read settles after a handoff', async () => {
  const first = Promise.withResolvers<unknown>();
  const status = Promise.withResolvers<unknown>();
  api.restoreBackup.mockReturnValueOnce(first.promise);
  const view = await startRestore('space-A');
  api.getMaintenanceStatus.mockClear().mockReturnValueOnce(status.promise);
  await act(async () => first.reject(new Error('start failed')));
  expect(api.getMaintenanceStatus).toHaveBeenCalledOnce();
  view.unmount();
  await startRestore('space-B');
  const active = barrier();
  await act(async () => status.resolve(idle));
  expect(barrier()).toEqual(active);
});

it('keeps the host job selected by a reconnect when a previous start fails', async () => {
  const first = Promise.withResolvers<unknown>();
  api.restoreBackup.mockReturnValueOnce(first.promise);
  (await startRestore('space-A')).unmount();
  api.listBackupJobs.mockResolvedValueOnce(['old', 'job-B'].map(job_id => ({
    job_id, kind: 'import', status: 'running', phase: 'restore', progress: 10, created_at: created,
  })));
  api.getMaintenanceStatus.mockResolvedValueOnce({
    is_in_maintenance_mode: true, current_operation: { kind: 'restore', operation_id: 'job-B' },
  });
  const view = render(<DataGovernanceDashboard embedded />);
  await waitFor(() => expect(api.getBackupJob).toHaveBeenCalledWith('job-B'));
  const current = barrier();
  expect(current).toMatchObject({ maintenanceMode: true, maintenanceRequiresRestart: false });
  await act(async () => first.reject(new Error('old start failed')));
  expect(barrier()).toEqual(current);
  expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith('space-A');
  expect(release).not.toHaveBeenCalled();
  view.unmount();
  expect(release).toHaveBeenCalledOnce();
});

it('discards a terminal event from a mounted panel after maintenance changes hands', async () => {
  api.restoreBackup.mockResolvedValueOnce({ job_id: 'job-A' });
  const view = await startRestore('space-A');
  await waitFor(() => expect(api.getBackupJob).toHaveBeenCalledWith('job-A'));
  act(() => useSystemStatusStore.getState().enterMaintenanceMode('another restore'));
  const current = barrier();
  notify.mockClear();
  act(() => progress({
    job_id: 'job-A', kind: 'import', status: 'completed', phase: 'completed', progress: 100,
    result: { success: true, requires_restart: true, stats: {} },
  }));
  expect(barrier()).toEqual(current);
  expect(notify).not.toHaveBeenCalled();
  view.unmount();
  expect(release).toHaveBeenCalledOnce();
});

it.each(['resolve', 'reject'])('retires the previous conflict check when the destination changes (%s)', async reply => {
  const old = Promise.withResolvers<unknown>();
  const current = Promise.withResolvers<unknown>();
  const first = { provider: 'webdav', root: 'first' };
  const next = { provider: 'webdav', root: 'second' };
  api.loadDestination.mockReset().mockResolvedValueOnce(first).mockResolvedValue(next);
  api.detectConflicts.mockReset().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const view = render(<DataGovernanceDashboard embedded />);
  act(() => dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.JUMP_TO_CONFLICTS));
  const check = await screen.findByRole('button', { name: 'Check 1 (0)' });
  await waitFor(() => expect(check).toBeEnabled());
  fireEvent.click(check);
  await waitFor(() => expect(api.detectConflicts).toHaveBeenCalledWith(undefined, first));
  notify.mockClear();
  await act(async () => dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.CLOUD_CONFIG_CHANGED));
  expect(check).toBeEnabled();
  fireEvent.click(check);
  await waitFor(() => expect(api.detectConflicts).toHaveBeenCalledWith(undefined, next));
  await act(async () => {
    if (reply === 'resolve') old.resolve({ record_conflict_count: 7 });
    else old.reject(new Error('old destination unavailable'));
  });
  expect(notify).not.toHaveBeenCalled();
  expect(check).toBeDisabled();
  expect(check).toHaveTextContent('Check 1 (0)');
  await act(async () => current.resolve({ record_conflict_count: 2 }));
  await waitFor(() => expect(check).toHaveTextContent('Check 1 (2)'));
  expect(check).toBeEnabled();
  view.unmount();
  api.getSyncStatus.mockClear();
  act(() => dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.LOCAL_CHANGE));
  expect(api.getSyncStatus).not.toHaveBeenCalled();
});

it('keeps the newest audit page and navigation request when an older page fails', async () => {
  const pending = Promise.withResolvers<unknown>();
  const page = (id: string) => ({
    logs: [{ id, target: id, operation_type: 'Backup', status: 'Completed', timestamp: created }],
    total: 2,
  });
  api.getAuditLogs.mockResolvedValue(page('first'));
  const audit = (requestId: number) => (
    <DataGovernanceDashboard embedded tabTarget={{ tab: 'audit', requestId }} />
  );
  const view = render(audit(1));
  const more = { name: 'data:governance.audit_load_more' };
  const button = await screen.findByRole('button', more);
  await waitFor(() => expect(button).toBeEnabled());
  api.getAuditLogs.mockReturnValueOnce(pending.promise);
  fireEvent.click(button);
  expect(api.getAuditLogs).toHaveBeenLastCalledWith(undefined, undefined, 50, 1);
  act(() => dispatchTypedEvent(DATA_GOVERNANCE_EVENTS.JUMP_TO_CONFLICTS));
  view.rerender(audit(1));
  expect(screen.getByRole('tab', { name: 'data:governance.tab_sync' })).toHaveAttribute('aria-selected', 'true');

  api.getAuditLogs.mockResolvedValue(page('latest'));
  view.rerender(audit(2));
  await screen.findAllByText('latest');
  expect.soft(screen.getByRole('button', more)).toBeEnabled();
  notify.mockClear();
  await act(async () => pending.reject(new Error('previous audit page unavailable')));
  expect(notify).not.toHaveBeenCalled();
  expect(screen.queryByText('first')).toBeNull();
});

it('detaches a resumable-job subscription that registers after unmount', async () => {
  const subscription = Promise.withResolvers<() => void>();
  const unsubscribe = vi.fn();
  api.listenResumable.mockReturnValueOnce(subscription.promise);
  const view = render(<DataGovernanceDashboard embedded />);
  expect(api.listenResumable).toHaveBeenCalledOnce();
  const listener = api.listenResumable.mock.calls[0][0];
  view.unmount();
  await act(async () => subscription.resolve(unsubscribe));
  expect(unsubscribe).toHaveBeenCalledOnce();
  notify.mockClear();
  act(() => listener({ payload: ['late-job'] }));
  expect(notify).not.toHaveBeenCalled();
  expect(api.listResumableJobs).not.toHaveBeenCalled();
});

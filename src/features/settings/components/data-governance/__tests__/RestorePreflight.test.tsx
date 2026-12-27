import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupJobEvent } from '@/api/dataGovernance';
import { DataGovernanceDashboard } from '../../DataGovernanceDashboard';

const { api, listener, translate } = vi.hoisted(() => ({
  api: {
    getMigrationStatus: vi.fn().mockResolvedValue({ all_healthy: true, databases: [] }),
    runHealthCheck: vi.fn().mockResolvedValue({ overall_healthy: true, databases: [] }),
    listBackupJobs: vi.fn().mockResolvedValue([]),
    listResumableJobs: vi.fn().mockResolvedValue([]),
    getMaintenanceStatus: vi.fn().mockResolvedValue({ is_in_maintenance_mode: false }),
    getBackupList: vi.fn(),
    getSyncStatus: vi.fn(),
    checkDiskSpaceForRestore: vi.fn(),
    restoreBackup: vi.fn().mockResolvedValue({ job_id: 'restore-job' }),
    importZip: vi.fn().mockResolvedValue({ job_id: 'import-job' }),
  },
  listener: {
    startListening: vi.fn(), stopListening: vi.fn(),
    onComplete: null as ((event: BackupJobEvent) => void) | null,
  },
  translate: (key: string) => key,
}));

vi.mock('@/api/dataGovernance', () => ({
  DataGovernanceApi: api,
  getBackupConfig: vi.fn().mockResolvedValue({ autoBackupEnabled: false, autoBackupIntervalHours: 24 }),
  setBackupConfig: vi.fn(), BACKUP_JOB_PROGRESS_EVENT: 'backup-job-progress',
}));
vi.mock('@/hooks/useBackupJobListener', () => ({
  useBackupJobListener: ({ onComplete }: { onComplete: (event: BackupJobEvent) => void }) => {
    listener.onComplete = onComplete;
    return listener;
  },
}));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: translate }),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn().mockResolvedValue('lesson.zip'), save: vi.fn() }));
vi.mock('@/utils/cloudStorageApi', () => ({
  loadStoredCloudStorageConfigSafe: () => null,
  loadStoredCloudStorageConfigWithCredentials: vi.fn().mockResolvedValue(null),
  isImportedArchiveSlotRestorable: (stats?: { restorable: boolean }) => stats?.restorable === true,
}));
vi.mock('../OverviewTab', () => ({ OverviewTab: () => null }));
vi.mock('../SyncTab', () => ({ SyncTab: () => null }));
vi.mock('../DataMaintenanceSection', () => ({ DataMaintenanceSection: () => null }));
vi.mock('@/features/data-recovery/RecoveryCenter', () => ({ RecoveryCenter: () => null }));

const snapshot = {
  path: 'lesson', created_at: '2026-02-07T12:00:00Z', size: 2048,
  backup_type: 'full', restorable: true, databases: ['vfs'],
};
const idle = { is_syncing: false, has_pending_changes: false, total_pending_changes: 0, databases: [] };
const pendingChanges = (count: number) => ({ ...idle, has_pending_changes: true, total_pending_changes: count });
const enoughSpace = { has_enough_space: true, managed_record_count: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  api.getBackupList.mockResolvedValue([snapshot]);
  api.getSyncStatus.mockResolvedValue(idle);
  api.checkDiskSpaceForRestore.mockResolvedValue(enoughSpace);
});

async function openConfirmation(entry: 'backup' | 'recovery' | 'import', pendingCount?: number) {
  if (pendingCount !== undefined) api.getSyncStatus.mockResolvedValue(pendingChanges(pendingCount));
  const fromImport = entry === 'import';
  if (fromImport) {
    const button = { name: 'data:governance.import_button' };
    const start = await screen.findByRole('button', button);
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    const choose = within(await screen.findByRole('dialog')).getByRole('button', button);
    await waitFor(() => expect(choose).toBeEnabled());
    fireEvent.click(choose);
    await waitFor(() => expect(listener.startListening).toHaveBeenCalledWith('import-job'));
    await act(async () => listener.onComplete!({
      job_id: 'import-job', kind: 'import', status: 'completed', phase: 'completed', progress: 100,
      processed_items: 1, total_items: 1, cancellable: false, created_at: snapshot.created_at,
      result: { success: true, requires_restart: false, stats: {
        backup_id: snapshot.path, recovery_kind: 'disaster_recovery', restorable: true,
      } },
    }));
    listener.startListening.mockClear();
  } else {
    const name = entry === 'backup' ? 'data:governance.restore' : 'data:governance.restore_snapshot_aria';
    const [restore] = await screen.findAllByRole('button', { name });
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(restore);
  }
  const dialog = within(await screen.findByRole('alertdialog'));
  const confirm = dialog.getByRole('button', { name: fromImport ? 'data:governance.restore_now' : 'data:governance.restore' });
  if (pendingCount !== undefined) {
    const ack = await dialog.findByTestId('restore-pending-overwrite-ack');
    expect(confirm).toBeDisabled();
    fireEvent.click(ack);
  }
  await waitFor(() => expect(confirm).toBeEnabled());
  const cancel = dialog.getByRole('button', { name: fromImport ? 'data:governance.restore_later' : 'common:actions.cancel' });
  return { confirm, cancel };
}

describe.each(['backup', 'recovery', 'import'] as const)('restore from %s', entry => {
  async function prepare(pendingCount?: number) {
    const { unmount } = render(<DataGovernanceDashboard embedded />);
    const name = entry === 'recovery' ? 'data:governance.tab_recovery' : 'data:governance.tab_backup';
    fireEvent.click(await screen.findByRole('tab', { name }));
    return { unmount, ...await openConfirmation(entry, pendingCount) };
  }

  it.each([
    { initial: 5, fresh: 30, duringDiskCheck: false },
    { initial: 0, fresh: 3, duringDiskCheck: false },
    { initial: 3, fresh: 0, duringDiskCheck: false },
    { initial: 5, fresh: 30, duringDiskCheck: true },
  ])('requires new consent for $initial → $fresh pending edits (during disk check: $duringDiskCheck)', async ({
    initial, fresh, duringDiskCheck,
  }) => {
    const { confirm } = await prepare(initial);
    if (duringDiskCheck) {
      api.checkDiskSpaceForRestore.mockImplementationOnce(async () => {
        api.getSyncStatus.mockResolvedValue(pendingChanges(fresh));
        return enoughSpace;
      });
    } else {
      api.getSyncStatus.mockResolvedValue(pendingChanges(fresh));
    }
    await act(async () => { fireEvent.click(confirm); });
    expect(api.checkDiskSpaceForRestore).toHaveBeenCalledTimes(duringDiskCheck ? 1 : 0);
    expect(api.restoreBackup).not.toHaveBeenCalled();
    const ack = screen.getByTestId('restore-pending-overwrite-ack');
    expect(ack).not.toBeChecked();
    expect(confirm).toBeDisabled();
    fireEvent.click(ack);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path));
  });

  it.each(['continue', 'cancel', 'unmount'])('handles delayed sync status on %s', async action => {
    const { confirm, cancel, unmount } = await prepare();
    const sync = Promise.withResolvers<typeof idle>();
    api.getSyncStatus.mockClear().mockReturnValueOnce(sync.promise);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledOnce());
    expect(api.checkDiskSpaceForRestore).not.toHaveBeenCalled();
    if (action === 'continue') {
      await act(async () => sync.resolve(idle));
      expect(api.checkDiskSpaceForRestore).toHaveBeenCalledExactlyOnceWith(snapshot.path);
      expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path);
      expect(listener.startListening).toHaveBeenCalledExactlyOnceWith('restore-job');
      return;
    }
    if (action === 'unmount') unmount();
    else fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await act(async () => sync.resolve(idle));
    expect.soft(api.checkDiskSpaceForRestore).not.toHaveBeenCalled();
    expect.soft(api.restoreBackup).not.toHaveBeenCalled();
    expect.soft(listener.startListening).not.toHaveBeenCalled();
  });

  it.each(['sync', 'disk', 'final sync'])('can retry before the cancelled %s check settles', async phase => {
    const { confirm, cancel } = await prepare();
    const pending = Promise.withResolvers<typeof idle | typeof enoughSpace>();
    const probe = phase === 'disk' ? api.checkDiskSpaceForRestore : api.getSyncStatus;
    probe.mockClear();
    if (phase === 'final sync') probe.mockResolvedValueOnce(idle);
    probe.mockReturnValueOnce(pending.promise);
    fireEvent.click(confirm);
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(phase === 'final sync' ? 2 : 1));
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const retry = await openConfirmation(entry === 'import' ? 'backup' : entry);
    fireEvent.click(retry.confirm);
    await waitFor(() => expect(listener.startListening).toHaveBeenCalledWith('restore-job'));
    await act(async () => pending.resolve(phase === 'disk' ? enoughSpace : idle));
    expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path);
    expect(listener.startListening).toHaveBeenCalledExactlyOnceWith('restore-job');
  });
});

it('keeps a new confirmation usable when a cancelled sync check reports pending edits', async () => {
  render(<DataGovernanceDashboard embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: 'data:governance.tab_backup' }));
  const first = await openConfirmation('backup');
  const stale = Promise.withResolvers<typeof idle>();
  api.getSyncStatus.mockClear().mockReturnValueOnce(stale.promise);
  fireEvent.click(first.confirm);
  await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledOnce());
  fireEvent.click(first.cancel);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  const next = await openConfirmation('backup');
  await act(async () => stale.resolve({ ...idle, has_pending_changes: true, total_pending_changes: 2 }));
  expect(next.confirm).toBeEnabled();
  expect(api.checkDiskSpaceForRestore).not.toHaveBeenCalled();
  fireEvent.click(next.confirm);
  await waitFor(() => expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path));
});

it.each(['continue', 'cancel'])('allows %s while rechecking a managed restore', async action => {
  api.checkDiskSpaceForRestore.mockResolvedValueOnce({
    ...enoughSpace, managed_record_count: 1, managed_review_id: 'review',
  });
  render(<DataGovernanceDashboard embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: 'data:governance.tab_backup' }));
  fireEvent.click((await openConfirmation('backup')).confirm);
  fireEvent.click(await screen.findByTestId('managed-restore-review-ack'));
  const confirm = await screen.findByRole('button', { name: 'data:governance.managed_restore_review_confirm' });
  await waitFor(() => expect(confirm).toBeEnabled());
  const sync = Promise.withResolvers<typeof idle>();
  api.getSyncStatus.mockClear().mockReturnValueOnce(sync.promise);
  fireEvent.click(confirm);
  await waitFor(() => expect(api.getSyncStatus).toHaveBeenCalledOnce());
  expect(api.restoreBackup).not.toHaveBeenCalled();
  if (action === 'cancel') {
    fireEvent.click(screen.getByRole('button', { name: 'data:governance.managed_restore_review_cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const retry = await openConfirmation('backup');
    await act(async () => sync.resolve(idle));
    expect(retry.confirm).toBeEnabled();
    expect(api.restoreBackup).not.toHaveBeenCalled();
    expect(listener.startListening).not.toHaveBeenCalled();
    return;
  }
  await act(async () => sync.resolve(idle));
  expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path, undefined, undefined, 'review');
  expect(listener.startListening).toHaveBeenCalledExactlyOnceWith('restore-job');
});

it.each([5, 30])('rechecks the original consent during managed review with %i pending changes', async count => {
  api.checkDiskSpaceForRestore.mockResolvedValueOnce({
    ...enoughSpace, managed_record_count: 1, managed_review_id: 'review',
  });
  render(<DataGovernanceDashboard embedded />);
  fireEvent.click(await screen.findByRole('tab', { name: 'data:governance.tab_backup' }));
  fireEvent.click((await openConfirmation('backup', 5)).confirm);
  fireEvent.click(await screen.findByTestId('managed-restore-review-ack'));
  const confirm = screen.getByRole('button', { name: 'data:governance.managed_restore_review_confirm' });
  await waitFor(() => expect(confirm).toBeEnabled());
  api.getSyncStatus.mockClear().mockResolvedValue(pendingChanges(count));
  await act(async () => { fireEvent.click(confirm); });
  expect(api.getSyncStatus).toHaveBeenCalledOnce();
  if (count === 5) {
    expect(api.restoreBackup).toHaveBeenCalledExactlyOnceWith(snapshot.path, undefined, undefined, 'review');
  } else {
    expect(api.restoreBackup).not.toHaveBeenCalled();
    expect(listener.startListening).not.toHaveBeenCalled();
  }
});

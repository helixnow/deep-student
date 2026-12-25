import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  AUTO_SYNC_REVOCATION_BARRIER_KEY,
  AUTO_SYNC_STORAGE_KEY,
  pauseAutoSyncAfterRestore,
  useAutoSyncStore,
} from '@/stores/syncStatusStore';
import { MobileRestoreRecovery } from '../MobileRestoreRecovery';
import type { StartupRecoveryIncident, StartupRecoveryStatus } from '../dataRecoveryApi';

const jobs = vi.hoisted(() => ({
  importZip: vi.fn(async () => ({ job_id: 'import' })),
  restoreBackup: vi.fn(async () => ({ job_id: 'restore' })),
  getBackupJob: vi.fn(),
  getStartupRecoveryStatus: vi.fn(async (): Promise<StartupRecoveryStatus> => ({
    recovery_required: true,
    incident: null,
  })),
}));

vi.mock('../dataRecoveryApi', () => ({
  getStartupRecoveryStatus: jobs.getStartupRecoveryStatus,
}));
vi.mock('@/api/dataGovernance', () => jobs);
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

const incident: StartupRecoveryIncident = {
  id: 'recovery',
  kind: 'mobile_pending_restore',
  status: 'awaiting_selection',
  reason: 'interrupted',
  created_at: '',
  resolved_at: null,
  recovery_error: null,
  failed_operation: 'mobile_pending_restore',
  quarantined_entry_count: 0,
  candidates: [],
  selected_candidate: null,
  retry_requires_restart: false,
  previous_backup_id: 'previous-backup',
};

beforeEach(() => {
  localStorage.clear();
  useAutoSyncStore.setState({
    enabled: true,
    enabledForDevice: 'before',
    intervalPreset: '6h',
    lastOutcome: 'success',
    lastRunAtMs: 1,
    revocationBarrier: null,
    revocationPending: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  pauseAutoSyncAfterRestore();
  jobs.getBackupJob.mockReset();
  jobs.getStartupRecoveryStatus.mockReset();
  localStorage.clear();
  vi.clearAllMocks();
});

function expectPaused() {
  expect(useAutoSyncStore.getState()).toMatchObject({
    enabled: false,
    enabledForDevice: undefined,
    intervalPreset: '6h',
    lastOutcome: null,
    lastRunAtMs: null,
  });
  expect(JSON.parse(localStorage.getItem(AUTO_SYNC_STORAGE_KEY)!).state.enabled).toBe(false);
}

it('pauses auto-sync if recovery has already finished on startup', () => {
  render(<MobileRestoreRecovery incident={{ ...incident, status: 'resolved' }} />);
  expect(screen.getByRole('button', { name: 'restart' })).toBeEnabled();
  expectPaused();
});

it.each(['previous', 'choose'])('pauses auto-sync after successful recovery via %s', async action => {
  if (action === 'choose') {
    jobs.getBackupJob.mockResolvedValueOnce({
      status: 'completed',
      result: { success: true, stats: { restorable: true, backup_id: 'replacement' } },
    });
  }
  jobs.getBackupJob.mockImplementationOnce(async () => {
    expect(useAutoSyncStore.getState().enabled).toBe(true);
    return { status: 'completed', result: { success: true } };
  });

  render(<MobileRestoreRecovery incident={incident} />);
  fireEvent.click(screen.getByRole('button', { name: action }));
  expect(await screen.findByRole('button', { name: 'restart' })).toBeEnabled();
  expect(jobs.restoreBackup).toHaveBeenCalledWith(action === 'choose' ? 'replacement' : 'previous-backup');
  expectPaused();
});

it('keeps the cloud setup warning visible until manual restart', async () => {
  jobs.getBackupJob.mockResolvedValueOnce({
    status: 'completed',
    result: { success: true, stats: { cloud_setup_required: true } },
  });

  render(<MobileRestoreRecovery incident={incident} />);
  fireEvent.click(screen.getByRole('button', { name: 'previous' }));
  expect(await screen.findByRole('button', { name: 'restart' })).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent('governance.restore_complete_cloud_setup_required');
  expectPaused();
});

it.each(['failed', 'cancelled'])('keeps the current schedule when restore is %s', async status => {
  jobs.getBackupJob.mockResolvedValueOnce({ status, result: { success: false } });
  render(<MobileRestoreRecovery incident={incident} />);
  fireEvent.click(screen.getByRole('button', { name: 'previous' }));
  expect(await screen.findByRole('button', { name: 'previous' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'choose' })).toBeEnabled();
  expect(useAutoSyncStore.getState()).toMatchObject({ enabled: true, enabledForDevice: 'before' });
});

it('rechecks durable recovery status after a lost job receipt and pauses auto-sync when resolved', async () => {
  jobs.getBackupJob.mockRejectedValueOnce(new Error('lost receipt'));
  jobs.getStartupRecoveryStatus.mockResolvedValueOnce({
    recovery_required: true,
    incident: { ...incident, status: 'resolved' },
  });

  render(<MobileRestoreRecovery incident={incident} />);
  fireEvent.click(screen.getByRole('button', { name: 'previous' }));
  expect(await screen.findByRole('button', { name: 'restart' })).toBeEnabled();
  expect(jobs.restoreBackup).toHaveBeenCalledOnce();
  expectPaused();
});

it.each(['unavailable', 'pending', 'another operation'])(
  'does not claim success or pause auto-sync when the receipt is lost and status is %s',
  async mode => {
    jobs.getBackupJob.mockRejectedValueOnce(new Error('receipt unavailable'));
    if (mode === 'unavailable') {
      jobs.getStartupRecoveryStatus.mockRejectedValueOnce(new Error('status unavailable'));
    } else {
      jobs.getStartupRecoveryStatus.mockResolvedValueOnce({
        recovery_required: true,
        incident: mode === 'pending' ? incident : { ...incident, status: 'resolved', failed_operation: 'other' },
      });
    }

    render(<MobileRestoreRecovery incident={incident} />);
    fireEvent.click(screen.getByRole('button', { name: 'previous' }));
    expect(await screen.findByText('receipt unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'restart' })).toBeNull();
    expect(useAutoSyncStore.getState().enabled).toBe(true);
  },
);

it('persists a durable restore barrier if updating dstu-auto-sync fails during mobile restore completion', async () => {
  const originalSetItem = localStorage.setItem.bind(localStorage);
  const originalRemoveItem = localStorage.removeItem.bind(localStorage);
  const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
    if (key === AUTO_SYNC_STORAGE_KEY) throw new Error('storage write failed');
    originalSetItem(key, value);
  });
  const removeSpy = vi.spyOn(localStorage, 'removeItem').mockImplementation((key: string) => {
    if (key === AUTO_SYNC_STORAGE_KEY) throw new Error('storage remove failed');
    originalRemoveItem(key);
  });

  jobs.getBackupJob.mockResolvedValueOnce({ status: 'completed', result: { success: true } });
  try {
    render(<MobileRestoreRecovery incident={incident} />);
    fireEvent.click(screen.getByRole('button', { name: 'previous' }));
    expect(await screen.findByRole('button', { name: 'restart' })).toBeEnabled();
  } finally {
    setSpy.mockRestore();
    removeSpy.mockRestore();
  }

  expect(useAutoSyncStore.getState()).toMatchObject({
    enabled: false,
    enabledForDevice: undefined,
    revocationPending: true,
  });
  expect(localStorage.getItem(AUTO_SYNC_REVOCATION_BARRIER_KEY)).toBeTruthy();

  // Cold restart with stale dstu-auto-sync still enabled must remain paused.
  vi.resetModules();
  const restarted = await import('@/stores/syncStatusStore');
  expect(restarted.useAutoSyncStore.getState()).toMatchObject({
    enabled: false,
    enabledForDevice: undefined,
    revocationPending: true,
  });
});

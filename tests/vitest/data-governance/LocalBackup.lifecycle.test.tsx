import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import data from '@/locales/en-US/data.json';
import common from '@/locales/en-US/common.json';
import zhData from '@/locales/zh-CN/data.json';
import zhCommon from '@/locales/zh-CN/common.json';
import zhSettings from '@/locales/zh-CN/settings.json';
import settings from '@/locales/en-US/settings.json';
import cloudStorage from '@/locales/en-US/cloudStorage.json';
import zhCloudStorage from '@/locales/zh-CN/cloudStorage.json';
import { DataGovernanceDashboard } from '@/features/settings/components/DataGovernanceDashboard';
import * as platform from '@/ui-kernel/services/shell-platform';
import type { BackupInfoResponse } from '@/types/dataGovernance';

// Exercise the real API, event normalization, listener and both local entry
// points. No file dialogs, host storage or other settings services are used.
const host = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), notify: vi.fn(), open: vi.fn(), save: vi.fn(),
}));
vi.mock('react-i18next', () => vi.importActual(process.cwd() + '/node_modules/react-i18next/dist/es/index.js'));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: host.listen }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: host.open, save: host.save }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: host.notify }));
vi.mock('@/shared/studyTimeSession', () => ({ checkpointStudyTime: vi.fn() }));
vi.mock('@/features/settings/components/data-governance/DataMaintenanceSection', () => ({ DataMaintenanceSection: () => null }));
vi.mock('@/features/data-recovery/RecoveryCenter', () => ({ RecoveryCenter: () => null }));
vi.mock('@/features/settings/components/data-governance/SyncTab', () => ({ SyncTab: () => null }));
vi.mock('@/features/settings/components/MediaCacheSection', () => ({ MediaCacheSection: () => null }));
vi.mock('@/features/settings/components/IndexMaintenanceSection', () => ({ LanceOptimizationPanel: () => null }));

const snapshot: BackupInfoResponse = {
  path: 'snapshot_20261220', created_at: '2026-12-20T12:00:00Z', size: 4096, backup_type: 'full',
  restorable: true, recovery_kind: 'disaster_recovery', databases: ['vfs', 'chat_v2', 'mistakes', 'llm_usage'],
};
const locale = createInstance();
const labels = data.governance;
let list: BackupInfoResponse[];
let progress: (event: { payload: unknown }) => void;
const listBackups = vi.fn();
const verify = vi.fn();
const space = vi.fn();
const cancel = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  await locale.init({
    lng: 'en-US', interpolation: { escapeValue: false },
    resources: {
      'en-US': { data, common, settings, cloudStorage },
      'zh-CN': { data: zhData, common: zhCommon, settings: zhSettings, cloudStorage: zhCloudStorage },
    },
  });
  list = [snapshot];
  listBackups.mockImplementation(() => list);
  space.mockResolvedValue({
    has_enough_space: true,
    required_bytes: 8192,
    available_bytes: 16384,
    backup_size: 4096,
    managed_record_count: 0,
  });
  host.open.mockResolvedValue('/stage/input.zip');
  host.save.mockResolvedValue('/stage/output.zip');
  host.listen.mockImplementation(async (name, callback) => {
    if (name === 'backup-job-progress') progress = callback;
    return () => {};
  });
  host.invoke.mockImplementation(async (command) => {
    switch (command) {
      case 'get_backup_config': return { autoBackupEnabled: false, maxBackupCount: 10, autoBackupIntervalHours: 24 };
      case 'get_settings_by_prefix': return [];
      case 'data_governance_get_sync_status': return {
        is_configured: false,
        is_syncing: false,
        last_sync_time: null,
        total_pending_changes: 0,
        has_pending_changes: false,
        databases: [],
      };
      case 'data_governance_get_maintenance_status': return { is_in_maintenance_mode: false };
      case 'data_governance_get_backup_list': return listBackups();
      case 'data_governance_check_disk_space_for_restore': return space();
      case 'data_governance_verify_backup': return verify();
      case 'data_governance_cancel_backup': return cancel();
      case 'data_governance_delete_backup': return false;
      case 'data_governance_list_resumable_jobs':
      case 'data_governance_list_backup_jobs': return [];
      case 'data_governance_backup_and_export_zip': return { job_id: 'bundle' };
      case 'data_governance_run_backup': return { job_id: 'create' };
      case 'data_governance_import_zip': return { job_id: 'import' };
      case 'data_governance_restore_backup': return { job_id: 'restore' };
      case 'data_governance_get_backup_job': return null;
      default: return {};
    }
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem('dataGovernance.backupVerification.v1');
});

async function openTab(tab: 'backup' | 'recovery' = 'backup') {
  const view = render(
    <I18nextProvider i18n={locale}>
      <DataGovernanceDashboard embedded tabTarget={{ tab, requestId: 1 }} />
    </I18nextProvider>,
  );
  await waitFor(() => expect(listBackups).toHaveBeenCalled());
  return view;
}
const buttons = (name: RegExp) => screen.getAllByRole('button', { name });
const restoreActions = () => buttons(/^Restore .* snapshot$/);
const confirm = () => within(screen.getByRole('alertdialog')).getByRole('button', { name: labels.restore });

it('records the failed automatic check on a completed full snapshot and keeps it blocked on reopen', async () => {
  list = [];
  const view = await openTab();
  fireEvent.click(screen.getByRole('button', { name: labels.create_restore_point }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'create' }));
  expect(host.invoke).toHaveBeenCalledWith('data_governance_run_backup', expect.objectContaining({
    backupType: 'full', includeAssets: true,
  }));
  list = [snapshot];
  await act(async () => progress({ payload: {
    job_id: 'create', kind: 'export', status: 'completed', phase: 'completed', progress: 100,
    result: { success: false, output_path: snapshot.path, error: 'verification failed',
      stats: { auto_verify: { is_valid: false, errors: ['checksum'] } } },
  } }));
  expect(listBackups).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText(labels.verification_failed)).toHaveLength(2);
  for (const button of restoreActions()) expect(button).toBeDisabled();
  view.unmount();
  await openTab('recovery');
  expect(restoreActions()[0]).toBeDisabled();
});

it('does not start a restore for an entry removed while confirming', async () => {
  await openTab();
  fireEvent.click(restoreActions()[0]);
  const button = confirm();
  list = [];
  await act(async () => fireEvent.focus(window));
  fireEvent.click(button);
  expect(space).not.toHaveBeenCalled();
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
});

it('stops when the same id changes to a partial archive during the disk check', async () => {
  let finish!: (result: unknown) => void;
  space.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await openTab('recovery');
  fireEvent.click(restoreActions()[0]);
  await waitFor(() => expect(confirm()).toBeEnabled());
  fireEvent.click(confirm());
  await waitFor(() => expect(space).toHaveBeenCalledOnce());
  list = [{ ...snapshot, backup_type: 'partial_overlay', recovery_kind: 'partial_archive', restorable: false }];
  await act(async () => fireEvent.focus(window));
  await act(async () => finish({ has_enough_space: true, required_bytes: 8192, available_bytes: 16384, managed_record_count: 0 }));
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
});

it('distinguishes a failed list from an empty list and retries locally', async () => {
  listBackups.mockRejectedValueOnce(new Error('offline'));
  await openTab();
  expect(screen.queryAllByText(labels.no_backups)).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: common.actions.retry }));
  await waitFor(() => expect(restoreActions()[0]).toBeEnabled());
});

it('does not change a snapshot to damaged on lock contention or submit the verification twice', async () => {
  let fail!: (error: Error) => void;
  verify.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await openTab();
  const [wide, narrow] = buttons(/^Verify .* snapshot$/);
  fireEvent.click(wide);
  fireEvent.click(narrow);
  expect(verify).toHaveBeenCalledOnce();
  await act(async () => fail(new Error('busy')));
  expect(screen.queryAllByText(labels.verification_failed)).toHaveLength(0);
  expect(restoreActions()[0]).toBeEnabled();
});

it('does not claim deletion when the host returns false', async () => {
  await openTab();
  fireEvent.click(buttons(/^Delete .* snapshot$/)[0]);
  await act(async () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: common.actions.delete })));
  expect(host.invoke).toHaveBeenCalledWith('data_governance_delete_backup', { backupId: snapshot.path });
  expect(host.notify.mock.calls.map(call => call[1])).not.toContain(labels.backup_deleted);
});

it('keeps card media in a desktop asset subset and prevents scope changes while exporting', async () => {
  await openTab();
  fireEvent.click(screen.getByRole('checkbox', { name: labels.use_tiered_backup }));
  const audio = screen.getByRole('checkbox', { name: 'Audio' });
  fireEvent.click(audio);
  fireEvent.click(screen.getByRole('button', { name: labels.export_backup }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_backup_and_export_zip', expect.anything()));
  const args = host.invoke.mock.calls.find(call => call[0] === 'data_governance_backup_and_export_zip')![1];
  expect(args.assetTypes).toContain('anki_media');
  expect(args.assetTypes).not.toContain('audio');
  expect(audio).toBeDisabled();
  fireEvent.click(screen.getByText('Audio'));
  expect(audio).not.toBeChecked();
});

it('reflects the mobile tier intersection without adding omitted databases for asset access', async () => {
  vi.spyOn(platform, 'readShellPlatform').mockReturnValue({ kind: 'mobile', os: 'android' } as ReturnType<typeof platform.readShellPlatform>);
  await openTab();
  fireEvent.click(screen.getByRole('checkbox', { name: labels.use_tiered_backup }));
  const audio = screen.getByRole('checkbox', { name: 'Audio' });
  expect(audio).toBeDisabled();
  expect(audio).not.toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: /Important data/ }));
  expect(screen.getByRole('checkbox', { name: /File Library Originals/ })).not.toBeChecked();
  expect(screen.getByText(labels.tiered_backup_vfs_blobs_missing_warning)).toBeVisible();
  expect(screen.queryByText(labels.tiered_backup_fixed_items)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: /Large Assets/ }));
  expect(audio).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Videos' }));
  fireEvent.click(screen.getByRole('button', { name: labels.export_backup }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_backup_and_export_zip',
    expect.objectContaining({ outputPath: '', useTiered: true, tiers: ['core', 'large_assets'], assetTypes: ['audio'] })));
  expect(host.save).not.toHaveBeenCalled();
});

it.each([
  [360, 800, 'zh-CN', 'backup'],
  [430, 932, 'en-US', 'recovery'],
  [844, 390, 'zh-CN', 'recovery'],
  [520, 750, 'en-US', 'backup'],
] as const)('confirms the specific imported snapshot at %dx%d in %s via %s', async (width, height, lang, tab) => {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  await locale.changeLanguage(lang);
  const ui = lang === 'zh-CN' ? zhData.governance : labels;
  await openTab(tab);
  const entry = screen.getByRole('button', { name: tab === 'recovery' ? ui.recovery_import_encrypted_zip : ui.import_button });
  entry.focus();
  fireEvent.click(entry);
  const dialog = within(screen.getByRole('dialog', { name: ui.import_password_title }));
  const password = dialog.getByLabelText(ui.import_password_label);
  fireEvent.change(password, { target: { value: 'old' } });
  fireEvent.keyDown(password, { key: 'Enter', isComposing: true });
  expect(host.open).not.toHaveBeenCalled();
  fireEvent.keyDown(password, { key: 'Enter' });
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'import' }));
  expect(host.invoke).toHaveBeenCalledWith('data_governance_import_zip',
    expect.objectContaining({ zipPath: '/stage/input.zip', password: 'old' }));
  const imported = { ...snapshot, path: 'backup_20261220_ab123456_imported' };
  let finish!: (entries: BackupInfoResponse[]) => void;
  listBackups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => progress({ payload: {
    jobId: 'import', status: 'completed', phase: 'completed', kind: 'import', progress: 100,
    result: { success: true, requiresRestart: false, stats: {
      backup_id: imported.path, restorable: true, recovery_kind: 'disaster_recovery', legacy_partial_encryption: true,
    } },
  } }));
  const prompt = within(screen.getByRole('alertdialog'));
  const restore = prompt.getByRole('button', { name: ui.restore_now });
  expect(restore).toBeDisabled();
  // DsAlertDialog mounts before the opening transition reaches nonzero opacity.
  await waitFor(() => expect(prompt.getByText(ui.legacy_zip_partial_encryption)).toBeVisible());
  list = [snapshot, imported];
  await act(async () => finish(list));
  await waitFor(() => expect(restore).toBeEnabled());
  expect(screen.getByRole('alertdialog')).toHaveTextContent(imported.path);
  expect(screen.getByRole('alertdialog')).toHaveTextContent(ui.database_name.mistakes);
  fireEvent.click(restore);
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_restore_backup',
    expect.objectContaining({ backupId: imported.path })));
  expect(host.invoke).toHaveBeenCalledWith('data_governance_check_disk_space_for_restore', { backupId: imported.path });
});

it('does not report a late cancellation request after a completed job', async () => {
  let finish!: (response: boolean) => void;
  cancel.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await openTab();
  fireEvent.click(screen.getByRole('button', { name: labels.create_restore_point }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'create' }));
  const event = { job_id: 'create', kind: 'export', phase: 'copy', status: 'running', progress: 60, cancellable: true };
  await act(async () => progress({ payload: event }));
  fireEvent.click(within(screen.getByTestId('active-backup-progress-panel')).getByRole('button'));
  expect(cancel).toHaveBeenCalledOnce();
  await act(async () => progress({ payload: {
    ...event, status: 'completed', progress: 100, result: { success: true, requires_restart: false },
  } }));
  await act(async () => finish(true));
  expect(host.notify.mock.calls.at(-1)?.[1]).toBe(labels.backup_success);
});

it('keeps small disk shortfalls distinguishable and makes no restore request', async () => {
  space.mockResolvedValueOnce({ has_enough_space: false, required_bytes: 8192, available_bytes: 1, backup_size: 4096, managed_record_count: 0 });
  await openTab();
  fireEvent.click(restoreActions()[0]);
  await waitFor(() => expect(confirm()).toBeEnabled());
  await act(async () => fireEvent.click(confirm()));
  const message = host.notify.mock.calls.at(-1)?.[1];
  expect(message).toMatch(/Insufficient disk space/);
  expect(message).not.toMatch(/0\.00 GB needed, 0\.00 GB available/);
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
});

it.each(['backup', 'recovery'] as const)('cancels a pending disk check when Escape dismisses the %s restore confirmation', async (tab) => {
  let finish!: (result: unknown) => void;
  space.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await openTab(tab);
  fireEvent.click(restoreActions()[0]);
  await waitFor(() => expect(confirm()).toBeEnabled());
  fireEvent.click(confirm());
  await waitFor(() => expect(space).toHaveBeenCalledOnce());
  fireEvent.keyDown(document, { key: 'Escape' });
  await act(async () => finish({ has_enough_space: true, required_bytes: 8192, available_bytes: 16384, managed_record_count: 0 }));
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
  expect(restoreActions()[0]).toBeEnabled();
});

it('names the verification dialog and identifies the checked snapshot even after the list changes', async () => {
  verify.mockResolvedValueOnce({ is_valid: false, checksum_match: false, databases_verified: [], errors: ['checksum'] });
  await openTab();
  list = [];
  await act(async () => { fireEvent.click(buttons(/^Verify .* snapshot$/)[0]); });
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveAccessibleName(labels.verify_result_title);
  expect(dialog).toHaveTextContent(snapshot.path);
  expect(dialog).toHaveTextContent('checksum');
});

it('explains storage exhaustion when starting the local backup fails before a job exists', async () => {
  await openTab();
  host.invoke.mockRejectedValueOnce(new Error('ENOSPC: write failed'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: labels.create_restore_point })); });
  expect(host.notify.mock.calls.at(-1)?.[1]).toBe(locale.t('common:vfsErrors.storageInsufficient', { details: '' }));
  expect(screen.getByRole('button', { name: labels.create_restore_point })).toBeEnabled();
});

it.each([
  ['create', 'en-US'],
  ['bundle', 'zh-CN'],
  ['import', 'en-US'],
] as const)('localizes a late %s credential failure in %s without showing the raw host diagnostic', async (jobId, lang) => {
  await locale.changeLanguage(lang);
  const ui = lang === 'zh-CN' ? zhData.governance : labels;
  await openTab(jobId === 'import' ? 'recovery' : 'backup');
  if (jobId === 'import') {
    fireEvent.click(screen.getByRole('button', { name: ui.recovery_import_encrypted_zip }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: ui.import_button }));
  } else {
    fireEvent.click(screen.getByRole('button', { name: jobId === 'create' ? ui.create_restore_point : ui.export_backup }));
  }
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId }));
  await act(async () => progress({ payload: {
    job_id: jobId, kind: jobId === 'import' ? 'import' : 'export', status: 'failed', phase: 'failed', progress: 12,
    result: { success: false, error: '[E_CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT] host diagnostic' },
  } }));
  expect(host.notify.mock.calls.at(-1)?.[1]).toBe(locale.t('cloudStorage:encryption.tooShort', { min: 8 }));
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
});

it.each(['failed', 'cancelled'])('rechecks the published snapshots if ZIP-only delivery is %s', async status => {
  list = [];
  await openTab();
  fireEvent.click(screen.getByRole('checkbox', { name: labels.add_to_backup_list }));
  fireEvent.click(screen.getByRole('button', { name: labels.export_backup }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'bundle' }));
  expect(host.invoke).toHaveBeenCalledWith('data_governance_backup_and_export_zip',
    expect.objectContaining({ addToBackupList: false }));
  // The desktop host commits the manifest before ZIP delivery and only removes
  // its intermediate copy on success. Don't infer local state from the option.
  list = [snapshot];
  await act(async () => progress({ payload: {
    job_id: 'bundle', kind: 'export', status, phase: 'compress', progress: 72, message: 'write interrupted',
  } }));
  expect(listBackups).toHaveBeenCalledTimes(2);
  expect(restoreActions()[0]).toBeEnabled();
  expect(host.notify.mock.calls.some(([level]) => level === 'success')).toBe(false);
});

it.each([
  {},
  { recovery_kind: 'partial_archive', restorable: true },
  { recovery_kind: 'disaster_recovery', restorable: false },
  { recovery_kind: 'damaged', restorable: true },
  { recovery_kind: 'disaster_recovery', legacy_anki_media_missing: true },
  { restorable: true, auto_verify: { is_valid: false } },
])('does not offer to replace the data slot for an unconfirmed import %j', async stats => {
  await openTab('recovery');
  fireEvent.click(screen.getByRole('button', { name: labels.recovery_import_encrypted_zip }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: labels.import_button }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'import' }));
  await act(async () => progress({ payload: {
    job_id: 'import', kind: 'import', status: 'completed', phase: 'completed', progress: 100,
    result: { success: true, stats: { backup_id: snapshot.path, ...stats } },
  } }));
  expect(screen.queryByRole('button', { name: labels.restore_now })).not.toBeInTheDocument();
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
});

it('honours Restore Later while a newly imported copy is still being checked', async () => {
  let finish!: (result: unknown) => void;
  space.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  list = [];
  await openTab('recovery');
  fireEvent.click(screen.getByRole('button', { name: labels.recovery_import_encrypted_zip }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: labels.import_button }));
  await waitFor(() => expect(host.invoke).toHaveBeenCalledWith('data_governance_get_backup_job', { jobId: 'import' }));
  list = [snapshot];
  await act(async () => progress({ payload: {
    job_id: 'import', kind: 'import', status: 'completed', phase: 'completed', progress: 100,
    result: { success: true, stats: { backup_id: snapshot.path, restorable: true } },
  } }));
  const prompt = within(screen.getByRole('alertdialog'));
  const restoreNow = prompt.getByRole('button', { name: labels.restore_now });
  await waitFor(() => expect(restoreNow).toBeEnabled());
  fireEvent.click(restoreNow);
  await waitFor(() => expect(space).toHaveBeenCalledOnce());
  fireEvent.click(prompt.getByRole('button', { name: labels.restore_later }));
  await act(async () => finish({ has_enough_space: true, required_bytes: 8192, available_bytes: 16384, managed_record_count: 0 }));
  expect(host.invoke).not.toHaveBeenCalledWith('data_governance_restore_backup', expect.anything());
  expect(restoreActions()[0]).toBeEnabled();
});

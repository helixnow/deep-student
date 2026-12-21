import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CloudStorageSection } from '@/features/settings/components/CloudStorageSection';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import { useSystemStatusStore } from '@/stores/systemStatusStore';
import { TauriAPI } from '@/utils/tauriApi';
import type { BackupVersion, SafeCloudStorageConfig } from '@/utils/cloudStorageApi';
import cloudStorage from '@/locales/en-US/cloudStorage.json';
import common from '@/locales/en-US/common.json';
import data from '@/locales/en-US/data.json';
import sync from '@/locales/en-US/sync.json';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn(), listen: vi.fn(), small: false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: bridge.listen }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: bridge.notify }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: bridge.small }) }));
vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: { getAppDataDir: async () => '/fixture', getAppVersion: async () => 'test', restartApp: vi.fn() },
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t, i18n }),
}));

const i18n = createInstance();
const { actions, history, repoCheck } = cloudStorage;
const deletion = 'cloud_sync_delete_version';
const download = 'cloud_sync_download';
const upload = 'cloud_sync_upload';
const check = 'data_governance_repo_check';
const list = 'cloud_sync_list_versions';
const status = 'cloud_sync_get_status';
const calls = (name: string) => bridge.invoke.mock.calls.filter(([cmd]) => cmd === name).map(([, args]) => args);
const config = (root: string, endpoint = 'https://fixture.invalid/dav'): SafeCloudStorageConfig => ({
  provider: 'webdav', root, webdav: { endpoint, username: 'fixture' },
});
const version = (id: string, root = 'A'): BackupVersion => ({
  id, timestamp: '2026-12-20T10:00:00Z', size: 123, deviceId: 'local', note: root + '-' + id, checksum: root + id,
});
let current: SafeCloudStorageConfig;
let historyA: BackupVersion[];
const clean = {
  status: 'ok', listingTruncated: false, problemsTruncated: false, problems: [],
  objectsChecked: 3, versionsReferenced: 3, bytesVerified: 369, checkedAt: '2026-12-20T11:00:00Z',
};

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function respond(cmd: string, args: { config?: { root?: string }; versionId?: string; jobId?: string } = {}) {
  switch (cmd) {
    case 'cloud_storage_is_s3_enabled': return true;
    case 'cloud_config_ssot_get': return { configured: true, config: current };
    case 'secure_get_cloud_credentials': return { webdavPasswordConfigured: true, encryptionPasswordConfigured: false };
    case 'cloud_sync_get_device_id': return 'local';
    case status: return { connected: true };
    case list: return args.config?.root === 'B' ? [version('shared', 'B')] : historyA;
    case check: return clean;
    case deletion:
      historyA = historyA.filter(item => item.id !== args.versionId);
      return;
    case 'data_governance_backup_tiered': return { job_id: 'snapshot' };
    case 'data_governance_export_zip': return { job_id: 'zip' };
    case 'data_governance_get_backup_job': return {
      status: 'completed', result: { success: true, stats: { backup_id: 'local-copy' }, resolved_path: '/fixture/tmp.zip' },
    };
    case upload:
      historyA = [version('new'), ...historyA];
      return { version: historyA[0], prunedVersions: [] };
    case download: return { version: version('shared'), localPath: '/fixture/cloud.zip' };
    case 'data_governance_import_zip': return { job_id: 'import' };
    case 'data_governance_check_disk_space_for_restore': return { has_enough_space: false, required_bytes: 8192, available_bytes: 1 };
    case 'cloud_storage_list': return [];
    default: return null;
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  bridge.small = false;
  bridge.invoke.mockImplementation(async (cmd, args) => respond(cmd, args));
  bridge.listen.mockResolvedValue(() => {});
  useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
  useSystemStatusStore.setState(useSystemStatusStore.getInitialState());
  current = config('A');
  historyA = [version('shared'), version('two'), version('three')];
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { cloudStorage, data, common, sync } }, interpolation: { escapeValue: false } });
});
afterEach(cleanup);

const mount = () => render(<CloudStorageSection isDialog />);
const click = async (element: HTMLElement) => act(async () => { fireEvent.click(element); });
const button = (name: string, parent = document.body) => within(parent).getByRole('button', { name });
async function openHistory(parent = document.body) {
  await click(await within(parent).findByRole('button', { name: actions.viewHistory }));
  await within(parent).findByRole('heading', { name: history.title });
}
async function confirm(name: string) {
  await click(button(name, await screen.findByRole('alertdialog')));
}
async function remove(parent = document.body) {
  await click(within(parent).getAllByRole('button', { name: history.delete })[0]);
  await confirm(history.delete);
}
async function switchTo(target: SafeCloudStorageConfig) {
  current = target;
  await act(async () => { window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed')); });
}

it('reports the initial load and ignores late A history after offline B recovers with the same version id', async () => {
  const first = gate();
  const late = gate();
  let offline = true;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === status && args.config.root === 'A') await first.wait;
    if (cmd === list && args.config.root === 'A') await late.wait;
    if (cmd === list && args.config.root === 'B' && offline) throw new Error('offline');
    return respond(cmd, args);
  });
  mount();
  await waitFor(() => expect(calls(status)).toHaveLength(1));
  const loading = screen.queryAllByRole('status').map(el => el.textContent);
  await act(async () => first.release());
  await switchTo(config('B'));
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('“B”');
  expect(screen.queryByText(history.empty)).toBeNull();
  offline = false;
  await click(button(common.actions.retry, error));
  await openHistory();
  await act(async () => late.release());
  expect(screen.getByText(/B-shared/)).toBeInTheDocument();
  expect(screen.queryByText(/A-shared/)).toBeNull();
  expect(loading).toContain(history.loading);
});

it('rejoins the same WebDAV delete across a trailing slash edit and refreshes once on completion', async () => {
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === deletion) await pending.wait;
    return respond(cmd, args);
  });
  const first = mount();
  await openHistory();
  await remove();
  first.unmount();
  current = config('A', 'https://fixture.invalid/dav/');
  mount();
  await screen.findByRole('button', { name: actions.viewHistory });
  const waiting = screen.queryAllByRole('status').map(el => el.textContent);
  await openHistory();
  const controls = screen.getAllByRole('button', { name: history.delete });
  const locked = controls.map(el => el.hasAttribute('disabled'));
  // Initial history, verification before delete, reopened history.
  expect(calls(list)).toHaveLength(3);
  await act(async () => pending.release());
  expect(locked).toEqual([true, true, true]);
  expect(waiting).toContainEqual(expect.stringContaining('shared'));
  expect(screen.getAllByRole('button', { name: history.delete })).toHaveLength(2);
  expect(calls(deletion)).toHaveLength(1);
  expect(calls(list)).toHaveLength(4);
});

it('keeps S3 account warnings independent and invalidates another panel’s late clean report', async () => {
  const account = (accessKeyId: string): SafeCloudStorageConfig => ({
    provider: 's3', root: 'shared-root', s3: { endpoint: 'https://fixture.invalid', accessKeyId, bucket: 'books' },
  });
  current = account('first');
  const scan = gate();
  let delayed = true;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === check && delayed) await scan.wait;
    const result = respond(cmd, args);
    if (cmd === deletion) throw { code: 'E_CLOUD_VERSION_FILE_REMAINS', message: 'file remains' };
    return result;
  });
  const left = mount();
  const right = mount();
  await openHistory(right.container);
  await click(button(repoCheck.run, left.container));
  await remove(right.container);
  await act(async () => scan.release());
  const report = within(left.container).queryByText(repoCheck.statusOk);
  expect(within(left.container).getByRole('alert')).toHaveTextContent('shared');
  right.unmount();
  left.unmount();
  current = account('second');
  delayed = false;
  mount();
  await openHistory();
  const leaked = screen.queryAllByRole('alert').map(el => el.textContent);
  await click(button(repoCheck.run));
  await switchTo(account('first'));
  const remaining = screen.queryAllByRole('alert').map(el => el.textContent);
  await click(button(repoCheck.run));
  expect(report).toBeNull();
  expect(leaked).toEqual([]);
  expect(remaining).toContainEqual(expect.stringContaining('shared'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('reopens an accepted upload with progress and refreshes only its own history after the reply', async () => {
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === upload) await pending.wait;
    return respond(cmd, args);
  });
  const first = mount();
  await openHistory();
  await click(button(actions.uploadNow));
  await confirm(data.governance.cloud_backup_confirm_action);
  expect(calls(upload)).toHaveLength(1);
  first.unmount();
  mount();
  await openHistory();
  const active = screen.queryByRole('progressbar', { name: cloudStorage.progress.uploadCloud });
  expect(screen.getByTestId('cloud-backup-upload-now-btn')).toBeDisabled();
  await act(async () => pending.release());
  expect(active).not.toBeNull();
  expect(await screen.findByText('new')).toBeInTheDocument();
  expect(screen.getByTestId('cloud-backup-upload-now-btn')).toBeEnabled();
  expect(calls(list)).toHaveLength(3);
});

it('releases an archive replaced under the same name without importing it or retrying a stale choice', async () => {
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === download) {
      historyA = [{ ...version('shared'), checksum: 'replacement' }];
      return { version: historyA[0], localPath: '/fixture/replaced.zip' };
    }
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  await click(button(actions.downloadLatest));
  await confirm(cloudStorage.download.confirm);
  expect(calls('data_governance_import_zip')).toHaveLength(0);
  expect(calls('cloud_sync_release_transfer')).toEqual([{ path: '/fixture/replaced.zip' }]);
  expect(screen.getByRole('alert')).toHaveTextContent(history.reselectVersion);
  expect(screen.queryByRole('button', { name: common.actions.retry })).toBeNull();
  expect(calls(list)).toHaveLength(2);
});

it('keeps a failed import actionable when retry is cancelled and describes the exact version and repository', async () => {
  let offline = true;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === download && offline) throw new Error('offline');
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  await click(screen.getAllByRole('button', { name: history.importOnly })[0]);
  const dialog = await screen.findByRole('alertdialog');
  expect.soft(dialog).toHaveAccessibleDescription(/A.*shared/);
  await click(button(history.importOnly, dialog));
  const panel = await screen.findByTestId('cloud-op-progress-panel');
  expect(panel).toHaveTextContent('offline');
  const retry = button(common.actions.retry, panel);
  retry.focus();
  await click(retry);
  await confirm(common.actions.cancel);
  expect(panel).toBeInTheDocument();
  expect(retry).toHaveFocus();
  expect(calls(download)).toHaveLength(1);
  offline = false;
  await click(retry);
  await confirm(history.importOnly);
  expect(calls(download)).toHaveLength(2);
  expect(calls('data_governance_import_zip')).toHaveLength(1);
  expect(calls('data_governance_restore_backup')).toHaveLength(0);
  expect(screen.queryByTestId('cloud-op-progress-panel')).toBeNull();
});

it('disarms small-screen deletion when another confirmation opens so one Escape dismisses that dialog', async () => {
  bridge.small = true;
  mount();
  await openHistory();
  await click(screen.getAllByRole('button', { name: history.delete })[0]);
  expect(button(common.actions.confirm_delete)).toHaveAccessibleDescription('shared');
  await click(button(actions.downloadLatest));
  const dialog = await screen.findByRole('alertdialog');
  expect.soft(dialog).toHaveAccessibleDescription(/A.*shared/);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.queryByRole('button', { name: common.actions.confirm_delete })).toBeNull();
  expect(calls(deletion)).toHaveLength(0);
  expect(calls(download)).toHaveLength(0);
});

it('keeps focus in history across a failed refresh and keyboard retry', async () => {
  let offline = false;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === deletion) offline = true;
    if (cmd === list && offline) throw new Error('offline');
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  const trigger = screen.getAllByRole('button', { name: history.delete })[0];
  trigger.focus();
  await click(trigger);
  const dialog = await screen.findByRole('alertdialog');
  expect.soft(dialog).toHaveAccessibleDescription(/A.*shared/);
  await click(button(history.delete, dialog));
  const retry = button(common.actions.retry, await screen.findByRole('alert'));
  retry.focus();
  offline = false;
  await click(retry);
  expect(document.activeElement).toHaveAccessibleName(history.title);
  expect(calls(deletion)).toHaveLength(1);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.getAllByRole('button', { name: history.delete })).toHaveLength(2);
});

it('does not let a delete confirmed earlier overlap another sync', async () => {
  mount();
  await openHistory();
  await click(screen.getAllByRole('button', { name: history.delete })[0]);
  act(() => { useGlobalSyncStore.getState().beginSync('auto-sync'); });
  try {
    await confirm(history.delete);
    expect(calls(deletion)).toHaveLength(0);
    expect(useGlobalSyncStore.getState().source).toBe('auto-sync');
  } finally {
    act(() => { useGlobalSyncStore.getState().endSync(); });
  }
});

it('does not start an upload confirmed while another panel is deleting in the same repository', async () => {
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === deletion) await pending.wait;
    return respond(cmd, args);
  });
  const left = mount();
  const right = mount();
  await openHistory(right.container);
  await click(button(actions.uploadNow, left.container));
  const confirmUpload = button(data.governance.cloud_backup_confirm_action, await screen.findByRole('alertdialog'));
  await click(within(right.container).getAllByRole('button', { name: history.delete })[0]);
  const dialog = await screen.findByRole('alertdialog', { name: history.delete });
  await click(button(history.delete, dialog));
  await click(confirmUpload);
  await act(async () => pending.release());
  expect(calls('data_governance_backup_tiered')).toHaveLength(0);
  expect(calls(deletion)).toHaveLength(1);
});

it('refuses to delete a different archive published under the selected id while confirmation was open', async () => {
  mount();
  await openHistory();
  await click(screen.getAllByRole('button', { name: history.delete })[0]);
  historyA = [{ ...version('shared'), checksum: 'new-bytes', note: 'replaced elsewhere' }];
  await confirm(history.delete);
  expect(calls(deletion)).toHaveLength(0);
  expect(screen.getByRole('alert')).toHaveTextContent(history.reselectVersion);
  expect(screen.getByText(/replaced elsewhere/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: common.actions.retry })).toBeNull();
});

it('stops before delete when the saved target changes during the preflight read', async () => {
  mount();
  await openHistory();
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === list && args.config.root === 'A') await pending.wait;
    return respond(cmd, args);
  });
  await remove();
  await switchTo(config('B'));
  await screen.findByText(/B-shared/);
  await act(async () => pending.release());
  expect(calls(deletion)).toHaveLength(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([deletion, upload])('delivers the late %s error to A only and asks again before retrying', async cmd => {
  const pending = gate();
  let offline = true;
  bridge.invoke.mockImplementation(async (name, args) => {
    if (name === cmd && offline) {
      await pending.wait;
      throw new Error('offline');
    }
    return respond(name, args);
  });
  const first = mount();
  await openHistory();
  const confirmLabel = cmd === deletion ? history.delete : data.governance.cloud_backup_confirm_action;
  if (cmd === deletion) await remove();
  else {
    await click(button(actions.uploadNow));
    await confirm(confirmLabel);
  }
  expect(calls(cmd)).toHaveLength(1);
  first.unmount();
  current = config('B');
  mount();
  await openHistory();
  await act(async () => pending.release());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(/B-shared/)).toBeInTheDocument();
  await switchTo(config('A'));
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent(cmd === deletion ? cloudStorage.errors.deleteFailed : cloudStorage.errors.uploadFailed);
  if (cmd === deletion) expect(error).toHaveTextContent('shared');
  await click(button(common.actions.retry));
  expect(calls(cmd)).toHaveLength(1);
  offline = false;
  await confirm(confirmLabel);
  expect(calls(cmd)).toHaveLength(2);
  expect(calls(cmd).map(args => args.config.root)).toEqual(['A', 'A']);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('preserves the previous warning on an incomplete check and displays a fresh check after two partial deletions', async () => {
  let truncated = true;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const result = respond(cmd, args);
    if (cmd === deletion) throw { code: 'E_CLOUD_VERSION_FILE_REMAINS', message: 'file remains' };
    if (cmd === check) return { ...clean, status: truncated ? 'incomplete' : 'ok', listingTruncated: truncated };
    return result;
  });
  const first = mount();
  await openHistory();
  await remove();
  await remove();
  first.unmount();
  mount();
  await openHistory();
  await click(button(repoCheck.run));
  expect(screen.getByRole('alert')).toHaveTextContent('shared, two');
  await switchTo(config('B'));
  expect(screen.queryByRole('alert')).toBeNull();
  await switchTo(config('A'));
  expect(screen.getByRole('alert')).toHaveTextContent('shared, two');
  truncated = false;
  await click(button(repoCheck.run));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(repoCheck.statusOk)).toBeInTheDocument();
});

it('keeps byte progress tied to its transfer across remount and ignores old and out-of-order events', async () => {
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === upload) await pending.wait;
    return respond(cmd, args);
  });
  const progress = (operationId: string, bytesDone: number, stage = 'transferring') => {
    const callback = bridge.listen.mock.calls.filter(([topic]) => topic === 'cloud-sync-progress').at(-1)![1];
    act(() => callback({ payload: { operationId, operation: 'upload', stage, bytesDone, bytesTotal: 100 } }));
  };
  const value = () => screen.getByRole('progressbar', { name: cloudStorage.progress.uploadCloud }).getAttribute('aria-valuenow');
  const mounted = mount();
  await openHistory();
  await click(button(actions.uploadNow));
  await confirm(data.governance.cloud_backup_confirm_action);
  progress('current', 64);
  const before = value();
  mounted.unmount();
  mount();
  await openHistory();
  const rejoined = value();
  progress('old', 91, 'done');
  const afterOther = value();
  progress('current', 23);
  const afterSlow = value();
  progress('current', 82);
  const later = value();
  await act(async () => pending.release());
  expect([before, rejoined, afterOther, afterSlow, later]).toEqual(['64', '64', '64', '64', '82']);
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('checks for another maintenance owner again when a slow delete preflight resolves', async () => {
  mount();
  await openHistory();
  const read = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === list) await read.wait;
    return respond(cmd, args);
  });
  await remove();
  act(() => useSystemStatusStore.getState().enterMaintenanceMode('other operation'));
  try {
    await act(async () => read.release());
    expect(calls(deletion)).toHaveLength(0);
    expect(useSystemStatusStore.getState().maintenanceReason).toBe('other operation');
    expect(screen.getByRole('alert')).toHaveTextContent(cloudStorage.errors.governanceBusy);
  } finally {
    act(() => useSystemStatusStore.getState().exitMaintenanceMode());
  }
});

it('shows the current transfer during a slow or failed status query after reopening', async () => {
  const pending = gate();
  const reconnect = gate();
  let reopening = false;
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === upload) await pending.wait;
    if (cmd === status && reopening) {
      await reconnect.wait;
      throw new Error('offline');
    }
    return respond(cmd, args);
  });
  const first = mount();
  await openHistory();
  await click(button(actions.uploadNow));
  await confirm(data.governance.cloud_backup_confirm_action);
  first.unmount();
  reopening = true;
  mount();
  await screen.findByText(history.loading);
  await screen.findByText(cloudStorage.progress.uploadCloud);
  const stages = () => screen.queryAllByRole('status').map(el => el.textContent);
  const reading = stages();
  await act(async () => reconnect.release());
  await screen.findByRole('alert');
  const offline = stages();
  reopening = false;
  await act(async () => pending.release());
  await openHistory();
  expect(screen.getByText('new')).toBeInTheDocument();
  expect(reading).toContain(cloudStorage.progress.uploadCloud);
  expect(offline).toContain(cloudStorage.progress.uploadCloud);
  expect(stages()).not.toContain(cloudStorage.progress.uploadCloud);
});

it('keeps B’s late deletion error when A finishes downloading the same id out of order', async () => {
  const removeB = gate();
  const downloadA = gate();
  current = config('B');
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === deletion) {
      await removeB.wait;
      throw new Error('offline');
    }
    if (cmd === download) await downloadA.wait;
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  await remove();
  expect(calls(deletion)[0].config.root).toBe('B');
  await switchTo(config('A'));
  await screen.findByText(/A-shared/);
  await click(screen.getAllByRole('button', { name: history.importOnly })[0]);
  await confirm(history.importOnly);
  expect(calls(download)[0].config.root).toBe('A');
  await act(async () => removeB.release());
  expect(screen.queryByRole('alert')).toBeNull();
  await switchTo(config('B'));
  expect(await screen.findByRole('alert')).toHaveTextContent(cloudStorage.errors.deleteFailed);
  await act(async () => downloadA.release());
  expect(calls('cloud_sync_release_transfer')).toHaveLength(1);
  expect(calls('data_governance_import_zip')).toHaveLength(0);
  expect(screen.getByText(/B-shared/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toHaveTextContent(cloudStorage.errors.deleteFailed);
});

it('reports a failed accepted restore in its reopened repository without restarting or silently retrying', async () => {
  const restore = 'data_governance_restore_backup';
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'data_governance_check_disk_space_for_restore') return { has_enough_space: true };
    if (cmd === restore) return { job_id: 'restore' };
    if (cmd === 'data_governance_get_backup_job' && args.jobId === 'restore') {
      await pending.wait;
      return { status: 'failed', result: { success: false, error: 'another device changed the target' } };
    }
    return respond(cmd, args);
  });
  const first = mount();
  await openHistory();
  await click(button(actions.downloadLatest));
  await confirm(cloudStorage.download.confirm);
  expect(calls(restore)).toHaveLength(1);
  expect(useSystemStatusStore.getState().maintenanceMode).toBe(true);
  first.unmount();
  mount();
  await openHistory();
  const stage = screen.queryByRole('progressbar', { name: cloudStorage.progress.restoreDatabase });
  await act(async () => pending.release());
  expect(stage).not.toBeNull();
  expect(useGlobalSyncStore.getState().isSyncing).toBe(false);
  expect(useSystemStatusStore.getState().maintenanceMode).toBe(false);
  expect(calls(restore)).toHaveLength(1);
  expect(TauriAPI.restartApp).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toHaveTextContent(data.restore_failed);
  expect(screen.getByRole('alert')).toHaveTextContent('shared');
  expect(screen.queryByRole('button', { name: common.actions.retry })).toBeNull();
});

it('ignores a delayed 0/0 from the download after the host measures the object', async () => {
  const pending = gate();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === download) await pending.wait;
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  await click(screen.getAllByRole('button', { name: history.importOnly })[0]);
  await confirm(history.importOnly);
  const listener = bridge.listen.mock.calls.find(([topic]) => topic === 'cloud-sync-progress')![1];
  const progress = (bytesDone: number, bytesTotal: number) => {
    act(() => listener({ payload: {
      operationId: 'current', operation: 'download', stage: 'transferring', bytesDone, bytesTotal,
    } }));
    return screen.getByRole('progressbar', { name: cloudStorage.progress.downloadCloud }).getAttribute('aria-valuenow');
  };
  const sequence = [progress(0, 0), progress(0, 19), progress(19, 19), progress(0, 0)];
  await act(async () => pending.release());
  expect(sequence).toEqual([null, '0', '100', '100']);
  expect(calls('data_governance_import_zip')).toHaveLength(1);
});

it('returns focus to history when the last row disappears and waits for a confirmed empty list', async () => {
  const refresh = gate();
  historyA = [version('last')];
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === list && historyA.length === 0) await refresh.wait;
    return respond(cmd, args);
  });
  mount();
  await openHistory();
  const trigger = button(history.delete);
  trigger.focus();
  await click(trigger);
  const dialog = await screen.findByRole('alertdialog');
  const submit = button(history.delete, dialog);
  submit.focus();
  await click(submit);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  const focus = document.activeElement;
  const loading = screen.queryByText(history.loading);
  const premature = screen.queryByText(history.empty);
  await act(async () => refresh.release());
  expect(loading).not.toBeNull();
  expect(premature).toBeNull();
  expect(focus).toBe(screen.getByRole('group', { name: history.title }));
  expect(screen.getByText(history.empty)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: history.delete })).toBeNull();
  expect(screen.queryByRole('button', { name: actions.downloadLatest })).toBeNull();
  expect(calls(deletion)).toHaveLength(1);
});

import React from 'react';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { createBackupHost, installVfsRestoreOwner } from '../../../host/plugins/backup/tests/helpers.ts';
import syncPlugin from '../../../host/plugins/sync/index.ts';
import syncSupport from '../../../host/plugins/sync-support/index.ts';
import { MemoryStorage } from '../../../host/plugins/sync-providers/tests/memory_storage.ts';
import { saveConflictRecord } from '../../../host/plugins/sync/repository/conflict-resolver.ts';
import { getRecordData } from '../../../host/plugins/sync/repository/record-data.ts';
import cloudConfigCommands from '../../../host/platform/errors/cloud-config-commands.ts';
import { createStorageService } from '../../../host/platform/storage/service.ts';
import { compression } from '../../../host/platform/native/compression/index.ts';
import { readConflictWindow } from '@/features/settings/components/data-governance/recordConflictQueue';
import { RecordConflictsPanel } from '@/features/settings/components/data-governance/RecordConflictsPanel';
import { UnsyncedItemsPanel } from '@/features/settings/components/data-governance/UnsyncedItemsPanel';
import { useGlobalSyncStore } from '@/stores/syncStatusStore';
import data from '@/locales/en-US/data.json';
import common from '@/locales/en-US/common.json';
import sync from '@/locales/en-US/sync.json';

const mastery = { recomputeAllStatesWithConn: vi.fn(), syncAllLearnerProfiles: vi.fn() };
const bridge = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: bridge.notify }));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: i18n.t, i18n }),
}));

const i18n = createInstance();
const labels = data.governance;
const config = (root: string) => ({
  provider: 'webdav', root, webdav: { endpoint: 'https://fixture.invalid', username: 'fixture' },
});
const list = 'data_governance_list_record_conflicts';
const resolve = 'data_governance_resolve_record_conflict';
const pending = 'data_governance_get_pending_breakdown';
const files = 'data_governance_list_unsynced_items';
const snapshotList = 'data_governance_list_sync_snapshot_batches';
const rollback = 'data_governance_rollback_sync_snapshot_batch';
const calls = (name: string) => bridge.invoke.mock.calls.filter(([cmd]) => cmd === name).map(([, args]) => args);
let host: Awaited<ReturnType<typeof createBackupHost>>['host'];
let storage: ReturnType<typeof createStorageService>;
let maintenance: boolean;
let offline: boolean;
const aFile = 'active/images/a-中文.png';
const bFile = 'active/images/b.png';
const dispatch = (cmd: string, args?: unknown) => host.invoke(cmd, args);

beforeEach(async () => {
  vi.clearAllMocks();
  useGlobalSyncStore.setState(useGlobalSyncStore.getInitialState());
  await i18n.init({ lng: 'en-US', resources: { 'en-US': { data, common, sync } }, interpolation: { escapeValue: false } });
  maintenance = offline = false;
  const clouds = new Map<string, MemoryStorage>();
  for (const [root, file] of [['A', aFile], ['B', bFile]]) {
    const cloud = new MemoryStorage('webdav');
    cloud.putAt('data_governance/assets_manifest.json', Buffer.from(JSON.stringify({
      entries: { [file]: { sha256: 'a', size: 0 } },
    })), 10);
    clouds.set(root, cloud);
  }
  ({ host } = await createBackupHost({
    secrets: true,
    storageFactory(dir) {
      storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
      return storage;
    },
    syncProvider: {
      createStorage: async ({ root }: { root: string }) => {
        if (offline) throw new Error('offline');
        return clouds.get(root);
      },
    },
  }));
  await storage.migrations.runAll();
  await installVfsRestoreOwner(host);
  host.ctx.provide('notes', { revisions: { retainedAssetPaths: () => [] } });
  host.ctx.provide('vfsDatabase', { isInMaintenanceMode: () => maintenance });
  host.ctx.provide('mastery', mastery);
  host.ctx.provide('nativeCompression', compression);
  await host.install(syncSupport);
  await host.install(cloudConfigCommands);
  await host.install(syncPlugin);
  await host.invoke('cloud_config_ssot_save', { config: config('A') });
  bridge.invoke.mockImplementation(dispatch);
});

afterEach(async () => {
  cleanup();
  storage?.dispose();
  await host?.dispose();
});

function seedList(id = 'same') {
  const db = storage.database('vfs');
  db.run(`INSERT INTO todo_lists(id, title, description, sort_order, created_at, updated_at)
    VALUES (?1, 'Same', 'local', 9007199254740992, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, [id]);
  const read = () => getRecordData(db, 'todo_lists', id, 'id');
  const local = read();
  if (!local || typeof local !== 'object') throw new Error('missing fixture');
  const cloud = { ...local, title: 'Remote', sort_order: 9007199254740993n, description: null, is_favorite: false };
  saveConflictRecord(db, { table_name: 'todo_lists', record_id: id, side: 'Local', data: local });
  saveConflictRecord(db, { table_name: 'todo_lists', record_id: id, side: 'Cloud', data: cloud });
  return { read, local, cloud };
}
const click = async (element: HTMLElement) => act(async () => { fireEvent.click(element); });
const button = (name: string, target: HTMLElement = document.body) => within(target).getByRole('button', { name });
const raw = () => screen.getByTestId('conflict-raw-json-textarea') as HTMLTextAreaElement;
const queue = () => screen.getByTestId('pending-table-toggle-vfs-todo_lists');

it('resolves and rolls back against a migrated database, refreshing pending uploads and snapshots immediately', async () => {
  const item = seedList();
  const changed = vi.fn();
  render(<><RecordConflictsPanel /><UnsyncedItemsPanel showPendingUploads onRecordRootChange={changed} /></>);
  await screen.findByText(aFile);
  expect(changed).toHaveBeenLastCalledWith({ state: 'empty', target: config('A') });
  expect(queue()).toHaveTextContent('todo_lists (1)');
  await click(button(labels.manual_merge));
  await click(within(screen.getByTestId('conflict-diff-row-title')).getAllByRole('button')[0]);
  expect(raw().value).toContain('9007199254740993');
  const mergedDataJson = raw().value;
  await click(button(labels.write_back));
  expect(calls(resolve)).toEqual([expect.objectContaining({
    databaseName: 'vfs', tableName: 'todo_lists', recordId: 'same', mergedDataJson, expectedConflictIds: [1, 2],
  })]);
  expect(item.read()).toMatchObject({ ...item.local, description: null, sort_order: 9007199254740993n, updated_at: expect.any(String) });
  await waitFor(() => expect(queue()).toHaveTextContent('todo_lists (2)'));
  await click(button(labels.snapshot_rollback_button));
  await click(button(labels.snapshot_rollback_confirm_action, await screen.findByRole('alertdialog')));
  expect(calls(rollback)).toEqual([{ databaseName: 'vfs', batchId: expect.any(String) }]);
  expect(item.read()).toMatchObject({ ...item.local, updated_at: expect.any(String) });
  expect(screen.getByText(labels.snapshot_rolled_back_label)).toBeInTheDocument();
  await waitFor(() => expect(queue()).toHaveTextContent('todo_lists (3)'));
});

function defer() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function refresh() {
  await act(async () => { window.dispatchEvent(new Event('focus')); });
}

function seedDeck() {
  const db = storage.database('mistakes');
  db.run(`INSERT INTO anki_decks(id,name,description,created_at,updated_at)
    VALUES ('same','Same','local','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`);
  const read = () => getRecordData(db, 'anki_decks', 'same', 'id');
  const local = read();
  if (!local || typeof local !== 'object') throw new Error('missing fixture');
  const cloud = { ...local, name: 'Remote' };
  saveConflictRecord(db, { table_name: 'anki_decks', record_id: 'same', side: 'Local', data: local });
  saveConflictRecord(db, { table_name: 'anki_decks', record_id: 'same', side: 'Cloud', data: cloud });
  return { local, read, cloud };
}

it('retires committed rows even if the next list fails, preserving the other database with identical IDs', async () => {
  const item = seedList();
  const deck = seedDeck();
  let listFailed = true;
  bridge.invoke.mockImplementation((cmd, args) => {
    if (cmd === list && listFailed) throw new Error('query unavailable');
    return dispatch(cmd, args);
  });
  render(<RecordConflictsPanel />);
  expect(await screen.findByRole('alert')).toHaveTextContent('query unavailable');
  expect(screen.queryByText(labels.conflict_empty)).toBeNull();
  listFailed = false;
  await click(button(common.actions.retry));
  const cards = screen.getAllByTestId('conflict-card-same');
  expect(cards).toHaveLength(2);
  const card = cards.find(el => el.querySelector('[title="vfs"]'))!;
  await click(button(labels.manual_merge, card));
  listFailed = true;
  await click(button(labels.write_back));
  expect(item.read()).toMatchObject({ title: 'Remote' });
  expect(deck.read()).toEqual(deck.local);
  expect(screen.getByTestId('conflict-card-same')).toHaveAccessibleName(/Core Study Database/);
  expect(button(labels.manual_merge)).toBeDisabled();
  listFailed = false;
  await click(button(common.actions.retry));
  expect(button(labels.manual_merge)).toBeEnabled();
  expect(calls(resolve)).toHaveLength(1);
});

it('locks an in-flight edit synchronously and retries the same draft once after maintenance', async () => {
  const item = seedList();
  const gate = defer();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === resolve) await gate.wait;
    return dispatch(cmd, args);
  });
  render(<RecordConflictsPanel />);
  await click(await screen.findByRole('button', { name: labels.manual_merge }));
  const save = button(labels.write_back);
  const text = raw().value;
  maintenance = true;
  await act(async () => { fireEvent.click(save); fireEvent.click(save); });
  expect(raw().readOnly).toBe(true);
  expect(button(common.actions.cancel)).toBeDisabled();
  expect(button(labels.merge_select_all_local)).toBeDisabled();
  await act(async () => gate.release());
  expect(item.read()).toEqual(item.local);
  expect(raw().value).toBe(text);
  expect(save).toBeEnabled();
  maintenance = false;
  await click(save);
  expect(calls(resolve)).toHaveLength(2);
  expect(calls(resolve)[0]).toEqual(calls(resolve)[1]);
  expect(item.read()).toMatchObject({ sort_order: 9007199254740993n });
});

it('keeps a draft for comparison when the cloud adds a version, detaches it after outside resolution', async () => {
  const item = seedList();
  seedDeck();
  render(<RecordConflictsPanel />);
  await screen.findAllByTestId('conflict-card-same');
  const card = screen.getAllByTestId('conflict-card-same').find(el => el.querySelector('[title="vfs"]'))!;
  await click(button(labels.manual_merge, card));
  expect(document.activeElement).toHaveAccessibleName(labels.manual_merge);
  const draft = raw().value.replace('Remote', 'Draft');
  fireEvent.change(raw(), { target: { value: draft } });
  saveConflictRecord(storage.database('vfs'), {
    table_name: 'todo_lists', record_id: 'same', side: 'Cloud', data: { ...item.cloud, title: 'Latest' },
  });
  await refresh();
  expect(button(labels.write_back)).toBeDisabled();
  expect(button(labels.conflict_bulk_use_cloud)).toBeDisabled();
  await click(button(labels.merge_refresh_comparison));
  expect(raw().value).toBe(draft);
  expect(button(labels.write_back)).toBeEnabled();
  await host.invoke(resolve, {
    databaseName: 'vfs', tableName: 'todo_lists', recordId: 'same',
    resolution: 'keep_local', mergedDataJson: null, expectedConflictIds: [1, 2, 3],
  });
  await refresh();
  expect(screen.queryByTestId('conflict-raw-json-textarea')).toBeNull();
  const copy = screen.getByRole('textbox', { name: labels.merge_raw_json_summary });
  expect(copy).toHaveValue(draft);
  expect(copy).toHaveAttribute('readonly');
  expect(copy).toHaveFocus();
  await click(button(labels.manual_merge));
  expect(raw().value).not.toContain('Draft');
  const secondDraft = raw().value.replace('Remote', 'Second edit');
  fireEvent.change(raw(), { target: { value: secondDraft } });
  await host.invoke(resolve, {
    databaseName: 'mistakes', tableName: 'anki_decks', recordId: 'same',
    resolution: 'keep_local', mergedDataJson: null, expectedConflictIds: [1, 2],
  });
  await refresh();
  expect(copy).toHaveValue(draft);
  const other = screen.getByRole('group', { name: /Core Study Database/ });
  const second = within(other).getByRole('textbox', { name: labels.merge_raw_json_summary });
  expect(second).toHaveValue(secondDraft);
  expect(second).toHaveAttribute('readonly');
  await click(button(common.actions.close, other));
  expect(second).not.toBeInTheDocument();
  expect(copy).toHaveValue(draft);
  expect(calls(resolve)).toHaveLength(0);
});

it('discards late list errors and snapshot results after a newer refresh', async () => {
  seedList();
  render(<RecordConflictsPanel />);
  await screen.findByTestId('conflict-card-same');
  const gate = defer();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const result = await dispatch(cmd, args);
    if (cmd === list || cmd === snapshotList) await gate.wait;
    if (cmd === list) throw new Error('stale failure');
    return result;
  });
  await refresh();
  bridge.invoke.mockImplementation(dispatch);
  await host.invoke(resolve, {
    databaseName: 'vfs', tableName: 'todo_lists', recordId: 'same',
    resolution: 'keep_cloud', mergedDataJson: null, expectedConflictIds: [1, 2],
  });
  await refresh();
  await act(async () => gate.release());
  expect(screen.queryByRole('alert')).toBeNull();
  expect(bridge.notify).not.toHaveBeenCalled();
  expect(button(labels.snapshot_rollback_button)).toBeEnabled();
  expect(screen.getByText(labels.conflict_empty)).toBeInTheDocument();
});

it('never presents a prior cloud file or verifies a root after a switch, failure or unmount', async () => {
  const changed = vi.fn();
  const view = render(<UnsyncedItemsPanel onRecordRootChange={changed} />);
  await screen.findByText(aFile);
  expect(screen.getByText('0 B')).toBeInTheDocument();
  await host.invoke('cloud_config_ssot_save', { config: config('B') });
  offline = true;
  await act(async () => { window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed')); });
  const retry = await screen.findByRole('button', { name: common.actions.retry });
  expect(screen.queryByText(aFile)).toBeNull();
  expect(changed).toHaveBeenLastCalledWith(null);
  offline = false;
  await click(retry);
  await screen.findByText(bFile);
  expect(changed).toHaveBeenLastCalledWith({ state: 'empty', target: config('B') });
  const gate = defer();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const response = await dispatch(cmd, args);
    if (cmd === files) await gate.wait;
    return response;
  });
  await refresh();
  await waitFor(() => expect(calls(files)).toHaveLength(4));
  view.unmount();
  await act(async () => gate.release());
  expect(changed).toHaveBeenLastCalledWith(null);
});

it('retries only the failed local read, separates tables and shares one in-flight sync action', async () => {
  seedList();
  seedDeck();
  const gate = defer();
  const run = vi.fn(() => gate.wait);
  bridge.invoke.mockImplementation((cmd, args) => {
    if (cmd === pending) throw new Error('local read failed');
    return dispatch(cmd, args);
  });
  render(<UnsyncedItemsPanel showPendingUploads onRunSync={run} />);
  await screen.findByText(aFile);
  expect(screen.getByRole('alert')).toHaveTextContent('local read failed');
  bridge.invoke.mockImplementation(dispatch);
  await click(button(common.actions.retry));
  expect(calls(files)).toHaveLength(1);
  await click(queue());
  const deck = screen.getByTestId('pending-table-toggle-mistakes-anki_decks');
  expect(deck).toHaveAttribute('aria-expanded', 'false');
  await click(deck);
  const localSync = screen.getByTestId('pending-table-sync-now-vfs-todo_lists');
  const otherSync = screen.getByTestId('pending-table-sync-now-mistakes-anki_decks');
  await act(async () => { fireEvent.click(localSync); fireEvent.click(otherSync); });
  expect(otherSync).toBeDisabled();
  await act(async () => gate.release());
  expect(otherSync).toBeEnabled();
  expect(run).toHaveBeenCalledTimes(1);
});

it('a slow config read cannot publish the old target back to the sync retry cache', async () => {
  const gate = defer();
  const started = defer();
  const changed = vi.fn();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const response = await dispatch(cmd, args);
    if (cmd === 'cloud_config_ssot_get') {
      started.release();
      await gate.wait;
    }
    return response;
  });
  render(<UnsyncedItemsPanel onRecordRootChange={changed} />);
  await started.wait;
  bridge.invoke.mockImplementation(dispatch);
  await host.invoke('cloud_config_ssot_save', { config: config('B') });
  await act(async () => { window.dispatchEvent(new CustomEvent('data-governance:cloud-config-changed')); });
  await screen.findByText(bFile);
  await act(async () => gate.release());
  expect(screen.queryByText(aFile)).toBeNull();
  expect(changed).toHaveBeenLastCalledWith({ state: 'empty', target: config('B') });
  expect(calls(files)).toHaveLength(1);
  expect(JSON.parse(window.localStorage.getItem('cloud_storage_config_v2')!)).toEqual(config('B'));
});

it('releases a stale baseline read without waiting for it or disturbing another editor', async () => {
  seedList();
  seedDeck();
  const gate = defer();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const response = await dispatch(cmd, args);
    if (cmd === 'data_governance_get_record_conflict_local_data' && args.databaseName === 'vfs') await gate.wait;
    return response;
  });
  render(<RecordConflictsPanel />);
  const cards = await screen.findAllByTestId('conflict-card-same');
  await click(button(labels.manual_merge, cards.find(el => el.querySelector('[title="vfs"]'))!));
  await host.invoke(resolve, {
    databaseName: 'vfs', tableName: 'todo_lists', recordId: 'same',
    resolution: 'keep_local', mergedDataJson: null, expectedConflictIds: [1, 2],
  });
  await refresh();
  expect(button(labels.manual_merge)).toBeEnabled();
  await click(button(labels.manual_merge));
  const text = raw().value;
  expect(text).toContain('"name": "Remote"');
  await act(async () => gate.release());
  expect(raw().value).toBe(text);
  expect(button(labels.write_back)).toBeEnabled();
});

it('an old slow history read cannot lock unrelated decisions after saving', async () => {
  seedList();
  seedDeck();
  const gate = defer();
  render(<RecordConflictsPanel />);
  const cards = await screen.findAllByTestId('conflict-card-same');
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const response = await dispatch(cmd, args);
    if (cmd === snapshotList) await gate.wait;
    return response;
  });
  await click(button(labels.manual_merge, cards.find(el => el.querySelector('[title="vfs"]'))!));
  await click(button(labels.write_back));
  bridge.invoke.mockImplementation(dispatch);
  await refresh();
  expect(button(labels.manual_merge)).toBeEnabled();
  expect(button(labels.snapshot_rollback_button)).toBeEnabled();
  await act(async () => gate.release());
});

it('keeps the last pair together across 500-group pages and an insertion during a 2,000-group refresh', async () => {
  seedList('oldest');
  const db = storage.database('vfs');
  db.exec(`UPDATE __sync_conflicts SET detected_at='2026-01-01 00:00:00' WHERE record_id='oldest';
    WITH RECURSIVE item(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM item WHERE n<2000)
    INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,detected_at)
    SELECT 'todo_lists','new-'||n,'cloud','null','2026-08-01 00:00:00' FROM item;`);
  const current = () => true;
  const first = (await readConflictWindow(500, current))!;
  expect(first.list).toHaveLength(500);
  const second = (await readConflictWindow(1000, current, { rows: first.list, total: first.total }))!;
  expect(new Set(second.list.map(row => row.record_id)).size).toBe(1000);
  expect(calls(list)).toEqual([{ limit: 500, offset: 0 }, { limit: 500, offset: 500 }]);
  bridge.invoke.mockImplementation((cmd, args) => {
    if (cmd === list && args.offset === 2000) {
      bridge.invoke.mockImplementation(dispatch);
      saveConflictRecord(db, { table_name: 'todo_lists', record_id: 'newest', side: 'Cloud', data: null });
    }
    return dispatch(cmd, args);
  });
  const latest = (await readConflictWindow(2500, current))!;
  expect(latest.total).toBe(2002);
  expect(new Set(latest.list.map(row => row.record_id)).size).toBe(2002);
  expect(latest.list.filter(row => row.record_id === 'oldest').map(row => row.side).sort()).toEqual(['cloud', 'local']);
});

it('withdraws a bulk confirmation if one of the selected records changes on refresh', async () => {
  const item = seedList();
  seedDeck();
  render(<RecordConflictsPanel />);
  await screen.findAllByTestId('conflict-card-same');
  await click(button(labels.conflict_bulk_use_cloud));
  await screen.findByRole('alertdialog');
  saveConflictRecord(storage.database('vfs'), {
    table_name: 'todo_lists', record_id: 'same', side: 'Cloud', data: { ...item.cloud, title: 'Next' },
  });
  await refresh();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(calls(resolve)).toHaveLength(0);
  expect(item.read()).toEqual(item.local);
  expect(button(labels.conflict_bulk_use_cloud)).toBeEnabled();
});

it('withdraws a rollback confirmation when another client already restored the batch', async () => {
  const item = seedList();
  await host.invoke(resolve, {
    databaseName: 'vfs', tableName: 'todo_lists', recordId: 'same',
    resolution: 'keep_cloud', mergedDataJson: null, expectedConflictIds: [1, 2],
  });
  render(<RecordConflictsPanel />);
  await click(await screen.findByRole('button', { name: labels.snapshot_rollback_button }));
  await screen.findByRole('alertdialog');
  const [batch] = await host.invoke(snapshotList, { limit: 20 }) as { batch_id: string }[];
  await host.invoke(rollback, { databaseName: 'vfs', batchId: batch.batch_id });
  await refresh();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(calls(rollback)).toHaveLength(0);
  expect(item.read()).toMatchObject({ ...item.local, updated_at: expect.any(String) });
  expect(screen.getByText(labels.snapshot_rolled_back_label)).toBeInTheDocument();
});

it('matches each edit and the fallback badge to its own database when names, record IDs and conflict IDs coincide', async () => {
  const db = storage.database('chat_v2');
  db.run(`INSERT INTO chat_v2_sessions(id, mode, title, created_at, updated_at)
    VALUES ('same', 'general_chat', 'Same', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
  const read = () => getRecordData(db, 'chat_v2_sessions', 'same', 'id');
  const local = read();
  if (!local || typeof local !== 'object') throw new Error('missing session fixture');
  const cloud = { ...local, title: 'Remote chat' };
  saveConflictRecord(db, { table_name: 'chat_v2_sessions', record_id: 'same', side: 'Local', data: local });
  saveConflictRecord(db, { table_name: 'chat_v2_sessions', record_id: 'same', side: 'Cloud', data: cloud });
  const fixtures = [
    { databaseName: 'mistakes', tableName: 'anki_decks', ...seedDeck() },
    { databaseName: 'chat_v2', tableName: 'chat_v2_sessions', read, local, cloud },
    { databaseName: 'vfs', tableName: 'todo_lists', ...seedList() },
  ];
  const onCountChange = vi.fn();
  bridge.invoke.mockImplementation((cmd, args) => cmd === 'data_governance_count_record_conflicts'
    ? { per_database: {}, total_groups: 0, total_rows: 0 } : dispatch(cmd, args));
  render(<RecordConflictsPanel onCountChange={onCountChange} />);
  await screen.findAllByTestId('conflict-card-same');
  expect(onCountChange).toHaveBeenLastCalledWith(3);
  expect(useGlobalSyncStore.getState().unresolvedConflictPerDb).toEqual({
    chat_v2: { groups: 1, rows: 2 }, mistakes: { groups: 1, rows: 2 }, vfs: { groups: 1, rows: 2 },
  });
  bridge.invoke.mockImplementation(dispatch);
  for (const [index, fixture] of fixtures.entries()) {
    const { databaseName, tableName } = fixture;
    const card = screen.getAllByTestId('conflict-card-same').find(el => el.querySelector(`[title="${databaseName}"]`))!;
    await click(button(labels.manual_merge, card));
    const mergedDataJson = raw().value;
    await click(button(labels.write_back));
    expect(calls(resolve)[index]).toMatchObject({
      databaseName, tableName, recordId: 'same', resolution: 'merged', expectedConflictIds: [1, 2], mergedDataJson,
    });
    expect(onCountChange).toHaveBeenLastCalledWith(2 - index);
    fixtures.forEach((row, i) => {
      expect(row.read()).toEqual(i > index ? row.local : {
        ...row.cloud, ...(row.databaseName === 'vfs' ? { is_favorite: 0 } : {}), updated_at: expect.any(String),
      });
    });
  }
  expect(screen.getAllByRole('button', { name: labels.snapshot_rollback_button })).toHaveLength(3);
});

it('distinguishes transaction failures from profile refresh warnings after committing and undoing', async () => {
  const db = storage.database('vfs');
  db.run(`INSERT INTO mastery_events(id,created_at,source,concept_key,item_id,outcome,weight,signal,updated_at)
    VALUES ('m','2026-01-01T00:00:00Z','qbank','math','q','wrong',0.25,0.0,'2026-01-01T00:00:00Z')`);
  const read = () => getRecordData(db, 'mastery_events', 'm', 'id');
  const local = read();
  if (!local || typeof local !== 'object') throw new Error('missing mastery event');
  const cloud = { ...local, outcome: 'correct', weight: 1 };
  saveConflictRecord(db, { table_name: 'mastery_events', record_id: 'm', side: 'Local', data: local });
  saveConflictRecord(db, { table_name: 'mastery_events', record_id: 'm', side: 'Cloud', data: cloud });
  render(<RecordConflictsPanel />);
  await click(await screen.findByRole('button', { name: labels.manual_merge }));
  const draft = raw().value;
  // An incidental error string inside a rolled-back transaction is not a receipt.
  mastery.recomputeAllStatesWithConn.mockImplementationOnce(() => { throw new Error('unavailable: E_SYNC_PROFILE_REFRESH'); });
  await click(button(labels.write_back));
  expect(read()).toEqual(local);
  expect(bridge.notify).toHaveBeenLastCalledWith('error', expect.any(String));
  expect(raw().value).toBe(draft);
  const offlineProfile = () => { throw new Error('offline profile'); };
  mastery.syncAllLearnerProfiles.mockImplementationOnce(offlineProfile);
  await click(button(labels.write_back));
  expect(read()).toMatchObject({ outcome: 'correct' });
  expect(bridge.notify).toHaveBeenLastCalledWith('warning', labels.profile_refresh);
  expect(screen.getByText(labels.conflict_empty)).toBeInTheDocument();
  mastery.syncAllLearnerProfiles.mockImplementationOnce(offlineProfile);
  await click(button(labels.snapshot_rollback_button));
  await click(button(labels.snapshot_rollback_confirm_action, await screen.findByRole('alertdialog')));
  expect(read()).toMatchObject({ ...local, updated_at: expect.any(String) });
  expect(bridge.notify).toHaveBeenLastCalledWith('warning', labels.profile_refresh);
  expect(screen.getByText(labels.snapshot_rolled_back_label)).toBeInTheDocument();
  expect(calls(resolve)).toHaveLength(2);
  expect(calls(rollback)).toHaveLength(1);
});

it('does not report its own committed merge as an outside edit if focus returns before the IPC reply', async () => {
  const item = seedList();
  const committed = defer();
  const reply = defer();
  bridge.invoke.mockImplementation(async (cmd, args) => {
    const result = await dispatch(cmd, args);
    if (cmd === resolve) {
      committed.release();
      await reply.wait;
    }
    return result;
  });
  render(<RecordConflictsPanel />);
  await click(await screen.findByRole('button', { name: labels.manual_merge }));
  await click(button(labels.write_back));
  await committed.wait;
  expect(item.read()).toMatchObject({ title: 'Remote' });
  await refresh();
  const staleNotice = screen.queryByText(labels.conflict_changed);
  await act(async () => reply.release());
  expect(staleNotice).toBeNull();
  expect(screen.queryByText(labels.conflict_changed)).toBeNull();
  expect(screen.queryByRole('textbox', { name: labels.merge_raw_json_summary })).toBeNull();
  expect(button(labels.snapshot_rollback_button)).toBeEnabled();
});

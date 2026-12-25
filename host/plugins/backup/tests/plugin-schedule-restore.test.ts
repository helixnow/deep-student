import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createStartupGate } from '../../../../electron/startup-gate.ts';
import { createTestHost, definePlugin, type TestHost } from '../../../kernel/testing.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import desktopSettings, { createSettingsService } from '../../../platform/settings/index.ts';
import { DataSpaceManager } from '../../../platform/storage/data-space.ts';
import { createStorageService, openFileDatabase } from '../../../platform/storage/service.ts';
import pluginServices from '../../plugin-services/index.ts';
import type { BackupJobResultPayload, BackupJobStartResponse } from '../api.ts';
import backupPlugin from '../index.ts';
import { capturePluginRestoreState, parsePluginRestoreState, sanitizeSnapshotSettings } from '../repository/backup-settings.ts';
import { DATABASE_IDS } from '../src/migrations.ts';
import { sanitizeWebviewSettings, WEBVIEW_MIRROR_KEY } from '../src/portable-settings.ts';
import { finalizeRestoreActivation } from '../src/restore-commands.ts';
import { createDatabaseFile, installSyncService, waitForJob } from './helpers.ts';

const plugin = 'workshop.plugin-00000000-0000-4000-8000-000000000001';
const jobId = 'nightly-summary';
const nightly = `plugin.schedule.${plugin}.${jobId}`;
const enabled = 'plugin.ilinkbot.enabled';
const prompt = 'plugin.ilinkbot.system_prompt';
const settingsTable = 'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)';
const at = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime();

async function startNightly(settings: ReturnType<typeof createSettingsService>, now: number) {
  const run = vi.fn();
  const host = await createTestHost({ provide: { settings }, plugins: [pluginServices] });
  vi.useFakeTimers({ toFake: ['Date'], now });
  try {
    await host.install(definePlugin({
      meta: { id: plugin, version: '1.0.0', platforms: ['desktop'] },
      inject: ['pluginSchedule'],
      apply(ctx) { ctx.pluginSchedule.daily(jobId, '22:00', run); },
    }));
    await setImmediate();
    return run;
  } finally {
    vi.useRealTimers();
    await host.dispose();
  }
}

async function desktop(restartRoot?: string) {
  const host = await createTestHost({ app: { dataDir: restartRoot } });
  onTestFinished(() => host.dispose());
  const root = host.app.dataDir;
  const env = { HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
    XDG_DATA_HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root };
  const paths = createPaths({ dataDir: root, env, platform: 'linux' });
  const secrets = createSecretsService({
    os: paths.os, env, keystore: null,
    log: { target: 'test', error() {}, warn() {}, info() {}, debug() {}, trace() {} },
  });
  const space = new DataSpaceManager(root, secrets.publication);
  await space.initializeOnStart();
  const storage = createStorageService({ baseDir: root, dataLocalDir: root });
  host.ctx.effect(() => () => storage.dispose());
  host.ctx.provide('storage', storage);
  host.ctx.provide('secrets', secrets);
  host.ctx.provide('paths', paths);
  host.ctx.provide('dataSpace', space);
  await host.install(desktopSettings);
  if (restartRoot) {
    host.ctx.provide('syncSupport', { state: { recordDeviceRotation() {} } });
    expect(await finalizeRestoreActivation(host.ctx, space.activeDir())).toBe(true);
  } else {
    for (const id of DATABASE_IDS) createDatabaseFile(storage.pathOf(id), id === 'mistakes' ? settingsTable : undefined);
    const gate = createStartupGate();
    gate.markStartupReady();
    host.ctx.provide('startupGate', gate);
    host.ctx.provide('files', createNodeFiles({ roots: [{ name: 'appData', path: root }] }));
    await host.install(backupPlugin);
    await installSyncService(host);
  }
  return host;
}

async function runJob(host: TestHost, signal: AbortSignal, command: string, args: Record<string, unknown>) {
  const { job_id } = await host.invoke<BackupJobStartResponse>(command, args);
  const job = await waitForJob(host, job_id, signal);
  expect(job.status, String(job.message)).toBe('completed');
  return job.result as BackupJobResultPayload;
}

it('keeps the completed nightly slot and local pause across a full restore and restart', async ({ signal }) => {
  const host = await desktop();
  const settings = host.ctx.settings;
  settings.save(enabled, 'true');
  settings.save(prompt, 'archived prompt');
  expect(await startNightly(settings, at(15, 21))).not.toHaveBeenCalled();
  const backup = await runJob(host, signal, 'data_governance_run_backup', { includeAssets: true, backupType: 'full' });
  expect(await startNightly(settings, at(15, 22))).toHaveBeenCalledTimes(1);
  const completed = settings.get(nightly);
  const other = `plugin.schedule.${plugin}.interval.poll`;
  settings.save(other, completed!);
  settings.save(enabled, 'false');
  settings.save(prompt, 'newer prompt');
  await runJob(host, signal, 'data_governance_restore_backup', { backupId: backup.output_path });

  const restored = (await desktop(host.app.dataDir)).ctx.settings;
  expect.soft(await startNightly(restored, at(15, 23))).not.toHaveBeenCalled();
  expect.soft(restored.get(nightly)).toBe(completed);
  expect.soft(restored.get(other)).toBe(completed);
  expect.soft(restored.get(enabled)).toBe('false');
  expect(restored.get(prompt)).toBe('archived prompt');
  const next = await startNightly(restored, at(16, 22));
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0]?.[0]).toMatchObject({ scheduledAt: at(16, 22), catchUp: false, lastRunAt: at(15, 22) });
});

it('can recover a damaged local settings table without accepting the archived grant or schedule', async ({ signal }) => {
  const host = await desktop();
  host.ctx.settings.save(enabled, 'true');
  host.ctx.settings.save(nightly, JSON.stringify({ last: at(14, 22), since: at(14, 20) }));
  const backup = await runJob(host, signal, 'data_governance_run_backup', { includeAssets: true, backupType: 'full' });
  host.ctx.storage.database('mistakes').exec('DROP TABLE settings');
  await runJob(host, signal, 'data_governance_restore_backup', { backupId: backup.output_path });
  const restored = (await desktop(host.app.dataDir)).ctx.settings;
  expect(restored.get(enabled)).toBe('false');
  expect(restored.get(nightly)).toBeNull();
});

function snapshot() {
  const db = openFileDatabase(':memory:');
  onTestFinished(() => db.close());
  db.exec(settingsTable);
  const settings = createSettingsService({ db: () => db, secureStore: () => null, secrets: { isSensitiveKey: () => false } });
  const source = {
    [nightly]: JSON.stringify({ last: at(14, 22), since: at(14, 20) }), [enabled]: 'true',
    [prompt]: 'archived prompt', 'plugin.example.enabled': 'true', theme: 'dark',
  };
  for (const [key, value] of Object.entries(source)) settings.save(key, value);
  settings.save(WEBVIEW_MIRROR_KEY, JSON.stringify(source));
  return { db, settings };
}

it('starts unseen jobs at registration time and does not grant autostart from an archive', async () => {
  const { db, settings } = snapshot();
  sanitizeSnapshotSettings(db, { portable: false, pausedBackupConfig: null, localCloudConfig: null });
  const now = at(15, 23);
  expect.soft(await startNightly(settings, now)).not.toHaveBeenCalled();
  expect.soft(JSON.parse(settings.get(nightly)!)).toEqual({ last: null, since: now });
  expect.soft(settings.get(enabled)).toBe('false');
  expect.soft(settings.get('plugin.example.enabled')).toBe('true');
  expect(JSON.parse(settings.get(WEBVIEW_MIRROR_KEY)!)).toEqual({
    [prompt]: 'archived prompt', 'plugin.example.enabled': 'true', theme: 'dark',
  });
});

it('keeps plugin settings out of plaintext SQLite and WebView exports', () => {
  const { db, settings } = snapshot();
  const webview = sanitizeWebviewSettings(settings.get(WEBVIEW_MIRROR_KEY)!, true);
  sanitizeSnapshotSettings(db, { portable: true });
  expect(settings.listByPrefix('plugin.')).toEqual([]);
  expect(settings.get(WEBVIEW_MIRROR_KEY)).toBe(webview);
  expect(JSON.parse(webview)).toEqual({ theme: 'dark' });
});

it('round-trips only local grants and well-formed watermarks through a replayed restore intent', () => {
  const { settings: local } = snapshot();
  local.save(enabled, '1');
  const record = { last: null, since: at(15, 20) };
  local.save(nightly, JSON.stringify(record));
  local.save(`${nightly}.broken`, '{');
  local.save(`${nightly}.invalid`, JSON.stringify({ last: 'bad', since: 1 }));
  const state = parsePluginRestoreState(JSON.parse(JSON.stringify(capturePluginRestoreState(local))));
  expect(state).toEqual({ ilinkbotEnabled: true, schedules: { [nightly]: record } });
  const { db, settings } = snapshot();
  settings.save(enabled, 'false');
  for (let attempt = 0; attempt < 2; attempt++) {
    sanitizeSnapshotSettings(db, {
      portable: false, pausedBackupConfig: null, localCloudConfig: null, localPluginState: state,
    });
    expect(settings.get(enabled)).toBe('true');
    expect(JSON.parse(settings.get(nightly)!)).toEqual(record);
  }
  expect(capturePluginRestoreState(undefined)).toEqual({ ilinkbotEnabled: false, schedules: {} });
});

it('rejects unexpected intent keys, malformed schedules and non-boolean grants', () => {
  const record = { last: null, since: 1 };
  const valid = { ilinkbotEnabled: true, schedules: { [nightly]: record } };
  for (const invalid of [
    undefined, null, [], { ...valid, [enabled]: 'true' }, { ...valid, ilinkbotEnabled: 'false' },
    { ...valid, schedules: [] }, { ...valid, schedules: new Map() },
    { ...valid, schedules: { ...valid.schedules, 'backup.config': record } },
    { ...valid, schedules: { 'plugin.schedule.': record } },
    { ...valid, schedules: { [nightly]: { ...record, last: -1 } } },
    { ...valid, schedules: { [nightly]: { ...record, since: Infinity } } },
    { ...valid, schedules: { [nightly]: { ...record, extra: 'untrusted' } } },
  ]) expect(parsePluginRestoreState(invalid)).toBeUndefined();
});

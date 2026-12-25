import { mkdirSync } from 'node:fs';
import { expect } from 'vitest';
import { createStartupGate } from '../../../../electron/startup-gate.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { createNodeFiles } from '../../../platform/files/index.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { createPaths } from '../../../platform/paths/index.ts';
import { createSecretsService } from '../../../platform/secrets/index.ts';
import settings from '../../../platform/settings/index.ts';
import storage from '../../../platform/storage/index.ts';
import notes from '../../notes/index.ts';
import sync from '../../sync/index.ts';
import syncSupport from '../../sync-support/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import backup from '../index.ts';
import type { BackupJobResultPayload } from '../api.ts';
import { waitForJob } from './helpers.ts';
import { startupEventSink } from './startup-event-sink.ts';

/** Rebuild the desktop host from disk, including the storage startup preflight and activation finalizer. */
export async function withDesktop<T>(
  root: string,
  use: (host: TestHost, events: ReturnType<typeof startupEventSink>) => Promise<T>,
  options: { beforeFinalizers?: (host: TestHost) => Promise<void>; withoutSync?: boolean } = {},
): Promise<T> {
  mkdirSync(root, { recursive: true });
  const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    XDG_DATA_HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, HOSTNAME: 'desktop-test' };
  const platform = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
  const paths = createPaths({ dataDir: root, platform, env, log: () => {} });
  const log = { target: 'recovery', error() {}, warn() {}, info() {}, debug() {}, trace() {} };
  const secrets = createSecretsService({ os: paths.os, env, keystore: null, log });
  const gate = createStartupGate();
  const host = await createTestHost({
    app: { dataDir: root, platform },
    provide: { paths, secrets, startupGate: gate, log: { logger: () => log, async recordError() {} },
      files: createNodeFiles({ roots: [{ name: 'appData', path: root }] }) },
    plugins: [storage],
  });
  try {
    const sink = startupEventSink(host);
    if (!host.ctx.dataSpace.status().recovery_required && !host.ctx.storage.startupMaintenance()) {
      host.ctx.provide('nativeCompression', compression);
      host.ctx.provide('syncProvider', {});
      host.ctx.provide('vfsDatabase', { isInMaintenanceMode: () => false });
      host.ctx.provide('mastery', { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });
      await host.install(settings, vfsRepos, notes, syncSupport, backup);
      if (!options.withoutSync) await host.install(sync);
      await options.beforeFinalizers?.(host);
      await host.ctx.storage.runStartupFinalizers();
    }
    gate.markStartupReady();
    return await use(host, sink);
  } finally {
    await host.dispose();
  }
}

export async function desktopJob(host: TestHost, signal: AbortSignal, command: string, args: Record<string, unknown>) {
  const { job_id } = await host.invoke<{ job_id: string }>(command, args);
  return waitForJob(host, job_id, signal);
}

export async function fullBackup(host: TestHost, signal: AbortSignal) {
  const job = await desktopJob(host, signal, 'data_governance_run_backup', { includeAssets: true, backupType: 'full' });
  expect(job.status, String(job.message)).toBe('completed');
  const id = (job.result as BackupJobResultPayload).output_path!;
  expect(await host.invoke('data_governance_verify_backup', { backupId: id })).toMatchObject({ is_valid: true });
  return id;
}

export async function stageRestore(host: TestHost, signal: AbortSignal, backupId: string) {
  const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId });
  expect(job.status, String(job.message)).toBe('completed');
  expect(job.result).toMatchObject({ success: true, requires_restart: true });
  expect(host.ctx.dataSpace.restoreCutoverPending()).toMatchObject({ backup_id: backupId, activation_committed: false });
  return job.result as BackupJobResultPayload;
}

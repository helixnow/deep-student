import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import type { BackupJobEvent } from '../api.ts';
import { loadManifest, saveManifest, updateCoverage, validateForSlotRestore } from '../src/manifest.ts';
import { createBackupHost, createDatabaseFile, createRealStorage, hostBackupRoot, sha256, waitForJob } from './helpers.ts';

const hosts: TestHost[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const host of hosts.splice(0).reverse()) await host.dispose();
});

const password = 'isolated-sample-password';
const combined = 'data_governance_backup_and_export_zip';
const exportZip = 'data_governance_export_zip';
const importZip = 'data_governance_import_zip';
const resume = 'data_governance_resume_backup_job';
const pending = 'data_governance_list_resumable_jobs';

async function setup(dataDir?: string) {
  const { host } = await createBackupHost({
    dataDir, secrets: true, storageFactory: (base, active) => createRealStorage(active, base),
  });
  hosts.push(host);
  if (!dataDir) {
    const slot = join(host.app.dataDir, 'slots', 'slotA');
    for (const name of ['databases/vfs.db', 'mistakes.db', 'llm_usage.db', 'chat_v2.db']) {
      createDatabaseFile(join(slot, name), `CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('${name}')`);
    }
    mkdirSync(join(slot, 'images'));
    writeFileSync(join(slot, 'images', 'lesson.bin'), '独立附件');
  }
  return host;
}

async function run(host: TestHost, command: string, args: Record<string, unknown>) {
  const { job_id } = await host.invoke<{ job_id: string }>(command, args);
  return waitForJob(host, job_id);
}

function observe(host: TestHost, visit: (event: BackupJobEvent) => void) {
  const push = host.events.push.bind(host.events);
  return vi.spyOn(host.events, 'push').mockImplementation((...events) => {
    for (const event of events) if (event.event === 'backup-job-progress') visit(event.payload as BackupJobEvent);
    return push(...events);
  });
}

async function checkLocal(host: TestHost, restorable: boolean) {
  const list = await host.invoke<Array<{ path: string }>>('data_governance_get_backup_list');
  expect(list).toMatchObject([{ restorable, recovery_kind: restorable ? 'disaster_recovery' : 'partial_archive' }]);
  const backupId = list[0]!.path;
  const manifest = loadManifest(join(hostBackupRoot(host), backupId, 'manifest.json'));
  if (restorable) validateForSlotRestore(manifest);
  else expect(() => validateForSlotRestore(manifest)).toThrow();
  expect(await host.invoke('data_governance_verify_backup_with_assets', { backupId })).toMatchObject({ is_valid: true });
  return backupId;
}

it.each([true, false])('reports the actual local snapshot when ZIP compression is cancelled (full=%s)', async full => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'cancelled.zip');
  let accepted = false;
  observe(host, event => {
    if (!accepted && event.phase === 'compress') accepted = host.ctx.backup.jobs.requestCancel(event.job_id);
  });
  const result = await run(host, combined, { outputPath, addToBackupList: false, includeAssets: full });
  expect(accepted).toBe(true);
  expect(result.status).toBe('cancelled');
  expect(existsSync(outputPath)).toBe(false);
  const backupId = await checkLocal(host, full);
  expect(result.result).toMatchObject({
    success: false, output_path: null, stats: { add_to_backup_list: true, backup_id: backupId, local_restorable: full },
  });
  expect(await host.invoke(pending)).toEqual([]);
});

it('keeps a verified local snapshot on ENOSPC, with no ZIP success or bogus resume action', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'write-failure.zip');
  const files = host.ctx.files;
  const openFile = files.openFile.bind(files);
  const fault = vi.spyOn(files, 'openFile').mockImplementation(async (path, options) => {
    const handle = await openFile(path, options);
    if (basename(path).startsWith('.write-failure.zip.')) {
      vi.spyOn(handle, 'sync').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    }
    return handle;
  });
  const result = await run(host, combined, { outputPath, addToBackupList: false });
  fault.mockRestore();
  expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('ENOSPC'), resumable: false });
  expect(existsSync(outputPath)).toBe(false);
  expect(readdirSync(host.app.dataDir).filter(name => name.startsWith('.write-failure.zip.'))).toEqual([]);
  const backupId = await checkLocal(host, true);
  expect(result.result).toMatchObject({
    success: false, output_path: null, resumable_job_id: null, stats: { add_to_backup_list: true, backup_id: backupId },
  });
  expect(await host.invoke(pending)).toEqual([]);
});

it('keeps the first export when another file appears at publication and never shows success before commit', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'same-day.zip');
  const previous = Buffer.from('other window');
  observe(host, event => {
    if (event.phase === 'replace') writeFileSync(outputPath, previous, { flag: 'wx' });
  });
  const result = await run(host, combined, { outputPath, addToBackupList: false });
  expect(readFileSync(outputPath)).toEqual(previous);
  expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('已存在') });
  await checkLocal(host, true);
});

it('rejects publication without emitting completed progress for an import that cannot be renamed', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'sample.zip');
  expect(await run(host, combined, { outputPath: zipPath })).toMatchObject({ status: 'completed' });
  const target = join(hostBackupRoot(host), 'occupied');
  observe(host, event => {
    if (event.phase === 'replace') {
      mkdirSync(target);
      writeFileSync(join(target, 'keep'), 'do not change');
    }
  });
  const result = await run(host, importZip, { zipPath, backupId: 'occupied' });
  expect(result.status).toBe('failed');
  expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('do not change');
  const events = (host.eventsNamed('backup-job-progress') as BackupJobEvent[]).filter(event => event.job_id === result.job_id);
  expect(events.filter(event => event.phase === 'completed' || event.progress === 100)).toEqual([]);
});

async function interruptedImport() {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'restart.zip');
  expect(await run(host, combined, { outputPath: zipPath })).toMatchObject({ status: 'completed' });
  let checkpoint: Buffer | undefined;
  const listener = observe(host, event => {
    if (event.phase !== 'extract' || event.processed_items < 2 || checkpoint) return;
    checkpoint = readFileSync(join(host.app.dataDir, 'backup_jobs', `${event.job_id}.json`));
    host.ctx.backup.jobs.requestCancel(event.job_id);
  });
  const stopped = await run(host, importZip, { zipPath, backupId: 'after-restart' });
  listener.mockRestore();
  expect(stopped.status).toBe('cancelled');
  expect(checkpoint).toBeDefined();
  const jobId = String(stopped.job_id);
  const path = join(host.app.dataDir, 'backup_jobs', `${jobId}.json`);
  const stage = join(hostBackupRoot(host), '.importing', jobId);
  // Reproduce the on-disk boundary between two extraction writes, without stopping the test runner.
  mkdirSync(stage, { recursive: true });
  const fragment = '.chat_v2.db.c2bc50a5-e7e6-485a-8925-111111111111.tmp';
  writeFileSync(join(stage, fragment), 'incomplete');
  writeFileSync(path, checkpoint!);
  expect(await host.invoke(pending)).toEqual([]);
  return { host, zipPath, jobId, path, checkpoint, fragment };
}

it('offers only an interrupted, unpublished ZIP job on reopen and resumes it without stray temporary data', async () => {
  const { host, jobId, path, checkpoint, fragment } = await interruptedImport();
  const reopened = await setup(host.app.dataDir);
  const jobs = await reopened.invoke<Array<{ progress: number }>>(pending);
  expect(jobs).toMatchObject([{ job_id: jobId, kind: 'import', status: 'failed', requires_password: false }]);
  expect(jobs[0]!.progress).toBeGreaterThan(0);
  expect(await run(reopened, resume, { jobId })).toMatchObject({
    status: 'completed', result: { stats: { backup_id: 'after-restart', restorable: false } },
  });
  expect(readdirSync(join(hostBackupRoot(host), '.importing'))).toEqual([]);
  const target = join(hostBackupRoot(host), 'after-restart');
  expect(existsSync(join(target, fragment))).toBe(false);
  expect(await reopened.invoke('data_governance_verify_backup_with_assets', { backupId: 'after-restart' })).toMatchObject({ is_valid: true });
  // A crash after rename must not turn the previous running record into a repeat action.
  writeFileSync(path, checkpoint!);
  const again = await setup(host.app.dataDir);
  expect(await again.invoke(pending)).toEqual([]);
  await expect(again.invoke(resume, { jobId })).rejects.toBeDefined();
  expect(await again.invoke('data_governance_get_backup_list')).toHaveLength(2);
});

it('can resume the same ZIP import after a second interruption during staging cleanup', async () => {
  const { host, zipPath, jobId, path, checkpoint, fragment } = await interruptedImport();
  const source = sha256(readFileSync(zipPath));
  const retry = await setup(host.app.dataDir);
  const { promises } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const rename = promises.rename;
  const stop = vi.spyOn(promises, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (!String(to).endsWith('.interrupted')) return;
    // Leave the disk exactly as it was at interruption, before a terminal job record can be written.
    vi.spyOn(retry.ctx.backup.jobs, 'persistJob').mockImplementation(() => { throw new Error('worker stopped'); });
    throw new Error('interrupted after quarantine');
  });
  syncBuiltinESMExports();
  try {
    expect(await run(retry, resume, { jobId })).toMatchObject({
      status: 'failed', message: expect.stringContaining('interrupted after quarantine'),
    });
  } finally {
    stop.mockRestore();
    syncBuiltinESMExports();
  }
  expect(readFileSync(path)).toEqual(checkpoint);
  const importRoot = join(hostBackupRoot(host), '.importing');
  expect(readdirSync(importRoot).sort()).toEqual([expect.stringMatching(/\.interrupted$/), jobId]);
  expect(existsSync(join(hostBackupRoot(host), 'after-restart'))).toBe(false);

  const reopened = await setup(host.app.dataDir);
  expect(await reopened.invoke(pending)).toMatchObject([{ job_id: jobId, status: 'failed' }]);
  expect(await run(reopened, resume, { jobId })).toMatchObject({ status: 'completed' });
  expect(sha256(readFileSync(zipPath))).toBe(source);
  expect(readdirSync(importRoot)).toEqual([]);
  expect(existsSync(join(hostBackupRoot(host), 'after-restart', fragment))).toBe(false);
  expect(await reopened.invoke('data_governance_verify_backup_with_assets', { backupId: 'after-restart' })).toMatchObject({ is_valid: true });
  expect(await reopened.invoke(pending)).toEqual([]);
});

it('drops staging and quarantined fragments when cancelling after a restart', async () => {
  const { host, jobId, zipPath } = await interruptedImport();
  const source = sha256(readFileSync(zipPath));
  const retry = await setup(host.app.dataDir);
  observe(retry, event => {
    if (event.phase === 'scan') retry.ctx.backup.jobs.requestCancel(event.job_id);
  });
  expect(await run(retry, resume, { jobId })).toMatchObject({ status: 'cancelled' });
  expect(sha256(readFileSync(zipPath))).toBe(source);
  expect(readdirSync(join(hostBackupRoot(host), '.importing'))).toEqual([]);
  expect(existsSync(join(hostBackupRoot(host), 'after-restart'))).toBe(false);
  expect(await retry.invoke(pending)).toEqual([]);
});

it('keeps the checkpoint when quarantine removal fails and cleans it on the next retry', async () => {
  const { host, jobId, zipPath } = await interruptedImport();
  const source = sha256(readFileSync(zipPath));
  const retry = await setup(host.app.dataDir);
  const { promises } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const remove = promises.rm;
  const failure = vi.spyOn(promises, 'rm').mockImplementation(async (path, options) => {
    if (String(path).endsWith('.interrupted')) throw new Error('quarantine busy');
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    expect(await run(retry, resume, { jobId })).toMatchObject({
      status: 'failed', message: expect.stringContaining('quarantine busy'),
    });
  } finally {
    failure.mockRestore();
    syncBuiltinESMExports();
  }
  expect(existsSync(join(hostBackupRoot(host), 'after-restart'))).toBe(false);
  const reopened = await setup(host.app.dataDir);
  expect(await reopened.invoke(pending)).toMatchObject([{ job_id: jobId, status: 'failed' }]);
  expect(await run(reopened, resume, { jobId })).toMatchObject({ status: 'completed' });
  expect(sha256(readFileSync(zipPath))).toBe(source);
  expect(readdirSync(join(hostBackupRoot(host), '.importing'))).toEqual([]);
});

it('does not import a different archive which replaced a failed job’s input at the same path', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'lesson.zip');
  const secondPath = join(host.app.dataDir, 'different.zip');
  expect(await run(host, combined, { outputPath: zipPath, encryptionPassword: password })).toMatchObject({ status: 'completed' });
  const failed = await run(host, importZip, { zipPath, backupId: 'expected-full', password: 'wrong-password' });
  expect(failed).toMatchObject({ status: 'failed', resumable: true });
  expect(await host.invoke(pending)).toMatchObject([{ job_id: failed.job_id, requires_password: true }]);
  expect(await run(host, combined, { outputPath: secondPath, encryptionPassword: password, includeAssets: false }))
    .toMatchObject({ status: 'completed', result: { stats: { restorable: false } } });
  writeFileSync(zipPath, readFileSync(secondPath));
  const reopened = await setup(host.app.dataDir);
  await expect(reopened.invoke(resume, { jobId: failed.job_id, password })).rejects.toContain('已更改');
  expect(existsSync(join(hostBackupRoot(host), 'expected-full'))).toBe(false);
  expect(await reopened.invoke('data_governance_get_backup_list')).toHaveLength(2);
});

it('never offers a ZIP export checkpoint as a plain local backup after restart', async () => {
  const host = await setup();
  const job = host.ctx.backup.jobs.createJob('export');
  job.setParams({ output_path: join(host.app.dataDir, 'old.zip'), include_assets: true, include_checksums: true });
  job.markRunning('compress', 60, 'zip compression', 3, 5);
  job.initCheckpoint(5);
  job.fail('interrupted legacy export');
  const reopened = await setup(host.app.dataDir);
  expect(await reopened.invoke(pending)).toEqual([]);
  await expect(reopened.invoke(resume, { jobId: job.job_id })).rejects.toContain('ZIP');
  expect(await reopened.invoke('data_governance_get_backup_list')).toEqual([]);
});

it('does not advertise a lost checkpoint when writing the job record fails', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'checkpoint.zip');
  expect(await run(host, combined, { outputPath: zipPath, encryptionPassword: password })).toMatchObject({ status: 'completed' });
  const fault = vi.spyOn(host.ctx.backup.jobs, 'persistJob').mockImplementation(() => { throw new Error('ENOSPC'); });
  const failed = await run(host, importZip, { zipPath, backupId: 'not-written', password: 'wrong-password' });
  fault.mockRestore();
  expect(await host.invoke(pending)).toEqual([]);
  expect(failed).toMatchObject({ status: 'failed', resumable: false, result: { success: false, resumable_job_id: null } });
  expect(existsSync(zipPath)).toBe(true);
  expect(existsSync(join(hostBackupRoot(host), 'not-written'))).toBe(false);
});

it('refuses a second import of the same selected ZIP while queued, then allows an intentional new import', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'chosen.zip');
  expect(await run(host, combined, { outputPath: zipPath })).toMatchObject({ status: 'completed' });
  const guard = host.ctx.backup.tryAcquireOperation('backup');
  const start = () => host.invoke<{ job_id: string }>(importZip, { zipPath });
  const attempts = await Promise.allSettled([start(), start()]).finally(() => guard.release());
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled') expect((await waitForJob(host, attempt.value.job_id)).status).toBe('completed');
  }
  expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1);
  expect(await host.invoke('data_governance_get_backup_list')).toHaveLength(2);
  expect(await run(host, importZip, { zipPath, backupId: 'on-purpose' })).toMatchObject({ status: 'completed' });
});

it('honors cancellation while the import preflight is still reading an invalid ZIP', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'incomplete.zip');
  writeFileSync(zipPath, 'not yet downloaded');
  const { job_id } = await host.invoke<{ job_id: string }>(importZip, { zipPath });
  expect(await host.invoke('data_governance_cancel_backup', { jobId: job_id })).toBe(true);
  expect(await waitForJob(host, job_id)).toMatchObject({ status: 'cancelled', resumable: false });
  expect(await host.invoke(pending)).toEqual([]);
  expect(readFileSync(zipPath, 'utf8')).toBe('not yet downloaded');
});

it('rejects an old snapshot with an empty core database even if the ledger and checksum agree', async () => {
  const host = await setup();
  const first = join(host.app.dataDir, 'source.zip');
  expect(await run(host, combined, { outputPath: first })).toMatchObject({ status: 'completed' });
  const backupId = await checkLocal(host, true);
  const dir = join(hostBackupRoot(host), backupId);
  const path = join(dir, 'manifest.json');
  const manifest = loadManifest(path);
  const db = manifest.files.find(file => file.database_id === 'llm_usage')!;
  writeFileSync(join(dir, db.path), '');
  db.size = 0;
  db.sha256 = sha256('');
  updateCoverage(manifest, 'database:llm_usage', 'complete', [db.path]);
  saveManifest(path, manifest);
  expect(await host.invoke('data_governance_get_backup_list')).toMatchObject([{ recovery_kind: 'damaged', restorable: false }]);
  const outputPath = join(host.app.dataDir, 'cannot-reopen.zip');
  const exported = await run(host, exportZip, { backupId, outputPath, encryptionPassword: password });
  expect(exported).toMatchObject({ status: 'failed', result: { success: false } });
  expect(existsSync(outputPath)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

it('does not publish a truncated ZIP or retire the snapshot when the synced file changes before publication', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'truncated.zip');
  let lateCancel: boolean | undefined;
  observe(host, event => {
    if (event.phase !== 'replace') return;
    lateCancel = host.ctx.backup.jobs.requestCancel(event.job_id);
    const temp = readdirSync(host.app.dataDir).find(name => name.startsWith('.truncated.zip.') && name.endsWith('.tmp'));
    if (temp) writeFileSync(join(host.app.dataDir, temp), 'truncated');
  });
  const result = await run(host, combined, { outputPath, addToBackupList: false });
  expect(lateCancel).toBe(false);
  expect(result).toMatchObject({ status: 'failed', result: { success: false, stats: { add_to_backup_list: true } } });
  expect(existsSync(outputPath)).toBe(false);
  await checkLocal(host, true);
});

it('keeps duplicate export requests from replacing a valid ZIP or creating an extra snapshot', async () => {
  const host = await setup();
  host.ctx.settings.save('language', 'en-US');
  const outputPath = join(host.app.dataDir, 'backup-today.zip');
  const first = await run(host, combined, { outputPath, encryptionPassword: password });
  expect(first).toMatchObject({ status: 'completed', result: { stats: { restorable: true } } });
  const backupId = await checkLocal(host, true);
  const zip = readFileSync(outputPath);
  for (const command of [combined, exportZip]) {
    const result = await run(host, command, { outputPath, ...(command === exportZip ? { backupId } : {}) });
    expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('already exists') });
    expect(readFileSync(outputPath)).toEqual(zip);
  }
  expect(await checkLocal(host, true)).toBe(backupId);
});

it('selects a fresh name when the app supplies the output path and keeps both actual results', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'prepared.zip');
  await run(host, combined, { outputPath });
  const backupId = await checkLocal(host, true);
  const plain = await run(host, exportZip, { backupId });
  const plainPath = join(hostBackupRoot(host), backupId + '.zip');
  expect(plain.result).toMatchObject({ success: true, resolved_path: plainPath, stats: { restorable: false } });
  const previous = readFileSync(plainPath);
  const sealed = await run(host, exportZip, { backupId, encryptionPassword: password });
  const actual = (sealed.result as { resolved_path: string }).resolved_path;
  expect(actual).not.toBe(plainPath);
  expect(readFileSync(plainPath)).toEqual(previous);
  expect(await run(host, importZip, { zipPath: actual, password }))
    .toMatchObject({ status: 'completed', result: { stats: { restorable: true } } });
});

it('records a requested cancellation before an interrupted worker can leave a resumable stage', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'cancel-during-write.zip');
  await run(host, combined, { outputPath: zipPath });
  let atCancel: { status: string } | undefined;
  observe(host, event => {
    if (event.phase !== 'extract' || atCancel) return;
    if (host.ctx.backup.jobs.requestCancel(event.job_id)) {
      const json = join(host.app.dataDir, 'backup_jobs', event.job_id + '.json');
      atCancel = JSON.parse(readFileSync(json, 'utf8'));
    }
  });
  expect(await run(host, importZip, { zipPath })).toMatchObject({ status: 'cancelled' });
  expect(atCancel).toMatchObject({ status: 'cancelled' });
  expect(await host.invoke(pending)).toEqual([]);
  await checkLocal(host, true);
});

it('can retry an import write failure once, even if the final checkpoint cannot be unlinked', async () => {
  const host = await setup();
  const zipPath = join(host.app.dataDir, 'write-once.zip');
  await run(host, combined, { outputPath: zipPath });
  const files = host.ctx.files;
  const open = files.openFile.bind(files);
  const fault = vi.spyOn(files, 'openFile').mockImplementation(async (path, options) => {
    const handle = await open(path, options);
    if (options?.mode === 'exclusive' && basename(path).startsWith('.chat_v2.db.')) {
      vi.spyOn(handle, 'write').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    }
    return handle;
  });
  const before = sha256(readFileSync(zipPath));
  const first = await run(host, importZip, { zipPath, backupId: 'retry-once' });
  fault.mockRestore();
  expect(first).toMatchObject({ status: 'failed', resumable: true, message: expect.stringContaining('ENOSPC') });
  expect(existsSync(join(hostBackupRoot(host), 'retry-once'))).toBe(false);
  await checkLocal(host, true);
  const jobId = String(first.job_id);
  const reopened = await setup(host.app.dataDir);
  expect(await reopened.invoke(pending)).toMatchObject([{ job_id: jobId }]);
  const busy = vi.spyOn(reopened.ctx.backup.jobs, 'deletePersistedJob').mockImplementation(() => { throw new Error('EBUSY'); });
  expect(await run(reopened, resume, { jobId })).toMatchObject({ status: 'completed', result: { stats: { restorable: false } } });
  busy.mockRestore();
  const again = await setup(host.app.dataDir);
  expect(await again.invoke(pending)).toEqual([]);
  expect(again.ctx.backup.jobs.loadPersistedJobs()).toMatchObject([{ job_id: jobId, status: 'completed' }]);
  expect(await again.invoke('data_governance_verify_backup_with_assets', { backupId: 'retry-once' })).toMatchObject({ is_valid: true });
  expect(sha256(readFileSync(zipPath))).toBe(before);
});

it('checks the final ZIP bytes before giving up the only verified local snapshot', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'replaced-after-publish.zip');
  let replacement: Buffer | undefined;
  observe(host, event => {
    if (event.phase !== 'cleanup') return;
    replacement = Buffer.alloc(readFileSync(outputPath).length, 0x41);
    writeFileSync(outputPath, replacement);
  });
  const result = await run(host, combined, { outputPath, addToBackupList: false });
  expect(replacement).toBeDefined();
  expect(result).toMatchObject({ status: 'failed', result: { success: false, stats: { add_to_backup_list: true } } });
  expect(readFileSync(outputPath)).toEqual(replacement);
  await checkLocal(host, true);
});

it('delivers an encrypted ZIP without adding a local copy, then imports only the selected archive', async () => {
  const host = await setup();
  const outputPath = join(host.app.dataDir, 'move.zip');
  const result = await run(host, combined, { outputPath, encryptionPassword: password, addToBackupList: false });
  expect(result).toMatchObject({
    status: 'completed', result: { success: true, output_path: outputPath, stats: { add_to_backup_list: false, restorable: true } },
  });
  expect(await host.invoke('data_governance_get_backup_list')).toEqual([]);
  const events = (host.eventsNamed('backup-job-progress') as BackupJobEvent[]).filter(event => event.job_id === result.job_id);
  expect(events.filter(event => event.progress === 100)).toMatchObject([{ status: 'completed', cancellable: false }]);
  const percentages = events.map(event => event.progress);
  expect(percentages).toEqual([...percentages].sort((a, b) => a - b));
  const reopened = await setup(host.app.dataDir);
  expect(await run(reopened, importZip, { zipPath: outputPath, backupId: 'reopened', password }))
    .toMatchObject({ status: 'completed', result: { stats: { restorable: true } } });
  expect(await checkLocal(reopened, true)).toBe('reopened');
  expect(readFileSync(join(hostBackupRoot(reopened), 'reopened', 'assets', 'images', 'lesson.bin'), 'utf8')).toBe('独立附件');
});

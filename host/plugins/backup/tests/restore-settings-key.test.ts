import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import type { DiskSpaceCheckResponse } from '../../../../contracts/ipc/generated/L21-backup-governance.ts';
import { desktopJob, fullBackup, withDesktop } from './desktop-recovery.ts';

function rootDir() {
  const root = mkdtempSync(join(tmpdir(), 'restore-review-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

function writeGrade(host: TestHost, score: number, key = 'optics') {
  const db = host.ctx.storage.database('mistakes');
  db.exec(`CREATE TABLE IF NOT EXISTS __managed_data (
    plugin TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL,
    branches TEXT NOT NULL, count INTEGER NOT NULL, size INTEGER NOT NULL, retired TEXT NOT NULL,
    PRIMARY KEY (plugin, namespace, key)
  ) WITHOUT ROWID`);
  const branches = JSON.stringify([{
    pluginId: 'example.quiz', namespace: 'reviews', key, revision: 'grade-' + score,
    schemaVersion: 1, minWriterVersion: 1, ancestors: [], deleted: false, value: { score },
  }]);
  db.run("INSERT OR REPLACE INTO __managed_data VALUES ('example.quiz','reviews',?,?,1,?,'[]')",
    [key, branches, Buffer.byteLength(branches) - 2]);
  return branches;
}

function readGrade(host: TestHost, key = 'optics') {
  return host.ctx.storage.database('mistakes').pluck<string>(
    "SELECT branches FROM __managed_data WHERE plugin='example.quiz' AND namespace='reviews' AND key=?", [key],
  );
}

async function review(host: TestHost, backupId: string, count: number) {
  const result = await host.invoke<DiskSpaceCheckResponse>('data_governance_check_disk_space_for_restore', { backupId });
  expect(result).toMatchObject({ has_enough_space: true, managed_record_count: count, managed_review_id: expect.any(String) });
  return result.managed_review_id!;
}

async function replace(host: TestHost, signal: AbortSignal, backupId: string, count: number) {
  const confirmedManagedReviewId = await review(host, backupId, count);
  const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId, confirmedManagedReviewId });
  expect(job.status, String(job.message)).toBe('completed');
  expect(job.result).toMatchObject({ success: true, requires_restart: true,
    stats: { pre_restore_restorable: true, pre_restore_backup_id: expect.any(String) } });
  expect(host.ctx.dataSpace.restoreCutoverPending()).toMatchObject({ backup_id: backupId, activation_committed: false });
  return (job.result as { stats: { pre_restore_backup_id: string } }).stats.pre_restore_backup_id;
}

it('stops before clearing when settings cannot resolve a single key, and accepts a restored unique key', async ({ signal }) => {
  await withDesktop(rootDir(), async host => {
    const backupId = await fullBackup(host, signal);
    const db = host.ctx.storage.database('mistakes');
    const state = host.ctx.dataSpace;
    const current = state.activeDir();
    const previous = join(state.inactiveDir(), 'previous.txt');
    mkdirSync(state.inactiveDir(), { recursive: true });
    writeFileSync(previous, 'previous');
    const preview = () => host.invoke<DiskSpaceCheckResponse>('data_governance_check_disk_space_for_restore', { backupId });
    expect(await preview()).toMatchObject({ managed_record_count: 0 });
    const clear = vi.spyOn(state, 'clearSlotForRestore');
    db.exec('ALTER TABLE settings RENAME TO original_settings');
    db.exec('CREATE TABLE settings AS SELECT * FROM original_settings');
    db.exec('CREATE UNIQUE INDEX setting_pair ON settings(key, value)');
    db.exec('CREATE UNIQUE INDEX setting_subset ON settings(key) WHERE value IS NOT NULL');
    const unknown = await preview();
    expect(unknown).not.toHaveProperty('managed_record_count');
    expect(unknown).not.toHaveProperty('managed_review_id');
    const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId });
    expect(job.status, String(job.message)).toBe('failed');
    expect(job.message).toContain('E_MANAGED_RESTORE_REVIEW_REQUIRED');
    expect(clear).not.toHaveBeenCalled();
    expect(state.activeDir()).toBe(current);
    expect(state.restoreCutoverPending()).toBeNull();
    expect(readFileSync(previous, 'utf8')).toBe('previous');
    db.exec('CREATE UNIQUE INDEX setting_key ON settings(key)');
    const usable = await preview();
    expect(usable).toMatchObject({ managed_record_count: 0 });
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: false });
    console.log('rechecked settings', { cleared: clear.mock.calls.length, count: usable.managed_record_count });
  });
}, 600_000);

it('rejects the stale choice and identifies the new recovery copy by its returned id and exact contents', async ({ signal }) => {
  const root = rootDir();
  const initial = await withDesktop(root, async host => {
    const current = host.ctx.dataSpace.activeDir();
    const incoming = writeGrade(host, 30);
    const backupId = await fullBackup(host, signal);
    writeGrade(host, 34);
    const confirmedManagedReviewId = await review(host, backupId, 1);
    const state = host.ctx.dataSpace;
    let latest = '';
    const clear = state.clearSlotForRestore.bind(state);
    vi.spyOn(state, 'clearSlotForRestore').mockImplementationOnce(slot => {
      latest = writeGrade(host, 35);
      return clear(slot);
    });
    const job = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId, confirmedManagedReviewId });
    expect(job.status, String(job.message)).toBe('failed');
    expect(job.message).toContain('E_MANAGED_RESTORE_REVIEW_REQUIRED');
    expect(latest).not.toBe('');
    expect(readGrade(host)).toBe(latest);
    expect(state.activeDir()).toBe(current);
    expect(state.restoreCutoverPending()).toBeNull();
    console.log('held after later revision', readGrade(host));
    return { current, incoming, latest, backupId };
  });
  const list = (host: TestHost) => host.invoke<Array<{path: string; restorable: boolean}>>('data_governance_get_backup_list', {});
  const copy = await withDesktop(root, async host => {
    expect(host.ctx.dataSpace.activeDir()).toBe(initial.current);
    expect(readGrade(host)).toBe(initial.latest);
    const before = (await list(host)).map(entry => entry.path);
    expect(before).toContain(initial.backupId);
    const id = await replace(host, signal, initial.backupId, 1);
    expect(before).not.toContain(id);
    console.log('selected copy', { before, id });
    return id;
  });
  await withDesktop(root, async host => {
    expect(host.ctx.dataSpace.activeDir()).not.toBe(initial.current);
    expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
    expect(readGrade(host)).toBe(initial.incoming);
    expect(await list(host)).toContainEqual(expect.objectContaining({ path: copy, restorable: true }));
    expect(await host.invoke('data_governance_verify_backup', { backupId: copy })).toMatchObject({ is_valid: true });
    const refused = await desktopJob(host, signal, 'data_governance_restore_backup', { backupId: copy });
    expect(refused.status).toBe('failed');
    expect(refused.message).toContain('E_MANAGED_RESTORE_REVIEW_REQUIRED');
    expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
    expect(readGrade(host)).toBe(initial.incoming);
    console.log('before separate choice', { copy, current: readGrade(host) });
    const second = await replace(host, signal, copy, 1);
    expect(second).not.toBe(copy);
  });
  await withDesktop(root, async host => {
    expect(host.ctx.dataSpace.activeDir()).toBe(initial.current);
    expect(host.ctx.dataSpace.restoreCutoverPending()).toBeNull();
    const count = host.ctx.storage.database('mistakes').pluck<number>('SELECT COUNT(*) FROM __managed_data');
    expect(count).toBe(1);
    expect(readGrade(host)).toBe(initial.latest);
    expect(await host.invoke('data_governance_get_maintenance_status')).toMatchObject({ is_in_maintenance_mode: false });
    console.log('recovered', { copy, count, current: readGrade(host) });
  });
}, 600_000);

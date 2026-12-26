import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Connection } from '../connection.ts';
import { MigrationCoordinator } from '../migration/coordinator.ts';
import { Runner } from '../migration/refinery.ts';
import { PROFILES } from '../profiles.ts';
import { DataSpaceStartup } from '../startup.ts';
import { incidentDir } from '../startup-recovery.ts';

let base: string;
beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-interrupted-slot-')); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

async function boot() {
  const startup = new DataSpaceStartup(base, { recover: async () => 'Clean' as const });
  await startup.start();
  return startup;
}

const version = 20260525;
const usage = 'llm_usage.db';

function interruptedUpgrade(dir: string) {
  // Capture the on-disk crash image after dirty pages spill but before COMMIT.
  // The writer stays idle during both copies and closes on its own fixture.
  const source = path.join(base, 'logs', usage);
  const writer = new Connection(source, { label: 'legacy', profile: PROFILES.plain });
  const file = path.join(dir, usage);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const migrations = new MigrationCoordinator({ appDataDir: dir }).createRunner('llm_usage').getMigrations();
    new Runner(migrations, { target: { kind: 'Version', version } }).run(writer);
    writer.exec(`PRAGMA journal_mode=DELETE;
      PRAGMA cache_size=2;
      INSERT INTO llm_usage_logs(id, timestamp, provider, model, caller_type)
        VALUES ('saved', '2026-02-01', 'fixture', 'committed', 'chat_v2');
      BEGIN IMMEDIATE;
      ALTER TABLE llm_usage_logs ADD COLUMN variant_id TEXT;
      UPDATE llm_usage_logs SET model='uncommitted', error_message=zeroblob(131072);`);
    fs.copyFileSync(source, file);
    fs.copyFileSync(source + '-journal', file + '-journal');
  } finally { writer.close(); }
  const probe = new Database(file, { readonly: true });
  try {
    expect(() => probe.pragma('quick_check(1)')).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY_ROLLBACK' }));
  } finally { probe.close(); }
}

function verifyUpgrade(dir: string) {
  const coordinator = new MigrationCoordinator({ appDataDir: dir, auditDbPath: null });
  const latest = coordinator.sets.llm_usage.latestVersion();
  expect(coordinator.migrateSingle('llm_usage')).toMatchObject({ success: true, fromVersion: version, toVersion: latest });
  expect(coordinator.migrateSingle('llm_usage')).toMatchObject({ success: true, fromVersion: latest, appliedCount: 0 });
  const db = new Database(path.join(dir, usage), { fileMustExist: true, timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
    expect(db.prepare('SELECT id, model, variant_id, run_id FROM llm_usage_logs').all()).toEqual([
      { id: 'saved', model: 'committed', variant_id: null, run_id: null },
    ]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.exec('ROLLBACK');
  } finally { db.close(); }
}

it('activates a pending slot after an interrupted upgrade without replaying uncommitted edits', async () => {
  const first = await boot();
  const original = path.join(first.activeDir(), 'keep.txt');
  fs.writeFileSync(original, 'previous slot');
  interruptedUpgrade(first.inactiveDir());
  first.manager.writeState({ active: 'slotA', pending: 'slotB' });

  const next = await boot();
  expect(next.status().recovery_required).toBe(false);
  expect(next.manager.readState()).toEqual({ active: 'slotB', pending: null });
  verifyUpgrade(next.activeDir());
  expect(fs.readFileSync(original, 'utf8')).toBe('previous slot');
  expect((await boot()).manager.activeSlot()).toBe('slotB');
});

it('retains both files and permits a retry when the preview runs out of space', async () => {
  const first = await boot();
  interruptedUpgrade(first.inactiveDir());
  const file = path.join(first.inactiveDir(), usage);
  const journal = file + '-journal';
  const original = [fs.readFileSync(file), fs.readFileSync(journal)];
  const copy = fs.copyFileSync;
  const failure = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
    if (from === journal) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    copy(from, to, mode);
  });
  expect(() => first.markPendingSwitch('slotB')).toThrow('核心数据库');
  expect(first.manager.readState()).toEqual({ active: 'slotA', pending: null });
  expect(fs.readdirSync(path.join(base, 'recovery'))).toEqual(['backups']);
  failure.mockRestore();
  first.markPendingSwitch('slotB');
  expect([fs.readFileSync(file), fs.readFileSync(journal)]).toEqual(original);
  const next = await boot();
  next.assertReady();
  expect(next.manager.readState()).toEqual({ active: 'slotB', pending: null });
  verifyUpgrade(next.activeDir());
});

it('leaves conflicting journals and the pending switch untouched for a later retry', async () => {
  const first = await boot();
  interruptedUpgrade(first.inactiveDir());
  const file = path.join(first.inactiveDir(), usage);
  const pending = { active: 'slotA', pending: 'slotB' };
  first.manager.writeState(pending);
  const original = fs.readFileSync(file + '-journal');
  fs.writeFileSync(file + '-wal', 'other journal');
  const blocked = await boot();
  expect(blocked.status().recovery_required).toBe(true);
  expect(blocked.manager.readState()).toEqual(pending);
  expect(fs.readFileSync(file + '-journal')).toEqual(original);
  expect(fs.readFileSync(file + '-wal', 'utf8')).toBe('other journal');
  fs.unlinkSync(file + '-wal');
  const next = await boot();
  next.assertReady();
  verifyUpgrade(next.activeDir());
});

it('keeps a quarantined legacy database and its hot journal intact until the user chooses it', async () => {
  interruptedUpgrade(base);
  const previous = path.join(base, 'slots', 'slotB');
  fs.mkdirSync(previous, { recursive: true });
  fs.writeFileSync(path.join(previous, 'keep.txt'), 'previous slot');
  const original = [usage, usage + '-journal'].map(name => fs.readFileSync(path.join(base, name)));

  const first = await boot();
  const incident = first.status().incident!;
  expect(incident.candidates.find(c => c.id === 'legacy')).toMatchObject({ selectable: true, recommended: true });
  const legacy = path.join(incidentDir(base, incident.incident_id), 'legacy-root');
  expect([usage, usage + '-journal'].map(name => fs.readFileSync(path.join(legacy, name)))).toEqual(original);
  expect(first.resolve('legacy').restart_required).toBe(true);

  const next = await boot();
  next.assertReady();
  verifyUpgrade(next.activeDir());
  expect(fs.readFileSync(path.join(previous, 'keep.txt'), 'utf8')).toBe('previous slot');
});

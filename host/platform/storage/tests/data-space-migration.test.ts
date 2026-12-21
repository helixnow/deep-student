import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DataSpaceStartup } from '../startup.ts';
import { incidentDir } from '../startup-recovery.ts';

let base: string;
const publication = { recover: async () => 'Clean' as const };
beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-layout-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(base, { recursive: true, force: true }); });

function write(name: string, text: string) {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function seed(name: string, value: string) {
  const file = path.join(base, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE notes (label TEXT NOT NULL)');
    db.prepare('INSERT INTO notes VALUES (?)').run(value);
  } finally { db.close(); }
}

function note(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try { return db.prepare('SELECT label FROM notes').pluck().get(); }
  finally { db.close(); }
}

async function boot(dir = base) {
  const startup = new DataSpaceStartup(dir, publication);
  await startup.start();
  return startup;
}

it('a pending marker cannot authorize replacing an independently updated slot on retry', async () => {
  write('slots/.legacy_migration_pending', '1');
  seed('mistakes.db', 'old');
  seed('slots/slotA/mistakes.db', 'new');
  const startup = await boot();
  expect(() => startup.assertReady()).toThrow();
  const incident = startup.status().incident!;
  expect(incident.candidates.filter(c => c.selectable).map(c => c.id)).toEqual(['legacy', 'slotA']);
  expect(startup.resolve('slotA').restart_required).toBe(true);
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('new');
  expect(note(path.join(incidentDir(base, incident.incident_id), 'legacy-root/mistakes.db'))).toBe('old');
  expect(fs.existsSync(next.manager.legacyPendingPath)).toBe(false);
});

it('a retried migration finishes identical copies and already moved entries without a new conflict', async () => {
  write('slots/.legacy_migration_pending', '1');
  seed('mistakes.db', 'old');
  seed('slots/slotA/chat_v2.db', 'already moved');
  fs.copyFileSync(path.join(base, 'mistakes.db'), path.join(base, 'slots/slotA/mistakes.db'));
  write('images/笔记.png', 'png');
  for (let i = 0; i < 2; i++) {
    const startup = await boot();
    startup.assertReady();
    expect(note(path.join(startup.activeDir(), 'mistakes.db'))).toBe('old');
    expect(note(path.join(startup.activeDir(), 'chat_v2.db'))).toBe('already moved');
    expect(fs.readFileSync(path.join(startup.activeDir(), 'images/笔记.png'), 'utf8')).toBe('png');
    expect(fs.existsSync(startup.manager.legacyPendingPath)).toBe(false);
  }
});

it('does not mix two timelines merely because their core filenames differ', async () => {
  seed('mistakes.db', 'legacy');
  seed('slots/slotA/chat_v2.db', 'slot');
  const startup = await boot();
  expect(startup.status().recovery_required).toBe(true);
  expect(fs.existsSync(path.join(base, 'slots/slotA/mistakes.db'))).toBe(false);
  const selection = startup.resolve('legacy');
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('legacy');
  expect(note(path.join(incidentDir(base, selection.incident_id), 'slotA-before-legacy/chat_v2.db'))).toBe('slot');
});

it('preserves unrelated files on first use and leaves host-owned files at their original paths', async () => {
  write('project/README.txt', 'unrelated');
  write('plugins/user.profile.json', '{}');
  write('community-consent.json', '[]');
  const startup = await boot();
  startup.assertReady();
  expect(fs.readFileSync(path.join(base, 'project/README.txt'), 'utf8')).toBe('unrelated');
  expect(fs.readFileSync(path.join(base, 'plugins/user.profile.json'), 'utf8')).toBe('{}');
  expect(fs.readFileSync(path.join(base, 'community-consent.json'), 'utf8')).toBe('[]');
  expect(fs.readdirSync(startup.activeDir())).toEqual([]);
});

it('legacy migration preserves the host profile and still moves associated non-ASCII attachments', async () => {
  seed('mistakes.db', 'legacy');
  write('plugins/user.profile.json', '{}');
  write('图片/旧版.jpeg', 'photo');
  const startup = await boot();
  startup.assertReady();
  expect(fs.readFileSync(path.join(base, 'plugins/user.profile.json'), 'utf8')).toBe('{}');
  expect(fs.readFileSync(path.join(startup.activeDir(), '图片/旧版.jpeg'), 'utf8')).toBe('photo');
});

it.each(['slots', 'slots/slotB'])('rejects %s used as appDataDir without nesting slots or moving data', async relative => {
  seed('slots/slotB/chat_v2.db', 'existing');
  write('slots/state.json', '{"active":"slotB","pending":null}');
  const wrong = path.join(base, relative);
  const startup = await boot(wrong);
  expect(startup.status().recovery_required).toBe(true);
  expect(fs.existsSync(path.join(wrong, 'slots'))).toBe(false);
  expect(note(path.join(base, 'slots/slotB/chat_v2.db'))).toBe('existing');
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'chat_v2.db'))).toBe('existing');
});

it('recovers after a failed fallback copy without publishing the partial destination', async () => {
  seed('mistakes.db', 'legacy');
  const source = path.join(base, 'mistakes.db');
  const rename = fs.renameSync, copy = fs.copyFileSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === source) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    rename(from, to);
  });
  vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, flags) => {
    if (from === source) {
      fs.writeFileSync(to, 'partial');
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }
    copy(from, to, flags);
  });
  const failed = await boot();
  expect(failed.status().incident?.failed_operation).toBe('data_space_init');
  expect(note(source)).toBe('legacy');
  expect(fs.existsSync(path.join(base, 'slots/slotA/mistakes.db'))).toBe(false);
  vi.restoreAllMocks();
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('legacy');
});

it('real startup recovers the only populated slot when state is missing, even with newer debris in A', async () => {
  seed('slots/slotB/chat_v2.db', 'B');
  const file = path.join(base, 'slots/slotB/chat_v2.db');
  fs.utimesSync(file, 1000, 1000);
  write('slots/slotA/images/thumbnail.png', 'newer');
  const startup = await boot();
  startup.assertReady();
  expect(startup.manager.readState()).toEqual({ active: 'slotB', pending: null });
  expect(note(path.join(startup.activeDir(), 'chat_v2.db'))).toBe('B');
});

it('honors a surviving state.json.tmp and its restore lease before creating a default state', async () => {
  seed('slots/slotA/mistakes.db', 'A');
  seed('slots/slotB/mistakes.db', 'B');
  const lease = { target_slot: 'slotB', backup_id: 'restore', created_at: 'time', activation_committed: false };
  write('slots/state.json.tmp', JSON.stringify({ active: 'slotA', pending: 'slotB', restore_cutover_pending: lease }));
  const startup = await boot();
  startup.assertReady();
  expect(startup.manager.readState()).toEqual({ active: 'slotB', pending: null, restore_cutover_pending: lease });
  expect(fs.existsSync(path.join(base, 'slots/state.json.tmp'))).toBe(false);
});

it.each(['empty', 'truncated'])('retains a pending restore, prior slot and trash if its target is %s on restart', async problem => {
  seed('slots/slotA/mistakes.db', 'A');
  write('slots/state.json', '{"active":"slotA","pending":null}');
  const first = await boot();
  seed('slots/slotB/mistakes.db', 'previous B');
  const trash = first.clearSlotForRestore('slotB')!;
  seed('slots/slotB/mistakes.db', 'restored');
  first.markRestoreCutoverPending('slotB', 'restore');
  const state = first.manager.readState();
  const target = path.join(base, 'slots/slotB/mistakes.db');
  fs.renameSync(target, path.join(base, 'slots/saved-copy'));
  if (problem === 'truncated') write('slots/slotB/mistakes.db', '');
  const failed = await boot();
  expect(failed.status()).toMatchObject({
    recovery_required: true, incident: { retry_requires_restart: true, failed_operation: 'data_space_init' },
  });
  expect(failed.manager.readState()).toEqual(state);
  expect(note(path.join(trash, 'mistakes.db'))).toBe('previous B');
  fs.renameSync(path.join(base, 'slots/saved-copy'), target);
  const next = await boot();
  next.assertReady();
  expect(next.manager.activeSlot()).toBe('slotB');
  expect(note(target)).toBe('restored');
  expect(note(path.join(trash, 'mistakes.db'))).toBe('previous B');
  next.markRestoreActivationCommitted(next.activeDir(), 'restore');
  expect(next.completeRestoreCutover(next.activeDir())).toBe(true);
  expect((await boot()).restoreCutoverPending()).toBeNull();
});

it('offers a real recovery choice instead of creating a blank current slot when another database survives', async () => {
  seed('slots/slotB/mistakes.db', 'B');
  write('slots/.legacy_migration_complete', '1');
  write('slots/state.json', '{"active":"slotA","pending":null}');
  write('slots/slotA/images/old.png', 'keep');
  const startup = await boot();
  expect(startup.status().incident?.candidates.find(c => c.id === 'slotB')).toMatchObject({ recommended: true, selectable: true });
  expect(fs.existsSync(path.join(base, 'slots/slotA/mistakes.db'))).toBe(false);
  startup.resolve('slotB');
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('B');
  expect(fs.readFileSync(path.join(base, 'slots/slotA/images/old.png'), 'utf8')).toBe('keep');
});

it('a pending switch recognizes historical B and never activates a damaged target', async () => {
  seed('slots/slotA/mistakes.db', 'A');
  write('slots/slotB/chat_v2.db', '');
  write('slots/slotB/images/one.png', 'image');
  write('slots/state.json', '{"active":"slotA","pending":null}');
  const startup = await boot();
  startup.assertReady();
  expect(() => startup.markPendingSwitch('slotB')).toThrow('核心数据库');
  expect(startup.manager.readState().pending).toBeNull();
  seed('slots/slotB/chat_v2.db', 'B');
  startup.markPendingSwitch('slotB');
  write('slots/slotB/chat_v2.db', '');
  const damaged = await boot();
  expect(damaged.status().recovery_required).toBe(true);
  expect(damaged.manager.activeSlot()).toBe('slotA');
  expect(note(path.join(base, 'slots/slotA/mistakes.db'))).toBe('A');
  expect(damaged.status().incident?.candidates.find(c => c.id === 'slotA')?.recommended).toBe(true);
  expect(damaged.resolve('slotA').restart_required).toBe(true);
  expect(damaged.manager.readState().pending).toBeNull();
  seed('slots/slotB/chat_v2.db', 'repaired');
  write('slots/state.json', '{"active":"slotA","pending":"B"}');
  const next = await boot();
  next.assertReady();
  expect(next.manager.activeSlot()).toBe('slotB');
  expect(note(path.join(next.activeDir(), 'chat_v2.db'))).toBe('repaired');
});

it('a recovery choice cannot discard an existing restore lease', async () => {
  seed('slots/slotB/mistakes.db', 'B');
  seed('mistakes.db', 'legacy');
  const original = JSON.stringify({
    active: 'slotA', pending: 'slotB',
    restore_cutover_pending: { target_slot: 'slotB', backup_id: 'restore', created_at: 'time', activation_committed: false },
  });
  write('slots/state.json', original);
  const startup = await boot();
  expect(startup.status().recovery_required).toBe(true);
  expect(() => startup.resolve('legacy')).toThrow();
  expect(fs.readFileSync(path.join(base, 'slots/state.json'), 'utf8')).toBe(original);
  expect(note(path.join(base, 'slots/slotB/mistakes.db'))).toBe('B');
});

it('does not silently migrate into inactive A and open an empty B', async () => {
  seed('mistakes.db', 'legacy');
  write('slots/state.json', '{"active":"slotB","pending":null}');
  const startup = await boot();
  expect(startup.status().incident?.candidates.find(c => c.id === 'legacy')).toMatchObject({ recommended: true });
  startup.resolve('legacy');
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('legacy');
});

it('attachments alone cannot replace an existing database on a pending switch', async () => {
  seed('slots/slotA/mistakes.db', 'active');
  write('slots/slotB/images/one.png', 'only media');
  write('slots/state.json', '{"active":"slotA","pending":"slotB"}');
  const startup = await boot();
  expect(startup.status().recovery_required).toBe(true);
  expect(startup.manager.readState()).toEqual({ active: 'slotA', pending: 'slotB' });
  expect(note(path.join(base, 'slots/slotA/mistakes.db'))).toBe('active');
  expect(() => startup.resolve('slotB')).toThrow('核心数据库');
  startup.resolve('slotA');
  const next = await boot();
  next.assertReady();
  expect(next.manager.readState()).toEqual({ active: 'slotA', pending: null });
});

it('preserves a distinct prior security copy if the migration stopped after moving the databases', async () => {
  seed('slots/slotA/mistakes.db', 'already moved');
  write('slots/.legacy_migration_pending', '1');
  write('.secure/.key_seed', 'root fixture');
  write('slots/slotA/.secure/.key_seed', 'prior fixture');
  write('slots/slotA/.secure/prior-entry', 'also preserve');
  const next = await boot();
  next.assertReady();
  const archive = fs.readdirSync(next.manager.slotsDir).find(name => name.startsWith('.legacy-security-'))!;
  expect(fs.readFileSync(path.join(next.manager.slotsDir, archive, '.secure/prior-entry'), 'utf8')).toBe('also preserve');
  expect(fs.readFileSync(path.join(next.activeDir(), '.secure/.key_seed'), 'utf8')).toBe('root fixture');
});

it('a fallback copy does not erase an existing file with the historic temporary name', async () => {
  seed('mistakes.db', 'legacy');
  write('slots/slotA/.moving-mistakes.db', 'keep');
  const rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === path.join(base, 'mistakes.db')) throw new Error('cross-device');
    rename(from, to);
  });
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('legacy');
  expect(fs.readFileSync(path.join(next.activeDir(), '.moving-mistakes.db'), 'utf8')).toBe('keep');
});

it.skipIf(process.platform === 'win32')('refuses to treat linked slot directories as independent timelines', async () => {
  seed('slots/slotB/mistakes.db', 'B');
  fs.symlinkSync(path.join(base, 'slots/slotB'), path.join(base, 'slots/slotA'));
  const startup = await boot();
  expect(startup.status().incident?.recovery_error).toContain('符号链接');
  expect(note(path.join(base, 'slots/slotB/mistakes.db'))).toBe('B');
  expect(fs.existsSync(path.join(base, 'slots/state.json'))).toBe(false);
});

it('a late active directory lookup failure still leaves recovery commands available', async () => {
  const startup = new DataSpaceStartup(base, publication);
  vi.spyOn(startup.manager, 'activeDir').mockImplementation(() => { throw new Error('directory unavailable'); });
  await startup.start();
  expect(startup.initialized).toBe(false);
  expect(() => startup.assertReady()).toThrow();
  expect(startup.retryPreflight()).toMatchObject({
    recovery_required: true, incident: {
      recovery_error: 'directory unavailable', failed_operation: 'active_data_directory', retry_requires_restart: true,
    },
  });
});

it('moves backup-only legacy contents without changing slot A or deleting similarly named backups', async () => {
  seed('slots/slotA/mistakes.db', 'primary');
  seed('backups/backup-1/mistakes.db', 'archive');
  write('recovery/backups/.migrating-slotA-backup-1/keep.txt', 'existing');
  const startup = await boot();
  startup.assertReady();
  const next = await boot();
  next.assertReady();
  expect(note(path.join(next.activeDir(), 'mistakes.db'))).toBe('primary');
  expect(note(path.join(next.manager.recoveryBackupsDir, 'backup-1/mistakes.db'))).toBe('archive');
  expect(fs.readFileSync(path.join(next.manager.recoveryBackupsDir, '.migrating-slotA-backup-1/keep.txt'), 'utf8')).toBe('existing');
});

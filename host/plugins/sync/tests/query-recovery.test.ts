import { existsSync, renameSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createTestHost } from './host-fixture.ts';
import { ensureQuarantineTable, PENDING_CASCADE } from '../repository/apply-quarantine.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import sync from '../index.ts';

const status = 'data_governance_get_sync_status';
const breakdown = 'data_governance_get_pending_breakdown';
const count = 'data_governance_count_record_conflicts';
const conflicts = 'data_governance_list_record_conflicts';
const quarantine = 'data_governance_list_quarantine';

let host: Awaited<ReturnType<typeof createTestHost>>;
let storage: ReturnType<typeof createStorageService>;
let maintenance = false;

beforeEach(async () => {
  maintenance = false;
  host = await createTestHost({ provide: {
    paths: { deviceId: async () => 'query-device' },
    vfsDatabase: { isInMaintenanceMode: () => maintenance },
  } });
  storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  host.ctx.provide('storage', storage);
  await host.install(sync);
});

afterEach(async () => {
  vi.restoreAllMocks();
  storage.dispose();
  await host.dispose();
});

async function seedQueues() {
  await storage.migrations.runAll();
  const db = storage.database('mistakes');
  ensureQuarantineTable(db);
  db.exec(`
    INSERT INTO __sync_conflicts(table_name,record_id,side,data_json)
      VALUES ('mistakes','disputed','local','{}'), ('mistakes','disputed','cloud','{}');
    INSERT INTO __sync_quarantine(source_device_id,source_seq,table_name,record_id,operation,error)
      VALUES ('peer',1,'mistakes','blocked','UPDATE','replay failed');
    INSERT INTO __change_log(table_name,record_id,operation)
      VALUES ('mistakes','pending','INSERT');
  `);
  return db;
}

async function expectUnavailable(commands: string[], reason: string) {
  const results = await Promise.allSettled(commands.map(command => host.invoke(command)));
  expect(results).toEqual(commands.map(() => ({ status: 'rejected', reason: expect.stringContaining(reason) })));
}

async function expectQueues() {
  await expect(host.invoke(count)).resolves.toEqual({
    per_database: { mistakes: { groups: 1, rows: 2 } }, total_groups: 1, total_rows: 2,
  });
  await expect(host.invoke(conflicts, { limit: 1 })).resolves.toHaveLength(2);
  await expect(host.invoke(quarantine, { limit: 1 })).resolves.toMatchObject([{ record_id: 'blocked' }]);
  const summary = await host.invoke<{ total_pending_changes: number; partial: boolean }>(status);
  expect(summary.partial).toBe(false);
  expect(summary.total_pending_changes).toBeGreaterThan(0);
  await expect(host.invoke(breakdown)).resolves.toMatchObject({ total_pending_changes: summary.total_pending_changes });
}

it('distinguishes new and migrated databases with no queues from a failed read', async () => {
  storage.database('vfs');
  await expect(host.invoke(conflicts)).resolves.toEqual([]);
  await expect(host.invoke(count)).resolves.toEqual({ per_database: {}, total_groups: 0, total_rows: 0 });
  expect(existsSync(storage.pathOf('chat_v2'))).toBe(false);
  storage.dispose();
  await storage.migrations.runAll();
  await expect(host.invoke(count)).resolves.toEqual({ per_database: {}, total_groups: 0, total_rows: 0 });
  await expect(host.invoke(conflicts)).resolves.toEqual([]);
  await expect(host.invoke(quarantine)).resolves.toEqual([]);
  await expect(host.invoke(status)).resolves.toMatchObject({ partial: false, errors: [] });
});

it('does not create a blank database or acknowledge unavailable quarantine operations', async () => {
  const file = storage.pathOf('mistakes');
  const single = ['data_governance_retry_quarantine', 'data_governance_discard_quarantine'];
  const batch = ['data_governance_retry_all_quarantine', 'data_governance_discard_all_quarantine'];
  const args = { databaseName: 'mistakes', quarantineId: 1 };
  for (const command of single) await expect(host.invoke(command, args)).resolves.toBe(false);
  expect(existsSync(file)).toBe(false);
  await seedQueues();
  storage.dispose();
  renameSync(file, file + '.offline');
  for (const command of single) await expect(host.invoke(command, args)).rejects.toContain('mistakes');
  await expectUnavailable(batch, 'mistakes');
  expect(existsSync(file)).toBe(false);
});

it('rejects incomplete queue aggregates when the last database cannot open, then reads it after reconnect', async () => {
  await seedQueues();
  await expectQueues();
  const path = storage.pathOf('mistakes');
  const open = storage.openFile.bind(storage);
  const fault = vi.spyOn(storage, 'openFile').mockImplementation((file, options) => {
    if (file === path) throw new Error('unavailable');
    return open(file, options);
  });
  await expect(host.invoke(status)).resolves.toMatchObject({
    partial: true, databases: expect.arrayContaining([expect.objectContaining({ id: 'mistakes', knowledge: 'unknown' })]),
  });
  await expectUnavailable([count, conflicts, quarantine, breakdown], 'mistakes');
  fault.mockRestore();
  storage.dispose();
  await expectQueues();
});

it('fails closed when SQLite cannot read the schema under an exclusive lock and recovers on release', async () => {
  await seedQueues();
  storage.dispose();
  const path = storage.pathOf('mistakes');
  const blocker = storage.openFile(path, { profile: { journalMode: 'DELETE' } });
  const open = storage.openFile.bind(storage);
  // Keep the real SQLite lock, only shorten the test connection's busy timeout.
  vi.spyOn(storage, 'openFile').mockImplementation((file, options) =>
    file === path ? open(file, { ...options, profile: { busyTimeoutMs: 1 } }) : open(file, options));
  blocker.exec('BEGIN EXCLUSIVE');
  try {
    await expect(host.invoke(status)).resolves.toMatchObject({ partial: true, errors: expect.arrayContaining([expect.stringMatching(/locked/)]) });
    await expectUnavailable([count, conflicts, quarantine, breakdown], 'locked');
  } finally {
    blocker.exec('ROLLBACK');
    storage.close(blocker);
  }
  await expectQueues();
});

it('does not recreate a file that disappears between the existence check and open', async () => {
  await seedQueues();
  storage.dispose();
  const path = storage.pathOf('mistakes');
  const open = storage.openFile.bind(storage);
  vi.spyOn(storage, 'openFile').mockImplementation((file, options) => {
    if (file === path) renameSync(file, path + '.moving');
    return open(file, options);
  });
  await expect(host.invoke(count)).rejects.toContain('mistakes');
  expect(existsSync(path)).toBe(false);
});

it('distinguishes a missing migrated table from a legacy database without sync metadata', async () => {
  const db = await seedQueues();
  db.exec('ALTER TABLE __sync_conflicts RENAME TO held_conflicts');
  for (const command of [count, conflicts]) await expect(host.invoke(command)).rejects.toContain('__sync_conflicts');
  db.exec('ALTER TABLE held_conflicts RENAME TO __sync_conflicts');
  db.exec('ALTER TABLE __change_log RENAME TO held_log');
  await expect(host.invoke(status)).resolves.toMatchObject({
    partial: true, errors: [expect.stringContaining('mistakes')],
    databases: expect.arrayContaining([expect.objectContaining({ id: 'mistakes', knowledge: 'unknown' })]),
  });
  await expect(host.invoke(breakdown)).rejects.toContain('__change_log');
  db.exec('ALTER TABLE held_log RENAME TO __change_log');
  await expectQueues();
});

it('rejects all queue reads during maintenance before touching storage', async () => {
  const pathOf = vi.spyOn(storage, 'pathOf');
  maintenance = true;
  await expectUnavailable([count, conflicts, quarantine, status, breakdown], '维护模式');
  expect(pathOf).not.toHaveBeenCalled();
  maintenance = false;
  await expect(host.invoke(quarantine)).resolves.toEqual([]);
});

it('never reports zero for a nonempty legacy table with unknown layout and recovers after migration', async () => {
  const db = storage.database('vfs');
  db.exec(`CREATE TABLE __sync_conflicts(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT,
      local_data TEXT, cloud_data TEXT);
    INSERT INTO __sync_conflicts VALUES (1,'notes','shared','{"n":1}','{"n":2}');`);
  await expect(host.invoke(count)).rejects.toContain('resolved_at');
  await expect(host.invoke(conflicts)).rejects.toContain('side');
  expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts')).toBe(1);
  ensureConflictTable(db);
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 1, total_rows: 2 });
  await expect(host.invoke(conflicts)).resolves.toHaveLength(2);
});

it('can read historical side rows without optional metadata or modifying the table', async () => {
  const db = storage.database('vfs');
  db.exec(`CREATE TABLE __sync_conflicts(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT,
      side TEXT, data_json TEXT, resolved_at TEXT);
    INSERT INTO __sync_conflicts VALUES (7,'notes','legacy','local','{}',NULL);`);
  await expect(host.invoke(conflicts)).resolves.toMatchObject([{
    id: 7, record_id: 'legacy', side: 'local', winning_device_id: null, losing_device_id: null,
    detected_at: '', resolution: null,
  }]);
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 1, total_rows: 1 });
  expect(db.all('PRAGMA table_info(__sync_conflicts)')).toHaveLength(6);
});

it('rejects a failed SQLite step instead of returning a partial conflict generation', async () => {
  const db = storage.database('vfs');
  db.exec(`CREATE TABLE __sync_conflicts(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT,
      side TEXT, winning_device_id TEXT, losing_device_id TEXT, detected_at TEXT, resolved_at TEXT, resolution TEXT);
    INSERT INTO __sync_conflicts VALUES (1,'notes','n','local',NULL,NULL,'z',NULL,NULL),
      (2,'notes','n','cloud',NULL,NULL,'a',NULL,NULL);
    CREATE INDEX order_conflicts ON __sync_conflicts(detected_at DESC);
    ALTER TABLE __sync_conflicts ADD COLUMN data_json TEXT AS
      (CASE WHEN id=2 THEN abs(-9223372036854775808) ELSE '{}' END) VIRTUAL;`);
  await expect(host.invoke(conflicts)).rejects.toContain('integer overflow');
  db.exec("UPDATE __sync_conflicts SET id=3 WHERE id=2");
  await expect(host.invoke(conflicts)).resolves.toHaveLength(2);
});

it('does not render a wholly undecodable group as an empty queue', async () => {
  const db = await seedQueues();
  db.exec("UPDATE __sync_conflicts SET data_json=X'10'");
  await expect(host.invoke(conflicts)).rejects.toContain('data_json');
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 1, total_rows: 2 });
  db.exec("UPDATE __sync_conflicts SET data_json='{}'");
  await expectQueues();
});

it('counts exact table and record tuples and paginates whole generations with embedded separators', async () => {
  const db = await seedQueues();
  db.run('INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES (?, ?, ?, ?)',
    ['notes', 'old\u001fid', 'local', '{}']);
  db.run('INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES (?, ?, ?, ?)',
    ['notes\u001fold', 'id', 'cloud', '{}']);
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 3, total_rows: 4 });
  const pages = await Promise.all([0, 1, 2, 3].map(offset =>
    host.invoke<{ id: number }[]>(conflicts, { offset, limit: 1 })));
  expect(pages.map(page => page.map(row => row.id))).toEqual([[4], [3], [2, 1], []]);
});

it('refuses to skip an already migrated database while its file is unavailable', async () => {
  await seedQueues();
  const path = storage.pathOf('mistakes');
  storage.dispose();
  renameSync(path, path + '.moving');
  try {
    await expect(host.invoke(status)).resolves.toMatchObject({
      partial: true, databases: expect.arrayContaining([expect.objectContaining({ id: 'mistakes', knowledge: 'unknown' })]),
    });
    await expectUnavailable([count, conflicts, quarantine, breakdown], 'mistakes');
    expect(existsSync(path)).toBe(false);
  } finally {
    renameSync(path + '.moving', path);
  }
  await expectQueues();
});

it('rejects a damaged side of a migrated conflict instead of presenting a one-sided generation', async () => {
  const db = await seedQueues();
  db.exec("UPDATE __sync_conflicts SET data_json=X'10' WHERE side='cloud'");
  await expect(host.invoke(conflicts)).rejects.toContain('data_json');
  await expect(host.invoke(count)).resolves.toMatchObject({ total_rows: 2, total_groups: 1 });
  db.exec("UPDATE __sync_conflicts SET data_json='{}' WHERE side='cloud'");
  await expectQueues();
});

it('does not expose a staged child as a failed replay when its owner table becomes unavailable', async () => {
  const db = await seedQueues();
  db.run('UPDATE __sync_quarantine SET error=?1', [PENDING_CASCADE + 'mistakes:disputed']);
  await expect(host.invoke(quarantine)).resolves.toEqual([]);
  db.exec('ALTER TABLE __sync_conflicts RENAME TO moving_conflicts');
  await expect(host.invoke(quarantine)).rejects.toContain('__sync_conflicts');
  db.exec('ALTER TABLE moving_conflicts RENAME TO __sync_conflicts');
  await expect(host.invoke(quarantine)).resolves.toEqual([]);
  db.exec("UPDATE __sync_conflicts SET resolved_at = '2026-12-20'");
  await expect(host.invoke(quarantine)).resolves.toMatchObject([{ record_id: 'blocked' }]);
});

// Interleave an external WAL writer or a real SQLite step failure with a status read.
function interceptStatusRead(onRead: (sql: string) => void) {
  const open = storage.openFile.bind(storage);
  return vi.spyOn(storage, 'openFile').mockImplementation((path, options) => {
    const db = open(path, options);
    if (path !== storage.pathOf('mistakes')) return db;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((fn, opts) => transaction(tx => {
      const pluck = tx.pluck.bind(tx);
      vi.spyOn(tx, 'pluck').mockImplementation((query, params) => {
        const value = pluck(query, params);
        onRead(typeof query === 'string' ? query : query.sql);
        return value;
      });
      return fn(tx);
    }, opts));
    return db;
  });
}

it('keeps one status snapshot when a second WAL connection acknowledges the pending row mid-query', async () => {
  const writer = await seedQueues();
  const before = await host.invoke<{ total_pending_changes: number; total_synced_changes: number }>(status);
  let changes = 0;
  const fault = interceptStatusRead(sql => {
    if (sql.includes('COUNT(*) FROM __change_log WHERE sync_version = 0')) {
      changes += writer.run("UPDATE __change_log SET sync_version=1700000000 WHERE record_id='pending'").changes;
    }
  });
  await expect(host.invoke(status)).resolves.toEqual(before);
  expect(changes).toBe(1);
  fault.mockRestore();
  await expect(host.invoke(status)).resolves.toMatchObject({
    total_pending_changes: before.total_pending_changes - 1, total_synced_changes: before.total_synced_changes + 1,
  });
});

it('marks status incomplete if the acknowledgement timestamp query fails after reading the edit time', async () => {
  const db = await seedQueues();
  db.exec("UPDATE __change_log SET sync_version=1700000000, changed_at='2020-01-01' WHERE record_id='pending'");
  const fault = interceptStatusRead(sql => {
    if (sql.includes('MAX(sync_version)')) db.pluck('SELECT abs(-9223372036854775808)');
  });
  const summary = await host.invoke<{ partial: boolean; errors: string[] }>(status);
  expect(summary.partial).toBe(true);
  expect(summary.errors).toEqual([expect.stringContaining('integer overflow')]);
  fault.mockRestore();
  await expect(host.invoke(status)).resolves.toMatchObject({
    partial: false, databases: expect.arrayContaining([expect.objectContaining({
      id: 'mistakes', knowledge: 'known', last_sync_at: '2023-11-14T22:13:20.000Z',
    })]),
  });
});

it('pages over identical timestamps and IDs in two migrated databases without skipping a group or quarantine row', async () => {
  await storage.migrations.runAll();
  for (const name of ['vfs', 'mistakes'] as const) {
    const db = storage.database(name);
    ensureQuarantineTable(db);
    db.exec(`
      WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM ids WHERE n<251)
      INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,detected_at)
        SELECT 'notes', 'r'||n, side, '{}', 'same'
        FROM ids CROSS JOIN (SELECT 'local' AS side UNION ALL SELECT 'cloud');
      INSERT INTO __sync_quarantine(source_device_id,source_seq,table_name,record_id,operation,error,last_attempt)
        SELECT 'peer', id, table_name, record_id, 'UPDATE', 'blocked', 'same'
        FROM __sync_conflicts WHERE side = 'local';
    `);
  }
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 502, total_rows: 1004 });
  type Entry = { database_name: string; record_id: string };
  for (const [command, sides] of [[conflicts, 2], [quarantine, 1]] as const) {
    const page = (offset: number, limit = 500) => host.invoke<Entry[]>(command, { limit, offset });
    const first = await page(0);
    const next = await page(500);
    expect(first).toHaveLength(500 * sides);
    expect(next).toHaveLength(2 * sides);
    const combined = [...first, ...next];
    expect(combined).toEqual(await page(0, 2000));
    expect(new Set(combined.map(row => row.database_name + ':' + row.record_id)).size).toBe(502);
    expect(await page(502)).toEqual([]);
  }
  await expect(host.invoke(quarantine, { limit: 501 })).resolves.toHaveLength(501);
});

it('does not accept an empty replacement for an already migrated file', async () => {
  await seedQueues();
  storage.dispose();
  const path = storage.pathOf('mistakes');
  renameSync(path, path + '.original');
  const empty = storage.openFile(path);
  storage.close(empty);
  await expect(host.invoke(status)).resolves.toMatchObject({ partial: true });
  await expectUnavailable([count, conflicts, quarantine, breakdown], 'mistakes');
  renameSync(path, path + '.empty');
  renameSync(path + '.original', path);
  await expectQueues();
});

it('accepts a genuinely empty pre-side conflict table without upgrading it on read', async () => {
  const db = storage.database('vfs');
  db.exec('CREATE TABLE __sync_conflicts(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT)');
  await expect(host.invoke(count)).resolves.toMatchObject({ total_groups: 0, total_rows: 0 });
  await expect(host.invoke(conflicts)).resolves.toEqual([]);
  expect(db.all('PRAGMA table_info(__sync_conflicts)')).toHaveLength(3);
});

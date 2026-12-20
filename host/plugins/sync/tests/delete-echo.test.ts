import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyDownloadedChanges } from '../repository/apply.ts';
import { prepareDeleteVersionsForCleanup, upsertBlockedByDeleteVersion } from '../repository/apply-record.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

let db: TestDatabase;
const context = { deviceId: 'z-receiver', allowSyncTestFixtureTables: true };
const removedAt = '2025-03-01T10:00:00.999Z';
const restoredAt = '2025-03-01T10:00:01.001Z';
const deletion: EngineChange = {
  table_name: 'test_parent', record_id: 'p', operation: 'Delete', data: null,
  changed_at: removedAt, hard_delete: true, source_device_id: 'a-origin', source_seq: 12,
  suppress_change_log: true,
};
const restore = { ...deletion, operation: 'Insert', hard_delete: false, changed_at: restoredAt,
  source_seq: 13, data: { id: 'p', updated_at: restoredAt } } satisfies EngineChange;

beforeEach(() => {
  db = openTestDatabase();
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE test_parent(id TEXT PRIMARY KEY, updated_at TEXT);
    CREATE TABLE test_child(id TEXT PRIMARY KEY,parent_id TEXT REFERENCES test_parent(id) ON DELETE CASCADE, updated_at TEXT);
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY AUTOINCREMENT,table_name TEXT,record_id TEXT,operation TEXT,
      changed_at TEXT DEFAULT '2027-05-05 10:20:09',sync_version INTEGER DEFAULT 0);
    CREATE TRIGGER delete_parent AFTER DELETE ON test_parent BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES ('test_parent',OLD.id,'DELETE'); END;
    CREATE TRIGGER delete_child AFTER DELETE ON test_child BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES ('test_child',OLD.id,'DELETE'); END;
    INSERT INTO test_parent VALUES ('p','2025-01-01T00:00:00Z');
    INSERT INTO test_child VALUES ('c','p','2025-01-01T00:00:00Z');
    INSERT INTO __change_log(table_name,record_id,operation) VALUES ('test_parent','other','DELETE');
  `);
});
afterEach(() => db.raw.close());

it('does not recast a delayed foreign deletion or its cascade as a new local edit', () => {
  expect(applyDownloadedChanges(db, [deletion], context).failure_count).toBe(0);
  expect(db.all('SELECT record_id,changed_at,sync_version=0 AS pending FROM __change_log ORDER BY id')).toEqual([
    { record_id: 'other', changed_at: '2027-05-05 10:20:09', pending: 1 },
    { record_id: 'c', changed_at: removedAt, pending: 0 },
    { record_id: 'p', changed_at: removedAt, pending: 0 },
  ]);
  prepareDeleteVersionsForCleanup(db, context.deviceId);
  expect(db.all('SELECT record_id,changed_at,source_device_id,source_seq FROM __sync_delete_versions ORDER BY record_id')).toEqual([
    { record_id: 'c', changed_at: removedAt, source_device_id: 'a-origin', source_seq: 12 },
    { record_id: 'other', changed_at: '2027-05-05T10:20:09.999Z', source_device_id: 'z-receiver', source_seq: 0 },
    { record_id: 'p', changed_at: removedAt, source_device_id: 'a-origin', source_seq: 12 },
  ]);
  // The source sequence must still order two writes with identical clocks.
  expect(upsertBlockedByDeleteVersion(db, { ...restore, data: { id: 'p', updated_at: removedAt } },
    'id', context.deviceId)).toBe(false);
  const child = { ...restore, table_name: 'test_child', record_id: 'c', data: { id: 'c', parent_id: 'p', updated_at: restoredAt } };
  expect(applyDownloadedChanges(db, [restore, child], context)).toMatchObject({ success_count: 2, failure_count: 0 });
  expect(db.pluck('SELECT parent_id FROM test_child')).toBe('p');
});

it('still respects a separate local deletion of the same key after replay', () => {
  expect(applyDownloadedChanges(db, [deletion], context).failure_count).toBe(0);
  db.run("INSERT INTO __change_log(table_name,record_id,operation) VALUES ('test_parent','p','DELETE')");
  prepareDeleteVersionsForCleanup(db, context.deviceId);
  expect(upsertBlockedByDeleteVersion(db, restore, 'id', context.deviceId)).toBe(true);
  expect(db.pluck("SELECT source_device_id FROM __sync_delete_versions WHERE record_id='p'")).toBe('z-receiver');
});

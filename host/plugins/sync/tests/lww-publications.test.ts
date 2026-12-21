import './local-runtime-fixture.ts';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { applyDownloadedChangesWithConflictGuard, comparePublishedVersions, prepareDeleteVersionsForCleanup } from '../repository/apply.ts';
import { getRecordData } from '../repository/record-data.ts';
import { cleanupSyncedChanges } from '../repository/change-log.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { assertNoUploadDeleteConflict } from '../src/upload-policy.ts';
import { openTestDatabase } from './test-db.ts';

const stamp = '2025-10-01T00:00:00.999Z';
const context = { deviceId: 'z-receiver', allowSyncTestFixtureTables: true };
function publication(seq: bigint, content: string | null, writer?: string | null, source = 'm', at = stamp): EngineChange {
  return {
    table_name: 'test_parent', record_id: 'p', changed_at: at,
    source_device_id: source, source_seq: seq, suppress_change_log: true,
    operation: content === null ? 'Delete' : 'Insert', hard_delete: content === null,
    data: content === null ? null : { id: 'p', content, updated_at: at,
      ...(writer === undefined ? {} : { device_id: writer }) },
  };
}

async function peer(writerColumn: boolean, archive = true) {
  const host = await createTestHost();
  const file = join(host.app.dataDir, 'replica.db');
  let db = openTestDatabase(file);
  onTestFinished(async () => { db.raw.close(); await host.dispose(); });
  db.exec(`
    CREATE TABLE test_parent(id TEXT PRIMARY KEY, content TEXT, updated_at TEXT, deleted_at TEXT${writerColumn ? ', device_id TEXT' : ''});
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT, operation TEXT,
      changed_at TEXT DEFAULT '2027-01-01 00:00:00', sync_version INTEGER DEFAULT 0);
    CREATE TRIGGER removed AFTER DELETE ON test_parent BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES('test_parent',OLD.id,'DELETE'); END;
  `);
  return {
    db: () => db,
    content: () => db.pluck('SELECT content FROM test_parent WHERE deleted_at IS NULL'),
    receive(...changes: EngineChange[]) {
      const result = applyDownloadedChangesWithConflictGuard(db, changes, context, {
        policy: 'KeepLatest', deferConflictingOverwrite: true,
      });
      expect(result.apply.failures).toEqual([]);
      expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(0);
      prepareDeleteVersionsForCleanup(db, context.deviceId);
      if (archive) cleanupSyncedChanges(db, '2026-01-01');
      db.raw.close();
      db = openTestDatabase(file);
      return result.conflict.conflicts_saved;
    },
  };
}

it.each([undefined, '', '  ', null, 'm'])('orders an exact-clock delete and restore across restarts for writer %s', async writer => {
  const before = publication(1n, 'z-before', writer);
  const deletion = publication(2n, null);
  const restore = publication(3n, 'a-restored', writer);
  for (const changes of [[before, deletion], [deletion, before]]) {
    expect(() => assertNoUploadDeleteConflict([before], changes)).toThrow('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect(() => assertNoUploadDeleteConflict([restore], [...changes, restore])).not.toThrow();
  }
  const split = await peer(writer === 'm');
  split.receive(before);
  expect(split.receive(deletion)).toBe(0);
  expect(split.content()).toBeUndefined();
  split.receive(before);
  expect(split.content()).toBeUndefined();
  split.receive(restore);
  const together = await peer(false);
  together.receive(before, deletion, restore);
  for (const target of [split, together]) {
    expect(target.content()).toBe('a-restored');
    expect(target.receive(restore, deletion, before)).toBe(0);
    expect(target.content()).toBe('a-restored');
  }
});

it.each([true, false])('retires the original deletion on a proven restore before journal cleanup (hard=%s)', async hard => {
  const target = await peer(false, false);
  const edit = (seq: bigint, content: string): EngineChange => ({
    ...publication(seq, content), data: { id: 'p', content, updated_at: stamp, deleted_at: null, device_id: 'm' },
  });
  const before = edit(1n, 'z');
  target.receive(before);
  target.receive({ ...publication(2n, null), hard_delete: hard });
  target.receive(before);
  expect(target.content()).toBeUndefined();
  target.receive(edit(3n, 'a'));
  expect(getRecordData(target.db(), 'test_parent', 'p', 'id')).toMatchObject({ content: 'a', device_id: 'm' });
  target.receive(edit(4n, 'b'));
  expect(target.content()).toBe('b');
  expect(target.db().pluck('SELECT count(*) FROM __sync_delete_versions')).toBe(0);
});

it('orders consecutive edits after reopening, without transferring provenance to another writer or local content', async () => {
  const target = await peer(true);
  const earlier = publication(1n, 'z', 'm');
  const later = { ...publication(2n, 'a', 'm'), operation: 'Update' as const };
  target.receive(earlier);
  expect(target.receive(later)).toBe(0);
  expect(target.content()).toBe('a');
  expect(target.receive(earlier)).toBe(0);
  expect(target.receive({ ...publication(3n, 'z', 'other'), operation: 'Update' })).toBe(2);
  expect(target.receive(earlier)).toBe(0);
  expect(target.content()).toBe('a');

  const edited = await peer(true);
  edited.receive(earlier);
  edited.db().run("UPDATE test_parent SET content='local'");
  expect(edited.receive(later)).toBe(2);
  expect(edited.content()).toBe('local');
});

it('does not compare a forwarder’s shard number to the original author’s deletion', async () => {
  const relay = publication(999n, 'old', 'm', 'relay');
  const deletion = publication(2n, null);
  expect(comparePublishedVersions(relay, deletion)).toBeLessThan(0);
  for (const changes of [[relay, deletion], [deletion, relay]]) {
    const target = await peer(true);
    for (const change of changes) target.receive(change);
    expect(target.content()).toBeUndefined();
  }
});

it('keeps equal and adjacent unsigned shard sequences exact in both directions', async () => {
  const seq = (1n << 64n) - 2n;
  const deletion = publication(seq, null);
  const target = await peer(false);
  target.receive(deletion);
  for (const version of [seq - 1n, seq]) {
    const stale = publication(version, 'stale');
    expect(comparePublishedVersions(stale, deletion)).toBeLessThan(0);
    target.receive(stale);
    expect(target.content()).toBeUndefined();
  }
  target.receive(publication(seq + 1n, 'restored'));
  expect(target.content()).toBe('restored');
});

it('reduces a publisher’s precise history before checking independent writers in any order', async () => {
  const instant = '2025-10-01T00:00:00.999000007Z';
  const write = publication(1n, 'old', null, 'm', instant);
  const deletion = publication(2n, null, null, 'm', instant);
  const restore = publication(3n, 'restored', null, 'm', instant);
  const other = publication(99n, 'independent', 'a', 'relay');
  const earlier = publication(9n, 'earlier', null, 'm', '2025-10-01T00:00:00.999000006Z');
  for (const [x, y] of [[write, deletion], [deletion, write]] as const) {
    for (const rows of [[other, x, y], [x, other, y], [x, y, other], [x, earlier, y]]) {
      expect(() => assertNoUploadDeleteConflict([write], rows)).toThrow('E_SYNC_UPLOAD_DELETE_CONFLICT');
      expect(() => assertNoUploadDeleteConflict([write], [restore, ...rows])).not.toThrow();
    }
  }
  const target = await peer(false);
  target.receive(write, deletion);
  target.receive(earlier);
  expect(target.content()).toBeUndefined();
  target.receive(restore, deletion);
  expect(target.content()).toBe('restored');
});

it('never revives a local trash entry with an edit one nanosecond older', async () => {
  const target = await peer(true);
  target.db().run(`INSERT INTO test_parent(id,content,device_id,updated_at,deleted_at)
    VALUES('p','old','m',?1,'2025-10-01T00:00:00.999000007Z')`, [stamp]);
  const edit = (fraction: string): EngineChange => ({
    ...publication(2n, 'live'), data: { id: 'p', content: 'live', deleted_at: null, device_id: 'm',
      updated_at: `2025-10-01T00:00:00.99900000${fraction}Z` },
  });
  target.receive(edit('6'));
  expect(target.content()).toBeUndefined();
  target.receive(edit('8'));
  expect(target.content()).toBe('live');
});

it('keeps the independent live side of an unresolved tie when a delete is delivered last', async () => {
  const independent = publication(1n, 'independent', null, 'client');
  const original = publication(1n, 'old');
  const deletion = publication(2n, null);
  const restored = publication(3n, 'restored');
  for (const batches of [[[independent, original, deletion, restored]], [[independent, original], [deletion], [restored]]]) {
    const target = await peer(true);
    for (const batch of batches) target.receive(...batch);
    expect(target.content()).toBe('independent');
    expect(target.db().pluck(`SELECT json_extract(data_json,'$.content') FROM __sync_conflicts
      WHERE resolved_at IS NULL AND side='cloud' ORDER BY id DESC LIMIT 1`)).toBe('restored');
  }
});

it('uses the creation clock for old messages with no edit clock after reopening', async () => {
  const target = await peer(false);
  target.db().exec(`CREATE TABLE chat_v2_messages (id TEXT PRIMARY KEY, timestamp INTEGER,
    updated_at TEXT, active_variant_id TEXT, device_id TEXT)`);
  const message = (seq: bigint, variant: string, writer?: string | null): EngineChange => ({
    ...publication(seq, variant), table_name: 'chat_v2_messages', changed_at: '2025-10-01 00:00:00',
    operation: seq === 1n ? 'Insert' : 'Update',
    data: { id: 'p', timestamp: 1759276800566, updated_at: null, active_variant_id: variant,
      ...(writer === undefined ? {} : { device_id: writer }) },
  });
  target.receive(message(1n, 'z', null));
  expect(target.receive(message(2n, 'a', null))).toBe(0);
  expect(target.receive(message(3n, 'b', 'other'))).toBe(2);
  expect(target.db().get('SELECT active_variant_id, updated_at FROM chat_v2_messages'))
    .toEqual({ active_variant_id: 'a', updated_at: null });

  const legacy = await peer(false);
  legacy.db().exec('CREATE TABLE chat_v2_messages(id TEXT PRIMARY KEY, timestamp INTEGER, active_variant_id TEXT)');
  legacy.receive(message(1n, 'z', 'm'));
  legacy.receive(message(2n, 'z'));
  expect(legacy.receive(message(3n, 'a'), message(1n, 'z', 'm'))).toBe(0);
  legacy.receive({ ...publication(4n, null), table_name: 'chat_v2_messages', changed_at: '2025-10-01T00:00:00.565999999Z' });
  expect(legacy.db().pluck('SELECT active_variant_id FROM chat_v2_messages')).toBe('a');
});

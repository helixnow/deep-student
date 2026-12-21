import './local-runtime-fixture.ts';
import { expect, it, onTestFinished } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';
import {
  applyDownloadedChangesWithConflictGuard,
  comparePublishedVersions,
  prepareDeleteVersionsForCleanup,
} from '../repository/apply.ts';
import { resolveOne } from '../repository/conflict-resolver.ts';
import { parseSyncChange, serializeSyncChange, type EngineChange } from '../src/change-payload.ts';
import { collectSyncChanges } from '../src/collect-sync-changes.ts';
import { Hlc } from '../src/hlc.ts';
import { compareLwwTimestamps, compareTimestamps, lwwTimestampMillis } from '../src/lww.ts';
import { applyMergeStrategy } from '../src/merge.ts';
import { assertNoUploadDeleteConflict } from '../src/upload-policy.ts';

const earlier = '2025-10-01T00:00:00.566+00:00';
const later = '2025-10-01T00:00:00.566000007+00:00';
const millis = 1_759_276_800_566n;

it.each([
  ['different writers', 'z', 'a'],
  ['same writer', 'same', 'same'],
  ['unknown writers', '', ''],
])('uses the actual instant before device and content for %s', (_, left, right) => {
  expect(compareLwwTimestamps(earlier, left, 'z', later, right, 'a')).toBe(-1);
  expect(compareLwwTimestamps(later, right, 'a', earlier, left, 'z')).toBe(1);
});

it('orders mixed precision across offsets while preserving equal instants and tie-breaks', () => {
  const equivalent = '2025-09-30T20:00:00.566000007-04:00';
  expect(compareTimestamps(later, equivalent)).toBe(0);
  expect(compareTimestamps(later, '2025-10-01T08:00:00.566001+08:00')).toBe(-1);
  expect(compareTimestamps('2025-10-01T00:00:00.999Z', '2025-10-01T00:00:00.999000001Z')).toBe(-1);
  expect(compareTimestamps('1969-12-31T23:59:59.999999999Z', '1969-12-31T23:59:59.999Z')).toBe(1);
  expect(compareLwwTimestamps(later, 'a', 'z', equivalent, 'z', 'a')).toBe(-1);
  expect(compareLwwTimestamps(earlier, '', 'z', '2025-10-01T00:00:00.566000000Z', '', 'a')).toBe(1);
});

it('keeps physical floors in milliseconds and logical counters ahead of fractional ties', () => {
  const tick = new Hlc(millis, 1).toString();
  expect(lwwTimestampMillis(later)).toBe(millis);
  expect(compareTimestamps(String(millis), earlier)).toBe(0);
  expect(compareTimestamps('1759276800', '2025-10-01 00:00:00')).toBe(0);
  expect(compareTimestamps(new Hlc(millis, 0).toString(), earlier)).toBe(0);
  expect(compareTimestamps(new Hlc(millis, 0).toString(), later)).toBe(-1);
  expect(compareTimestamps(later, tick)).toBe(-1);
  expect(compareTimestamps(tick, new Hlc(millis, 2).toString())).toBe(-1);
  expect(compareTimestamps(tick, String(millis + 1n))).toBe(-1);
});

it('keeps malformed dates and out-of-range counters below valid times', () => {
  for (const invalid of ['2025-02-29T00:00:00.999999999Z', '2025-10-01 00:00:00.566', '1759276800566-65536']) {
    expect(lwwTimestampMillis(invalid)).toBeNull();
    expect(compareLwwTimestamps(invalid, 'z', 'z', earlier, 'a', 'a')).toBe(-1);
  }
  expect(compareTimestamps('bogus-b', 'bogus-a')).toBe(1);
});

async function publishedMessage(deviceId: string, variant: string, updatedAt: string, writer: string | null = deviceId) {
  const host = await createTestHost();
  const storage = createStorageService({ baseDir: host.app.dataDir, dataLocalDir: host.app.dataDir });
  onTestFinished(async () => { storage.dispose(); await host.dispose(); });
  expect((await storage.migrations.migrateSingle('chat_v2')).success).toBe(true);
  const db = storage.database('chat_v2');
  db.run(`INSERT INTO chat_v2_sessions(id, mode, title, created_at, updated_at)
    VALUES ('s', 'chat', 'Session', ?1, ?1)`, [earlier]);
  db.run(`INSERT INTO chat_v2_messages(id, session_id, role, block_ids_json, timestamp, active_variant_id, device_id, updated_at)
    VALUES ('m', 's', 'assistant', '[]', 1, 'base', ?1, ?2)`, [writer, earlier]);
  db.run('UPDATE __change_log SET sync_version = 1');
  db.run("UPDATE chat_v2_messages SET active_variant_id = ?1, updated_at = ?2 WHERE id = 'm'", [variant, updatedAt]);
  const message = (await collectSyncChanges(storage, null)).find(row => row.table_name === 'chat_v2_messages');
  if (!message) throw new Error('Missing chat message in the publication');
  const published = parseSyncChange(serializeSyncChange({
    ...message, source_device_id: deviceId, source_seq: 1, suppress_change_log: true,
  }));
  db.run('UPDATE __change_log SET sync_version = 1');
  return {
    db, storage, published,
    receive: (...changes: EngineChange[]) => applyDownloadedChangesWithConflictGuard(db, changes, { deviceId }, {
      policy: 'KeepLatest', deferConflictingOverwrite: true,
    }),
  };
}

it('converges after both migrated chat databases exchange and replay changes within a millisecond', async () => {
  const old = await publishedMessage('z-device', 'z-old', earlier);
  const fresh = await publishedMessage('a-device', 'a-new', later);
  for (const [target, source] of [[old, fresh], [fresh, old]] as const) {
    for (let pass = 0; pass < 2; pass++) {
      const result = target.receive(source.published);
      expect(result.apply.failures).toEqual([]);
      expect(result.apply.success_count).toBe(target === old && pass === 0 ? 1 : 0);
      // A stale, different payload remains recoverable once, even after repeated delivery.
      expect(result.conflict.conflicts_saved).toBe(target === fresh && pass === 0 ? 1 : 0);
      expect(target.db.get("SELECT active_variant_id, updated_at FROM chat_v2_messages WHERE id = 'm'"))
        .toEqual({ active_variant_id: 'a-new', updated_at: later });
      expect(target.db.pluck('SELECT count(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    }
  }
  expect(fresh.db.all("SELECT side, json_extract(data_json, '$.active_variant_id') AS variant FROM __sync_conflicts"))
    .toEqual([{ side: 'cloud', variant: 'z-old' }]);
});

it('still defers different content at exactly the same instant for a user decision', async () => {
  const local = await publishedMessage('a-device', 'local', later);
  const other = await publishedMessage('z-device', 'remote', '2025-10-01T08:00:00.566000007+08:00');
  const result = local.receive(other.published);
  expect(result.apply.failures).toEqual([]);
  expect(result.conflict.conflicts_saved).toBe(2);
  expect(local.db.pluck("SELECT active_variant_id FROM chat_v2_messages WHERE id = 'm'")).toBe('local');
});

async function publishedDeletion(deleting: string, hasLedger: boolean) {
  const removed = await publishedMessage(deleting, 'old', earlier);
  removed.db.run("DELETE FROM chat_v2_messages WHERE id = 'm'");
  removed.db.run("UPDATE __change_log SET changed_at = '2025-10-01 00:00:00' WHERE operation = 'DELETE'");
  const [row] = await collectSyncChanges(removed.storage, null);
  expect(row).toMatchObject({ operation: 'Delete', changed_at: '2025-10-01T00:00:00.999Z', hard_delete: true });
  const published = parseSyncChange(serializeSyncChange({
    ...row!, source_device_id: deleting, source_seq: 2, suppress_change_log: true,
  }));
  removed.db.run('UPDATE __change_log SET sync_version = 1');
  if (hasLedger) prepareDeleteVersionsForCleanup(removed.db, deleting);
  return { ...removed, published };
}

it.each([
  { deleting: 'z', editing: 'a', hasLedger: false, remaining: 0 },
  { deleting: 'a', editing: 'z', hasLedger: false, remaining: 1 },
  { deleting: 'z', editing: 'a', hasLedger: true, remaining: 0 },
  { deleting: 'a', editing: 'z', hasLedger: true, remaining: 1 },
])('keeps SQLite second-end deletes symmetric for writer $deleting, hasLedger=$hasLedger', async ({
  deleting, editing, hasLedger, remaining,
}) => {
  const live = await publishedMessage(editing, 'edit', '2025-10-01T00:00:00.999000007Z');
  const removed = await publishedDeletion(deleting, hasLedger);
  const deletion = removed.published;
  expect(comparePublishedVersions(deletion, live.published)).toBe(remaining ? -1 : 1);
  expect(comparePublishedVersions(live.published, deletion)).toBe(remaining ? 1 : -1);
  expect(resolveOne(live.db, deletion, 'id', { policy: 'KeepLatest', hasPendingLocalChange: true })?.winner)
    .toBe(remaining ? 'Local' : 'Cloud');
  for (let pass = 0; pass < 2; pass++) {
    expect(live.receive(deletion).apply.failures).toEqual([]);
    expect(removed.receive(live.published).apply.failures).toEqual([]);
    for (const { db } of [live, removed]) {
      expect(db.pluck("SELECT count(*) FROM chat_v2_messages WHERE id = 'm'")).toBe(remaining);
      expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    }
  }
});

it('keeps sub-millisecond precision for the same writer even at the end of the second', async () => {
  const local = await publishedMessage('a', 'current', '2025-10-01T00:00:00.999000007Z');
  const update = await publishedMessage('forwarder', 'old', '2025-10-01T00:00:00.999Z', 'a');
  expect(comparePublishedVersions(local.published, update.published)).toBe(1);
  expect(local.receive(update.published).apply.skipped_count).toBe(1);
  expect(local.db.pluck("SELECT active_variant_id FROM chat_v2_messages WHERE id = 'm'")).toBe('current');
});

const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] as const;

it.each(['a', null])('preflight and three migrated peers agree on every arrival order with writer %s', async writer => {
  // Pairwise precision changes would give a > z by nanos, z > m and m > a by writer.
  for (const reverse of [false, true]) {
    const peers = [
      await publishedMessage('a', 'later', '2025-10-01T00:00:00.999000007Z', writer),
      await publishedMessage('relay', 'earlier', '2025-10-01T00:00:00.999000001Z', 'z'),
      await publishedDeletion('m', true),
    ] as const;
    const winner = writer === null ? peers[0] : peers[1];
    const expected = writer === null ? 'later' : 'earlier';
    for (const [i, j, k] of orders) {
      if ((j > k) !== reverse) continue;
      const target = peers[i];
      const first = peers[j].published;
      const last = peers[k].published;
      const unseen = [target.published, first, last];
      expect(unseen.reduce((a, b) => comparePublishedVersions(a, b) > 0 ? a : b)).toBe(winner.published);
      expect(() => assertNoUploadDeleteConflict([peers[1].published], unseen)).not.toThrow();
      expect(() => assertNoUploadDeleteConflict([peers[2].published], unseen)).toThrow('E_SYNC_UPLOAD_DELETE_CONFLICT');
      expect(target.receive(first).apply.failures).toEqual([]);
      expect(target.receive(last).apply.failures).toEqual([]);
      expect(target.db.pluck("SELECT active_variant_id FROM chat_v2_messages WHERE id = 'm'")).toBe(expected);
      expect(target.receive(last, first).apply.failures).toEqual([]);
      expect(target.db.pluck("SELECT active_variant_id FROM chat_v2_messages WHERE id = 'm'")).toBe(expected);
      expect(target.db.pluck('SELECT count(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    }
  }
});

it('keeps a fixed key for an unknown writer at an ordinary exact tie', () => {
  const versions = [
    { content: 'z', device_id: 'a' }, { content: 'a', device_id: 'z' }, { content: 'm', device_id: null },
  ] as const;
  for (const order of orders) {
    const winner = order.reduce((i, j) => {
      const result = applyMergeStrategy('KeepLatest', [{
        database_name: 'chat_v2', table_name: 'chat_v2_messages', record_id: 'm',
        local_version: 1, cloud_version: 1, local_updated_at: later, cloud_updated_at: later,
        local_data: versions[i], cloud_data: versions[j],
      }]);
      return result.kept_local ? i : j;
    });
    expect(versions[winner].content).toBe('m');
  }
});

it.each(['base', 'edited'])('does not inherit a previous writer on a legacy upsert with content %s', async content => {
  const local = await publishedMessage('a', 'base', '2025-10-01T00:00:00.999000007Z');
  const other = await publishedMessage('z', 'other', '2025-10-01T00:00:00.999000001Z');
  const time = '2025-10-01T00:00:00.999000004Z';
  if (!isJsonObject(local.published.data)) throw new Error('Missing message data');
  const { device_id: _writer, ...data } = local.published.data;
  const legacy = { ...local.published, source_device_id: 'm', data: { ...data, active_variant_id: content, updated_at: time } };
  expect(comparePublishedVersions(legacy, other.published)).toBe(1);
  for (const change of [legacy, other.published, other.published, legacy]) {
    expect(local.receive(change).apply.failures).toEqual([]);
    expect(local.db.get("SELECT active_variant_id, device_id, updated_at FROM chat_v2_messages WHERE id = 'm'"))
      .toEqual({ active_variant_id: content, device_id: null, updated_at: time });
    expect(local.db.pluck('SELECT count(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
  }
});

it('uses proven publisher sequence to reject stale restores of a writerless row at the same clock', async () => {
  const removed = await publishedMessage('receiver', 'old', earlier);
  const deletion = await publishedDeletion('source', false);
  expect(removed.receive(deletion.published).apply.success_count).toBe(1);
  expect(removed.db.pluck("SELECT source_seq FROM __sync_delete_versions WHERE record_id = 'm'")).toBe(2);
  const legacy = await publishedMessage('source', 'restored', '2025-10-01T00:00:00.999Z', null);
  expect(removed.receive(legacy.published).apply.skipped_count).toBe(1);
  expect(removed.db.pluck("SELECT count(*) FROM chat_v2_messages WHERE id = 'm'")).toBe(0);
  expect(removed.receive({ ...legacy.published, source_seq: 3 }).apply.success_count).toBe(1);
  expect(removed.db.pluck("SELECT active_variant_id FROM chat_v2_messages WHERE id = 'm'")).toBe('restored');
});

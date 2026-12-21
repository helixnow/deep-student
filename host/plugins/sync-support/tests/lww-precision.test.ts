import { expect, it, onTestFinished } from 'vitest';
import { createResolver } from '../src/conflicts.ts';
import { compareLwwTimestamps, lwwDevicePair } from '../src/lww.ts';
import { openTestDatabase } from './test-db.ts';

const earlier = '2025-10-01T00:00:00.566+00:00';
const later = '2025-09-30T20:00:00.566000007-04:00';

function pendingItem(updatedAt: string, device: string) {
  const db = openTestDatabase();
  onTestFinished(() => db.raw.close());
  db.exec(`
    CREATE TABLE items(id TEXT PRIMARY KEY, title TEXT, updated_at TEXT, device_id TEXT);
    CREATE TABLE __change_log(table_name TEXT, record_id TEXT, sync_version INTEGER);
    INSERT INTO __change_log VALUES ('items', 'i', 0);
  `);
  db.run("INSERT INTO items VALUES ('i', 'z-old', ?1, ?2)", [updatedAt, device]);
  const snapshots: unknown[] = [];
  const resolver = createResolver('keep_latest', {
    newBatchId: () => 'batch',
    snapshotRecord: (_db, _batch, _reason, _table, _id, data) => {
      snapshots.push(data);
      return true;
    },
  });
  return { db, resolver, snapshots };
}

it.each(['Update', 'Delete'] as const)('snapshots the losing local edit for a newer sub-millisecond %s', operation => {
  const { db, resolver, snapshots } = pendingItem(earlier, 'z-writer');
  const outcome = resolver.resolveOne(db, {
    table_name: 'items', record_id: 'i', database_name: 'vfs', source_device_id: 'a-writer',
    operation, changed_at: operation === 'Delete' ? later : '2025-10-01 00:00:00',
    data: operation === 'Delete' ? null : { id: 'i', title: 'a-new', updated_at: later },
  }, 'id');
  expect(outcome?.winner).toBe('cloud');
  expect(snapshots).toEqual([{ id: 'i', title: 'z-old', updated_at: earlier, device_id: 'z-writer' }]);
});

it('orders the final millisecond by persistent writer, then by fraction', () => {
  const { db, resolver, snapshots } = pendingItem('2025-10-01T00:00:00.999000007Z', 'a-writer');
  const base = {
    table_name: 'items', record_id: 'i', database_name: 'vfs', source_device_id: 'z-writer',
    changed_at: '2025-10-01T00:00:00.999Z',
  };
  expect(resolver.resolveOne(db, {
    ...base, operation: 'Update', data: { id: 'i', title: 'old', updated_at: base.changed_at, device_id: 'a-writer' },
  }, 'id')?.winner).toBe('local');
  expect(snapshots).toHaveLength(0);
  expect(resolver.resolveOne(db, { ...base, operation: 'Delete', data: null }, 'id')?.winner).toBe('cloud');
  expect(snapshots).toHaveLength(1);
});

it('keeps fixed keys for unknown live writers, known writers and unknown deletes', () => {
  expect(lwwDevicePair({ device_id: 'z' }, { device_id: null }, 'relay')).toEqual(['z', null]);
  expect(lwwDevicePair({}, { device_id: 'z' }, 'relay')).toEqual([null, 'z']);
  expect(lwwDevicePair({}, null, 'delete-source')).toEqual([null, 'delete-source']);
  expect(lwwDevicePair({}, null, null)).toEqual([null, '']);
  expect(compareLwwTimestamps(earlier, null, 'a', earlier, 'z', 'z')).toBe(1);
});

it('matches the UTF-8 order of the merge engine for writers and content outside the BMP', () => {
  expect(compareLwwTimestamps(later, '😀', 'a', later, '\uE000', 'z')).toBe(1);
  expect(compareLwwTimestamps(later, 'same', '\uE000', later, 'same', '😀')).toBe(-1);
});

it('preserves logical counter, exact ties and the SQLite-only timestamp domain', () => {
  expect(compareLwwTimestamps(earlier, '', 'z', later, '', 'a')).toBe(-1);
  expect(compareLwwTimestamps(later, 'z', '', '2025-10-01T00:00:00.566000007Z', 'a', '')).toBe(1);
  expect(compareLwwTimestamps('1759276800566-1', 'a', '', later, 'z', '')).toBe(1);
  expect(compareLwwTimestamps('1759276800566', 'z', '', earlier, 'a', '')).toBe(-1);
  expect(compareLwwTimestamps('2025-10-01 00:00:00', '', '', '2025-10-01T00:00:00Z', '', '')).toBe(0);
});

import { expect, it } from 'vitest';
import {
  applyDownloadedChanges, applyDownloadedChangesWithConflictGuard, ensureConflictTable, persistIdAlias,
  projectFilePlacementsForUpload, repairResolvedFilePlacement,
} from '../repository/apply.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { openTestDatabase } from './test-db.ts';
import { independentFileRevisions, projectDownloadFiles, remapChangeWithAliases } from '../repository/apply-id-aliases.ts';
import { availableNoteResourceHash } from '../repository/resource-hash.ts';
import { dedupeDownloadedChanges } from '../repository/record-data.ts';
import { quarantineChange, replayQuarantinedChanges, retryQuarantinedChange } from '../repository/quarantine.ts';
import { rollbackBatch, snapshotRecordWithData } from '../repository/history.ts';
import { discardAllQuarantine, discardQuarantine, listUnresolvedConflictIds, unresolvedUploadKeyMatches, unresolvedUploadKeys } from '../repository/conflicts.ts';
import { checkPendingFilePurges, filePurgeHistoryIndex, resolveFilePurge, stageOverlappingFilePurge } from '../repository/file-purge-conflict.ts';

const now = '2026-06-01T14:06:00.000Z';
const digest = 'a'.repeat(64);
const context = { deviceId: 'test' };
const cloud = { id: 'file_B', resource_id: 'res_A', sha256: digest, status: 'active', file_name: 'A.csv' };

function fixture() {
  const db = openTestDatabase();
  db.exec(`
    CREATE TABLE resources(id TEXT PRIMARY KEY, source_id TEXT, source_table TEXT);
    CREATE TABLE files(id TEXT PRIMARY KEY, sha256 TEXT NOT NULL UNIQUE, file_name TEXT, status TEXT, deleted_at TEXT);
    CREATE TABLE folders(id TEXT PRIMARY KEY, parent_id TEXT, deleted_at TEXT);
    CREATE TABLE folder_items(id TEXT PRIMARY KEY, item_id TEXT NOT NULL, item_type TEXT NOT NULL,
      folder_id TEXT, created_at INTEGER, updated_at INTEGER, deleted_at TEXT);
    CREATE UNIQUE INDEX primary_file_location ON folder_items(item_id) WHERE deleted_at IS NULL;
    CREATE UNIQUE INDEX active_item ON folder_items(folder_id,item_type,item_id) WHERE deleted_at IS NULL;
    CREATE TABLE vfs_study_space_profiles(space_id TEXT PRIMARY KEY, root_folder_id TEXT, deleted_at TEXT);
    CREATE TABLE vfs_space_mounts(id TEXT PRIMARY KEY, space_id TEXT NOT NULL, target_folder_id TEXT NOT NULL,
      item_type TEXT NOT NULL, item_id TEXT NOT NULL, created_at TEXT, updated_at TEXT, deleted_at TEXT);
    CREATE UNIQUE INDEX active_mount ON vfs_space_mounts(target_folder_id,item_type,item_id) WHERE deleted_at IS NULL;
    INSERT INTO folders(id,parent_id) VALUES ('local',NULL),('course',NULL),('week-1','course'),('week-2','course');
    INSERT INTO vfs_study_space_profiles(space_id,root_folder_id) VALUES ('physics','course');
    INSERT INTO resources VALUES ('res_A','file_A','files');
    INSERT INTO files VALUES ('file_B','${digest}','B.csv','active',NULL);
    INSERT INTO folder_items(id,item_id,item_type,folder_id) VALUES ('fi_B','file_B','file','local');
  `);
  persistIdAlias(db, 'files', 'file_A', 'file_B');
  return db;
}

function placement(folder = 'week-1'): EngineChange {
  return { database_name: 'vfs', table_name: 'folder_items', record_id: 'fi_A', operation: 'Insert',
    data: { id: 'fi_A', item_type: 'file', item_id: 'file_A', folder_id: folder,
      created_at: Date.parse(now), updated_at: Date.parse(now), deleted_at: null },
    changed_at: now, suppress_change_log: true };
}

it('keeps both courses accessible via one file and moves or removes only the extra attachment', () => {
  const db = fixture();
  const apply = (change: EngineChange) => {
    const result = applyDownloadedChanges(db, [change], context);
    expect(result.failures).toEqual([]);
    expect(result.failure_count).toBe(0);
  };
  apply(placement());
  apply(placement());
  expect(db.all('SELECT target_folder_id,space_id,item_id FROM vfs_space_mounts')).toEqual([
    { target_folder_id: 'week-1', space_id: 'physics', item_id: 'file_B' },
  ]);
  const later = '2026-06-01T14:07:00.000Z';
  const moved = placement('week-2');
  apply({ ...moved, operation: 'Update', changed_at: later, data: { ...moved.data as object, updated_at: Date.parse(later) } });
  expect(db.all('SELECT target_folder_id FROM vfs_space_mounts')).toEqual([{ target_folder_id: 'week-2' }]);
  apply({ ...moved, operation: 'Delete', data: null, changed_at: '2026-06-01T14:08:00Z' });
  expect(db.all('SELECT * FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([]);
  expect(db.all('SELECT id,folder_id,item_id FROM folder_items')).toEqual([{ id: 'fi_B', folder_id: 'local', item_id: 'file_B' }]);
  expect(db.all('SELECT id,file_name FROM files')).toEqual([{ id: 'file_B', file_name: 'B.csv' }]);
});

it('aliases only typed file mounts, leaving other entities and matching strings alone', () => {
  const db = fixture();
  const input = ['file', 'image', 'note', 'folder'].map((type): EngineChange => ({
    ...placement(), table_name: 'vfs_space_mounts', record_id: type,
    data: { id: type, space_id: 'file_A', target_folder_id: 'week-1', item_type: type, item_id: 'file_A' },
  }));
  const result = applyDownloadedChanges(db, input, context);
  expect(result.failures).toEqual([]);
  expect(db.all('SELECT item_type, item_id, space_id FROM vfs_space_mounts ORDER BY item_type')).toEqual([
    { item_type: 'file', item_id: 'file_B', space_id: 'file_A' },
    { item_type: 'folder', item_id: 'file_A', space_id: 'file_A' },
    { item_type: 'image', item_id: 'file_B', space_id: 'file_A' },
    { item_type: 'note', item_id: 'file_A', space_id: 'file_A' },
  ]);
});

it('merges identical imports into the same course as one movable link without a hidden extra mount', () => {
  const db = fixture();
  expect(applyDownloadedChanges(db, [placement('local')], context).failures).toEqual([]);
  expect(db.all('SELECT id,folder_id,item_id FROM folder_items WHERE deleted_at IS NULL')).toEqual([
    { id: 'fi_B', folder_id: 'local', item_id: 'file_B' },
  ]);
  const link = placement('week-2');
  const stamp = '2026-06-01T14:10:00Z';
  const moved: EngineChange = { ...link, operation: 'Update', changed_at: stamp,
    data: { ...link.data as object, updated_at: Date.parse(stamp) } };
  expect(applyDownloadedChanges(db, [moved], context).failures).toEqual([]);
  expect(db.all('SELECT id,folder_id,item_id FROM folder_items WHERE deleted_at IS NULL')).toEqual([
    { id: 'fi_B', folder_id: 'week-2', item_id: 'file_B' },
  ]);
  expect(db.all('SELECT * FROM vfs_space_mounts')).toEqual([]);
});

it('publishes a course against the known remote identity while local file metadata is held for review', () => {
  const db = fixture();
  ensureConflictTable(db);
  persistIdAlias(db, 'files', 'file_000-other-cloud', 'file_B');
  db.run(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES ('files','file_B','cloud',?)`,
    [JSON.stringify(cloud)]);
  const source: EngineChange = { ...placement(), record_id: 'fi_B', data: {
    id: 'fi_B', item_id: 'file_B', item_type: 'file', folder_id: 'local', created_at: Date.parse(now),
  } };
  expect(projectFilePlacementsForUpload(db, [source])).toMatchObject([
    { table_name: 'vfs_space_mounts', data: { target_folder_id: 'local', item_id: 'file_A', space_id: 'folder:local' } },
  ]);
  expect(source).toMatchObject({ table_name: 'folder_items', data: { item_id: 'file_B' } });
  const published = { ...source, table_name: 'files', record_id: 'file_B' };
  expect(projectFilePlacementsForUpload(db, [source, published])).toEqual([source, published]);
  db.run("UPDATE files SET sha256='different'");
  expect(() => projectFilePlacementsForUpload(db, [source])).toThrow(/冲突/u);
});

function legacyFixture() {
  const db = fixture();
  db.exec(`
    INSERT INTO folder_items (id,folder_id,item_type,item_id,created_at)
      VALUES ('fi_A','week-1','file','file_A',${Date.parse(now)});
    CREATE TABLE __change_log (id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,
      operation TEXT,changed_at TEXT DEFAULT (datetime('now')),sync_version INTEGER DEFAULT 0);
    INSERT INTO __change_log (table_name,record_id,operation) VALUES ('files','file_B','UPDATE');
    CREATE TRIGGER local_link_update AFTER UPDATE ON folder_items BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES('folder_items',NEW.id,'UPDATE');
    END;
    CREATE TRIGGER local_mount_insert AFTER INSERT ON vfs_space_mounts BEGIN
      INSERT INTO __change_log(table_name,record_id,operation) VALUES('vfs_space_mounts',NEW.id,'INSERT');
    END;
  `);
  return db;
}

it('repairs only the verified legacy orphan inside the conflict decision without publishing a local removal', () => {
  const db = legacyFixture();
  db.transaction(tx => repairResolvedFilePlacement(tx, 'file_B', cloud, now));
  expect(db.all('SELECT item_id,folder_id FROM folder_items WHERE deleted_at IS NULL')).toEqual([
    { item_id: 'file_B', folder_id: 'local' },
  ]);
  expect(db.all('SELECT target_folder_id,item_id FROM vfs_space_mounts')).toEqual([
    { target_folder_id: 'week-1', item_id: 'file_B' },
  ]);
  expect(db.all('SELECT table_name,record_id FROM __change_log WHERE sync_version=0')).toEqual([
    { table_name: 'files', record_id: 'file_B' },
  ]);
});

it('applies a real remote move made before the local conflict decision and ignores stale links after deletion', () => {
  const db = legacyFixture();
  db.transaction(tx => repairResolvedFilePlacement(tx, 'file_B', cloud, '2026-06-01T20:00:00Z'));
  const stamp = '2026-06-01T19:55:00Z';
  const link = placement('week-2');
  const move: EngineChange = { ...link, changed_at: stamp, operation: 'Update',
    data: { ...link.data as object, updated_at: Date.parse(stamp) } };
  expect(applyDownloadedChanges(db, [move], context).failures).toEqual([]);
  expect(db.pluck('SELECT target_folder_id FROM vfs_space_mounts WHERE deleted_at IS NULL')).toBe('week-2');
  const remove: EngineChange = { ...move, operation: 'Delete', data: null, changed_at: '2026-06-01T20:05:00Z' };
  expect(applyDownloadedChanges(db, [remove], context).failures).toEqual([]);
  expect(applyDownloadedChanges(db, [move], context).failures).toEqual([]);
  expect(db.all('SELECT * FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([]);
});

it.each([
  "UPDATE folders SET deleted_at='2026-12-01' WHERE id='week-1'",
  "UPDATE folder_items SET deleted_at='2026-12-01' WHERE id='fi_A'",
  "UPDATE files SET deleted_at='2026-12-01'",
  "UPDATE files SET sha256='user-changed'",
  "UPDATE resources SET source_id='unrelated-file'",
  "UPDATE resources SET source_table='notes'",
  "INSERT INTO files VALUES ('file_A','another-body','other.csv','active',NULL)",
  "INSERT INTO vfs_space_mounts VALUES('unlinked','physics','week-1','file','file_B',NULL,NULL,'2026-12-01')",
  "INSERT INTO vfs_space_mounts VALUES('current','physics','week-1','file','file_B',NULL,NULL,NULL)",
])('leaves a legacy placement untouched when ownership or liveness is uncertain (%s)', sql => {
  const db = legacyFixture();
  db.exec(sql);
  const before = db.all('SELECT * FROM folder_items');
  const mounts = db.all('SELECT * FROM vfs_space_mounts');
  db.transaction(tx => repairResolvedFilePlacement(tx, 'file_B', cloud, now));
  expect(db.all('SELECT * FROM folder_items')).toEqual(before);
  expect(db.all('SELECT * FROM vfs_space_mounts')).toEqual(mounts);
});

const revised = 'b'.repeat(64);
function revision(owner: string, hash: string, seq: number): EngineChange {
  const id = 'file_' + owner;
  const stamp = new Date(Date.parse(now) + seq * 1000).toISOString();
  return { database_name: 'vfs', table_name: 'files', record_id: id,
    data: { id, sha256: hash, blob_hash: hash, resource_id: 'res_' + owner, status: 'active',
      file_name: owner + '.csv', deleted_at: null, updated_at: stamp },
    source_device_id: 'device_' + owner, source_seq: seq, operation: seq === 1 ? 'Insert' : 'Update',
    changed_at: stamp, suppress_change_log: true };
}

function revisionDb() {
  const db = fixture();
  db.exec(`
    ALTER TABLE files ADD COLUMN resource_id TEXT;
    ALTER TABLE files ADD COLUMN blob_hash TEXT;
    ALTER TABLE files ADD COLUMN updated_at TEXT;
    ALTER TABLE resources ADD COLUMN deleted_at TEXT;
    INSERT INTO resources(id,source_id,source_table) VALUES ('res_B','file_B','files');
    UPDATE files SET resource_id='res_B',blob_hash=sha256,updated_at='${now}';
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,
      operation TEXT,changed_at TEXT DEFAULT (datetime('now')),sync_version INTEGER DEFAULT 0);
  `);
  ensureConflictTable(db);
  db.run("INSERT INTO __sync_conflicts(table_name,record_id,side,data_json) VALUES ('files','file_B','cloud',?)",
    [JSON.stringify({ ...revision('A', digest, 1).data as object, id: 'file_B' })]);
  return db;
}

it('does not alias an old body shared only by a superseded file revision', () => {
  const db = openTestDatabase();
  db.exec('CREATE TABLE files(id TEXT PRIMARY KEY,sha256 TEXT UNIQUE,blob_hash TEXT,resource_id TEXT,status TEXT,file_name TEXT,deleted_at TEXT,updated_at TEXT)');
  const first = revision('A', digest, 1), later = revision('A', revised, 2), independent = revision('B', digest, 1);
  expect(independentFileRevisions(db, [first, independent, later])).toEqual([independent, later]);
  for (const uncertain of [{ ...later, source_device_id: 'another' }, { ...later, source_seq: 1 }, { ...later, data: null },
    { ...later, data: { ...later.data as object, deleted_at: '2026-06-02' } }]) {
    const rows = [first, independent, uncertain];
    expect(independentFileRevisions(db, rows)).toEqual(rows);
  }
  expect(applyDownloadedChanges(db, [first, independent, later], context).failures).toEqual([]);
  expect(db.all('SELECT id,sha256 FROM files ORDER BY id')).toEqual([
    { id: 'file_A', sha256: revised }, { id: 'file_B', sha256: digest },
  ]);
});

it.each([['A','week-1'], ['B','week-1'], ['A','local'], ['B','local']])(
  'separates published file %s after an independent edit and restores its placement in %s', (owner, folder) => {
    const db = revisionDb();
    expect(applyDownloadedChanges(db, [placement(folder)], context).failures).toEqual([]);
    expect(applyDownloadedChanges(db, [revision(owner, revised, 2)], context).failures).toEqual([]);
    expect(db.all('SELECT id,file_name,resource_id,sha256 FROM files ORDER BY id')).toEqual([
      { id: 'file_A', file_name: 'A.csv', resource_id: 'res_A', sha256: owner === 'A' ? revised : digest },
      { id: 'file_B', file_name: 'B.csv', resource_id: 'res_B', sha256: owner === 'B' ? revised : digest },
    ]);
    expect(db.all('SELECT id,item_id,folder_id FROM folder_items WHERE deleted_at IS NULL ORDER BY id')).toEqual([
      { id: 'fi_A', item_id: 'file_A', folder_id: folder }, { id: 'fi_B', item_id: 'file_B', folder_id: 'local' },
    ]);
    expect(db.all('SELECT * FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([]);
    expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
    expect(db.all('SELECT * FROM __sync_conflicts WHERE resolved_at IS NULL')).toEqual([]);
    expect(db.all('SELECT * FROM __change_log WHERE sync_version=0')).toEqual([]);
  },
);

it.each([
  "INSERT INTO __change_log(table_name,record_id,operation) VALUES ('files','file_B','UPDATE')",
  "UPDATE resources SET deleted_at='2026-07-01' WHERE id='res_A'",
  "INSERT INTO __sync_id_aliases(table_name,remote_id,canonical_id) VALUES ('files','file_C','file_B')",
  "UPDATE vfs_space_mounts SET deleted_at='2026-07-01'",
])('leaves the existing file untouched if the distinct owner cannot be restored safely (%s)', setup => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  db.exec(setup);
  const result = applyDownloadedChanges(db, [revision('A', revised, 2)], context);
  expect(result.failure_count).toBe(1);
  expect(db.all('SELECT id,sha256 FROM files')).toEqual([{ id: 'file_B', sha256: digest }]);
  expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE remote_id='file_A'")).toBe('file_B');
});

it.each([false, true])('releases the preexisting local SHA before an independent insert (insert listed first: %s)', first => {
  const db = openTestDatabase();
  db.exec('CREATE TABLE files(id TEXT PRIMARY KEY,sha256 TEXT UNIQUE,blob_hash TEXT,resource_id TEXT,status TEXT,file_name TEXT,deleted_at TEXT,updated_at TEXT)');
  expect(applyDownloadedChanges(db, [revision('A', digest, 1)], context).failures).toEqual([]);
  const updated = revision('A', revised, 2), separate = revision('B', digest, 1);
  const result = applyDownloadedChanges(db, first ? [separate, updated] : [updated, separate], context);
  expect(result.failures).toEqual([]);
  expect(db.all('SELECT id,resource_id,sha256 FROM files ORDER BY id')).toEqual([
    { id: 'file_A', resource_id: 'res_A', sha256: revised },
    { id: 'file_B', resource_id: 'res_B', sha256: digest },
  ]);
  expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
});

it.each(['local', 'cloud'])('does not resolve another %s rename while splitting a shared file', side => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  const renamed = { ...revision('B', digest, 1).data as object, file_name: 'User rename.csv' };
  db.run("INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,data_hash) VALUES ('files','file_B',?,?,'rename')",
    [side, JSON.stringify(renamed)]);
  const before = db.all('SELECT * FROM __sync_conflicts ORDER BY id');
  const result = applyDownloadedChanges(db, [revision('A', revised, 2)], context);
  expect(db.all('SELECT * FROM __sync_conflicts ORDER BY id')).toEqual(before);
  expect(result.failure_count).toBe(1);
  expect(db.all('SELECT id,sha256 FROM files')).toEqual([{ id: 'file_B', sha256: digest }]);
});

it('keeps the in-memory alias for a later move if validation rolls back the split', () => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  db.exec('ALTER TABLE files ADD COLUMN other_resource TEXT REFERENCES resources(id) DEFERRABLE INITIALLY DEFERRED');
  const updated = revision('A', revised, 2);
  const move = placement('week-2');
  const result = applyDownloadedChanges(db, [
    { ...updated, data: { ...updated.data as object, other_resource: 'unknown' } },
    { ...move, operation: 'Update', data: { ...move.data as object, updated_at: Date.parse(now) + 3000 } },
  ], context);
  expect(result.failure_count).toBe(1);
  expect(db.all('SELECT id,sha256 FROM files')).toEqual([{ id: 'file_B', sha256: digest }]);
  expect(db.all('SELECT item_id,target_folder_id FROM vfs_space_mounts WHERE deleted_at IS NULL'))
    .toEqual([{ item_id: 'file_B', target_folder_id: 'week-2' }]);
  expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE remote_id='file_A'")).toBe('file_B');
});

function readingDb() {
  const db = openTestDatabase();
  db.exec(`
    CREATE TABLE files(id TEXT PRIMARY KEY,sha256 TEXT UNIQUE,blob_hash TEXT,resource_id TEXT,status TEXT,
      file_name TEXT,deleted_at TEXT,updated_at TEXT,last_page INTEGER,bookmarks_json TEXT,is_favorite INTEGER,tags_json TEXT);
    CREATE TABLE resources(id TEXT PRIMARY KEY,source_table TEXT,source_id TEXT,deleted_at TEXT);
    INSERT INTO resources VALUES ('res_A','files','file_A',NULL),('res_B','files','file_B',NULL);
  `);
  return db;
}

function reading(owner: string, seq: number, fields: Record<string, string | number | null>): EngineChange {
  const row = revision(owner, digest, seq);
  return { ...row, data: { ...row.data as object, last_page: null, bookmarks_json: '[]', tags_json: '[]', is_favorite: 0, ...fields } };
}

it.each([true, false])('preserves independent readers with the same bytes (one batch: %s)', together => {
  const db = readingDb();
  const a = reading('A', 1, { last_page: 2, bookmarks_json: '["alpha"]', is_favorite: 1 });
  const b = reading('B', 1, { last_page: 4, bookmarks_json: '["beta"]' });
  if (!together) expect(applyDownloadedChanges(db, [a], context).failures).toEqual([]);
  expect(applyDownloadedChanges(db, together ? [a, b] : [b], context).failures).toEqual([]);
  const files = () => db.all('SELECT id,sha256,blob_hash,last_page,bookmarks_json,is_favorite,deleted_at FROM files ORDER BY id');
  const expected = [
    { id: 'file_A', sha256: digest, blob_hash: digest, last_page: 2, bookmarks_json: '["alpha"]', is_favorite: 1, deleted_at: null },
    { id: 'file_B', sha256: digest + '_copy_file_B', blob_hash: digest, last_page: 4, bookmarks_json: '["beta"]', is_favorite: 0, deleted_at: null },
  ];
  expect(files()).toEqual(expected);
  const update = { last_page: 3, bookmarks_json: '["beta","new"]' };
  for (const [seq, deleted_at] of [[2, null], [3, now], [4, null]] as const) {
    expect(applyDownloadedChanges(db, [reading('B', seq, { ...update, deleted_at })], context).failures).toEqual([]);
    expect(files()).toEqual([expected[0], { ...expected[1], ...update, deleted_at }]);
  }
  expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
});

const readingDifferences: Record<string, string | number>[] = [
  { last_page: 7 }, { bookmarks_json: '[{"page":3}]' }, { is_favorite: 1 }, { tags_json: '["exam"]' },
];
it.each(readingDifferences)(
  'keeps a separate owner for a difference in %j', metadata => {
    const db = readingDb();
    expect(applyDownloadedChanges(db, [reading('A', 1, {}), reading('B', 1, metadata)], context).failures).toEqual([]);
    expect(db.all('SELECT id,resource_id FROM files ORDER BY id')).toEqual([
      { id: 'file_A', resource_id: 'res_A' }, { id: 'file_B', resource_id: 'res_B' },
    ]);
  },
);

it('updates a single reader in place and still deduplicates titles without independent study data', () => {
  const db = readingDb();
  const initial = reading('A', 1, { bookmarks_json: '[ ]' });
  expect(applyDownloadedChanges(db, [initial, reading('B', 1, {})], context).failures).toEqual([]);
  expect(db.pluck('SELECT COUNT(*) FROM files')).toBe(1);
  const single = readingDb();
  expect(applyDownloadedChanges(single, [initial], context).failures).toEqual([]);
  const advanced = { ...reading('A', 2, { last_page: 3 }), source_device_id: 'reader_two' };
  expect(applyDownloadedChanges(single, [advanced], context).failures).toEqual([]);
  expect(single.all('SELECT id,sha256,last_page FROM files')).toEqual([{ id: 'file_A', sha256: digest, last_page: 3 }]);
});

it('opens a previous placement alias when two verified owners now have independent bookmarks', () => {
  const db = revisionDb();
  db.exec(`ALTER TABLE files ADD COLUMN bookmarks_json TEXT DEFAULT '["beta"]';
    ALTER TABLE files ADD COLUMN tags_json TEXT;
    ALTER TABLE files ADD COLUMN last_page INTEGER;
    ALTER TABLE files ADD COLUMN is_favorite INTEGER;`);
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  expect(applyDownloadedChanges(db, [reading('A', 2, { bookmarks_json: '["alpha"]' })], context).failures).toEqual([]);
  expect(db.all('SELECT id,bookmarks_json FROM files ORDER BY id')).toEqual([
    { id: 'file_A', bookmarks_json: '["alpha"]' }, { id: 'file_B', bookmarks_json: '["beta"]' },
  ]);
  expect(db.all('SELECT id,item_id FROM folder_items WHERE deleted_at IS NULL ORDER BY id')).toEqual([
    { id: 'fi_A', item_id: 'file_A' }, { id: 'fi_B', item_id: 'file_B' },
  ]);
});

it.each([true, false])('uses PDF highlights but ignores unrelated resource metadata (different highlights: %s)', different => {
  const db = readingDb();
  db.exec('ALTER TABLE resources ADD COLUMN metadata_json TEXT');
  const metadata = (label: string) => JSON.stringify({
    label, extra: { highlights: [{ pageIndex: 2, text: 'proof', comment: different ? label : 'same' }] },
  });
  db.run("UPDATE resources SET metadata_json=? WHERE id='res_A'", [metadata('A')]);
  expect(applyDownloadedChanges(db, [reading('A', 1, {})], context).failures).toEqual([]);
  const b = reading('B', 2, {});
  const resource: EngineChange = { ...b, record_id: 'res_B', table_name: 'resources',
    data: { id: 'res_B', source_id: 'file_B', source_table: 'files', metadata_json: metadata('B'), deleted_at: null } };
  expect(applyDownloadedChanges(db, [resource, b], context).failures).toEqual([]);
  const owners = db.all(`SELECT files.id, json_extract(resources.metadata_json,'$.extra.highlights[0].comment') AS comment
    FROM files JOIN resources ON files.resource_id=resources.id ORDER BY files.id`);
  expect(owners).toEqual(different
    ? [{ id: 'file_A', comment: 'A' }, { id: 'file_B', comment: 'B' }]
    : [{ id: 'file_A', comment: 'same' }]);
});

it.each([true, false])('normalizes only an equivalent resource key for a shared blob (local raw: %s)', raw => {
  const db = readingDb();
  expect(applyDownloadedChanges(db, [reading('A', 1, { last_page: 2 }), reading('B', 1, { last_page: 4 })], context).failures).toEqual([]);
  db.exec(`
    ALTER TABLE resources ADD COLUMN data TEXT DEFAULT 'study text';
    ALTER TABLE resources ADD COLUMN metadata_json TEXT;
    ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT 1790000000000;
    ALTER TABLE resources ADD COLUMN hash TEXT;
    ALTER TABLE resources ADD COLUMN ref_count INTEGER DEFAULT 1;
  `);
  const mapped = availableNoteResourceHash(db, 'res_B', 'res_B', digest);
  const local = raw ? digest : mapped;
  const remote = raw ? mapped : digest;
  db.run("UPDATE resources SET hash=? WHERE id='res_B'", [local]);
  const incoming = { id: 'res_B', source_table: 'files', source_id: 'file_B', hash: remote,
    metadata_json: null, data: 'study text', ref_count: 5, updated_at: 1790000000000, deleted_at: null };
  const remap = (fields: Record<string, string | number | null> = {}) => remapChangeWithAliases(db,
    { ...reading('B', 2, {}), table_name: 'resources', record_id: 'res_B', data: { ...incoming, ...fields } }, 'id', new Map()).data;
  expect(remap()).toEqual({ ...incoming, hash: local });
  expect(remap({ metadata_json: '{"extra":{"highlights":[{"page":1}]}}' })).toMatchObject({ hash: remote });
  expect(remap({ data: 'different study text' })).toMatchObject({ hash: remote });
  expect(remap({ updated_at: 1790000000001 })).toMatchObject({ hash: remote });
  expect(remap({ hash: revised })).toMatchObject({ hash: revised });
  expect(remap({ source_id: 'file_A' })).toMatchObject({ hash: remote });
  db.exec("UPDATE files SET deleted_at='2026-11-01' WHERE id='file_A'");
  expect(remap()).toMatchObject({ hash: remote });
  expect(applyDownloadedChanges(db, purge('A').slice(1), context).failures).toEqual([]);
  expect(remap()).toEqual({ ...incoming, hash: local });
  expect(remap({ source_id: 'file_A' })).toMatchObject({ hash: remote });
  expect(remap({ metadata_json: '{"extra":{"highlights":[{"comment":"new"}]}}' })).toMatchObject({ hash: remote });
  expect(remap({ data: 'revision' })).toMatchObject({ hash: remote });
  expect(remap({ hash: revised })).toMatchObject({ hash: revised });
  db.run("UPDATE files SET blob_hash=? WHERE id='file_B'", [revised]);
  expect(remap()).toMatchObject({ hash: remote });
  db.run("UPDATE files SET blob_hash=?,sha256=? WHERE id='file_B'", [digest, revised]);
  expect(remap()).toMatchObject({ hash: remote });
  db.run("UPDATE files SET sha256=?,deleted_at='2026-11-01' WHERE id='file_B'", [digest]);
  expect(remap()).toMatchObject({ hash: remote });
});

function purge(owner: string): EngineChange[] {
  return [['folder_items', 'fi_'], ['files', 'file_'], ['resources', 'res_']].map(([table, prefix]) => ({
    ...revision(owner, digest, 2), table_name: table!, record_id: prefix + owner, operation: 'Delete', hard_delete: true, data: null,
  }));
}

it.each([['A', 'week-1'], ['B', 'week-1'], ['A', 'local'], ['B', 'local']])(
  'purges only independent file %s after earlier placement deduplication in %s', (removed, folder) => {
    const db = revisionDb();
    expect(applyDownloadedChanges(db, [placement(folder)], context).failures).toEqual([]);
    const retained = removed === 'A' ? 'B' : 'A';
    const result = applyDownloadedChanges(db, purge(removed), context);
    expect(result.failures).toEqual([]);
    expect(db.all('SELECT id,resource_id,file_name,blob_hash FROM files')).toEqual([
      { id: 'file_' + retained, resource_id: 'res_' + retained, file_name: retained + '.csv', blob_hash: digest },
    ]);
    expect(db.all('SELECT id FROM resources')).toEqual([{ id: 'res_' + retained }]);
    expect(db.all('SELECT id,item_id,folder_id FROM folder_items WHERE deleted_at IS NULL')).toEqual([
      { id: 'fi_' + retained, item_id: 'file_' + retained, folder_id: retained === 'A' ? folder : 'local' },
    ]);
    expect(db.all('SELECT * FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([]);
    expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
    expect(db.all('SELECT * FROM __sync_conflicts WHERE resolved_at IS NULL')).toEqual([]);
    expect(db.all('SELECT * FROM __change_log WHERE sync_version=0')).toEqual([]);
  },
);

it.each(['A', 'B'])('keeps both original links and resource records when a purge of %s cannot be accepted', removed => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement('local')], context).failures).toEqual([]);
  db.exec("INSERT INTO __change_log(table_name,record_id,operation) VALUES ('files','file_B','UPDATE')");
  const result = applyDownloadedChanges(db, purge(removed), context);
  expect(result.failure_count).toBe(3);
  expect(db.all('SELECT id FROM files')).toEqual([{ id: 'file_B' }]);
  expect(db.all('SELECT id FROM folder_items WHERE deleted_at IS NULL')).toEqual([{ id: 'fi_B' }]);
  expect(db.all('SELECT remote_id FROM __sync_id_aliases ORDER BY remote_id')).toEqual([{ remote_id: 'fi_A' }, { remote_id: 'file_A' }]);
  expect(db.all('SELECT id FROM resources ORDER BY id')).toEqual([{ id: 'res_A' }, { id: 'res_B' }]);
  expect(db.all('SELECT record_id FROM __change_log WHERE sync_version=0')).toEqual([{ record_id: 'file_B' }]);
});

it.each(['A', 'B'])('keeps independent import after replaying a complete history including a purge of %s', removed => {
  const db = readingDb();
  const imports = ['A', 'B'].flatMap(owner => {
    const row = revision(owner, digest, 1);
    const record_id = 'res_' + owner;
    return [{ ...row, table_name: 'resources', record_id,
      data: { id: record_id, source_id: row.record_id, source_table: 'files', deleted_at: null } }, row];
  });
  const result = applyDownloadedChanges(db, [...imports, ...purge(removed).slice(1)], context);
  expect(result.failures).toEqual([]);
  const retained = removed === 'A' ? 'B' : 'A';
  expect(db.all('SELECT id,resource_id,blob_hash FROM files')).toEqual([
    { id: 'file_' + retained, resource_id: 'res_' + retained, blob_hash: digest },
  ]);
  expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
});

it.each(['A', 'B'])('restores file %s from Trash separately after an earlier shared placement', removed => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  const target = revision(removed, digest, 2);
  const trash = { ...target, data: { ...target.data as object, status: 'deleted', deleted_at: target.changed_at } };
  expect(applyDownloadedChanges(db, [trash], context).failures).toEqual([]);
  const ids = (predicate: string) => db.all('SELECT id FROM files WHERE ' + predicate + ' ORDER BY id');
  expect(ids('deleted_at IS NOT NULL')).toEqual([{ id: 'file_' + removed }]);
  expect(ids('deleted_at IS NULL')).toEqual([{ id: removed === 'A' ? 'file_B' : 'file_A' }]);
  expect(applyDownloadedChanges(db, [revision(removed, digest, 3)], context).failures).toEqual([]);
  expect(ids('deleted_at IS NULL')).toEqual([{ id: 'file_A' }, { id: 'file_B' }]);
  expect(db.all('SELECT id,item_id FROM folder_items WHERE deleted_at IS NULL ORDER BY id')).toEqual([
    { id: 'fi_A', item_id: 'file_A' }, { id: 'fi_B', item_id: 'file_B' },
  ]);
});

it.each(['A', 'B'])('keeps the shared row for review if a historical purge of %s lacks ownership evidence', removed => {
  const db = readingDb();
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  const rows = [reading('B', 1, {}), reading('A', 1, {}), ...purge(removed).slice(1)];
  const result = applyDownloadedChanges(db, rows, context);
  expect(db.all('SELECT id,blob_hash FROM files WHERE deleted_at IS NULL')).toEqual([{ id: 'file_B', blob_hash: digest }]);
  expect(result.failures).toEqual(expect.arrayContaining([expect.objectContaining({ table_name: 'files', record_id: 'file_' + removed })]));
  expect(db.all('SELECT id FROM resources ORDER BY id')).toEqual([{ id: 'res_A' }, { id: 'res_B' }]);
});

it.each(['A', 'B'])('does not replay the placement of quarantined purge %s on its own', removed => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement('week-1')], context).failures).toEqual([]);
  db.exec(`UPDATE resources SET source_id=NULL WHERE id='res_A';
    INSERT INTO folder_items(id,item_type,item_id,folder_id) VALUES ('fi_note','note','note','week-1')`);
  const changes = purge(removed);
  expect(applyDownloadedChanges(db, changes, context).failure_count).toBe(3);
  expect(replayQuarantinedChanges(db, null, 5, 'test')).toBe(0);
  const id = db.pluck<number>("SELECT id FROM __sync_quarantine WHERE table_name='folder_items'");
  expect(retryQuarantinedChange(db, id!, null, 'test')).toBe(false);
  expect(applyDownloadedChanges(db, [{ ...changes[0]!, record_id: 'fi_note' }], context).failures).toEqual([]);
  expect(db.all('SELECT id FROM folder_items WHERE deleted_at IS NULL')).toEqual([{ id: 'fi_B' }]);
  expect(db.all('SELECT id FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([{ id: 'mnt_sync_fi_A' }]);
  expect(db.all('SELECT id FROM resources ORDER BY id')).toEqual([{ id: 'res_A' }, { id: 'res_B' }]);
  expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(3);
});

it.each(['A', 'B'])('holds only the records tied to a deferred purge of %s until the decision', removed => {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement('week-1')], context).failures).toEqual([]);
  db.exec(`UPDATE __sync_conflicts SET resolved_at='2026-06-01' WHERE table_name='files';
    INSERT INTO resources(id,source_table,source_id) VALUES ('res_C','files','file_C');
    INSERT INTO files(id,sha256,blob_hash,resource_id,status) VALUES ('file_C','${digest}_copy_file_C','${digest}','res_C','active');
    INSERT INTO folder_items(id,item_type,item_id,folder_id) VALUES ('fi_C','file','file_C','week-2');
    INSERT INTO __change_log(table_name,record_id,operation) VALUES ('files','file_B','UPDATE')`);
  expect(unresolvedUploadKeys(db).size).toBe(0);
  expect(applyDownloadedChanges(db, purge(removed), context).failure_count).toBe(3);
  const held = unresolvedUploadKeys(db);
  for (const [table, id] of [['files', 'file_A'], ['files', 'file_B'], ['resources', 'res_A'], ['resources', 'res_B'],
    ['folder_items', 'fi_B'], ['vfs_space_mounts', 'mnt_sync_fi_A']] as const) {
    expect(unresolvedUploadKeyMatches(held, table, id)).toBe(true);
  }
  for (const [table, id] of [['files', 'file_C'], ['resources', 'res_C'], ['folder_items', 'fi_C'], ['blobs', digest]] as const) {
    expect(unresolvedUploadKeyMatches(held, table, id)).toBe(false);
  }
  for (const row of db.all<{ id: number }>('SELECT id FROM __sync_quarantine')) expect(discardQuarantine(db, row.id)).toBe(true);
  expect(unresolvedUploadKeys(db).size).toBe(0);
  expect(db.all('SELECT record_id FROM __change_log WHERE sync_version=0')).toEqual([{ record_id: 'file_B' }]);
});

function offlineReading(folder: string) {
  const db = revisionDb();
  expect(applyDownloadedChanges(db, [placement(folder)], context).failures).toEqual([]);
  db.exec(`
    ALTER TABLE resources ADD COLUMN hash TEXT;
    ALTER TABLE resources ADD COLUMN type TEXT DEFAULT 'file';
    ALTER TABLE resources ADD COLUMN data TEXT DEFAULT '';
    ALTER TABLE resources ADD COLUMN metadata_json TEXT;
    ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT ${Date.parse(now)};
    ALTER TABLE files ADD COLUMN last_page INTEGER;
    ALTER TABLE files ADD COLUMN bookmarks_json TEXT;
    UPDATE __sync_conflicts SET resolved_at='2026-06-01';
    UPDATE files SET resource_id='res_A',file_name='Lecture.csv',last_page=3,bookmarks_json='[3]';
    INSERT INTO __change_log(table_name,record_id,operation) VALUES ('files','file_B','UPDATE');
  `);
  db.run("UPDATE resources SET hash=? WHERE id='res_B'", [digest]);
  db.run("UPDATE resources SET hash=? WHERE id='res_A'", [availableNoteResourceHash(db, 'res_A', 'res_A', digest)]);
  return db;
}

function retainedReading(owner: string, seq = 1): EngineChange {
  const file = revision(owner, digest, seq);
  return { ...file, data: { ...file.data as object, last_page: 2, bookmarks_json: '[2]' } };
}

it.each([
  ['A','week-1','keep_local'], ['B','week-1','keep_cloud'],
  ['B','local','keep_local'], ['A','local','keep_cloud'],
])('decides purge %s in %s with %s without applying offline bookmarks to the remaining owner', (removed, folder, decision) => {
  const db = offlineReading(folder);
  const changes = purge(removed);
  const survivor = removed === 'A' ? 'B' : 'A';
  const id = 'file_' + removed;
  const history = filePurgeHistoryIndex(db, changes)!;
  history.observe(retainedReading(survivor, 2));
  history.observe(revision(survivor, digest, 1));
  history.observe(retainedReading('unrelated', 5));
  history.observe({ ...retainedReading(survivor, 8), database_name: 'chat_v2' });
  expect([...history.files.keys()]).toEqual(['file_' + survivor]);
  expect(history.files.get('file_' + survivor)).toMatchObject({ source_seq: 2 });
  const result = applyDownloadedChangesWithConflictGuard(db, changes, context, {
    policy: 'KeepLatest', deferConflictingOverwrite: true, retainedFiles: history.files,
  });
  expect(result.apply.failures).toEqual([]);
  expect(result.conflict.conflicts_saved).toBe(2);
  expect(discardAllQuarantine(db)).toBe(0);
  expect(db.all('SELECT last_page,bookmarks_json FROM files')).toEqual([{ last_page: 3, bookmarks_json: '[3]' }]);
  expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(1);
  const held = unresolvedUploadKeys(db);
  for (const owner of ['A','B']) {
    expect(unresolvedUploadKeyMatches(held, 'files', 'file_' + owner)).toBe(true);
    expect(unresolvedUploadKeyMatches(held, 'resources', 'res_' + owner)).toBe(true);
  }
  expect(unresolvedUploadKeyMatches(held, 'files', 'file_C')).toBe(false);
  const expected = listUnresolvedConflictIds(db, 'files', id);
  const resolve = (ids: bigint[]) => resolveFilePurge(db, id, decision, ids, '本地冲突副本');
  expect(() => resolve(expected.slice(1))).toThrow();
  expect(() => resolveFilePurge(db, id, 'merge', expected, 'test')).toThrow();
  resolve(expected);
  expect(() => resolve(expected)).toThrow();
  expect(db.all('SELECT * FROM __sync_id_aliases')).toEqual([]);
  expect(db.all('SELECT * FROM vfs_space_mounts WHERE deleted_at IS NULL')).toEqual([]);
  expect(listUnresolvedConflictIds(db, 'files', id)).toEqual([]);
  expect(unresolvedUploadKeys(db).size).toBe(0);
  const rows = db.all<{id:string;file_name:string}>(`SELECT f.id,f.file_name,f.last_page,f.bookmarks_json,
    f.resource_id,r.source_id,f.blob_hash,f.sha256,i.folder_id FROM files f
    JOIN resources r ON r.id=f.resource_id JOIN folder_items i ON i.item_id=f.id WHERE i.deleted_at IS NULL`);
  expect(rows.find(row => row.id === 'file_' + survivor)).toMatchObject({
    file_name: survivor + '.csv', last_page: 2, bookmarks_json: '[2]', blob_hash: digest, sha256: digest,
    folder_id: survivor === 'A' ? folder : 'local', resource_id: 'res_' + survivor, source_id: 'file_' + survivor,
  });
  expect(rows.some(row => row.id === id)).toBe(false);
  expect(rows.length).toBe(decision === 'keep_local' ? 2 : 1);
  if (decision === 'keep_local') {
    const copy = rows.find(row => row.id !== 'file_' + survivor)!;
    expect(copy.file_name).toMatch(/^Lecture \(本地冲突副本 [0-9-]+ [0-9a-f]{4}\)\.csv$/u);
    expect(copy).toMatchObject({ last_page: 3, bookmarks_json: '[3]', blob_hash: digest,
      sha256: digest + '_copy_' + copy.id, source_id: copy.id, folder_id: removed === 'A' ? folder : 'local' });
    expect(db.all('SELECT table_name,operation FROM __change_log WHERE sync_version=0 ORDER BY table_name')).toEqual([
      { table_name: 'files', operation: 'INSERT' }, { table_name: 'folder_items', operation: 'INSERT' },
      { table_name: 'resources', operation: 'INSERT' },
    ]);
  } else {
    expect(db.all('SELECT * FROM __change_log WHERE sync_version=0')).toEqual([]);
  }
});

it.each([
  "UPDATE resources SET data='different' WHERE id='res_A'",
  "UPDATE resources SET metadata_json='{}' WHERE id='res_B'",
  "UPDATE resources SET hash='unverified' WHERE id='res_B'",
  "UPDATE resources SET source_id=NULL WHERE id='res_A'",
  "INSERT INTO __change_log(table_name,record_id,operation) VALUES('resources','res_A','UPDATE')",
])('does not offer a file-only choice when ownership proof fails with %s', sql => {
  const db = offlineReading('week-1');
  db.exec(sql);
  const result = applyDownloadedChangesWithConflictGuard(db, purge('A'), context, {
    policy: 'KeepLatest', deferConflictingOverwrite: true, retainedFiles: new Map([['file_B', retainedReading('B')]]),
  });
  expect(result.conflict.conflicts_saved).toBe(0);
  expect(result.apply.failure_count).toBe(3);
  expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_B', last_page: 3 }]);
  expect(db.pluck('SELECT COUNT(*) FROM resources')).toBe(2);
});

it('does not require historical shards for an unrelated file or a shared file without a pending edit', () => {
  const changes = purge('A');
  const db = revisionDb();
  expect(filePurgeHistoryIndex(db, changes)).toBeUndefined();
  db.exec("INSERT INTO __change_log(table_name,record_id,operation) VALUES('files','file_B','UPDATE')");
  expect(filePurgeHistoryIndex(db, purge('C'))).toBeUndefined();
  expect(filePurgeHistoryIndex(db, [revision('A', digest, 2)])).toBeUndefined();
  expect(filePurgeHistoryIndex(db, changes.map(row => ({...row, hard_delete:false})))).toBeUndefined();
  expect(filePurgeHistoryIndex(db, changes.map(row => ({...row, source_seq:undefined})))).toBeUndefined();
  const index = filePurgeHistoryIndex(db,changes)!;
  index.observe(retainedReading('B'));
  expect(() => index.observe(revision('B', revised, 1))).toThrow();
});

it.each(['A', 'B'])('refreshes a stale decision for %s only after verifying the same owner, file and location', removed => {
  const db = offlineReading('week-1');
  const other = removed === 'A' ? 'B' : 'A';
  const id = 'file_' + removed;
  const apply = applyDownloadedChangesWithConflictGuard(db, purge(removed), context, {
    policy: 'KeepLatest', deferConflictingOverwrite: true,
    retainedFiles: new Map([['file_' + other, retainedReading(other)]]),
  });
  expect(apply.conflict.conflicts_saved).toBe(2);
  const ids = () => listUnresolvedConflictIds(db, 'files', id);
  const expected = ids();
  db.exec("UPDATE files SET last_page=4,bookmarks_json='[4]'");
  expect(() => resolveFilePurge(db, id, 'keep_cloud', expected, 'test')).toThrow('旧决策未执行');
  expect(db.all('SELECT last_page FROM files')).toEqual([{last_page: 4}]);
  expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(1);
  const fresh = ids();
  expect(fresh.length).toBe(2);
  expect(fresh).not.toEqual(expected);
  expect(() => resolveFilePurge(db, id, 'keep_local', expected, 'test')).toThrow();
  db.exec("UPDATE resources SET updated_at=updated_at+10 WHERE id='res_A'");
  expect(() => resolveFilePurge(db, id, 'keep_local', fresh, 'test')).toThrow();
  expect(ids()).toEqual(fresh);
  db.exec("UPDATE resources SET updated_at=updated_at-10 WHERE id='res_A'");
  resolveFilePurge(db, id, 'keep_local', fresh, 'test');
  expect(db.all('SELECT last_page,bookmarks_json FROM files ORDER BY last_page')).toEqual([
    { last_page: 2, bookmarks_json: '[2]' }, { last_page: 4, bookmarks_json: '[4]' },
  ]);
});

it.each(['A', 'B'])('persists the choice before deferring a simultaneous edit of the owner surviving purge %s', removed => {
  const db = offlineReading('week-1');
  const survivor = removed === 'A' ? 'B' : 'A';
  const id = 'file_' + removed;
  const replace = revision(survivor, revised, 2);
  const changes = [replace, ...purge(removed)];
  const history = filePurgeHistoryIndex(db, changes)!;
  history.observe(retainedReading(survivor));
  const waiting = 'E_SYNC_FILE_PURGE_DECISION_REQUIRED';
  expect(() => stageOverlappingFilePurge(db, changes, history, 'test')).toThrow(waiting);
  const expected = listUnresolvedConflictIds(db, 'files', id);
  expect(expected).toHaveLength(2);
  expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(1);
  expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_B', last_page: 3 }]);
  expect(() => checkPendingFilePurges(db, [replace])).toThrow(waiting);
  expect(() => checkPendingFilePurges(db, [revision('C', digest, 1)])).not.toThrow();
  expect(() => checkPendingFilePurges(db, [{ ...replace, table_name: 'resources', record_id: 'res_' + survivor }])).toThrow(waiting);
  expect(() => checkPendingFilePurges(db, [{ ...replace, database_name: 'chat_v2', table_name: 'resources', record_id: 'res_' + survivor }])).not.toThrow();
  expect(() => checkPendingFilePurges(db, [placement()])).toThrow(waiting);
  expect(listUnresolvedConflictIds(db, 'files', id)).toEqual(expected);
  resolveFilePurge(db, id, 'keep_local', expected, 'test');
  expect(() => checkPendingFilePurges(db, changes)).not.toThrow();
  expect(applyDownloadedChanges(db, changes, context).failures).toEqual([]);
  expect(db.pluck('SELECT blob_hash FROM files WHERE id=?', ['file_' + survivor])).toBe(revised);
  expect(db.all('SELECT last_page,blob_hash FROM files WHERE id<>?', ['file_' + survivor])).toEqual([{ last_page: 3, blob_hash: digest }]);
});

it.each([['A', 'B'], ['B', 'A']])('offers one offline edit when %s and %s both purge independently', (first, second) => {
  const db = offlineReading('week-1');
  const changes = [...purge(first), ...purge(second)];
  const history = filePurgeHistoryIndex(db, changes)!;
  for (const owner of ['A', 'B']) history.observe(retainedReading(owner));
  expect(() => stageOverlappingFilePurge(db, changes, history, 'test')).toThrow('E_SYNC_FILE_PURGE_DECISION_REQUIRED');
  const expected = listUnresolvedConflictIds(db, 'files', 'file_B');
  expect(expected).toHaveLength(2);
  expect(listUnresolvedConflictIds(db, 'files', 'file_A')).toEqual([]);
  resolveFilePurge(db, 'file_B', 'keep_local', expected, 'test');
  expect(applyDownloadedChanges(db, changes, context).failures).toEqual([]);
  expect(db.all(`SELECT f.last_page,f.blob_hash,i.folder_id FROM files f JOIN folder_items i ON i.item_id=f.id`))
    .toEqual([{ last_page: 3, blob_hash: digest, folder_id: 'local' }]);
  expect(db.all("SELECT id FROM resources WHERE id IN ('res_A','res_B')")).toEqual([]);
});

it('does not apply the second purge to a newer revision of the other resource', () => {
  const db = offlineReading('week-1');
  const changes = [...purge('A'), ...purge('B')];
  // The fixture's purge is June 1. A resource updated in September is newer.
  db.exec("UPDATE resources SET updated_at=1790000000000 WHERE id='res_A'");
  const history = filePurgeHistoryIndex(db, changes)!;
  for (const owner of ['A', 'B']) history.observe(retainedReading(owner));
  expect(() => stageOverlappingFilePurge(db, changes, history, 'test')).toThrow('E_SYNC_FILE_PURGE_DECISION_REQUIRED');
  const expected = listUnresolvedConflictIds(db, 'files', 'file_B');
  resolveFilePurge(db, 'file_B', 'keep_local', expected, 'test');
  expect(applyDownloadedChanges(db, changes, context).failures).toEqual([]);
  expect(db.all("SELECT id FROM resources WHERE id IN ('res_A','res_B')")).toEqual([{ id: 'res_A' }]);
  expect(listUnresolvedConflictIds(db, 'resources', 'res_A')).toHaveLength(1);
});

it.each(['A', 'B'])('preserves pending purge %s across import, deferred replay and snapshot rollback', removed => {
  const db = offlineReading('week-1');
  const survivor = removed === 'A' ? 'B' : 'A';
  const other = retainedReading(survivor, 3);
  const incoming = { ...other, data: { ...other.data as object, last_page: 7 } };
  snapshotRecordWithData(db, 'old', 'conflict_resolve', 'files', 'file_B', { id: 'file_B', last_page: 9 });
  // A deferred update has an older baseline. Replaying it must not create
  // another pair of choices and consume the deferred update in the process.
  db.exec('UPDATE files SET last_page=1');
  quarantineChange(db, retainedReading('B', 3), new Error('missing attachment'));
  db.exec('UPDATE files SET last_page=3');
  const id = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
  const outcome = applyDownloadedChangesWithConflictGuard(db, purge(removed), context, {
    policy: 'KeepLatest', deferConflictingOverwrite: true, retainedFiles: new Map([['file_' + survivor, retainedReading(survivor)]]),
  });
  expect(outcome.conflict.conflicts_saved).toBe(2);
  const ids = listUnresolvedConflictIds(db, 'files', 'file_' + removed);
  const wait = 'E_SYNC_FILE_PURGE_DECISION_REQUIRED';
  expect(() => applyDownloadedChangesWithConflictGuard(db, [incoming], context, { policy: 'KeepCloud' })).toThrow(wait);
  expect(() => rollbackBatch(db, 'old', null, 'vfs')).toThrow(wait);
  expect(db.all('SELECT batch_id,rolled_back_at FROM __sync_record_history')).toEqual([{ batch_id: 'old', rolled_back_at: null }]);
  expect(replayQuarantinedChanges(db, null, 20, 'test')).toBe(0);
  expect(() => retryQuarantinedChange(db, id, null, 'test')).toThrow(wait);
  expect(db.all('SELECT id,attempts FROM __sync_quarantine')).toEqual([{ id, attempts: 1 }]);
  const unrelated = { ...revision('C', revised, 1), table_name: 'folders', record_id: 'folder_C',
    data: { id: 'folder_C', parent_id: null, deleted_at: null } };
  expect(applyDownloadedChangesWithConflictGuard(db, [unrelated], context, { policy: 'KeepCloud' }).apply.success_count).toBe(1);
  expect(db.pluck("SELECT id FROM folders WHERE id='folder_C'")).toBe('folder_C');
  expect(db.all('SELECT last_page,bookmarks_json FROM files')).toEqual([{ last_page: 3, bookmarks_json: '[3]' }]);
  expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  expect(listUnresolvedConflictIds(db, 'files', 'file_' + removed)).toEqual(ids);
  resolveFilePurge(db, 'file_' + removed, 'keep_local', ids, 'test');
  expect(db.pluck('SELECT last_page FROM files WHERE id<>?', ['file_' + survivor])).toBe(3);
});

it.each([
  ['A', 'simultaneous'], ['B', 'simultaneous'], ['A', 'later'], ['B', 'later'],
])('keeps a third confirmed owner separate from purge %s when its identical reading data arrives %s', (removed, when) => {
  const db = offlineReading('week-1');
  db.run("INSERT INTO resources(id,source_table,source_id,hash) VALUES ('res_C','files','file_C',?)",
    [availableNoteResourceHash(db, 'res_C', 'res_C', digest)]);
  const survivor = removed === 'A' ? 'B' : 'A';
  const file = revision('C', digest, 1);
  const item = placement('week-2');
  const third: EngineChange[] = [
    { ...file, data: { ...file.data as object, last_page: 3, bookmarks_json: '[3]', file_name: 'Lecture.csv' } },
    { ...item, record_id: 'fi_C', data: { ...item.data as object, id: 'fi_C', item_id: 'file_C' } },
  ];
  const first = [...purge(removed), ...(when === 'simultaneous' ? third : [])];
  const history = filePurgeHistoryIndex(db, first)!;
  history.observe(retainedReading(survivor));
  expect(() => stageOverlappingFilePurge(db, first, history, 'test')).not.toThrow();
  const options = { policy: 'KeepLatest' as const, deferConflictingOverwrite: true, retainedFiles: history.files };
  expect(applyDownloadedChangesWithConflictGuard(db, first, context, options).apply.failures).toEqual([]);
  const ids = listUnresolvedConflictIds(db, 'files', 'file_' + removed);
  expect(ids).toHaveLength(2);
  expect(applyDownloadedChangesWithConflictGuard(db, third, context, options).apply.failures).toEqual([]);
  expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  resolveFilePurge(db, 'file_' + removed, 'keep_cloud', ids, 'test');
  expect(db.all(`SELECT f.id,f.file_name,f.resource_id,f.last_page,i.folder_id FROM files f
    JOIN folder_items i ON i.item_id=f.id WHERE i.deleted_at IS NULL ORDER BY f.id`)).toEqual([
    { id: 'file_' + survivor, file_name: survivor + '.csv', resource_id: 'res_' + survivor, last_page: 2,
      folder_id: survivor === 'A' ? 'week-1' : 'local' },
    { id: 'file_C', file_name: 'Lecture.csv', resource_id: 'res_C', last_page: 3, folder_id: 'week-2' },
  ]);
});

it('keeps the original choice accessible when the third file has no trusted owner', () => {
  const db = offlineReading('week-1');
  db.exec("INSERT INTO resources(id,source_table,source_id) VALUES ('res_C','files',NULL)");
  const changes = [...purge('B'), revision('C', digest, 1)];
  const history = filePurgeHistoryIndex(db, changes)!;
  history.observe(retainedReading('A'));
  const wait = 'E_SYNC_FILE_PURGE_DECISION_REQUIRED';
  expect(() => stageOverlappingFilePurge(db, changes, history, 'test')).toThrow(wait);
  const ids = listUnresolvedConflictIds(db, 'files', 'file_B');
  expect(ids).toHaveLength(2);
  expect(() => applyDownloadedChangesWithConflictGuard(db, [revision('C', digest, 1)], context, { policy: 'KeepCloud' })).toThrow(wait);
  expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_B', last_page: 3 }]);
  resolveFilePurge(db, 'file_B', 'keep_local', ids, 'test');
  expect(db.pluck("SELECT last_page FROM files WHERE id='file_A'")).toBe(2);
  expect(db.pluck("SELECT last_page FROM files WHERE id<>'file_A'")).toBe(3);
});

function legacyReadingFixture() {
  const db = readingDb();
  db.exec(`ALTER TABLE resources ADD COLUMN type TEXT DEFAULT 'file';
    ALTER TABLE resources ADD COLUMN hash TEXT DEFAULT '${digest}';
    CREATE TABLE folders(id TEXT PRIMARY KEY,deleted_at TEXT);
    CREATE TABLE folder_items(id TEXT PRIMARY KEY,item_id TEXT,item_type TEXT,folder_id TEXT,deleted_at TEXT);
    CREATE UNIQUE INDEX active_item ON folder_items(folder_id,item_type,item_id) WHERE deleted_at IS NULL;
    INSERT INTO folders VALUES ('course_A',NULL), ('course_B',NULL);
    INSERT INTO folder_items VALUES ('fi_A','file_A','file','course_A',NULL)`);
  expect(applyDownloadedChanges(db, [reading('A', 1, { last_page: 2 })], context).failures).toEqual([]);
  const file = reading('B', 1, { last_page: 3 });
  const resource: EngineChange = { ...file, table_name: 'resources', record_id: 'res_B',
    data: { id: 'res_B', type: 'file', hash: digest, source_id: null, source_table: 'files', deleted_at: null } };
  const link: EngineChange = { ...file, table_name: 'folder_items', record_id: 'fi_B',
    data: { id: 'fi_B', item_id: 'file_B', item_type: 'file', folder_id: 'course_B', deleted_at: null } };
  return { db, resource, file, link };
}

it.each(['cached', 'incoming'])('preserves each progress value without filling a missing %s owner field', side => {
  const { db, resource, file, link } = legacyReadingFixture();
  if (side === 'cached') db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  const incoming = side === 'cached' ? [file, link] : [resource, file, link];
  expect(applyDownloadedChangesWithConflictGuard(db, incoming, context, { policy: 'KeepLatest' }).apply.failures).toEqual([]);
  expect(db.all('SELECT id,last_page,resource_id,file_name FROM files ORDER BY id')).toEqual([
    { id: 'file_A', last_page: 2, resource_id: 'res_A', file_name: 'A.csv' },
    { id: 'file_B', last_page: 3, resource_id: 'res_B', file_name: 'B.csv' },
  ]);
  expect(db.pluck('SELECT source_id FROM resources WHERE id=?', [side === 'cached' ? 'res_A' : 'res_B'])).toBeNull();
});

it.each([
  "UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_A'",
  "UPDATE folder_items SET deleted_at='2026-05-12' WHERE id='fi_A'",
  "UPDATE files SET deleted_at='2026-05-12',status='deleted' WHERE id='file_A'",
  "UPDATE resources SET hash='mismatch' WHERE id='res_A'",
  "INSERT INTO files(id,resource_id) VALUES('file_extra','res_A')",
  "INSERT INTO folder_items VALUES('fi_extra','file_A','file','course_B',NULL)",
])('does not trust an ambiguous or deleted legacy placement (%s)', setup => {
  const { db, file } = legacyReadingFixture();
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  db.exec(setup);
  expect(() => projectDownloadFiles(db, [file])).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
  expect(db.pluck("SELECT last_page FROM files WHERE id='file_A'")).toBe(2);
});

it.each(['missing link', 'different writer', 'different sequence', 'deleted folder', 'deleted link', 'different hash',
  'purged link', 'deleted incoming folder', 'deleted resource'])(
  'requires the whole legacy import from one publisher (%s)', failure => {
    const { db, file, link, resource } = legacyReadingFixture();
    if (failure === 'different writer') link.source_device_id = 'another';
    if (failure === 'different sequence') resource.source_seq = 2;
    if (failure === 'deleted folder') db.exec("UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_B'");
    if (failure === 'deleted link') link.data = { ...link.data as object, deleted_at: now };
    if (failure === 'different hash') resource.data = { ...resource.data as object, hash: revised };
    if (failure === 'deleted resource') resource.data = { ...resource.data as object, deleted_at: now };
    const changes = failure === 'missing link' ? [file, resource] : [file, resource, link];
    if (failure === 'purged link') changes.push({ ...link, operation: 'Delete', hard_delete: true, data: null });
    if (failure === 'deleted incoming folder') changes.push({ ...link, table_name: 'folders', record_id: 'course_B',
      data: { id: 'course_B', deleted_at: now } });
    expect(() => projectDownloadFiles(db, changes)).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
    expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_A', last_page: 2 }]);
  });

it('matches an identical legacy resource replay only while another file occupies the raw key', () => {
  const { db, resource } = legacyReadingFixture();
  db.exec(`ALTER TABLE resources ADD COLUMN data TEXT DEFAULT 'chapter';
    ALTER TABLE resources ADD COLUMN metadata_json TEXT;
    ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT 1790000000000`);
  const scoped = availableNoteResourceHash(db, 'res_B', 'res_B', digest);
  db.run("UPDATE resources SET source_id=NULL,hash=? WHERE id='res_B'", [scoped]);
  const replay = (fields: Record<string, string | number> = {}) => remapChangeWithAliases(db, {
    ...resource, operation: 'Update', data: { ...resource.data as object, data: 'chapter', updated_at: 1790000000000,
      metadata_json: null, ...fields },
  }, 'id', new Map()).data;
  expect(replay()).toMatchObject({ hash: scoped, source_id: null });
  expect(replay({ data: 'other chapter' })).toMatchObject({ hash: digest });
  expect(replay({ metadata_json: '{"extra":{"highlights":[{"page":3}]}}' })).toMatchObject({ hash: digest });
  expect(replay({ updated_at: 1790000000001 })).toMatchObject({ hash: digest });
  expect(replay({ source_id: 'file_A' })).toMatchObject({ hash: digest });
  db.exec("UPDATE resources SET deleted_at='2026-05-12' WHERE id='res_A'");
  expect(replay()).toMatchObject({ hash: digest });
  db.exec("UPDATE resources SET hash='different',deleted_at=NULL WHERE id='res_A'");
  expect(replay()).toMatchObject({ hash: digest });
});

it.each([true, false])('recognizes a legacy import together with a later reader update (update first: %s)', updateFirst => {
  const { db, file, resource, link } = legacyReadingFixture();
  const scoped = availableNoteResourceHash(db, 'res_B', 'res_B', digest);
  const changed: EngineChange[] = [
    { ...file, operation: 'Update', source_device_id: 'reader', data: {
      ...file.data as object, sha256: digest + '_copy_file_B', last_page: 5 } },
    { ...resource, source_device_id: 'reader', data: { ...resource.data as object, hash: scoped } },
  ];
  const original = [file, resource, link];
  const incoming = updateFirst ? [...changed, ...original] : [...original, ...changed];
  const projected = projectDownloadFiles(db, incoming);
  expect(projected.filter(row => row.table_name === 'files')).toHaveLength(2);
  for (const row of projected.filter(entry => entry.table_name === 'files')) {
    expect(row.data).toMatchObject({ sha256: digest + '_copy_file_B', resource_id: 'res_B' });
  }
  changed[1]!.source_device_id = 'unrelated';
  expect(() => projectDownloadFiles(db, incoming)).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
});

it('uses a valid local primary placement when the original device receives only a progress update', () => {
  const { db, file, link } = legacyReadingFixture();
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  const updated = reading('A', 2, { last_page: 5, sha256: digest + '_copy_file_A' });
  const resource: EngineChange = { ...updated, table_name: 'resources', record_id: 'res_A',
    data: { id: 'res_A', source_id: null, source_table: 'files', type: 'file', deleted_at: null,
      hash: availableNoteResourceHash(db, 'res_A', 'res_A', digest) } };
  const incoming = [file, link, updated, resource];
  expect(projectDownloadFiles(db, incoming)[0]!.data).toMatchObject({ sha256: digest + '_copy_file_B' });
  expect(() => projectDownloadFiles(db, [...incoming, { ...link, record_id: 'fi_A', operation: 'Delete', data: null }]))
    .toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
  expect(() => projectDownloadFiles(db, [...incoming, { ...link, table_name: 'folders', record_id: 'course_A',
    operation: 'Delete', data: null }])).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
});

it.each([true, false])('keeps the original key when a later update carries a peer copy key (first update: %s)', firstUpdate => {
  const db = readingDb();
  const original = reading('A', 1, { last_page: 3 });
  const peer = reading('A', 2, { last_page: 5, sha256: digest + '_copy_file_A' });
  peer.source_device_id = 'reader';
  const other = reading('B', 1, { last_page: 2 });
  const result = projectDownloadFiles(db, firstUpdate ? [peer, original, other] : [original, other, peer]);
  const rows = result.filter(row => row.record_id === 'file_A');
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row.data).toMatchObject({ sha256: digest });
  expect(result.find(row => row.record_id === 'file_B')!.data).toMatchObject({ sha256: digest + '_copy_file_B' });
  expect(projectDownloadFiles(db, [peer])[0]!.data).toMatchObject({ sha256: digest + '_copy_file_A' });
});

function modernReplayWithLegacyPeer() {
  const { db, file, link, resource } = legacyReadingFixture();
  db.exec(`ALTER TABLE resources ADD COLUMN data TEXT DEFAULT 'chapter';
    ALTER TABLE resources ADD COLUMN metadata_json TEXT;
    ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT 1790000000000`);
  const scopedA = availableNoteResourceHash(db, 'res_A', 'res_A', digest);
  const scopedB = availableNoteResourceHash(db, 'res_B', 'res_B', digest);
  db.run("UPDATE resources SET hash=? WHERE id='res_A'", [scopedA]);
  const incoming: EngineChange = { ...resource, operation: 'Update', data: { ...resource.data as object,
    source_id: 'file_B', data: 'chapter', updated_at: 1790000000000, metadata_json: null, hash: scopedB } };
  return { db, file, link, incoming, scopedB };
}

it.each([
  "UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_A'",
  "UPDATE folder_items SET deleted_at='2026-05-12' WHERE id='fi_A'",
  "UPDATE files SET deleted_at='2026-05-12',status='deleted' WHERE id='file_A'",
  "UPDATE resources SET hash='mismatch' WHERE id='res_A'",
  "INSERT INTO files(id,resource_id) VALUES('file_extra','res_A')",
  "INSERT INTO folder_items VALUES('fi_extra','file_A','file','course_B',NULL)",
])('recognizes a modern resource resent beside an independent live legacy copy until %s', invalid => {
  const { db, file, link, incoming, scopedB } = modernReplayWithLegacyPeer();
  expect(applyDownloadedChanges(db, [file, link], context).failures).toEqual([]);
  db.exec(`UPDATE resources SET source_id=NULL WHERE id='res_A';
    UPDATE files SET sha256=blob_hash||'_copy_'||id WHERE id='file_A';
    UPDATE files SET sha256=blob_hash WHERE id='file_B'`);
  const replay = (fields: Record<string, string | number> = {}) => remapChangeWithAliases(db,
    { ...incoming, data: { ...incoming.data as object, ...fields } }, 'id', new Map()).data;
  expect(replay()).toMatchObject({ hash: digest });
  expect(replay({ data: 'new chapter' })).toMatchObject({ hash: scopedB });
  expect(replay({ updated_at: 1790000000001 })).toMatchObject({ hash: scopedB });
  db.exec(invalid);
  expect(replay()).toMatchObject({ hash: scopedB });
});

it.each(['dependency', 'published edit', 'different sequence', 'new highlights', 'new content', 'new creation'])(
  'recognizes a resent resource with its pre-upload clock only beside the matching file (%s)', scenario => {
    const { db, file, link, incoming } = modernReplayWithLegacyPeer();
    expect(applyDownloadedChanges(db, [file, link], context).failures).toEqual([]);
    db.exec(`ALTER TABLE resources ADD COLUMN created_at INTEGER DEFAULT 1789999999990;
      ALTER TABLE resources ADD COLUMN ref_count INTEGER DEFAULT 2;`);
    const next = reading('B', 2, { last_page: 6 });
    const resend: EngineChange = {
      ...incoming, source_seq: scenario === 'different sequence' ? 1 : 2,
      operation: 'Insert', change_log_id: scenario === 'published edit' ? 12 : null,
      data: { ...incoming.data as object, data: scenario === 'new content' ? 'chapter 2' : 'chapter',
        metadata_json: scenario === 'new highlights' ? '{"extra":{"highlights":[{"page":5}]}}' : null,
        created_at: scenario === 'new creation' ? 1789999999970 : 1789999999990, updated_at: 1789999999990, ref_count: 1 },
    };
    const result = applyDownloadedChangesWithConflictGuard(db, [next, resend], context,
      { policy: 'KeepLatest', deferConflictingOverwrite: true });
    expect(result.apply.failures).toEqual([]);
    expect(db.pluck("SELECT last_page FROM files WHERE id='file_B'")).toBe(6);
    expect(db.get("SELECT hash, updated_at FROM resources WHERE id='res_B'")).toEqual({ hash: digest, updated_at: 1790000000000 });
    expect(listUnresolvedConflictIds(db, 'resources', 'res_B')).toHaveLength(scenario === 'dependency' ? 0 : 1);
  });

it.each(['same shard', 'different writer', 'different sequence', 'different blob', 'changed annotation'])(
  'checks fresh resource replay before file dependencies are inserted (%s)', scenario => {
    const { db, file, link, incoming } = modernReplayWithLegacyPeer();
    if (scenario === 'different writer') incoming.source_device_id = 'unrelated';
    if (scenario === 'different sequence') incoming.source_seq = 2;
    if (scenario === 'different blob') file.data = { ...file.data as object, blob_hash: revised, sha256: revised };
    if (scenario === 'changed annotation') incoming.data = { ...incoming.data as object, metadata_json: '{"extra":{"highlights":[{"comment":"new"}]}}' };
    const result = applyDownloadedChangesWithConflictGuard(db, [file, link, incoming], context,
      { policy: 'KeepLatest', deferConflictingOverwrite: true });
    expect(result.apply.failures).toEqual([]);
    expect(result.conflict.conflicts_saved).toBe(scenario === 'same shard' ? 0 : 2);
    expect(db.pluck("SELECT hash FROM resources WHERE id='res_B'")).toBe(digest);
  });

it.each(['verified', 'different writer', 'deleted folder', 'different hash', 'changed content'])(
  'checks a legacy reader resend before the first file is applied (%s)', scenario => {
    const { db, file, resource, link } = legacyReadingFixture();
    db.exec(`ALTER TABLE resources ADD COLUMN data TEXT DEFAULT 'chapter';
      ALTER TABLE resources ADD COLUMN metadata_json TEXT;
      ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT 1790000000000;
      ALTER TABLE resources ADD COLUMN ref_count INTEGER DEFAULT 0;
      UPDATE resources SET source_id=NULL WHERE id='res_B'`);
    db.run("UPDATE resources SET hash=? WHERE id='res_A'", [availableNoteResourceHash(db, 'res_A', 'res_A', digest)]);
    const incoming: EngineChange = { ...resource, data: { ...resource.data as object,
      data: 'chapter', metadata_json: null, updated_at: 1790000000000, ref_count: 1 } };
    const repeat: EngineChange = { ...incoming, operation: 'Update', source_device_id: 'reader', data: {
      ...incoming.data as object, hash: availableNoteResourceHash(db, 'res_B', 'res_B', digest) } };
    const updated = reading('B', 2, { last_page: 5, sha256: digest + '_copy_file_B' });
    updated.source_device_id = 'reader';
    updated.source_seq = repeat.source_seq;
    if (scenario === 'different writer') repeat.source_device_id = 'unrelated';
    if (scenario === 'deleted folder') db.exec("UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_B'");
    if (scenario === 'different hash') repeat.data = { ...repeat.data as object, hash: revised };
    if (scenario === 'changed content') repeat.data = { ...repeat.data as object, data: 'chapter 2' };
    const apply = () => applyDownloadedChangesWithConflictGuard(db, [incoming, file, link, repeat, updated], context,
      { policy: 'KeepLatest', deferConflictingOverwrite: true });
    if (scenario === 'verified' || scenario === 'changed content') {
      const result = apply();
      expect(result.apply.failures).toEqual([]);
      expect(db.pluck("SELECT last_page FROM files WHERE id='file_B'")).toBe(5);
      expect(result.conflict.conflicts_saved).toBe(scenario === 'verified' ? 0 : 2);
    } else {
      expect(apply).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
    }
    expect(db.all("SELECT source_id,hash,data FROM resources WHERE id='res_B'"))
      .toEqual([{ source_id: null, hash: digest, data: 'chapter' }]);
  });

it.each(['published', 'published null owner', 'offline', 'same folder', 'missing link', 'unrelated link', 'deleted parent'])(
  'preserves both independent original IDs even with identical pages and bookmarks (%s)', mode => {
    const { db, resource, file, link } = legacyReadingFixture();
    file.data = { ...file.data as object, last_page: 2, file_name: 'A.csv' };
    if (mode !== 'published null owner') resource.data = { ...resource.data as object, source_id: 'file_B' };
    if (mode === 'same folder') link.data = { ...link.data as object, folder_id: 'course_A' };
    if (mode === 'unrelated link') link.data = { ...link.data as object, item_id: 'file_A' };
    if (mode === 'deleted parent') db.exec("UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_B'");
    const changes = mode === 'missing link' ? [resource, file] : [resource, file, link];
    if (mode === 'offline') for (const change of changes) {
      delete change.source_device_id;
      delete change.source_seq;
    }
    const primary = !['missing link', 'unrelated link', 'deleted parent'].includes(mode);
    const row = projectDownloadFiles(db, changes).find(entry => entry.table_name === 'files')!;
    expect(row.data).toMatchObject({ sha256: primary ? digest + '_copy_file_B' : digest });
    if (!primary) return;
    expect(applyDownloadedChanges(db, changes, context).failures).toEqual([]);
    expect(applyDownloadedChanges(db, changes, context).failures).toEqual([]);
    const advanced = reading('B', 2, { last_page: 6 });
    expect(applyDownloadedChanges(db, [advanced], context).failures).toEqual([]);
    expect(db.all('SELECT id,resource_id,last_page FROM files ORDER BY id')).toEqual([
      { id: 'file_A', resource_id: 'res_A', last_page: 2 },
      { id: 'file_B', resource_id: 'res_B', last_page: 6 },
    ]);
    expect(db.all('SELECT id,item_id FROM folder_items ORDER BY id')).toEqual([
      { id: 'fi_A', item_id: 'file_A' }, { id: 'fi_B', item_id: 'file_B' },
    ]);
  });

it.each(['A', 'B'])('keeps both imported records on a cold download when %s is read first', first => {
  const db = readingDb();
  db.exec(`ALTER TABLE resources ADD COLUMN type TEXT DEFAULT 'file';
    ALTER TABLE resources ADD COLUMN hash TEXT DEFAULT '${digest}';
    CREATE TABLE folders(id TEXT PRIMARY KEY,deleted_at TEXT);
    CREATE TABLE folder_items(id TEXT PRIMARY KEY,item_id TEXT,item_type TEXT,folder_id TEXT,deleted_at TEXT);
    INSERT INTO folders VALUES ('course_A',NULL), ('course_B',NULL)`);
  const imported = (owner: string): EngineChange[] => {
    const file = reading(owner, 1, { last_page: 2, file_name: 'lecture.csv' });
    return [file, { ...file, table_name: 'resources', record_id: 'res_' + owner,
      data: { id: 'res_' + owner, type: 'file', hash: digest, source_table: 'files', source_id: file.record_id, deleted_at: null } },
    { ...file, table_name: 'folder_items', record_id: 'fi_' + owner, data: { id: 'fi_' + owner, item_type: 'file',
      item_id: file.record_id, folder_id: 'course_' + owner, deleted_at: null } }];
  };
  const a = imported('A');
  const b = [...imported('B'), reading('B', 2, { last_page: 6, file_name: 'lecture.csv' })];
  const rows = projectDownloadFiles(db, first === 'A' ? [...a, ...b] : [...b, ...a]);
  for (const row of rows.filter(r => r.table_name === 'files')) {
    expect(row.data).toMatchObject({ sha256: row.record_id === 'file_' + first ? digest : digest + '_copy_' + row.record_id });
  }
});

function mergedReader(visible: string) {
  const db = revisionDb();
  db.exec(`ALTER TABLE files ADD COLUMN last_page INTEGER DEFAULT 2;
    ALTER TABLE files ADD COLUMN bookmarks_json TEXT DEFAULT '[]';
    ALTER TABLE files ADD COLUMN tags_json TEXT DEFAULT '[]';
    ALTER TABLE files ADD COLUMN is_favorite INTEGER DEFAULT 0`);
  expect(applyDownloadedChanges(db, [placement()], context).failures).toEqual([]);
  db.exec("UPDATE __sync_conflicts SET resolved_at='2026-06-01'");
  db.run('UPDATE files SET resource_id=?', ['res_' + visible]);
  return db;
}

it.each([['A', 'A'], ['A', 'B'], ['B', 'A'], ['B', 'B']])(
  'separates pre-upgrade merged readers when visible resource %s is followed by a progress update to %s', (visible, advanced) => {
    const db = mergedReader(visible);
    const change = reading(advanced, 2, { last_page: 6 });
    expect(applyDownloadedChanges(db, [change], context).failures).toEqual([]);
    expect(db.all('SELECT id,resource_id,last_page FROM files ORDER BY id')).toEqual([
      { id: 'file_A', resource_id: 'res_A', last_page: advanced === 'A' ? 6 : 2 },
      { id: 'file_B', resource_id: 'res_B', last_page: advanced === 'B' ? 6 : 2 },
    ]);
    expect(db.all('SELECT id,item_id FROM folder_items WHERE deleted_at IS NULL ORDER BY id')).toEqual([
      { id: 'fi_A', item_id: 'file_A' }, { id: 'fi_B', item_id: 'file_B' },
    ]);
  });

it('does not apply a new progress value to an ambiguous pre-upgrade owner', () => {
  const db = mergedReader('A');
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  expect(() => projectDownloadFiles(db, [reading('A', 2, { last_page: 6 })])).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
  expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_B', last_page: 2 }]);
});

it.each(['same shard', 'second shard', 'reader update', 'missing sequence', 'missing placement',
  'mismatched owner', 'mismatched bytes', 'null source', 'deleted link', 'other database'])(
  'retains proof of a complete first import through download deduplication (%s)', scenario => {
    const { resource, file, link } = legacyReadingFixture();
    if (scenario !== 'null source') resource.data = { ...resource.data as object,
      source_id: scenario === 'mismatched owner' ? 'file_A' : 'file_B' };
    if (scenario === 'mismatched bytes') resource.data = { ...resource.data as object, hash: revised };
    if (scenario === 'deleted link') link.data = { ...link.data as object, deleted_at: now };
    const original = scenario === 'missing placement' ? [resource, file] : [resource, file, link];
    if (scenario === 'other database') for (const row of original) row.database_name = 'chat_v2';
    if (scenario === 'missing sequence') for (const row of original) delete row.source_seq;
    const repeat = (seq: number): EngineChange[] => [resource, file].map(row => ({ ...row, source_seq: seq }));
    const later = scenario === 'reader update' ? [{ ...resource, source_seq: 2 }, reading('B', 2, { last_page: 6 })]
      : [...repeat(scenario === 'same shard' ? 1 : 2), ...repeat(scenario === 'same shard' ? 1 : 3)];
    if (scenario === 'missing sequence') for (const row of later) delete row.source_seq;
    const kept = dedupeDownloadedChanges([...original, ...later]);
    const proof = ['second shard', 'reader update', 'null source'].includes(scenario);
    for (const table of ['resources', 'files']) {
      const rows = kept.filter(row => row.table_name === table);
      expect(rows).toHaveLength(proof ? 2 : 1);
      if (proof) expect(rows[0]?.source_seq).toBe(1);
      expect(rows.at(-1)?.source_seq).toBe(later.at(-1)?.source_seq);
    }
  });

it('does not reopen a pre-upgrade shared placement on unchanged first-publication replays', () => {
  const db = mergedReader('A');
  const rows = ['A', 'B'].flatMap((owner): EngineChange[] => {
    const file = reading(owner, 1, { last_page: 2 });
    return [file,
      { ...file, table_name: 'resources', record_id: 'res_' + owner,
        data: { id: 'res_' + owner, type: 'file', hash: digest, source_id: file.record_id, source_table: 'files', deleted_at: null } },
      { ...file, table_name: 'folder_items', record_id: 'fi_' + owner, data: { id: 'fi_' + owner,
        item_id: file.record_id, item_type: 'file', folder_id: owner === 'A' ? 'week-1' : 'local', deleted_at: null } }];
  });
  const replay = projectDownloadFiles(db, rows);
  for (const file of replay.filter(row => row.table_name === 'files')) expect(file.data).toMatchObject({ sha256: digest });
});

it.each(['complete', 'reverse', 'missing link deletion', 'missing resource deletion', 'split purge', 'other writer', 'soft deletion',
  'restored later', 'changed owner', 'local resource', 'missing sequence'])(
  'separates complete and incomplete old import/purge histories (%s)', scenario => {
    const { db, resource, file, link } = legacyReadingFixture();
    if (scenario !== 'local resource') {
      db.exec("UPDATE resources SET id='res_other',source_id='file_other',hash='other' WHERE id='res_B'");
    }
    const deletes = purge('B');
    if (scenario === 'missing link deletion') deletes.shift();
    if (scenario === 'missing resource deletion') deletes.pop();
    if (scenario === 'split purge') deletes[0]!.source_seq = 3;
    if (scenario === 'other writer') for (const row of deletes) row.source_device_id = 'different';
    if (scenario === 'soft deletion') deletes[0]!.hard_delete = false;
    if (scenario === 'missing sequence') delete deletes[0]!.source_seq;
    const rows = [file, resource, link, ...deletes];
    if (scenario === 'restored later') rows.push(reading('B', 3, { last_page: 11 }));
    if (scenario === 'changed owner') rows.push({ ...file, data: { ...file.data as object, resource_id: 'res_other' } });
    if (scenario === 'reverse') rows.reverse();
    if (scenario === 'complete' || scenario === 'reverse') {
      const prepared = projectDownloadFiles(db, rows);
      expect(prepared.find(row => row.table_name === 'files' && row.operation !== 'Delete')?.data)
        .toMatchObject({ id: 'file_B', resource_id: 'res_B', sha256: digest + '_copy_file_B' });
      expect(applyDownloadedChanges(db, rows, context).failures).toEqual([]);
      expect(db.pluck("SELECT COUNT(*) FROM resources WHERE id='res_B'")).toBe(0);
      expect(db.pluck("SELECT COUNT(*) FROM folder_items WHERE id='fi_B'")).toBe(0);
    } else {
      expect(() => projectDownloadFiles(db, rows)).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
    }
    expect(db.all('SELECT id,resource_id,last_page FROM files')).toEqual([{ id: 'file_A', resource_id: 'res_A', last_page: 2 }]);
  });

it.each([
  "UPDATE folders SET deleted_at='2026-05-12' WHERE id='course_B'",
  "UPDATE folder_items SET deleted_at='2026-05-12' WHERE id='fi_B'",
  "UPDATE files SET deleted_at='2026-05-12',status='deleted' WHERE id='file_B'",
  "UPDATE files SET blob_hash='other' WHERE id='file_B'",
  "INSERT INTO files(id,resource_id) VALUES('another','res_B')",
  "INSERT INTO folder_items VALUES('another','file_B','file','course_A',NULL)",
])('recognizes an unchanged retained legacy reader after a purge until %s', invalidate => {
  const { db, resource, file, link } = legacyReadingFixture();
  expect(applyDownloadedChanges(db, [resource, file, link], context).failures).toEqual([]);
  const scoped = availableNoteResourceHash(db, 'res_B', 'res_B', digest);
  expect(db.pluck("SELECT hash FROM resources WHERE id='res_B'")).toBe(scoped);
  expect(applyDownloadedChanges(db, purge('A'), context).failures).toEqual([]);
  expect(db.pluck('SELECT COUNT(*) FROM resources WHERE hash=?', [digest])).toBe(0);
  db.exec(`ALTER TABLE resources ADD COLUMN data TEXT DEFAULT 'chapter';
    ALTER TABLE resources ADD COLUMN metadata_json TEXT;
    ALTER TABLE resources ADD COLUMN updated_at INTEGER DEFAULT 1790000000000`);
  const incoming = (fields: Record<string, string | number> = {}) => remapChangeWithAliases(db, {
    ...resource, data: { ...resource.data as object, data: 'chapter', metadata_json: null,
      updated_at: 1790000000000, ...fields },
  }, 'id', new Map()).data;
  expect(incoming()).toMatchObject({ hash: scoped, source_id: null });
  expect(incoming({ data: 'new' })).toMatchObject({ hash: digest });
  expect(incoming({ updated_at: 1790000000001 })).toMatchObject({ hash: digest });
  db.exec(invalidate);
  expect(incoming()).toMatchObject({ hash: digest });
});

it('does not infer a legacy primary from a live file carrying an unresolved alias to a missing target', () => {
  const { db, file } = legacyReadingFixture();
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  persistIdAlias(db, 'files', 'file_A', 'missing');
  expect(() => projectDownloadFiles(db, [file])).toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
  expect(db.pluck("SELECT last_page FROM files WHERE id='file_A'")).toBe(2);
});

function orphanedFileAlias() {
  const { db } = legacyReadingFixture();
  db.exec("UPDATE resources SET source_id=NULL WHERE id='res_A'");
  persistIdAlias(db, 'files', 'file_A', 'file_unavailable');
  return db;
}

it.each(['replace bytes', 'delete all', 'delete file', 'delete resource', 'delete placement', 'move', 'redirect'])(
  'stops ambiguous changes before breaking a live original with a missing alias target (%s)', scenario => {
    const db = orphanedFileAlias();
    const deletion = purge('A');
    const move: EngineChange = { ...reading('A', 2, {}), table_name: 'folder_items', record_id: 'fi_A',
      data: { id: 'fi_A', item_id: scenario === 'redirect' ? 'file_B' : 'file_A', item_type: 'file', folder_id: 'course_B', deleted_at: null } };
    const changes = scenario === 'replace bytes' ? [revision('A', revised, 2)]
      : scenario === 'delete all' ? deletion : scenario === 'delete file' ? [deletion[1]!]
      : scenario === 'delete resource' ? [deletion[2]!] : scenario === 'delete placement' ? [deletion[0]!] : [move];
    expect(() => applyDownloadedChangesWithConflictGuard(db, changes, context, { policy: 'KeepLatest' }))
      .toThrow('E_SYNC_FILE_HISTORY_REQUIRED');
    expect(db.all('SELECT id,last_page,blob_hash FROM files')).toEqual([{ id: 'file_A', last_page: 2, blob_hash: digest }]);
    expect(db.all('SELECT id,item_id,folder_id FROM folder_items'))
      .toEqual([{ id: 'fi_A', item_id: 'file_A', folder_id: 'course_A' }]);
    expect(db.pluck("SELECT hash FROM resources WHERE id='res_A'")).toBe(digest);
    expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE remote_id='file_A'")).toBe('file_unavailable');
  });

it('keeps exact reading updates and unrelated transfers working when a stale file alias has no target', () => {
  const db = orphanedFileAlias();
  const unrelated: EngineChange = { ...reading('A', 2, {}), table_name: 'folders', record_id: 'course_C',
    data: { id: 'course_C', deleted_at: null } };
  const changes = [unrelated, reading('A', 2, { last_page: 9 })];
  expect(applyDownloadedChangesWithConflictGuard(db, changes, context, { policy: 'KeepLatest' }).apply.failures).toEqual([]);
  expect(db.all('SELECT id,last_page FROM files')).toEqual([{ id: 'file_A', last_page: 9 }]);
  expect(db.pluck("SELECT id FROM folders WHERE id='course_C'")).toBe('course_C');
});

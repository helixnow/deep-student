import { describe, expect, it } from 'vitest';
import { openTestDatabase } from './test-db.ts';
import { applyDownloadedChanges, applyDownloadedChangesWithConflictGuard, changesAffectRefCounts, recomputeBlobRefCounts } from '../repository/apply.ts';
import { referencedBlobHashes, trashOnlyBlobHashes } from '../repository/blob-file-refs.ts';
import { includeNoteDependencies, recordsSemanticallyEqualForSync } from '../repository/record-data.ts';
import type { EngineChange } from '../src/change-payload.ts';

const hash = 'a'.repeat(64);
const unused = 'b'.repeat(64);
const answer = JSON.stringify({ type: 'image_answer', images: [{ id: 'att_old', hash }] });
const table = 'CREATE TABLE blobs(hash TEXT PRIMARY KEY, ref_count INTEGER NOT NULL DEFAULT 0)';
const ctx = { deviceId: 'local', idColumnMap: new Map([['blobs', 'hash']]) };

function change(table_name: string, record_id: string, data: EngineChange['data'], day: number): EngineChange {
  return { table_name, record_id, data, changed_at: `2026-01-0${day}T09:00:00Z`, database_name: 'vfs',
    operation: data === null ? 'Delete' : 'Insert', hard_delete: data === null,
    change_log_id: null, suppress_change_log: true, source_device_id: data === null ? 'a' : 'b', source_seq: 1 };
}

describe('shared attachments after offline edits', () => {
  it('allows independent creation times for identical preview blobs without hiding a data conflict', () => {
    const db = openTestDatabase();
    try {
      db.exec(`CREATE TABLE blobs(hash TEXT PRIMARY KEY, relative_path TEXT, mime_type TEXT, size INTEGER, created_at INTEGER, ref_count INTEGER);
        CREATE TABLE __change_log(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, operation TEXT, changed_at TEXT, sync_version INTEGER);`);
      const local = { hash, relative_path: 'aa/' + hash + '.jpg', mime_type: 'image/jpeg', size: 3436, created_at: 1797711964802, ref_count: 0 };
      db.run('INSERT INTO blobs VALUES(?1,?2,?3,?4,?5,?6)', Object.values(local));
      db.run("INSERT INTO __change_log VALUES (1,'blobs',?1,'UPDATE','2026-01-04T09:00:00Z',0)", [hash]);
      const remote = { ...local, created_at: 1797711963299, ref_count: 1 };
      expect(recordsSemanticallyEqualForSync(local, remote, 'files')).toBe(false);
      expect(recordsSemanticallyEqualForSync(local, { ...remote, mime_type: 'image/png' }, 'blobs')).toBe(false);
      const apply = (data: typeof remote) => applyDownloadedChangesWithConflictGuard(db, [change('blobs', hash, data, 4)], ctx,
        { policy: 'KeepLatest', deferConflictingOverwrite: true });
      const echo = apply(remote);
      expect(echo.apply.failures).toEqual([]);
      expect(echo.conflict.conflicts_saved).toBe(0);
      expect(db.pluck('SELECT created_at FROM blobs WHERE hash=?1', [hash])).toBe(local.created_at);
      const changed = apply({ ...remote, size: 4096 });
      expect(changed.apply.failures).toEqual([]);
      expect(changed.conflict.conflicts_saved).toBeGreaterThan(0);
    } finally { db.raw.close(); }
  });

  it.each(['files', 'exam_sheets'])('retains preview images across versions, trash and a remote deletion in %s', owner => {
    const db = openTestDatabase();
    try {
      db.exec(`${table}; CREATE TABLE ${owner}(id TEXT PRIMARY KEY, preview_json TEXT, deleted_at TEXT)`);
      const original = 'c'.repeat(64);
      const compressed = 'd'.repeat(64);
      const old = 'e'.repeat(64);
      const sequence = 'f'.repeat(64);
      const preview = JSON.stringify({ pages: [
        { pageIndex: 0, blobHash: original, compressedBlobHash: compressed },
        { pageIndex: 1, blobHash: original, compressedBlobHash: original },
        { page_index: 2, blob_hash: old, compressed_blob_hash: compressed },
        { pageIndex: 3, blobHash: old, blob_hash: old }, null, 'invalid page',
      ] });
      const ordered = JSON.stringify([[[0, sequence, 30, 40, 'image/jpeg', compressed]], 96, 1, '2026-01-01']);
      for (const item of [original, compressed, old, sequence, unused]) db.run('INSERT INTO blobs VALUES(?1,0)', [item]);
      db.run(`INSERT INTO ${owner} VALUES('pdf',?1,NULL),('legacy',?2,NULL),('broken','{invalid',NULL)`, [preview, ordered]);
      const expected = new Set([original, compressed, old, sequence]);
      expect(referencedBlobHashes(db, [...expected, unused])).toEqual(expected);
      const applied = applyDownloadedChanges(db, [...expected, unused].map(item => change('blobs', item, null, 4)), ctx);
      expect(applied.failures).toEqual([]);
      expect(db.all('SELECT * FROM blobs ORDER BY hash')).toEqual([
        { hash: original, ref_count: 2 }, { hash: compressed, ref_count: 3 },
        { hash: old, ref_count: 2 }, { hash: sequence, ref_count: 1 },
      ]);
      db.run(`DELETE FROM ${owner} WHERE id='broken'`);
      db.run(`UPDATE ${owner} SET deleted_at='2026-01-02' WHERE id='legacy'`);
      expect(trashOnlyBlobHashes(db)).toEqual(new Set([sequence]));
      db.run(`UPDATE ${owner} SET deleted_at=NULL WHERE id='legacy'`);
      const restored: EngineChange[] = [change(owner, 'legacy', { id: 'legacy', preview_json: ordered }, 5),
        change(owner, 'pdf', { id: 'pdf', preview_json: preview }, 5)].map(row => ({ ...row, operation: 'Update' }));
      includeNoteDependencies(db, restored);
      expect(restored.filter(r => r.table_name === 'blobs').map(r => r.record_id).sort()).toEqual([...expected]);
    } finally { db.raw.close(); }
  });

  it.each([false, true])('preserves the independently referenced content despite an earlier local release, guarded=%s', guard => {
    const db = openTestDatabase();
    try {
      db.exec(`${table};
        CREATE TABLE files(id TEXT PRIMARY KEY, blob_hash TEXT REFERENCES blobs(hash));
        CREATE TABLE __change_log(id INTEGER PRIMARY KEY, table_name TEXT, record_id TEXT, operation TEXT, changed_at TEXT, sync_version INTEGER);
      `);
      db.run("INSERT INTO __change_log VALUES (1,'blobs',?1,'DELETE','2026-01-04T09:00:00Z',1)", [hash]);
      db.run("INSERT INTO blobs VALUES (?1,5)", [unused]);
      const changes = [
        change('blobs', hash, null, 4), change('blobs', unused, null, 4),
        change('files', 'file_B', { id: 'file_B', blob_hash: hash }, 2),
        change('blobs', hash, { hash, ref_count: 0 }, 2),
      ];
      const result = guard
        ? applyDownloadedChangesWithConflictGuard(db, changes, ctx, { policy: 'KeepCloud' }).apply
        : applyDownloadedChanges(db, changes, ctx);
      expect(result.failures).toEqual([]);
      expect(db.all('SELECT * FROM files')).toEqual([{ id: 'file_B', blob_hash: hash }]);
      expect(db.all('SELECT * FROM blobs')).toEqual([{ hash, ref_count: 1 }]);
      const released = applyDownloadedChanges(db, [change('blobs', hash, null, 5), change('files', 'file_B', null, 5)], ctx);
      expect(released.failures).toEqual([]);
      expect(db.all('SELECT * FROM blobs')).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('keeps submissions, review images and nested practice answers even when the cached count is zero', () => {
    const db = openTestDatabase();
    try {
      db.exec(`${table};
        CREATE TABLE questions(id TEXT, user_answer TEXT);
        CREATE TABLE answer_submissions(id TEXT, user_answer TEXT);
        CREATE TABLE review_history(id TEXT, user_answer TEXT);
        CREATE TABLE qbank_practice_drafts(id TEXT, document_json TEXT);
        CREATE TABLE qbank_practice_attempts(id TEXT, document_json TEXT);
        CREATE TABLE files(id TEXT, blob_hash TEXT, compressed_blob_hash TEXT, deleted_at TEXT);
      `);
      db.run('INSERT INTO blobs VALUES (?1,0),(?2,0)', [hash, unused]);
      db.run("INSERT INTO files VALUES ('old',?1,NULL,'2026-01-01'),('trash',?2,?2,'2026-01-01')", [hash, unused]);
      db.run("INSERT INTO questions VALUES ('q1',?1),('q2',?2)", ['{a+b}', JSON.stringify({ hash: unused })]);
      db.run("INSERT INTO answer_submissions VALUES ('s1',?1)", [answer]);
      db.run("INSERT INTO review_history VALUES ('r1',?1)", [answer]);
      for (const name of ['qbank_practice_drafts', 'qbank_practice_attempts']) {
        db.run(`INSERT INTO ${name} VALUES ('p1',?1)`, [JSON.stringify({ answers: { q1: answer, q2: 'ordinary text' } })]);
        expect(changesAffectRefCounts(db, [{ table_name: name }])).toBe(true);
      }
      expect(trashOnlyBlobHashes(db)).toEqual(new Set([unused]));
      expect(trashOnlyBlobHashes(db, [{ table_name: 'files', record_id: 'trash' }])).toEqual(new Set());
      db.exec('DELETE FROM files');
      expect(referencedBlobHashes(db, [hash, unused])).toEqual(new Set([hash]));
      recomputeBlobRefCounts(db);
      expect(db.pluck('SELECT ref_count FROM blobs WHERE hash=?1', [hash])).toBe(4);
      expect(db.pluck('SELECT ref_count FROM blobs WHERE hash=?1', [unused])).toBe(0);
      const applied = applyDownloadedChanges(db, [change('blobs', hash, null, 4)], ctx);
      expect(applied.failures).toEqual([]);
      expect(db.pluck('SELECT ref_count FROM blobs WHERE hash=?1', [hash])).toBe(4);
    } finally { db.raw.close(); }
  });
});

import './local-runtime-fixture.ts';
import {
  MemoryStorage,
  useDeviceFixtures,
  type SyncResponse,
  onDevice,
  syncDevice,
  resolveDeviceRecord,
  previewRecovery,
  confirmRecovery,
} from './pending-convergence.support.ts';
import { expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { collectFullSnapshotChanges, collectSyncChanges } from '../src/collect-sync-changes.ts';
import { captureDownloadPendingWatermarks, markDownloadSupersededKeys } from '../src/record-progress.ts';
import { getPendingBreakdown, pendingRowCount } from '../src/status.ts';
import { listAllChangeKeys } from '../src/change-keys.ts';
import { cascadeHistory } from '../repository/cascade-history.ts';
import { deviceManifestKey } from '../src/remote-manifest.ts';
import { FULL_SNAPSHOT_PUSH_SETTING_KEY } from '../src/run-sync.ts';
import { getRecordData } from '../repository/record-data.ts';
import { applyDownloadedChangesToDatabases } from '../repository/apply-databases.ts';
import { type EngineChange } from '../src/change-payload.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';

const { initDevice } = useDeviceFixtures();

it('retains a pin from either publisher when rebuilding a purged note at the same clock', async () => {
  await onDevice(await initDevice('history-pin', new MemoryStorage('webdav')), async ({ host, storage }) => {
    const db = storage.database('vfs');
    const { id } = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Pin', content_md: 'first' } });
    await host.invoke('notes_update', { note: { id, content_md: 'second' } });
    await host.invoke('notes_delete', { id });
    const stamp = { database_name: 'vfs', changed_at: '2026-12-20 19:41:00', source_seq: 1 };
    const owner: EngineChange = { ...stamp, table_name: 'notes', record_id: id, operation: 'Update',
      data: getRecordData(db, 'notes', id, 'id') };
    const version = db.pluck<string>('SELECT version_id FROM note_document_revisions WHERE note_id=?1 LIMIT 1', [id])!;
    const data = getRecordData(db, 'note_document_revisions', version, 'version_id');
    assert(isJsonObject(data));
    const loose: EngineChange = { ...stamp, source_device_id: 'author', table_name: 'note_document_revisions',
      record_id: version, operation: 'Insert', data: { ...data, pinned: 0 } };
    const kept: EngineChange = { ...loose, source_device_id: 'peer', data: { ...data, pinned: 1 } };
    await host.invoke('notes_hard_delete', { id });
    const rebuild = (...rows: EngineChange[]) => {
      const history = cascadeHistory(db, 'vfs', [owner], new Set());
      assert(history);
      history.observe(owner);
      for (const row of rows) history.observe(row);
      return history.groups()[0]!.rows.find(row => row.record_id === version)?.data;
    };
    expect(rebuild(kept, loose)).toMatchObject({ version_id: version, pinned: 1 });
    expect(rebuild(loose, kept)).toMatchObject({ version_id: version, pinned: 1 });
    expect(rebuild(kept, { ...loose, source_seq: 2 })).toMatchObject({ pinned: 1 });
    expect(rebuild(loose, { ...loose, source_seq: 2 })).toMatchObject({ pinned: 0 });
    expect(() => rebuild(kept, { ...loose, data: { ...data, pinned: 'true' } }))
      .toThrow('E_SYNC_CASCADE_DELETE_CONFLICT');
    expect(() => rebuild(kept, { ...loose, data: { ...data, pinned: 0, content_md: 'changed' } }))
      .toThrow('E_SYNC_CASCADE_DELETE_CONFLICT');
  });
});

it.each(['same writer', 'other writer', 'subsequent edit'])('keeps the chosen note body, format and history on late pull (%s)', async mode => {
  const peer = mode !== 'same writer';
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('purging-peer', cloud), b = await initDevice('purging-author', cloud);
  const ids = await onDevice(b, async ({ host }) => {
    const ids = [];
    for (const title of ['local', 'remote']) {
      ids.push((await host.invoke<{ id: string }>('notes_create', { note: { title, content_md: `first ${title}` } })).id);
    }
    await syncDevice(host, 'upload');
    return ids;
  });
  await onDevice(a, async ({ host }) => { await syncDevice(host, 'download'); });
  const history = await onDevice(b, async ({ host, storage }) => {
    for (const id of ids) await host.invoke('notes_update', { note: { id, content_md: `second ${id}` } });
    await syncDevice(host, 'upload');
    return storage.database('vfs').all('SELECT note_id,version_id,content_md FROM note_document_revisions');
  });
  expect(history.length).toBeGreaterThanOrEqual(2);
  await onDevice(a, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs');
    for (const id of ids) await host.invoke('notes_delete', { id });
    await host.invoke('notes_hard_delete', { id: ids[device === a ? 0 : 1] });
    if (device === a) return void await syncDevice(host, 'upload');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(4);
    // The background index is a projection, not an independent new owner.
    db.run(`INSERT INTO vfs_index_units(id,resource_id,unit_index,created_at,updated_at)
      SELECT 'derived',resource_id,0,123,123 FROM notes WHERE id=?1`, [ids[0]!]);
    await resolveDeviceRecord(host, 'vfs', 'notes', ids[1]!, 'keep_cloud');
    await resolveDeviceRecord(host, 'vfs', 'notes', ids[0]!, 'keep_local');
    await syncDevice(host, 'upload');
  });
  await onDevice(peer ? a : b, async ({ host }) => {
    if (peer) expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    for (const id of ids) await host.invoke('notes_restore', { id });
    if (mode === 'subsequent edit') await host.invoke('notes_update', { note: { id: ids[0]!, content_md: 'third revision' } });
    await syncDevice(host, 'upload');
  });
  for (const device of [peer ? b : a, await initDevice('notes-late', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    for (const id of ids) expect(db.get(`SELECT n.deleted_at,r.data,f.content_format FROM notes n
      JOIN resources r ON n.resource_id=r.id JOIN note_document_formats f ON n.id=f.note_id WHERE n.id=?1`, [id]))
      .toEqual({ deleted_at: null, data: mode === 'subsequent edit' && id === ids[0] ? 'third revision' : `second ${id}`,
        content_format: 'markdown-legacy' });
    expect(db.all('SELECT note_id,version_id,content_md FROM note_document_revisions')).toEqual(expect.arrayContaining(history));
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  if (mode === 'subsequent edit') {
    await onDevice(a, async ({ host }) => {
      await host.invoke('notes_delete', { id: ids[0]! });
      await host.invoke('notes_hard_delete', { id: ids[0]! });
      await syncDevice(host, 'upload');
    });
    await onDevice(await initDevice('notes-after-purge', cloud), async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      expect(storage.database('vfs').all('SELECT id FROM notes')).toEqual([{ id: ids[1] }]);
    });
  }
}, 60_000);

it.each([false, true])('preserves a second note and its valid links when a shared body owner is purged (local purge %s)', async local => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('note-author', cloud), b = await initDevice('note-peer', cloud);
  const { target, other } = await onDevice(a, async ({ host, storage }) => {
    const create = async (title: string) => (await host.invoke<{ id: string }>('notes_create', {
      note: { title, content_md: title },
    })).id;
    const target = await create('shared body'), other = await create('independent owner');
    const db = storage.database('vfs');
    db.run('UPDATE notes SET resource_id=(SELECT resource_id FROM notes WHERE id=?1) WHERE id=?2', [target, other]);
    for (const id of ['linked', 'invalid']) {
      db.run(`INSERT INTO note_learning_relations(id,note_id,relation_type,resource_id,locator_json,created_at,updated_at,invalidated_at)
        SELECT ?1,id,'source',resource_id,'{"type":"whole"}',?2,?2,?3 FROM notes WHERE id=?4`,
      [id, new Date().toISOString(), id === 'invalid' ? '2025-01-02T02:00:00.000Z' : null, other]);
    }
    await syncDevice(host, 'upload');
    return { target, other };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host }) => {
    await host.invoke('notes_delete', { id: target });
    if ((device === b) === local) await host.invoke('notes_hard_delete', { id: target });
    if (device === a) return void await syncDevice(host, 'upload');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    await resolveDeviceRecord(host, 'vfs', 'notes', target, local ? 'keep_local' : 'keep_cloud');
    await syncDevice(host, 'bidirectional');
  });
  for (const device of [a, b, await initDevice('note-new', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.pluck('SELECT id FROM notes WHERE id=?1', [target])).toBeUndefined();
    expect(db.pluck('SELECT r.data FROM notes n JOIN resources r ON r.id=n.resource_id WHERE n.id=?1', [other])).toBe('shared body');
    expect(db.all('SELECT id,invalidated_at FROM note_learning_relations WHERE note_id=?1 ORDER BY id', [other]))
      .toEqual([{ id: 'invalid', invalidated_at: '2025-01-02T02:00:00.000Z' }, { id: 'linked', invalidated_at: null }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([3, 4])('keeps a single long history together on V%s while neighboring notes remain separate', async version => {
  const cloud = new MemoryStorage('webdav');
  await cloud.put('data_governance/format.json', Buffer.from(JSON.stringify({ format_version: version, min_client: version })));
  await onDevice(await initDevice('long-history', cloud), async ({ host, storage }) => {
    const { id } = await host.invoke<{ id: string }>('notes_create', { note: { title: 'long', content_md: 'newest' } });
    await host.invoke('notes_create', { note: { title: 'other', content_md: 'second' } });
    const db = storage.database('vfs');
    db.run(`WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<1004)
      INSERT INTO note_document_revisions (version_id,note_id,parent_version_id,title,content_md,tags_json,
        asset_refs_json,content_format,format_version,serializer_version,source,created_at,edit_bucket,pinned)
      SELECT 'bulk_'||n,r.note_id,CASE WHEN n=1 THEN r.version_id ELSE 'bulk_'||(n-1) END,r.title,'history '||n,
        r.tags_json,r.asset_refs_json,r.content_format,r.format_version,r.serializer_version,r.source,r.created_at,r.edit_bucket+n,1
        FROM x JOIN note_document_revisions r ON r.note_id=?1`, [id]);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect((await syncDevice(host, 'initialize_empty')).changes_uploaded).toBe(1012);
    const noteShards: number[] = [];
    for (const key of cloud.keys().filter(k => k.endsWith('json.zst'))) {
      const payload = JSON.parse(Buffer.from(await compression.zstdDecode((await cloud.get(key))!)).toString()) as {
        format_version: number; changes: EngineChange[];
      };
      expect(payload.format_version).toBe(version);
      if (!payload.changes.some(row => row.table_name === 'notes')) continue;
      expect(payload.changes.filter(row => row.table_name === 'notes')).toHaveLength(1);
      expect(payload.changes.filter(row => row.table_name === 'note_document_formats')).toHaveLength(1);
      noteShards.push(payload.changes.filter(row => row.table_name === 'note_document_revisions').length);
    }
    expect(noteShards.sort((a, b) => a - b)).toEqual([1, 1005]);
  });
  await onDevice(await initDevice('history-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.pluck("SELECT COUNT(*) FROM note_document_revisions WHERE version_id LIKE 'bulk_%'")).toBe(1004);
    expect(db.pluck(`SELECT COUNT(*) FROM note_document_revisions r WHERE version_id LIKE 'bulk_%'
      AND NOT EXISTS (SELECT 1 FROM note_document_revisions p WHERE p.version_id=r.parent_version_id)`)).toBe(0);
    expect(db.pluck('SELECT COUNT(*) FROM note_document_formats')).toBe(2);
  });
}, 120000);

it('holds a broken insight and its private text out of both initialization and recovery until the head is repaired', async () => {
  const cloud = new MemoryStorage('webdav');
  const restored = await initDevice('insight-restored', cloud);
  await onDevice(restored, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.exec(`INSERT INTO resources(id,hash,type,source_table,source_id,data,created_at,updated_at)
        VALUES ('body','private','insight_card','insights','card','private',1,1);
      INSERT INTO insights(id,title,current_revision_id,created_at) VALUES ('card','title','missing','2025-10-01');
      INSERT INTO insight_revisions(id,insight_id,resource_id,created_at) VALUES ('rev','card','body','2025-10-01');
      INSERT INTO insight_evidence(id,insight_id,revision_id,kind,created_at) VALUES ('ev','card','rev','manual','2025-10-01')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    await expect(host.invoke('data_governance_run_sync', { direction: 'initialize_empty' }))
      .rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REFUSED');
    expect(await listAllChangeKeys(cloud)).toEqual([]);
  });
  await onDevice(await initDevice('insight-existing', cloud), async ({ host, storage }) => {
    storage.database('vfs').run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('existing','old',1,1)");
    await syncDevice(host, 'upload');
  });
  await onDevice(restored, async ({ host, storage }) => {
    await syncDevice(host, 'bidirectional');
    expect(await previewRecovery(host)).toMatchObject({ candidate_count: 0, skipped_dependencies: 4 });
    const db = storage.database('vfs');
    db.run("UPDATE insights SET current_revision_id='rev' WHERE id='card'");
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    const repaired = await previewRecovery(host);
    expect(repaired.candidate_count).toBe(4);
    expect(await confirmRecovery(host, repaired.preview_id)).toMatchObject({ success: true, changes_uploaded: 4 });
    expect((await previewRecovery(host)).candidate_count).toBe(0);
  });
}, 60_000);

it('initializes only live insight projections, keeps independent cards and resends the task when explicitly rebuilt', async () => {
  const cloud = new MemoryStorage('webdav');
  const owner = await initDevice('projection-source', cloud);
  const peer = await initDevice('projection-peer', cloud);
  const addSource = (db: SqlExecutor, id: string, deleted: boolean) => db.run(
    `INSERT INTO insights(id,title,created_at,updated_at,deleted_at) VALUES (?1,?1,'2026-01-01','2026-01-01',?2)`,
    [id, deleted ? '2026-01-02' : null]);
  const addTask = (db: SqlExecutor, id: string) => db.run(
    `INSERT INTO document_tasks(id,document_id,original_document_name,segment_index,content_segment,status,anki_generation_options_json)
      VALUES ('task_insight_' || ?1,'insight:' || ?1,?1,0,?1,'Completed','{}')`, [id]);
  const addProjection = (db: SqlExecutor, id: string) => db.run(
    `INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id)
      VALUES ('ac_insight_' || ?1,'task_insight_' || ?1,?1,'rule','inspiration',?1)`, [id]);
  await onDevice(owner, async ({ host, storage }) => {
    const vfs = storage.database('vfs'), db = storage.database('mistakes');
    const reset = () => {
      for (const store of [vfs, db]) store.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    };
    addSource(vfs, 'gone', true);
    addTask(db, 'gone'); addProjection(db, 'gone');
    db.exec(`INSERT INTO fsrs_card_states(id,anki_card_id,state,due_ms,created_at,updated_at)
      VALUES ('state','ac_insight_gone',2,123,'2026-01-01','2026-01-01')`);
    vfs.exec(`INSERT INTO insight_jobs(id,job_type,dedupe_key,payload_json,created_at,updated_at)
      VALUES ('hidden','srs_projection','srs:gone','{"insight_id":"gone"}','2026-01-01','2026-01-01')`);
    reset();
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: false });
    addSource(vfs, 'shared', true);
    addTask(db, 'shared'); addProjection(db, 'shared');
    db.exec(`INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id)
      VALUES ('custom','task_insight_shared','user','own','document','manual')`);
    addTask(db, 'unknown');
    addSource(vfs, 'orphan', false); addTask(db, 'orphan');
    addSource(vfs, 'new', false);
    vfs.exec(`INSERT INTO insight_jobs(id,job_type,dedupe_key,payload_json,status,created_at,updated_at) VALUES
      ('old','srs_projection','srs:orphan','{"insight_id":"orphan"}','done','2026-01-01','2026-01-01'),
      ('legacy','srs_projection','srs:orphan','{"insight_id":"orphan"}','queued','2026-01-02','2026-01-02'),
      ('confirm','srs_projection','srs:new','{"insight_id":"new"}','queued','2026-01-02','2026-01-02')`);
    reset();
    const preview = await collectFullSnapshotChanges(storage, null, { readOnly: true, initializeEmpty: true });
    expect(preview.filter(r => r.table_name === 'insight_jobs').map(r => r.record_id).sort()).toEqual(['confirm', 'old']);
    await syncDevice(host, 'initialize_empty');
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('mistakes');
    expect(db.all('SELECT id FROM document_tasks ORDER BY id')).toEqual([{ id: 'task_insight_shared' }, { id: 'task_insight_unknown' }]);
    expect(db.all('SELECT id FROM anki_cards')).toEqual([{ id: 'custom' }]);
    expect(db.all('SELECT id FROM fsrs_card_states')).toEqual([]);
    expect(storage.database('vfs').all("SELECT id FROM insight_jobs WHERE status='queued'")).toEqual([{ id: 'confirm' }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  await onDevice(owner, async ({ host, storage }) => {
    addProjection(storage.database('mistakes'), 'orphan');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(2);
  });
  await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).changes_downloaded).toBe(2);
    const db = storage.database('mistakes');
    expect(db.all("SELECT task_id FROM anki_cards WHERE id='ac_insight_orphan'")).toEqual([{ task_id: 'task_insight_orphan' }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it('checks both exam IDs of a restored question group before publishing any cross-exam link', async () => {
  const cloud = new MemoryStorage('webdav');
  const recovered = await initDevice('restored-qbank', cloud);
  const parents = `
    INSERT INTO exam_sheets(id,status,temp_id,metadata_json,preview_json,created_at,updated_at)
      VALUES ('e1','completed','t1','{}','{}','2025-10-01','2025-10-01'),
             ('e2','completed','t2','{}','{}','2025-10-01','2025-10-01');
    INSERT INTO qbank_materials(id,exam_id,content,created_at,updated_at)
      VALUES ('m1','e1','material 1','2025-10-01','2025-10-01'),
             ('m2','e2','material 2','2025-10-01','2025-10-01');
    INSERT INTO qbank_groups(id,exam_id,created_at,updated_at)
      VALUES ('g1','e1','2025-10-01','2025-10-01');`;
  await onDevice(recovered, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.exec(parents);
    // Reproduce an old database that did not enforce composite foreign keys.
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.run(`INSERT INTO qbank_group_materials(id,exam_id,material_id,group_id,created_at,updated_at)
        VALUES ('valid','e1','m1','g1','2025-10-01','2025-10-01'),
               ('invalid','e1','m2','g1','2025-10-01','2025-10-01')`);
    } finally { db.exec('PRAGMA foreign_keys=ON'); }
    expect(db.all('PRAGMA foreign_key_check')).toHaveLength(1);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await expect(host.invoke('data_governance_run_sync', { direction: 'initialize_empty' }))
      .rejects.toContain('vfs.qbank_group_materials');
  });
  await onDevice(await initDevice('qbank-owner', cloud), async ({ host, storage }) => {
    storage.database('vfs').exec(parents);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(5);
  });
  await onDevice(recovered, async ({ host, storage }) => {
    await syncDevice(host, 'bidirectional');
    const preview = await previewRecovery(host);
    expect(preview).toMatchObject({ candidate_count: 1, skipped_dependencies: 1, tables: [
      { database_name: 'vfs', table_name: 'qbank_group_materials', count: 1 },
    ] });
    expect(await confirmRecovery(host, preview.preview_id)).toMatchObject({ success: true, changes_uploaded: 1 });
    expect(storage.database('vfs').all('SELECT id FROM qbank_group_materials')).toHaveLength(2);
  });
  await onDevice(await initDevice('qbank-peer', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.all('SELECT id FROM qbank_group_materials')).toEqual([{ id: 'valid' }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(db.all('SELECT record_id FROM __sync_quarantine')).toEqual([]);
  });
}, 120000);

it('does not treat Trash as active, while keeping a shared body needed by another restored note', async () => {
  const cloud = new MemoryStorage('webdav');
  await onDevice(await initDevice('other-note', cloud), async ({ host }) => {
    await host.invoke('notes_create', { note: { title: 'cloud', content_md: 'published' } });
    await syncDevice(host, 'upload');
  });
  await onDevice(await initDevice('shared-body', cloud), async ({ host, storage }) => {
    const db = storage.database('vfs');
    const make = (title: string) => host.invoke<{ id: string }>('notes_create', { note: { title, content_md: 'shared' } });
    const owner = await make('trashed');
    db.run(`INSERT INTO note_learning_relations
      (id,note_id,relation_type,resource_id,locator_json,created_at,updated_at)
      SELECT 'own-reference',id,'source',resource_id,'{}',datetime('now'),datetime('now') FROM notes WHERE id=?1`, [owner.id]);
    await host.invoke('notes_delete', { id: owner.id });
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: false });
    const other = await make('active');
    db.run('UPDATE notes SET resource_id=(SELECT resource_id FROM notes WHERE id=?1) WHERE id=?2', [owner.id, other.id]);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await syncDevice(host, 'bidirectional');
    const preview = await previewRecovery(host);
    expect(preview.tables).toContainEqual({ database_name: 'vfs', table_name: 'resources', count: 1 });
    expect(await confirmRecovery(host, preview.preview_id)).toMatchObject({ success: true });
  });
  await onDevice(await initDevice('shared-body-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('vfs').all(`SELECT title,data FROM notes n JOIN resources r ON r.id=n.resource_id ORDER BY title`))
      .toEqual([{ title: 'active', data: 'shared' }, { title: 'cloud', data: 'published' }]);
  });
}, 120000);

it('keeps trashed inline documents out of initialization and repair, then sends their bodies on restore', async () => {
  const cloud = new MemoryStorage('webdav');
  const sender = await initDevice('restored-essays', cloud);
  const peer = await initDevice('essay-reader', cloud);
  await onDevice(sender, async ({ host, storage }) => {
    const db = storage.database('vfs');
    for (const id of ['shared', 'private']) {
      db.run(`INSERT INTO resources (id,hash,type,source_id,source_table,storage_mode,data,ref_count,created_at,updated_at)
        VALUES (?1,?2,'essay',?3,'essays','inline',?4,0,1,1)`, ['body_' + id, id.repeat(10), id, id + ' text']);
      db.run(`INSERT INTO essays (id,resource_id,title,round_number,is_favorite,created_at,updated_at,deleted_at)
        VALUES (?1,?2,?1,1,0,'2025-10-01','2025-10-02','2025-10-02')`, [id, 'body_' + id]);
    }
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: false });
    await expect(host.invoke('data_governance_run_sync', { direction: 'initialize_empty' }))
      .rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REFUSED');
    db.run(`INSERT INTO essays (id,resource_id,title,round_number,is_favorite,created_at,updated_at)
      VALUES ('other','body_shared','other',2,0,'2025-10-03','2025-10-03')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect((await syncDevice(host, 'initialize_empty')).changes_uploaded).toBe(2);
    expect(await previewRecovery(host)).toMatchObject({ candidate_count: 0 });
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('vfs').all('SELECT data FROM resources')).toEqual([{ data: 'shared text' }]);
  });
  await onDevice(sender, async ({ host, storage }) => {
    storage.database('vfs').run("UPDATE essays SET deleted_at=NULL,updated_at=datetime('now') WHERE id='private'");
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(2);
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.all('SELECT e.id,r.data FROM essays e JOIN resources r ON e.resource_id = r.id ORDER BY e.id')).toEqual([
      { id: 'other', data: 'shared text' }, { id: 'private', data: 'private text' },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 120000);

it('publishes shared mindmap resources but excludes bodies used only by backup versions until made current', async () => {
  const cloud = new MemoryStorage('webdav');
  const owner = await initDevice('version-owner', cloud);
  const peer = await initDevice('version-reader', cloud);
  await onDevice(owner, async ({ host, storage }) => {
    const db = storage.database('vfs');
    for (const id of ['old', 'current', 'shared']) {
      db.run(`INSERT INTO resources (id,hash,type,source_id,source_table,storage_mode,data,ref_count,created_at,updated_at)
        VALUES (?1,?2,'mindmap','map','mindmaps','inline',?1,1,1,1)`, [id, 'hash_' + id]);
    }
    db.run(`INSERT INTO mindmaps (id,resource_id,title,created_at,updated_at)
      VALUES ('map','current','new','2025-10-02','2025-10-02'), ('other','shared','same','2025-10-02','2025-10-02')`);
    db.run(`INSERT INTO mindmap_versions (version_id,mindmap_id,resource_id,title,created_at)
      VALUES ('older','map','old','old','2025-09-01'), ('newer','map','shared','shared','2025-10-01')`);
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ total_pending_changes: 4 });
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(4);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(4);
    expect(await previewRecovery(host)).toMatchObject({ candidate_count: 0 });
    expect(db.all('SELECT resource_id FROM mindmap_versions')).toHaveLength(2);
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.all('SELECT id FROM resources ORDER BY id')).toEqual([{ id: 'current' }, { id: 'shared' }]);
    expect(db.all('SELECT version_id FROM mindmap_versions')).toEqual([]);
  });
  await onDevice(owner, async ({ host, storage }) => {
    storage.database('vfs').run("UPDATE mindmaps SET resource_id='old',updated_at=datetime('now') WHERE id='map'");
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(2);
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('vfs').pluck("SELECT r.data FROM mindmaps m JOIN resources r ON m.resource_id=r.id WHERE m.id='map'")).toBe('old');
  });
}, 120000);

it('keeps file metadata with its blob only when the file is active or explicitly restored', async () => {
  await onDevice(await initDevice('restored-file', new MemoryStorage('webdav')), async ({ host, storage }) => {
    const db = storage.database('vfs'), hash = 'a'.repeat(64);
    db.run(`INSERT INTO blobs (hash,relative_path,size,created_at) VALUES (?1,'aa/attachment.txt',10,1)`, [hash]);
    db.run(`INSERT INTO resources (id,hash,type,source_id,source_table,storage_mode,data,ref_count,created_at,updated_at)
      VALUES ('body',?1,'file','file','files','inline','',0,1,1)`, [hash]);
    db.run(`INSERT INTO files (id,resource_id,blob_hash,sha256,file_name,size,type,status,created_at,updated_at,deleted_at)
      VALUES ('file','body',?1,?1,'attachment.txt',10,'text','deleted','2025-10-01','2025-10-02','2025-10-02')`, [hash]);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: false });
    expect(await collectFullSnapshotChanges(storage, null, { initializeEmpty: true, readOnly: true })).toEqual([]);
    db.run("UPDATE files SET deleted_at=NULL,status='active',updated_at=datetime('now') WHERE id='file'");
    const pending = await collectSyncChanges(storage, null);
    expect(pending.map(row => [row.table_name, row.record_id, row.operation])).toEqual([
      ['files', 'file', 'Update'], ['resources', 'body', 'Insert'], ['blobs', hash, 'Insert'],
    ]);
  });
}, 120000);

it('keeps a fresh peer from claiming an empty root and initializes restored active data only by explicit request', async () => {
  const cloud = new MemoryStorage('webdav');
  const first = await initDevice('empty-first', cloud);
  const source = await initDevice('empty-restored', cloud);
  await onDevice(first, async ({ host, storage }) => {
    expect(await host.invoke('data_governance_get_sync_status', {}))
      .toMatchObject({ has_local_sync_data: false, total_pending_changes: 0 });
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    expect(await host.invoke('data_governance_list_unsynced_items', { cloudConfig: {} }))
      .toMatchObject({ recordRootState: 'empty' });
  });
  await onDevice(source, async ({ host, storage }) => {
    await host.invoke('notes_create', { note: { title: '保留', content_md: '正文' } });
    const trash = await host.invoke<{ id: string }>('notes_create', { note: { title: '回收站', content_md: '已移除' } });
    await host.invoke('notes_delete', { id: trash.id });
    storage.database('mistakes').run("UPDATE anki_decks SET name='用户卡组' WHERE id='deck_default'");
    for (const db of ['vfs', 'chat_v2', 'mistakes', 'llm_usage'] as const) {
      storage.database(db).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    }
    expect(await host.invoke('data_governance_get_sync_status', {}))
      .toMatchObject({ has_local_sync_data: true, total_pending_changes: 0 });
    await expect(host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional' }))
      .rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REQUIRED');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' }))
      .rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REQUIRED');
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ last_sync_at: null });
    expect((await syncDevice(host, 'initialize_empty')).changes_uploaded).toBeGreaterThan(0);
    await expect(host.invoke('data_governance_run_sync', { direction: 'initialize_empty' }))
      .rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REFUSED');
  });
  await onDevice(first, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const vfs = storage.database('vfs');
    expect(vfs.all('SELECT n.title,r.data FROM notes n LEFT JOIN resources r ON r.id=n.resource_id'))
      .toEqual([{ title: '保留', data: '正文' }]);
    expect(vfs.pluck("SELECT COUNT(*) FROM resources WHERE data='已移除'")).toBe(0);
    expect(vfs.all('PRAGMA foreign_key_check')).toEqual([]);
    expect(storage.database('mistakes').pluck("SELECT name FROM anki_decks WHERE id='deck_default'")).toBe('用户卡组');
    expect(await host.invoke('data_governance_list_unsynced_items', { cloudConfig: {} }))
      .toMatchObject({ recordRootState: 'populated' });
  });
});

it.each([
  { choice: 'keep_local', action: 'publish' },
  { choice: 'keep_cloud', action: 'undo' },
  { choice: 'keep_cloud', action: 'redo' },
  { choice: 'keep_both', action: 'publish' },
  { choice: 'keep_local', action: 'independent format' },
])('keeps a restored block note, its migration baseline and later direct links together ($choice / $action)', async ({ choice, action }) => {
  const cloud = new MemoryStorage('webdav');
  const origin = await initDevice('format-origin', cloud);
  const editor = await initDevice('format-editor', cloud);
  const restored = { ...origin, deviceId: 'format-restored' };
  const fresh = await initDevice('format-fresh', cloud);
  const id = await onDevice(origin, async ({ host, storage }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: '原题', content_md: '原文' } });
    await syncDevice(host, 'upload');
    for (const name of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
      storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    }
    return note.id;
  });
  const target = await onDevice(editor, async ({ host }) => {
    await syncDevice(host, 'download');
    await host.invoke('notes_update', { note: { id, title: '新题' } });
    await host.invoke('notes_set_favorite', { id, favorite: true });
    const later = await host.invoke<{ id: string }>('notes_create', { note: { title: '后来者', content_md: '定义' } });
    await syncDevice(host, 'upload');
    return later.id;
  });
  const marker = '<!-- ds:block-id=restoreblock -->\n';
  const edited = marker + '改写正文';
  const { source, baseline } = await onDevice(restored, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const note = await host.invoke<{ updated_at: string }>('notes_get', { id });
    await host.invoke('notes_migrate_blocks', { noteId: id, expectedUpdatedAt: note.updated_at, content: marker + '原文' });
    await host.invoke('notes_update', { note: { id, content_md: edited } });
    const source = await host.invoke<{ id: string }>('notes_create', {
      note: { title: '交叉引用', content_md: `参见 [[后来者]] 与 note://${target}` },
    });
    const format = () => db.get<{ content_format: string; baseline_version_id: string }>(
      'SELECT content_format, baseline_version_id FROM note_document_formats WHERE note_id=?1', [id])!;
    const before = format();
    expect(before.baseline_version_id).toBeTruthy();
    await syncDevice(host, 'bidirectional', 'manual');
    const formats = () => db.pluck(`SELECT COUNT(*) FROM __sync_conflicts
      WHERE table_name='note_document_formats' AND record_id=?1 AND resolved_at IS NULL`, [id]);
    expect(formats()).toBe(2);
    if (action === 'independent format') {
      db.run(`UPDATE __sync_conflicts SET losing_device_id='another-device'
        WHERE table_name='note_document_formats' AND record_id=?1`, [id]);
    }
    const pickFormat = (side: string) => resolveDeviceRecord(host, 'vfs', 'note_document_formats', id, side);
    await expect(pickFormat(choice === 'keep_cloud' ? 'keep_local' : 'keep_cloud'))
      .rejects.toContain('E_SYNC_NOTE_FORMAT_CONFLICT');
    expect(format()).toEqual(before);
    expect(formats()).toBe(2);
    await resolveDeviceRecord(host, 'vfs', 'notes', id, choice);
    if (action === 'independent format') {
      expect(formats()).toBe(2);
      await expect(pickFormat('keep_cloud')).rejects.toContain('E_SYNC_NOTE_FORMAT_CONFLICT');
      await pickFormat('keep_local');
    }
    expect(formats()).toBe(0);
    await syncDevice(host, 'bidirectional', 'manual');
    if (action === 'undo' || action === 'redo') {
      const key = db.pluck<string>(`SELECT batch_id FROM __sync_record_history
        WHERE reason='conflict_resolve' AND table_name='notes' AND record_id=?1 ORDER BY id DESC LIMIT 1`, [id])!;
      const rollback = (batchId: string) => host.invoke<{ restored: number; undo_batch_id: string }>(
        'data_governance_rollback_sync_snapshot_batch', { databaseName: 'vfs', batchId });
      const undo = await rollback(key);
      expect(undo.restored).toBe(2);
      expect(format()).toEqual(before);
      if (action === 'redo') expect((await rollback(undo.undo_batch_id)).restored).toBe(2);
      await syncDevice(host, 'bidirectional', 'manual');
    }
    return { source: source.id, baseline: before.baseline_version_id };
  });

  const blocks = choice === 'keep_local' || action === 'undo';
  for (const device of [editor, fresh, restored]) await onDevice(device, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.get(`SELECT n.title, n.is_favorite, r.data, f.content_format, f.baseline_version_id, h.content_md AS baseline
      FROM notes n JOIN resources r ON n.resource_id=r.id JOIN note_document_formats f ON n.id=f.note_id
      LEFT JOIN note_document_revisions h ON h.note_id=n.id AND h.version_id=f.baseline_version_id WHERE n.id=?1`, [id]))
      .toEqual(blocks
        ? { title: '原题', is_favorite: 0, data: edited, content_format: 'markdown-blocks', baseline_version_id: baseline, baseline: '原文' }
        : { title: '新题', is_favorite: 1, data: '原文', content_format: 'markdown-legacy', baseline_version_id: null, baseline: null });
    if (choice === 'keep_both') {
      expect(db.pluck(`SELECT COUNT(*) FROM notes n JOIN resources r ON r.id=n.resource_id
        JOIN note_document_formats f ON n.id=f.note_id WHERE r.data=?1 AND f.content_format='markdown-blocks'`, [edited])).toBe(1);
    }
    expect(await host.invoke('notes_get_outgoing_links', { noteId: source })).toMatchObject([
      { targetId: target, resolved: true }, { targetId: target, resolved: true },
    ]);
    expect(pendingRowCount(db, 'vfs')).toBe(0);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    if (device === fresh) await host.invoke('notes_update', { note: { id, content_md: (blocks ? edited : '原文') + ' 续写' } });
  });
});

it.each([false, true])('restores shared-note sources without replaying their old trash state (restored before backup %s)', async early => {
  const cloud = new MemoryStorage('webdav');
  const writer = await initDevice('shared-origin', cloud);
  const restored = { ...writer, deviceId: 'shared-restored' };
  const peer = await initDevice('shared-peer', cloud);
  const { a, b, resource } = await onDevice(writer, async ({ host, storage }) => {
    const create = async (title: string) => (await host.invoke<{ id: string }>('notes_create',
      { note: { title, content_md: '原文' } })).id;
    const a = await create('甲');
    const b = await create('乙');
    const other = await create('引用');
    const db = storage.database('vfs');
    const resource = db.pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [a])!;
    db.run('UPDATE notes SET resource_id=?1 WHERE id=?2', [resource, b]);
    await host.invoke('notes_set_favorite', { id: b, favorite: true });
    for (const [id, owner] of [['a', a], ['b', b], ['external', other]]) {
      await host.invoke('notes_relation_put', { request: { id, note_id: owner, type: 'source',
        resource_id: resource, locator: { type: 'whole' } } });
    }
    await syncDevice(host, 'upload');
    return { a, b, resource };
  });
  await onDevice(peer, async ({ host }) => syncDevice(host, 'download'));
  await onDevice(writer, async ({ host, storage }) => {
    await host.invoke('notes_delete', { id: b });
    await syncDevice(host, 'upload');
    if (early) {
      await host.invoke('notes_restore', { id: b });
      await syncDevice(host, 'upload');
    }
    for (const name of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
      storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    }
  });
  await onDevice(restored, async ({ host, storage }) => {
    const db = storage.database('vfs');
    await syncDevice(host, 'download');
    expect(db.all(`SELECT record_id FROM __sync_conflicts WHERE resolved_at IS NULL AND record_id IN ('b',?1)`, [b])).toEqual([]);
    await host.invoke('notes_update', { note: { id: a, content_md: '改写' } });
    if (!early) await host.invoke('notes_restore', { id: b });
    await syncDevice(host, 'bidirectional', 'manual');
    expect(pendingRowCount(db, 'vfs')).toBe(0);
  });
  for (const device of [peer, await initDevice('shared-new', cloud), restored]) await onDevice(device, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    const updated = db.pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [a]);
    expect(updated).not.toBe(resource);
    expect(db.all(`SELECT id,resource_id FROM note_learning_relations WHERE invalidated_at IS NULL ORDER BY id`))
      .toEqual([{ id: 'a', resource_id: updated }, { id: 'b', resource_id: resource }, { id: 'external', resource_id: resource }]);
    expect(db.get('SELECT is_favorite,deleted_at FROM notes WHERE id=?1', [b])).toEqual({ is_favorite: 1, deleted_at: null });
    expect(await host.invoke('notes_get', { id: b })).toMatchObject({ content_md: '原文' });
  });
});

it('keeps three independent note and card versions plus self and external references through two interrupted publications', async () => {
  const cloud = new MemoryStorage('webdav');
  const origin = await initDevice('writer-a', cloud);
  const other = await initDevice('writer-b', cloud);
  const picker = await initDevice('picker', cloud);
  const fresh = await initDevice('fresh', cloud);
  const { id, sourceId } = await onDevice(origin, async ({ host, storage }) => {
    const { id } = await host.invoke<{ id: string }>('notes_create', { note: { title: '题目', content_md: '版本一' } });
    const source = await host.invoke<{ id: string }>('notes_create', { note: { title: '来源', content_md: '资料' } });
    const resource = (note: string) => storage.database('vfs').pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [note])!;
    const sourceId = resource(source.id);
    for (const [key, target] of [['self', resource(id)], ['external', sourceId]]) {
      await host.invoke('notes_relation_put', { request: { id: key, note_id: id, block_id: null,
        type: 'source', resource_id: target, locator: { type: 'whole' } } });
    }
    storage.database('mistakes').exec(`
      INSERT INTO document_tasks(id,document_id,original_document_name,segment_index,content_segment,status,anki_generation_options_json)
        VALUES ('task','doc','例题.md',0,'摘要','Completed','{}');
      INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id) VALUES ('card','task','问题','版本一','task','task');
    `);
    await syncDevice(host, 'upload');
    return { id, sourceId };
  });
  for (const device of [picker, other]) await onDevice(device, async ({ host }) => syncDevice(host, 'download'));
  for (const device of [origin, other, picker]) {
    await onDevice(device, async ({ host, storage }) => {
      await host.invoke('notes_update', { note: { id, title: device.deviceId, content_md: device.deviceId } });
      const cards = storage.database('mistakes');
      if (device !== picker) {
        cards.exec('ALTER TABLE anki_cards ADD COLUMN next_lesson_json TEXT');
        cards.run("UPDATE anki_cards SET next_lesson_json=?1 WHERE id='card'", [JSON.stringify({ owner: device.deviceId })]);
      }
      cards.run("UPDATE anki_cards SET back=?1,updated_at=?2 WHERE id='card'", [device.deviceId, new Date().toISOString()]);
      if (device !== picker) return syncDevice(host, 'upload');
      await syncDevice(host, 'bidirectional', 'manual');
      await resolveDeviceRecord(host, 'vfs', 'notes', id, 'keep_both');
      await resolveDeviceRecord(host, 'mistakes', 'anki_cards', 'card', 'keep_both');
      const put = cloud.put.bind(cloud);
      const failure = vi.spyOn(cloud, 'put').mockImplementation(async (key, bytes) => {
        if (key === deviceManifestKey(picker.deviceId)) throw new Error('503 publication interrupted');
        return put(key, bytes);
      });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(await host.invoke('data_governance_run_sync_with_progress', { direction: 'upload', strategy: 'keep_latest' }))
            .toMatchObject({ success: false, error_message: expect.stringContaining('503') });
          expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM __change_log WHERE table_name='notes' AND sync_version=0"))
            .toBeGreaterThan(0);
        }
      } finally { failure.mockRestore(); }
    });
  }
  await onDevice(picker, async ({ host }) => syncDevice(host, 'upload'));
  const versions = [origin, other, picker].map(d => d.deviceId).sort();
  for (const device of [picker, fresh]) {
    await onDevice(device, async ({ host, storage }) => {
      if (device === fresh) {
        storage.database('mistakes').exec('ALTER TABLE anki_cards ADD COLUMN next_lesson_json TEXT');
        await syncDevice(host, 'download');
      }
      const db = storage.database('vfs');
      const rows = db.all<{ id: string; resource_id: string; data: string }>(
        'SELECT n.id,n.resource_id,r.data FROM notes n JOIN resources r ON n.resource_id=r.id AND r.source_id=n.id WHERE r.id<>?1',
        [sourceId]);
      expect(rows.map(r => r.data).sort()).toEqual(versions);
      for (const row of rows) {
        expect(await host.invoke('notes_get', { id: row.id })).toMatchObject({ content_md: row.data });
        const relations = await host.invoke<Array<{ resource_id: string; invalidated_at: string | null }>>(
          'notes_relation_list', { noteId: row.id });
        expect(relations.filter(r => r.invalidated_at === null).map(r => r.resource_id).sort())
          .toEqual([sourceId, row.resource_id].sort());
      }
      const cards = storage.database('mistakes');
      expect(cards.all<{ back: string }>("SELECT back FROM anki_cards WHERE task_id='task'").map(c => c.back).sort()).toEqual(versions);
      if (device === fresh) {
        for (const writer of [origin, other]) {
          expect(cards.pluck('SELECT next_lesson_json FROM anki_cards WHERE back=?1', [writer.deviceId]))
            .toBe(JSON.stringify({ owner: writer.deviceId }));
        }
      }
      for (const database of [db, cards]) {
        expect(database.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
        expect(database.all('PRAGMA foreign_key_check')).toEqual([]);
      }
    });
  }
}, 120_000);

it('preserves a pinned image across an old deletion marker even when the older revision asset index is empty', async () => {
  const cloud = new MemoryStorage('webdav');
  const [author, reader, legacy, fresh] = await Promise.all(
    ['image-author', 'image-reader', 'legacy-cleaner', 'new-reader'].map(id => initDevice(id, cloud)),
  );
  const { noteId, path, versionId } = await onDevice(author!, async ({ host, storage }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: '原题', content_md: '初稿' } });
    const image = await host.invoke<{ relative_path: string }>('notes_save_asset', {
      noteId: note.id, base64Data: 'data:image/png;base64,' + Buffer.from('original bytes').toString('base64'),
    });
    const path = image.relative_path;
    await host.invoke('notes_update', { note: { id: note.id, content_md: `![题图](${path})` } });
    const db = storage.database('vfs');
    const versionId = db.pluck<string>(`SELECT version_id FROM note_document_revisions
      WHERE note_id = ? AND content_md LIKE '%notes_assets%' ORDER BY seq DESC LIMIT 1`, [note.id])!;
    await host.invoke('notes_history_set_pinned', { noteId: note.id, versionId, pinned: true });
    await host.invoke('notes_update', { note: { id: note.id, content_md: '请参见历史版本' } });
    db.run("UPDATE note_document_revisions SET asset_refs_json='[]' WHERE version_id=?", [versionId]);
    expect(await host.invoke('notes_assets_scan_orphans', {})).not.toContain(path);
    await expect(host.invoke('data_governance_mark_asset_deleted', { cloudConfig: {}, key: 'active/' + path, size: 14 }))
      .rejects.toContain('仍在使用此附件');
    await syncDevice(host, 'upload');
    return { noteId: note.id, path, versionId };
  });
  await onDevice(reader!, async ({ host }) => syncDevice(host, 'download'));
  await onDevice(legacy!, async ({ host }) => {
    await host.invoke('data_governance_mark_asset_deleted', { cloudConfig: {}, key: 'active/' + path, size: 14 });
  });
  for (const device of [reader!, fresh!]) await onDevice(device, async ({ host, storage }) => {
    if (device === reader) {
      expect(await host.invoke('data_governance_run_sync', { direction: 'bidirectional' })).toMatchObject({ success: true });
    } else await syncDevice(host, 'download');
    expect(await host.invoke('notes_history_get', { noteId, versionId })).toMatchObject({ pinned: true, content_md: `![题图](${path})` });
    expect(readFileSync(join(storage.locations.activeDir, path), 'utf8')).toBe('original bytes');
    expect(await host.invoke('data_governance_list_unsynced_items', { cloudConfig: {} })).toMatchObject({ totalUnsynced: 0 });
  });
}, 120_000);

it.each([false, true])('restores the actual remote body after cloud trash wins over an offline edit, including a historical owner (%s)', async legacyOwner => {
  const cloud = new MemoryStorage('webdav');
  const origin = await initDevice('origin', cloud);
  const editor = await initDevice('editor', cloud);
  const fresh = await initDevice('fresh', cloud);
  const { id, purge } = await onDevice(origin, async ({ host, storage }) => {
    const create = (title: string) => host.invoke<{ id: string }>('notes_create', { note: { title, content_md: title } });
    const { id } = await create('云端原文');
    const purge = (await create('彻底删除')).id;
    const resource = storage.database('vfs').pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [id])!;
    if (legacyOwner) storage.database('vfs').run("UPDATE resources SET source_id='legacy-note' WHERE id=?1", [resource]);
    await host.invoke('notes_relation_put', { request: { id: 'self', note_id: id, block_id: null,
      type: 'source', resource_id: resource, locator: { type: 'whole' } } });
    await syncDevice(host, 'upload');
    return { id, purge };
  });
  await onDevice(editor, async ({ host }) => syncDevice(host, 'download'));
  await onDevice(origin, async ({ host }) => {
    for (const note of [id, purge]) await host.invoke('notes_delete', { id: note });
    await syncDevice(host, 'upload');
  });
  await onDevice(editor, async ({ host, storage }) => {
    await host.invoke('notes_update', { note: { id, content_md: '离线修改' } });
    await syncDevice(host, 'bidirectional', 'manual');
    await resolveDeviceRecord(host, 'vfs', 'notes', id, 'keep_cloud');
    await host.invoke('notes_hard_delete', { id: purge, subject: null });
    expect(storage.database('vfs').pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
    await syncDevice(host, 'upload');
  });
  await onDevice(fresh, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.pluck('SELECT deleted_at FROM notes WHERE id=?1', [id])).toBeTruthy();
    expect(db.pluck('SELECT COUNT(*) FROM notes WHERE id=?1', [purge])).toBe(0);
    await host.invoke('notes_restore', { id });
    expect(await host.invoke('notes_get', { id })).toMatchObject({ content_md: '云端原文' });
    expect(await host.invoke('notes_relation_list', { noteId: id })).toMatchObject([{ id: 'self', invalidated_at: null }]);
    await syncDevice(host, 'upload');
  });
  for (const device of [origin, editor]) await onDevice(device, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(await host.invoke('notes_get', { id })).toMatchObject({ content_md: '云端原文' });
    expect(await host.invoke('notes_relation_list', { noteId: id })).toMatchObject([{ id: 'self', invalidated_at: null }]);
    expect(storage.database('vfs').all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 120_000);

it('quarantines even forced deletes of backup-only study time without copying the local baseline', async () => {
  const device = await initDevice('protected-study-time', new MemoryStorage());
  await onDevice(device, async ({ storage }) => {
    const db = storage.database('vfs');
    db.run("INSERT INTO study_time_daily VALUES ('2026-01-01',2400,1767225600000)");
    const invalid: EngineChange = { database_name: 'vfs', table_name: 'study_time_daily', record_id: '2026-01-01',
      operation: 'Delete', data: null, changed_at: '2026-01-02T00:00:00Z' };
    const result = applyDownloadedChangesToDatabases(storage, [invalid], 'UseCloud', device.deviceId);
    expect(result).toMatchObject({ total_failed: 1, total_success: 0 });
    expect(db.pluck('SELECT seconds FROM study_time_daily')).toBe(2400);
    expect(db.get('SELECT table_name,baseline_json FROM __sync_quarantine')).toEqual({
      table_name: 'study_time_daily', baseline_json: null,
    });
  });
});

it('propagates an existing database open failure on the full enumeration pass', async () => {
  const device = await initDevice('pairing-open-error', new MemoryStorage());
  await onDevice(device, async ({ storage }) => {
    const openFile = storage.openFile.bind(storage);
    let vfsOpens = 0;
    const open = vi.spyOn(storage, 'openFile').mockImplementation((path, options) => {
      if (path === storage.pathOf('vfs') && ++vfsOpens === 2) throw new Error('simulated database open failure');
      return openFile(path, options);
    });
    try {
      await expect(collectFullSnapshotChanges(storage, null))
        .rejects.toThrow('打开全量同步数据库 vfs 失败: simulated database open failure');
    } finally { open.mockRestore(); }
  });
});

it('holds conflicted notes and linked rows out of both pending uploads and pairing snapshots', async () => {
  const device = await initDevice('pairing-conflicts', new MemoryStorage());
  await onDevice(device, async ({ host, storage }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Conflict', content_md: 'Live body' } });
    const unrelated = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Other note', content_md: 'Independent body' } });
    const vfs = storage.database('vfs');
    const liveResId = vfs.pluck<string>('SELECT resource_id FROM notes WHERE id = ?1', [note.id])!;
    const revisions = vfs.all<{ version_id: string }>('SELECT version_id FROM note_document_revisions WHERE note_id = ?1', [note.id]);
    expect(revisions.length).toBeGreaterThan(0);
    vfs.exec(`INSERT INTO resources (id, hash, type, data, created_at, updated_at) VALUES
      ('recorded-local', 'test-local-hash', 'note', 'Recorded local body', 1, 1),
      ('recorded-cloud', 'test-cloud-hash', 'note', 'Recorded cloud body', 1, 1),
      ('resource-only-conflict', 'test-direct-hash', 'note', 'Independent resource conflict', 1, 1)`);
    vfs.run(`INSERT INTO __sync_conflicts (table_name, record_id, side, data_json) VALUES
      ('notes', ?1, 'local', ?2), ('notes', ?1, 'cloud', ?3), ('resources', 'resource-only-conflict', 'cloud', '{}')`,
    [note.id, JSON.stringify({ resource_id: 'recorded-local' }), JSON.stringify({ resource_id: 'recorded-cloud' })]);
    // A directly conflicted dependency must stay blocked even when its parent note is enriched.
    vfs.run(`INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
      VALUES ('note_document_formats', ?1, 'cloud', '{}')`, [unrelated.id]);
    const held: [string, string][] = [
      ['notes', note.id], ['note_document_formats', note.id], ['note_document_formats', unrelated.id],
      ...[liveResId, 'recorded-local', 'recorded-cloud', 'resource-only-conflict'].map(id => ['resources', id] as [string, string]),
      ...revisions.map(row => ['note_document_revisions', row.version_id] as [string, string]),
    ];
    const find = (changes: EngineChange[], table: string, id: string) => changes.filter(change => (
      change.database_name === 'vfs' && change.table_name === table && change.record_id === id
    ));

    const pending = await collectSyncChanges(storage, null);
    expect(find(pending, 'notes', unrelated.id)).toHaveLength(1);
    for (const [table, id] of held) expect(find(pending, table, id)).toHaveLength(0);

    vfs.run('UPDATE __change_log SET sync_version = 1');
    const snapshot = await collectFullSnapshotChanges(storage, null);
    expect(find(snapshot, 'notes', unrelated.id)).toEqual([expect.objectContaining({ change_log_id: null })]);
    for (const [table, id] of held) expect(find(snapshot, table, id)).toHaveLength(0);

    vfs.run("UPDATE __sync_conflicts SET resolved_at = datetime('now')");
    const resolved = await collectFullSnapshotChanges(storage, null);
    for (const [table, id] of held) expect(find(resolved, table, id)).toHaveLength(1);
  });
});

it('holds owning notes and direct resource relations out of pairing when only the resource is conflicted', async () => {
  const cloud = new MemoryStorage();
  const sender = await initDevice('resource-conflict-sender', cloud);
  const receiver = await initDevice('resource-conflict-receiver', cloud);
  await onDevice(sender, async ({ host, storage }) => {
    const first = await host.invoke<{ id: string }>('notes_create', { note: { title: 'First', content_md: 'Disputed' } });
    const second = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Second', content_md: 'Also disputed' } });
    const unrelated = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Other', content_md: 'Independent' } });
    const vfs = storage.database('vfs');
    const resourceId = vfs.pluck<string>('SELECT resource_id FROM notes WHERE id = ?1', [first.id])!;
    vfs.run('UPDATE notes SET resource_id = ?1 WHERE id = ?2', [resourceId, second.id]);
    vfs.run(`INSERT INTO note_learning_relations
      (id, note_id, relation_type, resource_id, locator_json, created_at, updated_at)
      VALUES ('held-relation', ?1, 'source', ?3, '{}', datetime('now'), datetime('now')),
             ('direct-relation', ?2, 'source', ?3, '{}', datetime('now'), datetime('now'))`, [second.id, unrelated.id, resourceId]);
    vfs.run(`INSERT INTO __sync_conflicts (table_name, record_id, side, data_json)
      VALUES ('resources', ?1, 'cloud', '{}')`, [resourceId]);
    const held = new Set([
      `resources/${resourceId}`, `notes/${first.id}`, `notes/${second.id}`,
      `note_document_formats/${first.id}`, `note_document_formats/${second.id}`, 'note_learning_relations/held-relation',
      'note_learning_relations/direct-relation',
      ...vfs.all<{ version_id: string }>(
        'SELECT version_id FROM note_document_revisions WHERE note_id IN (?1, ?2)', [first.id, second.id],
      ).map(row => `note_document_revisions/${row.version_id}`),
    ]);
    const key = (change: EngineChange) => `${change.table_name}/${change.record_id}`;

    const pending = await collectSyncChanges(storage, null);
    expect(pending.some(change => held.has(key(change)))).toBe(false);
    const marked = markDownloadSupersededKeys(storage, captureDownloadPendingWatermarks(storage),
      new Set([`notes\u001f${first.id}`, 'note_learning_relations\u001fdirect-relation', `notes\u001f${unrelated.id}`]),
      new Set([`resources\u001f${resourceId}`]));
    expect(marked.get('vfs')).toEqual(vfs.all<{ id: number }>(
      `SELECT id FROM __change_log WHERE table_name='notes' AND record_id=?1 AND sync_version > 0`, [unrelated.id],
    ).map(row => row.id));
    expect(marked.get('vfs')).toHaveLength(1);
    vfs.run('UPDATE __change_log SET sync_version = 1');
    const snapshot = (await collectFullSnapshotChanges(storage, null)).filter(change => change.database_name === 'vfs');
    expect(snapshot.some(change => held.has(key(change)))).toBe(false);
    const destination = createStorageService({ baseDir: receiver.dir, dataLocalDir: receiver.dir });
    try {
      const result = await applyDownloadedChangesToDatabases(destination, snapshot, 'UseCloud', receiver.deviceId,
        { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });
      expect(result).toMatchObject({ total_failed: 0, db_errors: [] });
      expect(destination.database('vfs').pluck('SELECT title FROM notes WHERE id = ?1', [unrelated.id])).toBe('Other');
    } finally {
      destination.dispose();
    }

    vfs.run("UPDATE __sync_conflicts SET resolved_at = datetime('now')");
    const resolved = (await collectFullSnapshotChanges(storage, null)).map(key);
    expect(resolved).toEqual(expect.arrayContaining([...held]));
  });
});

it('keeps both colon-containing composite keys and deduplicates mixed encodings in snapshots', async () => {
  const device = await initDevice('pairing-composite-keys', new MemoryStorage());
  await onDevice(device, async ({ storage }) => {
    const chat = storage.database('chat_v2');
    chat.exec(`INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at)
      VALUES ('session1', 'general_chat', datetime('now'), datetime('now')),
             ('course:week', 'general_chat', datetime('now'), datetime('now')),
             ('course', 'general_chat', datetime('now'), datetime('now'))`);
    const tags = ['chapter:2', '  chapter: "three"\t  '];
    for (const tag of tags) {
      chat.run("INSERT INTO chat_v2_session_tags (session_id, tag) VALUES ('session1', ?1)", [tag]);
    }
    chat.run(`INSERT INTO chat_v2_session_mistakes (session_id, mistake_id, created_at) VALUES
      ('session1', 'chapter:2', datetime('now')), ('session1', 'chapter:3', datetime('now')),
      ('session1', 'chapter:4', datetime('now')), ('course:week', '42', datetime('now')),
      ('course', 'week:42', datetime('now'))`);
    chat.run(`UPDATE __change_log SET sync_version = 1 WHERE record_id IN
      (replace(json_array('session1', 'chapter:2'), ':', ?1),
       replace(json_array('course:week', '42'), ':', ?1),
       replace(json_array('course', 'week:42'), ':', ?1))`, [String.raw`\u003a`]);
    const jsonPendingId = String.raw`["session1", "chapter\u003a3"]`;
    chat.run(`UPDATE __change_log SET record_id = ?1 WHERE record_id = ?2`,
      [jsonPendingId, String.raw`["session1","chapter\u003a3"]`]);
    chat.run(`UPDATE __change_log SET sync_version = 1
      WHERE table_name = 'chat_v2_session_tags' AND record_id = json_object('session_id', 'session1', 'tag', ?1)`, [tags[0]!]);
    const mistakes = storage.database('mistakes');
    mistakes.exec(`INSERT INTO mistakes
      (id, created_at, updated_at, question_images, analysis_images, user_question, ocr_text, tags, mistake_type, status)
      VALUES ('chapter:2', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '[]', '[]', '', '', '[]', 'other', 'pending');
      INSERT INTO review_sessions (id, title, start_date, end_date) VALUES ('review1', 'Review', '2026-01-01', '2026-01-02');
      INSERT INTO review_session_mistakes (session_id, mistake_id, added_at) VALUES ('review1', 'chapter:2', '2026-01-02T00:00:00Z');
      UPDATE __change_log SET sync_version = 1 WHERE table_name = 'review_session_mistakes';`);

    const pending = await collectSyncChanges(storage, null);
    const snapshot = await collectFullSnapshotChanges(storage, null);
    const tagChanges = snapshot.filter(change => change.table_name === 'chat_v2_session_tags');
    const expectedIds = chat.all<{ record_id: string }>(
      "SELECT record_id FROM __change_log WHERE table_name = 'chat_v2_session_tags' ORDER BY id",
    ).map(row => row.record_id);
    expect(tagChanges).toHaveLength(tags.length);
    expect(tagChanges.find(change => change.record_id === expectedIds[0])).toMatchObject({
      data: { session_id: 'session1', tag: tags[0] }, change_log_id: null, operation: 'Insert',
    });
    expect(tagChanges.find(change => change.record_id === expectedIds[1]))
      .toEqual(pending.find(change => change.table_name === 'chat_v2_session_tags' && change.record_id === expectedIds[1]));
    const pendingMistakes = pending.filter(change => change.table_name === 'chat_v2_session_mistakes');
    expect(pendingMistakes).toEqual([
      expect.objectContaining({ record_id: jsonPendingId, data: expect.objectContaining({ mistake_id: 'chapter:3' }) }),
      expect.objectContaining({ record_id: String.raw`["session1","chapter\u003a4"]`, data: expect.objectContaining({ mistake_id: 'chapter:4' }) }),
    ]);
    expect(snapshot.filter(change => change.table_name === 'chat_v2_session_mistakes')).toEqual([
      ...pendingMistakes,
      ...[
        ['session1', 'chapter:2'], ['course:week', '42'], ['course', 'week:42'],
      ].map(([session_id, mistake_id]) => expect.objectContaining({
        record_id: JSON.stringify([session_id, mistake_id]).replaceAll(':', String.raw`\u003a`), change_log_id: null,
        data: expect.objectContaining({ session_id, mistake_id }),
      })),
    ]);
    expect(snapshot.filter(change => change.table_name === 'review_session_mistakes')).toEqual([
      expect.objectContaining({ record_id: String.raw`["review1","chapter\u003a2"]`, change_log_id: null, changed_at: '2026-01-02T00:00:00Z',
        data: expect.objectContaining({ mistake_id: 'chapter:2' }) }),
    ]);
  });
});

it.each([false, true])('keeps a body saved after a cloud overwrite (independent metadata edit: %s)', async independentlyEdited => {
  const device = await initDevice('conflict-local-body-save', new MemoryStorage());
  const acl = CapabilityAcl.fromDirectory('darwin');
  await onDevice(device, async ({ host, storage }) => {
    const { id } = await host.invoke<{ id: string }>('notes_create', {
      note: { title: 'Local', content_md: 'OLD' },
    });
    const vfs = storage.database('vfs');
    const local = getRecordData(vfs, 'notes', id, 'id');
    assert(isJsonObject(local));
    const changedAt = new Date(Date.parse(String(local.updated_at)) + 1).toISOString();
    const apply = await applyDownloadedChangesToDatabases(storage, [{
      table_name: 'notes', record_id: id, operation: 'Update', changed_at: changedAt,
      data: { ...local, title: 'Cloud', tags: '["cloud"]', updated_at: changedAt },
      database_name: 'vfs', change_log_id: null, source_device_id: 'cloud',
    }], 'UseCloud', device.deviceId, { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });
    expect(apply).toMatchObject({ total_success: 1, total_conflicts: 2, total_failed: 0 });
    expect(await host.invoke('notes_get', { id })).toMatchObject({ title: 'Cloud', tags: ['cloud'] });
    const args = { databaseName: 'vfs', tableName: 'notes', recordId: id };
    await expect(host.invoke('data_governance_get_record_conflict_local_data', args,
      { window: 'main', webview: 'browser-content' })).rejects.toContain('not allowed');

    await host.invoke('notes_update', { note: { id, content_md: 'NEW' } });
    const live = vfs.one<{ resource_id: string; updated_at: string }>('SELECT resource_id, updated_at FROM notes WHERE id=?1', [id]);
    expect(live.resource_id).not.toBe(local.resource_id);
    expect(live.updated_at).not.toBe(changedAt);
    if (independentlyEdited) await host.invoke('notes_update', { note: { id, tags: ['independent'] } });
    const conflicts = await host.invoke<Array<{ id: number }>>('data_governance_list_record_conflicts', {});
    expect(conflicts).toHaveLength(2);
    await expect(host.invoke('data_governance_get_record_conflict_local_data', args)).resolves.toMatchObject({ data_json: expect.any(String) });
    await host.invoke('data_governance_resolve_record_conflict', {
      ...args, resolution: 'keep_local', expectedConflictIds: conflicts.map(conflict => conflict.id),
    });

    expect(await host.invoke('notes_get', { id })).toMatchObject({
      title: 'Local', content_md: 'NEW', tags: independentlyEdited ? ['independent'] : [],
    });
    expect(vfs.pluck('SELECT resource_id FROM notes WHERE id=?1', [id])).toBe(live.resource_id);
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
  }, { acl });
});

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  '%s ignores old untargeted pairing flags and resumes explicit initialization after a failed manifest', async command => {
    const cloud = new MemoryStorage('webdav');
    const device = await initDevice('pairing-source', cloud);
    await onDevice(device, async ({ host, storage, settings }) => {
      await host.invoke('notes_create', { note: { title: 'Pairing note', content_md: 'snapshot body' } });
      // The note can only be collected by the full enumeration.
      storage.database('vfs').run('UPDATE __change_log SET sync_version = 1');
      settings.save(FULL_SNAPSHOT_PUSH_SETTING_KEY, 'true');
      const upload = () => host.invoke<SyncResponse>(command, { direction: 'upload' });
      await expect(upload()).rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REQUIRED');
      const run = () => host.invoke<SyncResponse>(command, { direction: 'initialize_empty' });

      const openFile = storage.openFile.bind(storage);
      const open = vi.spyOn(storage, 'openFile').mockImplementation((path, options) => {
        const db = openFile(path, options);
        if (path === storage.pathOf('vfs')) {
          const all = db.all.bind(db);
          vi.spyOn(db, 'all').mockImplementation((query, ...args) => {
            if (typeof query === 'string' && /^SELECT "id", \w+ AS _snapshot_ts FROM "notes"/.test(query)) {
              throw new Error('simulated notes SELECT failure');
            }
            return all(query, ...args);
          });
        }
        return db;
      });
      try {
        await expect(run()).rejects.toContain('枚举全量同步表 vfs.notes 失败: simulated notes SELECT failure');
        expect(settings.get(FULL_SNAPSHOT_PUSH_SETTING_KEY)).toBe('true');
        expect(cloud.bytes(deviceManifestKey(device.deviceId))).toBeNull();
      } finally { open.mockRestore(); }

      const put = cloud.put.bind(cloud);
      const failingPut = vi.spyOn(cloud, 'put').mockImplementation(async (key, data) => {
        if (key === deviceManifestKey(device.deviceId)) throw new Error('simulated manifest PUT failure');
        await put(key, data);
      });
      try {
        const failure = await run().catch(error => String(error));
        expect(typeof failure === 'string' ? failure : failure.error_message).toContain('simulated manifest PUT failure');
        expect(settings.get(FULL_SNAPSHOT_PUSH_SETTING_KEY)).toBe('true');
      } finally { failingPut.mockRestore(); }

      // The verified first shard survived. It is no longer an empty root:
      // ordinary upload can finish its manifest without replaying the rows.
      await expect(run()).rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REFUSED');
      const snapshot = await upload();
      expect(snapshot.success).toBe(true);
      expect(snapshot.changes_uploaded).toBe(0);
      expect(cloud.bytes(deviceManifestKey(device.deviceId))).not.toBeNull();
      expect(settings.get(FULL_SNAPSHOT_PUSH_SETTING_KEY)).toBeNull();
    });
    await onDevice(await initDevice('pairing-reader', cloud), async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).changes_downloaded).toBeGreaterThan(0);
      expect(storage.database('vfs').all('SELECT n.title,r.data FROM notes n JOIN resources r ON r.id=n.resource_id'))
        .toEqual([{ title: 'Pairing note', data: 'snapshot body' }]);
    });
  },
);

it('cancels only copied outboxes and recoverable deletion intents when restoring the VFS and chat databases', async () => {
  await onDevice(await initDevice('restore-queues', new MemoryStorage('webdav')), async ({ host, storage }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: '保留', content_md: '离线正文' } });
    for (const name of ['vfs', 'chat_v2'] as const) {
      const db = storage.database(name);
      const kinds = name === 'vfs' ? ['asset', 'blob'] : ['workspace'];
      for (const kind of kinds) {
        const entity = kind === 'asset' ? 'active/notes_assets/a.png' : kind === 'workspace' ? 'ws_original' : 'b'.repeat(64);
        const column = kind === 'asset' ? 'key' : kind === 'workspace' ? 'workspace_id' : 'hash';
        db.run(`INSERT INTO __${kind}_deletion_queue(${column}) VALUES (?)`, [entity]);
        for (const state of ['ready', 'prepared', 'published']) {
          db.run(`INSERT INTO __file_deletion_journal (operation_id,target_kind,entity_key,local_path,state,prepared_at)
            VALUES (?,?,?,? ,?, '2026-12-01T12:00:00Z')`, [kind + state, kind, entity, '/previous-device/asset', state]);
        }
      }
      // Activation can be resumed after any individual database commits.
      db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
      db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
      for (const kind of kinds) {
        expect(db.pluck(`SELECT COUNT(*) FROM __${kind}_deletion_queue`)).toBe(0);
        expect(db.pluck("SELECT COUNT(*) FROM __file_deletion_journal WHERE target_kind=? AND state='cancelled' AND cancelled_at IS NOT NULL AND published_at IS NULL", [kind])).toBe(2);
        expect(db.pluck("SELECT operation_id FROM __file_deletion_journal WHERE target_kind=? AND state='published'", [kind])).toBe(kind + 'published');
      }
    }
    expect(await host.invoke('notes_get', { id: note.id })).toMatchObject({ content_md: '离线正文' });
  });
});

import './local-runtime-fixture.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import notes from '../../notes/index.ts';
import syncSupport from '../../sync-support/index.ts';
import sync from '../index.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: test harness shares MemoryStorage fake
import { configureNotesRepository } from '../../notes/repository/notes.ts';
import type { SyncAuditRequest } from '../../backup/api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { collectFullSnapshotChanges, collectSyncChanges } from '../src/collect-sync-changes.ts';
import { setLocalRuntime } from '../src/local-runtime.ts';
import { nodeLocalRuntime } from '../src/local-runtime.node.ts';
import { captureDownloadPendingWatermarks, markDownloadSupersededKeys, partitionUploadCandidatesAfterDownload } from '../src/record-progress.ts';
import { getPendingBreakdown } from '../src/status.ts';
import { deviceManifestKey } from '../src/remote-manifest.ts';
import { FULL_SNAPSHOT_PUSH_SETTING_KEY } from '../src/run-sync.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from '../repository/record-data.ts';
import { applyDownloadedChangesToDatabases } from '../repository/apply-databases.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';

interface DeviceSpec {
  deviceId: string;
  dir: string;
  cloud: MemoryStorage;
  audits: SyncAuditRequest[];
}

interface SyncResponse {
  success: boolean;
  changes_uploaded: number;
  changes_downloaded: number;
  conflicts_detected: number;
  skipped_changes?: number;
  error_message?: string | null;
}

const dirs: string[] = [];

afterEach(() => {
  configureNotesRepository(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function initDevice(deviceId: string, cloud: MemoryStorage): Promise<DeviceSpec> {
  const dir = mkdtempSync(join(tmpdir(), `sync-converge-${deviceId}-`));
  dirs.push(dir);
  const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  try {
    await storage.migrations.runAll();
  } finally {
    storage.dispose();
  }
  return { deviceId, dir, cloud, audits: [] };
}

async function onDevice<T>(
  spec: DeviceSpec,
  work: (ctx: {
    host: Awaited<ReturnType<typeof createTestHost>>;
    storage: ReturnType<typeof createStorageService>;
    settings: ReturnType<typeof createSettingsStore>;
  }) => Promise<T>,
  options?: { createStorage?: () => Promise<CloudStorage>; acl?: CapabilityAcl },
): Promise<T> {
  const storage = createStorageService({ baseDir: spec.dir, dataLocalDir: spec.dir });
  const settings = createSettingsStore({
    db: () => storage.database('mistakes'),
    secureStore: () => null,
    isSensitiveKey: () => false,
  });
  const backupCrypto = createBackupCrypto();
  const cloudConfig = {
    provider: 'webdav',
    root: 'sync',
    webdav: { endpoint: 'https://dav.example.com', username: 'u' },
  };
  const permit = { release: () => undefined };
  let cancelSignal: AbortSignal | null = null;

  const host = await createTestHost({
    app: { dataDir: spec.dir },
    acl: options?.acl,
    provide: {
      storage,
      settings,
      paths: {
        deviceId: async () => spec.deviceId,
        dataSpaceDeviceId: async () => spec.deviceId,
        appDataDir: spec.dir,
      },
      secrets: {
        backup: backupCrypto,
        openStore: () => ({
          getCloudCredentials: async () => null,
          saveCloudCredentials: async () => undefined,
          deleteCloudCredentials: async () => undefined,
        }),
      },
      nativeCompression: compression,
      syncProvider: {
        createStorage: options?.createStorage ?? (async () => spec.cloud as unknown as CloudStorage),
        setStatusHook: () => undefined,
        clearStatusHook: () => undefined,
        setCancelToken: (s: AbortSignal) => { cancelSignal = s; },
        clearCancelToken: () => { cancelSignal = null; },
        isSyncCancelled: () => cancelSignal?.aborted ?? false,
      },
      vfsDatabase: { isInMaintenanceMode: () => false },
      agentWorkspace: {
        enterMaintenanceMode: async () => undefined,
        exitMaintenanceMode: () => undefined,
      },
      backup: {
        hydrateCloudConfig: async () => undefined,
        tryAcquireOperation: () => permit,
        acquireOperation: async () => permit,
        syncCommandPorts: () => ({
          limiter: { tryAcquire: () => permit, acquire: async () => permit },
          loadHydratedCloudConfig: async () => cloudConfig,
          saveSyncAudit: (req: SyncAuditRequest) => { spec.audits.push(req); },
        }),
      },
      mastery: {
        recomputeAllStatesWithConn: () => 0,
        syncAllLearnerProfiles: () => 0,
      },
    },
  });

  try {
    await host.install(vfsRepos, notes, syncSupport, sync);
    return await work({ host, storage, settings });
  } finally {
    configureNotesRepository(null);
    await host.dispose();
    storage.dispose();
  }
}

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
  '%s keeps pending owners and direct relations when the pull first defers their resource', async command => {
    const cloud = new MemoryStorage();
    const sender = await initDevice('same-round-resource-sender', cloud);
    const receiver = await initDevice('same-round-resource-receiver', cloud);
    const { id, resourceId } = await onDevice(sender, async ({ host, storage }) => {
      const { id } = await host.invoke<{ id: string }>('notes_create', { note: { title: 'Original', content_md: 'Original' } });
      expect(await host.invoke<SyncResponse>(command, { direction: 'upload', strategy: 'keep_latest' })).toMatchObject({ success: true });
      return { id, resourceId: storage.database('vfs').pluck<string>('SELECT resource_id FROM notes WHERE id=?1', [id])! };
    });
    let independentId: string;
    await onDevice(receiver, async ({ host, storage }) => {
      expect(await host.invoke<SyncResponse>(command, { direction: 'download', strategy: 'keep_latest' })).toMatchObject({ success: true });
      await host.invoke('notes_update', { note: { id, title: 'Pending' } });
      independentId = (await host.invoke<{ id: string }>('notes_create', { note: { title: 'Independent', content_md: 'Independent' } })).id;
      storage.database('vfs').run(`INSERT INTO note_learning_relations
        (id, note_id, relation_type, resource_id, locator_json, created_at, updated_at)
        VALUES ('direct-relation', ?1, 'source', ?2, '{}', datetime('now'), datetime('now'))`, [independentId, resourceId]);
    });
    await onDevice(sender, async ({ host, storage }) => {
      storage.database('vfs').run("UPDATE resources SET data='Cloud', updated_at=updated_at+1000 WHERE id=?1", [resourceId]);
      expect(await host.invoke<SyncResponse>(command, { direction: 'upload', strategy: 'keep_latest' })).toMatchObject({ success: true });
    });
    await onDevice(receiver, async ({ host, storage }) => {
      const vfs = storage.database('vfs');
      const held = [['notes', id], ['note_learning_relations', 'direct-relation']] as const;
      const pending = await collectSyncChanges(storage, null);
      for (const [table, record] of held) {
        expect(pending).toContainEqual(expect.objectContaining({ table_name: table, record_id: record }));
      }
      const response = await host.invoke<SyncResponse>(command, { direction: 'bidirectional', strategy: 'keep_latest' });
      expect(response).toMatchObject({ success: true, conflicts_detected: 2 });
      expect(vfs.all('SELECT DISTINCT table_name, record_id FROM __sync_conflicts WHERE resolved_at IS NULL'))
        .toEqual([{ table_name: 'resources', record_id: resourceId }]);
      for (const [table, record] of held) {
        expect(vfs.pluck(`SELECT sync_version FROM __change_log
          WHERE table_name=?1 AND record_id=?2 ORDER BY id DESC LIMIT 1`, [table, record])).toBe(0);
      }
    });
    await onDevice(sender, async ({ host, storage }) => {
      expect(await host.invoke<SyncResponse>(command, { direction: 'download', strategy: 'keep_latest' })).toMatchObject({ success: true });
      const vfs = storage.database('vfs');
      expect(vfs.pluck('SELECT title FROM notes WHERE id=?1', [id])).toBe('Original');
      expect(vfs.pluck('SELECT title FROM notes WHERE id=?1', [independentId])).toBe('Independent');
      expect(vfs.pluck("SELECT COUNT(*) FROM note_learning_relations WHERE id='direct-relation'")).toBe(0);
    });
  },
);

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
  '%s retains the pairing snapshot until enumeration and manifest publication both succeed', async command => {
    const cloud = new MemoryStorage('webdav');
    const device = await initDevice('pairing-source', cloud);
    await onDevice(device, async ({ host, storage, settings }) => {
      await host.invoke('notes_create', { note: { title: 'Pairing note', content_md: 'snapshot body' } });
      // The note can only be collected by the full enumeration.
      storage.database('vfs').run('UPDATE __change_log SET sync_version = 1');
      settings.save(FULL_SNAPSHOT_PUSH_SETTING_KEY, 'true');
      const run = () => host.invoke<SyncResponse>(command, { direction: 'upload' });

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

      const snapshot = await run();
      expect(snapshot.success).toBe(true);
      expect(snapshot.changes_uploaded).toBeGreaterThan(0);
      expect(cloud.bytes(deviceManifestKey(device.deviceId))).not.toBeNull();
      expect(settings.get(FULL_SNAPSHOT_PUSH_SETTING_KEY)).toBeNull();
    });
  },
);

describe('G30 download-superseded and non-RowSync pending count convergence to 0', () => {
  it('partitions download-superseded changes separately from deferred conflicts without marking deferred conflict rows', () => {
    const mkChange = (
      id: number,
      table_name: string,
      record_id: string,
      data: EngineChange['data'] = { id: record_id },
    ): EngineChange => ({
      table_name,
      record_id,
      operation: 'Update',
      data,
      changed_at: '2026-11-25T10:00:00Z',
      change_log_id: id,
      database_name: 'vfs',
      suppress_change_log: null,
      source_device_id: null,
      source_seq: null,
    });

    const enriched: EngineChange[] = [
      mkChange(1, 'notes', 'note-overwritten', { id: 'note-overwritten', resource_id: 'res-overwritten' }),
      mkChange(2, 'resources', 'res-overwritten'),
      mkChange(3, 'notes', 'note-conflict', { id: 'note-conflict', resource_id: 'res-conflict' }),
      mkChange(4, 'resources', 'res-conflict'),
      mkChange(5, 'note_document_formats', 'note-conflict'),
      mkChange(6, 'notes', 'note-local-only', { id: 'note-local-only', resource_id: 'res-local-only' }),
      mkChange(7, 'chat_v2_session_mistakes', 's:chapter-2'),
      mkChange(8, 'chat_v2_session_mistakes', '["s","chapter-3"]'),
      mkChange(6, 'note_learning_relations', 'direct-relation', { note_id: 'note-local-only', resource_id: 'res-held' }),
    ];
    const appliedKeys = new Set(['notes\u001fnote-overwritten', 'resources\u001fres-overwritten', 'resources\u001fres-conflict',
      'chat_v2_session_mistakes\u001f["s","chapter-2"]']);
    const deferredConflictKeys = new Set(['notes\u001fnote-conflict', 'chat_v2_session_mistakes\u001fs:chapter-3', 'resources\u001fres-held']);

    const { toUpload, supersededByDownload, toMark } = partitionUploadCandidatesAfterDownload(
      enriched,
      appliedKeys,
      deferredConflictKeys,
    );
    expect(toUpload.map(c => c.change_log_id)).toEqual([6]);
    expect(supersededByDownload.map(c => c.change_log_id)).toEqual([1, 2, 7]);
    expect(toMark.map(c => c.change_log_id)).toEqual([1, 2, 7]);
  });

  it('converges pending changes to 0 across bidirectional progress sync, plain sync, and download sync when remote overwrites local pending rows (even when filtered.length === 0)', async () => {
    for (const command of ['data_governance_run_sync_with_progress', 'data_governance_run_sync'] as const) {
      const cloud = new MemoryStorage('webdav');
      const devA = await initDevice(`dev-a-${command}`, cloud);
      const devB = await initDevice(`dev-b-${command}`, cloud);

      const noteId = await onDevice(devA, async ({ host }) => {
        const created = await host.invoke<{ id: string }>('notes_create', {
          note: { title: 'Converge Note', content_md: 'v1' },
        });
        const push = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(push).toMatchObject({ success: true, error_message: null });
        return created.id;
      });

      await onDevice(devB, async ({ host }) => {
        const pull = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(pull).toMatchObject({ success: true, error_message: null });
      });

      // Device B makes local edits (creating pending RowSync __change_log rows) AND has stale non-RowSync rows
      await onDevice(devB, async ({ host, storage }) => {
        await host.invoke('notes_update', {
          note: { id: noteId, content_md: 'B_LOCAL_SUPERSEDED' },
        });
        const vfs = storage.database('vfs');
        vfs.run(
          "INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES ('note_tags', 'n1:tag', 'INSERT', 0), ('qbank_practice_drafts', 'd1', 'UPDATE', 0)",
        );
        const mistakes = storage.database('mistakes');
        mistakes.run(
          "INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES ('settings', 'theme', 'UPDATE', 0)",
        );
        const beforeStatus = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
        expect(beforeStatus.total_pending_changes).toBeGreaterThan(0);
      });

      await new Promise(resolve => setTimeout(resolve, 15));

      // Device A updates the exact same note and pushes to cloud
      await onDevice(devA, async ({ host }) => {
        await host.invoke('notes_update', {
          note: { id: noteId, content_md: 'A_CLOUD_AUTHORITATIVE' },
        });
        const push = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'keep_latest',
        });
        expect(push).toMatchObject({ success: true, error_message: null });
      });

      // Device B syncs with use_cloud: remote overwrites local note+resource -> filtered.length === 0!
      // All download-superseded local __change_log rows AND stale non-RowSync rows MUST converge to 0!
      await onDevice(devB, async ({ host, storage }) => {
        const sync1 = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(sync1).toMatchObject({
          success: true,
          error_message: null,
        });
        expect(sync1.changes_downloaded).toBeGreaterThan(0);

        const status1 = await host.invoke<{ total_pending_changes: number; has_pending_changes: boolean }>(
          'data_governance_get_sync_status',
          {},
        );
        expect(status1.total_pending_changes).toBe(0);
        expect(status1.has_pending_changes).toBe(false);
        expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);

        // Even raw __change_log must have 0 stuck sync_version=0 rows
        expect(storage.database('vfs').pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
        expect(storage.database('mistakes').pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);

        // Second sync stays converged at 0 with 0 uploads
        const sync2 = await host.invoke<SyncResponse>(command, {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(sync2).toMatchObject({ success: true, changes_uploaded: 0, error_message: null });
        const status2 = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
        expect(status2.total_pending_changes).toBe(0);

        const noteB = await host.invoke<{ content_md: string }>('notes_get', { id: noteId });
        expect(noteB.content_md).toBe('A_CLOUD_AUTHORITATIVE');
      });
    }
  }, 120000);

  it('rolls back marked download-superseded __change_log rows if final manifest upload fails', async () => {
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-rollback', cloud);
    const devB = await initDevice('dev-b-rollback', cloud);

    const noteId = await onDevice(devA, async ({ host }) => {
      const created = await host.invoke<{ id: string }>('notes_create', {
        note: { title: 'Rollback Note', content_md: 'v1' },
      });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      return created.id;
    });

    await onDevice(devB, async ({ host }) => {
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      await host.invoke('notes_update', { note: { id: noteId, content_md: 'B_PENDING' } });
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    await onDevice(devA, async ({ host }) => {
      await host.invoke('notes_update', { note: { id: noteId, content_md: 'A_REMOTE' } });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
    });

    // Fail the 2nd device manifest upload (the refreshed manifest upload after markUploadedChanges)
    let devBManifestPuts = 0;
    const flakyStorage = new Proxy(cloud, {
      get(target, prop, receiver) {
        if (prop === 'put') {
          return async (key: string, data: Uint8Array) => {
            if (key.includes('manifests/')) {
              devBManifestPuts += 1;
              if (devBManifestPuts >= 2) {
                throw new Error('WebDAV PUT manifest 失败: HTTP 503 Service Unavailable');
              }
            }
            return target.put(key, data);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as CloudStorage;

    await onDevice(
      devB,
      async ({ host, storage }) => {
        const failed = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
          direction: 'bidirectional',
          strategy: 'use_cloud',
        });
        expect(failed.success).toBe(false);
        expect(failed.error_message ?? '').toContain('上传刷新清单失败');

        // Rollback must restore sync_version = 0 for the superseded rows because manifest upload failed
        const remaining = storage.database('vfs').pluck<number>(
          "SELECT COUNT(*) FROM __change_log WHERE sync_version = 0 AND table_name IN ('notes', 'resources')",
        );
        expect(remaining).toBeGreaterThan(0);
      },
      { createStorage: async () => flakyStorage },
    );
  }, 120000);

  it('collectSyncChanges retires stale non-RowSync pending rows while preserving __plugin_sync_records', async () => {
    // Prior onDevice() calls dispose dstu.sync, which resets localRuntime to null; restore desktop FS port.
    setLocalRuntime(nodeLocalRuntime);
    const dir = mkdtempSync(join(tmpdir(), 'sync-retire-nonrowsync-'));
    dirs.push(dir);
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    try {
      await storage.migrations.runAll();
      const vfs = storage.database('vfs');
      vfs.run('DELETE FROM __change_log');
      vfs.run(
        `INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES
          ('note_tags', 'n1:t1', 'INSERT', 0),
          ('qbank_practice_drafts', 'draft-1', 'UPDATE', 0),
          ('__plugin_sync_records', '["p1","ns","r1"]', 'UPDATE', 0)`,
      );
      const mistakes = storage.database('mistakes');
      mistakes.run('DELETE FROM __change_log');
      mistakes.run(
        `INSERT INTO __change_log (table_name, record_id, operation, sync_version) VALUES
          ('settings', 'lang', 'UPDATE', 0),
          ('search_logs', 's1', 'INSERT', 0)`,
      );

      // Even before collection, status/breakdown ignores non-RowSync rows
      expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);

      const collected = await collectSyncChanges(storage, null);
      expect(collected).toEqual([]);

      // Non-RowSync rows are retired from __change_log; __plugin_sync_records is preserved
      const remainingVfs = vfs.all<{ table_name: string }>(
        'SELECT table_name FROM __change_log WHERE sync_version = 0',
      );
      expect(remainingVfs.map(r => r.table_name)).toEqual(['__plugin_sync_records']);
      expect(mistakes.pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    } finally {
      storage.dispose();
    }
  });

  it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'])(
    '%s retires pre-download edits and keeps a newer edit to the same note pending', async (command) => {
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-download-only', cloud);
    const devB = await initDevice('dev-b-download-only', cloud);

    const noteId = await onDevice(devA, async ({ host }) => {
      const created = await host.invoke<{ id: string }>('notes_create', {
        note: { title: 'Download Converge', content_md: 'v1' },
      });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      return created.id;
    });

    await onDevice(devB, async ({ host, storage }) => {
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
      // Simulate local pending edits directly on notes + resources (no extra local-only revision rows)
      const vfs = storage.database('vfs');
      const noteRow = vfs.get<{ resource_id: string }>('SELECT resource_id FROM notes WHERE id = ?1', [noteId])!;
      vfs.run("UPDATE notes SET title = 'B_LOCAL_TITLE' WHERE id = ?1", [noteId]);
      vfs.run("UPDATE resources SET data = 'B_LOCAL_BODY' WHERE id = ?1", [noteRow.resource_id]);
      const before = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(before.total_pending_changes).toBeGreaterThanOrEqual(2);
    });

    await new Promise(resolve => setTimeout(resolve, 15));

    await onDevice(devA, async ({ host }) => {
      await host.invoke('notes_update', { note: { id: noteId, title: 'A_CLOUD_TITLE', content_md: 'A_CLOUD_NEW' } });
      await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'keep_latest' });
    });

    await onDevice(devB, async ({ host, storage }) => {
      const db = storage.database('vfs');
      const apply = host.ctx.sync.applyDownloadedChangesToDatabases.bind(host.ctx.sync);
      let editId: number | bigint | undefined;
      vi.spyOn(host.ctx.sync, 'applyDownloadedChangesToDatabases').mockImplementation(async (...args) => {
        const applied = await apply(...args);
        expect(applied.applied_keys).toContain(`notes\u001f${noteId}`);
        db.run("UPDATE notes SET title = 'B_EDIT_DURING_DOWNLOAD' WHERE id = ?1", [noteId]);
        editId = db.pluck<number | bigint>(
          "SELECT max(id) FROM __change_log WHERE table_name = 'notes' AND record_id = ?1", [noteId],
        );
        return applied;
      });
      const dl = await host.invoke<SyncResponse>(command, {
        direction: 'download',
        strategy: 'use_cloud',
      });
      expect(dl).toMatchObject({ success: true, error_message: null });
      const status = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(editId).toBeDefined();
      expect(status.total_pending_changes).toBe(1);
      expect(db.all(
        "SELECT id, sync_version FROM __change_log WHERE sync_version = 0 AND table_name IN ('notes', 'resources')",
      )).toEqual([{ id: editId, sync_version: 0 }]);
      const noteB = await host.invoke<{ title: string; content_md: string }>('notes_get', { id: noteId });
      expect(noteB.title).toBe('B_EDIT_DURING_DOWNLOAD');
      expect(noteB.content_md).toBe('A_CLOUD_NEW');
    });
  }, 120000);

  it('BUG-T4A: ignores memory_state_version inside anki_decks.config_json so freshly paired devices converge with 0 conflicts and pending = 0', async () => {
    // 1) Semantic comparison strips memory_state_version recursively while preserving real edits
    const baseDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9}',
      updated_at: '2026-11-24T03:00:41Z',
    };
    const stampedDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9,"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const editedRetentionDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.85,"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const editedParamsDeck = {
      id: 'deck_default',
      name: 'Default',
      config_json: '{"desired_retention":0.9,"fsrs_params":[0.4,0.6],"memory_state_version":"fsrs-rs-6.6"}',
      updated_at: '2026-11-25T21:01:25Z',
    };
    const renamedDeck = {
      ...stampedDeck,
      name: 'My Custom Deck',
    };

    expect(recordsSemanticallyEqualForSync(stampedDeck, baseDeck)).toBe(true);
    expect(recordsSemanticallyEqualForSync(baseDeck, stampedDeck)).toBe(true);
    expect(recordsSemanticallyEqualForSync(editedRetentionDeck, baseDeck)).toBe(false);
    expect(recordsSemanticallyEqualForSync(editedParamsDeck, baseDeck)).toBe(false);
    expect(recordsSemanticallyEqualForSync(renamedDeck, baseDeck)).toBe(false);

    // 2) Full 2-device sync repro: Device A uploads fresh deck_default without memory_state_version;
    // freshly paired Device B already has memory_state_version stamped into config_json -> 0 conflicts, pending = 0!
    const cloud = new MemoryStorage('webdav');
    const devA = await initDevice('dev-a-t4a-deck', cloud);
    const devB = await initDevice('dev-b-t4a-deck', cloud);

    await onDevice(devA, async ({ host, storage }) => {
      const mistakesA = storage.database('mistakes');
      mistakesA.run(
        `UPDATE anki_decks SET config_json = '{"desired_retention":0.9}', updated_at = '2026-11-24T03:00:41.000Z'
         WHERE id = 'deck_default'`,
      );
      const pushA = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
        direction: 'bidirectional',
        strategy: 'keep_latest',
      });
      expect(pushA).toMatchObject({ success: true, conflicts_detected: 0, error_message: null });
    });

    await onDevice(devB, async ({ host, storage }) => {
      const mistakesB = storage.database('mistakes');
      // Simulate ensureMemoryStatesCurrent stamping memory_state_version before first sync (leaves INSERT + UPDATE pending)
      mistakesB.run(
        `UPDATE anki_decks SET config_json = '{"desired_retention":0.9,"memory_state_version":"fsrs-rs-6.6"}',
         updated_at = '2026-11-25T21:01:25.000Z' WHERE id = 'deck_default'`,
      );
      const syncB = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
        direction: 'bidirectional',
        strategy: 'keep_latest',
      });
      expect(syncB).toMatchObject({ success: true, conflicts_detected: 0, error_message: null });

      const statusB = await host.invoke<{ total_pending_changes: number }>('data_governance_get_sync_status', {});
      expect(statusB.total_pending_changes).toBe(0);
      expect(mistakesB.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
      expect(mistakesB.pluck<number>('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(0);
    });
  }, 120000);
});

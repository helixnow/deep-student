import './local-runtime-fixture.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { CapabilityAcl } from '../../../kernel/acl.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createSettingsStore } from '../../../platform/settings/index.ts';
import { createBackupCrypto } from '../../../platform/secrets/backup-crypto.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import vfsRepos from '../../vfs-repos/index.ts';
import chatPlugin from '../../chat/index.ts';
import notes from '../../notes/index.ts';
import { createReviewTrialPlugin } from '../../review/index.ts';
import anki from '../../anki/index.ts';
import syncSupport from '../../sync-support/index.ts';
import sync from '../index.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: test harness shares MemoryStorage fake
import { configureNotesRepository } from '../../notes/repository/notes.ts';
import type { SyncAuditRequest } from '../../backup/api.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { collectFullSnapshotChanges, collectSyncChanges } from '../src/collect-sync-changes.ts';
import { localRuntime, setLocalRuntime } from '../src/local-runtime.ts';
import { nodeLocalRuntime } from '../src/local-runtime.node.ts';
import { captureDownloadPendingWatermarks, markDownloadSupersededKeys, partitionUploadCandidatesAfterDownload } from '../src/record-progress.ts';
import { getPendingBreakdown, pendingRowCount } from '../src/status.ts';
import { hasUnappliedRemoteChanges, readRemoteInstanceId } from '../src/change-availability.ts';
import { listAllChangeKeys } from '../src/change-keys.ts';
import { createPayloadCodec } from '../src/payload.ts';
import { applyDependencyRank } from '../repository/apply-order.ts';
import { cascadeHistory } from '../repository/cascade-history.ts';
import { foreignKeyColumns } from '../repository/apply-id-aliases.ts';
import { snapshotTables } from '../repository/snapshot-scope.ts';
import { deviceManifestKey, parseSyncManifest } from '../src/remote-manifest.ts';
import { FULL_SNAPSHOT_PUSH_SETTING_KEY, runSyncV5 } from '../src/run-sync.ts';
import type { LocalSyncCommandPorts } from '../src/sync-command-needs.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from '../repository/record-data.ts';
import { replaceStoredUnknownFields } from '../repository/unknown-fields.ts';
import type { previewMissingRecords } from '../src/missing-records.ts';
import { applyDownloadedChangesToDatabases } from '../repository/apply-databases.ts';
import { quarantineChange } from '../repository/apply-quarantine.ts';
import { persistHlcFloorAcrossDatabases } from '../repository/apply-record.ts';
import { validateSyncRegistryDrift } from '../repository/registry-preflight.ts';
import { markUploadedChanges } from '../repository/sync-pass.ts';
import { parseSyncChange, type EngineChange } from '../src/change-payload.ts';
import { readSyncImportData, writeSyncExportData } from '../src/transfer-commands.ts';
import { snapshotRecord } from '../repository/history.ts';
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
  options?: { createStorage?: () => Promise<CloudStorage>; acl?: CapabilityAcl; review?: boolean },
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
        os: { temp: spec.dir, home: spec.dir },
      },
      secrets: {
        backup: backupCrypto,
        openStore: () => ({
          getStagedCloudCredentialsRecord: async () => null,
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
      governance: { tryAcquireOperationGuard: () => permit },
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
      ...(!options?.review && { mastery: {
        recomputeAllStatesWithConn: () => 0,
        syncAllLearnerProfiles: () => 0,
      } }),
    },
  });

  try {
    if (options?.review) await host.install(vfsRepos, notes, createReviewTrialPlugin(), syncSupport, sync, anki);
    else await host.install(vfsRepos, notes, syncSupport, sync);
    return await work({ host, storage, settings });
  } finally {
    configureNotesRepository(null);
    await host.dispose();
    storage.dispose();
  }
}

function insertTestCard(storage: ReturnType<typeof createStorageService>) {
  const db = storage.database('mistakes');
  db.run(`INSERT INTO document_tasks
    (id, document_id, original_document_name, segment_index, content_segment, status, anki_generation_options_json)
    VALUES ('task','doc','学习计划.md',0,'重点','Completed','{}')`);
  db.run(`INSERT INTO anki_cards (id, task_id, front, back, source_type, source_id)
    VALUES ('card','task','π？','3.14','document','doc')`);
}

async function enqueueTestCard(storage: ReturnType<typeof createStorageService>, review: Awaited<ReturnType<typeof createTestHost>>) {
  insertTestCard(storage);
  const { states } = await review.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: ['card'] });
  return states[0]!.id;
}

it.each([false, true])('sends FSRS-7 memory and preserves undo through sync (independent enqueue and slow clock: %s)', async independent => {
  const cloud = new MemoryStorage();
  const sender = await initDevice('fsrs7-review', cloud);
  const receiver = await initDevice('fsrs7-peer', cloud);
  const localId = independent && await onDevice(receiver, async ({ storage }) => {
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      const id = await enqueueTestCard(storage, review);
      storage.database('mistakes').run('UPDATE __change_log SET sync_version=1');
      return id;
    } finally { await review.dispose(); }
  });
  const expected = await onDevice(sender, async ({ host, storage }) => {
    validateSyncRegistryDrift(storage);
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    const db = storage.database('mistakes');
    try {
      const cardStateId = await enqueueTestCard(storage, review);
      const { logId } = await review.invoke<{ logId: string }>('fsrs_rate', {
        cardStateId, rating: 3, durationMs: 120, clientOpId: crypto.randomUUID(),
      });
      const memory = db.one<{ log_id: string; stability_fast: number }>('SELECT * FROM fsrs7_log_memory WHERE log_id = ?1', [logId]);
      expect(memory.stability_fast).toBeGreaterThan(0);
      const snapshot = await collectFullSnapshotChanges(storage, null);
      expect(snapshot).toContainEqual(expect.objectContaining({ table_name: 'fsrs7_log_memory', record_id: logId }));
      if (independent) persistHlcFloorAcrossDatabases(storage, Date.now() + 4000, ['mistakes']);
      expect(await host.invoke<SyncResponse>('data_governance_run_sync_with_progress',
        { direction: 'upload', strategy: 'keep_latest' })).toMatchObject({ success: true });
      return memory;
    } finally { await review.dispose(); }
  });
  await onDevice(receiver, async ({ host, storage }) => {
    expect(await host.invoke<SyncResponse>('data_governance_run_sync',
      { direction: 'download', strategy: 'keep_latest' })).toMatchObject({ success: true, conflicts_detected: 0 });
    const db = storage.database('mistakes');
    expect(db.all(`SELECT m.* FROM fsrs7_log_memory m JOIN fsrs_review_logs l ON l.id=m.log_id
      JOIN fsrs_card_states s ON s.id=l.card_state_id WHERE s.anki_card_id='card'`)).toEqual([expected]);
    expect(db.pluck("SELECT COUNT(*) FROM __change_log WHERE table_name='fsrs7_log_memory' AND sync_version=0")).toBe(0);
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      const cardStateId = db.pluck<string>("SELECT id FROM fsrs_card_states WHERE anki_card_id='card'")!;
      if (independent) expect(cardStateId).toBe(localId);
      expect(await review.invoke('fsrs_get_last_undoable_review', {})).toMatchObject({ cardStateId, reviewLogId: expected.log_id });
      expect(await review.invoke('fsrs_undo_last_review', { cardStateId, expectedLogId: expected.log_id }))
        .toMatchObject({ changed: true, undoneLogId: expected.log_id });
      expect(db.pluck('SELECT reps FROM fsrs_card_states WHERE id=?1', [cardStateId])).toBe(0);
    } finally { await review.dispose(); }
  });
});

it('manual sync saves actual conflicts while applying unrelated rows and holding the local edit', async () => {
  const cloud = new MemoryStorage();
  const sender = await initDevice('manual-sender', cloud);
  const receiver = await initDevice('manual-receiver', cloud);
  await onDevice(sender, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES
      ('shared','对端','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z'),
      ('independent','其他','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`);
    expect(await host.invoke('data_governance_run_sync', { direction: 'upload', strategy: 'keep_latest' }))
      .toMatchObject({ success: true });
  });
  await onDevice(receiver, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('shared','本机','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
    expect(await host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'manual' }))
      .toMatchObject({ success: true, conflicts_detected: 2 });
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='shared'")).toBe('本机');
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='independent'")).toBe('其他');
    expect(db.all("SELECT side FROM __sync_conflicts WHERE record_id='shared' ORDER BY side"))
      .toEqual([{ side: 'cloud' }, { side: 'local' }]);
    expect(db.pluck("SELECT sync_version FROM __change_log WHERE table_name='todo_lists' AND record_id='shared'")).toBe(0);
  });
});

type DeviceHost = Awaited<ReturnType<typeof createTestHost>>;

async function syncDevice(host: DeviceHost, direction: string, strategy = 'keep_latest') {
  const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction, strategy });
  expect(result, result.error_message ?? '').toMatchObject({ success: true });
  return result;
}

const onReviewDevice = <T>(device: DeviceSpec, run: Parameters<typeof onDevice<T>>[1]) => onDevice(device, run, { review: true });

it.each(['data_governance_run_sync_with_progress', 'data_governance_run_sync'].flatMap(command =>
  ['download', 'bidirectional'].map(direction => ({ command, direction }))))(
  'retries a failed download manifest after restart without stranding the superseded edit ($command $direction)', async ({ command, direction }) => {
    const cloud = new MemoryStorage('webdav');
    const writer = await initDevice('writer', cloud);
    const reader = await initDevice('reader', cloud);
    const key = deviceManifestKey(reader.deviceId);
    await onDevice(writer, async ({ host, storage }) => {
      storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('shared','cloud','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`);
      await syncDevice(host, 'upload');
    });
    const instance = (await readRemoteInstanceId(cloud))!;
    const put = cloud.put.bind(cloud);
    cloud.put = async (path, data) => {
      if (path === key) throw new Error('WebDAV PUT HTTP 503');
      return put(path, data);
    };
    const args = { direction: 'download', strategy: 'use_cloud' };
    await onDevice(reader, async ({ host, storage }) => {
      const db = storage.database('vfs');
      db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('shared','local','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
      const failed = host.invoke<SyncResponse>(command, { ...args, direction });
      if (command.endsWith('_with_progress')) {
        expect(await failed).toMatchObject({ success: false, error_message: expect.stringContaining('HTTP 503') });
      } else await expect(failed).rejects.toContain('HTTP 503');
      expect(db.pluck("SELECT title FROM todo_lists WHERE id='shared'")).toBe('cloud');
      expect(cloud.text(key)).toBeNull();
      db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
        VALUES ('other','离线新增','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
    });
    cloud.put = put;
    await onDevice(reader, async ({ host, storage }) => {
      expect(await host.invoke(command, args)).toMatchObject({ success: true, changes_downloaded: 0 });
      expect(host.ctx.syncSupport.state.getCursor(instance, writer.deviceId)).toBe(1n);
      expect(parseSyncManifest(cloud.text(key)!).cursors.writer).toBe(1);
      expect(storage.database('vfs').all('SELECT record_id FROM __change_log WHERE sync_version=0'))
        .toEqual([{ record_id: 'other' }]);
      const puts = cloud.putLog.filter(path => path === key).length;
      expect(await host.invoke(command, args)).toMatchObject({ success: true, changes_downloaded: 0 });
      expect(cloud.putLog.filter(path => path === key)).toHaveLength(puts);
      expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 1, changes_downloaded: 0 });
      expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBe(0);
      expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, changes_downloaded: 0 });
    });
  },
);

it('republishes a missing download manifest for legacy-only history without replaying the row', async () => {
  const cloud = new MemoryStorage('webdav');
  const reader = await initDevice('legacy-reader', cloud);
  const key = deviceManifestKey(reader.deviceId);
  const legacy = 'data_governance/changes/legacy-device/1700000000.json';
  await cloud.put(legacy, Buffer.from(JSON.stringify({
    device_id: 'legacy-device', total_count: 1,
    changes: [{ database_name: 'vfs', table_name: 'todo_lists', record_id: 'shared', operation: 'Insert',
      changed_at: '2026-01-03T00:00:00Z',
      data: { id: 'shared', title: 'legacy', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-03T00:00:00Z' } }],
  })));
  const put = cloud.put.bind(cloud);
  cloud.put = async (path, data) => {
    if (path === key) throw new Error('WebDAV PUT HTTP 503');
    return put(path, data);
  };
  await onDevice(reader, async ({ host, storage }) => {
    expect(await host.invoke('data_governance_run_sync_with_progress', { direction: 'download' }))
      .toMatchObject({ success: false, error_message: expect.stringContaining('HTTP 503') });
    expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='shared'")).toBe('legacy');
    expect(host.ctx.syncSupport.state.isLegacyProcessed((await readRemoteInstanceId(cloud))!, legacy)).toBe(true);
  });
  cloud.put = put;
  await onDevice(reader, async ({ host }) => {
    expect(await syncDevice(host, 'download')).toMatchObject({ changes_downloaded: 0 });
    expect(await syncDevice(host, 'download')).toMatchObject({ changes_downloaded: 0 });
    expect(cloud.putLog.filter(path => path === key)).toHaveLength(1);
  });
});

async function rateCard(host: DeviceHost, db: SqlExecutor, card: string, durationMs: number) {
  const cardStateId = db.pluck<string>('SELECT id FROM fsrs_card_states WHERE anki_card_id=?1', [card])
    ?? (await host.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: [card] })).states[0]!.id;
  await host.invoke('fsrs_rate', { cardStateId, rating: 3, durationMs, clientOpId: crypto.randomUUID() });
}

it.each([
  { remote: 'reset', local: 'idle', keep: '', logs: [] },
  { remote: 'twice', local: 'independent', keep: '', logs: [303] },
  { remote: 'reset', local: 'rate', keep: 'keep_local', logs: [101, 404] },
  { remote: 'rate', local: 'reset', keep: 'keep_local', logs: [] },
  { remote: 'reset-rate', local: 'reset-rate', keep: 'keep_cloud', logs: [303] },
  { remote: 'reset', local: 'rate', keep: 'keep_cloud', action: 'undo', logs: [101, 404] },
  { remote: 'rate', local: 'reset', keep: 'keep_cloud', action: 'undo', logs: [] },
  { remote: 'reset', local: 'rate', keep: 'keep_cloud', action: 'redo', logs: [] },
  { remote: 'rate', local: 'reset', keep: 'keep_cloud', action: 'redo', logs: [101, 303] },
  { remote: 'reset', local: 'rate', keep: 'keep_cloud', action: 'suspend', logs: [] },
  { remote: 'rate', local: 'reset', keep: 'keep_cloud', action: 'suspend-undo', logs: [] },
])('replays a card progress reset and its complete selected history ($remote / $local / $keep / $action)', async ({ remote, local, keep, logs, action }) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('reset-source', cloud), b = await initDevice('reset-offline', cloud);
  const state = (db: SqlExecutor) => db.pluck<string>("SELECT id FROM fsrs_card_states WHERE anki_card_id='card'")!;
  const reset = (host: DeviceHost, db: SqlExecutor) => host.invoke('fsrs_reset_card_progress', { cardStateId: state(db) });
  const history = (db: SqlExecutor) => db.all<{ duration_ms: number }>(
    'SELECT duration_ms FROM fsrs_review_logs ORDER BY duration_ms').map(row => row.duration_ms);
  await onReviewDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    await rateCard(host, storage.database('mistakes'), 'card', 101);
    await syncDevice(host, 'upload');
  });
  await onReviewDevice(b, async ({ host, storage }) => {
    if (local === 'independent') {
      await enqueueTestCard(storage, host);
      storage.database('mistakes').run('UPDATE __change_log SET sync_version=1');
    }
    await syncDevice(host, 'download');
  });
  const cloudId = await onReviewDevice(a, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    if (remote === 'twice') {
      await reset(host, db);
      await rateCard(host, db, 'card', 202);
      await syncDevice(host, 'upload');
    }
    if (remote !== 'rate') await reset(host, db);
    if (remote !== 'reset') await rateCard(host, db, 'card', 303);
    if (local === 'rate') {
      // The state deletion is newer than the card, the replacement and
      // the resolving peer's clock. The chosen history must still win.
      db.run("UPDATE __change_log SET changed_at=?1 WHERE operation='DELETE' AND sync_version=0",
        [new Date(Date.now() + 4_000).toISOString().replace(/\.\d{3}Z$/, '.999Z')]);
    }
    await syncDevice(host, 'upload');
    return state(db);
  });
  const localId = await onReviewDevice(b, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    if (local === 'reset' || local === 'reset-rate') await reset(host, db);
    if (local === 'rate' || local === 'reset-rate') await rateCard(host, db, 'card', 404);
    const id = state(db), before = history(db);
    if (keep) await expect(host.invoke('data_governance_run_sync', { direction: 'upload' }))
      .rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(keep ? 2 : 0);
    if (keep) {
      expect(state(db)).toBe(id);
      expect(history(db)).toEqual(before);
      expect((await syncDevice(host, 'bidirectional')).conflicts_detected).toBe(0);
      await resolveDeviceRecord(host, 'mistakes', 'anki_cards', 'card', keep);
      if (action) {
        const batchId = db.pluck<string>(`SELECT batch_id FROM __sync_record_history
          WHERE reason='conflict_resolve' AND table_name='fsrs_card_states' ORDER BY id DESC LIMIT 1`)!;
        const rollback = (batch: string) => host.invoke<{ undo_batch_id: string }>(
          'data_governance_rollback_sync_snapshot_batch', { databaseName: 'mistakes', batchId: batch });
        if (action === 'suspend') {
          await host.invoke('fsrs_suspend_card', { cardStateId: state(db) });
          await expect(rollback(batchId)).rejects.toContain('冲突处理后修改');
          expect(db.pluck('SELECT suspended FROM fsrs_card_states')).toBe(1);
        } else {
          const undo = await rollback(batchId);
          expect(state(db)).toBe(id);
          expect(history(db)).toEqual(before);
          if (action === 'redo') {
            await syncDevice(host, 'bidirectional');
            await rollback(undo.undo_batch_id);
          } else if (action === 'suspend-undo') {
            await host.invoke('fsrs_suspend_card', { cardStateId: state(db) });
            await expect(rollback(undo.undo_batch_id)).rejects.toContain('回退后修改');
            expect(db.pluck('SELECT suspended FROM fsrs_card_states')).toBe(1);
          }
        }
      }
      await syncDevice(host, 'bidirectional');
    }
    return id;
  });
  for (const peer of [a, b, await initDevice('reset-fresh', cloud)]) await onReviewDevice(peer, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    expect((await syncDevice(host, 'bidirectional')).conflicts_detected).toBe(0);
    const cardStateId = keep === 'keep_local' || action === 'undo' || action === 'suspend-undo' ? localId : cloudId;
    expect(db.all('SELECT id,reps FROM fsrs_card_states')).toEqual([{ id: cardStateId, reps: logs.length }]);
    expect(history(db)).toEqual(logs);
    expect(db.pluck(`SELECT COUNT(*) FROM fsrs_review_logs l JOIN fsrs7_log_memory m ON m.log_id=l.id
      WHERE l.card_state_id=?1`, [cardStateId])).toBe(logs.length);
    if (logs.length) expect(await host.invoke('fsrs_get_last_undoable_review', {})).toMatchObject({
      cardStateId, reviewLogId: db.pluck('SELECT id FROM fsrs_review_logs ORDER BY review_ms DESC LIMIT 1'),
    });
    expect(await host.invoke('data_governance_list_quarantine', {})).toEqual([]);
    expect(pendingRowCount(db, 'mistakes')).toBe(0);
  });
}, 60_000);

function addChatReply(db: SqlExecutor, sessionId: string, id: string) {
  db.run(`INSERT INTO chat_v2_messages(id,session_id,role,block_ids_json,timestamp)
    VALUES (?1,?2,'user',json_array(?3),?4)`, ['msg_' + id, sessionId, 'blk_' + id, Date.now()]);
  db.run(`INSERT INTO chat_v2_blocks(id,message_id,block_type,status,content)
    VALUES (?1,?2,'content','success',?3)`, ['blk_' + id, 'msg_' + id, '正文 ' + id]);
  db.run(`INSERT INTO chat_v2_attachments(id,message_id,block_id,name,type,mime_type,size,status,preview_url,created_at)
    VALUES (?1,?2,?3,?4,'document','text/plain',4,'ready','data:text/plain;base64,dGVzdA==',?5)`,
  ['att_' + id, 'msg_' + id, 'blk_' + id, '题干 ' + id, new Date().toISOString()]);
}

async function changeChatTrash(storage: ReturnType<typeof createStorageService>, restore: boolean, sessionId = 'sess_private') {
  const chat = await createTestHost({ plugins: [chatPlugin], provide: {
    storage, vfs: { version: 1, database: { getConnSafe: () => storage.database('vfs') } },
  } });
  try {
    await chat.invoke(restore ? 'chat_v2_restore_session' : 'chat_v2_soft_delete_session', { sessionId });
  } finally { await chat.dispose(); }
}

async function seedTrashedChat(storage: ReturnType<typeof createStorageService>, count = 1) {
  const db = storage.database('chat_v2');
  db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
    VALUES ('sess_private','chat','回收站对话',?1,?1),('sess_visible','chat','公开对话',?1,?1)`, [new Date().toISOString()]);
  db.transaction(tx => {
    for (let i = 0; i < count; i++) addChatReply(tx, 'sess_private', 'private' + i);
    addChatReply(tx, 'sess_visible', 'sess_visible');
  });
  await changeChatTrash(storage, false);
}

it.each(['initialize_empty', 'bidirectional'])('keeps private pending notes and chats off an empty root across %s and retries an explicit restore', async direction => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('restore-chat-a', cloud), b = await initDevice('restore-chat-b', cloud);
  const id = await onDevice(a, async ({ host, storage }) => {
    await seedTrashedChat(storage);
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: '回收站笔记', content_md: 'private body' } });
    await host.invoke('notes_delete', { id: note.id });
    await syncDevice(host, direction);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
    expect(storage.database('chat_v2').pluck("SELECT COUNT(*) FROM chat_v2_messages WHERE session_id='sess_private'")).toBe(1);
    expect(storage.database('vfs').pluck('SELECT COUNT(*) FROM notes WHERE deleted_at IS NOT NULL')).toBe(1);
    return note.id;
  });
  for (const key of await listAllChangeKeys(cloud)) {
    const contents = Buffer.from(await compression.zstdDecode(cloud.bytes(key)!)).toString();
    expect(contents).not.toMatch(/回收站对话|回收站笔记|private body|msg_private0|att_private0/u);
  }
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('chat_v2').all('SELECT id FROM chat_v2_sessions')).toEqual([{ id: 'sess_visible' }]);
    expect(storage.database('vfs').pluck('SELECT COUNT(*) FROM notes')).toBe(0);
  });
  await onDevice(a, async ({ host, storage }) => {
    await host.invoke('notes_restore', { id });
    await changeChatTrash(storage, true);
    storage.database('chat_v2').run("UPDATE chat_v2_sessions SET title='恢复后编辑' WHERE id='sess_private'");
  });
  await onDevice(a, async ({ host, storage }) => {
    const get = cloud.get.bind(cloud);
    const interrupted = vi.spyOn(cloud, 'get').mockImplementation(async key => {
      if (key.includes('/000000000001-')) throw new Error('history read interrupted');
      return get(key);
    });
    try {
      const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'upload' });
      expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('E_SYNC_CHAT_RESTORE_PENDING') });
      expect(result.changes_uploaded).toBeGreaterThan(0);
    } finally { interrupted.mockRestore(); }
    expect(pendingRowCount(storage.database('chat_v2'), 'chat_v2')).toBe(2);
    expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBe(0);
    expect(await host.invoke('data_governance_run_sync', { direction: 'bidirectional' }))
      .toMatchObject({ success: true, changes_uploaded: 5 });
    expect((await previewRecovery(host)).candidate_count).toBe(0);
  });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('chat_v2');
    expect(db.pluck("SELECT title FROM chat_v2_sessions WHERE id='sess_private'")).toBe('恢复后编辑');
    expect(db.pluck(`SELECT b.content FROM chat_v2_attachments a JOIN chat_v2_blocks b ON a.block_id=b.id
      JOIN chat_v2_messages m ON b.message_id=m.id AND a.message_id=m.id WHERE m.session_id='sess_private'`)).toBe('正文 private0');
    expect(storage.database('vfs').pluck('SELECT r.data FROM notes n JOIN resources r ON r.id=n.resource_id WHERE n.id=?1', [id]))
      .toBe('private body');
  });
  await onDevice(a, async ({ host, storage }) => {
    await changeChatTrash(storage, false);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
    await changeChatTrash(storage, true);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  for (const key of await listAllChangeKeys(cloud)) {
    expect(Buffer.from(await compression.zstdDecode(cloud.bytes(key)!)).toString()).not.toContain('__sync_field_deltas');
  }
}, 60_000);

it('retries every attachment if a long restored conversation fails after the unrelated shard', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('long-chat-a', cloud);
  await onDevice(a, async ({ host, storage }) => {
    await seedTrashedChat(storage, 334);
    await syncDevice(host, 'initialize_empty');
    storage.database('vfs').run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('other','other',?1,?1)", [new Date().toISOString()]);
    await changeChatTrash(storage, true);
    const put = cloud.put.bind(cloud);
    const failure = vi.spyOn(cloud, 'put').mockImplementation(async (key, body) => {
      if (key.includes('/000000000003-')) throw new Error('chat shard interrupted');
      return put(key, body);
    });
    try {
      const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'upload' });
      expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('chat shard interrupted') });
    } finally { failure.mockRestore(); }
    expect(pendingRowCount(storage.database('chat_v2'), 'chat_v2')).toBe(1003);
    const released = (await listAllChangeKeys(cloud)).find(key => key.includes('/000000000002-'))!;
    expect(Buffer.from(await compression.zstdDecode(cloud.bytes(released)!)).toString()).not.toContain('msg_private');
  });
  await onDevice(a, async ({ host }) => {
    await syncDevice(host, 'bidirectional');
    expect((await previewRecovery(host)).candidate_count).toBe(0);
  });
  await onDevice(await initDevice('long-chat-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('chat_v2');
    expect(db.pluck(`SELECT COUNT(*) FROM chat_v2_attachments a JOIN chat_v2_blocks b ON a.block_id=b.id
      JOIN chat_v2_messages m ON b.message_id=m.id AND a.message_id=m.id WHERE m.session_id='sess_private'`)).toBe(334);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 120_000);

it.each(['initialize_empty', 'bidirectional'])('retains the private journal when a peer populates the empty root during %s', async direction => {
  const cloud = new MemoryStorage('webdav'), other = new MemoryStorage('webdav');
  await onDevice(await initDevice('earlier-peer', other), async ({ host, storage }) => {
    storage.database('vfs').run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('other','other',?1,?1)", [new Date().toISOString()]);
    await syncDevice(host, 'upload');
  });
  await onDevice(await initDevice('race-chat', cloud), async ({ host, storage }) => {
    await seedTrashedChat(storage);
    const before = pendingRowCount(storage.database('chat_v2'), 'chat_v2');
    const list = cloud.listOutcome.bind(cloud);
    const concurrent = vi.spyOn(cloud, 'listOutcome').mockImplementation(async prefix => {
      const snapshot = await list(prefix);
      if (prefix === 'sync-v5') {
        for (const [key, { data }] of other.files) {
          if (key.includes('/changes/') || key.includes('/manifests/')) await cloud.put(key, data);
        }
      }
      return snapshot;
    });
    try {
      await expect(host.invoke('data_governance_run_sync', { direction })).rejects.toContain('E_SYNC_INITIALIZE_EMPTY_REFUSED');
    } finally { concurrent.mockRestore(); }
    expect(await listAllChangeKeys(cloud)).toEqual(await listAllChangeKeys(other));
    expect(pendingRowCount(storage.database('chat_v2'), 'chat_v2')).toBe(before);
  });
}, 60_000);

it.each(['missing-column', 'legacy-root'])('does not infer restoration or old cloud history from a pending UPDATE (%s)', async mode => {
  const cloud = new MemoryStorage('webdav');
  await onDevice(await initDevice('older-chat', cloud), async ({ host, storage }) => {
    await seedTrashedChat(storage);
    await syncDevice(host, 'initialize_empty');
    if (mode === 'missing-column') {
      storage.database('chat_v2').exec('ALTER TABLE __change_log RENAME COLUMN field_deltas_json TO legacy_delta');
    } else {
      await cloud.put('data_governance/changes/legacy-device/1700000000.json', Buffer.from(JSON.stringify({
        total_count: 1, changes_by_table: { todo_lists: 1 },
        entries: [{ id: 1, table_name: 'todo_lists', record_id: 'legacy', operation: 'DELETE',
          changed_at: new Date().toISOString(), sync_version: 0 }],
      })));
    }
    await changeChatTrash(storage, true);
    const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'upload' });
    expect(result.changes_uploaded).toBe(1);
    if (mode === 'legacy-root') {
      expect(result).toMatchObject({ success: false, error_message: expect.stringContaining('E_SYNC_CHAT_RESTORE_HISTORY_UNAVAILABLE') });
      await syncDevice(host, 'bidirectional');
      await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY');
    } else {
      expect(result.success).toBe(true);
      const preview = await previewRecovery(host);
      expect(preview.candidate_count).toBe(3);
      expect(await confirmRecovery(host, preview.preview_id)).toMatchObject({ success: true, changes_uploaded: 3 });
    }
  });
}, 60_000);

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

it('keeps an empty list in trash and a second restored list intact on late first download', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('lists-source', cloud), b = await initDevice('lists-peer', cloud);
  const file = join(a.dir, 'lists.json');
  const { empty, filled, item } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const empty = repo.createTodoList(db, { title: 'empty' }).id;
    const filled = repo.createTodoList(db, { title: 'saved' }).id;
    const item = repo.createTodoItem(db, { todoListId: filled, title: 'child' }).id;
    await syncDevice(host, 'upload');
    return { empty, filled, item };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    for (const id of [empty, filled]) repo.deleteTodoList(db, id);
    repo.purgeTodoList(db, device === a ? empty : filled);
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional')).conflicts_detected).toBe(4);
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', empty, 'keep_local');
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', filled, 'keep_cloud');
    await syncDevice(host, 'upload');
    repo.restoreTodoList(db, filled);
    await syncDevice(host, 'upload');
  });
  for (const device of [a, await initDevice('lists-new', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [empty])).toEqual(expect.any(String));
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [filled])).toBeNull();
    expect(db.get('SELECT todo_list_id,deleted_at FROM todo_items WHERE id=?1', [item]))
      .toEqual({ todo_list_id: filled, deleted_at: null });
  });
}, 60_000);

it.each(['trash', 'active', 'purge'])('resolves item purges without touching the containing list (%s)', async choice => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('task-source', cloud), b = await initDevice('task-peer', cloud);
  const file = join(a.dir, 'tasks.json');
  const { list, ancestor, subtree, child, old, single, other } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const list = repo.createTodoList(db, { title: 'independent list' }).id;
    const add = (title: string, parentId?: string) => repo.createTodoItem(db, { todoListId: list, title, parentId }).id;
    const ancestor = add('ancestor'), subtree = add('root', ancestor), child = add('child', subtree);
    const old = add('pre-existing trash', subtree), single = add('leaf'), other = add('sibling', ancestor);
    await syncDevice(host, 'upload');
    repo.deleteTodoItem(db, old);
    if (choice === 'active') repo.deleteTodoList(db, list);
    await syncDevice(host, 'upload');
    return { list, ancestor, subtree, child, old, single, other };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if (choice === 'active') {
      if (device === a) repo.restoreTodoList(db, list);
      else repo.purgeTodoItem(db, subtree);
    } else {
      repo.deleteTodoItem(db, subtree);
      repo.deleteTodoItem(db, single);
      repo.purgeTodoItem(db, device === a ? subtree : single);
    }
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'use_cloud')).conflicts_detected).toBe(choice === 'active' ? 2 : 4);
    const conflicts = () => host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    const rows = await conflicts();
    const marker = rows.find(row => row.record_id === subtree && row.side === (choice === 'active' ? 'cloud' : 'local'))!;
    expect(JSON.parse(marker.data_json).__sync_cascade_delete.tables).toEqual([{ table_name: 'todo_items', count: 3 }]);
    await syncDevice(host, 'bidirectional');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    expect(await conflicts()).toEqual(rows);
    if (choice !== 'active') {
      await resolveDeviceRecord(host, 'vfs', 'todo_items', single, choice === 'trash' ? 'keep_cloud' : 'keep_local');
      expect((await conflicts()).map(row => row.record_id)).toEqual([subtree, subtree]);
    }
    await resolveDeviceRecord(host, 'vfs', 'todo_items', subtree, choice === 'trash' ? 'keep_local' : 'keep_cloud');
    await syncDevice(host, 'bidirectional');
    if (choice === 'trash') {
      repo.restoreTodoItem(db, subtree);
      repo.restoreTodoItem(db, single);
      await syncDevice(host, 'bidirectional');
    }
  });
  for (const device of [a, b, await initDevice('task-newcomer', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.pluck('SELECT deleted_at FROM todo_lists WHERE id=?1', [list])).toBeNull();
    const item = (id: string) => db.get('SELECT parent_id,deleted_at FROM todo_items WHERE id=?1', [id]);
    expect(item(ancestor)).toEqual({ parent_id: null, deleted_at: null });
    expect(item(other)).toEqual({ parent_id: ancestor, deleted_at: null });
    expect(item(subtree)).toEqual(choice === 'purge' ? undefined : { parent_id: ancestor, deleted_at: null });
    expect(item(child)).toEqual(choice === 'purge' ? undefined : { parent_id: subtree, deleted_at: null });
    expect(item(old)).toEqual(choice === 'purge' ? undefined : { parent_id: subtree, deleted_at: expect.any(String) });
    expect(item(single)).toEqual(choice === 'purge' ? undefined : { parent_id: null, deleted_at: null });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([
  { local: true, purge: true }, { local: false, purge: true },
  { local: true, purge: false }, { local: false, purge: false },
])('holds an unseen grandchild with the exact removed subtree (local deletion $local, hard $purge)', async ({ local, purge }) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('task-a', cloud), b = await initDevice('task-b', cloud);
  const file = join(a.dir, 'new-child.json');
  const { list, root, parent, old, sibling } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const list = repo.createTodoList(db, { title: 'task list' }).id;
    const add = (title: string, parentId?: string) => repo.createTodoItem(db, { todoListId: list, title, parentId }).id;
    const root = add('root'), parent = add('parent', root), old = add('old', root), sibling = add('unrelated');
    await syncDevice(host, 'upload');
    repo.deleteTodoItem(db, old);
    await syncDevice(host, 'upload');
    return { list, root, parent, old, sibling };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  let added = '';
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if ((device === b) === local) {
      repo.deleteTodoItem(db, root);
      if (purge) repo.purgeTodoItem(db, root);
    } else {
      added = repo.createTodoItem(db, { todoListId: list, title: 'new', parentId: parent }).id;
    }
    if (device === a) {
      await host.invoke('data_governance_export_sync_data', { outputPath: file });
      await syncDevice(host, 'upload');
      return;
    }
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    const rows = await host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    expect(rows.map(row => row.record_id)).toEqual([root, root]);
    const body = rows.find(row => row.side === (local ? 'cloud' : 'local'))!;
    expect(JSON.parse(body.data_json).__sync_cascade_delete.tables)
      .toEqual([{ table_name: 'todo_items', count: purge ? 4 : 3 }]);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    await resolveDeviceRecord(host, 'vfs', 'todo_items', root, local === purge ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  const c = await initDevice('task-c', cloud);
  for (const restored of purge ? [true] : [false, true]) {
    if (restored && !purge) await onDevice(b, async ({ host, storage }) => {
      host.ctx.vfsRepo.todos.restoreTodoItem(storage.database('vfs'), root);
      await syncDevice(host, 'bidirectional');
    });
    for (const device of [a, b, c]) await onDevice(device, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      const db = storage.database('vfs');
      const batch = db.pluck('SELECT deleted_at FROM todo_items WHERE id=?1', [root]);
      expect(batch).toEqual(restored ? null : expect.any(String));
      const state = (id: string) => db.get('SELECT parent_id,deleted_at FROM todo_items WHERE id=?1', [id]);
      expect(state(parent)).toEqual({ parent_id: root, deleted_at: batch });
      expect(state(added)).toEqual({ parent_id: parent, deleted_at: batch });
      expect(state(old)).toEqual({ parent_id: root, deleted_at: expect.any(String) });
      expect(state(sibling)).toEqual({ parent_id: null, deleted_at: null });
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  }
}, 60_000);

it.each([true, false])('preserves a changed child title through undoing a conflicting parent trash (local deletion %s)', async local => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('title-a', cloud), b = await initDevice('title-b', cloud);
  const { root, child } = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const todoListId = repo.createTodoList(db, { title: 'list' }).id;
    const root = repo.createTodoItem(db, { todoListId, title: 'parent' }).id;
    const child = repo.createTodoItem(db, { todoListId, parentId: root, title: 'before' }).id;
    await syncDevice(host, 'upload');
    return { root, child };
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    if ((device === b) === local) repo.deleteTodoItem(db, root);
    else repo.updateTodoItem(db, child, { title: 'after' });
    if (device === a) return void await syncDevice(host, 'upload');
    const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
      direction: 'bidirectional', strategy: 'manual',
    });
    expect(result).toMatchObject({ success: false, changes_uploaded: 0, error_message: expect.stringContaining('E_SYNC_CASCADE_DELETE_CONFLICT') });
    expect(db.pluck('SELECT title FROM todo_items WHERE id=?1', [child])).toBe(local ? 'before' : 'after');
  });
  await onDevice(local ? b : a, async ({ host, storage }) => {
    host.ctx.vfsRepo.todos.restoreTodoItem(storage.database('vfs'), root);
    if (!local) await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host }) => {
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    await resolveDeviceRecord(host, 'vfs', 'todo_items', child, local ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  for (const device of [a, await initDevice('title-late', cloud)]) await onDevice(device, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    expect(storage.database('vfs').get('SELECT title,parent_id,deleted_at FROM todo_items WHERE id=?1', [child]))
      .toEqual({ title: 'after', parent_id: root, deleted_at: null });
  });
}, 60_000);

it('keeps independent item tombstones out of either list trash decision and its later restore', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('list-source', cloud), b = await initDevice('list-peer', cloud);
  const lists = await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    const result = ['forward', 'reverse'].map(title => {
      const list = repo.createTodoList(db, { title });
      repo.createTodoItem(db, { todoListId: list.id, title: 'original' });
      const old = repo.createTodoItem(db, { todoListId: list.id, title: 'independent' });
      return { id: list.id, old: old.id };
    });
    await syncDevice(host, 'upload');
    for (const { old } of result) repo.deleteTodoItem(db, old);
    await syncDevice(host, 'upload');
    return result;
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const device of [a, b]) await onDevice(device, async ({ host, storage }) => {
    const db = storage.database('vfs'), repo = host.ctx.vfsRepo.todos;
    repo.deleteTodoList(db, lists[device === a ? 0 : 1]!.id);
    repo.createTodoItem(db, { todoListId: lists[device === a ? 1 : 0]!.id, title: 'new' });
    if (device === a) return void await syncDevice(host, 'upload');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(4);
    const rows = await host.invoke<{ record_id: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    for (const [i, list] of lists.entries()) {
      const active = rows.find(row => row.record_id === list.id && row.side === (i ? 'cloud' : 'local'))!;
      expect(JSON.parse(active.data_json).__sync_cascade_delete.tables).toContainEqual({ table_name: 'todo_items', count: 2 });
      await resolveDeviceRecord(host, 'vfs', 'todo_lists', list.id, i ? 'keep_local' : 'keep_cloud');
    }
    await syncDevice(host, 'bidirectional');
  });
  const c = await initDevice('list-newcomer', cloud);
  for (const restored of [false, true]) {
    if (restored) await onDevice(b, async ({ host, storage }) => {
      for (const { id } of lists) host.ctx.vfsRepo.todos.restoreTodoList(storage.database('vfs'), id);
      await syncDevice(host, 'bidirectional');
    });
    for (const device of [a, c]) await onDevice(device, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      const db = storage.database('vfs');
      for (const { id, old } of lists) {
        const trash = db.pluck<string | null>('SELECT deleted_at FROM todo_lists WHERE id=?1', [id]);
        expect(trash).toEqual(restored ? null : expect.any(String));
        const independent = db.pluck('SELECT deleted_at FROM todo_items WHERE id=?1', [old]);
        expect(independent).toEqual(expect.any(String));
        expect(independent).not.toBe(trash);
        expect(db.all('SELECT title,deleted_at FROM todo_items WHERE todo_list_id=?1 AND id<>?2 ORDER BY title', [id, old]))
          .toEqual([{ title: 'new', deleted_at: trash }, { title: 'original', deleted_at: trash }]);
      }
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    });
  }
}, 60_000);

it('holds replies added after a conflict without splitting unrelated conversation purges', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('purge-origin', cloud), b = await initDevice('purge-peer', cloud);
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const id of ['before', 'pending', 'after', 'rename']) {
      db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
        VALUES (?1,'chat',?1,?2,?2)`, ['sess_' + id, new Date().toISOString()]);
      addChatReply(db, 'sess_' + id, id);
    }
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onDevice(a, async ({ host, storage }) => {
    await changeChatTrash(storage, false, 'sess_pending');
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    addChatReply(db, 'sess_pending', 'first');
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, conflicts_detected: 2 });
    db.run("DELETE FROM chat_v2_sessions WHERE id='sess_before'");
    addChatReply(db, 'sess_pending', 'second');
    db.run("DELETE FROM chat_v2_sessions WHERE id='sess_pending'");
    db.run("DELETE FROM chat_v2_sessions WHERE id='sess_after'");
    db.run("UPDATE chat_v2_sessions SET title='edited',updated_at=?1 WHERE id='sess_rename'", [new Date().toISOString()]);
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 9, conflicts_detected: 2 });
    expect(db.all("SELECT record_id FROM __change_log WHERE sync_version=0 AND operation='DELETE' ORDER BY record_id"))
      .toEqual(['att_first', 'att_pending', 'att_second', 'blk_first', 'blk_pending', 'blk_second',
        'msg_first', 'msg_pending', 'msg_second', 'sess_pending'].map(record_id => ({ record_id })));
  });
  await onDevice(b, async ({ host }) => {
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', 'sess_pending', 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  await onDevice(a, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('chat_v2');
    expect(db.all('SELECT id,title FROM chat_v2_sessions')).toEqual([{ id: 'sess_rename', title: 'edited' }]);
    expect(db.all('SELECT id FROM chat_v2_attachments')).toEqual([{ id: 'att_rename' }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it('rechecks every cached attachment before accepting new replies or a later explicit removal', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('latest-cloud', cloud), b = await initDevice('older-cache', cloud);
  const ids = ['sess_more', 'sess_replace'];
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const id of ids) {
      db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
        VALUES (?1,'chat',?1,?2,?2)`, [id, new Date().toISOString()]);
      addChatReply(db, id, id);
    }
    await syncDevice(host, 'upload');
  });
  const [first] = await listAllChangeKeys(cloud);
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onDevice(a, async ({ host, storage }) => {
    for (const id of ids) await changeChatTrash(storage, false, id);
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const id of ids) db.run('DELETE FROM chat_v2_sessions WHERE id=?1', [id]);
    expect((await syncDevice(host, 'bidirectional')).conflicts_detected).toBe(4);
  });
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const id of ids) await changeChatTrash(storage, true, id);
    db.run("DELETE FROM chat_v2_messages WHERE id='msg_sess_replace'");
    for (const id of ids) addChatReply(db, id, id + '_new');
    await syncDevice(host, 'upload');
  });
  const last = (await listAllChangeKeys(cloud)).at(-1)!;
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    const previews = () => db.all('SELECT id FROM __sync_conflicts WHERE resolved_at IS NULL ORDER BY id');
    const before = previews();
    for (const key of [first!, last]) {
      const original = cloud.bytes(key)!;
      const payload: { changes: EngineChange[] } = JSON.parse(Buffer.from(await compression.zstdDecode(original)).toString());
      if (key === first) {
        const row = payload.changes.find(row => row.record_id === 'att_sess_more')!;
        row.record_id = 'att_elsewhere';
        Object.assign(row.data!, { id: row.record_id, message_id: 'msg_elsewhere', block_id: 'blk_elsewhere' });
      } else {
        delete payload.changes.find(row => row.record_id === 'att_sess_replace')!.hard_delete;
      }
      try {
        await cloud.put(key, await compression.zstdEncode(new TextEncoder().encode(JSON.stringify(payload)), 3));
        // The command reports failures during transfer in SyncResponse.
        // Only the separate, empty-pull recovery below rejects the IPC.
        const failure = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', {
          direction: 'bidirectional', strategy: 'manual',
        });
        expect(failure).toMatchObject({ success: false, changes_uploaded: 0, changes_downloaded: 0 });
        expect(failure.error_message).toContain('E_SYNC_CASCADE_DELETE_CONFLICT');
        expect(previews()).toEqual(before);
        expect(db.pluck("SELECT COUNT(*) FROM __sync_quarantine WHERE table_name='chat_v2_attachments'")).toBe(2);
      } finally { await cloud.put(key, original); }
    }
    db.run("UPDATE __sync_quarantine SET error='fault' WHERE record_id='att_sess_more'");
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    expect(previews()).not.toEqual(before);
    for (const id of ids) await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', id, 'keep_cloud');
    await syncDevice(host, 'bidirectional');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
  });
  await onDevice(await initDevice('late-chat-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('chat_v2');
    expect(db.all('SELECT id FROM chat_v2_attachments ORDER BY id')).toEqual([
      { id: 'att_sess_more' }, { id: 'att_sess_more_new' }, { id: 'att_sess_replace_new' },
    ]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it('rechecks a changed purge after restart and restores only a complete held conversation', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('mixed-origin', cloud), b = await initDevice('mixed-peer', cloud);
  const names = ['preserve_cloud', 'preserve_local', 'purge_cloud', 'purge_local', 'escalate', 'unseen', 'new_purge'];
  const sid = (name: string) => 'sess_' + name;
  const trash = (storage: ReturnType<typeof createStorageService>, name: string) => changeChatTrash(storage, false, sid(name));
  const purge = (db: SqlExecutor, name: string) => db.run('DELETE FROM chat_v2_sessions WHERE id=?1', [sid(name)]);
  const ids = (db: SqlExecutor, name: string) => db.all<{ id: number }>(
    "SELECT id FROM __sync_conflicts WHERE table_name='chat_v2_sessions' AND record_id=?1 AND resolved_at IS NULL",
    [sid(name)],
  ).map(row => row.id);
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const name of names) {
      db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
        VALUES (?1,'chat',?2,?3,?3)`, [sid(name), name, new Date().toISOString()]);
      addChatReply(db, sid(name), name);
    }
    await syncDevice(host, 'upload');
  });
  const first = (await listAllChangeKeys(cloud))[0]!;
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const name of ['preserve_cloud', 'purge_local', 'escalate', 'unseen']) await trash(storage, name);
    for (const name of ['preserve_local', 'purge_cloud']) purge(db, name);
    addChatReply(db, sid('new_purge'), 'temporary');
    await syncDevice(host, 'upload');
    purge(db, 'unseen');
    await syncDevice(host, 'upload');
  });
  const previous = await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const name of ['preserve_local', 'purge_cloud', 'new_purge']) await trash(storage, name);
    addChatReply(db, sid('preserve_cloud'), 'before_first_purge');
    for (const name of ['preserve_cloud', 'purge_local']) purge(db, name);
    for (const name of ['escalate', 'unseen']) addChatReply(db, sid(name), 'offline_' + name);
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ conflicts_detected: 14, changes_uploaded: 0 });
    expect(db.all(`SELECT record_id FROM __change_log WHERE operation='DELETE' AND sync_version=0
      AND record_id IN ('att_before_first_purge','blk_before_first_purge','msg_before_first_purge')
      ORDER BY record_id`)).toEqual([
      { record_id: 'att_before_first_purge' }, { record_id: 'blk_before_first_purge' }, { record_id: 'msg_before_first_purge' },
    ]);
    // An old preview has counts but no retained child IDs. A purge after
    // closing the app must not send individual child DELETEs by themselves.
    db.run(`UPDATE __sync_conflicts SET data_json=json_remove(data_json,'$.__sync_cascade_delete.members')
      WHERE resolved_at IS NULL AND record_id=?1`, [sid('escalate')]);
    return { escalation: ids(db, 'escalate'), purge: ids(db, 'new_purge') };
  });
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    purge(db, 'escalate');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    const original = cloud.bytes(first)!;
    try {
      await cloud.put(first, new Uint8Array([1, 2, 3]));
      await expect(host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional', strategy: 'manual' }))
        .rejects.toContain('E_SYNC_CASCADE_DELETE_CONFLICT');
      expect(ids(db, 'escalate')).toEqual(previous.escalation);
    } finally { await cloud.put(first, original); }
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, conflicts_detected: 2 });
    expect(ids(db, 'escalate')).not.toEqual(previous.escalation);
  });
  await onDevice(a, async ({ host, storage }) => {
    purge(storage.database('chat_v2'), 'new_purge');
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    for (const [name, expectedConflictIds] of [['escalate', previous.escalation], ['new_purge', previous.purge]] as const) {
      await expect(host.invoke('data_governance_resolve_record_conflict', {
        databaseName: 'chat_v2', tableName: 'chat_v2_sessions', recordId: sid(name), resolution: 'keep_cloud', expectedConflictIds,
      })).rejects.toContain('E_SYNC_CONFLICT_CHANGED');
    }
    const intact = ids(db, 'preserve_cloud');
    db.run("UPDATE __sync_quarantine SET error='fault' WHERE record_id='att_preserve_cloud'");
    for (const _attempt of ['first click', 'repeat click']) {
      await expect(resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', sid('preserve_cloud'), 'keep_cloud'))
        .rejects.toContain('E_SYNC_CASCADE_DELETE_CONFLICT');
      expect(ids(db, 'preserve_cloud')).toEqual(intact);
      expect(db.pluck("SELECT COUNT(*) FROM chat_v2_sessions WHERE id='sess_preserve_cloud'")).toBe(0);
    }
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, conflicts_detected: 2 });
    expect(ids(db, 'preserve_cloud')).not.toEqual(intact);
    for (const name of names) await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', sid(name),
      ['preserve_cloud', 'purge_cloud', 'escalate'].includes(name) ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
    expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(0);
  });
  const verify = async (peer: DeviceSpec, restored: boolean) => onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('chat_v2');
    for (const name of names) {
      const removed = name.startsWith('purge_');
      const row = db.get('SELECT persist_status FROM chat_v2_sessions WHERE id=?1', [sid(name)]);
      expect(row).toEqual(removed ? undefined : { persist_status: restored || name === 'unseen' ? 'active' : 'deleted' });
      expect(db.pluck(`SELECT COUNT(*) FROM chat_v2_attachments a JOIN chat_v2_blocks b ON b.id=a.block_id
        JOIN chat_v2_messages m ON m.id=b.message_id AND m.id=a.message_id WHERE m.session_id=?1`, [sid(name)]))
        .toBe(removed ? 0 : name === 'unseen' ? 2 : 1);
    }
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  const c = await initDevice('mixed-reader', cloud);
  await verify(a, false);
  await verify(c, false);
  await onDevice(b, async ({ host, storage }) => {
    for (const name of ['preserve_cloud', 'preserve_local', 'new_purge', 'escalate']) await changeChatTrash(storage, true, sid(name));
    await syncDevice(host, 'bidirectional');
  });
  await verify(c, true);
  await verify(await initDevice('mixed-late-reader', cloud), true);
}, 60_000);

it('retires obsolete conversation trash choices without losing later replies or independent edits', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('chat-origin', cloud), b = await initDevice('chat-offline', cloud);
  const staged = ['cloud_restore', 'local_restore', 'cloud_trash', 'local_trash', 'both_purge'];
  const choices = ['forward_keep', 'forward_trash', 'reverse_keep', 'reverse_trash'];
  const sessions = ['before_pull', ...staged, ...choices];
  const editAtOrigin = new Set(['local_restore', 'cloud_trash', 'reverse_keep', 'reverse_trash']);
  const sid = (name: string) => 'sess_' + name;
  const conflicts = (host: DeviceHost) => host.invoke<{ id: number; record_id: string }[]>('data_governance_list_record_conflicts', {});
  const modify = async (storage: ReturnType<typeof createStorageService>, name: string, edit: boolean) => {
    const db = storage.database('chat_v2');
    if (edit) addChatReply(db, sid(name), 'added_' + name);
    else if (name === 'both_purge') db.run('DELETE FROM chat_v2_sessions WHERE id=?1', [sid(name)]);
    else await changeChatTrash(storage, false, sid(name));
  };
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    for (const name of sessions) {
      db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
        VALUES (?1,'chat',?2,?3,?3)`, [sid(name), name, new Date().toISOString()]);
      addChatReply(db, sid(name), name);
    }
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onDevice(a, async ({ host, storage }) => {
    for (const name of sessions) await modify(storage, name, editAtOrigin.has(name));
    await syncDevice(host, 'upload');
    await changeChatTrash(storage, true, sid('before_pull'));
    await syncDevice(host, 'upload');
  });
  const held = await onDevice(b, async ({ host, storage }) => {
    for (const name of sessions) await modify(storage, name, !editAtOrigin.has(name));
    expect(await syncDevice(host, 'bidirectional', 'use_cloud')).toMatchObject({ conflicts_detected: 18, error_message: null });
    expect(await host.invoke('data_governance_list_quarantine', {})).toEqual([]);
    const rows = await conflicts(host);
    expect(rows.some(r => r.record_id === sid('before_pull'))).toBe(false);
    return rows;
  });
  await onDevice(a, async ({ host, storage }) => {
    await changeChatTrash(storage, true, sid('cloud_restore'));
    await changeChatTrash(storage, false, sid('cloud_trash'));
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host, storage }) => {
    await changeChatTrash(storage, true, sid('local_restore'));
    const db = storage.database('chat_v2');
    db.run("UPDATE chat_v2_blocks SET content='edited',updated_at=?1 WHERE id='blk_local_restore'", [new Date().toISOString()]);
    db.run("UPDATE chat_v2_sessions SET title='renamed',updated_at=?1 WHERE id='sess_local_restore'", [new Date().toISOString()]);
    addChatReply(db, sid('local_restore'), 'more');
    await modify(storage, 'local_trash', false);
    await modify(storage, 'both_purge', false);
    await syncDevice(host, 'bidirectional', 'manual');
    expect(await conflicts(host)).toHaveLength(8);
    for (const name of staged) {
      const ids = held.filter(r => r.record_id === sid(name)).map(r => r.id);
      await expect(host.invoke('data_governance_resolve_record_conflict', {
        databaseName: 'chat_v2', tableName: 'chat_v2_sessions', recordId: sid(name),
        resolution: editAtOrigin.has(name) ? 'keep_local' : 'keep_cloud', expectedConflictIds: ids,
      })).rejects.toContain('E_SYNC_CONFLICT_CHANGED');
    }
    for (const name of choices) await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', sid(name),
      editAtOrigin.has(name) === name.endsWith('_keep') ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  for (const peer of [b, a, await initDevice('chat-newcomer', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('chat_v2');
    expect(await conflicts(host)).toEqual([]);
    expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(0);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    expect(db.pluck("SELECT content FROM chat_v2_blocks WHERE id='blk_local_restore'")).toBe('edited');
    expect(db.pluck("SELECT title FROM chat_v2_sessions WHERE id='sess_local_restore'")).toBe('renamed');
    for (const name of sessions) {
      expect(db.pluck('SELECT persist_status FROM chat_v2_sessions WHERE id=?1', [sid(name)]))
        .toBe(name === 'both_purge' ? undefined : name.endsWith('_trash') ? 'deleted' : 'active');
      expect(db.pluck(`SELECT COUNT(*) FROM chat_v2_attachments a JOIN chat_v2_blocks b ON b.id=a.block_id
        JOIN chat_v2_messages m ON m.id=b.message_id AND m.id=a.message_id WHERE m.session_id=?1`, [sid(name)]))
        .toBe(name === 'both_purge' ? 0 : name === 'local_restore' ? 3 : 2);
    }
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([
  { reverse: false, resolution: 'keep_local' }, { reverse: false, resolution: 'keep_cloud' },
  { reverse: true, resolution: 'keep_local' }, { reverse: true, resolution: 'keep_cloud' },
])('holds a task, list and conversation with their unsent children until explicit $resolution (local purge $reverse)', async ({ reverse, resolution }) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice(reverse ? 'editing' : 'purging', cloud), b = await initDevice(reverse ? 'purging' : 'editing', cloud);
  const file = join(a.dir, 'deleted.json');
  const addItem = (db: SqlExecutor, id: string) => db.run(`INSERT INTO todo_items(id,todo_list_id,title,created_at,updated_at)
    VALUES (?1,'list',?1,?2,?2)`, [id, new Date().toISOString()]);
  const purge = async ({ host, storage }: Parameters<Parameters<typeof onDevice>[1]>[0]) => {
    await host.invoke('delete_document_task', { taskId: 'task' });
    storage.database('vfs').run("DELETE FROM todo_lists WHERE id='list'");
    storage.database('chat_v2').run("DELETE FROM chat_v2_sessions WHERE id='session'");
  };
  const edit = async ({ host, storage }: Parameters<Parameters<typeof onDevice>[1]>[0]) => {
    await rateCard(host, storage.database('mistakes'), 'card', 901);
    addItem(storage.database('vfs'), 'new');
    addChatReply(storage.database('chat_v2'), 'session', 'offline');
  };
  await onReviewDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    await host.invoke('fsrs_enqueue_cards', { ankiCardIds: ['card'] });
    const v = storage.database('vfs'), chat = storage.database('chat_v2');
    v.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('list','练习',?1,?1)", [new Date().toISOString()]);
    addItem(v, 'original');
    chat.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
      VALUES ('session','chat','对话',?1,?1),('other','chat','独立对话',?1,?1)`, [new Date().toISOString()]);
    addChatReply(chat, 'session', 'first');
    addChatReply(chat, 'other', 'unrelated');
    await syncDevice(host, 'upload');
  });
  await onReviewDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onReviewDevice(a, async device => {
    await (reverse ? edit : purge)(device);
    await device.host.invoke('data_governance_export_sync_data', { outputPath: file });
    await syncDevice(device.host, 'upload');
  });
  const stale = await onReviewDevice(b, async device => {
    const { host, storage } = device;
    const db = storage.database('mistakes'), chat = storage.database('chat_v2'), v = storage.database('vfs');
    await (reverse ? purge : edit)(device);
    await expect(host.invoke('data_governance_import_sync_data', { inputPath: file, strategy: 'use_cloud' }))
      .rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect((await syncDevice(host, 'bidirectional', 'use_cloud')).conflicts_detected).toBe(6);
    expect((await syncDevice(host, 'bidirectional', 'keep_local')).changes_uploaded).toBe(0);
    expect(db.all('SELECT reps FROM fsrs_card_states')).toEqual(reverse ? [] : [{ reps: 1 }]);
    expect(v.pluck('SELECT COUNT(*) FROM todo_items')).toBe(reverse ? 0 : 2);
    expect(chat.pluck('SELECT COUNT(*) FROM chat_v2_attachments')).toBe(reverse ? 1 : 3);
    expect(await host.invoke('data_governance_list_quarantine', {})).toEqual([]);
    expect(await host.invoke('data_governance_discard_all_quarantine', {})).toMatchObject({ success: 0, failed: 0 });
    await expect(host.invoke('data_governance_export_sync_data', { outputPath: join(b.dir, 'unresolved.json') }))
      .rejects.toContain('E_SYNC_PENDING_RECORD_DECISION');
    const rows = await host.invoke<{ id: number; table_name: string; data_json: string; side: string }[]>(
      'data_governance_list_record_conflicts', {});
    const active = rows.filter(row => row.side === (reverse ? 'cloud' : 'local'));
    expect(active.map(r => r.table_name).sort()).toEqual(['chat_v2_sessions', 'document_tasks', 'todo_lists']);
    for (const row of active) expect(JSON.parse(row.data_json).__sync_cascade_delete.version).toBe(1);
    return rows.filter(row => row.table_name === 'document_tasks').map(row => row.id);
  });
  await onReviewDevice(reverse ? a : b, async ({ host, storage }) => {
    await rateCard(host, storage.database('mistakes'), 'card', 902);
    if (reverse) await syncDevice(host, 'upload');
  });
  await onReviewDevice(b, async ({ host, storage }) => {
    if (reverse) expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    await expect(host.invoke('data_governance_resolve_record_conflict', {
      databaseName: 'mistakes', tableName: 'document_tasks', recordId: 'task', resolution, expectedConflictIds: stale,
    })).rejects.toContain('E_SYNC_CONFLICT_CHANGED');
    expect(storage.database('mistakes').all('SELECT reps FROM fsrs_card_states')).toEqual(reverse ? [] : [{ reps: 2 }]);
    await resolveDeviceRecord(host, 'mistakes', 'document_tasks', 'task', resolution);
    await resolveDeviceRecord(host, 'vfs', 'todo_lists', 'list', resolution);
    await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_sessions', 'session', resolution);
    await syncDevice(host, 'bidirectional');
  });
  for (const key of await listAllChangeKeys(cloud)) {
    expect(Buffer.from(await compression.zstdDecode(cloud.bytes(key)!)).toString('utf8')).not.toContain('__sync_cascade_delete');
  }
  const keep = resolution === (reverse ? 'keep_cloud' : 'keep_local');
  for (const peer of [a, b, await initDevice('fresh', cloud)]) await onReviewDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const m = storage.database('mistakes'), chat = storage.database('chat_v2'), v = storage.database('vfs');
    expect(m.all('SELECT reps FROM fsrs_card_states')).toEqual(keep ? [{ reps: 2 }] : []);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(keep ? 2 : 0);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(keep ? 2 : 0);
    expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(2);
    expect(v.all("SELECT title FROM todo_items WHERE todo_list_id='list' ORDER BY id").map(r => r.title))
      .toEqual(keep ? ['new', 'original'] : []);
    expect(chat.all(`SELECT b.content FROM chat_v2_attachments a JOIN chat_v2_blocks b ON a.block_id=b.id
      JOIN chat_v2_messages m ON m.id=b.message_id AND a.message_id=m.id ORDER BY b.id`).map(r => r.content))
      .toEqual(keep ? ['正文 first', '正文 offline', '正文 unrelated'] : ['正文 unrelated']);
    for (const db of [m, v, chat]) {
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
      expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    }
  });
}, 60_000);

it.each([
  { localPurge: true, keep: 'keep_cloud', prior: false, next: 'undo' },
  { localPurge: true, keep: 'keep_local', prior: true, next: 'rate' },
  { localPurge: true, keep: 'keep_local', prior: false, next: 'purge' },
  { localPurge: false, keep: 'keep_cloud', prior: false, next: '' },
  { localPurge: false, keep: 'keep_local', prior: true, next: '' },
])('keeps the FSRS review chain together across a pending card purge ($localPurge, $keep, $next)', async ({
  localPurge, keep, prior, next,
}) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('card-origin', cloud);
  const b = await initDevice('card-offline', cloud);
  const transfer = join(a.dir, 'rating.json');
  const purge = (host: DeviceHost) => host.invoke('delete_anki_card', { cardId: 'card' });
  await onReviewDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    const db = storage.database('mistakes');
    db.run(`INSERT INTO anki_cards (id, task_id, front, back, source_type, source_id)
      VALUES ('independent','task','e？','2.72','document','doc')`);
    if (prior) await rateCard(host, db, 'card', 101);
    await syncDevice(host, 'upload');
  });
  const [consumed] = await listAllChangeKeys(cloud);
  const instance = (await readRemoteInstanceId(cloud))!;
  await onReviewDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onReviewDevice(a, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    if (localPurge) {
      await rateCard(host, db, 'card', 202);
      await host.invoke('data_governance_export_sync_data', { outputPath: transfer });
    } else {
      await purge(host);
      // The deleting writer's clock is ahead of the rating device.
      if (prior) db.run("UPDATE __change_log SET changed_at=?1 WHERE operation='DELETE' AND sync_version=0",
        [new Date(Date.now() + 3000).toISOString()]);
    }
    await syncDevice(host, 'upload');
  });
  const before = await onReviewDevice(b, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    if (localPurge) {
      snapshotRecord(db, 'active-before-purge', 'conflict_resolve', 'anki_cards', 'card', 'id');
      await purge(host);
    } else await rateCard(host, db, 'card', 202);
    await rateCard(host, db, 'independent', 505);
    const run = localPurge ? 'data_governance_run_sync' : 'data_governance_run_sync_with_progress';
    await expect(host.invoke(run, { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    if (localPurge && !prior) {
      const listing = cloud.listOutcome.bind(cloud);
      const gap = vi.spyOn(cloud, 'listOutcome').mockImplementation(async prefix => {
        const result = await listing(prefix);
        return { ...result, files: result.files.filter(item => item.key !== consumed) };
      });
      const cursor = host.ctx.syncSupport.state.cursors(instance);
      const pending = pendingRowCount(db, 'mistakes');
      try {
        const failed = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress', { direction: 'bidirectional' });
        expect(failed).toMatchObject({ success: false, error_message: expect.stringContaining('E_SYNC_REVIEW_HISTORY_REQUIRED') });
      } finally { gap.mockRestore(); }
      expect(host.ctx.syncSupport.state.cursors(instance)).toEqual(cursor);
      expect(pendingRowCount(db, 'mistakes')).toBe(pending);
    }
    const strategy = localPurge ? (prior ? 'use_cloud' : 'manual') : prior ? 'keep_local' : 'keep_latest';
    const result = await host.invoke<SyncResponse>(run, { direction: 'bidirectional', strategy });
    expect(result).toMatchObject({ success: true, conflicts_detected: 2 });
    expect(result.changes_uploaded).toBeGreaterThan(0);
    expect((await syncDevice(host, 'bidirectional', localPurge ? 'keep_local' : 'use_cloud')).changes_uploaded).toBe(0);
    expect(b.audits.at(-1)?.details.quarantined).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM fsrs_card_states WHERE anki_card_id='card'")).toBe(localPurge ? 0 : 1);
    expect(pendingRowCount(db, 'mistakes')).toBeGreaterThan(0);
    const rows = await host.invoke<{ id: number; table_name: string; side: string; data_json: string }[]>('data_governance_list_record_conflicts', {});
    expect(rows.map(r => r.table_name)).toEqual(['anki_cards', 'anki_cards']);
    expect(JSON.parse(rows.find(row => row.side === (localPurge ? 'cloud' : 'local'))!.data_json))
      .toMatchObject({ __sync_card_review: { reps: prior ? 2 : 1, last_review_ms: expect.any(Number) } });
    expect(await host.invoke('data_governance_count_record_conflicts', {})).toMatchObject({ total_groups: 1, total_rows: 2 });
    const held = db.pluck<number>('SELECT id FROM __sync_quarantine ORDER BY id LIMIT 1')!;
    expect(await host.invoke('data_governance_list_quarantine', {})).toEqual([]);
    for (const op of ['discard', 'retry']) {
      expect(await host.invoke('data_governance_' + op + '_quarantine', { databaseName: 'mistakes', quarantineId: held })).toBe(false);
      expect(await host.invoke('data_governance_' + op + '_all_quarantine', {})).toMatchObject({ success: 0, failed: 0 });
    }
    await expect(host.invoke('data_governance_export_sync_data', { outputPath: join(b.dir, 'held.json') }))
      .rejects.toContain('E_SYNC_PENDING_RECORD_DECISION');
    if (localPurge) {
      await expect(host.invoke('data_governance_import_sync_data', { inputPath: transfer, strategy: 'use_cloud' }))
        .rejects.toContain('E_SYNC_PENDING_RECORD_DECISION');
      await expect(host.invoke('data_governance_rollback_sync_snapshot_batch', { databaseName: 'mistakes', batchId: 'active-before-purge' }))
        .rejects.toContain('E_SYNC_PENDING_RECORD_DECISION');
      expect(db.pluck("SELECT COUNT(*) FROM anki_cards WHERE id='card'")).toBe(0);
    }
    return rows.map(r => r.id);
  });
  if (next) await onReviewDevice(a, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    if (next === 'purge') await purge(host);
    else if (next === 'rate') await rateCard(host, db, 'card', 404);
    else await host.invoke('fsrs_undo_last_review', {
      cardStateId: db.pluck("SELECT id FROM fsrs_card_states WHERE anki_card_id='card'"),
      expectedLogId: db.pluck("SELECT id FROM fsrs_review_logs WHERE anki_card_id='card'"),
    });
    await syncDevice(host, 'upload');
  });
  const survives = localPurge === (keep === 'keep_cloud');
  const rateWhilePending = !prior && !localPurge;
  await onReviewDevice(b, async ({ host, storage }) => {
    if (rateWhilePending) await rateCard(host, storage.database('mistakes'), 'card', 707);
    if (next || rateWhilePending) {
      if (next) await syncDevice(host, 'bidirectional');
      await expect(host.invoke('data_governance_resolve_record_conflict', { databaseName: 'mistakes', tableName: 'anki_cards',
        recordId: 'card', resolution: keep, mergedDataJson: null, expectedConflictIds: before })).rejects.toContain('E_SYNC_CONFLICT_CHANGED');
    }
    if (next === 'purge') expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
    else await resolveDeviceRecord(host, 'mistakes', 'anki_cards', 'card', keep);
    if (survives) await rateCard(host, storage.database('mistakes'), 'card', 303);
    await syncDevice(host, 'bidirectional');
  });
  for (const key of await listAllChangeKeys(cloud)) {
    expect(Buffer.from(await compression.zstdDecode(cloud.bytes(key)!)).toString('utf8')).not.toContain('__sync_card_review');
  }
  for (const peer of [b, a, await initDevice('card-new', cloud)]) await onReviewDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('mistakes');
    expect(db.all('SELECT id FROM anki_cards ORDER BY id').map(r => r.id)).toEqual(survives ? ['card', 'independent'] : ['independent']);
    const active = !survives ? [] : next === 'undo' ? [303] : [101, 202, 303];
    expect(db.all('SELECT anki_card_id,reps FROM fsrs_card_states ORDER BY anki_card_id')).toEqual([
      ...(survives ? [{ anki_card_id: 'card', reps: active.length }] : []), { anki_card_id: 'independent', reps: 1 },
    ]);
    expect(db.all('SELECT duration_ms FROM fsrs_review_logs WHERE deleted_at IS NULL ORDER BY duration_ms').map(r => r.duration_ms))
      .toEqual([...active, 505]);
    expect(db.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(active.length + 1 + Number(next === 'undo'));
    expect(db.pluck('SELECT COUNT(*) FROM fsrs_review_logs WHERE id NOT IN (SELECT log_id FROM fsrs7_log_memory)')).toBe(0);
    expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs' AND deleted_at IS NULL"))
      .toBe(2 + Number(prior) + Number(next === 'rate') - Number(next === 'undo') + Number(survives) + Number(rateWhilePending));
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    expect(pendingRowCount(db, 'mistakes')).toBe(0);
  });
}, 60_000);

it.each(['keep_local', 'keep_cloud'])('keeps only the chosen card history when the remote user recreates the same id during a decision (%s)', async keep => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('source', cloud), b = await initDevice('offline', cloud);
  await onReviewDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    await rateCard(host, storage.database('mistakes'), 'card', 101);
    await syncDevice(host, 'upload');
  });
  await onReviewDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  await onReviewDevice(a, async ({ host }) => {
    await host.invoke('delete_anki_card', { cardId: 'card' });
    await syncDevice(host, 'upload');
  });
  const before = await onReviewDevice(b, async ({ host, storage }) => {
    await rateCard(host, storage.database('mistakes'), 'card', 202);
    await syncDevice(host, 'bidirectional', 'manual');
    const pending = await host.invoke<{ id: number }[]>('data_governance_list_record_conflicts', {});
    expect(pending).toHaveLength(2);
    return pending.map(r => r.id);
  });
  await onReviewDevice(a, async ({ host, storage }) => {
    const db = storage.database('mistakes');
    db.run(`INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id,updated_at)
      VALUES ('card','task','新问题','新答案','document','doc',?1)`, [new Date(Date.now() + 1000).toISOString()]);
    await rateCard(host, db, 'card', 606);
    await syncDevice(host, 'upload');
  });
  await onReviewDevice(b, async ({ host }) => {
    await syncDevice(host, 'bidirectional');
    await expect(host.invoke('data_governance_resolve_record_conflict', { databaseName: 'mistakes', tableName: 'anki_cards',
      recordId: 'card', resolution: keep, mergedDataJson: null, expectedConflictIds: before })).rejects.toContain('E_SYNC_CONFLICT_CHANGED');
    await resolveDeviceRecord(host, 'mistakes', 'anki_cards', 'card', keep);
    await syncDevice(host, 'bidirectional');
  });
  const c = await initDevice('fresh', cloud);
  for (const peer of [a, b, c]) await onReviewDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const m = storage.database('mistakes');
    const source = keep === 'keep_cloud';
    expect(m.all('SELECT front,back FROM anki_cards')).toEqual([source ? { front: '新问题', back: '新答案' } : { front: 'π？', back: '3.14' }]);
    expect(m.all('SELECT reps FROM fsrs_card_states')).toEqual([{ reps: source ? 1 : 2 }]);
    const logs = m.all<{ id: string; duration_ms: number; state_id: string; snapshot: string }>(
      `SELECT l.id,l.duration_ms,s.id AS state_id,l.state_before_json AS snapshot FROM fsrs_review_logs l
        LEFT JOIN fsrs_card_states s ON s.id=l.card_state_id AND s.anki_card_id=l.anki_card_id ORDER BY l.duration_ms`);
    expect(logs.map(r => r.duration_ms)).toEqual(source ? [606] : [101, 202]);
    for (const row of logs) expect(row.snapshot).toContain(row.state_id);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(logs.length);
    expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(3);
    expect(pendingRowCount(m, 'mistakes')).toBe(0);
    expect(m.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    if (peer === c) {
      const last = logs.at(-1)!;
      expect(await host.invoke('fsrs_undo_last_review', { cardStateId: last.state_id, expectedLogId: last.id }))
        .toMatchObject({ changed: true, undoneLogId: last.id });
    }
  });
}, 60_000);

it('preflights offline learning files across databases, accepts the baseline then reversed rows and keeps unrelated content', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('file-source', cloud);
  const b = await initDevice('file-recipient', cloud);
  const baseline = join(a.dir, 'initial.json'), latest = join(a.dir, 'latest.json'), reversed = join(a.dir, 'reversed.json');
  const id = await onReviewDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: '第一版', content_md: '第一次' } });
    await host.invoke('data_governance_export_sync_data', { outputPath: baseline });
    await syncDevice(host, 'upload');
    await host.invoke('notes_update', { note: { id: note.id, title: '第二版', content_md: '第二次' } });
    const db = storage.database('mistakes');
    db.run("UPDATE anki_cards SET front='第二版',updated_at=?1 WHERE id='card'", [new Date().toISOString()]);
    await rateCard(host, db, 'card', 234);
    await host.invoke('data_governance_export_sync_data', { outputPath: latest });
    const file = readSyncImportData(latest);
    file.pending_changes.reverse();
    writeSyncExportData(reversed, file, 'wx');
    return note.id;
  });
  await onReviewDevice(b, async ({ host, storage }) => {
    const m = storage.database('mistakes'), v = storage.database('vfs');
    const independent = await host.invoke<{ id: string }>('notes_create', { note: { title: '本机独有', content_md: '保留' } });
    const load = (inputPath: string) => host.invoke('data_governance_import_sync_data', { inputPath, strategy: 'use_cloud' });
    await expect(load(latest)).rejects.toContain('E_SYNC_IMPORT_MISSING_PARENT');
    expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(0);
    expect(v.pluck('SELECT COUNT(*) FROM notes')).toBe(1);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(0);
    expect(await load(baseline)).toMatchObject({ success: true });
    await host.invoke('notes_delete', { id });
    await expect(load(reversed)).rejects.toContain('E_SYNC_IMPORT_DELETE_CONFLICT');
    expect(m.pluck("SELECT front FROM anki_cards WHERE id='card'")).toBe('π？');
    expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(0);
    await host.invoke('notes_restore', { id });
    expect(await load(reversed)).toMatchObject({ success: true, needs_manual_resolution: true });
    await resolveDeviceRecord(host, 'vfs', 'notes', id, 'keep_cloud');
    expect(await load(latest)).toMatchObject({ success: true, conflicts_detected: 0, needs_manual_resolution: false });
    // A JSON writer that only knows numbers can spell a REAL zero as 0.
    const compact = join(b.dir, 'numeric.json');
    writeFileSync(compact, JSON.stringify(JSON.parse(readFileSync(latest, 'utf8'))), { flag: 'wx' });
    expect(await load(compact)).toMatchObject({ success: true, conflicts_detected: 0, needs_manual_resolution: false });
    expect(v.pluck('SELECT title FROM notes WHERE id=?1', [id])).toBe('第二版');
    expect(v.pluck('SELECT title FROM notes WHERE id=?1', [independent.id])).toBe('本机独有');
    expect(m.all('SELECT anki_card_id,reps FROM fsrs_card_states')).toEqual([{ anki_card_id: 'card', reps: 1 }]);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(1);
    expect(m.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(1);
    expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(1);
  });
}, 60_000);

it.each(['anki_cards', 'fsrs_card_states', 'fsrs_review_logs'])(
  'does not admit children after a failed %s write or isolated retry and accepts the corrected offline file', async failedTable => {
    const cloud = new MemoryStorage('webdav');
    const a = await initDevice('file-source', cloud), b = await initDevice('file-target', cloud);
    const original = join(a.dir, 'review.json'), invalid = join(a.dir, 'invalid.json');
    await onReviewDevice(a, async ({ host, storage }) => {
      insertTestCard(storage);
      await rateCard(host, storage.database('mistakes'), 'card', 432);
      await host.invoke('data_governance_export_sync_data', { outputPath: original });
      const file = readSyncImportData(original);
      for (const row of file.pending_changes) if (row.table_name === failedTable && row.data) {
        Object.assign(row.data, failedTable === 'anki_cards' ? { front: null }
          : failedTable === 'fsrs_card_states' ? { due_ms: null } : { rating: 999 });
      }
      writeSyncExportData(invalid, file, 'wx');
    });
    await onReviewDevice(b, async ({ host, storage }) => {
      const m = storage.database('mistakes'), v = storage.database('vfs');
      const load = (inputPath: string) => host.invoke('data_governance_import_sync_data', { inputPath, strategy: 'use_cloud' });
      expect(await load(invalid)).toMatchObject({ success: false });
      const quarantined = m.pluck<number>('SELECT COUNT(*) FROM __sync_quarantine')!;
      expect(quarantined).toBeGreaterThan(0);
      expect(await host.invoke('data_governance_retry_all_quarantine', {})).toMatchObject({ success: 0, failed: quarantined });
      expect(m.pluck('SELECT COUNT(*) FROM fsrs_card_states')).toBe(Number(failedTable === 'fsrs_review_logs'));
      expect(m.pluck('SELECT COUNT(*) FROM fsrs_review_logs')).toBe(0);
      expect(m.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(0);
      expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(1);
      expect(await load(original)).toMatchObject({ success: true, conflicts_detected: 0 });
      expect(m.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
      expect(m.all(`SELECT a.id,s.reps,l.duration_ms FROM anki_cards a
        JOIN fsrs_card_states s ON s.anki_card_id=a.id JOIN fsrs_review_logs l ON l.card_state_id=s.id
        JOIN fsrs7_log_memory f ON f.log_id=l.id`)).toEqual([{ id: 'card', reps: 1, duration_ms: 432 }]);
      expect(v.pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(1);
    });
  }, 60_000,
);

it.each([false, true])('refuses upload-only across an unseen edit/deletion boundary without touching either side (local deletion: %s)', async localDelete => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('note-source', cloud);
  const b = await initDevice('note-offline', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  const instance = (await readRemoteInstanceId(cloud))!;
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  const edit = (host: DeviceHost, remove: boolean) => remove
    ? host.invoke('notes_delete', { id })
    : host.invoke('notes_update', { note: { id, title: 'offline edit' } });
  await onDevice(a, async ({ host }) => {
    await edit(host, !localDelete);
    await syncDevice(host, 'upload');
  });
  // A rejected upload must not even negotiate a format upgrade.
  if (localDelete) await cloud.put('data_governance/format.json', Buffer.from('{"format_version":3,"min_reader_version":3}'));
  await onDevice(b, async ({ host, storage }) => {
    await edit(host, localDelete);
    const rows = storage.database('vfs');
    const before = () => ({ note: rows.all('SELECT id,title,deleted_at FROM notes'),
      pending: pendingRowCount(rows, 'vfs'), cursors: host.ctx.syncSupport.state.cursors(instance) });
    const local = before();
    const remote = async () => (await cloud.list('data_governance/')).map(file => [file.key, cloud.bytes(file.key)]);
    const original = await remote();
    const command = localDelete ? 'data_governance_run_sync' : 'data_governance_run_sync_with_progress';
    expect(local.pending).toBeGreaterThan(0);
    await expect(host.invoke(command, { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect(before()).toEqual(local);
    expect(await remote()).toEqual(original);
    const merged = await syncDevice(host, 'bidirectional');
    expect(merged.conflicts_detected).toBeGreaterThan(0);
    expect(merged.changes_uploaded).toBe(0);
    await resolveDeviceRecord(host, 'vfs', 'notes', id, localDelete ? 'keep_cloud' : 'keep_local');
    await syncDevice(host, 'bidirectional');
  });
  for (const peer of [a, await initDevice('note-new', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    expect(storage.database('vfs').all('SELECT title,deleted_at FROM notes')).toEqual([{ title: 'offline edit', deleted_at: null }]);
  });
}, 60_000);

it.each([
  { resolution: 'keep_local', columns: false, unsupported: false },
  { resolution: 'keep_cloud', columns: false, unsupported: false },
  { resolution: 'keep_cloud', columns: true, unsupported: false },
  { resolution: 'keep_cloud', columns: true, unsupported: true },
])('defers an unsent hard deletion and publishes only the explicit choice ($resolution, columns=$columns, unsupported=$unsupported)', async ({
  resolution, columns, unsupported,
}) => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('published-notes', cloud);
  const b = await initDevice('offline-purge', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  const baseline = await onDevice(a, async ({ host, storage }) => {
    await host.invoke('notes_update', { note: { id, title: 'changed' } });
    const db = storage.database('vfs');
    if (columns) {
      await host.invoke('notes_enable_columns', { noteId: id, lease: null,
        expectedUpdatedAt: db.pluck<string>('SELECT updated_at FROM notes WHERE id=?1', [id]) });
    }
    const pinned = db.pluck<string>('SELECT baseline_version_id FROM note_document_formats WHERE note_id=?1', [id]);
    if (columns) {
      expect(pinned).toBeTruthy();
      replaceStoredUnknownFields(db, 'note_document_revisions', pinned!, { future_annotation: 'retained' });
    }
    await syncDevice(host, 'upload');
    return pinned;
  });
  await onDevice(b, async ({ host, storage }) => {
    await host.invoke('notes_delete', { id });
    await host.invoke('notes_hard_delete', { id });
    const result = await syncDevice(host, 'bidirectional', 'manual');
    expect(result.changes_uploaded).toBe(0);
    expect(result.conflicts_detected).toBeGreaterThan(0);
    expect(result.error_message).toBeFalsy();
    const db = storage.database('vfs');
    expect(db.all('SELECT id FROM notes')).toEqual([]);
    expect(db.pluck('SELECT COUNT(*) FROM note_document_revisions')).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM __sync_quarantine WHERE table_name='note_document_revisions'")).toBeGreaterThan(0);
    if (unsupported) {
      // An older embedded version may use a format the current client cannot open.
      const row = db.get<{ payload_json: string; error: string }>(
        "SELECT payload_json,error FROM __sync_quarantine WHERE json_extract(payload_json,'$.data.source')='created' LIMIT 1")!;
      const revision = parseSyncChange(row.payload_json);
      assert(isJsonObject(revision.data));
      revision.data.serializer_version = 'unsupported-future-v2';
      quarantineChange(db, revision, row.error);
    }
    await resolveDeviceRecord(host, 'vfs', 'notes', id, resolution);
    const remaining = await host.invoke<Array<{ table_name: string }>>('data_governance_list_record_conflicts', {});
    expect(remaining.map(row => row.table_name)).toEqual(columns ? ['note_document_formats', 'note_document_formats'] : []);
    if (columns) {
      await resolveDeviceRecord(host, 'vfs', 'note_document_formats', id, resolution);
      expect(getRecordData(db, 'note_document_revisions', baseline!, 'version_id')).toMatchObject({
        note_id: id, pinned: 1, future_annotation: 'retained',
      });
      expect(await host.invoke('notes_get_format', { noteId: id })).toMatchObject({
        baseline_version_id: baseline, required_capabilities: ['ds-columns-v1'],
      });
    }
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(unsupported ? 1 : 0);
    expect(db.pluck('SELECT COUNT(*) FROM note_document_formats')).toBe(resolution === 'keep_cloud' ? 1 : 0);
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
    const next = await syncDevice(host, 'bidirectional');
    if (unsupported) expect(next.error_message).toContain('1 条变更应用失败');
    else expect(next.error_message).toBeFalsy();
    expect(pendingRowCount(db, 'vfs')).toBe(0);
  });
  for (const peer of [a, await initDevice('fresh-reader', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    const db = storage.database('vfs');
    expect(db.all('SELECT n.title,n.deleted_at,r.data FROM notes n LEFT JOIN resources r ON r.id=n.resource_id'))
      .toEqual(resolution === 'keep_cloud' ? [{ title: 'changed', deleted_at: null, data: 'original' }] : []);
    if (columns) expect(getRecordData(db, 'note_document_revisions', baseline!, 'version_id')).toMatchObject({
      note_id: id, pinned: 1, future_annotation: 'retained',
    });
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it('checks only unread shards and respects a later explicit restore on the same note', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('note-writer', cloud);
  const b = await initDevice('note-reader', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'initial' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  const instance = (await readRemoteInstanceId(cloud))!;
  const [consumed] = await listAllChangeKeys(cloud);
  await onDevice(b, async ({ host }) => { await syncDevice(host, 'download'); });
  const unseen = await onDevice(a, async ({ host }) => {
    await host.invoke('notes_delete', { id });
    await syncDevice(host, 'upload');
    const key = (await listAllChangeKeys(cloud)).find(item => item !== consumed)!;
    await host.invoke('notes_restore', { id });
    await syncDevice(host, 'upload');
    return key;
  });
  const list = cloud.listOutcome.bind(cloud);
  const hidden = new Set([consumed, unseen]);
  cloud.listOutcome = async prefix => {
    const result = await list(prefix);
    return { ...result, files: result.files.filter(item => !hidden.has(item.key)) };
  };
  await onDevice(b, async ({ host, storage }) => {
    const cursor = host.ctx.syncSupport.state.cursors(instance);
    await host.invoke('notes_update', { note: { id, title: 'updated' } });
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('缺少序号 2');
    expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBeGreaterThan(0);
    hidden.delete(unseen);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBeGreaterThan(0);
    expect(host.ctx.syncSupport.state.cursors(instance)).toEqual(cursor);
    expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBe(0);
  });
}, 60_000);

it('guards an unread legacy tombstone without consuming it, then allows an explicit keep-local upload', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('legacy-origin', cloud);
  const b = await initDevice('offline-editor', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    await syncDevice(host, 'upload');
    return note.id;
  });
  const instance = (await readRemoteInstanceId(cloud))!;
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const legacy = 'data_governance/changes/legacy-device/1700000000.json';
    await cloud.put(legacy, Buffer.from(JSON.stringify({ total_count: 1, changes_by_table: { notes: 1 },
      entries: [{ id: 1, table_name: 'notes', record_id: id, operation: 'DELETE', changed_at: new Date().toISOString(), sync_version: 0 }],
    })));
    const state = host.ctx.syncSupport.state;
    await host.invoke('notes_update', { note: { id, title: 'edited' } });
    await expect(host.invoke('data_governance_run_sync', { direction: 'upload' })).rejects.toContain('E_SYNC_UPLOAD_DELETE_CONFLICT');
    expect(state.isLegacyProcessed(instance, legacy)).toBe(false);
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ conflicts_detected: 2, changes_uploaded: 0 });
    expect(state.isLegacyProcessed(instance, legacy)).toBe(true);
    await resolveDeviceRecord(host, 'vfs', 'notes', id, 'keep_local');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBeGreaterThan(0);
    expect(pendingRowCount(storage.database('vfs'), 'vfs')).toBe(0);
  });
}, 60_000);

it('V5 retains a hard deletion against an incomplete offline edit and still delivers unrelated notes and history', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('writer', cloud);
  const b = await initDevice('editor', cloud);
  const c = await initDevice('fresh', cloud);
  const root = JSON.stringify({ repoId: 'note-history', kCid: randomBytes(32).toString('hex'),
    masterKeys: [[0, randomBytes(32).toString('hex')]], contentEpoch: 0 });
  const v5 = async (host: DeviceHost, direction: string) => {
    const readSecret = vi.spyOn(host.ctx.settings, 'getSecret')
      .mockImplementation(async key => key === 'cloud_sync.v5_root' ? root : null);
    try {
      return await runSyncV5(host.ctx, { tombstones: {}, workspaceCoordinator: null } as LocalSyncCommandPorts, direction);
    } finally {
      readSecret.mockRestore();
    }
  };
  const id = await onDevice(a, async ({ host }) => {
    const note = await host.invoke<{ id: string }>('notes_create', { note: { title: 'base', content_md: 'original' } });
    expect((await v5(host, 'upload')).success).toBe(true);
    return note.id;
  });
  await onDevice(b, async ({ host, storage }) => {
    expect((await v5(host, 'download')).success).toBe(true);
    expect(storage.database('vfs').all(
      'SELECT content_md FROM note_document_revisions WHERE note_id=?1 AND edit_bucket IS NOT NULL', [id],
    )).toEqual([{ content_md: 'original' }]);
  });
  await onDevice(a, async ({ host }) => {
    await host.invoke('notes_delete', { id });
    await host.invoke('notes_hard_delete', { id });
    await v5(host, 'upload');
  });
  await onDevice(b, async ({ host }) => {
    await host.invoke('notes_update', { note: { id, title: 'offline edit' } });
    await host.invoke('notes_create', { note: { title: 'independent', content_md: 'new body' } });
    await v5(host, 'upload');
  });
  for (const peer of [a, b, c]) await onDevice(peer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const result = await v5(host, peer === b ? 'bidirectional' : 'download');
    expect(result.conflicts_detected).toBe(1);
    expect(result.skipped_changes).toBeGreaterThan(0);
    expect(result.skipped_changes).toBe(db.pluck("SELECT COUNT(*) FROM __sync_applied_ops WHERE materialization_state='pending_fk'"));
    expect(db.all("SELECT r.data FROM notes n JOIN resources r ON r.id=n.resource_id WHERE n.title='independent'"))
      .toEqual([{ data: 'new body' }]);
    expect(db.all('SELECT title FROM notes WHERE id=?1', [id])).toEqual(peer === b ? [{ title: 'offline edit' }] : []);
    expect(await v5(host, 'download')).toMatchObject({ changes_downloaded: 0, conflicts_detected: 0 });
    expect(db.all("SELECT side FROM __sync_conflicts WHERE table_name='notes' AND record_id=?1 AND resolved_at IS NULL ORDER BY side", [id]))
      .toEqual([{ side: 'cloud' }, { side: 'local' }]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  });
  await onDevice(a, async ({ host, storage }) => {
    await resolveDeviceRecord(host, 'vfs', 'notes', id, 'keep_cloud');
    expect(await v5(host, 'bidirectional')).toMatchObject({ skipped_changes: 0, conflicts_detected: 0 });
    expect(storage.database('vfs').pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  });
  for (const peer of [b, c, await initDevice('later', cloud)]) await onDevice(peer, async ({ host, storage }) => {
    expect((await v5(host, 'download')).skipped_changes).toBe(0);
    expect(await host.invoke('notes_get', { id })).toMatchObject({ title: 'offline edit', content_md: 'original' });
    expect(storage.database('vfs').all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 60_000);

it.each([3, 4])('v%s upload alone cannot acknowledge peer shards, unpublished objects, legacy or duplicate sequences', async version => {
  const cloud = new MemoryStorage('webdav');
  await cloud.put('data_governance/format.json', Buffer.from(JSON.stringify({ format_version: version, min_client: version })));
  const source = await initDevice('cursor-owner', cloud);
  const reader = await initDevice('cursor-reader', cloud);
  const publish = (number: number) => onDevice(source, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES (?1,'peer','2025-01-01','2025-01-02')`, [`peer-${number}`]);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  await publish(1);
  const instance = (await readRemoteInstanceId(cloud, true))!;
  const [first] = await listAllChangeKeys(cloud);
  const manifest = deviceManifestKey(source.deviceId);
  await onDevice(reader, async ({ host }) => { await syncDevice(host, 'download'); });
  for (const n of [2, 3]) {
    const previous = cloud.bytes(manifest)!;
    await publish(n);
    // A shard may be durable even when updating the author's manifest fails.
    if (n === 3) await cloud.put(manifest, previous);
    await onDevice(reader, async ({ host, storage }) => {
      const codec = await createPayloadCodec(undefined, null);
      const state = host.ctx.syncSupport.state;
      const behind = () => hasUnappliedRemoteChanges(cloud, { deviceId: reader.deviceId, codec }, state);
      const db = storage.database('vfs');
      try {
        const before = state.cursors(instance);
        db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
          VALUES (?1,'local','2025-01-01','2025-01-02')`, [`reader-${n}`]);
        expect(pendingRowCount(db, 'vfs')).toBe(1);
        expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
        expect(pendingRowCount(db, 'vfs')).toBe(0);
        expect(state.cursors(instance)).toEqual(before);
        expect(await behind()).toBe(true);
        expect((await syncDevice(host, 'download')).changes_downloaded).toBe(1);
        expect(await behind()).toBe(false);
        if (n === 3) {
          await cloud.put(`${first}.tmp`, new Uint8Array());
          expect(await behind()).toBe(false);
          const legacy = 'data_governance/changes/cursor-owner/1700000000.json';
          await cloud.put(legacy, Buffer.from('[]'));
          expect(await behind()).toBe(true);
          state.markLegacyProcessed(instance, legacy);
          expect(await behind()).toBe(false);
          await cloud.put(first!.replace('.json.zst', '-duplicate.json.zst'), cloud.bytes(first!)!);
          expect(await behind()).toBe(true);
        }
      } finally { codec.dispose(); }
    });
  }
}, 60_000);

const recoveryConfig = {
  provider: 'webdav', root: 'sync', webdav: { endpoint: 'https://dav.example.com', username: 'u', password: '' },
};
function previewRecovery(host: DeviceHost) {
  return host.invoke<Awaited<ReturnType<typeof previewMissingRecords>>>(
    'data_governance_preview_missing_records', { cloudConfig: recoveryConfig });
}
function confirmRecovery(host: DeviceHost, previewId: string | null, cloudConfig = recoveryConfig) {
  return host.invoke<SyncResponse>('data_governance_run_sync_with_progress',
    { direction: 'upload_missing', cloudConfig, previewId });
}

it.each(['keep_local', 'keep_cloud'])('compares unsent restored edits before publishing a decision (%s)', async resolution => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('old-cloud', cloud);
  const b = await initDevice('offline-edit', cloud);
  const id = await onDevice(a, async ({ host }) => {
    const saved = await host.invoke<{ id: string }>('notes_create', { note: { title: '数学', content_md: '共同版本' } });
    await syncDevice(host, 'upload');
    return saved.id;
  });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    await host.invoke('notes_update', { note: { id, content_md: '离线修改' } });
    const db = storage.database('vfs');
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(db.pluck('SELECT COUNT(*) FROM __change_log')).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='notes' AND record_id=?1 AND resolution='restored_pending'", [id])).toBe(1);
  });
  await onDevice(a, async ({ host }) => {
    await host.invoke('notes_update', { note: { id, content_md: '云端修订' } });
    await syncDevice(host, 'upload');
  });
  await onDevice({ ...b, deviceId: 'recipient' }, async ({ host, storage }) => {
    const db = storage.database('vfs');
    const body = () => db.pluck('SELECT r.data FROM notes n JOIN resources r ON n.resource_id=r.id WHERE n.id=?1', [id]);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    expect(body()).toBe('离线修改');
    const conflicts = await host.invoke<{ id: number; side: string; data_json: string; record_id: string }[]>(
      'data_governance_list_record_conflicts', {});
    const noteRows = conflicts.filter(row => row.record_id === id);
    expect(noteRows.map(row => [row.side, JSON.parse(row.data_json).content_md]).sort())
      .toEqual([['cloud', '云端修订'], ['local', '离线修改']]);
    await host.invoke('data_governance_resolve_record_conflict', {
      databaseName: 'vfs', tableName: 'notes', recordId: id, resolution,
      mergedDataJson: null, expectedConflictIds: noteRows.map(row => row.id),
    });
    expect(body()).toBe(resolution === 'keep_local' ? '离线修改' : '云端修订');
    expect(db.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE table_name='notes' AND record_id=?1 AND resolution='restored_pending'", [id])).toBe(0);
    await syncDevice(host, 'bidirectional');
    expect(await syncDevice(host, 'bidirectional')).toMatchObject({ changes_uploaded: 0, conflicts_detected: 0 });
    expect(await host.invoke('data_governance_list_record_conflicts', {})).toEqual([]);
  });
});

it('supplements unedited restored notes and review history once, preserving cloud edits, trash and hard deletes', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('library', cloud);
  const b = await initDevice('restored-library', cloud);
  const ids = await onDevice(a, async ({ host }) => {
    const create = (title: string) => host.invoke<{ id: string }>('notes_create', { note: { title, content_md: title } });
    const notes = [await create('cloud'), await create('hard'), await create('soft'), await create('recreated')];
    await syncDevice(host, 'upload');
    return notes.map(item => item.id);
  });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    await host.invoke('notes_create', { note: { title: 'restored', content_md: 'body in backup' } });
    const trash = await host.invoke<{ id: string }>('notes_create', { note: { title: 'local trash', content_md: 'private' } });
    await host.invoke('notes_delete', { id: trash.id });
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      const cardStateId = await enqueueTestCard(storage, review);
      await review.invoke('fsrs_rate', { cardStateId, rating: 3, durationMs: 137, clientOpId: crypto.randomUUID() });
    } finally { await review.dispose(); }
    for (const name of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
      storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    }
  });
  await onDevice(a, async ({ host }) => {
    await host.invoke('notes_update', { note: { id: ids[0], content_md: 'newer on the server' } });
    for (const id of ids.slice(1)) await host.invoke('notes_delete', { id });
    await host.invoke('notes_hard_delete', { id: ids[1] });
    await syncDevice(host, 'upload');
    await host.invoke('notes_restore', { id: ids[3] });
    await host.invoke('notes_update', { note: { id: ids[3], content_md: 'cloud revival' } });
    await syncDevice(host, 'upload');
  });
  const restored = await onDevice(b, async ({ host, storage, settings }) => {
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_NEEDS_SYNC');
    settings.save(FULL_SNAPSHOT_PUSH_SETTING_KEY, 'old-token');
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(0);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    const pre = await previewRecovery(host);
    expect(pre.tables).toEqual(expect.arrayContaining([
      { database_name: 'vfs', table_name: 'notes', count: 1 },
      { database_name: 'mistakes', table_name: 'fsrs_review_logs', count: 1 },
      { database_name: 'mistakes', table_name: 'fsrs7_log_memory', count: 1 },
    ]));
    expect(pre.skipped_existing).toBeGreaterThan(0);
    persistHlcFloorAcrossDatabases(storage, Date.now() + 3000, ['mistakes']);
    expect(await confirmRecovery(host, pre.preview_id)).toMatchObject({
      success: true, changes_uploaded: pre.candidate_count, changes_downloaded: 0, skipped_changes: 0,
    });
    await expect(confirmRecovery(host, pre.preview_id)).rejects.toContain('E_SYNC_SUPPLEMENT_STALE');
    expect(await previewRecovery(host)).toMatchObject({ preview_id: null, candidate_count: 0 });
    const db = storage.database('mistakes');
    return {
      states: db.all('SELECT id,reps,updated_at FROM fsrs_card_states'),
      logs: db.all('SELECT id,card_state_id,updated_at FROM fsrs_review_logs'),
      memory: db.all('SELECT * FROM fsrs7_log_memory'),
    };
  });
  await onDevice(await initDevice('library-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs'), cards = storage.database('mistakes');
    expect(db.all(`SELECT n.title,r.data FROM notes n JOIN resources r ON r.id=n.resource_id
      WHERE n.deleted_at IS NULL ORDER BY n.title`)).toEqual([
      { title: 'cloud', data: 'newer on the server' }, { title: 'recreated', data: 'cloud revival' },
      { title: 'restored', data: 'body in backup' },
    ]);
    expect(db.all("SELECT title FROM notes WHERE deleted_at IS NOT NULL")).toEqual([{ title: 'soft' }]);
    expect(db.pluck("SELECT COUNT(*) FROM resources WHERE data='private'")).toBe(0);
    expect(cards.all('SELECT id,reps,updated_at FROM fsrs_card_states')).toEqual(restored.states);
    expect(cards.all('SELECT id,card_state_id,updated_at FROM fsrs_review_logs')).toEqual(restored.logs);
    expect(cards.all('SELECT * FROM fsrs7_log_memory')).toEqual(restored.memory);
    for (const table of [db, cards]) expect(table.all('PRAGMA foreign_key_check')).toEqual([]);
  });
}, 120000);

it('binds a supplement to its exact rows and destination, and refuses incomplete V4 history without rewriting the local vault', async () => {
  const cloud = new MemoryStorage('webdav'), other = new MemoryStorage('webdav');
  const format = 'data_governance/format.json';
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  await cloud.put(format, bytes({ format_version: 4, min_client: 4 }));
  const a = await initDevice('v4-publisher', cloud), b = await initDevice('v4-reader', cloud);
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('seen','task',datetime('now'),datetime('now'))");
    await syncDevice(host, 'upload');
    db.run("UPDATE todo_lists SET title='new title' WHERE id='seen'");
    await syncDevice(host, 'upload');
  });
  const shards = cloud.keys().filter(k => k.startsWith('data_governance/v4/shards/'));
  expect(shards).toHaveLength(2);
  let target = cloud;
  await onDevice(b, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('saved','restored',datetime('now'),datetime('now'))");
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await syncDevice(host, 'bidirectional');
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='seen'")).toBe('new title');
    const first = await previewRecovery(host);
    expect(first.candidate_count).toBe(1);
    target = other;
    await expect(confirmRecovery(host, first.preview_id, { ...recoveryConfig, root: 'elsewhere' }))
      .rejects.toContain('E_SYNC_SUPPLEMENT_STALE');
    expect(other.putLog).toEqual([]);
    target = cloud;
    await expect(confirmRecovery(host, first.preview_id)).rejects.toContain('E_SYNC_SUPPLEMENT_STALE');
    const second = await previewRecovery(host);
    db.run("UPDATE todo_lists SET title='edited' WHERE id='saved'");
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await expect(confirmRecovery(host, second.preview_id)).rejects.toContain('E_SYNC_SUPPLEMENT_STALE');

    const listing = cloud.listOutcome.bind(cloud);
    const gap = vi.spyOn(cloud, 'listOutcome').mockImplementation(async prefix => {
      const result = await listing(prefix);
      return { ...result, files: result.files.filter(file => file.key !== shards[0]) };
    });
    try { await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY'); }
    finally { gap.mockRestore(); }
    const descriptor = cloud.bytes(format)!;
    await cloud.put(format, bytes({ format_version: 4, min_client: 4,
      checkpoint: { generation: 1, shard_cursors: {}, complete: true, full_listing_verified: true } }));
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY');
    await cloud.put(format, descriptor);
    const instance = 'data_governance/instance.json', instanceBytes = cloud.bytes(instance)!;
    await cloud.put(instance, bytes({ ...JSON.parse(cloud.text(instance)!), format_version: 9 }));
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY');
    await cloud.put(instance, instanceBytes);

    const key = shards[0]!, raw = cloud.bytes(key)!;
    const payload = JSON.parse(new TextDecoder().decode(await compression.zstdDecode(raw)));
    const row = payload.changes[0], original = row.data;
    for (const invalid of [
      { ...payload, total_count: 0, changes: [] },
      { ...payload, device_id: 'unrelated' },
      ...[
        { data: { ...original, future_column: true } }, { data: { ...original, title: undefined } },
        { data: { ...original, title: null } }, { table_name: 'future_table' }, { source_seq: 99 },
        { source_device_id: 'unrelated' }, { operation: 'Delete', data: { ...original, id: 'another' } },
      ].map(edit => ({ ...payload, changes: [{ ...row, ...edit }] })),
    ]) {
      await cloud.put(key, await compression.zstdEncode(bytes(invalid), 3));
      await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY');
    }
    await cloud.put(key, raw);
    const valid = await previewRecovery(host);
    expect(valid.candidate_count).toBe(1);
    replaceStoredUnknownFields(db, 'todo_lists', 'saved', { title: 'vault', future_column: true });
    const vault = db.all('SELECT * FROM __sync_unknown_fields');
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_UNSAFE_HISTORY');
    expect(db.pluck("SELECT title FROM todo_lists WHERE id='saved'")).toBe('edited');
    expect(db.all('SELECT * FROM __sync_unknown_fields')).toEqual(vault);
    await cloud.put('sync-v5/head.json', bytes({ generation: 1 }));
    await expect(previewRecovery(host)).rejects.toContain('V5');
    expect(cloud.keys().filter(k => k.startsWith('data_governance/v4/shards/'))).toEqual(shards);
  }, { createStorage: async () => target });
}, 120000);

it('rejects an approval when a peer deleted the candidate during the confirmation dialog', async () => {
  const cloud = new MemoryStorage('webdav');
  const publisher = await initDevice('async-owner', cloud);
  await onDevice(publisher, async ({ host, storage }) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('base','existing','2025-01-01','2025-01-02T00:00:00Z')`);
    await syncDevice(host, 'upload');
  });
  // Prepare the writer's next two verified publications without sharing
  // plugin globals between live hosts. The reader sees them after preview.
  const later = new MemoryStorage('webdav');
  for (const key of cloud.keys()) await later.put(key, cloud.bytes(key)!);
  await onDevice({ ...publisher, cloud: later }, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('candidate','server','2025-02-01','2025-02-02T00:00:00Z')`);
    await syncDevice(host, 'upload');
    db.run("UPDATE todo_lists SET deleted_at=datetime('now'),updated_at=datetime('now') WHERE id='candidate'");
    await syncDevice(host, 'upload');
  });
  await onDevice(await initDevice('async-restored', cloud), async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('candidate','backup','2025-01-01','2025-01-02T00:00:00Z')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await syncDevice(host, 'bidirectional');
    const pre = await previewRecovery(host);
    expect(pre.candidate_count).toBe(1);
    for (const key of later.keys()) await cloud.put(key, later.bytes(key)!);
    await expect(confirmRecovery(host, pre.preview_id)).rejects.toContain('E_SYNC_SUPPLEMENT_NEEDS_SYNC');
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    const pending = () => db.all("SELECT id,side FROM __sync_conflicts WHERE record_id='candidate' AND resolved_at IS NULL ORDER BY id");
    const before = pending();
    expect(before).toEqual(expect.arrayContaining([
      expect.objectContaining({ side: 'local' }), expect.objectContaining({ side: 'cloud' }),
    ]));
    expect(await previewRecovery(host)).toMatchObject({ candidate_count: 0, preview_id: null });
    expect(pending()).toEqual(before);
    expect(db.get("SELECT title,deleted_at FROM todo_lists WHERE id='candidate'"))
      .toEqual({ title: 'backup', deleted_at: null });
    await expect(confirmRecovery(host, pre.preview_id)).rejects.toContain('E_SYNC_SUPPLEMENT_STALE');
  });
  await onDevice(await initDevice('async-mixed', cloud), async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES
      ('candidate','backup','2025-01-01','2025-01-02T00:00:00Z'),
      ('unpublished','other','2025-01-01','2025-01-02T00:00:00Z')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_NEEDS_SYNC');
  });
  await onDevice(await initDevice('async-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM todo_lists WHERE id='unpublished'")).toBe(0);
    expect(storage.database('vfs').get("SELECT title,deleted_at FROM todo_lists WHERE id='candidate'"))
      .toMatchObject({ title: 'server', deleted_at: expect.any(String) });
  });
}, 120000);

it.each([false, true])('replays legacy chat clocks in a single or split download (reverse writer order %s)', async swap => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice(swap ? 'chat-content-receiver' : 'chat-content-source', cloud);
  const b = await initDevice(swap ? 'chat-content-source' : 'chat-content-receiver', cloud);
  const split = await initDevice('chat-partial', cloud);
  const base = Date.parse('2026-01-03T10:10:10.000Z');
  const published = new Set<string>();
  // Reproduce older writers that had no updated_at on chat child rows.
  // Keep their actual writer IDs, shard sequences, trigger data and codec.
  async function oldClock(late = false) {
    for (const key of await listAllChangeKeys(cloud)) {
      if (published.has(key)) continue;
      published.add(key);
      const payload = JSON.parse(new TextDecoder().decode(await compression.zstdDecode(cloud.bytes(key)!)));
      for (const row of payload.changes as EngineChange[]) {
        if (!isJsonObject(row.data) || !['chat_v2_blocks', 'chat_v2_attachments', 'chat_v2_messages'].includes(row.table_name)) continue;
        const id = row.record_id.slice(4);
        if (late) row.operation = 'Insert';
        row.data.updated_at = null;
        if (row.table_name === 'chat_v2_messages') row.data.timestamp = base + 299;
        if (row.table_name === 'chat_v2_attachments') row.data.created_at = new Date(base + 301).toISOString();
        if (id === 'migrated') row.changed_at = new Date(base + (row.operation === 'Insert' ? 860000 : 4700)).toISOString();
        else if (row.operation === 'Insert' || id === 'ordered' || id === 'tied') row.changed_at = '2026-01-03 10:10:10';
        else row.changed_at = new Date(base + (id === 'fast' ? 211 : 3000)).toISOString();
      }
      await cloud.put(key, await compression.zstdEncode(new TextEncoder().encode(JSON.stringify(payload)), 3));
    }
  }
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    db.run(`INSERT INTO chat_v2_sessions(id,mode,title,created_at,updated_at)
      VALUES ('sess_old','chat','旧端',?1,?1)`, [new Date().toISOString()]);
    for (const id of ['ordered', 'tied', 'fast', 'slow', 'migrated']) addChatReply(db, 'sess_old', id);
    await syncDevice(host, 'upload');
    db.run("UPDATE chat_v2_messages SET role='assistant' WHERE id='msg_ordered'");
    db.run("UPDATE chat_v2_blocks SET content='new from A' WHERE id='blk_ordered'");
    db.run("UPDATE chat_v2_attachments SET name='new from A' WHERE id IN ('att_ordered','att_slow')");
    await syncDevice(host, 'upload');
    await oldClock();
  });
  await onDevice(split, async ({ host }) => { expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0); });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('chat_v2');
    db.run("UPDATE chat_v2_blocks SET content='new from B' WHERE id IN ('blk_fast','blk_slow','blk_tied')");
    db.run("UPDATE chat_v2_messages SET role='assistant' WHERE id='msg_migrated'");
    db.run("UPDATE chat_v2_attachments SET name='new from B' WHERE id IN ('att_slow','att_migrated')");
    await syncDevice(host, 'upload');
    await oldClock();
  });
  for (const reader of [split, await initDevice('chat-first-read', cloud)]) await onDevice(reader, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download', 'manual')).conflicts_detected).toBe(4);
    const db = storage.database('chat_v2');
    expect(db.all("SELECT content FROM chat_v2_blocks WHERE id IN ('blk_fast','blk_slow','blk_ordered') ORDER BY id"))
      .toEqual([{ content: 'new from B' }, { content: 'new from A' }, { content: 'new from B' }]);
    expect(db.pluck("SELECT COUNT(*) FROM chat_v2_messages WHERE id IN ('msg_ordered','msg_migrated') AND role='assistant'")).toBe(2);
    expect(db.pluck("SELECT name FROM chat_v2_attachments WHERE id='att_ordered'")).toBe('new from A');
    expect(db.pluck("SELECT name FROM chat_v2_attachments WHERE id='att_migrated'")).toBe('new from B');
    expect(db.pluck("SELECT timestamp FROM chat_v2_messages WHERE id='msg_ordered'")).toBe(base + 299);
    expect(db.pluck("SELECT updated_at FROM chat_v2_messages WHERE id='msg_tied'")).toBeNull();
    const versions = (id: string) => db.all<{ data_json: string }>(
      'SELECT data_json FROM __sync_conflicts WHERE record_id=?1 AND resolved_at IS NULL', [id],
    ).map(row => JSON.parse(row.data_json));
    expect(versions('blk_tied').map(row => row.content).sort()).toEqual(['new from B', '正文 tied']);
    expect(versions('att_slow').map(row => row.name).sort()).toEqual(['new from A', 'new from B']);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
  });
  await onDevice(a, async ({ host, storage }) => {
    const db = storage.database('chat_v2');
    db.run("UPDATE chat_v2_messages SET role=role WHERE id='msg_migrated'");
    db.run("UPDATE chat_v2_attachments SET name=name WHERE id='att_migrated'");
    await syncDevice(host, 'upload');
    await oldClock(true);
  });
  await onDevice(split, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(2);
    const db = storage.database('chat_v2');
    expect(db.pluck("SELECT role FROM chat_v2_messages WHERE id='msg_migrated'")).toBe('assistant');
    expect(db.pluck("SELECT name FROM chat_v2_attachments WHERE id='att_migrated'")).toBe('new from B');
    await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_messages', 'msg_migrated', 'keep_local');
    await resolveDeviceRecord(host, 'chat_v2', 'chat_v2_attachments', 'att_migrated', 'keep_local');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(4);
  });
}, 60_000);

it('orders proven consecutive old edits but preserves both same-time versions from independent writers in either order', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('writer-a-tie', cloud);
  const b = await initDevice('writer-b-tie', cloud);
  const split = await initDevice('reader-split', cloud);
  const insert = (storage: ReturnType<typeof createStorageService>, left: string, right: string) => {
    storage.database('vfs').run(`INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES
      ('first',?1,'2025-01-01','2025-01-02T00:00:00Z'),('second',?2,'2025-01-01','2025-01-02T00:00:00Z')`, [left, right]);
  };
  await onDevice(a, async ({ host, storage }) => {
    insert(storage, 'a', 'z');
    const db = storage.database('vfs');
    db.run(`INSERT INTO todo_lists(id,title,created_at,updated_at)
      VALUES ('ordered','z','2025-01-01','2025-01-02T00:00:00Z')`);
    await syncDevice(host, 'upload');
    db.run("UPDATE todo_lists SET title='a' WHERE id='ordered'");
    await syncDevice(host, 'upload');
  });
  const second = cloud.keys().find(key => key.includes('/000000000002-'))!;
  const payload = JSON.parse(new TextDecoder().decode(await compression.zstdDecode(cloud.bytes(second)!)));
  const row = payload.changes[0];
  expect(Date.parse(row.data.updated_at)).toBeGreaterThan(Date.parse('2025-01-02T00:00:00Z'));
  // Recreate the output of an older writer that did not advance its first HLC.
  row.data.updated_at = '2025-01-02T00:00:00Z';
  await cloud.put(second, await compression.zstdEncode(new TextEncoder().encode(JSON.stringify(payload)), 3));
  await onDevice(split, async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
    expect(storage.database('vfs').pluck("SELECT title FROM todo_lists WHERE id='ordered'")).toBe('a');
  });
  await onDevice(b, async ({ host, storage }) => {
    insert(storage, 'z', 'a');
    await syncDevice(host, 'upload');
  });
  for (const reader of [split, await initDevice('reader-together', cloud)]) {
    await onDevice(reader, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(4);
      const db = storage.database('vfs');
      expect(db.pluck("SELECT title FROM todo_lists WHERE id='ordered'")).toBe('a');
      for (const id of ['first', 'second']) {
        expect(db.all(`SELECT json_extract(data_json,'$.title') AS title FROM __sync_conflicts
          WHERE record_id=?1 AND resolved_at IS NULL ORDER BY title`, [id])).toEqual([{ title: 'a' }, { title: 'z' }]);
      }
      await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_NEEDS_SYNC');
    });
  }
}, 120000);

it('keeps distinct cards from one source while protecting a deleted logical card under a different ID', async () => {
  const cloud = new MemoryStorage('webdav');
  for (const restored of [false, true]) {
    const device = await initDevice(restored ? 'cards-restored' : 'cards-origin', cloud);
    await onDevice(device, async ({ host, storage }) => {
      const db = storage.database('mistakes');
      db.run(`INSERT INTO document_tasks(id,document_id,original_document_name,segment_index,content_segment,
          status,anki_generation_options_json,created_at,updated_at)
        VALUES ('task','doc','π.pdf',0,'π','Completed','{}','2025-01-01','2025-01-02T00:00:00Z')`);
      const card = restored ? 'saved' : 'cloud';
      db.run(`INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id) VALUES
        (?1,'task',?2,'3.14','document','doc'),
        (?3,'task','已删除🧩','答案','document','doc'),
        (?4,'task','APKG','相同内容','apkg_import','collection')`,
      [card, restored ? '估算 π 🧩' : '估算 π', 'removed-' + card, 'apkg-' + card]);
      const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
      try {
        const { states } = await review.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: [card] });
        await review.invoke('fsrs_rate', { cardStateId: states[0]!.id, rating: 3, durationMs: 120, clientOpId: crypto.randomUUID() });
      } finally { await review.dispose(); }
      if (!restored) {
        await syncDevice(host, 'upload');
        db.run("UPDATE anki_cards SET deleted_at=datetime('now') WHERE id='removed-cloud'");
        await syncDevice(host, 'upload');
        return;
      }
      for (const name of ['mistakes', 'vfs'] as const) {
        storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
      }
      await syncDevice(host, 'bidirectional');
      const preview = await previewRecovery(host);
      expect(preview.tables).toContainEqual({ database_name: 'mistakes', table_name: 'anki_cards', count: 2 });
      expect(preview.skipped_ambiguous).toBeGreaterThan(0);
      expect(await confirmRecovery(host, preview.preview_id)).toMatchObject({ success: true, changes_uploaded: 6 });
      expect((await previewRecovery(host)).candidate_count).toBe(0);
    });
  }
  await onDevice(await initDevice('cards-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('mistakes');
    expect(db.all('SELECT id FROM anki_cards WHERE deleted_at IS NULL ORDER BY id')).toEqual([
      { id: 'apkg-cloud' }, { id: 'apkg-saved' }, { id: 'cloud' }, { id: 'saved' },
    ]);
    expect(db.pluck('SELECT sum(reps) FROM fsrs_card_states')).toBe(2);
    expect(db.pluck('SELECT count(*) FROM fsrs_review_logs')).toBe(2);
    expect(db.pluck('SELECT count(*) FROM fsrs7_log_memory')).toBe(2);
    expect(storage.database('vfs').pluck("SELECT count(*) FROM mastery_events WHERE source='fsrs'")).toBe(2);
  });
}, 120000);

it.each(['second shard', 'manifest'])('recovers a supplement interrupted at the %s without duplicating rows', async fault => {
  const cloud = new MemoryStorage('webdav');
  const source = await initDevice('large-source', cloud);
  await onDevice(await initDevice('large-library', cloud), async ({ host }) => {
    await host.invoke('notes_create', { note: { title: 'earlier', content_md: 'unrelated' } });
    await syncDevice(host, 'upload');
  });
  await onDevice(source, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.run(`WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<1007)
      INSERT INTO todo_lists(id,title,created_at,updated_at)
      SELECT 'restored_'||n,'清单'||n,'2025-01-02T00:00:00Z','2025-01-03T00:00:00Z' FROM x`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await syncDevice(host, 'bidirectional');
    const first = await previewRecovery(host);
    expect(first.candidate_count).toBe(1007);
    const put = cloud.put.bind(cloud);
    const fail = vi.spyOn(cloud, 'put').mockImplementation(async (key, data) => {
      if (fault === 'second shard' ? key.includes('/000000000002-') : key === deviceManifestKey(source.deviceId)) {
        throw new Error('simulated interruption');
      }
      await put(key, data);
    });
    try {
      const result = await confirmRecovery(host, first.preview_id);
      expect(result).toMatchObject({ success: false, changes_uploaded: 0 });
      expect(result.error_message).toContain('simulated interruption');
    } finally { fail.mockRestore(); }
    await expect(previewRecovery(host)).rejects.toContain('E_SYNC_SUPPLEMENT_NEEDS_SYNC');
    await syncDevice(host, 'bidirectional');
    const remaining = await previewRecovery(host);
    expect(remaining.candidate_count).toBe(fault === 'second shard' ? 7 : 0);
    if (remaining.preview_id) {
      expect(await confirmRecovery(host, remaining.preview_id)).toMatchObject({ success: true, changes_uploaded: 7 });
    }
    expect(await previewRecovery(host)).toMatchObject({ preview_id: null, candidate_count: 0 });
  });
  await onDevice(await initDevice('large-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.pluck("SELECT COUNT(*) FROM todo_lists WHERE updated_at='2025-01-03T00:00:00Z'")).toBe(1007);
    expect(db.pluck('SELECT COUNT(*) FROM todo_lists')).toBe(1007);
  });
}, 120000);

it.each(['initialize_empty', 'upload_missing'])('recovers the whole review after a second-shard failure during %s', async direction => {
  const cloud = new MemoryStorage('webdav');
  if (direction === 'upload_missing') {
    await onDevice(await initDevice('existing-library', cloud), async ({ host, storage }) => {
      storage.database('vfs').run("INSERT INTO todo_lists(id,title,created_at,updated_at) VALUES ('known','existing',datetime('now'),datetime('now'))");
      await syncDevice(host, 'upload');
    });
  }
  await onDevice(await initDevice('split-review', cloud), async ({ host, storage }) => {
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      const cardStateId = await enqueueTestCard(storage, review);
      await review.invoke('fsrs_rate', { cardStateId, rating: 3, durationMs: 123, clientOpId: crypto.randomUUID() });
    } finally { await review.dispose(); }
    // A fixed 1000-row split previously published the state and its mastery
    // event first. The next preview could then never repair the missing log.
    storage.database('vfs').run(`WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<996)
      INSERT INTO todo_lists(id,title,created_at,updated_at)
      SELECT 'restored_'||n,'清单'||n,'2025-01-02','2025-01-03' FROM x`);
    for (const name of ['mistakes', 'vfs'] as const) storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    if (direction === 'upload_missing') await syncDevice(host, 'bidirectional');
    const first = direction === 'upload_missing' ? await previewRecovery(host) : null;
    if (first) expect(first.candidate_count).toBe(1002);
    const put = cloud.put.bind(cloud);
    const fail = vi.spyOn(cloud, 'put').mockImplementation(async (key, data) => {
      if (key.includes('/000000000002-')) throw new Error('interrupted after first shard');
      await put(key, data);
    });
    try {
      const result = await host.invoke<SyncResponse>('data_governance_run_sync_with_progress',
        { direction, cloudConfig: recoveryConfig, previewId: first?.preview_id });
      expect(result).toMatchObject({ success: false, changes_uploaded: 0 });
      expect(result.error_message).toContain('interrupted after first shard');
    } finally { fail.mockRestore(); }
    await syncDevice(host, 'bidirectional');
    const retry = await previewRecovery(host);
    expect(retry.candidate_count).toBe(4);
    expect(await confirmRecovery(host, retry.preview_id)).toMatchObject({ success: true, changes_uploaded: 4 });
    expect((await previewRecovery(host)).candidate_count).toBe(0);
  });
  await onDevice(await initDevice('complete-review', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('mistakes');
    expect(db.all('SELECT reps FROM fsrs_card_states')).toEqual([{ reps: 1 }]);
    expect(db.all('SELECT rating,duration_ms FROM fsrs_review_logs')).toEqual([{ rating: 3, duration_ms: 123 }]);
    expect(db.pluck('SELECT COUNT(*) FROM fsrs7_log_memory')).toBe(1);
    expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(1);
  });
}, 120000);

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

it('restores the first review of a shared card as a unit, never appending an older branch to newer cloud progress', async () => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('unreviewed', cloud), b = await initDevice('first-review', cloud);
  const c = await initDevice('review-reader', cloud);
  const rate = async (storage: ReturnType<typeof createStorageService>, rating: number, durationMs: number) => {
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      const db = storage.database('mistakes');
      let id = db.pluck<string>("SELECT id FROM fsrs_card_states WHERE anki_card_id='card'");
      if (!id) {
        const { states } = await review.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: ['card'] });
        id = states[0]!.id;
      }
      await review.invoke('fsrs_rate', { cardStateId: id, rating, durationMs, clientOpId: crypto.randomUUID() });
    } finally { await review.dispose(); }
  };
  const reset = (storage: ReturnType<typeof createStorageService>, host: DeviceHost) => {
    for (const name of ['mistakes', 'vfs'] as const) storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
  };
  await onDevice(a, async ({ host, storage }) => {
    insertTestCard(storage);
    await syncDevice(host, 'upload');
  });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    await rate(storage, 3, 120);
    reset(storage, host);
    await syncDevice(host, 'bidirectional');
    const pre = await previewRecovery(host);
    expect(pre.tables.map(t => t.table_name).sort()).toEqual([
      'fsrs7_log_memory', 'fsrs_card_states', 'fsrs_review_logs', 'mastery_events',
    ]);
    expect(await confirmRecovery(host, pre.preview_id)).toMatchObject({ success: true, changes_uploaded: 4 });
  });
  const read = (storage: ReturnType<typeof createStorageService>) => {
    const db = storage.database('mistakes');
    return {
      state: db.get('SELECT reps,due_ms,last_review_ms,updated_at FROM fsrs_card_states'),
      logs: db.all('SELECT rating,duration_ms FROM fsrs_review_logs ORDER BY review_ms'),
      memory: db.pluck('SELECT COUNT(*) FROM fsrs7_log_memory'),
      mastery: storage.database('vfs').pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'"),
    };
  };
  await onDevice(c, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(read(storage)).toMatchObject({ state: { reps: 1 }, logs: [{ rating: 3, duration_ms: 120 }], memory: 1, mastery: 1 });
  });
  await onDevice(b, async ({ host, storage }) => {
    await rate(storage, 2, 211);
    reset(storage, host);
  });
  const newer = await onDevice(a, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    await rate(storage, 4, 411);
    await syncDevice(host, 'upload');
    return read(storage);
  });
  await onDevice(b, async ({ host, storage }) => {
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    expect(await previewRecovery(host)).toMatchObject({ candidate_count: 0, skipped_dependencies: 3 });
    expect(read(storage).state).toEqual(newer.state);
    expect(read(storage).logs).toContainEqual({ rating: 2, duration_ms: 211 });
  });
  await onDevice(c, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(read(storage)).toEqual(newer);
  });
}, 120000);

it.each([false, true])('hides a trashed review chain and repairs it only when no other peer has scheduled the card (%s)', async rescheduled => {
  const cloud = new MemoryStorage('webdav');
  const a = await initDevice('archived-schedule', cloud);
  const b = await initDevice('active-schedule', cloud);
  const schedule = async (storage: ReturnType<typeof createStorageService>, first: boolean) => {
    const review = await createTestHost({ plugins: [createReviewTrialPlugin()], provide: { storage } });
    try {
      if (first) insertTestCard(storage);
      const { states } = await review.invoke<{ states: { id: string }[] }>('fsrs_enqueue_cards', { ankiCardIds: ['card'] });
      await review.invoke('fsrs_rate', { cardStateId: states[0]!.id, rating: first ? 3 : 4,
        durationMs: first ? 110 : 900, clientOpId: crypto.randomUUID() });
    } finally { await review.dispose(); }
  };
  const inspect = (storage: ReturnType<typeof createStorageService>) => {
    const db = storage.database('mistakes');
    return {
      states: db.all('SELECT id,reps,due_ms,updated_at FROM fsrs_card_states'),
      logs: db.all('SELECT rating,duration_ms FROM fsrs_review_logs'),
      memory: db.all('SELECT * FROM fsrs7_log_memory'),
    };
  };
  const original = await onDevice(a, async ({ host, storage }) => {
    await schedule(storage, true);
    const db = storage.database('mistakes');
    const before = inspect(storage);
    db.run("UPDATE anki_cards SET deleted_at=?1, updated_at=?1 WHERE id='card'", [new Date().toISOString()]);
    for (const name of ['mistakes', 'vfs'] as const) {
      storage.database(name).transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    }
    await syncDevice(host, 'initialize_empty');
    expect(inspect(storage)).toEqual(before);
    return before;
  });
  await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(storage.database('mistakes').all('SELECT id FROM anki_cards')).toEqual([]);
    expect(inspect(storage)).toEqual({ states: [], logs: [], memory: [] });
    expect(storage.database('vfs').pluck("SELECT COUNT(*) FROM mastery_events WHERE source='fsrs'")).toBe(1);
  });
  await onDevice(a, async ({ host, storage }) => {
    storage.database('mistakes').run("UPDATE anki_cards SET deleted_at=NULL, updated_at=?1 WHERE id='card'", [new Date().toISOString()]);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(1);
  });
  const expected = await onDevice(b, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    expect(inspect(storage)).toEqual({ states: [], logs: [], memory: [] });
    if (!rescheduled) return original;
    await schedule(storage, false);
    await syncDevice(host, 'upload');
    return inspect(storage);
  });
  await onDevice(a, async ({ host, storage }) => {
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    const pre = await previewRecovery(host);
    if (rescheduled) {
      expect(pre).toMatchObject({ preview_id: null, candidate_count: 0, skipped_ambiguous: 1, skipped_dependencies: 2 });
      expect(inspect(storage).logs).toContainEqual({ rating: 3, duration_ms: 110 });
    } else {
      expect(pre.candidate_count).toBe(3);
      expect(await confirmRecovery(host, pre.preview_id)).toMatchObject({ success: true, changes_uploaded: 3 });
      expect((await previewRecovery(host)).candidate_count).toBe(0);
    }
  });
  for (const reader of [b, await initDevice('clean-schedule', cloud)]) {
    await onDevice(reader, async ({ host, storage }) => {
      await syncDevice(host, 'download');
      expect(inspect(storage)).toEqual(expected);
    });
  }
}, 120000);

it('publishes registered parents before their children and applies same-time insight evidence on the first download', async () => {
  const cloud = new MemoryStorage('webdav');
  await onDevice(await initDevice('insight-owner', cloud), async ({ host, storage }) => {
    for (const name of ['vfs', 'mistakes', 'chat_v2', 'llm_usage'] as const) {
      const db = storage.database(name);
      const tables = new Set(snapshotTables(db, name).map(row => row.table_name));
      const rank = (table_name: string) => applyDependencyRank({
        database_name: name, table_name, operation: 'Insert', data: {}, record_id: 'test', changed_at: '',
      });
      for (const table of tables) {
        for (const { parentTable } of foreignKeyColumns(db, table)) {
          if (parentTable !== table && tables.has(parentTable)) {
            expect(rank(parentTable), `${name}.${table} needs ${parentTable}`).toBeLessThan(rank(table));
          }
        }
      }
    }
    const db = storage.database('vfs'), t = '2025-05-01T12:13:14.000Z';
    db.run("INSERT INTO insights(id,created_at) VALUES ('one',?1), ('two',?1)", [t]);
    db.run("INSERT INTO insight_revisions(id,insight_id,created_at) VALUES ('revision','one',?1)", [t]);
    db.run("UPDATE insights SET current_revision_id='revision',updated_at=?1 WHERE id='one'", [t]);
    db.run("INSERT INTO insight_evidence(id,insight_id,revision_id,kind,created_at) VALUES ('evidence','one','revision','manual',?1)", [t]);
    db.run("INSERT INTO insight_relations(id,from_id,to_id,relation_type,created_at) VALUES ('link','one','two','same_method',?1)", [t]);
    db.run("INSERT INTO insight_events(id,insight_id,event_type,created_at) VALUES ('event','one','recall_candidate',?1)", [t]);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect((await syncDevice(host, 'initialize_empty')).changes_uploaded).toBe(6);
  });
  await onDevice(await initDevice('insight-reader', cloud), async ({ host, storage }) => {
    expect((await syncDevice(host, 'download')).changes_downloaded).toBe(6);
    const db = storage.database('vfs');
    expect(db.all('SELECT revision_id,insight_id FROM insight_evidence')).toEqual([{ revision_id: 'revision', insight_id: 'one' }]);
    expect(db.all('SELECT record_id FROM __sync_quarantine')).toEqual([]);
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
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

it('keeps insight conflict copies independently editable, with their own revision and evidence but no duplicate learning events', async () => {
  const cloud = new MemoryStorage('webdav');
  const owner = await initDevice('insight-source', cloud);
  const peer = await initDevice('insight-peer', cloud);
  const edit = (db: SqlExecutor, title: string, card = 'card') => {
    db.run(`INSERT INTO insight_revisions(id,insight_id,rule,created_at,updated_at)
      VALUES (?1,?2,?1,'2026-02-01','2026-02-01')`, [title, card]);
    db.run(`UPDATE insights SET title=?1,current_revision_id=?1,updated_at=?2 WHERE id=?3`,
      [title, card === 'card' ? '2026-02-02T00:00:00Z' : new Date(Date.now() + 1000).toISOString(), card]);
  };
  const check = (db: SqlExecutor) => {
    const copy = db.one<{ id: string }>("SELECT id FROM insights WHERE title LIKE 'B %'");
    expect(db.all(`SELECT r.rule, i.useful_count, i.recall_count, i.shown_count, e.quote_snapshot
      FROM insights i JOIN insight_revisions r ON i.current_revision_id=r.id AND r.insight_id=i.id
      JOIN insight_evidence e ON e.insight_id=i.id AND e.revision_id=r.id WHERE i.id=?1`, [copy.id])).toEqual([
      { rule: 'B', useful_count: 0, recall_count: 0, shown_count: 0, quote_snapshot: 'proof' },
    ]);
    expect(db.pluck('SELECT COUNT(*) FROM insight_events WHERE insight_id=?1', [copy.id])).toBe(0);
    expect(db.pluck('SELECT COUNT(*) FROM insight_relations WHERE from_id=?1 OR to_id=?1', [copy.id])).toBe(0);
    expect(db.pluck("SELECT COUNT(*) FROM insight_revisions WHERE insight_id='card'")).toBe(3);
    expect(db.pluck("SELECT current_revision_id FROM insights WHERE id='card'")).toBe('A');
    expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    return copy.id;
  };
  await onDevice(owner, async ({ host, storage }) => {
    const db = storage.database('vfs');
    db.exec(`INSERT INTO resources(id,hash,type,data,created_at,updated_at) VALUES
        ('private','private','insight_card','private',1,1), ('shared','shared','insight_card','common',1,1);
      INSERT INTO insights(id,title,created_at,updated_at,deleted_at)
        VALUES ('trash','trash','2025-01-01','2025-01-02','2025-01-02');
      INSERT INTO insight_revisions(id,insight_id,resource_id,created_at,deleted_at)
        VALUES ('hidden','trash','private','2025-01-01','2025-01-02'),
               ('legacy','trash','private','2025-01-01',NULL),
               ('also-used','trash','shared','2025-01-01','2025-01-02')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: false });
    db.exec(`INSERT INTO insights(id,title,current_revision_id,created_at,updated_at,useful_count,shown_count,recall_count)
        VALUES ('card','base','origin','2025-01-01','2025-01-01',1,2,3),
               ('other','other',NULL,'2025-01-01','2025-01-01',0,0,0);
      INSERT INTO insight_revisions(id,insight_id,resource_id,created_at) VALUES ('origin','card','shared','2025-01-01');
      INSERT INTO insight_events(id,insight_id,event_type,created_at) VALUES ('ev','card','recall_candidate','2025-01-01');
      INSERT INTO insight_relations(id,from_id,to_id,relation_type,created_at)
        VALUES ('link','card','other','same_method','2025-01-01')`);
    db.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    await syncDevice(host, 'initialize_empty');
  });
  await onDevice(peer, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.all('SELECT data FROM resources')).toEqual([{ data: 'common' }]);
    edit(db, 'B');
    db.run(`INSERT INTO insight_evidence(id,insight_id,revision_id,kind,quote_snapshot,created_at)
      VALUES ('proof','card','B','manual','proof','2026-02-01')`);
  });
  await onDevice(owner, async ({ host, storage }) => {
    edit(storage.database('vfs'), 'A');
    await syncDevice(host, 'upload');
  });
  await onDevice(peer, async ({ host, storage }) => {
    const db = storage.database('vfs');
    expect((await syncDevice(host, 'bidirectional', 'manual')).conflicts_detected).toBe(2);
    const resolve = () => resolveDeviceRecord(host, 'vfs', 'insights', 'card', 'keep_both');
    for (const [table, id] of [['insight_revisions', 'A'], ['insight_evidence', 'proof']] as const) {
      db.run(`UPDATE ${table} SET insight_id='other' WHERE id=?1`, [id]);
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
      await expect(resolve()).rejects.toContain('无法核实灵感卡');
      expect(db.pluck('SELECT COUNT(*) FROM insights')).toBe(2);
      db.run(`UPDATE ${table} SET insight_id='card' WHERE id=?1`, [id]);
    }
    await resolve();
    check(db);
    await syncDevice(host, 'bidirectional');
  });
  const copyId = await onDevice(await initDevice('insight-fresh', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    const id = check(db);
    edit(db, 'edited', id);
    await syncDevice(host, 'upload');
    return id;
  });
  await onDevice(owner, async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const db = storage.database('vfs');
    expect(db.pluck("SELECT current_revision_id FROM insights WHERE id='card'")).toBe('A');
    expect(db.pluck('SELECT current_revision_id FROM insights WHERE id=?1', [copyId])).toBe('edited');
    expect(db.pluck('SELECT COUNT(*) FROM insight_revisions WHERE insight_id=?1', [copyId])).toBe(2);
    expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
  });
}, 90_000);

it('replays queued insight work by lifecycle, preserving distinct payloads, leases and completed jobs', async () => {
  const cloud = new MemoryStorage('webdav');
  const source = await initDevice('z-queue-source', cloud);
  const worker = await initDevice('a-queue-worker', cloud);
  const enqueue = (db: SqlExecutor, id: string, key: string, second: number, payload = '{}') => {
    db.run(`INSERT INTO insight_jobs(id,job_type,dedupe_key,payload_json,created_at,updated_at)
      VALUES (?1,'srs_projection',?2,?3,?4,?4)`, [id, key, payload, `2026-01-01T00:00:0${second}Z`]);
  };
  await onDevice(source, async ({ host, storage }) => {
    const db = storage.database('vfs');
    for (const key of ['same', 'adopt', 'leased', 'divergent']) enqueue(db, 'source-' + key, key, 1);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(4);
  });
  await onDevice(worker, async ({ host, storage }) => {
    const db = storage.database('vfs');
    enqueue(db, 'worker-same', 'same', 2);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
    enqueue(db, 'worker-adopt', 'adopt', 2);
    enqueue(db, 'worker-leased', 'leased', 2);
    enqueue(db, 'worker-divergent', 'divergent', 2, '{"other":true}');
    db.run(`UPDATE insight_jobs SET status='running',attempt=1,lease_owner='busy',leased_at=updated_at WHERE id='worker-leased'`);
    await syncDevice(host, 'bidirectional', 'manual');
    expect(db.all('SELECT id,status,attempt FROM insight_jobs ORDER BY id')).toEqual([
      { id: 'source-adopt', status: 'queued', attempt: 0 },
      { id: 'worker-divergent', status: 'queued', attempt: 0 },
      { id: 'worker-leased', status: 'running', attempt: 1 },
      { id: 'worker-same', status: 'queued', attempt: 0 },
    ]);
    const conflicts = await host.invoke<{ record_id: string }[]>('data_governance_list_record_conflicts', {});
    expect(new Set(conflicts.map(row => row.record_id))).toEqual(new Set(['worker-divergent', 'worker-leased']));
    db.run(`UPDATE insight_jobs SET status='done',attempt=1,updated_at='2026-01-01T00:00:03Z'
      WHERE dedupe_key IN ('same','adopt')`);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(2);
    enqueue(db, 'new-cycle', 'adopt', 4);
    expect((await syncDevice(host, 'upload')).changes_uploaded).toBe(1);
  });
  for (const device of [source, await initDevice('fresh-queue', cloud)]) {
    await onDevice(device, async ({ host, storage }) => {
      expect((await syncDevice(host, 'download')).conflicts_detected).toBe(0);
      const db = storage.database('vfs');
      expect(db.all(`SELECT dedupe_key,status FROM insight_jobs WHERE dedupe_key IN ('adopt','same')
        ORDER BY dedupe_key, created_at`)).toEqual([
        { dedupe_key: 'adopt', status: 'done' }, { dedupe_key: 'adopt', status: 'queued' },
        { dedupe_key: 'same', status: 'done' },
      ]);
      expect(db.pluck("SELECT id FROM insight_jobs WHERE dedupe_key='adopt' AND status='queued'")).toBe('new-cycle');
      expect((await syncDevice(host, 'download')).changes_downloaded).toBe(0);
      expect(db.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
    });
  }
}, 90_000);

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

it('keeps hidden drafts and a timestamp-only installation deck out of sync without dropping sent messages', async () => {
  const cloud = new MemoryStorage('webdav');
  const source = await initDevice('cold-start', cloud);
  await onDevice(source, async ({ host, storage }) => {
    const chat = storage.database('chat_v2');
    for (const id of ['blank', 'unsent', 'sent']) {
      chat.run(`INSERT INTO chat_v2_sessions(id,mode,metadata_json,created_at,updated_at)
        VALUES (?1,'chat','{"chatV2Draft":{"hidden":true,"scope":"chat:ungrouped","version":1}}',
          datetime('now'),datetime('now'))`, [id]);
    }
    chat.run(`INSERT INTO chat_v2_session_state(session_id,input_value,attachments_json,updated_at)
      VALUES ('unsent','作文提纲','[{"name":"作文题.pdf"}]',datetime('now'))`);
    const decks = storage.database('mistakes');
    decks.run(`UPDATE anki_decks SET updated_at='2026-12-19T17:17:45.149Z',
      config_json='{"desired_retention":0.9,"memory_state_version":"fsrs-rs-6.6"}' WHERE id='deck_default'`);
    decks.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {}))
      .toMatchObject({ has_local_sync_data: false, total_pending_changes: 0 });
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
    expect(pendingRowCount(chat, 'chat_v2')).toBe(0);
    expect(pendingRowCount(decks, 'mistakes')).toBe(0);
    expect(await collectFullSnapshotChanges(storage, null)).toEqual([]);
    expect((await syncDevice(host, 'bidirectional')).changes_uploaded).toBe(0);
    // A stale draft marker on a real message from an earlier version must
    // never hide its parent or attachments during restore.
    chat.run(`INSERT INTO chat_v2_messages(id,session_id,role,timestamp,attachments_json)
      VALUES ('answer','sent','user',1234,'[{"name":"课件.pdf"}]')`);
    chat.transaction(tx => host.ctx.sync.resetSyncBaselineAfterRestore(tx));
    expect(await host.invoke('data_governance_get_sync_status', {})).toMatchObject({ has_local_sync_data: true });
    expect((await syncDevice(host, 'initialize_empty')).changes_uploaded).toBe(2);
    expect(chat.get("SELECT input_value,attachments_json FROM chat_v2_session_state WHERE session_id='unsent'"))
      .toEqual({ input_value: '作文提纲', attachments_json: '[{"name":"作文题.pdf"}]' });
  });
  await onDevice(await initDevice('cold-reader', cloud), async ({ host, storage }) => {
    await syncDevice(host, 'download');
    const chat = storage.database('chat_v2');
    expect(chat.all('SELECT id FROM chat_v2_sessions')).toEqual([{ id: 'sent' }]);
    expect(chat.all('SELECT session_id,attachments_json FROM chat_v2_messages'))
      .toEqual([{ session_id: 'sent', attachments_json: '[{"name":"课件.pdf"}]' }]);
    expect(chat.all('SELECT input_value FROM chat_v2_session_state')).toEqual([]);
  });
});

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

async function resolveDeviceRecord(host: DeviceHost, databaseName: string, tableName: string, recordId: string, resolution: string) {
  const conflicts = await host.invoke<Array<{ id: number; table_name: string; record_id: string }>>(
    'data_governance_list_record_conflicts', {});
  const ids = conflicts.filter(c => c.table_name === tableName && c.record_id === recordId).map(c => c.id);
  await host.invoke('data_governance_resolve_record_conflict', {
    databaseName, tableName, recordId, resolution, mergedDataJson: null, expectedConflictIds: ids,
  });
}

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

it('never acknowledges pending resources in the other database when their IDs coincide', async () => {
  const device = await initDevice('separate-resources', new MemoryStorage());
  await onDevice(device, async ({ storage }) => {
    for (const [database, id] of [['vfs', 'one'], ['chat_v2', 'two']] as const) {
      storage.database(database).run(`INSERT INTO resources(id,hash,type,data,created_at,updated_at)
        VALUES (?1,?2,'note','local',1,1)`, [id, 'hash-' + id]);
    }
    const resources = async () => (await collectSyncChanges(storage, null)).filter(c => c.table_name === 'resources');
    const pending = await resources();
    expect(pending).toHaveLength(2);
    const incoming = pending.map(c => ({
      ...c, source_device_id: 'remote', database_name: c.database_name === 'chat_v2' ? 'vfs' : 'chat_v2',
      data: { id: c.record_id, hash: 'hash-' + c.record_id, type: 'note', data: 'remote', created_at: 1, updated_at: 1 },
    }));
    const watermarks = captureDownloadPendingWatermarks(storage);
    const applied = applyDownloadedChangesToDatabases(storage, incoming, 'KeepLatest', device.deviceId);
    expect(applied.total_success).toBe(2);
    const partition = partitionUploadCandidatesAfterDownload(pending, applied.applied_keys, new Set(), incoming, storage);
    expect(partition.toUpload).toEqual(pending);
    expect(markDownloadSupersededKeys(storage, watermarks, applied.applied_keys, new Set(), incoming).size).toBe(0);
    expect(await resources()).toEqual(pending);
    const open = storage.openFile.bind(storage);
    const failure = vi.spyOn(storage, 'openFile').mockImplementation((path, options) => {
      if (path === storage.pathOf('chat_v2')) throw new Error('second database inaccessible');
      return open(path, options);
    });
    try {
      expect(() => markUploadedChanges(storage, pending)).toThrow('second database inaccessible');
      expect(() => markDownloadSupersededKeys(storage, watermarks, new Set(['resources\u001fone']), new Set()))
        .toThrow('second database inaccessible');
    } finally { failure.mockRestore(); }
    expect(await resources()).toEqual(pending);
  });
});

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

it.each(['data_governance_run_sync', 'data_governance_run_sync_with_progress'] as const)(
  '%s leaves pending changes in the original account until they can be acknowledged there',
  async command => {
    const original = new MemoryStorage('webdav');
    const other = new MemoryStorage('webdav');
    const source = await initDevice('switch-account-source', original);
    const marker = 'internal.sync.last_instance';
    let oldId: string | null = null;
    await onDevice(source, async ({ host, settings }) => {
      const saved = await host.invoke<{ id: string }>('notes_create', { note: { title: '旧目录', content_md: '正文' } });
      await syncDevice(host, 'upload');
      oldId = await readRemoteInstanceId(original);
      expect(oldId).toBeTruthy();
      expect(settings.get(marker)).toBe(oldId);
      await host.invoke('notes_delete', { id: saved.id });
      await host.invoke('notes_create', { note: { title: '离线记录', content_md: '仅原账号可见' } });
      if (command === 'data_governance_run_sync') settings.delete(marker); // pre-upgrade device
    });
    source.cloud = other;
    await onDevice(source, async ({ host, settings, storage }) => {
      const before = getPendingBreakdown(storage);
      expect(before.total_pending_changes).toBeGreaterThan(0);
      const saved = settings.get(marker);
      await host.invoke('data_governance_list_unsynced_items', { cloudConfig: {} });
      for (const direction of ['upload', 'download', 'bidirectional', 'initialize_empty']) {
        await expect(host.invoke(command, { direction })).rejects.toContain('E_SYNC_PENDING_OTHER_ROOT');
      }
      expect(getPendingBreakdown(storage)).toEqual(before);
      expect(settings.get(marker)).toBe(saved);
      expect(other.keys().filter(key => !key.includes('/locks/'))).toEqual([]);
    });
    source.cloud = original;
    await onDevice(source, async ({ host, storage, settings }) => {
      expect((await syncDevice(host, 'upload')).changes_uploaded).toBeGreaterThan(0);
      expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
      expect(settings.get(marker)).toBe(oldId);
    });
    source.cloud = other;
    await onDevice(source, async ({ host, settings }) => {
      await syncDevice(host, 'initialize_empty');
      expect(settings.get(marker)).toBe(await readRemoteInstanceId(other));
      expect(settings.get(marker)).not.toBe(oldId);
    });
  },
);

it.each(['asset', 'blob', 'workspace'] as const)('blocks cross-account publication of an isolated %s deletion queue', async kind => {
  const device = await initDevice('queue-source', new MemoryStorage('webdav'));
  await onDevice(device, async ({ host, storage }) => {
    await host.invoke('notes_create', { note: { title: '保留', content_md: '正文' } });
    await syncDevice(host, 'upload');
    const db = storage.database(kind === 'workspace' ? 'chat_v2' : 'vfs');
    if (kind === 'asset') db.run("INSERT INTO __asset_deletion_queue(key) VALUES ('active/notes_assets/a.png')");
    if (kind === 'blob') db.run('INSERT INTO __blob_deletion_queue(hash) VALUES (?)', ['a'.repeat(64)]);
    if (kind === 'workspace') db.run("INSERT INTO __workspace_deletion_queue(workspace_id) VALUES ('ws_test')");
    expect(getPendingBreakdown(storage).total_pending_changes).toBe(0);
  });
  device.cloud = new MemoryStorage('webdav');
  await onDevice(device, async ({ host, storage }) => {
    await expect(host.invoke('data_governance_run_sync_with_progress', { direction: 'bidirectional' }))
      .rejects.toContain('E_SYNC_PENDING_OTHER_ROOT');
    const db = storage.database(kind === 'workspace' ? 'chat_v2' : 'vfs');
    expect(db.pluck(`SELECT COUNT(*) FROM __${kind}_deletion_queue`)).toBe(1);
    expect(device.cloud.keys().filter(key => !key.includes('/locks/'))).toEqual([]);
  });
});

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

it('keeps independent APKG owners through interrupted same-name media separation and rejects a published owner', async () => {
  const cloud = new MemoryStorage();
  const [a, b, c, published] = await Promise.all(['media-a', 'media-b', 'media-c', 'media-d'].map(id => initDevice(id, cloud)));
  const seed = (storage: ReturnType<typeof createStorageService>, id: string) => {
    const dir = join(storage.locations.activeDir, 'anki_media');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'speech.wav'), id);
    writeFileSync(join(dir, 'shared.png'), 'image');
    const db = storage.database('mistakes');
    db.run(`INSERT INTO document_tasks(id,document_id,original_document_name,segment_index,content_segment,status,anki_generation_options_json)
       VALUES (?1,?1,'lesson.apkg',0,'lesson','Completed','{}')`, [id]);
    db.run(`INSERT INTO anki_cards(id,task_id,front,back,source_type,source_id,images_json)
       VALUES (?1,?1,'[sound:speech.wav]','<img src="shared.png"> speech.wav','apkg_import',?1,'["speech.wav","shared.png"]')`, [id]);
    return db;
  };
  await onDevice(a!, async ({ host, storage }) => {
    seed(storage, 'a');
    await syncDevice(host, 'upload');
  });
  await onDevice(b!, async ({ host, storage }) => {
    const db = seed(storage, 'b');
    const move = vi.spyOn(localRuntime(), 'rename').mockRejectedValueOnce(new Error('power interrupted'));
    try {
      const result = await host.invoke('data_governance_run_sync_with_progress',
        { direction: 'bidirectional', strategy: 'keep_latest' }).catch(error => String(error));
      expect(JSON.stringify(result)).toContain('power interrupted');
      expect(move).toHaveBeenCalled();
    } finally { move.mockRestore(); }
    expect(readFileSync(join(storage.locations.activeDir, 'anki_media/speech.wav'), 'utf8')).toBe('b');
    expect(db.pluck("SELECT front FROM anki_cards WHERE id='b'")).toMatch(/^\[sound:ds-[a-f0-9]{64}\.wav\]$/);
    expect(db.pluck("SELECT COUNT(*) FROM anki_cards WHERE id='a'")).toBe(0);
  });
  for (const device of [b!, a!, c!]) await onDevice(device, async ({ host, storage }) => {
    await syncDevice(host, device === c ? 'download' : 'bidirectional');
    const rows = storage.database('mistakes').all<{ id: string; front: string; back: string; images_json: string }>(
      'SELECT id,front,back,images_json FROM anki_cards ORDER BY id');
    expect(rows.map(row => row.id)).toEqual(['a', 'b']);
    for (const row of rows) {
      const [sound, image] = JSON.parse(row.images_json);
      expect(row.front).toBe('[sound:' + sound + ']');
      expect(row.back).toBe('<img src="shared.png"> speech.wav');
      expect(image).toBe('shared.png');
      expect(readFileSync(join(storage.locations.activeDir, 'anki_media', sound), 'utf8')).toBe(row.id);
    }
  });
  await onDevice(published!, async ({ host, storage }) => {
    const db = seed(storage, 'published');
    db.exec('UPDATE __change_log SET sync_version=1');
    const result = await host.invoke('data_governance_run_sync',
      { direction: 'download', strategy: 'keep_latest' }).catch(error => String(error));
    expect(JSON.stringify(result)).toContain('E_SYNC_ANKI_MEDIA_CONFLICT');
    expect(readFileSync(join(storage.locations.activeDir, 'anki_media/speech.wav'), 'utf8')).toBe('published');
    expect(db.pluck('SELECT COUNT(*) FROM anki_cards')).toBe(1);
  });
});

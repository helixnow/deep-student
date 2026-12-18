import './local-runtime-fixture.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createHasherSync } from '../../../platform/crypto/sync.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { collectFullSnapshotChanges, collectSyncChanges } from '../src/collect-sync-changes.ts';
import { applyDownloadedChangesToDatabases } from '../repository/apply-databases.ts';
import { persistIdAlias } from '../repository/apply-id-aliases.ts';
import { getPendingChanges } from '../repository/change-log.ts';
import { applyRowWithColumnLifecycle } from '../repository/v5-vaults.ts';
import { prepareDeleteVersionsForCleanup } from '../repository/apply-record.ts';
import { getRecordData } from '../repository/record-data.ts';
import { listUnresolvedConflictIds } from '../repository/conflicts.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { executeBidirectionalWithProgress, partitionUploadCandidatesAfterDownload, type SyncPassOptions } from '../src/record-progress.ts';
import { downloadChanges } from '../src/download-changes.ts';
import { uploadEnrichedChanges } from '../src/upload-changes.ts';
import { collectLocalManifest, exportSyncData, importSyncData, readSyncImportData, writeSyncExportData } from '../src/transfer-commands.ts';
import { vaultUnknownFieldsWithVersion } from '../repository/unknown-fields.ts';
import type { PathsService } from '../../../platform/paths/api.ts';
import { resolveRecordConflict } from '../src/conflict-commands.ts';
import { FileLevelProgress, runFileLevelSync, type FileLevelSyncOptions } from '../src/file-level-sync.ts';
import { OptionalEmitter, SyncProgressEmitter } from '../src/emitter.ts';
import { persistLastSyncAt, LAST_SYNC_AT_SETTING_KEY } from '../src/run-sync.ts';
import { createManifest } from '../src/merge.ts';
import { SyncV5RuntimeCoordinator } from '../src/v5-runtime-bridge.ts';
import { createPayloadCodec } from '../src/payload.ts';
import type { CloudStorage } from '../../sync-providers/api.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: integration test uses the shared in-memory provider
import type { SyncStateStore } from '../../sync-support/api.ts';
import { SqliteSyncStateStore } from '../../sync-support/src/state.ts'; // boundary-allow cross-plugin-impl: integration test exercises persisted sync cursors
import type { SyncLogger } from '../src/log.ts';

const noopLogger: SyncLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

function emptyTombstones(): FileLevelSyncOptions['tombstones'] {
  const empty = () => ({ entries: {}, updated_at: '' });
  return {
    downloadBlobTombstones: async () => empty(), downloadAssetTombstones: async () => empty(), downloadWorkspaceTombstones: async () => empty(),
    downloadBlobTombstonesAfter: async () => [empty(), []], downloadAssetTombstonesAfter: async () => [empty(), []], downloadWorkspaceTombstonesAfter: async () => [empty(), []],
    downloadBlobTombstonesForDevice: async () => empty(), downloadAssetTombstonesForDevice: async () => empty(), downloadWorkspaceTombstonesForDevice: async () => empty(),
    uploadBlobTombstones: vi.fn(), uploadAssetTombstones: vi.fn(), uploadWorkspaceTombstones: vi.fn(),
    DEFAULT_TOMBSTONE_RETENTION_DAYS: 90, pruneTombstones: () => 0, applyBlobTombstones: async () => [],
    validateTombstoneTimestamp: vi.fn(), pathModifiedAfter: () => false,
  };
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  // SQLite migrations run synchronously. Let the worker receive Vitest's IPC
  // acknowledgements between databases, even when the next case is synchronous too.
  await nextTurn();
});

function setupNotesVfsSchema(dir: string) {
  const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  const vfs = storage.database('vfs');
  vfs.exec(`
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_id TEXT,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE resources (
      id TEXT PRIMARY KEY,
      type TEXT,
      data TEXT,
      mime_type TEXT,
      updated_at TEXT,
      deleted_at TEXT
    );
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      title TEXT,
      resource_id TEXT,
      updated_at TEXT,
      deleted_at TEXT
    );
    CREATE TABLE note_document_revisions (
      version_id TEXT NOT NULL UNIQUE,
      note_id TEXT NOT NULL,
      seq INTEGER PRIMARY KEY,
      pinned INTEGER DEFAULT 0,
      content_md TEXT,
      created_at TEXT
    );
    CREATE TABLE note_editor_leases (
      token TEXT PRIMARY KEY,
      operation_id TEXT,
      owner_id TEXT,
      phase TEXT,
      expires_at INTEGER
    );
    CREATE TABLE note_editor_lease_notes (
      note_id TEXT NOT NULL,
      token TEXT NOT NULL
    );
    CREATE TABLE note_editor_write_grants (token TEXT PRIMARY KEY);
    CREATE TABLE __change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      changed_at TEXT NOT NULL DEFAULT (datetime('now')),
      sync_version INTEGER DEFAULT 0
    );
    CREATE TABLE __sync_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      side TEXT NOT NULL,
      data_json TEXT NOT NULL,
      data_hash TEXT NOT NULL DEFAULT '',
      winning_device_id TEXT,
      losing_device_id TEXT,
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      resolution TEXT
    );
  `);
  return { storage, vfs };
}

describe('Stage 5 R3-E sync regressions', () => {
  it('S5-01: persistLastSyncAt persists sync timestamp through SettingsStore.save', () => {
    const save = vi.fn();
    const fakeCtx = {
      reflect: {
        get: (token: string) => (token === 'settings' ? { save } : undefined),
      },
    } as never;

    persistLastSyncAt(fakeCtx);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      LAST_SYNC_AT_SETTING_KEY,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    );
  });

  it('S5-02: collectFullSnapshotChanges exports existing active RowSync records with change_log_id=null even when __change_log is already synced', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-r3e-snapshot-'));
    dirs.push(dir);
    const { storage, vfs } = setupNotesVfsSchema(dir);
    try {
      vfs.run(`INSERT INTO folders VALUES ('f-1', 'Math', NULL, '2026-11-24T10:00:00Z', NULL)`);
      vfs.run(`INSERT INTO resources VALUES ('res-1', 'markdown', 'Existing Body', 'text/markdown', '2026-11-24T10:00:00Z', NULL)`);
      vfs.run(`INSERT INTO notes VALUES ('note-1', 'Existing Note', 'res-1', '2026-11-24T10:00:00Z', NULL)`);
      vfs.run(`INSERT INTO note_document_revisions VALUES ('rev-1', 'note-1', 1, 0, 'Existing Body', '2026-11-24T10:00:00Z')`);
      vfs.run(`INSERT INTO notes VALUES ('note-del', 'Trashed Note', 'res-1', '2026-11-24T10:00:00Z', '2026-11-24T11:00:00Z')`);
      vfs.run(
        `INSERT INTO __change_log (table_name, record_id, operation, changed_at, sync_version)
         VALUES ('notes', 'note-1', 'INSERT', '2026-11-24T10:00:00Z', 1)`,
      );

      const snapshot = await collectFullSnapshotChanges(storage, null);
      const keys = snapshot.map((c) => `${c.table_name}:${c.record_id}`);
      expect(keys).toContain('resources:res-1');
      expect(keys).toContain('folders:f-1');
      expect(keys).toContain('notes:note-1');
      expect(keys.filter(key => key === 'note_document_revisions:rev-1')).toHaveLength(1);
      expect(keys).not.toContain('notes:note-del');
      expect(snapshot.every((c) => c.change_log_id === null)).toBe(true);
      expect(snapshot.findIndex((c) => c.table_name === 'resources')).toBeLessThan(
        snapshot.findIndex((c) => c.table_name === 'notes'),
      );
    } finally {
      storage.dispose();
    }
  });

  it.each([
    { storedAs: 'colon log', incomingAs: 'json' },
    { storedAs: 'colon tombstone', incomingAs: 'json' },
    { storedAs: 'json tombstone', incomingAs: 'colon' },
  ])('blocks a $incomingAs snapshot behind a newer $storedAs', async ({ storedAs, incomingAs }) => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-r3e-composite-delete-'));
    dirs.push(dir);
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    try {
      await storage.migrations.runAll();
      const chat = storage.database('chat_v2');
      chat.exec(`INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at)
        VALUES ('s', 'general_chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO chat_v2_session_mistakes (session_id, mistake_id, created_at)
        VALUES ('s', 'chapter-2', '2026-01-01T00:00:00Z');
        UPDATE __change_log SET sync_version = 1;`);
      const snapshot = (await collectFullSnapshotChanges(storage, null))
        .find(change => change.table_name === 'chat_v2_session_mistakes')!;
      const colonId = 's:chapter-2';
      expect(snapshot).toMatchObject({ record_id: colonId, change_log_id: null, changed_at: '2026-01-01T00:00:00Z' });
      const jsonId = '["s", "chapter-2"]';
      const deletedAt = '2026-02-01T00:00:00Z';
      const apply = (change: typeof snapshot, strategy: 'UseCloud' | 'KeepLocal' = 'UseCloud') =>
        applyDownloadedChangesToDatabases(storage, [change], strategy, 'local-device',
          { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });

      if (storedAs === 'json tombstone') {
        const deleted = await apply({ ...snapshot, record_id: jsonId, operation: 'Delete', data: null,
          changed_at: deletedAt, hard_delete: true });
        expect(deleted).toMatchObject({ total_success: 1, total_failed: 0 });
      } else {
        chat.exec("DELETE FROM chat_v2_session_mistakes WHERE session_id = 's' AND mistake_id = 'chapter-2'");
        chat.run(`UPDATE __change_log SET changed_at = ?1, record_id = ?2
          WHERE record_id = ?3 AND operation = 'DELETE'`, [deletedAt, colonId, snapshot.record_id]);
        if (storedAs === 'colon tombstone') prepareDeleteVersionsForCleanup(chat, 'local-device');
      }
      if (storedAs !== 'colon log') {
        expect(chat.pluck("SELECT record_id FROM __sync_delete_versions WHERE table_name = 'chat_v2_session_mistakes'"))
          .toBe(storedAs === 'json tombstone' ? jsonId : colonId);
        chat.run("DELETE FROM __change_log WHERE table_name = 'chat_v2_session_mistakes'");
      }

      const old = { ...snapshot, record_id: incomingAs === 'json' ? jsonId : colonId };
      expect(await apply(old)).toMatchObject({ total_success: 0, total_skipped: 1, total_failed: 0, db_errors: [] });
      expect(chat.pluck('SELECT COUNT(*) FROM chat_v2_session_mistakes')).toBe(0);

      const restored = await apply({ ...old, changed_at: '2026-03-01T00:00:00Z' });
      expect(restored).toMatchObject({ total_success: 1, total_failed: 0 });
      expect(chat.pluck('SELECT COUNT(*) FROM __sync_delete_versions')).toBe(0);
      expect(chat.pluck('SELECT mistake_id FROM chat_v2_session_mistakes')).toBe('chapter-2');

      chat.run("UPDATE chat_v2_session_mistakes SET relation_type = 'bridge' WHERE mistake_id = 'chapter-2'");
      if (incomingAs === 'colon') {
        chat.run(`UPDATE __change_log SET record_id = ?1
          WHERE table_name = 'chat_v2_session_mistakes' AND operation = 'UPDATE' AND sync_version = 0`, [jsonId]);
      }
      const conflict = await apply({ ...old, changed_at: '2026-04-01T00:00:00Z' }, 'KeepLocal');
      expect(conflict).toMatchObject({ total_success: 0, total_conflicts: 2, total_failed: 0 });
      expect(chat.pluck('SELECT relation_type FROM chat_v2_session_mistakes')).toBe('bridge');
    } finally {
      storage.dispose();
    }
  });

  it.each([false, true])('keeps the newest relation delete across encodings and log order (older stored tombstone: %s)', async withStoredDelete => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-composite-delete-order-'));
    dirs.push(dir);
    const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    try {
      await storage.migrations.runAll();
      const chat = storage.database('chat_v2');
      chat.run(`INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at)
        VALUES ('course', 'general_chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`);
      const addDelete = (id: string, changedAt: string) => chat.run(`INSERT INTO __change_log
        (table_name, record_id, operation, changed_at) VALUES ('chat_v2_session_mistakes', ?1, 'DELETE', ?2)`, [id, changedAt]);
      const jsonId = '["course","week-42"]';
      const apply = (changed_at: string) => applyDownloadedChangesToDatabases(storage, [{
        table_name: 'chat_v2_session_mistakes', record_id: jsonId, operation: 'Insert', changed_at,
        data: { session_id: 'course', mistake_id: 'week-42', created_at: '2026-01-01T00:00:00Z' },
        change_log_id: null, database_name: 'chat_v2', source_device_id: 'remote-device',
      }], 'UseCloud', 'local-device', { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 });

      if (withStoredDelete) {
        addDelete(jsonId, '2026-01-02T00:00:00Z');
        prepareDeleteVersionsForCleanup(chat, 'local-device');
      }
      addDelete('course:week-42', '2026-01-09T00:00:00Z');
      const stale = { total_success: 0, total_skipped: 1, total_failed: 0, db_errors: [] };
      expect(await apply('2026-01-05T00:00:00Z')).toMatchObject(stale);
      addDelete(jsonId, '2026-01-02T00:00:00Z');
      expect(await apply('2026-01-05T00:00:00Z')).toMatchObject(stale);
      expect(chat.pluck('SELECT COUNT(*) FROM chat_v2_session_mistakes')).toBe(0);

      expect(await apply('2026-01-10T00:00:00Z')).toMatchObject({ total_success: 1, total_failed: 0 });
      expect(chat.pluck('SELECT mistake_id FROM chat_v2_session_mistakes')).toBe('week-42');
    } finally {
      storage.dispose();
    }
  });

  it.each([
    { localBody: 'Local Note Body', cloudBody: 'Cloud Note Body' },
    { localBody: '{"content_md":"example","answer":42}', cloudBody: '{"content":"cloud"}' },
  ])('S5-05: carries the full note body $localBody through conflict capture and manual merge', async ({ localBody, cloudBody }) => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-r3e-diff-'));
    dirs.push(dir);
    const { storage, vfs } = setupNotesVfsSchema(dir);
    try {
      vfs.run(`INSERT INTO resources VALUES ('res-1', 'markdown', ?1, 'text/markdown', '2026-11-24T10:00:00Z', NULL)`, [localBody]);
      vfs.run(`INSERT INTO notes VALUES ('note-1', 'Local Note Title', 'res-1', '2026-11-24T10:00:00Z', NULL)`);
      vfs.run(
        `INSERT INTO __change_log (table_name, record_id, operation, changed_at, sync_version) VALUES
          ('resources', 'res-1', 'UPDATE', '2026-11-24T10:00:00Z', 0),
          ('notes', 'note-1', 'UPDATE', '2026-11-24T10:00:00Z', 0)`,
      );

      const deferred: string[] = [];
      const applyResult = await applyDownloadedChangesToDatabases(
        storage,
        [
          {
            database_name: 'vfs',
            table_name: 'resources',
            record_id: 'res-1',
            operation: 'Update',
            data: { id: 'res-1', type: 'markdown', data: cloudBody, mime_type: 'text/markdown', updated_at: '2026-11-24T12:00:00Z', deleted_at: null },
            changed_at: '2026-11-24T12:00:00Z',
            source_device_id: 'dev-a',
            source_seq: 1,
          },
          {
            database_name: 'vfs',
            table_name: 'notes',
            record_id: 'note-1',
            operation: 'Update',
            data: { id: 'note-1', title: 'Cloud Note Title', resource_id: 'res-1', updated_at: '2026-11-24T12:00:00Z', deleted_at: null },
            changed_at: '2026-11-24T12:00:00Z',
            source_device_id: 'dev-a',
            source_seq: 2,
          },
        ],
        'KeepLatest',
        'dev-b',
        { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 },
        noopLogger,
        {
          deferConflictingOverwrite: true,
          onDeferredConflict: (k) => deferred.push(k),
        },
      );

      expect(applyResult.total_conflicts).toBeGreaterThanOrEqual(2);
      expect(deferred.length).toBeGreaterThanOrEqual(2);

      const noteConflictRows = vfs.all<{ id: number | bigint; side: string; data_json: string }>(
        "SELECT id, side, data_json FROM __sync_conflicts WHERE table_name = 'notes' AND record_id = 'note-1' AND resolved_at IS NULL",
      );
      expect(noteConflictRows).toHaveLength(2);
      const localJson = JSON.parse(noteConflictRows.find((r) => r.side === 'local')!.data_json) as Record<string, unknown>;
      const cloudJson = JSON.parse(noteConflictRows.find((r) => r.side === 'cloud')!.data_json) as Record<string, unknown>;
      expect(localJson.content_md).toBe(localBody);
      expect(cloudJson.content_md).toBe(cloudBody);

      // Manual merge writing back updated title & content_md converges both tables cleanly
      const conflictIds = noteConflictRows.map((r) => Number(r.id));
      const mergedPayload = JSON.stringify({
        id: 'note-1',
        title: 'Merged Title',
        resource_id: 'res-1',
        content_md: 'Merged Body Content',
        updated_at: '2026-11-24T10:00:00Z',
      });
      resolveRecordConflict(storage, 'vfs', 'notes', 'note-1', 'merged', mergedPayload, conflictIds);

      expect(vfs.get<{ title: string }>('SELECT title FROM notes WHERE id = ?', ['note-1'])?.title).toBe('Merged Title');
      expect(vfs.get<{ data: string }>('SELECT data FROM resources WHERE id = ?', ['res-1'])?.data).toBe('Merged Body Content');

      const unresolved = vfs.all('SELECT id FROM __sync_conflicts WHERE resolved_at IS NULL');
      expect(unresolved).toHaveLength(0);

      const pendingTables = vfs
        .all<{ table_name: string }>("SELECT DISTINCT table_name FROM __change_log WHERE sync_version = 0")
        .map((r) => r.table_name)
        .sort();
      expect(pendingTables).toEqual(['notes', 'resources']);
    } finally {
      storage.dispose();
    }
  });

  it('S5-07: handles purged notes and null/orphan note_document_revisions tombstones idempotently without quarantine poisoning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-r3e-tombstone-'));
    dirs.push(dir);
    const { storage, vfs } = setupNotesVfsSchema(dir);
    try {
      vfs.run(`INSERT INTO resources VALUES ('res-purged', 'markdown', 'Old Body', 'text/markdown', '2026-11-24T09:00:00Z', NULL)`);
      vfs.run(`INSERT INTO notes VALUES ('note-purged', 'Note To Purge', 'res-purged', '2026-11-24T09:00:00Z', NULL)`);
      vfs.run(`INSERT INTO note_document_revisions VALUES ('rev-unpinned', 'note-purged', 1, 0, 'v1', '2026-11-24T09:00:00Z')`);
      vfs.run(`INSERT INTO note_document_revisions VALUES ('rev-pinned', 'note-purged', 2, 1, 'v2', '2026-11-24T09:05:00Z')`);

      const result = await applyDownloadedChangesToDatabases(
        storage,
        [
          {
            database_name: 'vfs',
            table_name: 'note_document_revisions',
            record_id: 'rev-null-orphan',
            operation: 'Update',
            data: null,
            changed_at: '2026-11-24T12:00:00Z',
            source_device_id: 'dev-a',
            source_seq: 1,
          },
          {
            database_name: 'vfs',
            table_name: 'note_document_revisions',
            record_id: 'rev-missing-parent',
            operation: 'Insert',
            data: { version_id: 'rev-missing-parent', note_id: 'note-gone', seq: 1, pinned: 0, content_md: 'orphan', created_at: '2026-11-24T12:00:00Z' },
            changed_at: '2026-11-24T12:01:00Z',
            source_device_id: 'dev-a',
            source_seq: 2,
          },
          {
            database_name: 'vfs',
            table_name: 'note_document_revisions',
            record_id: 'rev-pinned',
            operation: 'Delete',
            data: null,
            changed_at: '2026-11-24T12:02:00Z',
            source_device_id: 'dev-a',
            source_seq: 3,
          },
          {
            database_name: 'vfs',
            table_name: 'notes',
            record_id: 'note-purged',
            operation: 'Delete',
            data: null,
            changed_at: '2026-11-24T12:03:00Z',
            source_device_id: 'dev-a',
            source_seq: 4,
          },
          {
            database_name: 'vfs',
            table_name: 'notes',
            record_id: 'note-already-gone',
            operation: 'Update',
            data: null,
            changed_at: '2026-11-24T12:04:00Z',
            source_device_id: 'dev-a',
            source_seq: 5,
          },
        ],
        'UseCloud',
        'dev-b',
        { recomputeAllStatesWithConn: () => 0, syncAllLearnerProfiles: () => 0 },
        noopLogger,
      );

      expect(result.total_failed).toBe(0);
      expect(vfs.all('SELECT * FROM __sync_quarantine')).toEqual([]);
      expect(vfs.get<{ deleted_at: string | null }>('SELECT deleted_at FROM notes WHERE id = ?', ['note-purged'])?.deleted_at).not.toBeNull();
      // Pinned revision must not be deleted by remote Delete operation
      expect(vfs.get<{ pinned: number }>('SELECT pinned FROM note_document_revisions WHERE version_id = ?', ['rev-pinned'])?.pinned).toBe(1);
    } finally {
      storage.dispose();
    }
  });

  it('S5-18: FileLevelProgress emits structured sync:fileSync keys and reaches 100% cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-r3e-fileprog-'));
    dirs.push(dir);
    const localStorage = createStorageService({ baseDir: dir, dataLocalDir: dir });
    const events = { emit: vi.fn() };
    const progress = new FileLevelProgress(new OptionalEmitter(new SyncProgressEmitter(events, vi.fn())), 85, 100);
    const files = new Map<string, Uint8Array>();
    const cloud = {
      providerName: () => 'memory',
      instanceBindingHint: () => 'file-level',
      get: async (key: string) => files.get(key) ?? null,
      put: async (key: string, bytes: Uint8Array) => { files.set(key, bytes); },
      listOutcome: async () => ({ files: [], truncated: false }),
    } as unknown as CloudStorage;
    const options: FileLevelSyncOptions = {
      deviceId: 'a',
      codec: await createPayloadCodec(undefined, null),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      localStorage,
      openState: () => ({ bindInstance: vi.fn(), getTombstoneWatermark: () => 0n, setTombstoneWatermark: vi.fn() }) as unknown as SyncStateStore,
      isCancelled: () => false,
      tombstones: emptyTombstones(),
    };
    try {
      const report = await runFileLevelSync(cloud, dir, 'Download', options, {
        enterMaintenanceMode: async () => undefined,
        exitMaintenanceMode: () => undefined,
      }, progress);
      expect(report).toEqual({ failed: false, warning: null });
      const items = events.emit.mock.calls.map((c) => c[1].current_item);
      expect(items).toEqual([
        'sync:fileSync.workspace',
        'sync:fileSync.blob',
        'sync:fileSync.assets',
        'sync:fileSync.complete',
      ]);
      expect(events.emit.mock.calls.at(-1)?.[1].percent).toBe(100);
    } finally {
      options.codec.dispose();
      localStorage.dispose();
    }
  });
});

const localTime = '2026-01-01T00:00:00Z';
const cloudTime = '2026-01-02T00:00:00Z';

async function migratedStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'sync-conflict-regression-'));
  dirs.push(dir);
  const storage = createStorageService({ baseDir: dir, dataLocalDir: dir });
  try {
    await storage.migrations.runAll();
  } catch (error) {
    storage.dispose();
    throw error;
  }
  return storage;
}

function resourceHash(noteId: string, body: string): string {
  return createHasherSync('SHA-256').update(`${noteId}:${body}`).digestHex();
}

function insertResource(db: DatabaseHandle, id: string, noteId: string, body: string, owners: number): void {
  db.run(`INSERT INTO resources (id, hash, type, source_id, source_table, data, ref_count, created_at, updated_at)
    VALUES (?1, ?2, 'note', ?3, 'notes', ?4, ?5, ?6, ?6)`,
  [id, resourceHash(noteId, body), noteId, body, owners, Date.parse(localTime)]);
}

function insertNote(db: DatabaseHandle, id: string, resourceId: string, title: string): void {
  db.run('INSERT INTO notes (id, resource_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)',
    [id, resourceId, title, localTime]);
}

function cloudUpdate(db: DatabaseHandle, table: string, id: string, fields: Record<string, DbJson>): EngineChange {
  const row = getRecordData(db, table, id, 'id');
  if (!isJsonObject(row)) throw new Error(`Missing fixture row ${table}/${id}`);
  return {
    table_name: table, record_id: id, operation: 'Update', changed_at: cloudTime, change_log_id: null,
    database_name: 'vfs', source_device_id: 'cloud-device', data: { ...row, updated_at: cloudTime, ...fields },
  };
}

function keepLocal(storage: Awaited<ReturnType<typeof migratedStorage>>, table: string, id: string): void {
  const ids = listUnresolvedConflictIds(storage.database('vfs'), table, id).map(Number);
  expect(ids).toHaveLength(2);
  resolveRecordConflict(storage, 'vfs', table, id, 'keep_local', null, ids);
}

function noteWithBody(db: DatabaseHandle, id: string) {
  return db.get('SELECT n.resource_id, n.title, n.tags, r.data FROM notes n JOIN resources r ON r.id = n.resource_id WHERE n.id = ?1', [id]);
}

function resourceContent(db: DatabaseHandle, id: string) {
  return db.get('SELECT data, hash, source_id, updated_at, deleted_at FROM resources WHERE id = ?1', [id]);
}

const markFixtureSynced = (db: DatabaseHandle) => db.run('UPDATE __change_log SET sync_version = 1');

function resourcePending(db: DatabaseHandle, id: string): number {
  return db.pluck<number>("SELECT COUNT(*) FROM __change_log WHERE table_name = 'resources' AND record_id = ?1 AND sync_version = 0", [id])!;
}

function cloudBody(db: DatabaseHandle, id: string, noteId: string): EngineChange {
  return cloudUpdate(db, 'resources', id, {
    data: 'Remote body', hash: resourceHash(noteId, 'Remote body'), ref_count: 1, updated_at: Date.parse(cloudTime),
  });
}

it.each([
  ['keep_local', 'KeepLocal', 'bridge'],
  ['keep_latest', 'KeepLatest', 'cloud'],
  ['use_cloud', 'KeepCloud', 'cloud'],
  ['keep_local', null, 'bridge'],
] as const)('replays a V5-head-deferred %s file import (stored policy: %s)', async (strategy, policy, winner) => {
  const dir = mkdtempSync(join(tmpdir(), 'v5-file-import-'));
  dirs.push(dir);
  const { storage, vfs } = setupNotesVfsSchema(dir);
  try {
    const paths = { deviceId: async () => 'sender' } as PathsService;
    const cloud = new MemoryStorage();
    const put = cloud.put.bind(cloud);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    cloud.put = async (key, bytes) => {
      if (key.includes('/heads/')) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    };
    const runtime = new SyncV5RuntimeCoordinator({
      repoId: 'repo', deviceId: 'sender', storage: cloud, stateDb: storage.database('sync_state'),
      databases: new Map([['vfs', vfs]]),
      secrets: { kCid: new Uint8Array(32).fill(1), masterKeys: new Map([[0, new Uint8Array(32).fill(2)]]) },
    });
    const local = '2026-01-01T00:00:00Z', remote = '2026-01-02T00:00:00Z';
    vfs.run("INSERT INTO notes(id,title,updated_at) VALUES('r','bridge',?)", [local]);
    vfs.run("INSERT INTO __change_log VALUES(1,'notes','r','INSERT',?,0)", [local]);
    const row: EngineChange = {
      database_name: 'vfs', table_name: 'notes', record_id: 'r', operation: 'Insert',
      changed_at: local, change_log_id: 1, data: { id: 'r', title: 'bridge', updated_at: local },
    };
    await expect(runtime.publishChangesToV5Cloud([row])).rejects.toThrow('head PUT timed out');

    const transfer = join(dir, 'import.json');
    const write = (change: EngineChange) => writeSyncExportData(transfer, {
      manifest: createManifest('cloud', {}), pending_changes: [change], exported_at: remote,
    });
    write({ ...row, operation: 'Update', changed_at: remote, change_log_id: null,
      data: { id: 'r', title: 'cloud', updated_at: remote } });
    expect(await importSyncData(storage, paths, transfer, strategy)).toMatchObject({ success: true, imported_changes: 0 });
    if (policy === null) {
      vfs.run('UPDATE __sync_quarantine SET replay_policy=NULL,deferred_with_local_edit=0');
      expect(vfs.pluck('SELECT error FROM __sync_quarantine')).toContain('V5 head');
    }
    expect(vfs.get('SELECT replay_policy,deferred_with_local_edit FROM __sync_quarantine'))
      .toEqual({ replay_policy: policy, deferred_with_local_edit: policy === null ? 0 : 1 });
    expect(vfs.pluck("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBe(0);
    expect(vfs.pluck('SELECT count(*) FROM __sync_conflicts')).toBe(0);

    await put(delayed!.key, delayed!.bytes);
    expect(await runtime.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    expect(vfs.pluck<number>("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBeGreaterThan(0);
    write({ ...row, record_id: 'unrelated', changed_at: remote, change_log_id: null,
      data: { id: 'unrelated', title: 'unrelated', updated_at: remote } });
    expect(await importSyncData(storage, paths, transfer, 'keep_latest')).toMatchObject({ success: true });
    expect(vfs.pluck("SELECT title FROM notes WHERE id='unrelated'")).toBe('unrelated');
    expect(vfs.pluck("SELECT title FROM notes WHERE id='r'")).toBe(winner);
    expect(vfs.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(0);
    expect(vfs.all(`SELECT side,json_extract(data_json,'$.title') AS title FROM __sync_conflicts
      WHERE record_id='r' AND resolved_at IS NULL ORDER BY side`))
      .toEqual([{ side: 'cloud', title: 'cloud' }, { side: 'local', title: 'bridge' }]);
  } finally {
    storage.dispose();
  }
});

describe('Keep Local with linked resources', () => {
  it.each([true, false])('imports a split shared body and merges only its new resource (old resource in batch: %s)', async includeShared => {
    const sender = await migratedStorage();
    const peer = await migratedStorage();
    try {
      const source = sender.database('vfs');
      const target = peer.database('vfs');
      for (const db of [source, target]) {
        insertResource(db, 'shared', 'N', 'Original', 2);
        insertNote(db, 'N', 'shared', 'First');
        insertNote(db, 'M', 'shared', 'Second');
      }
      markFixtureSynced(target);
      expect(applyDownloadedChangesToDatabases(sender, [cloudBody(source, 'shared', 'N')], 'KeepLatest', 'sender'))
        .toMatchObject({ total_success: 1, total_conflicts: 2, total_failed: 0 });
      insertResource(source, 'fresh', 'N', 'Original', 1);
      source.run("UPDATE notes SET resource_id='fresh', updated_at=?1 WHERE id='N'", [cloudTime]);
      keepLocal(sender, 'resources', 'shared');
      expect(noteWithBody(source, 'N'), 'sender after resolution').toMatchObject({ resource_id: 'fresh', data: 'Original' });

      const pending = await collectSyncChanges(sender, null);
      expect(pending.find(row => row.table_name === 'resources' && row.record_id === 'fresh'))
        .toMatchObject({ data: { hash: target.pluck("SELECT hash FROM resources WHERE id='shared'") } });
      expect(pending.some(row => row.table_name === 'resources' && row.record_id === 'shared')).toBe(true);
      const batch = includeShared ? pending : pending.filter(row => row.record_id !== 'shared' && row.record_id !== 'M');
      const transfer = join(sender.locations.activeDir, 'resource-resolution.json');
      writeSyncExportData(transfer, {
        manifest: collectLocalManifest(sender, 'sender', true).manifest, pending_changes: batch, exported_at: cloudTime,
      });
      const paths = { deviceId: async () => 'peer' } as PathsService;
      expect(await importSyncData(peer, paths, transfer, 'keep_latest')).toMatchObject({ success: true });
      expect(noteWithBody(target, 'N'), 'peer after file import').toMatchObject({ resource_id: 'fresh', data: 'Original' });
      expect(target.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE table_name='resources' AND remote_id='fresh'")).toBeUndefined();

      for (const [storage, db] of [[sender, source], [peer, target]] as const) {
        expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'fresh', data: 'Original' });
        expect(noteWithBody(db, 'M')).toMatchObject({ resource_id: 'shared', data: 'Original' });
        const otherNote = noteWithBody(db, 'M');
        const otherResource = resourceContent(db, 'shared');
        db.run("UPDATE resources SET data='Local draft', hash=?1 WHERE id='fresh'", [resourceHash('N', 'Local draft')]);
        const remote = cloudBody(db, 'fresh', 'N');
        expect(applyDownloadedChangesToDatabases(storage, [remote], 'KeepLocal', 'receiver'))
          .toMatchObject({ total_success: 0, total_conflicts: 2, total_failed: 0 });
        const ids = listUnresolvedConflictIds(db, 'resources', 'fresh').map(Number);
        const row = getRecordData(db, 'resources', 'fresh', 'id');
        expect(isJsonObject(row)).toBe(true);
        resolveRecordConflict(storage, 'vfs', 'resources', 'fresh', 'merged', JSON.stringify({
          ...(row as Record<string, DbJson>), data: 'N-only merged body', hash: resourceHash('N', 'N-only merged body'),
        }), ids);
        expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'fresh', data: 'N-only merged body' });
        expect(noteWithBody(db, 'M')).toEqual(otherNote);
        expect(resourceContent(db, 'shared')).toEqual(otherResource);
      }
    } finally {
      sender.dispose();
      peer.dispose();
    }
  });

  it('preserves the persisted resource alias when only note renames reference its two IDs', async () => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'L', 'N', 'Original', 2);
      insertNote(db, 'N', 'L', 'First');
      insertNote(db, 'M', 'L', 'Second');
      persistIdAlias(db, 'resources', 'F', 'L');
      markFixtureSynced(db);

      const renames = [
        cloudUpdate(db, 'notes', 'N', { resource_id: 'F', title: 'First renamed' }),
        cloudUpdate(db, 'notes', 'M', { resource_id: 'L', title: 'Second renamed' }),
      ];
      expect(applyDownloadedChangesToDatabases(storage, renames, 'KeepLatest', 'local'))
        .toMatchObject({ total_success: 2, total_failed: 0, total_conflicts: 0 });
      expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'L', title: 'First renamed' });
      expect(noteWithBody(db, 'M')).toMatchObject({ resource_id: 'L', title: 'Second renamed' });
      expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE table_name='resources' AND remote_id='F'")).toBe('L');
      expect(db.pluck("SELECT count(*) FROM resources WHERE id='F'")).toBe(0);
      expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(0);
    } finally { storage.dispose(); }
  });

  it('updates the aliased body when the resource update arrives without any note changes', async () => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'L', 'N', 'Original', 1);
      insertNote(db, 'N', 'L', 'First');
      persistIdAlias(db, 'resources', 'F', 'L');
      markFixtureSynced(db);

      const update = { ...cloudUpdate(db, 'resources', 'L', { id: 'F', data: 'Edited body' }), record_id: 'F' };
      expect(applyDownloadedChangesToDatabases(storage, [update], 'KeepLatest', 'peer'))
        .toMatchObject({ total_success: 1, total_failed: 0, total_conflicts: 0 });
      expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'L', data: 'Edited body' });
      expect(resourceContent(db, 'F')).toBeUndefined();
      expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE table_name='resources' AND remote_id='F'")).toBe('L');
    } finally { storage.dispose(); }
  });

  it.each(['incoming reference', 'incoming resource update', 'incoming move'] as const)(
    'separates a persisted resource alias with an %s', async evidence => {
      const storage = await migratedStorage();
      try {
        const db = storage.database('vfs');
        insertResource(db, 'L', 'M', 'Original', 1);
        insertNote(db, 'M', 'L', 'Second');
        insertResource(db, 'other', 'N', 'Prior', 1);
        insertNote(db, 'N', 'other', 'First');
        persistIdAlias(db, 'resources', 'F', 'L');
        markFixtureSynced(db);

        const definition = { ...cloudUpdate(db, 'resources', 'L', { id: 'F', data: 'New body' }), record_id: 'F' };
        const changes = [definition];
        if (evidence === 'incoming reference') {
          changes.push(cloudUpdate(db, 'notes', 'M', { resource_id: 'L', title: 'Second renamed' }));
        } else if (evidence === 'incoming resource update') {
          changes.push(cloudUpdate(db, 'resources', 'L', { data: 'Original' }));
        } else {
          changes.push(cloudUpdate(db, 'notes', 'N', { resource_id: 'F' }));
        }
        expect(applyDownloadedChangesToDatabases(storage, changes, 'KeepLatest', 'peer'))
          .toMatchObject({ total_failed: 0, total_conflicts: 0 });
        expect(noteWithBody(db, 'M')).toMatchObject({ resource_id: 'L', data: 'Original' });
        expect(resourceContent(db, 'F')).toMatchObject({ data: 'New body' });
        expect(resourceContent(db, 'F')?.hash).not.toBe(resourceContent(db, 'L')?.hash);
        expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE table_name='resources' AND remote_id='F'")).toBeUndefined();
        if (evidence === 'incoming move') expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'F', data: 'New body' });
      } finally { storage.dispose(); }
    },
  );

  it.each([false, true])('relinks a note before deleting its same-hash resource (prior alias: %s)', async priorAlias => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'L', 'N', 'Original', 1);
      insertNote(db, 'N', 'L', 'First');
      if (priorAlias) persistIdAlias(db, 'resources', 'F', 'L');
      markFixtureSynced(db);

      const oldResource = cloudUpdate(db, 'resources', 'L', {});
      const replacement: EngineChange = {
        ...cloudUpdate(db, 'resources', 'L', { id: 'F' }), record_id: 'F', operation: 'Insert',
      };
      const relink = cloudUpdate(db, 'notes', 'N', { resource_id: 'F' });
      const remove: EngineChange = { ...oldResource, operation: 'Delete', data: null, hard_delete: true };
      expect(applyDownloadedChangesToDatabases(storage, [remove, relink, replacement], 'KeepLatest', 'peer'))
        .toMatchObject({ total_success: 3, total_failed: 0, total_conflicts: 0 });
      expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'F', data: 'Original' });
      expect(resourceContent(db, 'L')).toBeUndefined();
      expect(db.pluck("SELECT canonical_id FROM __sync_id_aliases WHERE table_name='resources' AND remote_id='F'")).toBeUndefined();
      expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(0);

      // A physical delete also writes a SQLite journal entry at the receiver's wall time.
      const laterTime = new Date(Math.max(Date.now(), Date.parse(cloudTime)) + 5_000).toISOString();
      const later: EngineChange = {
        ...oldResource, operation: 'Insert', changed_at: laterTime,
        data: { ...(oldResource.data as Record<string, DbJson>), data: 'Later body',
          hash: resourceHash('N', 'Later body'), updated_at: Date.parse(laterTime) },
      };
      expect(applyDownloadedChangesToDatabases(storage, [later], 'KeepLatest', 'peer'))
        .toMatchObject({ total_success: 1, total_failed: 0, total_conflicts: 0 });
      expect(resourceContent(db, 'L')).toMatchObject({ data: 'Later body' });
      expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'F', data: 'Original' });
    } finally { storage.dispose(); }
  });

  it.each(['metadata edit', 'missing original resource', 'occupied original hash', 'occupied legacy hash', 'new body', 'other owner on original resource'] as const)(
    'preserves the other note after a cloud relink with %s', async edit => {
      const storage = await migratedStorage();
      try {
        const db = storage.database('vfs');
        insertResource(db, 'local', 'N', 'Original body', 1);
        insertResource(db, 'shared', 'M', 'Other note body', 1);
        insertNote(db, 'N', 'local', 'Local title');
        insertNote(db, 'M', 'shared', 'Other note');
        markFixtureSynced(db);
        db.run("UPDATE notes SET title = title WHERE id = 'N'");
        const remote = cloudUpdate(db, 'notes', 'N', { resource_id: 'shared', title: 'Remote title' });
        expect(applyDownloadedChangesToDatabases(storage, [remote], 'KeepLatest', 'local-device'))
          .toMatchObject({ total_success: 1, total_conflicts: 2, total_failed: 0 });
        expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'shared', data: 'Other note body' });
        const occupiedHash = edit === 'occupied original hash' ? resourceHash('N', 'Original body')
          : edit === 'occupied legacy hash' ? createHasherSync('SHA-256').update('N\0Original body').digestHex() : null;
        if (edit === 'missing original resource' || occupiedHash) {
          db.run("DELETE FROM resources WHERE id = 'local'");
          db.run("UPDATE __change_log SET sync_version = 1 WHERE table_name = 'resources' AND record_id = 'local'");
        }
        if (edit === 'new body') {
          insertResource(db, 'new', 'N', 'Newly saved body', 1);
          db.run("UPDATE notes SET resource_id = 'new' WHERE id = 'N'");
        }
        if (edit === 'other owner on original resource') {
          insertNote(db, 'X', 'local', 'New owner of original resource');
          db.run("UPDATE resources SET data = ?1, hash = ?2 WHERE id = 'local'",
            ['Changed by the new owner', resourceHash('X', 'Changed by the new owner')]);
        }
        if (occupiedHash) {
          insertResource(db, 'same-hash', 'X', 'Original body', 1);
          db.run("UPDATE resources SET hash = ?1 WHERE id = 'same-hash'", [occupiedHash]);
          insertNote(db, 'X', 'same-hash', 'Independent note');
        }
        const sameHashBefore = resourceContent(db, 'same-hash');
        db.run(`UPDATE notes SET tags = '["after-pull"]' WHERE id = 'N'`);
        const sharedBefore = resourceContent(db, 'shared');
        const otherNoteBefore = noteWithBody(db, 'M');
        expect(resourcePending(db, 'shared')).toBe(0);

        keepLocal(storage, 'notes', 'N');

        expect(noteWithBody(db, 'N')).toMatchObject({
          title: 'Local title', tags: '["after-pull"]',
          data: edit === 'new body' ? 'Newly saved body' : 'Original body',
        });
        if (edit === 'other owner on original resource') {
          expect(noteWithBody(db, 'N')).not.toMatchObject({ resource_id: 'local' });
          expect(noteWithBody(db, 'X')).toMatchObject({ resource_id: 'local', data: 'Changed by the new owner' });
        } else {
          expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: edit === 'new body' ? 'new' : 'local' });
        }
        if (occupiedHash) {
          expect(resourceContent(db, 'same-hash')).toEqual(sameHashBefore);
          expect(noteWithBody(db, 'X')).toMatchObject({ resource_id: 'same-hash', title: 'Independent note', data: 'Original body' });
          expect(resourceContent(db, 'local')).not.toMatchObject({ hash: occupiedHash });
        }
        expect(noteWithBody(db, 'M')).toEqual(otherNoteBefore);
        expect(resourceContent(db, 'shared')).toEqual(sharedBefore);
        expect(db.pluck("SELECT ref_count FROM resources WHERE id = 'shared'")).toBe(1);
        expect(resourcePending(db, 'shared')).toBe(0);
        expect(listUnresolvedConflictIds(db, 'notes', 'N')).toEqual([]);
        expect((await collectSyncChanges(storage, null)).some(c => c.table_name === 'resources' && c.record_id === 'shared')).toBe(false);
      } finally { storage.dispose(); }
    },
  );

  it('writes a dedicated body when another table still references the chosen resource', async () => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'shared', 'N', 'Original body', 1);
      insertNote(db, 'N', 'shared', 'Local title');
      db.run(`INSERT INTO note_learning_relations (id, note_id, relation_type, resource_id, locator_json, created_at, updated_at)
        VALUES ('relation', 'N', 'source', 'shared', '{}', ?1, ?1)`, [localTime]);
      const remoteNote = cloudUpdate(db, 'notes', 'N', { title: 'Remote title' });
      const remoteResource = cloudBody(db, 'shared', 'N');
      expect(applyDownloadedChangesToDatabases(storage, [remoteNote], 'KeepLatest', 'local-device'))
        .toMatchObject({ total_success: 1, total_conflicts: 2 });
      expect(applyDownloadedChangesToDatabases(storage, [remoteResource], 'KeepLatest', 'local-device'))
        .toMatchObject({ total_success: 1, total_conflicts: 2 });
      db.run("UPDATE resources SET ref_count = 1 WHERE id = 'shared'");
      markFixtureSynced(db);
      const sharedBefore = resourceContent(db, 'shared');

      keepLocal(storage, 'notes', 'N');

      expect(noteWithBody(db, 'N')).toMatchObject({ title: 'Local title', data: 'Original body' });
      expect(noteWithBody(db, 'N')).not.toMatchObject({ resource_id: 'shared' });
      expect(resourceContent(db, 'shared')).toEqual(sharedBefore);
      expect(db.pluck("SELECT resource_id FROM note_learning_relations WHERE id = 'relation'")).toBe('shared');
      expect(resourcePending(db, 'shared')).toBe(0);
      expect(listUnresolvedConflictIds(db, 'resources', 'shared')).toHaveLength(2);
    } finally { storage.dispose(); }
  });

  it.each([false, true])('restores paired note metadata when keeping the resource (later title edit: %s)', async editTitle => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'resource', 'N', 'Local body', 1);
      insertNote(db, 'N', 'resource', 'Local title');
      const remoteNote = cloudUpdate(db, 'notes', 'N', { title: 'Remote title', props: '{"side":"cloud"}' });
      const remoteResource = cloudBody(db, 'resource', 'N');
      expect(applyDownloadedChangesToDatabases(storage, [remoteNote, remoteResource], 'KeepLatest', 'local-device'))
        .toMatchObject({ total_success: 2, total_conflicts: 4, total_failed: 0 });
      expect(noteWithBody(db, 'N')).toMatchObject({ title: 'Remote title', data: 'Remote body' });
      if (editTitle) db.run("UPDATE notes SET title = 'Later title' WHERE id = 'N'");
      db.run(`UPDATE notes SET tags = '["new tag"]' WHERE id = 'N'`);

      keepLocal(storage, 'resources', 'resource');

      expect(noteWithBody(db, 'N')).toEqual({
        resource_id: 'resource', title: editTitle ? 'Later title' : 'Local title', tags: '["new tag"]', data: 'Local body',
      });
      expect(db.pluck("SELECT props FROM notes WHERE id = 'N'")).not.toBe('{"side":"cloud"}');
      expect(listUnresolvedConflictIds(db, 'notes', 'N')).toEqual([]);
      expect(listUnresolvedConflictIds(db, 'resources', 'resource')).toEqual([]);
      expect((await collectSyncChanges(storage, null)).find(change => change.table_name === 'notes' && change.record_id === 'N'))
        .toMatchObject({ data: { title: editTitle ? 'Later title' : 'Local title', resource_id: 'resource' } });
    } finally { storage.dispose(); }
  });

  it.each(['relink', 'relink with missing local resource', 'delete'] as const)(
    'restores note linkage, title and body from the resource conflict after a cloud %s', async action => {
      const storage = await migratedStorage();
      try {
        const db = storage.database('vfs');
        const isDelete = action === 'delete';
        const localResource = isDelete ? 'shared' : 'local';
        insertResource(db, 'shared', isDelete ? 'N' : 'M', isDelete ? 'Original body' : 'Other body', 1);
        if (!isDelete) {
          insertResource(db, 'local', 'N', 'Original body', 1);
          insertNote(db, 'M', 'shared', 'Other title');
        }
        insertNote(db, 'N', localResource, 'Local title');
        const cloudNote = cloudUpdate(db, 'notes', 'N', { resource_id: 'shared', title: 'Remote title' });
        const cloudResource = cloudBody(db, 'shared', isDelete ? 'N' : 'M');
        const changes = [isDelete ? { ...cloudNote, operation: 'Delete' as const, data: null } : cloudNote, cloudResource];
        expect(applyDownloadedChangesToDatabases(storage, changes, 'KeepLatest', 'local-device'))
          .toMatchObject({ total_success: 2, total_conflicts: 4, total_failed: 0 });
        if (isDelete) {
          expect(db.pluck("SELECT deleted_at FROM notes WHERE id = 'N'")).not.toBeNull();
          expect(db.pluck("SELECT ref_count FROM resources WHERE id = 'shared'")).toBe(0);
        } else {
          expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: 'shared', title: 'Remote title' });
        }
        if (action === 'relink with missing local resource') db.run("DELETE FROM resources WHERE id = 'local'");

        keepLocal(storage, 'resources', 'shared');

        expect(noteWithBody(db, 'N')).toMatchObject({ resource_id: localResource, title: 'Local title', data: 'Original body' });
        expect(db.pluck("SELECT deleted_at FROM notes WHERE id = 'N'")).toBeNull();
        expect(db.pluck("SELECT ref_count FROM resources WHERE id = ?1", [localResource])).toBe(1);
        if (!isDelete) {
          expect(noteWithBody(db, 'M')).toMatchObject({ resource_id: 'shared', title: 'Other title', data: 'Other body' });
          expect(db.pluck("SELECT ref_count FROM resources WHERE id = 'shared'")).toBe(1);
        }
        expect((await collectSyncChanges(storage, null)).find(change => change.table_name === 'notes' && change.record_id === 'N'))
          .toMatchObject({ data: { resource_id: localResource, title: 'Local title', deleted_at: null } });
        expect(listUnresolvedConflictIds(db, 'notes', 'N')).toEqual([]);
        expect(listUnresolvedConflictIds(db, 'resources', 'shared')).toEqual([]);
      } finally { storage.dispose(); }
    },
  );

  it('restores the resource body when the downloaded ref_count differs from the recomputed count', async () => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'shared', 'N', 'Local body', 2);
      insertNote(db, 'N', 'shared', 'First');
      insertNote(db, 'M', 'shared', 'Second');
      const remote = cloudBody(db, 'shared', 'N');
      expect(applyDownloadedChangesToDatabases(storage, [remote], 'KeepLatest', 'local-device'))
        .toMatchObject({ total_success: 1, total_conflicts: 2, total_failed: 0 });
      expect(db.get("SELECT data, ref_count FROM resources WHERE id = 'shared'")).toEqual({ data: 'Remote body', ref_count: 2 });

      keepLocal(storage, 'resources', 'shared');

      expect(db.get("SELECT data, hash, ref_count FROM resources WHERE id = 'shared'"))
        .toEqual({ data: 'Local body', hash: resourceHash('N', 'Local body'), ref_count: 2 });
      expect(noteWithBody(db, 'N')).toMatchObject({ data: 'Local body' });
      expect(noteWithBody(db, 'M')).toMatchObject({ data: 'Local body' });
      expect(listUnresolvedConflictIds(db, 'resources', 'shared')).toEqual([]);
    } finally { storage.dispose(); }
  });

  it.each(['pending edit', 'unresolved conflict'] as const)('defers a shared resource when the second owner has a %s', async state => {
    const storage = await migratedStorage();
    try {
      const db = storage.database('vfs');
      insertResource(db, 'shared', 'A', 'Local body', 2);
      insertNote(db, 'A', 'shared', 'Clean owner');
      insertNote(db, 'Z', 'shared', 'Second owner');
      markFixtureSynced(db);
      db.run("UPDATE notes SET title = 'Pending title' WHERE id = 'Z'");
      db.run(`INSERT INTO note_learning_relations (id, note_id, relation_type, resource_id, locator_json, created_at, updated_at)
        VALUES ('relation', 'A', 'source', 'shared', '{}', ?1, ?1)`, [localTime]);
      const pending = (await collectSyncChanges(storage, null)).filter(change => change.database_name === 'vfs');
      expect(pending.map(c => c.record_id)).toEqual(expect.arrayContaining(['Z', 'relation']));
      if (state === 'unresolved conflict') {
        const remoteNote = cloudUpdate(db, 'notes', 'Z', { title: 'Other title' });
        expect(applyDownloadedChangesToDatabases(storage, [remoteNote], 'KeepLatest', 'local-device'))
          .toMatchObject({ total_conflicts: 2, total_failed: 0 });
        markFixtureSynced(db);
      }
      const deferred = new Set<string>();
      const remote = cloudBody(db, 'shared', 'A');
      const result = applyDownloadedChangesToDatabases(storage, [remote], 'KeepLatest', 'local-device', undefined, null, {
        deferConflictingOverwrite: true, onDeferredConflict: key => deferred.add(key),
      });

      expect(result).toMatchObject({ total_success: 0, total_skipped: 1, total_conflicts: 2, total_failed: 0 });
      expect(deferred).toEqual(new Set(['resources\u001fshared']));
      expect(noteWithBody(db, 'A')).toMatchObject({ data: 'Local body' });
      expect(noteWithBody(db, 'Z')).toMatchObject({ data: 'Local body' });
      expect(partitionUploadCandidatesAfterDownload(pending, result.applied_keys, deferred, [remote], storage))
        .toEqual({ toUpload: [], toMark: [], supersededByDownload: [] });
      expect((await collectFullSnapshotChanges(storage, null)).filter(c => ['shared', 'A', 'Z', 'relation'].includes(c.record_id)))
        .toEqual([]);
    } finally { storage.dispose(); }
  });
});

const relationTables = [
  { database: 'chat_v2', table: 'chat_v2_session_mistakes', timestamp: 'created_at' },
  { database: 'mistakes', table: 'review_session_mistakes', timestamp: 'added_at' },
] as const;

function seedRelationParents(db: DatabaseHandle, database: 'chat_v2' | 'mistakes'): void {
  if (database === 'chat_v2') {
    db.run(`INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at) VALUES
      ('course:week', 'general_chat', ?1, ?1), ('course', 'general_chat', ?1, ?1)`, [localTime]);
  } else {
    db.exec(`INSERT INTO review_sessions (id, title, start_date, end_date) VALUES
      ('course:week', 'Week', '2026-01-01', '2026-01-02'), ('course', 'Course', '2026-01-01', '2026-01-02');
      INSERT INTO mistakes
        (id, created_at, updated_at, question_images, analysis_images, user_question, ocr_text, tags, mistake_type, status)
      VALUES ('42', '${localTime}', '${localTime}', '[]', '[]', '', '', '[]', 'other', 'pending'),
             ('week:42', '${localTime}', '${localTime}', '[]', '[]', '', '', '[]', 'other', 'pending');`);
  }
  markFixtureSynced(db);
}

describe('Incremental sync with composite relation keys', () => {
  it.each(relationTables)('round-trips colliding keys in $table and rejects a legacy ambiguous delete', async ({ database, table, timestamp }) => {
    const sender = await migratedStorage();
    const receiver = await migratedStorage();
    try {
      const source = sender.database(database);
      const target = receiver.database(database);
      seedRelationParents(source, database);
      seedRelationParents(target, database);
      source.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp}) VALUES
        ('course:week', '42', ?1), ('course', 'week:42', ?1)`, [localTime]);
      const pendingRelations = async () => (await collectSyncChanges(sender, null)).filter(change => change.table_name === table);
      const insertions = await pendingRelations();
      const firstId = String.raw`["course\u003aweek","42"]`;
      const secondId = String.raw`["course","week\u003a42"]`;
      const legacyId = 'course:week:42';
      expect(insertions).toMatchObject([
        { record_id: firstId, operation: 'Insert', data: { session_id: 'course:week', mistake_id: '42' } },
        { record_id: secondId, operation: 'Insert', data: { session_id: 'course', mistake_id: 'week:42' } },
      ]);
      const apply = (changes: readonly EngineChange[]) => applyDownloadedChangesToDatabases(receiver, changes, 'KeepLatest', 'receiver');
      expect(apply(insertions)).toMatchObject({ total_success: 2, total_failed: 0 });
      markFixtureSynced(source);

      const { data } = insertions[0]!;
      if (!isJsonObject(data)) throw new Error('Expected relation data');
      expect(apply([{ ...insertions[0]!, operation: 'Update', record_id: legacyId, changed_at: cloudTime,
        data: { ...data, [timestamp]: cloudTime, updated_at: cloudTime } }]))
        .toMatchObject({ total_success: 1, total_failed: 0 });
      expect(target.pluck(`SELECT ${timestamp} FROM ${table} WHERE session_id = 'course:week'`)).toBe(cloudTime);
      expect(target.pluck(`SELECT ${timestamp} FROM ${table} WHERE session_id = 'course'`)).toBe(localTime);

      expect(apply([{ ...insertions[0]!, operation: 'Delete', record_id: legacyId, changed_at: cloudTime,
        data: null, hard_delete: true }])).toMatchObject({ total_success: 0, total_failed: 1, db_errors: [] });
      expect(target.pluck(`SELECT COUNT(*) FROM ${table}`)).toBe(2);
      expect(target.pluck(`SELECT COUNT(*) FROM __sync_quarantine WHERE table_name = ?1 AND record_id = ?2`, [table, legacyId])).toBe(1);

      source.run(`DELETE FROM ${table} WHERE session_id = 'course:week' AND mistake_id = '42'`);
      const deletions = await pendingRelations();
      expect(deletions).toMatchObject([{ record_id: firstId, operation: 'Delete', hard_delete: true }]);
      expect(collectLocalManifest(sender, 'sender', true).changes.filter(change => change.table_name === table))
        .toMatchObject([{ record_id: firstId, operation: 'Delete' }]);
      expect(apply(deletions)).toMatchObject({ total_success: 1, total_failed: 0 });
      expect(target.all(`SELECT session_id, mistake_id FROM ${table}`)).toEqual([{ session_id: 'course', mistake_id: 'week:42' }]);
    } finally {
      receiver.dispose();
      sender.dispose();
    }
  });
});

function migrationSql(database: 'chat_v2' | 'mistakes', file: string): string {
  return readFileSync(new URL(`../../../../resources/app/migrations/${database}/${file}`, import.meta.url), 'utf8');
}

function installLegacyRelationTriggers(db: DatabaseHandle, database: 'chat_v2' | 'mistakes', trigger: string): void {
  const oldSql = migrationSql(database, 'V20260523__add_missing_sync_coverage.sql');
  for (const op of ['insert', 'update', 'delete']) {
    const name = `trg__change_log_${trigger}_${op}`;
    const start = oldSql.indexOf(`CREATE TRIGGER IF NOT EXISTS ${name}`);
    if (start < 0) throw new Error(`Missing legacy trigger: ${name}`);
    const stop = oldSql.indexOf('END;', start) + 'END;'.length;
    db.exec(`DROP TRIGGER ${name};`);
    db.exec(oldSql.slice(start, stop));
  }
}

it.each(relationTables)('upgrades a pending legacy deletion in $table and blocks stale resurrection', async ({ database, table, timestamp }) => {
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database(database);
    const target = receiver.database(database);
    seedRelationParents(source, database);
    seedRelationParents(target, database);
    const trigger = table === 'chat_v2_session_mistakes' ? 'session_mistakes' : table;
    installLegacyRelationTriggers(source, database, trigger);
    for (const db of [source, target]) {
      db.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp}) VALUES
        ('course:week', '42', ?1), ('course', 'week:42', ?1)`, [localTime]);
      markFixtureSynced(db);
    }
    const stale = (await collectFullSnapshotChanges(receiver, null)).find(c =>
      c.table_name === table && isJsonObject(c.data) && c.data.session_id === 'course:week')!;
    source.run(`DELETE FROM ${table} WHERE session_id = 'course:week' AND mistake_id = '42'`);
    expect(source.pluck("SELECT record_id FROM __change_log WHERE sync_version = 0")).toBe('course:week:42');

    source.exec(migrationSql(database, 'V20261201__structured_sync_record_ids.sql'));

    const pending = (await collectSyncChanges(sender, null)).filter(c => c.table_name === table);
    expect(pending).toMatchObject([{ table_name: table, record_id: stale.record_id, operation: 'Delete' }]);
    expect(applyDownloadedChangesToDatabases(sender, [stale], 'KeepLatest', 'sender'))
      .toMatchObject({ total_success: 0, total_skipped: 1, total_failed: 0, total_conflicts: 0 });
    expect(applyDownloadedChangesToDatabases(receiver, pending, 'KeepLatest', 'receiver'))
      .toMatchObject({ total_success: 1, total_failed: 0 });
    for (const db of [source, target]) {
      expect(db.all(`SELECT session_id, mistake_id FROM ${table}`)).toEqual([{ session_id: 'course', mistake_id: 'week:42' }]);
    }
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

it('never interprets a JSON-looking legacy deletion as a different mistake relation', async () => {
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database('chat_v2');
    const target = receiver.database('chat_v2');
    installLegacyRelationTriggers(source, 'chat_v2', 'session_mistakes');
    const deleted = ['["a', 'b","c"]'] as const;
    const surviving = ['a:b', 'c'] as const;
    for (const db of [source, target]) {
      for (const [session, mistake] of [deleted, surviving]) {
        db.run("INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at) VALUES (?1, 'general_chat', ?2, ?2)",
          [session, localTime]);
        db.run('INSERT INTO chat_v2_session_mistakes (session_id, mistake_id, created_at) VALUES (?1, ?2, ?3)',
          [session, mistake, localTime]);
      }
      markFixtureSynced(db);
    }
    source.run('DELETE FROM chat_v2_session_mistakes WHERE session_id = ?1 AND mistake_id = ?2', deleted);
    expect(source.pluck("SELECT record_id FROM __change_log WHERE sync_version = 0")).toBe(JSON.stringify(surviving));
    source.exec(migrationSql('chat_v2', 'V20261201__structured_sync_record_ids.sql'));

    const pending = await collectSyncChanges(sender, null);
    expect(pending.filter(c => c.table_name === 'chat_v2_session_mistakes'))
      .toMatchObject([{ record_id: JSON.stringify(deleted), operation: 'Delete' }]);
    expect(applyDownloadedChangesToDatabases(receiver, pending, 'KeepLatest', 'receiver'))
      .toMatchObject({ total_success: 1, total_failed: 0 });
    expect(target.all('SELECT session_id, mistake_id FROM chat_v2_session_mistakes'))
      .toEqual([{ session_id: surviving[0], mistake_id: surviving[1] }]);
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

it.each(relationTables.flatMap(entry => [false, true].map(archived => ({ ...entry, archived }))))(
  'surfaces both stale candidates for an opaque $table deletion (archived: $archived)', async ({ database, table, timestamp, archived }) => {
  const storage = await migratedStorage();
  try {
    const db = storage.database(database);
    seedRelationParents(db, database);
    installLegacyRelationTriggers(db, database, table === 'chat_v2_session_mistakes' ? 'session_mistakes' : table);
    db.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp}) VALUES ('course:week','42',?1)`, [localTime]);
    markFixtureSynced(db);
    db.run(`DELETE FROM ${table} WHERE session_id = 'course:week'`);
    db.run("UPDATE __change_log SET changed_at = '2026-01-03T00:00:00Z' WHERE sync_version = 0");
    db.exec(migrationSql(database, 'V20261201__structured_sync_record_ids.sql'));
    expect((await collectSyncChanges(storage, null)).filter(c => c.table_name === table)).toEqual([]);
    expect(db.pluck("SELECT record_id FROM __change_log WHERE sync_version = 0")).toBe('course:week:42');
    if (archived) {
      prepareDeleteVersionsForCleanup(db, 'local');
      db.run("DELETE FROM __change_log WHERE operation = 'DELETE'");
      expect(db.pluck("SELECT record_id FROM __sync_delete_versions")).toBe('course:week:42');
    }
    const deletedId = String.raw`["course\u003aweek","42"]`;
    const siblingId = String.raw`["course","week\u003a42"]`;
    const stale: EngineChange[] = [
      { table_name: table, database_name: database, operation: 'Insert', record_id: deletedId, changed_at: localTime,
        data: { session_id: 'course:week', mistake_id: '42', [timestamp]: localTime } },
      { table_name: table, database_name: database, operation: 'Insert', record_id: siblingId, changed_at: localTime,
        data: { session_id: 'course', mistake_id: 'week:42', [timestamp]: localTime } },
    ];
    const file = join(storage.locations.activeDir, 'stale-relations.json');
    writeSyncExportData(file, {
      manifest: collectLocalManifest(storage, 'peer', false).manifest, pending_changes: stale, exported_at: localTime,
    });
    expect(await importSyncData(storage, { deviceId: async () => 'local' } as PathsService, file, 'manual'))
      .toMatchObject({ success: true, imported_changes: 0, conflicts_detected: 4, needs_manual_resolution: true });
    expect(db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(db.all("SELECT data_json FROM __sync_conflicts WHERE side='local'"))
      .toEqual([{ data_json: 'null' }, { data_json: 'null' }]);
    for (const [id, resolution] of [[deletedId, 'keep_local'], [siblingId, 'keep_cloud']] as const) {
      const ids = listUnresolvedConflictIds(db, table, id).map(Number);
      expect(ids).toHaveLength(2);
      resolveRecordConflict(storage, database, table, id, resolution, null, ids);
      expect(listUnresolvedConflictIds(db, table, id)).toEqual([]);
    }
    expect(db.all(`SELECT session_id, mistake_id FROM ${table}`))
      .toEqual([{ session_id: 'course', mistake_id: 'week:42' }]);
  } finally { storage.dispose(); }
});

it('keeps a row pending when an opaque-delete conflict opens during bidirectional download', async () => {
  const storage = await migratedStorage();
  const writer = await migratedStorage();
  const codec = await createPayloadCodec(undefined, null);
  try {
    const database = 'chat_v2';
    const table = 'chat_v2_session_mistakes';
    const id = String.raw`["course\u003aweek","42"]`;
    const db = storage.database(database);
    seedRelationParents(db, database);
    installLegacyRelationTriggers(db, database, 'session_mistakes');
    db.run(`INSERT INTO ${table} (session_id, mistake_id, created_at) VALUES ('course:week','42',?1)`, [localTime]);
    markFixtureSynced(db);
    db.run(`DELETE FROM ${table} WHERE session_id='course:week'`);
    db.run("UPDATE __change_log SET changed_at='2026-01-03T00:00:00Z' WHERE sync_version=0");
    db.exec(migrationSql(database, 'V20261201__structured_sync_record_ids.sql'));
    const recreatedAt = '2026-01-04T00:00:00Z';
    db.run(`INSERT INTO ${table} (session_id, mistake_id, created_at, relation_type)
      VALUES ('course:week','42',?1,'bridge')`, [recreatedAt]);
    db.run('UPDATE __change_log SET changed_at=?1 WHERE record_id=?2 AND sync_version=0', [recreatedAt, id]);
    markFixtureSynced(storage.database('mistakes'));
    const outgoing = await collectSyncChanges(storage, null);
    expect(outgoing).toMatchObject([{ record_id: id, data: { relation_type: 'bridge' } }]);

    const cloud = new MemoryStorage();
    const writerState = new SqliteSyncStateStore(writer.database('sync_state'));
    const writerOptions = { deviceId: 'writer', codec, logger: noopLogger };
    await uploadEnrichedChanges(cloud, [{
      table_name: table, record_id: id, database_name: database, operation: 'Insert', changed_at: cloudTime,
      data: { session_id: 'course:week', mistake_id: '42', created_at: cloudTime, relation_type: 'primary' },
    }], writerOptions, () => writerState, compression);

    const localState = new SqliteSyncStateStore(storage.database('sync_state'));
    const deferredKeys = new Set<string>();
    const options: SyncPassOptions = {
      ...writerOptions, deviceId: 'local', localStorage: storage, mobile: true, compression,
      openState: () => localState,
      isCancelled: () => false,
      tombstones: emptyTombstones(),
      application: {
        apply: (changes, strategy) => applyDownloadedChangesToDatabases(storage, changes, strategy, 'local', undefined, null, {
          deferConflictingOverwrite: true, onDeferredConflict: key => deferredKeys.add(key),
        }),
        consumeDeferredConflictKeys: () => deferredKeys,
      },
    };
    const manifest = collectLocalManifest(storage, 'local', false).manifest;
    const [result] = await executeBidirectionalWithProgress(cloud, outgoing, getPendingChanges(db), manifest,
      'KeepLatest', options, null, new OptionalEmitter(null));

    expect(result, result.error_message ?? undefined)
      .toMatchObject({ success: true, changes_downloaded: 1, changes_uploaded: 0, conflicts_detected: 2 });
    expect(deferredKeys).toEqual(new Set([`${table}\u001f${id}`]));
    expect(listUnresolvedConflictIds(db, table, id)).toHaveLength(2);
    expect(db.pluck('SELECT sync_version FROM __change_log WHERE id=?1', [outgoing[0]!.change_log_id!])).toBe(0);
    expect((await downloadChanges(cloud, 0n, null, writerOptions, () => writerState, compression)).changes).toEqual([]);
  } finally { codec.dispose(); storage.dispose(); writer.dispose(); }
});

it('keeps a legacy delete opaque when a later insert could be a reinsertion of the same key', async () => {
  const storage = await migratedStorage();
  try {
    const db = storage.database('chat_v2');
    seedRelationParents(db, 'chat_v2');
    installLegacyRelationTriggers(db, 'chat_v2', 'session_mistakes');
    const insert = () => db.run("INSERT INTO chat_v2_session_mistakes (session_id, mistake_id, created_at) VALUES ('course:week', '42', ?1)", [localTime]);
    insert();
    markFixtureSynced(db);
    db.run("DELETE FROM chat_v2_session_mistakes WHERE session_id = 'course:week'");
    insert();
    db.exec(migrationSql('chat_v2', 'V20261201__structured_sync_record_ids.sql'));

    const changes = (await collectSyncChanges(storage, null)).filter(c => c.table_name === 'chat_v2_session_mistakes');
    expect(changes).toMatchObject([{ operation: 'Insert', data: { session_id: 'course:week', mistake_id: '42' } }]);
    expect(db.pluck("SELECT record_id FROM __change_log WHERE sync_version = 0 AND operation = 'DELETE'")).toBe('course:week:42');
  } finally { storage.dispose(); }
});

it('preserves v0.20.17 session-tag vault IDs and file-import conflict identity', async () => {
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database('chat_v2');
    const target = receiver.database('chat_v2');
    const tagTable = 'chat_v2_session_tags';
    const tagId = '{"session_id":"course","tag":"exam:final"}';
    const paths = (device: string) => ({ deviceId: async () => device }) as PathsService;
    for (const db of [source, target]) {
      seedRelationParents(db, 'chat_v2');
      db.run("INSERT INTO chat_v2_session_tags (session_id, tag, tag_type) VALUES ('course', 'exam:final', 'manual')");
      expect(db.pluck("SELECT record_id FROM __change_log WHERE table_name = ?1 AND sync_version = 0", [tagTable])).toBe(tagId);
    }
    vaultUnknownFieldsWithVersion(source, tagTable, tagId, {
      annotation: { hlc: '000000000001000-00000', dev: 'older-peer', value: 'opaque' },
    });
    source.run("UPDATE chat_v2_session_tags SET tag_type = 'auto'");
    source.exec(migrationSql('chat_v2', 'V20261201__structured_sync_record_ids.sql'));
    const matches = (changes: EngineChange[]) => changes.filter(c => c.table_name === tagTable);
    expect(matches(await collectSyncChanges(sender, null))).toContainEqual(expect.objectContaining({
      record_id: tagId, data: expect.objectContaining({ annotation: 'opaque' }),
    }));
    markFixtureSynced(source);
    expect(matches(await collectFullSnapshotChanges(sender, null))).toEqual([expect.objectContaining({
      record_id: tagId, data: expect.objectContaining({ annotation: 'opaque' }),
    })]);
    source.run("UPDATE chat_v2_session_tags SET tag_type = 'auto'");
    const exported = await exportSyncData(sender, paths('sender'));
    const [change] = matches(readSyncImportData(exported.output_path).pending_changes);
    expect(change).toMatchObject({ record_id: tagId, data: { tag_type: 'auto' } });
    // v0.20.17 uses an exact journal ID match before its row conflict resolver runs.
    expect(target.pluck(`SELECT count(*) FROM __change_log
      WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0`, [tagTable, change!.record_id])).toBe(1);
    await importSyncData(receiver, paths('receiver'), exported.output_path, 'keep_latest');
    const conflicts = target.all<{ side: string; data_json: string }>(
      'SELECT side, data_json FROM __sync_conflicts WHERE table_name = ?1 AND record_id = ?2 ORDER BY side', [tagTable, tagId]);
    expect(conflicts.map(row => [row.side, JSON.parse(row.data_json).tag_type])).toEqual([['cloud', 'auto'], ['local', 'manual']]);
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

it.each(relationTables)('does not guess a legacy deletion across a later primary-key UPDATE in $table', async ({ database, table, timestamp }) => {
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database(database);
    const target = receiver.database(database);
    seedRelationParents(source, database);
    seedRelationParents(target, database);
    installLegacyRelationTriggers(source, database, table === 'chat_v2_session_mistakes' ? 'session_mistakes' : table);
    source.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp}) VALUES ('course:week','42',?1), ('course','42',?1)`, [localTime]);
    target.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp}) VALUES ('course','week:42',?1)`, [localTime]);
    markFixtureSynced(source);
    markFixtureSynced(target);
    source.run(`DELETE FROM ${table} WHERE session_id = 'course:week'`);
    source.run(`UPDATE ${table} SET session_id = 'course:week' WHERE session_id = 'course'`);
    expect(source.all("SELECT record_id, operation FROM __change_log WHERE sync_version = 0 ORDER BY id")).toEqual([
      { record_id: 'course:week:42', operation: 'DELETE' },
      { record_id: 'course:week:42', operation: 'UPDATE' },
    ]);
    source.exec(migrationSql(database, 'V20261201__structured_sync_record_ids.sql'));
    const outgoing = (await collectSyncChanges(sender, null)).filter(change => change.table_name === table);
    expect(outgoing).toMatchObject([{ operation: 'Update', record_id: String.raw`["course\u003aweek","42"]` }]);
    expect(applyDownloadedChangesToDatabases(receiver, outgoing, 'KeepLatest', 'peer'))
      .toMatchObject({ total_success: 1, total_conflicts: 0, total_failed: 0 });
    expect(target.all(`SELECT session_id, mistake_id FROM ${table} ORDER BY session_id`))
      .toEqual([{ session_id: 'course', mistake_id: 'week:42' }, { session_id: 'course:week', mistake_id: '42' }]);
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

it.each(relationTables.flatMap(entry => ['edited', 'sibling', 'neither'].map(timestampMatch => ({ ...entry, timestampMatch }))))(
  'keeps colliding legacy edits pending for $table (timestamp match: $timestampMatch)', async ({ database, table, timestamp, timestampMatch }) => {
  const storage = await migratedStorage();
  const peer = await migratedStorage();
  try {
    const db = storage.database(database);
    const target = peer.database(database);
    const editedId = String.raw`["course\u003aweek","42"]`;
    const peerTime = '2026-01-01T12:00:00Z';
    for (const conn of [db, target]) {
      seedRelationParents(conn, database);
      conn.run(`INSERT INTO ${table} (session_id, mistake_id, ${timestamp})
        VALUES ('course:week','42',?1), ('course','week:42',?1)`, [localTime]);
    }
    if (database === 'chat_v2') target.run(`UPDATE ${table} SET relation_type='bridge' WHERE session_id='course'`);
    target.run(`UPDATE ${table} SET ${timestamp}=?1 WHERE session_id='course'`, [peerTime]);
    markFixtureSynced(target);
    if (timestampMatch === 'sibling') db.run(`UPDATE ${table} SET updated_at=?1 WHERE session_id='course'`, [cloudTime]);
    installLegacyRelationTriggers(db, database, table === 'chat_v2_session_mistakes' ? 'session_mistakes' : table);
    markFixtureSynced(db);
    db.run(`UPDATE ${table} SET ${timestamp}=?1, updated_at=?2 WHERE session_id='course:week'`,
      [cloudTime, timestampMatch === 'edited' ? cloudTime : null]);
    db.run("UPDATE __change_log SET changed_at=?1 WHERE sync_version=0", [cloudTime]);
    db.exec(migrationSql(database, 'V20261201__structured_sync_record_ids.sql'));
    expect(db.pluck('SELECT record_id FROM __change_log WHERE sync_version = 0')).toBe('course:week:42');

    const outgoing = (await collectSyncChanges(storage, null)).filter(change => change.table_name === table);
    expect(outgoing).toEqual([]);
    expect(applyDownloadedChangesToDatabases(peer, outgoing, 'KeepLatest', 'peer'))
      .toMatchObject({ total_success: 0, total_conflicts: 0, total_failed: 0 });
    expect(target.pluck(`SELECT ${timestamp} FROM ${table} WHERE session_id='course'`)).toBe(peerTime);
    if (database === 'chat_v2') expect(target.pluck(`SELECT relation_type FROM ${table} WHERE session_id='course'`)).toBe('bridge');

    const updatedAt = '2026-01-03T00:00:00Z';
    const cloud: EngineChange = {
      table_name: table, database_name: database, record_id: editedId, operation: 'Update', changed_at: updatedAt,
      data: { session_id: 'course:week', mistake_id: '42', [timestamp]: updatedAt },
    };
    expect(applyDownloadedChangesToDatabases(storage, [cloud], 'KeepLocal', 'peer'))
      .toMatchObject({ total_success: 0, total_conflicts: 2, total_failed: 0 });
    expect((await collectSyncChanges(storage, null)).filter(change => change.table_name === table)).toEqual([]);
    expect(db.pluck(`SELECT ${timestamp} FROM ${table} WHERE session_id = 'course:week'`)).toBe(cloudTime);
    expect(db.pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version = 0')).toBe(1);
  } finally { storage.dispose(); peer.dispose(); }
});

function ensureTagFetched(tag: string): void {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${tag}^{commit}`], { stdio: 'ignore' });
  } catch {
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', `refs/tags/${tag}:refs/tags/${tag}`], {
      stdio: 'pipe',
    });
  }
}

async function loadReleasedSync() {
  // Run the actual released modules, including their wire parser, routing and
  // conflict resolver, independently from the code under test.
  ensureTagFetched('v0.20.17');
  const scratch = join(process.cwd(), 'tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'sync-v02017-'));
  dirs.push(dir);
  const archive = join(dir, 'released-host.tar');
  execFileSync('git', ['archive', '--output', archive, 'v0.20.17', 'host', 'contracts', 'package.json']);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(dir, 'host/plugins/sync', file)).href);
  const [{ setLocalRuntime }, { nodeLocalRuntime }] = await Promise.all([
    load('src/local-runtime.ts'), load('src/local-runtime.node.ts'),
  ]);
  setLocalRuntime(nodeLocalRuntime);
  return {
    transfer: await load('src/transfer-commands.ts') as typeof import('../src/transfer-commands.ts'),
    collect: await load('src/collect-sync-changes.ts') as typeof import('../src/collect-sync-changes.ts'),
    vaults: await load('repository/v5-vaults.ts') as typeof import('../repository/v5-vaults.ts'),
    unknown: await load('repository/unknown-fields.ts') as typeof import('../repository/unknown-fields.ts'),
  };
}

it('reads v0.20.17 tag snapshot metadata across colon, object and array keys', async () => {
  const legacy = await loadReleasedSync();
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database('chat_v2');
    const target = receiver.database('chat_v2');
    const table = 'chat_v2_session_tags';
    const [plain, object, array, structured] = ['s:exam', '{"session_id":"s","tag_name":"exam"}', '["s","exam"]', '{"session_id":"s","tag":"exam"}'] as const;
    for (const db of [source, target]) {
      db.run("INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at) VALUES ('s', 'general_chat', ?1, ?1)", [localTime]);
      markFixtureSynced(db);
    }
    source.run("INSERT INTO chat_v2_session_tags (session_id, tag, tag_type) VALUES ('s', 'exam', 'manual')");
    markFixtureSynced(source);
    const change = (await legacy.collect.collectFullSnapshotChanges(sender, null)).find(row => row.table_name === table)!;
    expect(change.record_id).toBe(plain);
    const newest = { hlc: '2026-01-03T00:00:00Z', dev: 'released' };
    const older = { hlc: cloudTime, dev: 'peer' };
    legacy.vaults.ensureV5SyncTables(target);
    legacy.vaults.applyRowWithColumnLifecycle(target, table, change.record_id, change,
      { session_id: 's', tag: 'exam', tag_type: 'manual', annotation: 'original' },
      { tag_type: newest, annotation: newest });
    expect(target.pluck('SELECT record_id FROM __sync_row_meta WHERE table_name = ?1', [table])).toBe(plain);
    legacy.unknown.vaultUnknownFieldsWithVersion(target, table, array, { annotation: { ...older, value: 'stale' } });
    legacy.unknown.vaultUnknownFieldsWithVersion(target, table, object, { label: { ...newest, value: 'object value' } });
    legacy.unknown.vaultUnknownFieldsWithVersion(target, table, structured, { summary: { ...newest, value: 'structured value' } });

    const assertFields = (changes: EngineChange[]) => expect(changes.find(row => row.table_name === table)).toMatchObject({
      record_id: structured,
      data: { tag_type: 'manual', annotation: 'original', label: 'object value', summary: 'structured value' },
    });
    assertFields(await collectSyncChanges(receiver, null));
    markFixtureSynced(target);
    assertFields(await collectFullSnapshotChanges(receiver, null));

    expect(applyRowWithColumnLifecycle(target, table, array, 'Update',
      { tag_type: 'auto', annotation: 'outdated' }, { tag_type: older, annotation: older })).toBe(false);
    expect(target.pluck('SELECT tag_type FROM chat_v2_session_tags')).toBe('manual');
    assertFields(await collectFullSnapshotChanges(receiver, null));
    expect(target.pluck('SELECT record_id FROM __sync_row_meta WHERE table_name = ?1', [table])).toBe(structured);
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

it('does not re-export an annotation after a released file import deletes and recreates its tag', async () => {
  const legacy = await loadReleasedSync();
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  const freshPeer = await migratedStorage();
  try {
    const source = sender.database('chat_v2');
    const target = receiver.database('chat_v2');
    const table = 'chat_v2_session_tags';
    const paths = (device: string) => ({ deviceId: async () => device }) as PathsService;
    const fresh = freshPeer.database('chat_v2');
    for (const db of [source, target, fresh]) {
      db.run("INSERT INTO chat_v2_sessions (id, mode, created_at, updated_at) VALUES ('s', 'general_chat', ?1, ?1)", [localTime]);
      markFixtureSynced(db);
    }
    source.run("INSERT INTO chat_v2_session_tags (session_id, tag, tag_type) VALUES ('s', 'exam', 'manual')");
    markFixtureSynced(source);
    const snapshot = (await legacy.collect.collectFullSnapshotChanges(sender, null)).find(row => row.table_name === table)!;
    expect(snapshot.record_id).toBe('s:exam');
    const file = join(sender.locations.activeDir, 'tag-archive.json');
    const manifest = collectLocalManifest(sender, 'sender', true).manifest;
    const writeChanges = (pending_changes: EngineChange[]) => writeSyncExportData(file, { manifest, pending_changes, exported_at: cloudTime });
    writeChanges([{ ...snapshot, changed_at: localTime, data: { ...(snapshot.data as Record<string, DbJson>), annotation: 'January note' } }]);
    await legacy.transfer.importSyncData(receiver, paths('receiver'), file, 'keep_latest');
    expect(target.get('SELECT record_id, fields_json FROM __sync_unknown_fields'))
      .toEqual({ record_id: 's:exam', fields_json: '{"annotation":"January note"}' });
    // Model the receive time from the earlier released installation.
    target.run('UPDATE __sync_unknown_fields SET updated_at=?1', [localTime]);
    writeChanges([{ ...snapshot, operation: 'Delete', data: null, hard_delete: true, changed_at: cloudTime,
      record_id: '{"session_id":"s","tag":"exam"}' }]);
    await legacy.transfer.importSyncData(receiver, paths('receiver'), file, 'keep_latest');
    expect(target.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(target.pluck('SELECT count(*) FROM __sync_unknown_fields')).toBe(1);

    target.run("INSERT INTO chat_v2_session_tags (session_id, tag, tag_type) VALUES ('s', 'exam', 'auto')");
    markFixtureSynced(target);
    const recreated = (await collectFullSnapshotChanges(receiver, null)).find(row => row.table_name === table)!;
    expect(recreated.data).toMatchObject({ tag_type: 'auto' });
    expect(recreated.data).not.toHaveProperty('annotation');
    expect(target.pluck('SELECT count(*) FROM __sync_unknown_fields')).toBe(0);
    writeChanges([recreated]);
    await importSyncData(freshPeer, paths('fresh-peer'), file, 'keep_latest');
    expect(fresh.pluck(`SELECT tag_type FROM ${table}`)).toBe('auto');
    expect(getRecordData(fresh, table, recreated.record_id, 'id')).not.toHaveProperty('annotation');
  } finally {
    sender.dispose();
    receiver.dispose();
    freshPeer.dispose();
  }
});

it('protects unsynced mistake relations in the actual v0.20.17 file importer', async () => {
  const legacy = await loadReleasedSync();
  const sender = await migratedStorage();
  const receiver = await migratedStorage();
  try {
    const source = sender.database('chat_v2');
    const target = receiver.database('chat_v2');
    const table = 'chat_v2_session_mistakes';
    const paths = (device: string) => ({ deviceId: async () => device }) as PathsService;
    for (const db of [source, target]) seedRelationParents(db, 'chat_v2');
    installLegacyRelationTriggers(target, 'chat_v2', 'session_mistakes');

    for (const db of [source, target]) db.run(`INSERT INTO ${table} (session_id, mistake_id, relation_type, created_at)
      VALUES ('course','42',?1,?2)`, [db === target ? 'bridge' : 'primary', localTime]);
    const simple = await exportSyncData(sender, paths('sender'));
    await legacy.transfer.importSyncData(receiver, paths('receiver'), simple.output_path, 'keep_local');
    expect(target.all("SELECT side FROM __sync_conflicts WHERE record_id = 'course:42' ORDER BY side"))
      .toEqual([{ side: 'cloud' }, { side: 'local' }]);
    markFixtureSynced(source);
    markFixtureSynced(target);

    source.run(`INSERT INTO ${table} (session_id, mistake_id, created_at) VALUES ('course:week','42',?1)`, [localTime]);
    target.run(`INSERT INTO ${table} (session_id, mistake_id, created_at) VALUES ('course:week','42',?1)`, [localTime]);
    markFixtureSynced(target);
    target.run(`UPDATE ${table} SET relation_type = 'bridge' WHERE session_id = 'course:week'`);
    expect(target.pluck('SELECT record_id FROM __change_log WHERE sync_version = 0')).toBe('course:week:42');
    const complex = await exportSyncData(sender, paths('sender'));
    expect(JSON.parse(readFileSync(complex.output_path, 'utf8')).pending_changes.find((row: EngineChange) => row.table_name === table).record_id).toEqual(['course:week', '42']);
    await expect(legacy.transfer.importSyncData(receiver, paths('receiver'), complex.output_path, 'keep_latest'))
      .rejects.toThrow(/change payload 缺少必填字段/);
    expect(target.pluck(`SELECT relation_type FROM ${table} WHERE session_id = 'course:week'`)).toBe('bridge');

    target.exec(migrationSql('chat_v2', 'V20261201__structured_sync_record_ids.sql'));
    expect(readSyncImportData(complex.output_path).pending_changes.find(row => row.table_name === table)!.record_id).toBe(String.raw`["course\u003aweek","42"]`);
    await importSyncData(receiver, paths('receiver'), complex.output_path, 'keep_local');
    expect(target.all("SELECT side FROM __sync_conflicts WHERE record_id = ?1 ORDER BY side",
      [String.raw`["course\u003aweek","42"]`])).toEqual([{ side: 'cloud' }, { side: 'local' }]);
    expect(target.pluck(`SELECT relation_type FROM ${table} WHERE session_id = 'course:week'`)).toBe('bridge');
  } finally {
    sender.dispose();
    receiver.dispose();
  }
});

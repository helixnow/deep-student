import './local-runtime-fixture.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { PairingSettings } from '../src/device-pairing.ts';
import { SyncV5RuntimeCoordinator, DeduplicatedIntervalTree, pairAndBootstrapDeviceV5, storageWithV5Ranges } from '../src/v5-runtime-bridge.ts';
import { createDSPAIR2Pairing, decodeDSPAIR2Pairing } from '../src/dspair2.ts';
import { runSyncV5 } from '../src/run-sync.ts';
import { createManifest } from '../src/merge.ts';
import { importSyncData, writeSyncExportData } from '../src/transfer-commands.ts';
import type { SyncContext } from '../src/dependencies.ts';
import type { LocalSyncCommandPorts } from '../src/sync-command-needs.ts';
import { parseSyncChange, serializeSyncChange, type EngineChange } from '../src/change-payload.ts';
import * as registry from '../src/classification-registry.ts';
import { Hlc } from '../src/hlc.ts';
import { readUnknownFieldsForRoundTrip } from '../src/unknown-fields.ts';
import { ensureConflictTable, saveConflictRecord } from '../repository/conflict-resolver.ts';
import { quarantineChange, replayQuarantinedChanges, retryQuarantinedChange } from '../repository/quarantine.ts';
import { resetV5HeadCommitMemoryForTests } from '../repository/v5-head-commit.ts';
import { insertV5ChangeLogBinding, insertV5RuntimeOp, updateV5RuntimeSeqAndHlc } from '../repository/v5-runtime-bridge.ts';
import { retryAllQuarantine, retryQuarantine } from '../src/quarantine-commands.ts';
import { decodeV5Json, encodeV5Json, MAX_V5_PACK_PLAINTEXT_BYTES, type V5RuntimeOperation } from '../src/sync/blob-sync.ts';
import { opCanonicalHashV5 } from '../src/sync/push-pipeline.ts';
import { MemoryStorage } from '../../sync-providers/tests/memory_storage.ts'; // boundary-allow cross-plugin-impl: bridge integration tests use shared MemoryStorage fake
import { FtpStorage, FTP_RANGE_MAX_OBJECT_BYTES } from '../../sync-providers/src/ftp.ts'; // boundary-allow cross-plugin-impl: bridge integration tests exercise real FtpStorage adapter
import { spawnFakeFtp } from '../../sync-providers/tests/fake_ftp.ts'; // boundary-allow cross-plugin-impl: bridge integration tests run against local fake FTP server
import { SqliteSyncStateStore } from '../../sync-support/src/state.ts'; // boundary-allow cross-plugin-impl: exercises the restore finalizer’s device rotation
import { decodeShardedIndex } from '../../sync-providers/api.ts';
import { openTestDatabase, type TestDatabase } from './test-db.ts';

class RangeStorage extends MemoryStorage {
  ranges: Array<{ key: string; offset: number; length: number }> = [];
  failHead = false;
  failPack = false;
  override async put(key: string, bytes: Uint8Array): Promise<void> {
    if (this.failHead && key.includes('/heads/')) { this.failHead = false; throw new Error('network interrupted'); }
    if (this.failPack && key.endsWith('.pack')) { this.failPack = false; throw new Error('network interrupted'); }
    return super.put(key, bytes);
  }
  override async getRange(key: string, offset: number, length: number): Promise<Uint8Array> {
    this.ranges.push({ key, offset, length });
    const bytes = this.bytes(key);
    if (!bytes) throw new Error(`Missing range: ${key}`);
    return bytes.subarray(offset, offset + length);
  }
}
const opened: TestDatabase[] = [];
const directories: string[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.raw.close(); for (const path of directories.splice(0)) rmSync(path, { recursive: true }); });
function diskPath(name: string): string {
  const scratch = join(process.cwd(), '.oc-runs');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'bridge-test-')); directories.push(dir); return join(dir, name);
}
function close(db: TestDatabase): void { opened.splice(opened.indexOf(db), 1); db.raw.close(); }
function reopen(path: string): TestDatabase { const db = openTestDatabase(path); opened.push(db); return db; }
function database(version = 2, path = ':memory:'): TestDatabase {
  const db = reopen(path);
  for (const table of ['notes', 'chat_v2_sessions', 'mistakes', 'plugin_cards']) {
    db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,title TEXT DEFAULT 'default'${version === 2 ? ',future TEXT' : ''})`);
  }
  return db;
}
function setup() {
  const storage = new RangeStorage();
  const secrets = { kCid: randomBytes(32), masterKeys: new Map([[0, randomBytes(32)]]) };
  let time = 1000;
  function device(deviceId: string, version = 2) {
    const db = database(version);
    const options = { deviceId, repoId: 'repo', stateDb: db, databases: new Map([['vfs', db], ['chat_v2', db], ['mistakes', db]]), storage, secrets, now: () => time };
    return { db, options, sync: new SyncV5RuntimeCoordinator(options) };
  }
  return { storage, secrets, device, advance: (value: number) => { time = value; } };
}
function change(id = 'r', data: EngineChange['data'] = { title: 'hello' }, database_name = 'vfs', table_name = 'notes', operation: EngineChange['operation'] = 'Insert'): EngineChange {
  return { table_name, record_id: id, operation, data, database_name, changed_at: 'legacy timestamp replaced' };
}
function settings(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store = {
    get: (key: string) => values.get(key) ?? null,
    getSecret: (key: string) => values.get(key) ?? null,
    save: (key: string, value: string) => { values.set(key, value); },
    saveSecret: (key: string, value: string) => { values.set(key, value); },
    listByPrefix: (prefix: string) => [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
  } as unknown as PairingSettings;
  return { values, store };
}
function productionContext(f: ReturnType<typeof setup>, db: TestDatabase, stateDb: TestDatabase, path: string): SyncContext {
  const databases = new Map([['vfs', db], ['sync_state', stateDb], ...['llm_usage', 'chat_v2', 'mistakes'].map(name => [name, reopen(`${path}.${name}`)] as const)]);
  const root = JSON.stringify({ repoId: 'repo', kCid: Buffer.from(f.secrets.kCid).toString('hex'),
    masterKeys: [...f.secrets.masterKeys].map(([epoch, key]) => [epoch, Buffer.from(key).toString('hex')]), contentEpoch: 0 });
  return {
    vfsDatabase: { isInMaintenanceMode: () => false },
    backup: { hydrateCloudConfig: vi.fn(), syncCommandPorts: () => ({ limiter: { tryAcquire: () => ({ release: vi.fn() }) }, saveSyncAudit: vi.fn(), loadHydratedCloudConfig: async () => ({ provider: 's3' }) }) },
    paths: { deviceId: async () => 'production' }, reflect: { get: (name: string) => name === 'settings' ? settings({ 'cloud_sync.v5_root': root }).store : undefined },
    syncProvider: { createStorage: async () => f.storage, setCancelToken: vi.fn(), clearCancelToken: vi.fn(), isSyncCancelled: () => false },
    storage: { locations: { activeDir: dirname(path) }, database: (name: string) => databases.get(name),
      pathOf: (name: string) => name === 'vfs' ? path : `${path}.${name}`, openFile: (file: string) => reopen(file), close },
    sync: { markSyncedWithTimestamp: (target: TestDatabase, ids: number[]) => { for (const id of ids) target.run('UPDATE __change_log SET sync_version=1 WHERE id=?', [id]); } },
    logger: () => ({ warn: vi.fn() }),
  } as unknown as SyncContext;
}
function localLogs(db: TestDatabase): void {
  db.exec(`CREATE TABLE __change_log(id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,operation TEXT,changed_at TEXT,sync_version INTEGER);
    CREATE TRIGGER local_insert AFTER INSERT ON notes BEGIN
      INSERT INTO __change_log(table_name,record_id,operation,changed_at,sync_version) VALUES('notes',NEW.id,'INSERT','2026-01-01',0);
    END;
    CREATE TRIGGER local_update AFTER UPDATE ON notes BEGIN
      INSERT INTO __change_log(table_name,record_id,operation,changed_at,sync_version) VALUES('notes',NEW.id,'UPDATE','2026-01-01',0);
    END;`);
}
const productionPorts = { tombstones: {}, workspaceCoordinator: null } as LocalSyncCommandPorts;

describe('Sync V5 production SQLite/Host bridge', () => {
  it('retains the remote V5 delete clock on legacy trigger echoes and their dependent rows', async () => {
    const f = setup(), writer = f.device('writer'), reader = f.device('reader');
    f.advance(Date.parse('2026-01-01T00:00:00Z'));
    await writer.sync.publishChangesToV5Cloud([change('parent')]);
    await reader.sync.pullAndApplyFromV5Cloud();
    reader.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE child(id TEXT PRIMARY KEY, parent TEXT REFERENCES notes(id) ON DELETE CASCADE);
      INSERT INTO child VALUES('child','parent');
      CREATE TABLE __change_log(id INTEGER PRIMARY KEY AUTOINCREMENT,table_name TEXT,record_id TEXT,
        operation TEXT,changed_at TEXT DEFAULT '2027-05-05 10:20:09',sync_version INTEGER DEFAULT 0);
      CREATE TRIGGER parent_removed AFTER DELETE ON notes BEGIN
        INSERT INTO __change_log(table_name,record_id,operation) VALUES ('notes',OLD.id,'DELETE'); END;
      CREATE TRIGGER child_removed AFTER DELETE ON child BEGIN
        INSERT INTO __change_log(table_name,record_id,operation) VALUES ('child',OLD.id,'DELETE'); END;
    `);
    f.advance(Date.parse('2026-01-02T00:00:00Z'));
    await writer.sync.publishChangesToV5Cloud([change('parent', null, 'vfs', 'notes', 'Delete')]);
    f.advance(Date.parse('2026-01-04T00:00:00Z'));
    await reader.sync.pullAndApplyFromV5Cloud();
    const clock = reader.db.pluck("SELECT floor_deleted_hlc FROM __sync_row_meta WHERE table_name='notes' AND record_id='parent'");
    expect(clock).toBeTruthy();
    expect(reader.db.all("SELECT record_id,changed_at FROM __change_log WHERE operation='DELETE' AND sync_version>0 ORDER BY id"))
      .toEqual([{ record_id: 'child', changed_at: clock }, { record_id: 'parent', changed_at: clock }]);
    expect(reader.db.all('SELECT record_id,source_device_id,source_seq FROM __sync_delete_versions ORDER BY record_id')).toEqual([
      { record_id: 'child', source_device_id: 'writer', source_seq: 2 },
      { record_id: 'parent', source_device_id: 'writer', source_seq: 2 },
    ]);
  });

  it('pulls a legacy composite payload, quarantines an ambiguous delete, and applies the next row', async () => {
    const f = setup(), a = f.device('legacy'), b = f.device('upgraded');
    for (const { db } of [a, b]) {
      db.exec(`CREATE TABLE chat_v2_session_mistakes (
        session_id TEXT NOT NULL, mistake_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, mistake_id))`);
    }
    await a.sync.publishChangesToV5Cloud([
      change('s:chapter:2', { session_id: 's', mistake_id: 'chapter:2', created_at: '2026-01-01' }, 'chat_v2', 'chat_v2_session_mistakes'),
      change('s:chapter:2', null, 'chat_v2', 'chat_v2_session_mistakes', 'Delete'),
      change('unrelated', { title: 'still applied' }, 'chat_v2', 'chat_v2_sessions'),
    ]);
    await expect(b.sync.pullAndApplyFromV5Cloud()).resolves.toMatchObject({ downloadedEntries: 3 });
    expect(b.db.all('SELECT session_id, mistake_id FROM chat_v2_session_mistakes'))
      .toEqual([{ session_id: 's', mistake_id: 'chapter:2' }]);
    expect(b.db.get("SELECT title FROM chat_v2_sessions WHERE id = 'unrelated'")).toEqual({ title: 'still applied' });
    expect(b.db.pluck("SELECT count(*) FROM __sync_applied_ops WHERE materialization_state = 'quarantined'")).toBe(1);
    expect(b.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(1);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(3);
    await expect(b.sync.pullAndApplyFromV5Cloud()).resolves.toMatchObject({ downloadedEntries: 0 });
  });

  it.each([
    ['chat_v2', 'chat_v2_session_mistakes', 'created_at'],
    ['mistakes', 'review_session_mistakes', 'added_at'],
  ])('quarantines stale candidates for the opaque local delete in %s', async (database, table, timestamp) => {
    const f = setup(), sender = f.device('older-peer'), receiver = f.device('upgraded');
    for (const { db } of [sender, receiver]) db.exec(`CREATE TABLE ${table} (
      session_id TEXT NOT NULL, mistake_id TEXT NOT NULL, ${timestamp} TEXT NOT NULL,
      PRIMARY KEY (session_id, mistake_id))`);
    localLogs(receiver.db);
    receiver.db.run("INSERT INTO __change_log VALUES (1, ?1, 'course:week:42', 'DELETE', '2026-01-03T00:00:00Z', 0)", [table]);
    f.advance(Date.parse('2026-01-01T00:00:00Z'));
    await sender.sync.publishChangesToV5Cloud([
      change(String.raw`["course\u003aweek","42"]`, { session_id: 'course:week', mistake_id: '42', [timestamp]: '2026-01-01' }, database, table),
      change(String.raw`["course","week\u003a42"]`, { session_id: 'course', mistake_id: 'week:42', [timestamp]: '2026-01-01' }, database, table),
    ]);

    await expect(receiver.sync.pullAndApplyFromV5Cloud()).resolves.toEqual({ applied: 0, downloadedEntries: 2 });
    expect(receiver.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(receiver.db.pluck("SELECT COUNT(*) FROM __sync_applied_ops WHERE materialization_state = 'quarantined'")).toBe(2);
    expect(receiver.db.pluck('SELECT COUNT(*) FROM __sync_quarantine_records')).toBe(2);
    await expect(receiver.sync.pullAndApplyFromV5Cloud()).resolves.toEqual({ applied: 0, downloadedEntries: 0 });

    f.advance(Date.parse('2026-01-04T00:00:00Z'));
    await sender.sync.publishChangesToV5Cloud([
      change(String.raw`["course","week\u003a42"]`, { session_id: 'course', mistake_id: 'week:42', [timestamp]: '2026-01-04' }, database, table),
    ]);
    await expect(receiver.sync.pullAndApplyFromV5Cloud()).resolves.toEqual({ applied: 1, downloadedEntries: 1 });
    expect(receiver.db.all(`SELECT session_id, mistake_id FROM ${table}`)).toEqual([{ session_id: 'course', mistake_id: 'week:42' }]);
    expect(receiver.db.pluck("SELECT COUNT(*) FROM __sync_applied_ops WHERE materialization_state = 'materialized'")).toBe(1);
  });

  it.each(['2026-01-02', '2026-01-04'])('uses the source journal time behind the opaque delete even with a %s HLC', async clockDate => {
    const f = setup(), sender = f.device('sender'), receiver = f.device('receiver');
    const table = 'chat_v2_session_mistakes';
    const database = 'chat_v2';
    const push = new SyncV5RuntimeCoordinator({ ...sender.options, databases: new Map([[database, sender.db]]) });
    for (const { db } of [sender, receiver]) {
      db.exec(`CREATE TABLE ${table} (session_id TEXT NOT NULL, mistake_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, mistake_id))`);
      localLogs(db);
    }
    const journalTime = '2026-01-01T00:00:00Z';
    receiver.db.run("INSERT INTO __change_log VALUES (1,?1,'course:week:42','DELETE','2026-01-03T00:00:00Z',0)", [table]);
    f.advance(Date.parse(`${clockDate}T00:00:00Z`));
    await push.publishChangesToV5Cloud([change('advance-clock', { title: 'clock' }, database, 'chat_v2_sessions')]);
    await receiver.sync.pullAndApplyFromV5Cloud();

    const keys = [
      [String.raw`["course\u003aweek","42"]`, 'course:week', '42'],
      [String.raw`["course","week\u003a42"]`, 'course', 'week:42'],
    ] as const;
    const inputs = keys.map(([id, session, mistake], index) => {
      const logId = index + 1;
      sender.db.run(`INSERT INTO ${table} VALUES (?1,?2,?3)`, [session, mistake, journalTime]);
      sender.db.run("INSERT INTO __change_log VALUES (?1,?2,?3,'INSERT',?4,0)", [logId, table, id, journalTime]);
      return { ...change(id, { session_id: session, mistake_id: mistake, created_at: journalTime }, database, table),
        changed_at: journalTime, change_log_id: logId };
    });
    f.advance(Date.parse('2026-01-04T00:00:00Z'));
    const preCapture = clockDate === '2026-01-02';
    if (preCapture) push.captureUnboundLocalChangeLogs(table);
    expect(await push.publishChangesToV5Cloud(preCapture ? [] : inputs)).toEqual({ published: 2 });
    expect(await receiver.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 2 });
    expect(receiver.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(receiver.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(2);
    expect(await receiver.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });

    const newerTime = '2026-01-05T00:00:00Z';
    f.advance(Date.parse(newerTime));
    const edit = inputs[0]!;
    sender.db.run(`UPDATE ${table} SET created_at=?1 WHERE session_id='course:week'`, [newerTime]);
    sender.db.run("INSERT INTO __change_log VALUES (3,?1,?2,'UPDATE',?3,0)", [table, edit.record_id, newerTime]);
    await push.publishChangesToV5Cloud([{
      ...edit, operation: 'Update', data: { session_id: 'course:week', mistake_id: '42', created_at: newerTime },
      change_log_id: 3, changed_at: newerTime,
    }]);
    expect(await receiver.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(receiver.db.all(`SELECT session_id, mistake_id FROM ${table}`)).toEqual([{ session_id: 'course:week', mistake_id: '42' }]);
  });

  it.each(['v2 journal', 'legacy binding', 'trimmed journal'] as const)(
    'backfills pre-upgrade outbox source times from the %s before uploading', async source => {
      const f = setup(), receiver = f.device('receiver');
      const sender = database(2, diskPath('sender.db'));
      const state = reopen(diskPath('state.db'));
      const table = 'chat_v2_session_mistakes';
      const stateOptions = { deviceId: 'sender', repoId: 'repo', stateDb: state, databases: new Map([['chat_v2', sender]]),
        storage: f.storage, secrets: f.secrets, now: () => Date.parse('2026-01-04T00:00:00Z') };
      state.exec('CREATE TABLE __sync_v5_runtime_state(repo TEXT, device TEXT, incarnation TEXT, seq TEXT, hlc TEXT, PRIMARY KEY(repo,device))');
      const original = new SyncV5RuntimeCoordinator(stateOptions);
      const bindingTable = source === 'legacy binding' ? '__sync_v5_change_log_bindings' : '__sync_v5_change_log_bindings_v2';
      if (source === 'legacy binding') {
        state.exec(`CREATE TABLE ${bindingTable}(repo TEXT,device TEXT,database_name TEXT,change_log_id TEXT,incarnation TEXT,seq TEXT)`);
      }
      for (const db of [sender, receiver.db]) {
        localLogs(db);
        db.exec(`CREATE TABLE ${table} (session_id TEXT, mistake_id TEXT, created_at TEXT, PRIMARY KEY(session_id,mistake_id))`);
      }
      receiver.db.run("INSERT INTO __change_log VALUES (1,?1,'course:week:42','DELETE','2026-01-03T00:00:00Z',0)", [table]);
      const sourceTime = '2026-01-01T00:00:00Z';
      const captureTime = Date.parse('2026-01-04T00:00:00Z');
      const keys = [
        [String.raw`["course\u003aweek","42"]`, 'course:week', '42'],
        [String.raw`["course","week\u003a42"]`, 'course', 'week:42'],
      ] as const;
      for (const [i, [id, sessionId, mistakeId]] of keys.entries()) {
        const logId = i + 1;
        const hlc = new Hlc(BigInt(captureTime), i).toString();
        const data = { session_id: sessionId, mistake_id: mistakeId, created_at: sourceTime };
        const op: V5RuntimeOperation = {
          deviceId: 'sender', incarnationId: original.incarnationId, seq: BigInt(logId),
          change: serializeSyncChange({ ...change(id, data, 'chat_v2', table), changed_at: hlc,
            change_log_id: logId, source_device_id: 'sender', source_seq: logId }),
          versions: Object.fromEntries(Object.keys(data).map(column => [column, { hlc, dev: 'sender', seq: BigInt(logId) }])),
        };
        sender.run(`INSERT INTO ${table} VALUES(?,?,?)`, [sessionId, mistakeId, sourceTime]);
        sender.run("INSERT INTO __change_log VALUES (?1,?2,?3,'INSERT',?4,0)", [logId, table, id, sourceTime]);
        insertV5RuntimeOp(state, 'repo', 'sender', op.incarnationId, String(logId), encodeV5Json(op));
        if (source === 'legacy binding') {
          state.run(`INSERT INTO ${bindingTable} VALUES('repo','sender','chat_v2',?,?,?)`, [String(logId), op.incarnationId, String(logId)]);
        } else {
          state.run(`INSERT INTO ${bindingTable} (repo,device,database_name,change_log_id,table_name,record_id,operation,incarnation,seq)
            VALUES('repo','sender','chat_v2',?,?,?,'Insert',?,?)`,
            [String(logId), table, id, op.incarnationId, String(logId)]);
        }
        state.run('UPDATE __sync_v5_runtime_state SET seq=?,hlc=?', [String(logId), hlc]);
      }
      const push = new SyncV5RuntimeCoordinator(stateOptions);
      push.captureUnboundLocalChangeLogs(table);
      expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE local_captured=1 AND published=0')).toBe(2);
      if (source === 'trimmed journal') sender.run('DELETE FROM __change_log');
      const outbox = () => state.all<{ payload: string }>('SELECT payload FROM __sync_v5_runtime_ops ORDER BY seq')
        .map(({ payload }) => decodeV5Json<V5RuntimeOperation>(payload));
      expect(outbox().map(op => op.sourceChangedAt)).toEqual([undefined, undefined]);
      f.advance(captureTime);
      const put = f.storage.put.bind(f.storage);
      f.storage.put = async (key, bytes) => {
        if (key.endsWith('.pack')) expect(outbox().map(op => op.sourceChangedAt)).toEqual([sourceTime, sourceTime]);
        await put(key, bytes);
      };

      expect(await push.publishChangesToV5Cloud([])).toEqual({ published: 2 });
      expect(await receiver.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 2 });
      expect(receiver.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
      expect(receiver.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(2);
      expect(sender.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(0);
      for (const op of outbox()) {
        expect(sender.pluck('SELECT hex(op_hash) FROM __sync_applied_ops WHERE source_seq=?', [op.seq]))
          .toBe(Buffer.from(opCanonicalHashV5({ ...op, seq: BigInt(op.seq) }, parseSyncChange(op.change))).toString('hex').toUpperCase());
      }
    },
  );

  it('rewrites a 4 MiB minus one byte relation and converges while honoring an opaque legacy deletion', async () => {
    const f = setup(), sender = f.device('sender'), peer = f.device('peer');
    const preUpgradeReader = f.device('reader-pre');
    const postUpgradeReader = f.device('reader-post');
    const editor = f.device('editor');
    const table = 'chat_v2_session_mistakes';
    const id = String.raw`["course\u003aweek","42"]`;
    const sourceTime = '2026-01-01T00:00:00Z';
    const sourceHlc = new Hlc(BigInt(Date.parse(sourceTime)), 0).toString();
    const captureTime = Date.parse('2026-01-04T00:00:00Z');
    const captureHlc = new Hlc(BigInt(captureTime), 1).toString();
    f.advance(captureTime);
    for (const { db } of [sender, peer, preUpgradeReader, postUpgradeReader, editor]) {
      localLogs(db);
      db.exec(`CREATE TABLE ${table} (
        session_id TEXT, mistake_id TEXT, created_at TEXT, relation_type TEXT, PRIMARY KEY(session_id,mistake_id))`);
    }
    peer.db.run("INSERT INTO __change_log VALUES (1,?,'course:week:42','DELETE','2026-01-03T00:00:00Z',0)", [table]);

    const data = { session_id: 'course:week', mistake_id: '42', created_at: sourceTime, relation_type: '' };
    const input = {
      ...change(id, data, 'chat_v2', table), changed_at: captureHlc, change_log_id: 1, source_device_id: 'sender', source_seq: 1n,
    };
    const legacy: V5RuntimeOperation = {
      deviceId: 'sender', incarnationId: sender.sync.incarnationId, seq: 1n, change: serializeSyncChange(input),
      versions: { relation_type: { hlc: captureHlc, dev: 'sender' }, created_at: { hlc: sourceHlc, dev: 'sender' } },
    };
    const size = MAX_V5_PACK_PLAINTEXT_BYTES - 1;
    data.relation_type = 'x'.repeat(size - Buffer.byteLength(encodeV5Json(legacy)));
    legacy.change = serializeSyncChange(input);
    const payload = encodeV5Json(legacy);
    expect(Buffer.byteLength(payload)).toBe(4_194_303);

    sender.db.run(`INSERT INTO ${table} VALUES(?,?,?,?)`, Object.values(data));
    sender.db.run("INSERT INTO __change_log VALUES(1,?,?,'INSERT',?,0)", [table, id, sourceTime]);
    insertV5RuntimeOp(sender.db, 'repo', 'sender', legacy.incarnationId, '1', payload);
    insertV5ChangeLogBinding(sender.db, 'repo', 'sender', 'chat_v2', '1', table, id, 'Insert', legacy.incarnationId, '1');
    updateV5RuntimeSeqAndHlc(sender.db, '1', captureHlc, 'repo', 'sender');
    sender.sync.captureUnboundLocalChangeLogs(table);
    expect(sender.db.pluck('SELECT local_captured FROM __sync_v5_runtime_ops')).toBe(1);

    expect(await sender.sync.publishChangesToV5Cloud([])).toEqual({ published: 1 });
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 1 });
    expect(peer.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(peer.db.pluck('SELECT materialization_state FROM __sync_applied_ops')).toBe('quarantined');
    const downloaded = peer.db.pluck<string>('SELECT payload FROM __sync_quarantine_records')!;
    expect(Buffer.byteLength(downloaded)).toBe(size);
    expect(downloaded).toBe(sender.db.pluck('SELECT payload FROM __sync_v5_runtime_ops'));
    const op = decodeV5Json<V5RuntimeOperation>(downloaded);
    expect(op.sourceChangedAt).toBeUndefined();
    expect(parseSyncChange(op.change).changed_at).toBe(sourceHlc);
    expect(op.versions.relation_type?.hlc).toBe(captureHlc);
    expect(op.versions.created_at?.hlc).toBe(sourceHlc);
    expect(sender.db.pluck('SELECT hex(op_hash) FROM __sync_applied_ops'))
      .toBe(peer.db.pluck('SELECT hex(op_hash) FROM __sync_applied_ops'));

    expect(await preUpgradeReader.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(await postUpgradeReader.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    const replicas = [sender, preUpgradeReader, postUpgradeReader];
    for (const { db } of replicas) {
      expect(db.pluck(`SELECT col_hlc FROM __sync_v5_column_versions
        WHERE table_name=? AND col_name='relation_type'`, [table])).toBe(captureHlc);
      expect(decodeV5Json<V5RuntimeOperation['versions']>(db.pluck<string>(
        'SELECT col_versions_json FROM __sync_row_meta WHERE table_name=?', [table])!).relation_type)
        .toEqual(op.versions.relation_type);
    }

    f.advance(Date.parse('2026-01-02T00:00:00Z'));
    expect(await editor.sync.publishChangesToV5Cloud([change(id, { ...data, relation_type: 'edited-jan2' },
      'chat_v2', table, 'Update')])).toEqual({ published: 1 });
    for (const replica of replicas) {
      expect(await replica.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(replica.db.pluck(`SELECT relation_type FROM ${table}`)).toBe(data.relation_type);
    }

    f.advance(Date.parse('2026-01-05T00:00:00Z'));
    expect(await editor.sync.publishChangesToV5Cloud([change(id, { ...data, relation_type: 'edited-jan5' },
      'chat_v2', table, 'Update')])).toEqual({ published: 1 });
    for (const replica of replicas) {
      expect(await replica.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(replica.db.pluck(`SELECT relation_type FROM ${table}`)).toBe('edited-jan5');
    }
  });

  it.each([false, true])('holds a conflicted legacy relation before capture and outbox publication (already queued: %s)', async queued => {
    const f = setup(), sender = f.device('sender'), peer = f.device('peer');
    const table = 'chat_v2_session_mistakes';
    const id = String.raw`["course\u003aweek","42"]`;
    const legacyId = 'course:week:42';
    for (const { db } of [sender, peer]) db.exec(`CREATE TABLE ${table} (
      session_id TEXT NOT NULL, mistake_id TEXT NOT NULL, relation_type TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT, PRIMARY KEY(session_id,mistake_id))`);
    const push = new SyncV5RuntimeCoordinator({ ...sender.options, databases: new Map([['chat_v2', sender.db]]) });
    localLogs(sender.db);
    const time = '2026-01-02T00:00:00Z';
    const row = { session_id: 'course:week', mistake_id: '42', relation_type: 'bridge', created_at: '2026-01-01', updated_at: time };
    sender.db.run(`INSERT INTO ${table} VALUES ('course:week','42','bridge','2026-01-01',?1)`, [time]);
    sender.db.run("INSERT INTO __change_log VALUES (1,?1,?2,'UPDATE',?3,0)", [table, legacyId, time]);
    if (queued) {
      f.storage.failPack = true;
      await expect(push.publishChangesToV5Cloud([{ ...change(id, row, 'chat_v2', table, 'Update'), change_log_id: 1 }]))
        .rejects.toThrow('network interrupted');
    }
    sender.db.run(`INSERT INTO ${table} VALUES ('course','week:42','primary','2026-01-01',NULL)`);

    for (const side of ['Local', 'Cloud'] as const) {
      saveConflictRecord(sender.db, { table_name: table, record_id: queued ? legacyId : id, side,
        data: side === 'Local' ? row : { ...row, relation_type: 'primary' } });
    }
    await push.pullAndApplyFromV5Cloud();
    expect(sender.db.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE published=0')).toBe(queued ? 1 : 0);
    await expect(push.publishChangesToV5Cloud([])).resolves.toEqual({ published: 0 });
    await expect(peer.sync.pullAndApplyFromV5Cloud()).resolves.toEqual({ applied: 0, downloadedEntries: 0 });
    expect(peer.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(0);
    expect(sender.db.pluck('SELECT sync_version FROM __change_log WHERE id=1')).toBe(0);
    expect(sender.db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);

    sender.db.run("UPDATE __sync_conflicts SET resolved_at=?1, resolution='keep_local'", [time]);
    await push.pullAndApplyFromV5Cloud();
    await expect(push.publishChangesToV5Cloud([])).resolves.toEqual({ published: 0 });
    sender.db.run(`DELETE FROM ${table} WHERE session_id='course'`);
    await push.pullAndApplyFromV5Cloud();
    await expect(push.publishChangesToV5Cloud([])).resolves.toEqual({ published: 1 });
    await expect(peer.sync.pullAndApplyFromV5Cloud()).resolves.toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.all(`SELECT session_id, mistake_id, relation_type FROM ${table}`))
      .toEqual([{ session_id: 'course:week', mistake_id: '42', relation_type: 'bridge' }]);
  });

  it('keeps the v0.20.17 session-tag deletion floor when an older V5 update uses an array ID', async () => {
    const f = setup();
    const devices = [f.device('newer'), f.device('older'), f.device('receiver')] as const;
    const [newer, older, receiver] = devices;
    for (const { db } of devices) {
      db.exec(`CREATE TABLE chat_v2_session_tags (
        session_id TEXT NOT NULL, tag TEXT NOT NULL, tag_type TEXT NOT NULL,
        PRIMARY KEY (session_id, tag))`);
    }
    const table = 'chat_v2_session_tags';
    const tagId = '{"session_id":"s","tag":"exam"}';
    const data = { session_id: 's', tag: 'exam', tag_type: 'manual' };
    await newer.sync.publishChangesToV5Cloud([change('s:exam', { ...data, annotation: 'deleted' }, 'chat_v2', table)]);
    await receiver.sync.pullAndApplyFromV5Cloud();
    expect(readUnknownFieldsForRoundTrip(receiver.db, table, tagId).values).toEqual({ annotation: 'deleted' });
    receiver.db.run(`INSERT INTO __sync_unknown_fields (table_name,record_id,fields_json,updated_at)
      VALUES (?1,'s:exam','{"legacy_annotation":"deleted"}','000000000001000-00000')`, [table]);

    f.advance(3000);
    await newer.sync.publishChangesToV5Cloud([change('{"session_id":"s","tag_name":"exam"}', null, 'chat_v2', table, 'Delete')]);
    await receiver.sync.pullAndApplyFromV5Cloud();
    expect(receiver.db.pluck('SELECT count(*) FROM __sync_unknown_fields')).toBe(0);
    f.advance(2000);
    await older.sync.publishChangesToV5Cloud([
      change(tagId, data, 'chat_v2', table),
      change('["s","exam"]', data, 'chat_v2', table),
    ]);
    await receiver.sync.pullAndApplyFromV5Cloud();

    expect(receiver.db.pluck('SELECT count(*) FROM chat_v2_session_tags')).toBe(0);
    expect(receiver.db.all('SELECT record_id FROM __sync_row_meta WHERE table_name = ?1', [table]))
      .toEqual([{ record_id: tagId }]);
    f.advance(4000);
    await newer.sync.publishChangesToV5Cloud([change(tagId, { ...data, tag_type: 'auto' }, 'chat_v2', table)]);
    await receiver.sync.pullAndApplyFromV5Cloud();
    expect(receiver.db.pluck(`SELECT tag_type FROM ${table}`)).toBe('auto');
    expect(readUnknownFieldsForRoundTrip(receiver.db, table, tagId).values).toEqual({});
  });

  it('keeps the journal pending when a quarantine retry opens a conflict during pack upload', async () => {
    const f = setup(), peer = f.device('peer');
    const path = diskPath('conflict.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    const ctx = productionContext(f, db, state, path);
    localLogs(db);
    const headPrefix = 'sync-v5/repo/heads/production_';
    quarantineChange(db, { ...change('r', { title: 'cloud' }), source_device_id: 'cloud' }, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes (id,title) VALUES ('r','local')");
    const put = f.storage.put.bind(f.storage);
    let openedConflict = false;
    f.storage.put = async (key, bytes) => {
      if (!openedConflict && key.endsWith('.pack')) {
        openedConflict = true;
        expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(true);
      }
      return put(key, bytes);
    };
    expect((await runSyncV5(ctx, productionPorts, 'upload')).changes_uploaded).toBe(0);
    expect(openedConflict).toBe(true);
    expect(db.pluck("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE published=0')).toBe(1);
    expect(f.storage.keys().filter(key => key.startsWith(headPrefix))).toEqual([]);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBeUndefined();

    db.run("UPDATE __sync_conflicts SET resolved_at='2026-01-02',resolution='keep_local'");
    expect((await runSyncV5(ctx, productionPorts, 'upload')).changes_uploaded).toBe(1);
    expect(db.pluck<number>("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBeGreaterThan(0);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('local');
  });

  it.each(['single', 'batch'] as const)('holds %s quarantine retry until the V5 head and journal commit', async retry => {
    const f = setup(), peer = f.device('peer');
    const path = diskPath('conflict.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    const ctx = productionContext(f, db, state, path);
    const retryPath = diskPath('alternate.db');
    symlinkSync(path, retryPath);
    const retryStorage = { ...ctx.storage, pathOf: (name: Parameters<typeof ctx.storage.pathOf>[0]) =>
      name === 'vfs' ? retryPath : ctx.storage.pathOf(name) };
    localLogs(db);
    quarantineChange(db, { ...change('r', { title: 'cloud' }), source_device_id: 'cloud' }, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes (id,title) VALUES ('r','bridge')");

    const put = f.storage.put.bind(f.storage);
    let retrying: Promise<unknown> | undefined;
    let retryFinished = false;
    f.storage.put = async (key, bytes) => {
      if (!key.startsWith('sync-v5/repo/heads/production_')) return put(key, bytes);
      const separateHandle = reopen(retryPath);
      try {
        expect(retryQuarantinedChange(separateHandle, quarantineId, null, 'production')).toBe(false);
        expect(replayQuarantinedChanges(db, null, 5, 'production')).toBe(0);
      } finally { close(separateHandle); }
      retrying = (retry === 'single'
        ? retryQuarantine(retryStorage, ctx.paths, 'vfs', quarantineId)
        : retryAllQuarantine(retryStorage, ctx.paths)).then(result => {
        retryFinished = true;
        expect(db.pluck<number>("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBeGreaterThan(0);
        expect(state.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(1);
        return result;
      });
      await put(key, bytes);
      expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
      expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(1);
      expect(db.pluck("SELECT count(*) FROM sqlite_master WHERE name='__sync_conflicts'")).toBe(0);
      expect(retryFinished).toBe(false);
    };
    expect((await runSyncV5(ctx, productionPorts, 'upload')).changes_uploaded).toBe(1);
    expect(await retrying).toEqual(retry === 'single' ? true : { success: 1, failed: 0, errors: [] });
    expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    expect(db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
  });

  it('keeps an in-memory legacy composite quarantine pending through head commit', async () => {
    const f = setup(), sender = f.device('sender');
    const table = 'chat_v2_session_mistakes';
    sender.db.exec(`CREATE TABLE ${table} (session_id TEXT, mistake_id TEXT, created_at TEXT, PRIMARY KEY(session_id,mistake_id))`);
    const row = { session_id: 'course', mistake_id: 'week:42', created_at: '2026-01-01' };
    const input = change(String.raw`["course","week\u003a42"]`, row, 'chat_v2', table);
    quarantineChange(sender.db, { ...input, record_id: 'course:week:42', source_device_id: 'cloud' }, new Error('deferred'));
    const quarantineId = sender.db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    const put = f.storage.put.bind(f.storage);
    f.storage.put = async (key, bytes) => {
      if (key.includes('/heads/')) {
        expect(retryQuarantinedChange(sender.db, quarantineId, null, 'sender')).toBe(false);
        expect(sender.db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(1);
      }
      return put(key, bytes);
    };
    expect(await sender.sync.publishChangesToV5Cloud([input])).toEqual({ published: 1 });
    expect(sender.db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(1);
  });

  it('defers a resource quarantine that would open a conflict on a note in the active head', async () => {
    const f = setup(), sender = f.device('sender');
    sender.db.exec('CREATE TABLE resources(id TEXT PRIMARY KEY, data TEXT); ALTER TABLE notes ADD COLUMN resource_id TEXT');
    const resource = change('body', { data: 'cloud' }, 'vfs', 'resources');
    quarantineChange(sender.db, { ...resource, source_device_id: 'cloud' }, new Error('deferred'));
    sender.db.run("INSERT INTO resources VALUES('body','local')");
    sender.db.run("INSERT INTO notes(id,title,resource_id) VALUES('r','bridge','body')");
    const quarantineId = sender.db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    const put = f.storage.put.bind(f.storage);
    f.storage.put = async (key, bytes) => {
      if (key.includes('/heads/')) expect(retryQuarantinedChange(sender.db, quarantineId, null, 'sender')).toBe(false);
      return put(key, bytes);
    };
    expect(await sender.sync.publishChangesToV5Cloud([change('r', { title: 'bridge', resource_id: 'body' })]))
      .toEqual({ published: 1 });
    expect(retryQuarantinedChange(sender.db, quarantineId, null, 'sender')).toBe(true);
    expect(sender.db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  });

  it.each([true, false])('confirms a lost V5 head ACK without reopening conflicts (probe available: %s)', async canProbe => {
    const f = setup();
    const path = diskPath('conflict.db'), statePath = diskPath('state.db');
    let db = database(2, path), state = reopen(statePath);
    let ctx = productionContext(f, db, state, path);
    localLogs(db);
    const remote = { ...change('r', { title: 'cloud' }), changed_at: '2026-01-02', source_device_id: 'cloud' };
    quarantineChange(db, remote, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");
    const importPath = diskPath('import.json');
    writeSyncExportData(importPath, {
      manifest: createManifest('cloud', {}),
      pending_changes: [{ ...remote, source_seq: 2n }],
      exported_at: remote.changed_at,
    });
    const saveSnapshots = () => {
      for (const [side, title] of [['Local', 'bridge'], ['Cloud', 'cloud']] as const) {
        expect(() => saveConflictRecord(db, { table_name: 'notes', record_id: 'r', side, data: { title } }))
          .toThrow('V5 head publication is unconfirmed');
      }
    };
    const startImport = () => importSyncData(ctx.storage, ctx.paths, importPath, 'use_cloud');
    const put = f.storage.put.bind(f.storage);
    const get = f.storage.get.bind(f.storage);
    let headKey: string | undefined;
    let lostAck = false;
    let retrying: Promise<boolean> | undefined;
    let importing: ReturnType<typeof startImport> | undefined;
    let retryFinished = false, importFinished = false;
    const deleteObject = vi.spyOn(f.storage, 'delete');
    f.storage.get = async key => {
      if (lostAck && !canProbe && key === headKey) throw new Error('confirmation offline');
      return get(key);
    };
    f.storage.put = async (key, bytes) => {
      if (!key.startsWith('sync-v5/repo/heads/production_')) return put(key, bytes);
      expect(headKey).toBeUndefined();
      headKey = key;
      await put(key, bytes);
      saveSnapshots();
      retrying = retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId).then(retried => {
        retryFinished = true;
        expect(state.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(canProbe ? 1 : 0);
        return retried;
      });
      if (!canProbe) {
        importing = startImport().then(result => {
          importFinished = true;
          return result;
        });
      }
      const concurrent = f.device('concurrent');
      expect(await concurrent.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(concurrent.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
      expect(retryFinished).toBe(false);
      expect(importFinished).toBe(false);
      lostAck = true;
      throw new Error('write acknowledgement lost');
    };

    if (canProbe) {
      await expect(runSyncV5(ctx, productionPorts, 'upload')).resolves.toMatchObject({ changes_uploaded: 1 });
      expect(await retrying).toBe(true);
    } else {
      await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('write acknowledgement lost');
      expect(await retrying).toBe(false);
      expect(await importing).toMatchObject({ imported_changes: 0, needs_manual_resolution: false });
      expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE head_attempted=1')).toBe(1);
      expect(db.pluck('SELECT count(*) FROM __sync_v5_unconfirmed_head_records')).toBe(1);
      expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(2);
      expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
      expect(db.pluck("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBe(0);
      expect(db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');

      close(db); close(state);
      db = reopen(path); state = reopen(statePath);
      ctx = productionContext(f, db, state, path);
      saveSnapshots();
      expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(false);
      // Restore the peer's access while the publisher still has an unconfirmed SQLite intent.
      lostAck = false;
      const fresh = f.device('fresh');
      expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(fresh.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
      expect(state.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(0);
      expect(await runSyncV5(ctx, productionPorts, 'download')).toMatchObject({ changes_uploaded: 0, changes_downloaded: 0 });
      expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(true);
    }
    expect(state.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(1);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(1);
    expect(db.pluck<number>("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBeGreaterThan(0);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE head_attempted=1')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_v5_unconfirmed_head_records')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    expect(deleteObject).not.toHaveBeenCalledWith(headKey);
  });

  it('keeps V5 head protection when a failed PUT leaves the previous head intact', async () => {
    const f = setup(), peer = f.device('peer');
    const path = diskPath('conflict.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    const ctx = productionContext(f, db, state, path);
    localLogs(db);
    ensureConflictTable(db);
    db.run("INSERT INTO notes(id,title) VALUES('previous','published')");
    expect((await runSyncV5(ctx, productionPorts, 'upload')).changes_uploaded).toBe(1);
    const headKey = f.storage.keys().find(key => key.startsWith('sync-v5/repo/heads/production_'))!;
    const previous = await f.storage.get(headKey);
    quarantineChange(db, { ...change('r', { title: 'cloud' }), source_device_id: 'cloud' }, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");
    const put = f.storage.put.bind(f.storage);
    let retrying: Promise<boolean> | undefined;
    const headWrite = vi.fn(async () => {
      retrying = retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId);
      expect(retryQuarantinedChange(db, quarantineId, null, 'production')).toBe(false);
      throw new Error('head write failed');
    });
    f.storage.put = (key, bytes) => key === headKey ? headWrite() : put(key, bytes);

    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head write failed');
    expect(await retrying).toBe(false);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE head_attempted=1')).toBe(1);
    expect(db.pluck('SELECT count(*) FROM __sync_v5_unconfirmed_head_records')).toBe(1);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
    expect(state.pluck("SELECT published FROM __sync_v5_runtime_ops WHERE seq='2'")).toBe(0);
    expect(db.pluck("SELECT sync_version FROM __change_log WHERE record_id='r'")).toBe(0);
    expect(await f.storage.get(headKey)).toEqual(previous);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBeUndefined();
    f.storage.put = put;
    expect((await runSyncV5(ctx, productionPorts, 'upload')).changes_uploaded).toBe(1);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
  });

  it.each([false, true])('rolls forward a delayed head PUT before conflict retry (restore rotation: %s)', async rotated => {
    const f = setup();
    const path = diskPath('late-head.db'), statePath = diskPath('state.db');
    let db = database(2, path), state = reopen(statePath);
    const context = () => {
      const ctx = productionContext(f, db, state, path);
      if (deviceId !== 'production') ctx.paths.deviceId = async () => deviceId;
      return ctx;
    };
    let deviceId = 'production';
    let ctx = context();
    localLogs(db);
    ensureConflictTable(db);
    const remote = { ...change('r', { title: 'cloud' }), changed_at: '2026-01-02', source_device_id: 'cloud' };
    quarantineChange(db, remote, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");

    const put = f.storage.put.bind(f.storage);
    const get = f.storage.get.bind(f.storage);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    let offline = true;
    f.storage.get = async key => {
      if (offline && key === delayed?.key) throw new Error('confirmation offline');
      return get(key);
    };
    f.storage.put = async (key, bytes) => {
      if (key.includes('/heads/') && !delayed) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    };

    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head PUT timed out');
    expect(state.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(0);
    expect(db.pluck('SELECT sync_version FROM __change_log')).toBe(0);
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(false);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts')).toBe(0);
    expect(state.pluck('SELECT head_attempted FROM __sync_v5_runtime_ops')).toBe(1);

    close(db); close(state);
    db = reopen(path); state = reopen(statePath);
    if (rotated) {
      deviceId = 'restored-device';
      new SqliteSyncStateStore(state).recordDeviceRotation('production', deviceId, 'backup_restore_activation');
    }
    ctx = context();
    offline = false;
    expect(await f.storage.get(delayed!.key)).toBeNull();
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });
    expect(state.all('SELECT device,published FROM __sync_v5_runtime_ops')).toEqual([{ device: 'production', published: 1 }]);
    expect(state.all('SELECT device,seq FROM __sync_v5_runtime_receipts')).toEqual([{ device: 'production', seq: '1' }]);
    expect(db.pluck<number>('SELECT sync_version FROM __change_log')).toBeGreaterThan(0);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE head_attempted=1')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_v5_unconfirmed_head_records')).toBe(0);
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(true);
    expect(db.pluck('SELECT count(*) FROM __sync_quarantine')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);

    // The first request lands only after reconciliation and the quarantine retry.
    await put(delayed!.key, delayed!.bytes);
    const peer = f.device('fresh');
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
    expect(db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
  });

  it.each([false, true])('keeps download read-only after a timed-out head PUT (original then lands: %s)', async lands => {
    const f = setup();
    const path = diskPath('late-head.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    const ctx = productionContext(f, db, state, path);
    localLogs(db);
    const put = f.storage.put.bind(f.storage);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    const write = vi.spyOn(f.storage, 'put').mockImplementation(async (key, bytes) => {
      if (!delayed && key.includes('/heads/')) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    });
    db.run("INSERT INTO notes(id,title) VALUES('first','first edit')");
    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head PUT timed out');

    write.mockClear();
    expect(await runSyncV5(ctx, productionPorts, 'download')).toMatchObject({ changes_downloaded: 0 });
    expect(write.mock.calls.filter(([key]) => key.startsWith('sync-v5/'))).toHaveLength(0);
    expect(state.get('SELECT published,head_attempted FROM __sync_v5_runtime_ops')).toEqual({ published: 0, head_attempted: 1 });

    const peer = f.device('peer');
    if (lands) await put(delayed!.key, delayed!.bytes);
    const visible = lands ? 1 : 0;
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: visible, downloadedEntries: visible });
    db.run("INSERT INTO notes(id,title) VALUES('second','second edit')");
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 2 });
    expect(write.mock.calls.filter(([key]) => key.includes('/heads/')).map(([key]) => key)).toEqual([delayed!.key]);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 2 - visible, downloadedEntries: 2 - visible });
    const fresh = f.device('fresh');
    expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 2, downloadedEntries: 2 });
    for (const target of [peer.db, fresh.db]) {
      expect(target.all('SELECT id,title FROM notes ORDER BY id')).toEqual([
        { id: 'first', title: 'first edit' }, { id: 'second', title: 'second edit' },
      ]);
    }
  });

  it.each([false, true])('leaves a reused journal ID pending on head confirmation (same record: %s)', async sameRecord => {
    const f = setup();
    const path = diskPath('restored.db'), snapshot = diskPath('snapshot.db'), state = reopen(diskPath('state.db'));
    let db = database(2, path);
    localLogs(db);
    db.run('VACUUM INTO ?', [snapshot]);
    let ctx = productionContext(f, db, state, path);
    const put = f.storage.put.bind(f.storage);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    f.storage.put = async (key, bytes) => {
      if (!delayed && key.includes('/heads/')) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    };
    db.run("INSERT INTO notes(id,title) VALUES('old','old edit')");
    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head PUT timed out');
    close(db);
    renameSync(path, diskPath('before-restore.db'));
    renameSync(snapshot, path);
    db = reopen(path);
    const id = sameRecord ? 'old' : 'new';
    db.run("INSERT INTO notes(id,title) VALUES(?,'new edit')", [id]);
    db.run("UPDATE __change_log SET changed_at='2026-01-02' WHERE id=1");
    ctx = productionContext(f, db, state, path);

    await put(delayed!.key, delayed!.bytes);
    expect(await runSyncV5(ctx, productionPorts, 'download')).toMatchObject({ changes_downloaded: 1 });
    expect(db.get('SELECT id,record_id,sync_version FROM __change_log')).toEqual({ id: 1, record_id: id, sync_version: 0 });
    expect(state.pluck("SELECT count(*) FROM __sync_v5_change_log_bindings_v2 WHERE seq='1'")).toBe(0);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });
    expect(db.pluck<number>('SELECT sync_version FROM __change_log')).toBeGreaterThan(0);

    const fresh = f.device('fresh');
    expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 2, downloadedEntries: 2 });
    expect(fresh.db.pluck('SELECT title FROM notes WHERE id=?', [id])).toBe('new edit');
    expect(db.pluck('SELECT title FROM notes WHERE id=?', [id])).toBe('new edit');
    if (!sameRecord) {
      expect(fresh.db.pluck("SELECT title FROM notes WHERE id='old'")).toBe('old edit');
      expect(db.pluck("SELECT title FROM notes WHERE id='old'")).toBe('old edit');
    }
  });

  it('holds quarantine across an independent target restore until download observes the outstanding head', async () => {
    const f = setup();
    const path = diskPath('restored.db'), snapshot = diskPath('snapshot.db'), state = reopen(diskPath('state.db'));
    let db = database(2, path);
    localLogs(db);
    ensureConflictTable(db);
    quarantineChange(db, { ...change('r', { title: 'cloud' }), changed_at: '2026-01-02', source_device_id: 'cloud' },
      new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");
    db.run('VACUUM INTO ?', [snapshot]);
    let ctx = productionContext(f, db, state, path);
    const put = f.storage.put.bind(f.storage);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    f.storage.put = async (key, bytes) => {
      if (key.includes('/heads/')) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    };
    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head PUT timed out');
    close(db);
    renameSync(path, diskPath('before-restore.db'));
    renameSync(snapshot, path);
    resetV5HeadCommitMemoryForTests();
    db = reopen(path);
    ctx = productionContext(f, db, state, path);
    expect(db.pluck("SELECT count(*) FROM sqlite_master WHERE name='__sync_v5_unconfirmed_head_records'")).toBe(0);
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(false);
    await runSyncV5(ctx, productionPorts, 'download');
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(false);
    expect(state.get('SELECT published,head_attempted FROM __sync_v5_runtime_ops')).toEqual({ published: 0, head_attempted: 1 });
    expect(db.pluck('SELECT sync_version FROM __change_log')).toBe(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts')).toBe(0);

    await put(delayed!.key, delayed!.bytes);
    await runSyncV5(ctx, productionPorts, 'download');
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(true);
    expect(state.get('SELECT published,head_attempted FROM __sync_v5_runtime_ops')).toEqual({ published: 1, head_attempted: 0 });
    expect(db.pluck<number>('SELECT sync_version FROM __change_log')).toBeGreaterThan(0);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
    const fresh = f.device('fresh');
    expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(fresh.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
  });

  it.each([false, true])('rebuilds the pack and indices before recovering a head on empty storage (rotated: %s)', async rotated => {
    const f = setup();
    const path = diskPath('writer.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    localLogs(db);
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");
    f.storage.failHead = true;
    await expect(runSyncV5(productionContext(f, db, state, path), productionPorts, 'upload'))
      .rejects.toThrow('network interrupted');
    const replacement = new RangeStorage();
    const write = vi.spyOn(replacement, 'put');
    const ctx = productionContext({ ...f, storage: replacement }, db, state, path);
    if (rotated) {
      new SqliteSyncStateStore(state).recordDeviceRotation('production', 'restored-device', 'backup_restore_activation');
      ctx.paths.deviceId = async () => 'restored-device';
    }
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1, skipped_changes: 0 });
    const objects = write.mock.calls.map(([key]) => key).filter(key => key.startsWith('sync-v5/repo/'));
    expect(objects[0]).toMatch(/\.pack$/);
    expect(objects.slice(1, -1).length).toBeGreaterThan(0);
    expect(objects.slice(1, -1).every(key => key.endsWith('.dsix'))).toBe(true);
    expect(objects.at(-1)).toMatch(/\/heads\/production_/);
    const fresh = f.device('fresh');
    const peer = new SyncV5RuntimeCoordinator({ ...fresh.options, storage: replacement });
    expect(await peer.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(fresh.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('bridge');
  });

  it('clears orphaned record guards when a restored target outlives its V5 state DB', async () => {
    const f = setup();
    const path = diskPath('restored.db'), db = database(2, path), state = reopen(diskPath('before-restore.db'));
    let ctx = productionContext(f, db, state, path);
    localLogs(db);
    db.run("INSERT INTO notes(id,title) VALUES('r','bridge')");
    const remote = { ...change('r', { title: 'cloud' }), changed_at: '2026-01-02', source_device_id: 'cloud' };
    quarantineChange(db, remote, new Error('application deferred'));
    const quarantineId = db.pluck<number>('SELECT id FROM __sync_quarantine')!;
    f.storage.failHead = true;
    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('network interrupted');
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(false);

    const restoredState = reopen(diskPath('restored-state.db'));
    new SqliteSyncStateStore(restoredState).recordDeviceRotation('production', 'restored-device', 'backup_restore_activation');
    ctx = productionContext(f, db, restoredState, path);
    ctx.paths.deviceId = async () => 'restored-device';
    await expect(runSyncV5(ctx, productionPorts, 'download')).resolves.toMatchObject({ changes_downloaded: 0 });
    expect(db.pluck('SELECT count(*) FROM __sync_v5_unconfirmed_head_records')).toBe(0);
    expect(await retryQuarantine(ctx.storage, ctx.paths, 'vfs', quarantineId)).toBe(true);
    expect(db.pluck('SELECT count(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(2);
  });

  it.each([false, true])('uploads a later edit reusing journal ID 1 after migrating a shipped v0.20.17 null-timestamp binding (rotated: %s)', async rotated => {
    const f = setup();
    const path = diskPath('writer.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    localLogs(db);
    f.advance(Date.parse('2026-01-02T00:00:00Z'));
    db.run("INSERT INTO notes(id,title) VALUES('n1','jan 2 text')");
    db.run("UPDATE __change_log SET changed_at='2026-01-02T00:00:00Z' WHERE id=1");
    let ctx = productionContext(f, db, state, path);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });

    // Downgrade binding table to the shipped v0.20.17 schema (no changed_at column) so upgrade produces changed_at = NULL.
    state.exec(`CREATE TABLE __sync_v5_change_log_bindings(
      repo TEXT NOT NULL, device TEXT NOT NULL, database_name TEXT NOT NULL, change_log_id TEXT NOT NULL,
      incarnation TEXT NOT NULL, seq TEXT NOT NULL, PRIMARY KEY(repo,device,database_name,change_log_id));
      INSERT INTO __sync_v5_change_log_bindings
        SELECT repo,device,database_name,change_log_id,incarnation,seq FROM __sync_v5_change_log_bindings_v2;
      DROP TABLE __sync_v5_change_log_bindings_v2;`);

    const peer = f.device('peer');
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='n1'")).toBe('jan 2 text');

    // Simulate restore + pruned journal where a Jan 3 edit to n1 reuses change_log_id = 1.
    db.run('DELETE FROM __change_log');
    f.advance(Date.parse('2026-01-03T00:00:00Z'));
    db.run("UPDATE notes SET title='jan 3 text' WHERE id='n1'");
    db.run("UPDATE __change_log SET id=1, operation='INSERT', changed_at='2026-01-03T00:00:00Z', sync_version=0");
    if (rotated) {
      new SqliteSyncStateStore(state).recordDeviceRotation('production', 'restored-device', 'backup_restore_activation');
      ctx.paths.deviceId = async () => 'restored-device';
    }
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT title FROM notes WHERE id='n1'")).toBe('jan 3 text');
  });

  it('syncs a 4,194,303-byte non-composite resource row on HEAD without adding sourceChangedAt overhead', async () => {
    // Measure exact 1-byte body overhead through real runSyncV5 first (identical to 311c7ef84).
    const probeEnv = setup();
    const probePath = diskPath('probe.db'), probeDb = database(2, probePath), probeState = reopen(diskPath('probe-state.db'));
    localLogs(probeDb);
    probeDb.exec('CREATE TABLE resources(id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    probeDb.run("INSERT INTO resources(id,body) VALUES('res-max','r')");
    probeDb.run("INSERT INTO __change_log VALUES(1,'resources','res-max','INSERT','2026-01-01T00:00:00Z',0)");
    await runSyncV5(productionContext(probeEnv, probeDb, probeState, probePath), productionPorts, 'upload');
    const oneByteLen = Buffer.byteLength(probeState.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!);

    const f = setup();
    const path = diskPath('writer.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    localLogs(db);
    const peer = f.device('peer');
    for (const target of [db, peer.db]) {
      target.exec('CREATE TABLE resources(id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    }
    const targetBytes = MAX_V5_PACK_PLAINTEXT_BYTES - 1;
    const body = 'r'.repeat(1 + (targetBytes - oneByteLen));
    db.run('INSERT INTO resources(id,body) VALUES(?,?)', ['res-max', body]);
    db.run("INSERT INTO __change_log VALUES(1,'resources','res-max','INSERT','2026-01-01T00:00:00Z',0)");

    const ctx = productionContext(f, db, state, path);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1, skipped_changes: 0 });
    const storedPayload = state.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!;
    expect(Buffer.byteLength(storedPayload)).toBe(4_194_303);
    expect(decodeV5Json<V5RuntimeOperation>(storedPayload).sourceChangedAt).toBeUndefined();
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT length(body) FROM resources WHERE id='res-max'")).toBe(body.length);
  });

  it.each([false, true])('keeps an already-indexed shipped PUT payload immutable across upgrade retry in both delivery orders (retryFirst: %s)', async retryFirst => {
    const f = setup(), sender = f.device('sender'), peer = f.device('peer');
    const table = 'chat_v2_session_mistakes';
    const id = String.raw`["course\u003aweek","42"]`;
    const sourceTime = '2026-01-01 00:00:00';
    const captureTime = Date.parse('2026-01-04T00:00:00Z');
    const captureHlc = new Hlc(BigInt(captureTime), 1).toString();
    f.advance(captureTime);
    for (const { db } of [sender, peer]) {
      localLogs(db);
      db.exec(`CREATE TABLE ${table} (
        session_id TEXT, mistake_id TEXT, created_at TEXT, relation_type TEXT, PRIMARY KEY(session_id,mistake_id))`);
    }
    const data = { session_id: 'course:week', mistake_id: '42', created_at: '2026-01-01T00:00:00Z', relation_type: 'short' };
    const input = {
      ...change(id, data, 'chat_v2', table), changed_at: captureHlc, change_log_id: 1, source_device_id: 'sender', source_seq: 1n,
    };
    const legacy: V5RuntimeOperation = {
      deviceId: 'sender', incarnationId: sender.sync.incarnationId, seq: 1n, change: serializeSyncChange(input),
      versions: { relation_type: { hlc: captureHlc, dev: 'sender' }, created_at: { hlc: captureHlc, dev: 'sender' } },
    };

    // Stage shipped v0.20.17 .pack + .dsix objects and capture its delayed head PUT bytes.
    const shippedStage = setup();
    const shippedWriter = new SyncV5RuntimeCoordinator({
      deviceId: 'sender', repoId: 'repo', stateDb: openTestDatabase(),
      databases: new Map([['chat_v2', openTestDatabase()]]), storage: shippedStage.storage, secrets: f.secrets, now: () => captureTime,
    });
    shippedWriter['options'].databases.get('chat_v2')!.exec(
      `CREATE TABLE ${table} (session_id TEXT, mistake_id TEXT, created_at TEXT, relation_type TEXT, PRIMARY KEY(session_id,mistake_id))`,
    );
    const shippedState = shippedWriter['options'].stateDb;
    shippedState.run("UPDATE __sync_v5_runtime_state SET incarnation=?, seq='1', hlc=? WHERE repo='repo' AND device='sender'",
      [sender.sync.incarnationId, captureHlc]);
    insertV5RuntimeOp(shippedState, 'repo', 'sender', sender.sync.incarnationId, '1', encodeV5Json(legacy));
    await shippedWriter.publishChangesToV5Cloud([]);
    let delayedHead!: { key: string; bytes: Uint8Array };
    for (const info of await shippedStage.storage.list('sync-v5/repo/')) {
      const bytes = (await shippedStage.storage.get(info.key))!;
      if (info.key.includes('/heads/')) delayedHead = { key: info.key, bytes };
      else await f.storage.put(info.key, bytes);
    }

    const senderChatOnly = new SyncV5RuntimeCoordinator({ ...sender.options, databases: new Map([['chat_v2', sender.db]]) });
    sender.db.run(`INSERT INTO ${table} VALUES(?,?,?,?)`, Object.values(data));
    sender.db.run("INSERT INTO __change_log VALUES(1,?,?,'INSERT',?,0)", [table, id, sourceTime]);
    insertV5RuntimeOp(sender.db, 'repo', 'sender', legacy.incarnationId, '1', encodeV5Json(legacy));
    insertV5ChangeLogBinding(sender.db, 'repo', 'sender', 'chat_v2', '1', table, id, 'Insert', legacy.incarnationId, '1');
    updateV5RuntimeSeqAndHlc(sender.db, '1', captureHlc, 'repo', 'sender');
    senderChatOnly.captureUnboundLocalChangeLogs(table);

    if (retryFirst) {
      expect(await senderChatOnly.publishChangesToV5Cloud([])).toEqual({ published: 1 });
      expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      const appliedHashBefore = peer.db.pluck<string>('SELECT hex(op_hash) FROM __sync_applied_ops')!;
      peer.db.run('DELETE FROM __sync_v5_runtime_receipts');
      await f.storage.put(delayedHead.key, delayedHead.bytes);
      const restartedPeer = new SyncV5RuntimeCoordinator(peer.options);
      expect(await restartedPeer.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(peer.db.pluck<string>('SELECT hex(op_hash) FROM __sync_applied_ops')).toBe(appliedHashBefore);
      expect(peer.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(1);
    } else {
      await f.storage.put(delayedHead.key, delayedHead.bytes);
      expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      const appliedHashBefore = peer.db.pluck<string>('SELECT hex(op_hash) FROM __sync_applied_ops')!;
      peer.db.run('DELETE FROM __sync_v5_runtime_receipts');
      for (const info of await f.storage.list('sync-v5/repo/heads/')) await f.storage.delete(info.key);
      expect(await senderChatOnly.publishChangesToV5Cloud([])).toEqual({ published: 1 });
      // Assert identical op_hash so even a strict v0.20.17 peer sees zero op_hash change!
      expect(sender.db.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')).toBe(encodeV5Json(legacy));
      const restartedPeer = new SyncV5RuntimeCoordinator(peer.options);
      expect(await restartedPeer.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(peer.db.pluck<string>('SELECT hex(op_hash) FROM __sync_applied_ops')).toBe(appliedHashBefore);
      expect(peer.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(1);
    }
  });

  it('preserves a restored edit reusing journal ID 1 after head PUT timeout and device rotation even when another note receives ID 2', async () => {
    const f = setup();
    const path = diskPath('writer.db'), snapshot = diskPath('snapshot.db'), state = reopen(diskPath('state.db'));
    let db = database(2, path);
    localLogs(db);
    const sameSec = '2026-01-01 12:34:56';
    f.advance(Date.parse('2026-01-01T12:34:56Z'));
    db.run("INSERT INTO notes(id,title) VALUES('n1','seed')");
    db.run('DELETE FROM __change_log');
    db.run('VACUUM INTO ?', [snapshot]);

    db.run("UPDATE notes SET title='pre-restore edit' WHERE id='n1'");
    db.run('UPDATE __change_log SET id=1, changed_at=?', [sameSec]);
    let ctx = productionContext(f, db, state, path);
    const put = f.storage.put.bind(f.storage);
    let delayed: { key: string; bytes: Uint8Array } | undefined;
    f.storage.put = async (key, bytes) => {
      if (!delayed && key.includes('/heads/')) {
        delayed = { key, bytes: bytes.slice() };
        throw new Error('head PUT timed out');
      }
      await put(key, bytes);
    };
    await expect(runSyncV5(ctx, productionPorts, 'upload')).rejects.toThrow('head PUT timed out');

    close(db);
    renameSync(snapshot, path);
    db = reopen(path);
    db.run("UPDATE notes SET title='restored edit' WHERE id='n1'");
    db.run('UPDATE __change_log SET id=1, changed_at=?, sync_version=0', [sameSec]);
    db.run("INSERT INTO notes(id,title) VALUES('n2','unrelated edit')");
    db.run('UPDATE __change_log SET changed_at=? WHERE id=2', [sameSec]);

    ctx = productionContext(f, db, state, path);
    new SqliteSyncStateStore(state).recordDeviceRotation('production', 'restored-device', 'backup_restore_activation');
    ctx.paths.deviceId = async () => 'restored-device';

    await put(delayed!.key, delayed!.bytes);
    await runSyncV5(ctx, productionPorts, 'download');
    expect(db.pluck("SELECT title FROM notes WHERE id='n1'")).toBe('restored edit');
    expect(db.all('SELECT id,sync_version FROM __change_log ORDER BY id')).toEqual([
      { id: 1, sync_version: 0 },
      { id: 2, sync_version: 0 },
    ]);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 2 });

    const fresh = f.device('fresh');
    expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 3, downloadedEntries: 3 });
    expect(fresh.db.all('SELECT id,title FROM notes ORDER BY id')).toEqual([
      { id: 'n1', title: 'restored edit' },
      { id: 'n2', title: 'unrelated edit' },
    ]);
  });

  it.each([false, true])('preserves and uploads a distinct same-second note edit reusing journal ID 1 after restore (rotated: %s)', async rotated => {
    const f = setup();
    const path = diskPath('writer.db'), snapshot = diskPath('snapshot.db'), state = reopen(diskPath('state.db'));
    let db = database(2, path);
    localLogs(db);
    const sameSec = '2026-01-01 12:34:56';
    f.advance(Date.parse('2026-01-01T12:34:56Z'));
    db.run("INSERT INTO notes(id,title) VALUES('n1','seed')");
    db.run('DELETE FROM __change_log');
    db.run("UPDATE notes SET title='first edit' WHERE id='n1'");
    db.run('UPDATE __change_log SET id=1, changed_at=?', [sameSec]);
    let ctx = productionContext(f, db, state, path);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });
    db.run('DELETE FROM __change_log');
    db.run('VACUUM INTO ?', [snapshot]);

    close(db);
    renameSync(snapshot, path);
    db = reopen(path);
    db.run("UPDATE notes SET title='second edit' WHERE id='n1'");
    db.run('UPDATE __change_log SET id=1, changed_at=?, sync_version=0', [sameSec]);
    ctx = productionContext(f, db, state, path);
    if (rotated) {
      new SqliteSyncStateStore(state).recordDeviceRotation('production', 'restored-device', 'backup_restore_activation');
      ctx.paths.deviceId = async () => 'restored-device';
    }

    await runSyncV5(ctx, productionPorts, 'download');
    expect(db.pluck("SELECT title FROM notes WHERE id='n1'")).toBe('second edit');
    expect(db.pluck('SELECT sync_version FROM __change_log WHERE id=1')).toBe(0);
    expect(await runSyncV5(ctx, productionPorts, 'upload')).toMatchObject({ changes_uploaded: 1 });

    const fresh = f.device('fresh');
    expect(await fresh.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: rotated ? 2 : 2, downloadedEntries: 2 });
    expect(fresh.db.pluck("SELECT title FROM notes WHERE id='n1'")).toBe('second edit');
  });

  it('uploads a new 4,194,303-byte composite relation when source time equals capture time', async () => {
    const sameTime = '2026-01-01T00:00:00Z';
    const sameMillis = Date.parse(sameTime);
    const table = 'chat_v2_session_mistakes';
    const id = String.raw`["course\u003aweek","42"]`;

    const probeEnv = setup();
    probeEnv.advance(sameMillis);
    const probe = probeEnv.device('sender');
    const probeChat = new SyncV5RuntimeCoordinator({ ...probe.options, databases: new Map([['chat_v2', probe.db]]) });
    localLogs(probe.db);
    probe.db.exec(`CREATE TABLE ${table} (
      session_id TEXT, mistake_id TEXT, created_at TEXT, relation_type TEXT, PRIMARY KEY(session_id,mistake_id))`);
    probe.db.run(`INSERT INTO ${table} VALUES('course:week','42',?,'x')`, [sameTime]);
    probe.db.run("INSERT INTO __change_log VALUES(1,?,?,'INSERT',?,0)", [table, id, sameTime]);
    probeChat.captureUnboundLocalChangeLogs(table);
    const probeOp = decodeV5Json<V5RuntimeOperation>(probe.db.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!);
    const { sourceChangedAt: _drop, ...withoutSource } = probeOp;
    const oneByteNoSourceLen = Buffer.byteLength(encodeV5Json(withoutSource));

    const f = setup();
    f.advance(sameMillis);
    const sender = f.device('sender'), peer = f.device('peer');
    const senderChat = new SyncV5RuntimeCoordinator({ ...sender.options, databases: new Map([['chat_v2', sender.db]]) });
    for (const { db } of [sender, peer]) {
      localLogs(db);
      db.exec(`CREATE TABLE ${table} (
        session_id TEXT, mistake_id TEXT, created_at TEXT, relation_type TEXT, PRIMARY KEY(session_id,mistake_id))`);
    }
    const targetBytes = MAX_V5_PACK_PLAINTEXT_BYTES - 1;
    const body = 'x'.repeat(1 + (targetBytes - oneByteNoSourceLen));
    sender.db.run(`INSERT INTO ${table} VALUES('course:week','42',?,?)`, [sameTime, body]);
    sender.db.run("INSERT INTO __change_log VALUES(1,?,?,'INSERT',?,0)", [table, id, sameTime]);
    senderChat.captureUnboundLocalChangeLogs(table);
    expect(await senderChat.publishChangesToV5Cloud([], { isolateOversize: true }))
      .toEqual({ published: 1, quarantinedOversize: 0 });
    expect(sender.db.pluck('SELECT count(*) FROM __sync_v5_oversize_quarantine')).toBe(0);
    expect(Buffer.byteLength(sender.db.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!)).toBe(4_194_303);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck(`SELECT length(relation_type) FROM ${table}`)).toBe(body.length);
  });

  it('queues a pull on the shared state DB until an in-flight head write finishes', async () => {
    const f = setup(), sender = f.device('sender'), peer = f.device('peer');
    await peer.sync.publishChangesToV5Cloud([change('remote')]);
    const second = new SyncV5RuntimeCoordinator(sender.options);
    let signalHeadStarted!: () => void;
    const headStarted = new Promise<void>(resolve => { signalHeadStarted = resolve; });
    let releaseHead!: () => void;
    const finishHead = new Promise<void>(resolve => { releaseHead = resolve; });
    const put = f.storage.put.bind(f.storage);
    f.storage.put = async (key, bytes) => {
      if (key.startsWith('sync-v5/repo/heads/sender_')) {
        signalHeadStarted();
        await finishHead;
      }
      return put(key, bytes);
    };
    const list = vi.spyOn(f.storage, 'list');
    const publishing = sender.sync.publishChangesToV5Cloud([change('local')]);
    let pulling: ReturnType<typeof second.pullAndApplyFromV5Cloud>;
    try {
      await Promise.race([headStarted, publishing]);
      pulling = second.pullAndApplyFromV5Cloud();
      await Promise.resolve();
      expect(list).not.toHaveBeenCalled();
    } finally {
      releaseHead();
    }
    expect(await publishing).toEqual({ published: 1 });
    expect(await pulling).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(sender.db.pluck("SELECT title FROM notes WHERE id='remote'")).toBe('hello');
  });

  it('commits identities before independent-file capture and retries partial capture without HistoryForkError', async () => {
    const f = setup(), target = f.device('B');
    const statePath = diskPath('state.db'), vfsPath = diskPath('vfs.db');
    let state = reopen(statePath), vfs = database(2, vfsPath);
    state.exec('CREATE TABLE __sync_v5_runtime_ops(repo TEXT NOT NULL,device TEXT NOT NULL,incarnation TEXT NOT NULL,seq TEXT NOT NULL,payload TEXT NOT NULL,published INTEGER NOT NULL,PRIMARY KEY(repo,device,incarnation,seq))');
    const options = () => ({ repoId: 'repo', deviceId: 'disk', stateDb: state, databases: new Map([['vfs', vfs]]), storage: f.storage, secrets: f.secrets, now: () => 1000 });
    let sender = new SyncV5RuntimeCoordinator(options());
    const inputs = [change('one'), change('two')].map((input, i) => ({ ...input, change_log_id: i + 1 }));
    state.exec(`CREATE TRIGGER reject_binding BEFORE INSERT ON __sync_v5_change_log_bindings_v2 WHEN NEW.change_log_id='2'
      BEGIN SELECT RAISE(ABORT,'enqueue rollback'); END;`);
    await expect(sender.publishChangesToV5Cloud(inputs)).rejects.toThrow('enqueue rollback');
    expect(state.pluck('SELECT seq FROM __sync_v5_runtime_state')).toBe('0');
    expect(vfs.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(0);
    state.exec('DROP TRIGGER reject_binding');
    state.exec(`CREATE TRIGGER reject_capture_marker BEFORE UPDATE OF local_captured ON __sync_v5_runtime_ops
      BEGIN SELECT RAISE(ABORT,'marker interrupted'); END;`);
    await expect(sender.publishChangesToV5Cloud(inputs)).rejects.toThrow('marker interrupted');
    const frozen = state.all('SELECT seq,payload FROM __sync_v5_runtime_ops ORDER BY seq');
    expect(vfs.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(1);
    expect(state.pluck('SELECT sum(local_captured) FROM __sync_v5_runtime_ops')).toBe(0);
    state.exec('DROP TRIGGER reject_capture_marker');
    vfs.exec(`CREATE TRIGGER reject_capture BEFORE INSERT ON __sync_applied_ops WHEN NEW.source_seq=2
      BEGIN SELECT RAISE(ABORT,'capture interrupted'); END;`);
    await expect(sender.publishChangesToV5Cloud(inputs)).rejects.toThrow('capture interrupted');
    expect(state.all('SELECT seq,payload FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual(frozen);
    expect(frozen).toHaveLength(2);
    expect(state.all('SELECT local_captured FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual([{ local_captured: 1 }, { local_captured: 0 }]);
    vfs.exec('DROP TRIGGER reject_capture');
    close(state); close(vfs); state = reopen(statePath); vfs = reopen(vfsPath);
    sender = new SyncV5RuntimeCoordinator(options());
    expect(await sender.publishChangesToV5Cloud(inputs)).toEqual({ published: 2 });
    expect(state.all('SELECT seq,payload FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual(frozen);
    expect((await target.sync.pullAndApplyFromV5Cloud()).applied).toBe(2);
  });

  for (const production of [false, true]) it(`isolates mixed oversize changes without blocking successive normal edits (${production ? 'runSyncV5 both' : 'direct'})`, async () => {
    const f = setup(), b = f.device('B');
    const path = diskPath('mixed.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    const sender = new SyncV5RuntimeCoordinator({ repoId: 'repo', deviceId: 'production', stateDb: state, databases: new Map([['vfs', db]]), storage: f.storage, secrets: f.secrets, maxPackPlaintextBytes: 1024 });
    if (production) localLogs(db);
    const ctx = productionContext(f, db, state, path);
    const big = 'x'.repeat(production ? 4 * 1024 * 1024 + 1 : 2048);
    if (production) {
      db.run("INSERT INTO notes(id,title) VALUES('normal1','first'),('big',?)", [big]);
      const result = await runSyncV5(ctx, productionPorts, 'both');
      expect(result.changes_uploaded).toBe(1); expect(result.skipped_changes).toBe(1);
    } else expect(await sender.publishChangesToV5Cloud([change('normal1', { title: 'first' }), change('big', { title: big })])).toEqual({ published: 1 });
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(b.db.pluck("SELECT title FROM notes WHERE id='normal1'")).toBe('first');
    if (production) {
      db.run("INSERT INTO notes(id,title) VALUES('normal2','second')");
      const result = await runSyncV5(ctx, productionPorts, 'both');
      expect(result.changes_uploaded).toBe(1); expect(result.skipped_changes).toBe(0);
      expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(0);
    } else expect(await sender.publishChangesToV5Cloud([change('big', { title: big }), change('normal2', { title: 'second' })])).toEqual({ published: 1 });
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(b.db.pluck("SELECT title FROM notes WHERE id='normal2'")).toBe('second');
    expect(state.pluck('SELECT count(*) FROM __sync_v5_oversize_quarantine')).toBe(1);
    expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops')).toBe(2);
    expect(state.pluck('SELECT seq FROM __sync_v5_runtime_state')).toBe('2');
  });

  for (const production of [false, true]) it(`protects an edit during upload before applying an older remote concurrent version (${production ? 'runSyncV5 both' : 'direct'})`, async () => {
    const f = setup(), b = f.device('B');
    f.advance(2000);
    await b.sync.publishChangesToV5Cloud([change('r', { title: 'remote-v1.5' })]);
    f.advance(1000);
    const path = diskPath('editing.db'), db = database(2, path), state = reopen(diskPath('state.db'));
    localLogs(db); db.run("INSERT INTO notes(id,title) VALUES('r','local-v1')");
    let time = 1000;
    const clock = production ? vi.spyOn(Date, 'now').mockImplementation(() => time) : null;
    try {
      const sender = new SyncV5RuntimeCoordinator({ repoId: 'repo', deviceId: 'production', stateDb: state, databases: new Map([['vfs', db]]), storage: f.storage, secrets: f.secrets, now: () => time });
      const ctx = productionContext(f, db, state, path);
      const put = f.storage.put.bind(f.storage); let edited = false;
      f.storage.put = async (key, bytes) => {
        if (!edited && key.endsWith('.pack')) {
          edited = true; time = 3000;
          db.run("UPDATE notes SET title='local-v3' WHERE id='r'");
        }
        return put(key, bytes);
      };
      if (production) await runSyncV5(ctx, productionPorts, 'both');
      else {
        await sender.publishChangesToV5Cloud([{ ...change('r', { title: 'local-v1' }), change_log_id: 1 }]);
        db.run('UPDATE __change_log SET sync_version=1 WHERE id=1');
        await sender.pullAndApplyFromV5Cloud();
      }
      expect(edited).toBe(true);
      expect(db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('local-v3');
      expect(state.pluck('SELECT count(*) FROM __sync_v5_runtime_ops WHERE published=0')).toBe(1);
      if (production) await runSyncV5(ctx, productionPorts, 'both');
      else await sender.publishChangesToV5Cloud([]);
      await b.sync.pullAndApplyFromV5Cloud();
      expect(b.db.pluck("SELECT title FROM notes WHERE id='r'")).toBe('local-v3');
    } finally { clock?.mockRestore(); }
  });

  it('rejects a 48-bit overflowing column HLC before opening a business transaction', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    f.storage.failPack = true;
    await expect(a.sync.publishChangesToV5Cloud([change()])).rejects.toThrow('network interrupted');
    const op = JSON.parse(a.db.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!);
    op.versions.title.hlc = '999999999999999-00000';
    a.db.run('UPDATE __sync_v5_runtime_ops SET payload=?', [JSON.stringify(op)]);
    await a.sync.publishChangesToV5Cloud([]);
    const transaction = vi.spyOn(b.db, 'transaction');
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow('Invalid remote V5 column HLC');
    expect(transaction).not.toHaveBeenCalled();
    expect(b.db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_row_meta')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(0);
  });

  it('never rewrites a captured local snapshot after an asynchronous upload; the next edit publishes intact', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    a.db.run("INSERT INTO notes(id,title,future) VALUES('r','v1','first')");
    const put = f.storage.put.bind(f.storage);
    let edited = false;
    f.storage.put = async (key, bytes) => {
      if (!edited && key.endsWith('.pack')) {
        edited = true;
        await Promise.resolve();
        a.db.run("UPDATE notes SET title='v2',future='second' WHERE id='r'");
      }
      return put(key, bytes);
    };
    await a.sync.publishChangesToV5Cloud([{ ...change('r', { title: 'v1', future: 'first' }), change_log_id: 1 }]);
    expect(a.db.get("SELECT title,future FROM notes WHERE id='r'")).toEqual({ title: 'v2', future: 'second' });
    await a.sync.publishChangesToV5Cloud([{ ...change('r', { title: 'v2', future: 'second' }, 'vfs', 'notes', 'Update'), change_log_id: 2 }]);
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(2);
    expect(b.db.get("SELECT title,future FROM notes WHERE id='r'")).toEqual({ title: 'v2', future: 'second' });
  });

  it('binds derived note dependencies by entity and reuses both source sequences after an upload failure', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    for (const d of [a, b]) d.db.exec('CREATE TABLE note_formats(id TEXT PRIMARY KEY,title TEXT)');
    const inputs = [change('note', { title: 'parent' }), change('format', { title: 'derived' }, 'vfs', 'note_formats')]
      .map(input => ({ ...input, change_log_id: 42 }));
    f.storage.failHead = true;
    await expect(a.sync.publishChangesToV5Cloud(inputs)).rejects.toThrow('network interrupted');
    const before = a.db.all('SELECT seq,payload FROM __sync_v5_runtime_ops ORDER BY seq');
    expect(before).toHaveLength(2);
    const restarted = new SyncV5RuntimeCoordinator(a.options);
    expect(await restarted.publishChangesToV5Cloud(inputs)).toEqual({ published: 2 });
    expect(a.db.all('SELECT seq,payload FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual(before);
    expect(a.db.pluck('SELECT seq FROM __sync_v5_runtime_state')).toBe('2');
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(2);
    expect(b.db.pluck('SELECT title FROM notes')).toBe('parent');
    expect(b.db.pluck('SELECT title FROM note_formats')).toBe('derived');
  });

  for (const delayedParent of [false, true]) it(`converges cross-device foreign keys with ${delayedParent ? 'a missing parent head and durable replay' : 'child-first head enumeration'}`, async () => {
    const f = setup(), a = f.device('A'), b = f.device('B'), c = f.device('C');
    for (const d of [a, b, c]) d.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE resources(id TEXT PRIMARY KEY,title TEXT);
      ALTER TABLE notes ADD COLUMN resource_id TEXT REFERENCES resources(id);`);
    b.db.run("INSERT INTO resources VALUES('parent','resource')");
    await b.sync.publishChangesToV5Cloud([change('parent', { title: 'resource' }, 'vfs', 'resources')]);
    await a.sync.pullAndApplyFromV5Cloud();
    a.db.run("INSERT INTO notes(id,title,resource_id) VALUES('child','note','parent')");
    await a.sync.publishChangesToV5Cloud([change('child', { title: 'note', resource_id: 'parent' })]);
    const list = f.storage.list.bind(f.storage);
    f.storage.list = async prefix => (await list(prefix)).sort((x, y) => x.key.localeCompare(y.key));
    const parentHead = f.storage.keys().find(key => key.includes('/heads/B_'))!;
    const bytes = f.storage.bytes(parentHead)!;
    if (delayedParent) {
      f.storage.files.delete(parentHead);
      expect((await c.sync.pullAndApplyFromV5Cloud()).applied).toBe(0);
      expect(c.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(1);
      expect(c.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
      expect(c.db.pluck('SELECT materialization_state FROM __sync_applied_ops')).toBe('pending_fk');
      await f.storage.put(parentHead, bytes);
    }
    // Reconstructing the coordinator proves replay does not depend on an in-memory queue.
    const receiver = delayedParent ? new SyncV5RuntimeCoordinator(c.options) : c.sync;
    expect((await receiver.pullAndApplyFromV5Cloud()).applied).toBe(2);
    expect(c.db.get("SELECT n.title,r.title AS resource FROM notes n JOIN resources r ON n.resource_id=r.id"))
      .toEqual({ title: 'note', resource: 'resource' });
    expect(c.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(0);
  });

  it('does not observe receipts before the SQLite acknowledgement transaction commits', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([change()]);
    b.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON __sync_v5_runtime_receipts BEGIN SELECT RAISE(ABORT,'receipt rollback'); END");
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow('receipt rollback');
    expect(b.sync.intervals.has(`A@${a.sync.incarnationId}`, 1n)).toBe(false);
    expect(b.sync.versionVector.get(`A@${a.sync.incarnationId}`)).toBeUndefined();
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
    b.db.exec('DROP TRIGGER reject_receipt');
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(b.sync.intervals.has(`A@${a.sync.incarnationId}`, 1n)).toBe(true);
  });

  it('persists failed index GC and retries it on an empty publication after restart', async () => {
    const f = setup(), a = f.device('A');
    const sender = new SyncV5RuntimeCoordinator({ ...a.options, supersededRetentionGenerations: 0 });
    const remove = f.storage.delete.bind(f.storage);
    f.storage.delete = async () => { throw new Error('DELETE unavailable'); };
    for (let i = 0; i < 10; i++) await sender.publishChangesToV5Cloud([change(String(i))]);
    const garbage = a.db.all<{ obj_key: string }>('SELECT obj_key FROM __sync_v5_pending_gc');
    expect(garbage.length).toBeGreaterThan(0);
    f.storage.delete = remove;
    const restarted = new SyncV5RuntimeCoordinator(a.options);
    expect(await restarted.publishChangesToV5Cloud([])).toEqual({ published: 0 });
    expect(a.db.pluck('SELECT count(*) FROM __sync_v5_pending_gc')).toBe(0);
    for (const row of garbage) expect(f.storage.keys()).not.toContain(row.obj_key);
  });

  it('does not observe local publication when its durable receipt transaction rolls back', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    a.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON __sync_v5_runtime_receipts BEGIN SELECT RAISE(ABORT,'publication rollback'); END");
    await expect(a.sync.publishChangesToV5Cloud([change()])).rejects.toThrow('publication rollback');
    expect(a.db.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(0);
    expect(a.sync.intervals.has(`A@${a.sync.incarnationId}`, 1n)).toBe(false);
    expect(a.sync.versionVector.get(`A@${a.sync.incarnationId}`)?.contiguousSeq).toBe(0n);
    a.db.exec('DROP TRIGGER reject_receipt');
    expect(await a.sync.publishChangesToV5Cloud([])).toEqual({ published: 1 });
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(f.storage.keys().filter(key => key.endsWith('.pack'))).toHaveLength(1);
  });

  it('isolates a historical oversized outbox row without blocking a normal publication', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    f.storage.failHead = true;
    await expect(a.sync.publishChangesToV5Cloud([change('big', { title: 'x'.repeat(2048) })])).rejects.toThrow('network interrupted');
    const sender = new SyncV5RuntimeCoordinator({ ...a.options, maxPackPlaintextBytes: 1024 });
    expect(await sender.publishChangesToV5Cloud([change('small')])).toEqual({ published: 1 });
    expect(a.db.all('SELECT seq,published FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual([
      { seq: '1', published: -1 }, { seq: '2', published: 1 },
    ]);
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(b.db.pluck('SELECT title FROM notes')).toBe('hello');
  });

  it('publishes a pre-upgrade resource queued at 4 MiB minus one byte without expanding it', async () => {
    const f = setup(), peer = f.device('peer');
    const path = diskPath('resources.db'), db = database(2, path), stateDb = reopen(diskPath('state.db'));
    localLogs(db);
    for (const target of [db, peer.db]) target.exec('CREATE TABLE resources(id TEXT PRIMARY KEY, data TEXT)');
    const sender = new SyncV5RuntimeCoordinator({
      repoId: 'repo', deviceId: 'production', stateDb, databases: new Map([['vfs', db]]), storage: f.storage, secrets: f.secrets,
    });
    const hlc = new Hlc(BigInt(Date.parse('2026-01-02')), 0).toString();
    const input = {
      ...change('resource', { data: '' }, 'vfs', 'resources'),
      change_log_id: 1, changed_at: hlc, source_device_id: 'production', source_seq: 1n,
    };
    db.run("INSERT INTO __change_log VALUES(1,'resources','resource','INSERT','2026-01-01',0)");
    const legacy: V5RuntimeOperation = {
      deviceId: 'production', incarnationId: sender.incarnationId, seq: 1n,
      change: serializeSyncChange(input), versions: { data: { hlc, dev: 'production' } },
    };
    const size = MAX_V5_PACK_PLAINTEXT_BYTES - 1;
    const body = 'x'.repeat(size - Buffer.byteLength(encodeV5Json(legacy)));
    legacy.change = serializeSyncChange({ ...parseSyncChange(legacy.change), data: { data: body } });
    const payload = encodeV5Json(legacy);
    expect(Buffer.byteLength(payload)).toBe(4_194_303);
    insertV5RuntimeOp(stateDb, 'repo', 'production', sender.incarnationId, '1', payload);
    insertV5ChangeLogBinding(stateDb, 'repo', 'production', 'vfs', '1', 'resources', 'resource', 'Insert', sender.incarnationId, '1');
    updateV5RuntimeSeqAndHlc(stateDb, '1', hlc, 'repo', 'production');
    db.run("INSERT INTO resources VALUES('resource',?)", [body]);

    await expect(runSyncV5(productionContext(f, db, stateDb, path), productionPorts, 'upload'))
      .resolves.toMatchObject({ changes_uploaded: 1, skipped_changes: 0 });
    expect(stateDb.get('SELECT length(CAST(payload AS BLOB)) AS bytes,published FROM __sync_v5_runtime_ops'))
      .toEqual({ bytes: size, published: 1 });
    expect(stateDb.pluck('SELECT count(*) FROM __sync_v5_oversize_quarantine')).toBe(0);
    expect(db.pluck<number>('SELECT sync_version FROM __change_log')).toBeGreaterThan(0);
    expect(await peer.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
    expect(peer.db.pluck("SELECT data FROM resources WHERE id='resource'")).toBe(body);
  });

  it.each([0, -1])('reports and durably quarantines an oversized bound host outbox operation (published: %s)', async published => {
    const f = setup();
    const path = diskPath('oversize.db'), db = database(2, path), stateDb = reopen(diskPath('state.db'));
    const options = {
      repoId: 'repo', deviceId: 'production', stateDb, databases: new Map([['vfs', db]]), storage: f.storage, secrets: f.secrets,
    };
    const sender = new SyncV5RuntimeCoordinator(options);
    const ctx = productionContext(f, db, stateDb, path);
    localLogs(db);
    const title = 'x'.repeat(2048);
    db.run("INSERT INTO notes(id,title) VALUES('big',?)", [title]);
    f.storage.failHead = true;
    await expect(sender.publishChangesToV5Cloud([{ ...change('big', { title }), change_log_id: 1 }]))
      .rejects.toThrow('network interrupted');
    stateDb.run('UPDATE __sync_v5_runtime_ops SET published=?', [published]);
    const reduced = new SyncV5RuntimeCoordinator({ ...options, maxPackPlaintextBytes: 1024 });
    const publish = reduced.publishChangesToV5Cloud.bind(reduced);
    const hostPublish = vi.spyOn(SyncV5RuntimeCoordinator.prototype, 'publishChangesToV5Cloud')
      .mockImplementationOnce(publish);
    try {
      await expect(runSyncV5(ctx, productionPorts, 'upload')).resolves.toMatchObject({ changes_uploaded: 0, skipped_changes: 1 });
    } finally {
      hostPublish.mockRestore();
    }
    expect(stateDb.pluck('SELECT published FROM __sync_v5_runtime_ops')).toBe(-1);
    expect(stateDb.get('SELECT db_name,log_id,table_name,record_id FROM __sync_v5_oversize_quarantine'))
      .toEqual({ db_name: 'vfs', log_id: 1, table_name: 'notes', record_id: 'big' });
    expect(db.pluck<number>('SELECT sync_version FROM __change_log')).toBeGreaterThan(0);
    await expect(runSyncV5(ctx, productionPorts, 'upload')).resolves.toMatchObject({ changes_uploaded: 0, skipped_changes: 0 });
  });

  it('does not poison the writable local clock with a remote year-2099 HLC', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    const receiver = new SyncV5RuntimeCoordinator({ ...b.options, now: () => 1000 });
    f.advance(Date.UTC(2099, 0, 1));
    await a.sync.publishChangesToV5Cloud([change()]);
    await receiver.pullAndApplyFromV5Cloud();
    expect(Hlc.parse(b.db.pluck<string>('SELECT hlc FROM __sync_v5_runtime_state')!)!.millis).toBe(1000n);
    await receiver.publishChangesToV5Cloud([change('local')]);
    expect(Hlc.parse(b.db.pluck<string>('SELECT hlc FROM __sync_v5_runtime_state')!)!.millis).toBe(1000n);
  });

  it('rejects malformed remote HLC before committing business data', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    f.storage.failPack = true;
    await expect(a.sync.publishChangesToV5Cloud([change()])).rejects.toThrow();
    const op = JSON.parse(a.db.pluck<string>('SELECT payload FROM __sync_v5_runtime_ops')!);
    op.change = JSON.stringify({ ...JSON.parse(op.change), changed_at: 'invalid' });
    a.db.run('UPDATE __sync_v5_runtime_ops SET payload=?', [JSON.stringify(op)]);
    await a.sync.publishChangesToV5Cloud([]);
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow('Invalid remote V5 HLC');
    expect(b.db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
  });

  it('splits >48 KiB into bounded packs referenced by one delta and pulls every row over FTP', async () => {
    const ftp = await spawnFakeFtp();
    try {
      const storage = new FtpStorage({ host: ftp.host, port: ftp.port, useTls: false, username: 'local', password: 'local' }, 'bridge');
      const secrets = { kCid: randomBytes(32), masterKeys: new Map([[0, randomBytes(32)]]) };
      const source = database(2, diskPath('source.db')), target = database(2, diskPath('target.db'));
      const options = { repoId: 'multi', storage, secrets, maxPackPlaintextBytes: 16 * 1024 };
      const sender = new SyncV5RuntimeCoordinator({ ...options, deviceId: 'A', stateDb: source, databases: new Map([['vfs', source]]) });
      const receiver = new SyncV5RuntimeCoordinator({ ...options, deviceId: 'B', stateDb: target, databases: new Map([['vfs', target]]) });
      const changes = Array.from({ length: 12 }, (_, i) => change(`row-${i}`, { title: `${i}-${'数据'.repeat(900)}` }));
      expect(await sender.publishChangesToV5Cloud(changes)).toEqual({ published: 12 });
      const packs = (await storage.list('sync-v5/multi/packs/')).filter(info => info.key.endsWith('.pack'));
      expect(packs.length).toBeGreaterThan(3);
      for (const pack of packs) {
        expect(Number(pack.size)).toBeLessThanOrEqual(16 * 1024);
        expect(Number(pack.size)).toBeLessThan(FTP_RANGE_MAX_OBJECT_BYTES);
      }
      const indices = (await storage.list('sync-v5/multi/indices/')).filter(info => info.key.includes('/delta_'));
      expect(indices).toHaveLength(1);
      const index = decodeShardedIndex(Buffer.from(sender.unseal<{ binary: string }>((await storage.get(indices[0]!.key))!).binary, 'base64'));
      expect([...index.packKeys].sort()).toEqual(packs.map(pack => pack.key).sort());
      expect(new Set(index.entries.map(entry => entry.packTableIndex)).size).toBe(packs.length);
      expect(index.entries).toHaveLength(12);
      expect(await receiver.pullAndApplyFromV5Cloud()).toEqual({ applied: 12, downloadedEntries: 12 });
      for (const input of changes) expect(target.pluck('SELECT title FROM notes WHERE id=?', [input.record_id])).toBe((input.data as { title: string }).title);
      expect(await receiver.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    } finally { await ftp.server.close(); }
  });

  it('rejects an oversized atomic operation before uploading any pack', async () => {
    const f = setup(), a = f.device('A');
    const sender = new SyncV5RuntimeCoordinator({ ...a.options, maxPackPlaintextBytes: 1024 });
    await expect(sender.publishChangesToV5Cloud([change('big', { title: 'x'.repeat(2048) })])).rejects.toThrow('exceeds pack plaintext limit');
    expect(f.storage.keys().filter(key => key.endsWith('.pack') || key.includes('/heads/'))).toEqual([]);
    expect(a.db.pluck('SELECT count(*) FROM __sync_v5_runtime_ops')).toBe(0);
    expect(await sender.publishChangesToV5Cloud([change('small')])).toEqual({ published: 1 });
    const receiver = f.device('B');
    expect((await receiver.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(receiver.db.pluck("SELECT title FROM notes WHERE id='small'")).toBe('hello');
  });

  it('runs the production V5 entry through config, permit, collection, publication, download and audit', async () => {
    const f = setup(), a = f.device('A');
    await a.sync.publishChangesToV5Cloud([change('remote')]);
    const path = diskPath('production.db'), db = database(2, path);
    db.exec(`CREATE TABLE __change_log(id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,operation TEXT,changed_at TEXT,sync_version INTEGER);
      INSERT INTO notes(id,title) VALUES('local','production');
      INSERT INTO __change_log VALUES(1,'notes','local','INSERT','2026-01-01',0);
      CREATE TRIGGER notes_insert AFTER INSERT ON notes BEGIN
        INSERT INTO __change_log(table_name,record_id,operation,changed_at,sync_version) VALUES('notes',NEW.id,'INSERT','2026-01-01',0);
      END;`);
    const release = vi.fn(), acquire = vi.fn(() => ({ release })), audit = vi.fn();
    const config = { provider: 's3' as const }, load = vi.fn(async () => config), createStorage = vi.fn(async () => f.storage);
    const root = JSON.stringify({ repoId: 'repo', kCid: Buffer.from(f.secrets.kCid).toString('hex'),
      masterKeys: [...f.secrets.masterKeys].map(([epoch, key]) => [epoch, Buffer.from(key).toString('hex')]), contentEpoch: 0 });
    const ctx = {
      vfsDatabase: { isInMaintenanceMode: () => false },
      backup: { hydrateCloudConfig: vi.fn(), syncCommandPorts: () => ({ limiter: { tryAcquire: acquire }, saveSyncAudit: audit, loadHydratedCloudConfig: load }) },
      paths: { deviceId: async () => 'production' }, reflect: { get: (name: string) => name === 'settings' ? settings({ 'cloud_sync.v5_root': root }).store : undefined },
      syncProvider: { createStorage, setCancelToken: vi.fn(), clearCancelToken: vi.fn(), isSyncCancelled: () => false },
      storage: { database: () => db, pathOf: (name: string) => name === 'vfs' ? path : `${path}.${name}`,
        openFile: (file: string) => reopen(file), close },
      sync: { markSyncedWithTimestamp: (target: TestDatabase, ids: number[]) => { for (const id of ids) target.run('UPDATE __change_log SET sync_version=1 WHERE id=?', [id]); } },
      logger: () => ({ warn: vi.fn() }),
    } as unknown as SyncContext;
    const local = { tombstones: {}, workspaceCoordinator: null } as LocalSyncCommandPorts;
    f.storage.failHead = true;
    await expect(runSyncV5(ctx, local, 'both', null)).rejects.toThrow('network interrupted');
    expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(1);
    expect(db.pluck('SELECT count(*) FROM __sync_v5_runtime_ops')).toBe(1);
    expect(db.pluck('SELECT seq FROM __sync_v5_runtime_state WHERE device=?', ['production'])).toBe('1');
    const result = await runSyncV5(ctx, local, 'both', null);
    expect(result.changes_uploaded).toBe(1); expect(result.changes_downloaded).toBe(1);
    expect(db.pluck('SELECT count(*) FROM __sync_v5_runtime_ops')).toBe(1);
    expect(db.pluck('SELECT seq FROM __sync_v5_runtime_state WHERE device=?', ['production'])).toBe('1');
    expect(db.all('SELECT id FROM notes ORDER BY id')).toEqual([{ id: 'local' }, { id: 'remote' }]);
    expect(db.pluck('SELECT count(*) FROM __change_log WHERE sync_version=0')).toBe(0);
    expect(load).toHaveBeenCalledTimes(2); expect(createStorage).toHaveBeenCalledWith(config);
    expect(release).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls.map(([entry]) => entry.outcome.kind)).toEqual(['started', 'failed', 'started', 'complete']);
    const second = await runSyncV5(ctx, local, 'both', config);
    expect(second.changes_uploaded).toBe(0); expect(second.changes_downloaded).toBe(0);
    acquire.mockReturnValueOnce(null as never);
    await expect(runSyncV5(ctx, local, 'both', config)).rejects.toThrow('正在进行中');
    expect(createStorage).toHaveBeenCalledTimes(3);
    createStorage.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(runSyncV5(ctx, local, 'both', config)).rejects.toThrow('provider unavailable');
    expect(release).toHaveBeenCalledTimes(4);
    expect(audit.mock.calls.at(-1)?.[0].outcome.kind).toBe('failed');
  });

  it('preserves full-row offline edits to different known columns on both devices and a fresh bootstrap', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B'), c = f.device('C');
    for (const device of [a, b, c]) device.db.exec('ALTER TABLE notes ADD COLUMN summary TEXT');
    a.db.run("INSERT INTO notes(id,title,summary) VALUES('r','initial','initial')");
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'initial', summary: 'initial' })]);
    await b.sync.pullAndApplyFromV5Cloud();
    a.db.run("UPDATE notes SET title='A title'"); b.db.run("UPDATE notes SET summary='B summary'");
    f.advance(2000);
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'A title', summary: 'initial' }, 'vfs', 'notes', 'Update')]);
    f.advance(3000);
    await b.sync.publishChangesToV5Cloud([change('r', { title: 'initial', summary: 'B summary' }, 'vfs', 'notes', 'Update')]);
    await a.sync.pullAndApplyFromV5Cloud(); await b.sync.pullAndApplyFromV5Cloud(); await c.sync.pullAndApplyFromV5Cloud();
    for (const device of [a, b, c]) {
      expect(device.db.get('SELECT title,summary FROM notes')).toEqual({ title: 'A title', summary: 'B summary' });
      expect(device.db.pluck('SELECT count(*) FROM __sync_v5_column_versions')).toBe(2);
    }
  });

  it('recovers disk outbox, HLC, column versions and receipts after closing every SQLite handle', async () => {
    const f = setup(), path = diskPath('persistent.db'), db = database(2, path);
    const options = { repoId: 'repo', deviceId: 'disk', stateDb: db, databases: new Map([['vfs', db]]), storage: f.storage, secrets: f.secrets };
    const first = new SyncV5RuntimeCoordinator(options);
    db.run("INSERT INTO notes(id,title) VALUES('r','hello')");
    f.storage.failHead = true;
    await expect(first.publishChangesToV5Cloud([change()])).rejects.toThrow('network interrupted');
    close(db);
    const restored = reopen(path);
    const runtime = new SyncV5RuntimeCoordinator({ ...options, stateDb: restored, databases: new Map([['vfs', restored]]) });
    expect(runtime.incarnationId).toBe(first.incarnationId);
    await runtime.publishChangesToV5Cloud([]);
    close(restored);
    // Separate Electron/Node process proves the database, not JS memory, owns recovery state.
    const counts = execFileSync(process.execPath, ['-e', `const D=require('better-sqlite3');const db=new D(process.argv[1]);console.log(JSON.stringify([db.prepare('SELECT count(*) n FROM notes').get().n,db.prepare('SELECT count(*) n FROM __sync_v5_column_versions').get().n,db.prepare('SELECT count(*) n FROM __sync_v5_runtime_receipts').get().n]));db.close()`, path],
      { cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
    expect(JSON.parse(counts.trim())).toEqual([1, 1, 1]);
    const again = reopen(path);
    const resumed = new SyncV5RuntimeCoordinator({ ...options, stateDb: again, databases: new Map([['vfs', again]]) });
    expect(await resumed.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
  });

  it('rereads a newer head when compaction deletes an index after the reader captured the old head', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    const writer = new SyncV5RuntimeCoordinator({ ...a.options, supersededRetentionGenerations: 0 });
    await writer.publishChangesToV5Cloud([change('0')]);
    const oldIndices = f.storage.keys().filter(key => key.endsWith('.dsix'));
    const originalGet = f.storage.get.bind(f.storage);
    let raced = false, reads = 0;
    f.storage.get = async key => {
      const bytes = await originalGet(key);
      if (key.includes('/heads/')) {
        reads++;
        if (!raced) {
          raced = true;
          for (let i = 1; i <= 9; i++) await writer.publishChangesToV5Cloud([change(String(i))]);
        }
      }
      return bytes;
    };
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(10);
    expect(reads).toBeGreaterThan(1);
    for (const key of oldIndices) expect(f.storage.keys()).not.toContain(key);
    expect(b.db.pluck('SELECT count(*) FROM notes')).toBe(10);
  });

  it('retains two compaction generations across writer restarts and keeps head metadata bounded', async () => {
    const f = setup(), a = f.device('A');
    await a.sync.publishChangesToV5Cloud([change('0')]);
    const initialIndices = f.storage.keys().filter(key => key.endsWith('.dsix'));
    for (let i = 1; i < 19; i++) {
      const writer = new SyncV5RuntimeCoordinator(a.options);
      await writer.publishChangesToV5Cloud([change(String(i))]);
    }
    for (const key of initialIndices) expect(f.storage.keys()).toContain(key);
    for (let i = 19; i < 37; i++) await a.sync.publishChangesToV5Cloud([change(String(i))]);
    for (const key of initialIndices) expect(f.storage.keys()).not.toContain(key);
    const head = f.storage.keys().find(key => key.includes('/heads/'))!;
    expect(a.sync.unseal<{ refs?: unknown[] }>(f.storage.bytes(head)!).refs).toBeUndefined();
    const c = f.device('C');
    expect((await c.sync.pullAndApplyFromV5Cloud()).applied).toBe(37);
  });

  it('rejects a forged pairing anchor before receiving business data or saving keys', async () => {
    const f = setup(), a = f.device('A');
    await a.sync.publishChangesToV5Cloud([change()]);
    const offer = await a.sync.createPairingOfferV5({ sourceSettings: settings().store, anchor: await a.sync.pairingAnchorV5('b'.repeat(64)), cloudConfig: { provider: 's3' } });
    const decoded = decodeDSPAIR2Pairing(offer.packet, offer.secret);
    decoded.repoHeadAnchor.repoHeadSha256 = createHash('sha256').update('forged').digest('hex');
    const forged = createDSPAIR2Pairing(decoded);
    const db = database(2, diskPath('rejected.db')), target = settings();
    await expect(pairAndBootstrapDeviceV5({ ...forged, pin: offer.pin, targetSettings: target.store,
      target: { deviceId: 'C', stateDb: db, databases: new Map([['vfs', db]]) }, createStorage: async () => f.storage })).rejects.toThrow('anchor mismatch');
    expect(db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(target.values.size).toBe(0);
  });

  it('preserves native range readers and supports legacy providers without native ranges', async () => {
    const native = new RangeStorage(); expect(storageWithV5Ranges(native)).toBe(native);
    const legacy = new MemoryStorage(); await legacy.put('pack', new Uint8Array([1, 2, 3, 4]));
    expect(await storageWithV5Ranges(legacy).getRange('pack', 1, 2)).toEqual(new Uint8Array([2, 3]));
  });

  it('keeps explicit per-column causal versions and never treats field metadata as a business column', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([change()]);
    const version = a.db.one<{ col_hlc: string; col_dev: string }>('SELECT * FROM __sync_v5_column_versions');
    f.advance(9000);
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'hello', __sync_field_deltas: { title: { hlc: version.col_hlc, dev: version.col_dev } } }, 'vfs', 'notes', 'Update')]);
    await b.sync.pullAndApplyFromV5Cloud();
    expect(b.db.one<{ col_hlc: string }>('SELECT * FROM __sync_v5_column_versions').col_hlc).toBe(version.col_hlc);
    expect(readUnknownFieldsForRoundTrip(b.db, 'notes', 'r').values).toEqual({});
  });

  it('bounds missing-index retries at three and does not acknowledge a damaged head', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([change()]);
    const originalGet = f.storage.get.bind(f.storage);
    let headReads = 0;
    f.storage.get = async key => {
      if (key.includes('/heads/')) headReads++;
      if (key.endsWith('.dsix')) throw Object.assign(new Error('not found'), { value: { type: 'NotFound' } });
      return originalGet(key);
    };
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow('Missing committed V5 index');
    expect(headReads).toBe(4);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
  });

  it('applies each database route to its own SQLite connection', async () => {
    const f = setup(), a = f.device('A');
    const vfs = database(), chat = database(), mistakes = database();
    const b = new SyncV5RuntimeCoordinator({ ...a.options, deviceId: 'B', stateDb: vfs,
      databases: new Map([['vfs', vfs], ['chat_v2', chat], ['mistakes', mistakes]]) });
    await a.sync.publishChangesToV5Cloud([change('n'), change('c', { title: 'chat' }, 'chat_v2', 'chat_v2_sessions'),
      change('m', { title: 'mistake' }, 'mistakes', 'mistakes')]);
    expect((await b.pullAndApplyFromV5Cloud()).applied).toBe(3);
    expect(vfs.pluck('SELECT count(*) FROM notes')).toBe(1);
    expect(vfs.pluck('SELECT count(*) FROM chat_v2_sessions')).toBe(0);
    expect(chat.pluck('SELECT count(*) FROM chat_v2_sessions')).toBe(1);
    expect(chat.pluck('SELECT count(*) FROM mistakes')).toBe(0);
    expect(mistakes.pluck('SELECT count(*) FROM mistakes')).toBe(1);
    expect(mistakes.pluck('SELECT count(*) FROM notes')).toBe(0);
  });
  it('routes EngineChange batches across vfs, chat_v2, mistakes and third-party tables', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([
      change('n', { title: '笔记' }), change('c', { title: '会话' }, 'chat_v2', 'chat_v2_sessions'),
      change('m', { title: '错题' }, 'mistakes', 'mistakes'), change('p', { title: '插件' }, 'vfs', 'plugin_cards'),
    ]);
    expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 4, downloadedEntries: 4 });
    for (const table of ['notes', 'chat_v2_sessions', 'mistakes', 'plugin_cards']) expect(b.db.pluck(`SELECT count(*) FROM ${table}`)).toBe(1);
    expect(b.db.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(4);
  });

  it('converges v2 -> v1 known-column edit -> v2 without rewriting opaque register versions', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B', 1), c = f.device('C');
    a.db.run('INSERT INTO notes(id,title,future) VALUES(?,?,?)', ['r', 'old', '新字段\u0000原文']);
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'old', future: '新字段\u0000原文' })]);
    await b.sync.pullAndApplyFromV5Cloud();
    const before = readUnknownFieldsForRoundTrip(b.db, 'notes', 'r');
    expect(before.values.future).toBe('新字段\u0000原文');
    b.db.run("UPDATE notes SET title='edited by v1' WHERE id='r'");
    f.advance(2000);
    await b.sync.publishChangesToV5Cloud([change('r', { title: 'edited by v1' }, 'vfs', 'notes', 'Update')]);
    await a.sync.pullAndApplyFromV5Cloud(); await c.sync.pullAndApplyFromV5Cloud();
    const expected = { id: 'r', title: 'edited by v1', future: '新字段\u0000原文' };
    expect(a.db.get('SELECT * FROM notes')).toEqual(expected);
    expect(c.db.get('SELECT * FROM notes')).toEqual(expected);
    expect(readUnknownFieldsForRoundTrip(b.db, 'notes', 'r')).toEqual(before);
  });

  it('rehydrates v1 after ALTER TABLE with no repeat pack requests', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B', 1);
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'known', future: 'restored' })]);
    await b.sync.pullAndApplyFromV5Cloud();
    b.db.exec('ALTER TABLE notes ADD COLUMN future TEXT');
    f.storage.ranges = [];
    expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    expect(b.db.get('SELECT title,future FROM notes')).toEqual({ title: 'known', future: 'restored' });
    expect(readUnknownFieldsForRoundTrip(b.db, 'notes', 'r').values).toEqual({});
    expect(f.storage.ranges).toEqual([]);
    const original = b.db.one<{ col_hlc: string }>("SELECT col_hlc FROM __sync_v5_column_versions WHERE col_name='future'");
    f.advance(9000);
    await b.sync.publishChangesToV5Cloud([change('r', { title: 'known', future: 'restored' }, 'vfs', 'notes', 'Update')]);
    expect(b.db.one<{ col_hlc: string }>("SELECT col_hlc FROM __sync_v5_column_versions WHERE col_name='future'")).toEqual(original);
  });

  it('excludes local drafts, installation seeds and unreferenced version bodies when capturing a journal', async () => {
    const f = setup(), { options, db } = f.device('A');
    const chat = database(), mistakes = database();
    const sync = new SyncV5RuntimeCoordinator({ ...options, databases: new Map([['vfs', db], ['chat_v2', chat], ['mistakes', mistakes]]) });
    for (const target of [db, chat, mistakes]) localLogs(target);
    chat.exec(`ALTER TABLE chat_v2_sessions ADD COLUMN metadata_json TEXT;
      INSERT INTO chat_v2_sessions(id,title,metadata_json) VALUES ('draft',null,'{"chatV2Draft":{"hidden":true}}'),('visible','kept',null);
      INSERT INTO __change_log VALUES(1,'chat_v2_sessions','draft','INSERT','2026-01-01',0),
        (2,'chat_v2_sessions','visible','INSERT','2026-01-01',0)`);
    mistakes.exec(`CREATE TABLE anki_decks(id TEXT PRIMARY KEY,name TEXT,description TEXT,config_json TEXT,deleted_at TEXT,
        created_at TEXT,device_id TEXT,local_version INTEGER);
      INSERT INTO anki_decks VALUES ('deck_default','Default','Default flashcard deck for FSRS reviews',
        '{"desired_retention":0.9}',NULL,'2026-07-09T00:00:00Z',NULL,0);
      INSERT INTO __change_log VALUES(1,'anki_decks','deck_default','INSERT','2026-01-01',0)`);
    db.exec(`CREATE TABLE resources(id TEXT PRIMARY KEY,data TEXT);
      CREATE TABLE mindmap_versions(resource_id TEXT);
      INSERT INTO mindmap_versions VALUES ('archived');
      INSERT INTO resources VALUES ('archived','private-text');
      INSERT INTO __change_log VALUES(1,'resources','archived','UPDATE','2026-01-01',0)`);
    sync.captureUnboundLocalChangeLogs();
    const ids = () => db.all<{ payload: string }>('SELECT payload FROM __sync_v5_runtime_ops ORDER BY seq')
      .map(row => parseSyncChange(decodeV5Json<V5RuntimeOperation>(row.payload).change).record_id);
    expect(ids()).toEqual(['visible']);
    chat.run("UPDATE chat_v2_sessions SET title='now visible' WHERE id='draft'");
    sync.captureUnboundLocalChangeLogs();
    expect(ids()).toEqual(['visible', 'draft']);
  });

  it('rejects direct local-only inputs before assigning sequences and allows an ordinary retry', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    const remove = (table: string) => change('private-key', null, 'vfs', table, 'Delete');
    for (const blocked of [
      remove('__plugin_sync_records'), remove('study_time_daily'),
      { ...remove('__plugin_sync_records'), change_log_id: 13 },
      remove('SQLITE_SEQUENCE'), remove('Study_Time_Daily'),
    ]) {
      await expect(a.sync.publishChangesToV5Cloud([change('one'), blocked]))
        .rejects.toThrow(/^\[E_SYNC_V5_LOCAL_INPUT\] (?!.*private-key)/);
    }
    expect(a.db.pluck('SELECT seq FROM __sync_v5_runtime_state')).toBe('0');
    const result = await a.sync.publishChangesToV5Cloud([
      change('one'), change('two', { title: 'ok' }, 'vfs', 'plugin_cards'),
    ]);
    expect(result).toEqual({ published: 2 });
    expect(a.db.all('SELECT seq FROM __sync_v5_runtime_ops ORDER BY seq')).toEqual([{ seq: '1' }, { seq: '2' }]);
    expect(a.db.pluck('SELECT count(*) FROM __sync_v5_change_log_bindings_v2')).toBe(0);
    expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 2, downloadedEntries: 2 });
    expect(b.db.pluck('SELECT title FROM plugin_cards')).toBe('ok');
    expect(b.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(0);
  });

  it.each([
    { writer: 'A', attempted: 0, captured: 0 },
    { writer: 'A', attempted: 1, captured: 1 },
    { writer: 'old', attempted: 0, captured: 1 },
    { writer: 'old', attempted: 1, captured: 1 },
  ])('stops before changing an outbox with a private operation from $writer (attempted=$attempted)', async ({ writer, attempted, captured }) => {
    const f = setup(), { db, options, sync } = f.device('A');
    localLogs(db);
    db.exec(`INSERT INTO __change_log VALUES(1,'__plugin_sync_records','private-key','DELETE','2026-01-01',0);
      INSERT INTO notes(id,title) VALUES ('next','ordinary')`);
    // The plugin table itself no longer exists. Only the old outbound payload identifies it.
    const incarnation = writer === 'A' ? sync.incarnationId : 'retired';
    const hlc = new Hlc(1000n, 0).toString();
    const input = { ...change('private-key', null, 'vfs', '__plugin_sync_records', 'Delete'),
      change_log_id: 1, changed_at: hlc, source_device_id: writer, source_seq: 1n };
    const payload = encodeV5Json({ deviceId: writer, incarnationId: incarnation, seq: 1n,
      change: serializeSyncChange(input), versions: {} });
    insertV5RuntimeOp(db, 'repo', writer, incarnation, '1', payload);
    if (writer === 'A') updateV5RuntimeSeqAndHlc(db, '1', hlc, 'repo', writer);
    db.run('UPDATE __sync_v5_runtime_ops SET head_attempted=?,local_captured=?', [attempted, captured]);
    const writes = vi.spyOn(f.storage, 'put');
    const snapshot = () => ['__sync_v5_runtime_ops', '__sync_v5_runtime_state', '__sync_v5_change_log_bindings_v2',
      '__sync_v5_runtime_receipts', '__change_log', '__sync_applied_ops'].map(table => db.all(`SELECT * FROM ${table}`));
    const before = snapshot();
    const blocked = /^\[E_SYNC_V5_LOCAL_OUTBOX\] (?!.*private-key)/;
    await expect(sync.publishChangesToV5Cloud([change('new')])).rejects.toThrow(blocked);
    const restarted = new SyncV5RuntimeCoordinator(options);
    await expect(restarted.pullAndApplyFromV5Cloud()).rejects.toThrow(blocked);
    expect(() => restarted.captureUnboundLocalChangeLogs()).toThrow(blocked);
    expect(writes).not.toHaveBeenCalled();
    expect(db.pluck("SELECT count(*) FROM sqlite_master WHERE name='__sync_v5_unconfirmed_head_records'")).toBe(0);
    expect(snapshot()).toEqual(before);
    // A different repository on the same device must remain usable.
    const other = new SyncV5RuntimeCoordinator({ ...options, repoId: 'other' });
    expect(await other.publishChangesToV5Cloud([change('safe')])).toEqual({ published: 1 });
  });

  it('quarantines a remote delete of a backup-only table and keeps local study time intact', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    for (const db of [a.db, b.db]) db.exec('CREATE TABLE study_time_daily(date TEXT PRIMARY KEY,seconds INTEGER,updated_at INTEGER)');
    b.db.run("INSERT INTO study_time_daily VALUES('2026-01-01',2400,1)");
    // Only the legacy sender sees a registry that predates the backup-only classification.
    const legacy = registry.syncClassificationRegistry().filter(row => row.table_name !== 'study_time_daily');
    const senderRegistry = vi.spyOn(registry, 'syncClassificationRegistry').mockReturnValue(legacy);
    try {
      expect(await a.sync.publishChangesToV5Cloud([change('2026-01-01', null, 'vfs', 'study_time_daily', 'Delete')]))
        .toEqual({ published: 1 });
    } finally {
      senderRegistry.mockRestore();
    }
    expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 1 });
    expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    expect(b.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(1);
    expect(b.db.pluck('SELECT seconds FROM study_time_daily')).toBe(2400);
  });

  it('quarantines unknown tables and replays after schema installation without redownloading', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    a.db.exec('CREATE TABLE future_table(id TEXT PRIMARY KEY,title TEXT)');
    await a.sync.publishChangesToV5Cloud([change('x', { title: 'not lost' }, 'vfs', 'future_table')]);
    await b.sync.pullAndApplyFromV5Cloud();
    expect(b.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(1);
    expect(b.db.pluck('SELECT count(*) FROM __sync_unknown_op_log')).toBe(1);
    b.db.exec('CREATE TABLE future_table(id TEXT PRIMARY KEY,title TEXT)'); f.storage.ranges = [];
    await b.sync.pullAndApplyFromV5Cloud();
    expect(b.db.pluck('SELECT title FROM future_table')).toBe('not lost');
    expect(b.db.pluck('SELECT count(*) FROM __sync_quarantine_records')).toBe(0);
    expect(f.storage.ranges).toEqual([]);
  });

  it('maintains monotonic 48-bit HLC and durable per-incarnation sequences on restart/rollback', async () => {
    const f = setup(), a = f.device('A');
    await a.sync.publishChangesToV5Cloud([change('1'), change('2')]);
    f.advance(1);
    const restarted = new SyncV5RuntimeCoordinator(a.options);
    expect(restarted.incarnationId).toBe(a.sync.incarnationId);
    await restarted.publishChangesToV5Cloud([change('3')]);
    const ops = a.db.all<{ payload: string }>('SELECT payload FROM __sync_v5_runtime_ops ORDER BY seq').map(row => JSON.parse(row.payload));
    expect(ops.map(op => op.seq)).toEqual([1, 2, 3]);
    const clocks = ops.map(op => Hlc.parse(JSON.parse(op.change).changed_at)!);
    expect(clocks[1]!.toU64()).toBeGreaterThan(clocks[0]!.toU64());
    expect(clocks[2]!.toU64()).toBeGreaterThan(clocks[1]!.toU64());
    expect(clocks[2]!.millis).toBeLessThan(1n << 48n);
  });

  it('does not advance a sparse contiguous vector across missing source sequences', () => {
    const tree = new DeduplicatedIntervalTree();
    tree.add('A@i', 3n); tree.add('A@i', 1n);
    expect(tree.contiguous('A@i')).toBe(1n);
    expect(tree.has('A@i', 2n)).toBe(false);
    tree.add('A@i', 2n); tree.add('A@i', 2n);
    expect(tree.contiguous('A@i')).toBe(3n);
  });

  it('rolls 20 delta rounds into <=9 live indices plus retained generations and reads only missing entries', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    for (let i = 1; i <= 20; i++) {
      f.advance(i * 1000);
      await a.sync.publishChangesToV5Cloud([change(String(i), { title: `round ${i}` })]);
      f.storage.ranges = [];
      expect(await b.sync.pullAndApplyFromV5Cloud()).toEqual({ applied: 1, downloadedEntries: 1 });
      expect(f.storage.ranges.filter(range => range.offset !== 0)).toHaveLength(1);
      expect(f.storage.keys().filter(key => key.endsWith('.dsix')).length).toBeLessThanOrEqual(29);
    }
    expect(b.db.pluck('SELECT count(*) FROM notes')).toBe(20);
    const c = f.device('C');
    expect((await c.sync.pullAndApplyFromV5Cloud()).applied).toBe(20);
    expect(c.db.all('SELECT * FROM notes ORDER BY id')).toEqual(b.db.all('SELECT * FROM notes ORDER BY id'));
  });

  it('restores dedup receipts across coordinator restarts and performs zero pack requests', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([change()]); await b.sync.pullAndApplyFromV5Cloud();
    f.storage.ranges = [];
    const restarted = new SyncV5RuntimeCoordinator(b.options);
    expect(await restarted.pullAndApplyFromV5Cloud()).toEqual({ applied: 0, downloadedEntries: 0 });
    expect(f.storage.ranges).toEqual([]);
    expect(restarted.versionVector.get(`A@${a.sync.incarnationId}`)?.contiguousSeq).toBe(1n);
  });

  it('authenticates every frame of a >64KiB row, rejects corruption and retries without acknowledgement', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    const text = '数据'.repeat(50_000);
    await a.sync.publishChangesToV5Cloud([change('large', { title: text })]);
    const key = f.storage.keys().find(key => key.endsWith('.pack'))!;
    const original = f.storage.bytes(key)!; const corrupt = original.slice(); corrupt[corrupt.length - 1]! ^= 1;
    await f.storage.put(key, corrupt);
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow();
    expect(b.db.pluck('SELECT count(*) FROM notes')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
    await f.storage.put(key, original);
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(b.db.pluck('SELECT title FROM notes')).toBe(text);
  });

  it.each([null, '__sync_v5_unconfirmed_heads', '__sync_v5_head_intents'])(
    'retries a failed cloud-head commit with unchanged operation identity (legacy table: %s)', async legacy => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    f.storage.failHead = true;
    await expect(a.sync.publishChangesToV5Cloud([change()])).rejects.toThrow('network interrupted');
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(0);
    if (legacy) {
      a.db.exec(`CREATE TABLE ${legacy}(repo TEXT,device TEXT,commit_json TEXT);
        DROP INDEX __sync_v5_pending_ops;
        ALTER TABLE __sync_v5_runtime_ops DROP COLUMN head_attempted;`);
      a.db.run(`INSERT INTO ${legacy} VALUES('repo','A',?)`, [
        JSON.stringify({ ops: [{ incarnationId: a.sync.incarnationId, seq: '1' }] }),
      ]);
    }
    const restarted = new SyncV5RuntimeCoordinator(a.options);
    expect(restarted.versionVector.get(`A@${a.sync.incarnationId}`)?.contiguousSeq).toBe(0n);
    expect(a.db.pluck('SELECT head_attempted FROM __sync_v5_runtime_ops')).toBe(1);
    if (legacy) expect(a.db.pluck(`SELECT count(*) FROM ${legacy}`)).toBe(0);
    expect(await restarted.publishChangesToV5Cloud([])).toEqual({ published: 1 });
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
    expect(a.db.pluck('SELECT count(*) FROM __sync_v5_runtime_ops')).toBe(1);
    expect(f.storage.keys().filter(key => key.endsWith('.pack'))).toHaveLength(1);
  });

  it('preserves delete floors and opaque concurrent edits byte-for-byte in every head arrival order', async () => {
    const f = setup(), a = f.device('A'), d = f.device('D'), e = f.device('E');
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'obsolete', future: 'obsolete' })]);
    await d.sync.pullAndApplyFromV5Cloud(); await e.sync.pullAndApplyFromV5Cloud();
    f.advance(2000); await d.sync.publishChangesToV5Cloud([change('r', null, 'vfs', 'notes', 'Delete')]);
    f.advance(3000); await e.sync.publishChangesToV5Cloud([change('r', { future: 'survives' }, 'vfs', 'notes', 'Update')]);
    const heads = f.storage.keys().filter(key => key.includes('/heads/'));
    const packets = new Map(heads.map(key => [key, f.storage.bytes(key)!]));
    const states: string[] = [];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const target = f.device(`old${states.length}`, 1);
      for (const key of heads) f.storage.files.delete(key);
      for (const i of order) { await f.storage.put(heads[i]!, packets.get(heads[i]!)!); await target.sync.pullAndApplyFromV5Cloud(); }
      expect(target.db.get('SELECT * FROM notes')).toBeUndefined();
      const meta = target.db.one<{ floor_deleted_hlc: string; col_versions_json: string }>('SELECT * FROM __sync_row_meta');
      expect(Hlc.parse(meta.floor_deleted_hlc)!.millis).toBe(2000n);
      const opaque = readUnknownFieldsForRoundTrip(target.db, 'notes', 'r');
      expect(opaque.values).toEqual({ future: 'survives' });
      // Compare raw register bytes as well as values; receipt times are deliberately not state.
      states.push(JSON.stringify({ row: target.db.get('SELECT * FROM notes') ?? null, floor: meta.floor_deleted_hlc,
        versions: JSON.parse(meta.col_versions_json), opaque }));
    }
    for (const state of states) expect(state).toBe(states[0]);
  });

  it('pairs a disk SQLite receiver using only transported bytes and independently created storage', async () => {
    const f = setup(), a = f.device('A');
    await a.sync.publishChangesToV5Cloud([change('r', { title: 'bootstrap', future: 'v2' })]);
    const source = settings({ 'cloud_storage.config.safe_v1': '{"provider":"s3"}', cloud_storage_credentials: 'credentials',
      vendor_configs: '[{"id":"builtin-test"}]', 'builtin-test.api_key': 'test-only-ai-key' });
    const target = settings();
    const path = diskPath('receiver.db'), db = database(2, path);
    const anchor = await a.sync.pairingAnchorV5('b'.repeat(64));
    const offer = JSON.parse(JSON.stringify(await a.sync.createPairingOfferV5({ sourceSettings: source.store, anchor,
      cloudConfig: { provider: 's3', root: 'independent-root' } })));
    // Distinct provider instance, with no reference to sender storage or keys.
    const objects = f.storage.keys().map(key => [key, f.storage.bytes(key)!] as const);
    let created = 0;
    const result = await pairAndBootstrapDeviceV5({ ...offer, targetSettings: target.store,
      target: { deviceId: 'C', stateDb: db, databases: new Map([['vfs', db]]) },
      createStorage: async config => {
        expect(config.root).toBe('independent-root'); created++;
        const remote = new RangeStorage(); for (const [key, bytes] of objects) await remote.put(key, bytes.slice()); return remote;
      } });
    expect(created).toBe(1);
    expect(result.sync.applied).toBe(1);
    expect(target.values.get('cloud_storage.config.safe_v1')).toBe('{"provider":"s3"}');
    expect(target.values.get('builtin-test.api_key')).toBe('test-only-ai-key');
    expect(target.values.get('cloud_sync.v5_root')).toContain(Buffer.from(f.secrets.kCid).toString('hex'));
    expect(db.get('SELECT * FROM notes')).toEqual({ id: 'r', title: 'bootstrap', future: 'v2' });
    expect(result.coordinator.incarnationId).not.toBe(a.sync.incarnationId);
    expect(f.storage.keys().some(key => f.storage.text(key)?.includes('test-only-ai-key'))).toBe(false);
    close(db);
    const restored = reopen(path);
    expect(restored.pluck('SELECT title FROM notes')).toBe('bootstrap');
  });

  it('leaves no receipt when SQLite materialization fails and retries the same frame after repair', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    b.db.exec("CREATE TRIGGER reject_notes BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT,'disk simulation'); END");
    await a.sync.publishChangesToV5Cloud([change()]);
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow('disk simulation');
    expect(b.db.pluck('SELECT count(*) FROM __sync_applied_ops')).toBe(0);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
    b.db.exec('DROP TRIGGER reject_notes');
    expect((await b.sync.pullAndApplyFromV5Cloud()).applied).toBe(1);
  });

  it('rejects a corrupted committed DSIX before requesting any pack frames', async () => {
    const f = setup(), a = f.device('A'), b = f.device('B');
    await a.sync.publishChangesToV5Cloud([change()]);
    const index = f.storage.keys().find(key => key.endsWith('.dsix'))!;
    const bytes = f.storage.bytes(index)!;
    const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'));
    const ciphertext = Buffer.from(envelope.bytes, 'base64'); ciphertext[ciphertext.length - 1]! ^= 1;
    envelope.bytes = ciphertext.toString('base64');
    await f.storage.put(index, Buffer.from(JSON.stringify(envelope)));
    f.storage.ranges = [];
    await expect(b.sync.pullAndApplyFromV5Cloud()).rejects.toThrow();
    expect(f.storage.ranges).toEqual([]);
    expect(b.db.pluck('SELECT count(*) FROM __sync_v5_runtime_receipts')).toBe(0);
  });
});

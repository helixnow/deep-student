import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import { verifyDatabaseAssets, verifyManagedDataSnapshot } from '../repository/backup-verify.ts';
import { createBackup, listBackups, verifyWithAssets } from '../src/backup-manager.ts';
import { MANIFEST_FILENAME, saveManifest } from '../src/manifest.ts';
import { DATABASE_IDS } from '../src/migrations.ts';
import { validateImportedBackupDir } from '../src/zip/ManifestValidator.ts';
import { createBackupHost, createDatabaseFile, hostBackupRoot, sha256, waitForJob } from './helpers.ts';

const EXPECTED_ERROR = '无法验证受管插件数据，请保留原始备份并检查兼容版本';
const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface EnvelopeSeed {
  pluginId: string;
  namespace: string;
  key: string;
  revision: string;
  ancestors: string[];
  schemaVersion: number;
  minWriterVersion: number;
  deleted: boolean;
  value: Record<string, unknown> | null;
}

const CREATE_MANAGED_TABLE_SQL = `CREATE TABLE IF NOT EXISTS __managed_data (
  plugin TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL,
  branches TEXT NOT NULL, count INTEGER NOT NULL, size INTEGER NOT NULL, retired TEXT NOT NULL,
  PRIMARY KEY (plugin, namespace, key)
) WITHOUT ROWID`;

function insertManagedRow(
  db: SqlExecutor,
  records: EnvelopeSeed[],
  retired: [string, string][] = [],
): void {
  db.exec(CREATE_MANAGED_TABLE_SQL);
  const first = records[0]!;
  const branches = JSON.stringify(records);
  const size = utf8Bytes(branches) - records.length - 1;
  db.run(
    `INSERT OR REPLACE INTO __managed_data (plugin, namespace, key, branches, count, size, retired)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [first.pluginId, first.namespace, first.key, branches, records.length, size, JSON.stringify(retired)],
  );
}

function seedHealthyManagedRecords(db: SqlExecutor): void {
  const goalPrev: EnvelopeSeed = {
    pluginId: 'example.study-goal',
    namespace: 'goals',
    key: 'daily-2026-12-25',
    revision: 'goal-r1',
    ancestors: [],
    schemaVersion: 1,
    minWriterVersion: 1,
    deleted: false,
    value: { completed: 20, target: 90 },
  };
  const goalCurrent: EnvelopeSeed = {
    pluginId: 'example.study-goal',
    namespace: 'goals',
    key: 'daily-2026-12-25',
    revision: 'goal-r2',
    ancestors: ['goal-r1'],
    schemaVersion: 2,
    minWriterVersion: 1,
    deleted: false,
    value: { completed: 35, target: 90, label: '每日学习目标' },
  };
  insertManagedRow(db, [goalCurrent], [['goal-r1', digestOf(goalPrev)]]);

  // Concurrent live branches on a recall-deck card
  const deckBranchA: EnvelopeSeed = {
    pluginId: 'fieldnotes.recall-deck',
    namespace: 'cards',
    key: 'card-live-1',
    revision: 'deck-r2a',
    ancestors: ['deck-r1'],
    schemaVersion: 2,
    minWriterVersion: 1,
    deleted: false,
    value: { front: 'Recall prompt', intervalDays: 6 },
  };
  const deckBranchB: EnvelopeSeed = {
    pluginId: 'fieldnotes.recall-deck',
    namespace: 'cards',
    key: 'card-live-1',
    revision: 'deck-r2b',
    ancestors: ['deck-r1'],
    schemaVersion: 2,
    minWriterVersion: 1,
    deleted: false,
    value: { front: 'Recall prompt', intervalDays: 8 },
  };
  insertManagedRow(db, [deckBranchA, deckBranchB], [['deck-r1', 'a'.repeat(64)]]);

  // Tombstone record on recall-deck
  const deckTombstone: EnvelopeSeed = {
    pluginId: 'fieldnotes.recall-deck',
    namespace: 'cards',
    key: 'card-deleted-1',
    revision: 'deck-del-r2',
    ancestors: ['deck-del-r1'],
    schemaVersion: 2,
    minWriterVersion: 2,
    deleted: true,
    value: null,
  };
  insertManagedRow(db, [deckTombstone], [['deck-del-r1', 'b'.repeat(64)]]);
}

async function setupBackupEnv() {
  let storage!: ReturnType<typeof createStorageService>;
  const { host } = await createBackupHost({
    storageFactory: baseDir => (storage = createStorageService({ baseDir, dataLocalDir: baseDir })),
  });
  onTestFinished(async () => {
    await host.dispose();
    storage.dispose();
  });
  for (const id of DATABASE_IDS) createDatabaseFile(storage.pathOf(id));
  const { activeDir } = storage.locations;
  const context = { ctx: host.ctx, activeDir, baseDir: host.app.dataDir, backupRoot: hostBackupRoot(host) };
  return { host, storage, context };
}

const full = { includeAssets: true, requireFull: true };

describe('self-contained managed data backup verification', () => {
  it('passes cleanly on ordinary mistakes.db without __managed_data and on healthy retained managed records', async () => {
    const { host, storage, context } = await setupBackupEnv();
    const mistakes = storage.database('mistakes');

    expect(() => verifyManagedDataSnapshot(mistakes)).not.toThrow();
    const cleanBackup = await createBackup(context, full);
    expect(cleanBackup.snapshot_kind).toBe('full');
    expect((await verifyWithAssets(host.ctx, context.backupRoot, cleanBackup)).isValid).toBe(true);

    seedHealthyManagedRecords(mistakes);
    expect(() => verifyManagedDataSnapshot(mistakes)).not.toThrow();
    const pilotBackup = await createBackup(context, full);
    expect((await verifyWithAssets(host.ctx, context.backupRoot, pilotBackup)).isValid).toBe(true);
    await expect(validateImportedBackupDir(host.ctx, join(context.backupRoot, pilotBackup.backup_id), true)).resolves.toBeDefined();
  });

  it('scans all __managed_data rows without any pagination limit and rejects corruption in tail rows', async () => {
    const { storage } = await setupBackupEnv();
    const mistakes = storage.database('mistakes');
    mistakes.exec(CREATE_MANAGED_TABLE_SQL);

    // Insert 260 rows (beyond any common 50/100/200 default page limit) across two plugins.
    const totalRows = 260;
    for (let i = 0; i < totalRows; i++) {
      const idx = String(i).padStart(4, '0');
      const record: EnvelopeSeed = {
        pluginId: i % 2 === 0 ? 'example.study-goal' : 'fieldnotes.recall-deck',
        namespace: 'items',
        key: `k-${idx}`,
        revision: `rev-${idx}`,
        ancestors: [],
        schemaVersion: 1,
        minWriterVersion: 1,
        deleted: false,
        value: { index: i },
      };
      insertManagedRow(mistakes, [record]);
    }
    expect(mistakes.pluck<number>('SELECT COUNT(*) FROM __managed_data')).toBe(totalRows);
    expect(() => verifyManagedDataSnapshot(mistakes)).not.toThrow();

    // Corrupt only the final tail row (sorted last by plugin, namespace, key).
    mistakes.run(
      "UPDATE __managed_data SET retired = '{TAIL_CORRUPT' WHERE plugin = 'fieldnotes.recall-deck' AND key = 'k-0259'",
    );
    expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);
  });

  it('rejects every malformed, inconsistent or over-quota __managed_data state with the exact user message', async () => {
    const { storage } = await setupBackupEnv();
    const mistakes = storage.database('mistakes');
    const validBase: EnvelopeSeed = {
      pluginId: 'example.study-goal',
      namespace: 'goals',
      key: 'k1',
      revision: 'r2',
      ancestors: ['r1'],
      schemaVersion: 2,
      minWriterVersion: 1,
      deleted: false,
      value: { completed: 35, target: 90 },
    };

    const resetValid = () => {
      mistakes.exec('DROP TABLE IF EXISTS __managed_data');
      insertManagedRow(mistakes, [validBase], [['r1', 'a'.repeat(64)]]);
    };

    // 1. Broken retired JSON & semantic retired violations
    for (const badRetired of [
      '{broken',
      'null',
      '{}',
      JSON.stringify([null]),
      JSON.stringify([['r1']]),
      JSON.stringify([['r1', 'a'.repeat(63)]]),
      JSON.stringify([['r1', 'z'.repeat(64)]]),
      JSON.stringify([['r1', 'a'.repeat(64)], ['r1', 'a'.repeat(64)]]),
      JSON.stringify([['r2', 'a'.repeat(64)]]),
      JSON.stringify([['unrelated', 'a'.repeat(64)]]),
    ]) {
      resetValid();
      mistakes.run('UPDATE __managed_data SET retired = ?', [badRetired]);
      expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);
    }

    // 2. Broken branches JSON, count/size mismatch, empty branches, PK mismatch
    for (const mutate of [
      () => mistakes.run('UPDATE __managed_data SET branches = ?', ['{not-json']),
      () => mistakes.run('UPDATE __managed_data SET branches = ?, count = 0, size = 0', ['[]']),
      () => mistakes.run('UPDATE __managed_data SET count = count + 1'),
      () => mistakes.run('UPDATE __managed_data SET size = size + 1'),
      () => mistakes.run("UPDATE __managed_data SET plugin = 'example.other'"),
    ]) {
      resetValid();
      mutate();
      expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);
    }

    // 3. Envelope field / version / pluginId / tombstone / ancestry / value-quota violations
    const badEnvelopes: Record<string, unknown>[] = [
      { ...validBase, pluginId: 'dstu.sync' },
      { ...validBase, pluginId: 'ds.reserved' },
      { ...validBase, pluginId: 'bad' },
      { ...validBase, namespace: '' },
      { ...validBase, key: 'bad/key' },
      { ...validBase, revision: '' },
      { ...validBase, schemaVersion: 0 },
      { ...validBase, minWriterVersion: 3 },
      { ...validBase, deleted: true },
      { ...validBase, deleted: false, value: null },
      { ...validBase, extraField: true },
      { ...validBase, ancestors: ['r2'] },
      { ...validBase, ancestors: ['r1', 'r1'] },
      { ...validBase, value: { text: '界'.repeat(22000) } },
    ];
    for (const broken of badEnvelopes) {
      mistakes.exec('DROP TABLE IF EXISTS __managed_data');
      mistakes.exec(CREATE_MANAGED_TABLE_SQL);
      const branches = JSON.stringify([broken]);
      const size = utf8Bytes(branches) - 2;
      mistakes.run(
        `INSERT INTO __managed_data (plugin, namespace, key, branches, count, size, retired)
         VALUES (?, ?, ?, ?, 1, ?, '[]')`,
        [
          typeof broken.pluginId === 'string' ? broken.pluginId : 'example.study-goal',
          typeof broken.namespace === 'string' ? broken.namespace : 'goals',
          typeof broken.key === 'string' ? broken.key : 'k1',
          branches,
          size,
        ],
      );
      expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);
    }

    // 4. Missing required field (e.g. deleted omitted)
    mistakes.exec('DROP TABLE IF EXISTS __managed_data');
    mistakes.exec(CREATE_MANAGED_TABLE_SQL);
    const { deleted: _omitted, ...missingDeleted } = validBase;
    const missingJson = JSON.stringify([missingDeleted]);
    mistakes.run(
      `INSERT INTO __managed_data (plugin, namespace, key, branches, count, size, retired)
       VALUES ('example.study-goal', 'goals', 'k1', ?, 1, ?, '[]')`,
      [missingJson, utf8Bytes(missingJson) - 2],
    );
    expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);

    // 5. Cycle / non-head ancestor inside branches
    mistakes.exec('DROP TABLE IF EXISTS __managed_data');
    insertManagedRow(mistakes, [
      { ...validBase, revision: 'x', ancestors: ['y'] },
      { ...validBase, revision: 'y', ancestors: ['x'] },
    ]);
    expect(() => verifyManagedDataSnapshot(mistakes)).toThrow(EXPECTED_ERROR);

    // 6. Verify scoping: non-full snapshot and non-mistakes database skip check
    const manifest = { snapshot_kind: 'partial', files: [] } as unknown as Parameters<typeof verifyDatabaseAssets>[1];
    expect(() => verifyDatabaseAssets(mistakes, manifest, 'mistakes', storage, p => p)).not.toThrow();
    const fullManifest = { snapshot_kind: 'full', files: [] } as unknown as Parameters<typeof verifyDatabaseAssets>[1];
    expect(() => verifyDatabaseAssets(mistakes, fullManifest, 'chat_v2', storage, p => p)).not.toThrow();
    expect(() => verifyDatabaseAssets(mistakes, fullManifest, 'mistakes', storage, p => p)).toThrow(EXPECTED_ERROR);
  });

  it('blocks backup publication, import validation and restore for tampered __managed_data without optional SDK modules', async ({ signal }) => {
    const { host, storage, context } = await setupBackupEnv();
    const mistakes = storage.database('mistakes');

    // Legacy clean backup succeeds
    const legacy = await createBackup(context, full);
    seedHealthyManagedRecords(mistakes);
    const healthy = await createBackup(context, full);

    // Tamper live DB -> createBackup refuses to publish
    mistakes.exec("UPDATE __managed_data SET retired = '{CORRUPT' WHERE plugin = 'example.study-goal'");
    await expect(createBackup(context, full)).rejects.toThrow(EXPECTED_ERROR);
    expect(listBackups(context.backupRoot).map(item => item.backup_id)).toEqual([healthy.backup_id, legacy.backup_id]);

    // Restore healthy live DB, then tamper the archived copy and recompute its checksum
    mistakes.exec('DROP TABLE __managed_data');
    seedHealthyManagedRecords(mistakes);
    const dir = join(context.backupRoot, healthy.backup_id);
    const file = healthy.files.find(item => item.database_id === 'mistakes')!;
    const dbPath = join(dir, file.path);
    const snapshot = storage.openFile(dbPath, { mustExist: true });
    try {
      snapshot.exec('UPDATE __managed_data SET count = count + 1');
      expect(snapshot.pluck('PRAGMA integrity_check')).toBe('ok');
    } finally {
      storage.close(snapshot);
    }
    const bytes = readFileSync(dbPath);
    file.sha256 = sha256(bytes);
    file.size = bytes.length;
    saveManifest(join(dir, MANIFEST_FILENAME), healthy);

    await expect(validateImportedBackupDir(host.ctx, dir, true)).rejects.toThrow(EXPECTED_ERROR);
    const { job_id } = await host.invoke<{ job_id: string }>('data_governance_restore_backup', { backupId: healthy.backup_id });
    const job = await waitForJob(host, job_id, signal);
    expect(job.status).toBe('failed');
    expect(job.result).toMatchObject({ success: false, error: expect.stringContaining(EXPECTED_ERROR) });

    // Live DB remains healthy and intact
    expect(() => verifyManagedDataSnapshot(storage.database('mistakes'))).not.toThrow();
  });
});

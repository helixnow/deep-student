import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { createTestHost } from './host-fixture.ts';
import backup from '../../backup/index.ts';
import sync from '../index.ts';
import { newBatchId } from '../src/history.ts';
import type { RestoredSyncRecord, SyncSnapshotBatchRow } from '../api.ts';
import { ensureConflictTable } from '../repository/conflict-resolver.ts';
import { ensureQuarantineTable } from '../repository/apply-quarantine.ts';
import { resetSyncBaselineAfterRestore } from '../repository/change-log.ts';
import {
  ensureHistoryTable,
  listBatches,
  pruneBatchesToCap,
  rollbackBatch,
  snapshotRecordWithData,
} from '../repository/history.ts';

let root: string;
let storage: ReturnType<typeof createStorageService>;
let db: DatabaseHandle;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sync-history-'));
  storage = createStorageService({ baseDir: root, dataLocalDir: root });
  db = storage.openFile(':memory:');
});
afterEach(() => {
  storage.dispose();
  rmSync(root, { recursive: true, force: true });
});

it('new_batch_id_uses_utc_compact_timestamp_and_hex_suffix', () => {
  const id = newBatchId(new Date('2026-11-03T10:19:21.123Z'));
  expect(id).toMatch(/^20261103T101921123Z-[0-9a-f]{8}$/u);
  expect(newBatchId()).not.toBe(newBatchId());
});

it('keeps source disputes, V4/V5 quarantine and old rollback originals read-only over repeated restores and pruning', async () => {
  const vfs = storage.database('vfs');
  ensureConflictTable(vfs);
  ensureQuarantineTable(vfs);
  vfs.exec(`
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,operation TEXT,changed_at TEXT,sync_version INTEGER);
    INSERT INTO __change_log VALUES (1,'notes','local','INSERT','2026-01-01',0),(2,'notes','local','UPDATE','2026-01-02',0);
    INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,data_hash)
      VALUES ('notes','blocked','local','{"content_md":"离线修改"}','l'),('notes','blocked','cloud','{"content_md":"云端内容"}','c');
    INSERT INTO __sync_quarantine(source_device_id,source_seq,table_name,record_id,operation,payload_json,error)
      VALUES ('old-phone',1,'mastery_events','event','INSERT','{"score":0.125,"extra":"旧字段"}','源端不能应用');
    CREATE TABLE __sync_quarantine_records(device TEXT,incarnation TEXT,seq TEXT,payload TEXT);
  `);
  const payload = JSON.stringify({ change: JSON.stringify({ table_name: 'questions', record_id: 'q', changed_at: '2026-01-02' }) });
  vfs.run("INSERT INTO __sync_quarantine_records VALUES('old-tablet','i','12',?1)", [payload]);
  snapshotRecordWithData(vfs, 'before', 'conflict_resolve', 'notes', 'n1', { id: 'n1', unknown: '手工原文' });
  snapshotRecordWithData(vfs, 'before', 'conflict_resolve', 'notes', 'n2', null);
  snapshotRecordWithData(vfs, 'done', 'rollback_undo', 'notes', 'n3', null);
  vfs.run("UPDATE __sync_record_history SET rolled_back_at='2026-01-01' WHERE batch_id='done'");
  vfs.transaction(tx => resetSyncBaselineAfterRestore(tx));
  const prior = listBatches(vfs, 10);
  vfs.transaction(tx => resetSyncBaselineAfterRestore(tx));
  expect(listBatches(vfs, 10)).toEqual(prior);
  expect(prior).toHaveLength(3);
  expect(prior.every(row => row.reason === 'restored_source')).toBe(true);
  expect(prior.find(row => row.batch_id === 'before')?.rolled_back_at).toBeNull();
  expect(prior.find(row => row.batch_id === 'done')?.rolled_back_at).toBe('2026-01-01');
  expect(vfs.pluck('SELECT COUNT(*) FROM __sync_quarantine_records')).toBe(0);
  expect(vfs.pluck('SELECT COUNT(*) FROM __sync_quarantine')).toBe(0);
  expect(vfs.pluck('SELECT COUNT(*) FROM __change_log')).toBe(0);
  expect(vfs.pluck('SELECT COUNT(*) FROM __sync_conflicts WHERE resolved_at IS NULL')).toBe(0);
  expect(vfs.pluck("SELECT COUNT(*) FROM __sync_conflicts WHERE resolution='restored_pending'")).toBe(2);
  expect(vfs.pluck("SELECT json_extract(data_json,'$.operation') FROM __sync_conflicts WHERE record_id='local'")).toBe('UPDATE');
  const host = await createTestHost({ app: { dataDir: root }, plugins: [backup, sync], provide: {
    storage, backup: undefined, settings: { get: () => null }, paths: { deviceId: async () => 'recipient' },
  } });
  try {
    const list = (batchId: string, offset?: number, limit?: number) =>
      host.invoke<RestoredSyncRecord[]>('data_governance_list_restored_sync_records',
        { databaseName: 'vfs', batchId, offset: offset ?? 0, limit: limit ?? 50 });
    const source = (await host.invoke<SyncSnapshotBatchRow[]>('data_governance_list_sync_snapshot_batches', { limit: 10 }))
      .find(row => row.record_count === 4)!;
    expect(await list(source.batch_id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'conflict', record_id: 'blocked', side: 'local', data_json: '{"content_md":"离线修改"}' }),
      expect.objectContaining({ source: 'conflict', record_id: 'blocked', side: 'cloud', data_json: '{"content_md":"云端内容"}' }),
      expect.objectContaining({ source: 'quarantine', source_device_id: 'old-phone', reason: '源端不能应用',
        data_json: '{"score":0.125,"extra":"旧字段"}' }),
      expect.objectContaining({ source: 'quarantine', table_name: 'questions', record_id: 'q', data_json: payload }),
    ]));
    expect(await list('before', 1, 1)).toEqual([
      expect.objectContaining({ source: 'history', reason: 'conflict_resolve', record_id: 'n2', data_json: null }),
    ]);
    await expect(host.invoke('data_governance_list_restored_sync_records', { databaseName: '../vfs', batchId: 'before' }))
      .rejects.toContain('无效的备份记录来源');
    await expect(host.invoke('data_governance_rollback_sync_snapshot_batch', { databaseName: 'vfs', batchId: 'before' }))
      .rejects.toContain('仅供查看');
    snapshotRecordWithData(vfs, 'new', 'policy_override', 'notes', 'n', null);
    expect(await list('new')).toEqual([]);
    expect(pruneBatchesToCap(vfs, 0)).toBe(1);
    expect(listBatches(vfs, 10)).toEqual(prior);
    expect((await list('before'))[0]?.data_json).toBe('{"id":"n1","unknown":"手工原文"}');
  } finally {
    await host.dispose();
  }
});

it('releases old V5 publishers, preserves held keys once and normalizes legacy IDs without changing the payload', async () => {
  const vfs = storage.database('vfs');
  vfs.exec(`
    CREATE TABLE __change_log(id INTEGER PRIMARY KEY,table_name TEXT,record_id TEXT,operation TEXT,changed_at TEXT,sync_version INTEGER);
    CREATE TABLE __sync_v5_unconfirmed_head_records(record_key TEXT,head_key TEXT);
    INSERT INTO __sync_v5_unconfirmed_head_records VALUES
      ('notes'||char(31)||'n','sync-v5/old/heads/a'),('notes'||char(31)||'n','sync-v5/old/heads/b');
    CREATE TABLE __sync_quarantine_records(device INTEGER,incarnation TEXT,seq INTEGER,payload TEXT);
  `);
  const payload = JSON.stringify({ change: JSON.stringify({ table_name: 'notes', record_id: 17, changed_at: 123 }) });
  vfs.run("INSERT INTO __sync_quarantine_records VALUES(37,'a',11,?1),(37,'a',12,'broken')", [payload]);
  vfs.transaction(tx => resetSyncBaselineAfterRestore(tx));
  expect(vfs.pluck('SELECT COUNT(*) FROM __sync_v5_unconfirmed_head_records')).toBe(0);
  expect(vfs.all('SELECT table_name,record_id,resolution FROM __sync_conflicts')).toEqual([
    { table_name: 'notes', record_id: 'n', resolution: 'restored_pending' },
  ]);
  const host = await createTestHost({ plugins: [sync], provide: { storage, paths: { deviceId: async () => 'new' } } });
  try {
    const batchId = listBatches(vfs, 1)[0]!.batch_id;
    const rows = await host.invoke<RestoredSyncRecord[]>('data_governance_list_restored_sync_records',
      { databaseName: 'vfs', batchId });
    expect(rows).toEqual([
      expect.objectContaining({ source_device_id: '37', record_id: '17', table_name: 'notes', created_at: '123', data_json: payload }),
      expect.objectContaining({ source_device_id: '37', record_id: '12', table_name: '__sync_quarantine_records',
        created_at: expect.any(String), data_json: 'broken' }),
    ]);
  } finally {
    await host.dispose();
  }
});

it.each([false, true])('rolls back only the paired review generation and its answer in a mixed batch (later rating: %s)', later => {
  db.exec(`
    CREATE TABLE answer_submissions(id TEXT PRIMARY KEY,deleted_at TEXT,updated_at TEXT);
    CREATE TABLE anki_cards(id TEXT PRIMARY KEY,front TEXT,updated_at TEXT);
    CREATE TABLE fsrs_card_states(id TEXT PRIMARY KEY,anki_card_id TEXT UNIQUE,reps INTEGER,suspended INTEGER,
      updated_at TEXT,deleted_at TEXT);
    CREATE TABLE fsrs_review_logs(id TEXT PRIMARY KEY,anki_card_id TEXT,card_state_id TEXT,rating INTEGER,
      updated_at TEXT,deleted_at TEXT);
    CREATE TABLE fsrs7_log_memory(log_id TEXT PRIMARY KEY REFERENCES fsrs_review_logs(id) ON DELETE CASCADE, stability_fast REAL);
    INSERT INTO answer_submissions VALUES('withdrawn',NULL,'2026-01-01T12:00:00Z');
    INSERT INTO anki_cards VALUES
      ('card','手动修正的题干','2026-01-02T12:00:00Z'),('other','独立卡片','2026-01-01T12:00:00Z');
    INSERT INTO fsrs_card_states VALUES
      ('new','card',0,0,'2026-01-01T12:00:00Z',NULL),('independent','other',1,1,'2026-01-03T12:00:00Z',NULL);
    INSERT INTO fsrs_review_logs VALUES('independent-log','other','independent',4,'2026-01-03T12:00:00Z',NULL);
    INSERT INTO fsrs7_log_memory VALUES('independent-log',8.5);
  `);
  const before = '2025-12-01T13:00:00Z';
  snapshotRecordWithData(db, 'mixed', 'policy_override', 'answer_submissions', 'withdrawn', null);
  snapshotRecordWithData(db, 'mixed', 'policy_override', 'fsrs_card_states', 'old',
    { id: 'old', anki_card_id: 'card', reps: 1, suspended: 0, updated_at: before, deleted_at: null });
  snapshotRecordWithData(db, 'mixed', 'policy_override', 'fsrs_review_logs', 'original',
    { id: 'original', anki_card_id: 'card', card_state_id: 'old', rating: 3, updated_at: before, deleted_at: null });
  snapshotRecordWithData(db, 'mixed', 'policy_override', 'fsrs7_log_memory', 'original',
    { log_id: 'original', stability_fast: 2.5 });
  snapshotRecordWithData(db, 'mixed', 'policy_override', 'fsrs_card_states', 'new', null);
  const rollback = () => rollbackBatch(db, 'mixed', new Map([['fsrs7_log_memory', 'log_id']]), null);
  if (later) {
    db.run("INSERT INTO fsrs_review_logs VALUES('later','card','new',1,'2026-01-02T12:00:00Z',NULL)");
    expect(rollback).toThrow(/快照之外/);
    expect(db.pluck("SELECT COUNT(*) FROM answer_submissions WHERE id='withdrawn'")).toBe(1);
    expect(db.pluck("SELECT card_state_id FROM fsrs_review_logs WHERE id='later'")).toBe('new');
    expect(db.pluck('SELECT COUNT(*) FROM __sync_record_history WHERE rolled_back_at IS NOT NULL')).toBe(0);
  } else {
    expect(rollback()).toMatchObject({ restored: 3, deleted: 2, skipped: 0 });
    expect(db.pluck('SELECT COUNT(*) FROM answer_submissions')).toBe(0);
    expect(db.pluck("SELECT id FROM fsrs_card_states WHERE anki_card_id='card' AND deleted_at IS NULL")).toBe('old');
    expect(db.pluck("SELECT card_state_id FROM fsrs_review_logs WHERE id='original'")).toBe('old');
    expect(db.pluck("SELECT stability_fast FROM fsrs7_log_memory WHERE log_id='original'")).toBe(2.5);
  }
  expect(db.get("SELECT * FROM fsrs_card_states WHERE id='independent'")).toMatchObject({
    reps: 1, suspended: 1, updated_at: '2026-01-03T12:00:00Z', deleted_at: null,
  });
  expect(db.pluck("SELECT stability_fast FROM fsrs7_log_memory WHERE log_id='independent-log'")).toBe(8.5);
  expect(db.pluck("SELECT front FROM anki_cards WHERE id='card'")).toBe('手动修正的题干');
  expect(db.pluck("SELECT updated_at FROM anki_cards WHERE id='other'")).toBe('2026-01-01T12:00:00Z');
});

it('snapshot_keeps_first_state_and_distinguishes_missing_records', () => {
  ensureHistoryTable(db);
  expect(snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'a', { id: 'a', content: 'before' })).toBe(true);
  expect(snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'a', { id: 'a', content: 'after' })).toBe(false);
  expect(snapshotRecordWithData(db, 'batch-1', 'policy_override', 'notes', 'b', null)).toBe(true);

  const rows = db.all<{ record_id: string; existed: number; data_json: string | null }>(
    'SELECT record_id, existed, data_json FROM __sync_record_history ORDER BY id',
  );
  expect(rows).toEqual([
    { record_id: 'a', existed: 1, data_json: '{"id":"a","content":"before"}' },
    { record_id: 'b', existed: 0, data_json: null },
  ]);
});

it('prune_batches_retains_newest_by_max_row_id', () => {
  for (let i = 0; i < 5; i += 1) {
    snapshotRecordWithData(db, `batch-${i}`, 'conflict_resolve', 'notes', `n-${i}`, { id: `n-${i}` });
  }
  expect(pruneBatchesToCap(db, 2)).toBe(3);
  expect(listBatches(db, 10).map(batch => batch.batch_id)).toEqual(['batch-4', 'batch-3']);
});

it('list_batches_returns_empty_without_table_and_aggregates_rows', () => {
  expect(listBatches(db, 10)).toEqual([]);
  snapshotRecordWithData(db, 'batch-a', 'conflict_resolve', 'notes', 'n1', { id: 'n1' });
  snapshotRecordWithData(db, 'batch-a', 'conflict_resolve', 'notes', 'n2', null);
  snapshotRecordWithData(db, 'batch-b', 'rollback_undo', 'notes', 'n3', { id: 'n3' });

  const batches = listBatches(db, 10);
  expect(batches.map(batch => [batch.batch_id, batch.reason, batch.record_count, batch.rolled_back_at])).toEqual([
    ['batch-b', 'rollback_undo', 1, null],
    ['batch-a', 'conflict_resolve', 2, null],
  ]);
});

it('list_sync_snapshot_batches_merges_databases_and_applies_global_limit', async () => {
  const vfs = storage.database('vfs');
  snapshotRecordWithData(vfs, '20240101T000000000Z-aaaaaaaa', 'conflict_resolve', 'notes', 'n1', { id: 'n1' });
  const chat = storage.database('chat_v2');
  snapshotRecordWithData(chat, '20240102T000000000Z-bbbbbbbb', 'policy_override', 'messages', 'm1', { id: 'm1' });

  const host = await createTestHost({ plugins: [sync], provide: { storage, paths: { deviceId: async () => 'd' } } });
  try {
    expect(await host.invoke('data_governance_list_sync_snapshot_batches', { limit: 5 })).toEqual([
      {
        database_name: 'chat_v2',
        batch_id: '20240102T000000000Z-bbbbbbbb',
        reason: 'policy_override',
        created_at: expect.any(String),
        record_count: 1,
        rolled_back_at: null,
      },
      {
        database_name: 'vfs',
        batch_id: '20240101T000000000Z-aaaaaaaa',
        reason: 'conflict_resolve',
        created_at: expect.any(String),
        record_count: 1,
        rolled_back_at: null,
      },
    ]);
    const limited = await host.invoke<Array<{ batch_id: string }>>('data_governance_list_sync_snapshot_batches', { limit: 1 });
    expect(limited.map(row => row.batch_id)).toEqual(['20240102T000000000Z-bbbbbbbb']);
  } finally {
    await host.dispose();
  }
});

it('purge_resolved_conflicts_uses_default_30_days_and_ignores_broken_tables', async () => {
  const vfs = storage.database('vfs');
  vfs.exec('CREATE TABLE __sync_conflicts (id INTEGER PRIMARY KEY, resolved_at TEXT)');
  vfs.run("INSERT INTO __sync_conflicts (id, resolved_at) VALUES (1, '2020-01-01T00:00:00Z'), (2, '2999-01-01T00:00:00Z'), (3, NULL)");
  const chat = storage.database('chat_v2');
  chat.exec('CREATE TABLE __sync_conflicts (id INTEGER PRIMARY KEY, unrelated TEXT)');
  const mistakes = storage.database('mistakes');
  mistakes.exec('CREATE TABLE __sync_conflicts (id INTEGER PRIMARY KEY, resolved_at TEXT)');
  mistakes.run("INSERT INTO __sync_conflicts (id, resolved_at) VALUES (1, '2020-02-02T00:00:00Z')");

  const host = await createTestHost({ plugins: [sync], provide: { storage, paths: { deviceId: async () => 'd' } } });
  try {
    expect(await host.invoke('data_governance_purge_resolved_conflicts')).toBe(2);
    expect(vfs.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts')).toBe(2);
    expect(mistakes.pluck<number>('SELECT COUNT(*) FROM __sync_conflicts')).toBe(0);
  } finally {
    await host.dispose();
  }
});

import './local-runtime-fixture.ts';
import {
  MemoryStorage,
  useDeviceFixtures,
  type SyncResponse,
  onDevice,
  type DeviceHost,
  syncDevice,
  onReviewDevice,
  resolveDeviceRecord,
  insertTestCard,
  enqueueTestCard,
  rateCard,
  recoveryConfig,
  previewRecovery,
  confirmRecovery,
} from './pending-convergence.support.ts';
import { expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import { createReviewTrialPlugin } from '../../review/index.ts';
import { collectFullSnapshotChanges } from '../src/collect-sync-changes.ts';
import { pendingRowCount } from '../src/status.ts';
import { readRemoteInstanceId } from '../src/change-availability.ts';
import { listAllChangeKeys } from '../src/change-keys.ts';
import { applyDependencyRank } from '../repository/apply-order.ts';
import { foreignKeyColumns } from '../repository/apply-id-aliases.ts';
import { snapshotTables } from '../repository/snapshot-scope.ts';
import { persistHlcFloorAcrossDatabases } from '../repository/apply-record.ts';
import { validateSyncRegistryDrift } from '../repository/registry-preflight.ts';
import { readSyncImportData, writeSyncExportData } from '../src/transfer-commands.ts';
import { snapshotRecord } from '../repository/history.ts';

const { initDevice } = useDeviceFixtures();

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

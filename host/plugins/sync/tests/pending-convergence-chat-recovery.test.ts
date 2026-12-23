import './local-runtime-fixture.ts';
import {
  MemoryStorage,
  useDeviceFixtures,
  type DeviceSpec,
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
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import { createStorageService } from '../../../platform/storage/service.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { compression } from '../../../platform/native/compression/index.ts';
import chatPlugin from '../../chat/index.ts';
import { createReviewTrialPlugin } from '../../review/index.ts';
import { collectFullSnapshotChanges } from '../src/collect-sync-changes.ts';
import { localRuntime } from '../src/local-runtime.ts';
import { getPendingBreakdown, pendingRowCount } from '../src/status.ts';
import { readRemoteInstanceId } from '../src/change-availability.ts';
import { listAllChangeKeys } from '../src/change-keys.ts';
import { deviceManifestKey } from '../src/remote-manifest.ts';
import { FULL_SNAPSHOT_PUSH_SETTING_KEY, runSyncV5 } from '../src/run-sync.ts';
import type { LocalSyncCommandPorts } from '../src/sync-command-needs.ts';
import { replaceStoredUnknownFields } from '../repository/unknown-fields.ts';
import { persistHlcFloorAcrossDatabases } from '../repository/apply-record.ts';
import { type EngineChange } from '../src/change-payload.ts';
import { isJsonObject } from '../../../platform/util/lossless-json.ts';

const { initDevice } = useDeviceFixtures();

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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import { StorageServiceImpl } from '../../../platform/storage/service.ts';
import type { ChatSession, LoadMessagesPageResponse, LoadSessionResponse } from '../api.ts';
import plugin from '../index.ts';
import { createBlock } from '../repository/blocks.ts';
import { createMessage } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

const source = 'sess_original';
const deletedAt = '2026-01-01T00:00:00Z';

describe('user content across chat startup', () => {
  let f: ReturnType<typeof databaseFixture>;
  let storage: StorageServiceImpl;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  const db = () => storage.database('chat_v2');
  const boot = () => createTestHost({ plugins: [plugin], provide: { storage, vfs: vfsStub } });

  beforeEach(async () => {
    f = databaseFixture();
    storage = f.storage;
    host = await boot();
    createSession(db(), newSession(source, 'chat'));
  });
  afterEach(async () => {
    await host.dispose();
    if (storage !== f.storage) storage.dispose();
    f.dispose();
  });

  async function restart() {
    await host.dispose();
    storage.dispose();
    storage = new StorageServiceImpl({ baseDir: f.root, dataLocalDir: f.root });
    host = await boot();
  }

  function question(id: string, blockIds: string[], sessionId = source) {
    createMessage(db(), { id, sessionId, role: 'user', timestamp: 10, blockIds });
  }
  function text(messageId: string, id: string, content: string, blockIndex = 0) {
    createBlock(db(), { id, messageId, blockIndex, type: 'content', status: 'success', content });
  }
  const stored = () => db().all('SELECT * FROM chat_v2_blocks ORDER BY rowid');

  async function history(sessionId: string) {
    const full = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    for (const [offset, message] of full.messages.entries()) {
      const page = await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId, offset, limit: 1 });
      expect(page.messages).toEqual([message]);
      expect(page.blocks).toEqual(full.blocks.filter(block => block.messageId === message.id));
    }
    return full;
  }

  it('retains both sides of a sync deletion in the source and its branch, including equal-index parts', async () => {
    question('msg_one', ['blk_a', 'blk_b', 'blk_c']);
    text('msg_one', 'blk_c', 'last', 2);
    text('msg_one', 'blk_a', '第一段');
    text('msg_one', 'blk_b', 'removed', 1);
    db().run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_b'", [deletedAt]);
    question('msg_two', ['blk_d', 'blk_e']);
    text('msg_two', 'blk_e', 'repeat');
    text('msg_two', 'blk_d', 'repeat');
    const branch = await host.invoke<ChatSession>('chat_v2_branch_session',
      { sourceSessionId: source, upToMessageId: 'msg_two' });
    const original = await history(source);
    const copy = await history(branch.id);
    expect(original.messages.map(m => m.blockIds)).toEqual([['blk_a', 'blk_c'], ['blk_d', 'blk_e']]);
    expect(copy.messages.map(m => m.blockIds.length)).toEqual([2, 2]);
    expect(copy.blocks.map(b => b.content)).toEqual(['第一段', 'last', 'repeat', 'repeat']);
    const before = stored();
    const changes = db().pluck('SELECT COUNT(*) FROM __change_log');
    for (let i = 0; i < 2; i++) {
      await restart();
      expect(await history(source)).toEqual(original);
      expect(await history(branch.id)).toEqual(copy);
      expect(stored()).toEqual(before);
      expect(db().pluck('SELECT COUNT(*) FROM __change_log')).toBe(changes);
    }
  });

  it('waits for the rest of a sync even when the first two parts look like legacy duplicates', async () => {
    question('msg_one', ['blk_b']);
    text('msg_one', 'blk_a', 'same');
    text('msg_one', 'blk_b', 'same');
    question('msg_two', ['blk_c', 'blk_missing', 'blk_d']);
    text('msg_two', 'blk_c', 'first');
    text('msg_two', 'blk_d', 'last', 2);
    db().run('UPDATE __change_log SET sync_version=1');
    const before = stored();
    await restart();
    expect(stored()).toEqual(before);
    expect(db().pluck('SELECT COUNT(*) FROM __change_log WHERE sync_version=0')).toBe(0);
    db().run("UPDATE chat_v2_messages SET block_ids_json=? WHERE id='msg_one'", ['["blk_a","blk_b"]']);
    text('msg_two', 'blk_missing', 'middle', 1);
    await restart();
    const result = await history(source);
    expect(result.messages.map(m => m.blockIds)).toEqual([['blk_a', 'blk_b'], ['blk_c', 'blk_missing', 'blk_d']]);
    expect(result.blocks.map(b => b.content)).toEqual(['same', 'same', 'first', 'middle', 'last']);
  });

  it('only removes redundant local saves of a single declared question, without cascading into attachments', async () => {
    createSession(db(), newSession('sess_other', 'chat'));
    question('msg_other', ['blk_other'], 'sess_other');
    text('msg_other', 'blk_other', 'other');
    for (const id of ['legacy', 'attached', 'empty', 'missing', 'foreign', 'malformed', 'deleted', 'different']) {
      const ids = id === 'empty' ? [] : [id === 'foreign' ? 'blk_other' : id === 'missing' ? 'absent' : id + '_new'];
      question(id, ids);
      text(id, id + '_old', 'same');
      text(id, id + '_new', id === 'different' ? 'different' : 'same');
    }
    db().run("UPDATE chat_v2_messages SET block_ids_json='bad json' WHERE id='malformed'");
    db().run("UPDATE chat_v2_messages SET deleted_at=? WHERE id='deleted'", [deletedAt]);
    db().run(`INSERT INTO chat_v2_attachments (id, message_id, name, type, mime_type, size, created_at, block_id)
      VALUES ('att', 'attached', 'a.png', 'image', 'image/png', 12, ?, 'attached_old')`, [deletedAt]);
    const before = stored();
    await restart();
    expect(stored()).toEqual(before.filter(row => row.id !== 'legacy_old'));
    expect(db().pluck('SELECT block_id FROM chat_v2_attachments')).toBe('attached_old');
    expect(db().all("SELECT record_id FROM __change_log WHERE operation='DELETE'")).toEqual([{ record_id: 'legacy_old' }]);
  });
});

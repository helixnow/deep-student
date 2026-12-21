import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createTestHost } from '../../../kernel/testing.ts';
import plugin from '../index.ts';
import { createBlock } from '../repository/blocks.ts';
import { createMessage, getMessage } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { reconcileInterruptedBlocksOnStartup, reconcileInterruptedVariantsOnStartup } from '../repository/startup.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

const sessionId = 'sess_owner', messageId = 'msg_reply';
const target = { sessionId, messageId };
const active = { ...target, variantId: 'var_b' };
const choose = { ...target, variantId: 'var_c' };
const oldTime = '2025-10-01T00:00:00Z';

describe('startup recovery respects the device that reserved the reply', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>> | undefined;
  beforeEach(() => {
    f = databaseFixture();
    createSession(f.db, newSession(sessionId, 'chat'));
    createMessage(f.db, { id: 'msg_prompt', sessionId, role: 'user', blockIds: ['blk_prompt'], timestamp: 1 });
    createBlock(f.db, { id: 'blk_prompt', messageId: 'msg_prompt', type: 'content', status: 'success', content: 'question' });
    createMessage(f.db, { id: messageId, sessionId, role: 'assistant', blockIds: [], timestamp: 2,
      activeVariantId: 'var_a', variants: ['a', 'b', 'c'].map((name, createdAt) => ({
        id: 'var_' + name, modelId: 'model', status: name === 'b' ? 'cancelled' : 'success', createdAt, blockIds: [],
      })) });
    f.db.run('UPDATE chat_v2_messages SET device_id = ?, updated_at = ?', ['B', oldTime]);
  });
  afterEach(async () => { await host?.dispose(); host = undefined; f.dispose(); });

  async function boot(device: string | Error) {
    await host?.dispose();
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage, vfs: vfsStub,
      paths: { deviceId: async () => { if (device instanceof Error) throw device; return device; } },
      // Leave the admitted state on disk as it would be after losing the process.
      chatPipeline: { executeVariantRetry: async () => {}, executeVariantsRetryBatch: async () => {}, execute: async () => {} },
      llm: { getApiConfigs: async () => [] }, vfsRepo: { resources: {} },
      agentVfsResolver: { resolveContextRefDataToContent: async () => ({ textContents: [], imageBase64List: [] }) },
    } });
    return host;
  }

  const acknowledge = () => f.db.run('UPDATE __change_log SET sync_version=1 WHERE sync_version=0');
  const statuses = () => getMessage(f.db, messageId)!.variants!.map(v => v.status);
  const pending = () => f.db.all("SELECT table_name,record_id,operation FROM __change_log WHERE sync_version=0 ORDER BY id");
  const snapshot = () => ({
    messages: f.db.all('SELECT * FROM chat_v2_messages'),
    blocks: f.db.all('SELECT * FROM chat_v2_blocks'),
    journal: f.db.all('SELECT * FROM __change_log ORDER BY id'),
  });
  const owner = () => f.db.pluck('SELECT device_id FROM chat_v2_messages WHERE id=?', [messageId]);
  const savePartial = (writer: Awaited<ReturnType<typeof boot>>) => writer.invoke('chat_v2_upsert_streaming_block',
    { ...target, blockId: 'blk_partial', blockType: 'content', content: '前半句 partial' });

  it.each(['single', 'batch', 'whole'])('keeps a %s reservation through peer selection and settles it on the owner', async kind => {
    const writer = await boot('A');
    acknowledge();
    if (kind === 'whole') {
      await writer.invoke('chat_v2_retry_message', { ...target, expectedFollowingIds: [], options: { preserveVariant: true, modelId: 'model' } });
    } else if (kind === 'batch') {
      await writer.invoke('chat_v2_retry_variants', { ...target, variantIds: ['var_b', 'var_a'] });
    } else await writer.invoke('chat_v2_retry_variant', active);
    await savePartial(writer);
    expect(owner()).toBe('A');
    expect(f.db.pluck("SELECT device_id FROM chat_v2_blocks WHERE id='blk_partial'")).toBe('A');
    acknowledge();
    const inFlight = statuses();
    expect(inFlight).toContain(kind === 'whole' ? 'streaming' : 'pending');
    const before = snapshot();
    const peer = await boot('B');
    expect(snapshot()).toEqual(before);
    await peer.invoke('chat_v2_switch_variant', choose);
    expect(owner()).toBe('A');
    expect(pending()).toEqual([{ table_name: 'chat_v2_messages', record_id: messageId, operation: 'UPDATE' }]);
    const edited = snapshot();
    await boot('B');
    expect(snapshot()).toEqual(edited);
    acknowledge();
    const clock = f.db.pluck('SELECT updated_at FROM chat_v2_messages WHERE id=?', [messageId]);
    await boot('A');
    expect(getMessage(f.db, messageId)!.activeVariantId).toBe('var_c');
    expect(statuses()).toEqual(inFlight.map(s => s === 'pending' || s === 'streaming' ? 'cancelled' : s));
    expect(f.db.pluck('SELECT updated_at FROM chat_v2_messages WHERE id=?', [messageId])).not.toBe(clock);
    expect(f.db.get("SELECT status,content FROM chat_v2_blocks WHERE id='blk_partial'"))
      .toEqual({ status: 'success', content: '前半句 partial' });
    expect(pending().map(r => r.record_id)).toEqual(['blk_partial', messageId]);
    const recovered = snapshot();
    const reopened = await boot('A');
    expect(snapshot()).toEqual(recovered);
    await reopened.invoke('chat_v2_retry_variant', active);
    expect(statuses()[1]).toBe('pending');
  });

  it.each(['acknowledged', 'archived'])('does not claim %s ownerless history through a later local selection', async state => {
    f.db.run("UPDATE chat_v2_messages SET device_id=NULL, variants_json=json_set(variants_json,'$[1].status','pending') WHERE id=?", [messageId]);
    createBlock(f.db, { id: 'blk_waiting', messageId, type: 'mcp_tool', status: 'pending' });
    acknowledge();
    if (state === 'archived') f.db.run('DELETE FROM __change_log WHERE sync_version=1');
    const before = snapshot();
    const peer = await boot('B');
    expect(snapshot()).toEqual(before);
    await peer.invoke('chat_v2_switch_variant', choose);
    const edited = snapshot();
    await boot('B');
    expect(snapshot()).toEqual(edited);
  });

  it('recovers pre-sync rows without device, clock, tombstone or journal columns', () => {
    const db = f.storage.openFile(join(f.root, 'legacy.db'), { profile: 'plain' });
    try {
      db.exec(`CREATE TABLE chat_v2_sessions (id TEXT PRIMARY KEY, persist_status TEXT);
        CREATE TABLE chat_v2_messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, variants_json TEXT);
        CREATE TABLE chat_v2_blocks (id TEXT PRIMARY KEY, message_id TEXT, block_type TEXT, status TEXT,
          content TEXT, error TEXT, started_at INTEGER, first_chunk_at INTEGER, ended_at INTEGER);
        INSERT INTO chat_v2_sessions VALUES ('s', 'active');
        INSERT INTO chat_v2_messages VALUES ('m', 's', 'assistant', '[{"status":"pending"},{"status":"success"}]');
        INSERT INTO chat_v2_messages VALUES ('bad', 's', 'assistant', 'not json');
        INSERT INTO chat_v2_blocks VALUES ('b', 'm', 'content', 'running', 'half', NULL, 123, NULL, NULL);
        INSERT INTO chat_v2_blocks VALUES ('tool', 'm', 'tool', 'pending', NULL, NULL, 123, NULL, NULL);`);
      expect(reconcileInterruptedBlocksOnStartup(db, { info() {} }, 'A')).toBe(2);
      reconcileInterruptedVariantsOnStartup(db, 'A');
      expect(db.pluck("SELECT variants_json FROM chat_v2_messages WHERE id='m'")).toBe('[{"status":"cancelled"},{"status":"success"}]');
      expect(db.pluck("SELECT variants_json FROM chat_v2_messages WHERE id='bad'")).toBe('not json');
      expect(db.pluck("SELECT status FROM chat_v2_blocks WHERE id='tool'")).toBe('error');
      expect(db.pluck("SELECT status FROM chat_v2_blocks WHERE id='b'")).toBe('success');
    } finally { f.storage.close(db); }
  });

  it('preserves an oversized legacy history and rolls back every edit if the second chunk fails', async () => {
    const items = Array.from({ length: 65 }, (_, i) => ({ id: 'var_' + i, modelId: 'm', createdAt: i,
      status: 'pending', blockIds: [], opaque: 'bigint' }));
    const raw = JSON.stringify(items).replaceAll('"bigint"', '18446744073709551615');
    f.db.run('UPDATE chat_v2_messages SET variants_json=? WHERE id=?', [raw, messageId]);
    acknowledge();
    f.db.exec(`CREATE TEMP TRIGGER refuse_chunk BEFORE UPDATE OF variants_json ON chat_v2_messages
      WHEN json_extract(NEW.variants_json, '$[64].status')='cancelled'
      BEGIN SELECT RAISE(ABORT, 'failed to write'); END`);
    const before = snapshot();
    await boot('B');
    expect(snapshot()).toEqual(before);
    f.db.exec('DROP TRIGGER refuse_chunk');
    await boot('B');
    expect(f.db.pluck('SELECT variants_json FROM chat_v2_messages WHERE id=?', [messageId]))
      .toBe(raw.replaceAll('"pending"', '"cancelled"'));
  });

  it('leaves owned work intact when device identity is unavailable', async () => {
    const actor = await boot('A');
    await actor.invoke('chat_v2_retry_variant', active);
    await savePartial(actor);
    const before = snapshot();
    await boot(new Error('offline storage'));
    expect(snapshot()).toEqual(before);
    await boot('A');
    expect(statuses()[1]).toBe('cancelled');
  });

  it.each(['message', 'session', 'trash', 'block'])('does not recover a deleted %s', async kind => {
    const actor = await boot('A');
    if (kind !== 'block') await actor.invoke('chat_v2_retry_variant', active);
    await savePartial(actor);
    if (kind === 'message') f.db.run('UPDATE chat_v2_messages SET deleted_at=? WHERE id=?', [oldTime, messageId]);
    if (kind === 'session') f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [oldTime]);
    if (kind === 'trash') f.db.run("UPDATE chat_v2_sessions SET persist_status='deleted'");
    if (kind === 'block') f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_partial'", [oldTime]);
    const before = snapshot();
    await boot('A');
    expect(snapshot()).toEqual(before);
  });
});

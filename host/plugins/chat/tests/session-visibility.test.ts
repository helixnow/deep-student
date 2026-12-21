import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import plugin from '../index.ts';
import { ChatV2Error, newUserMessageParams, type ChatSession, type LoadMessagesPageResponse, type LoadSessionResponse } from '../api.ts';
import { createBlock, getBlock } from '../repository/blocks.ts';
import { loadSessionTailWithBudget } from '../repository/load-session.ts';
import { createMessage, getMessage, loadSessionMessagesWindow } from '../repository/messages.ts';
import { createSession, getSession, listDeletedSessionIds, updateSession } from '../repository/sessions.ts';
import { saveSessionState } from '../repository/session-state.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture, vfsStub } from './database-fixture.ts';

const deletedAt = '2026-11-30T00:00:00Z';
const sessionId = 'sess_history';

describe('chat history visibility with retained sync rows', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  beforeEach(async () => {
    f = databaseFixture();
    host = await createTestHost({ plugins: [plugin], provide: { storage: f.storage, vfs: vfsStub } });
  });
  afterEach(async () => { await host.dispose(); f.dispose(); });

  function seed(count: number) {
    createSession(f.db, newSession(sessionId, 'chat'));
    saveSessionState(f.db, sessionId, { sessionId, inputValue: '草稿', updatedAt: deletedAt });
    for (let i = 0; i < count; i++) {
      const id = 'msg_' + i;
      createMessage(f.db, { id, sessionId, role: i % 2 === 0 ? 'user' : 'assistant',
        timestamp: Math.floor(i / 3), blockIds: ['blk_' + i] });
      createBlock(f.db, { id: 'blk_' + i, messageId: id, type: 'content', status: 'success', content: 'text ' + i });
    }
  }

  const ids = (rows: { id: string }[]) => rows.map(row => row.id);
  async function list(args: Record<string, unknown>) {
    return ids(await host.invoke<ChatSession[]>('chat_v2_list_sessions', args));
  }

  it('filters before list offsets and counts, including grouped, archived, legacy and agent rows', async () => {
    for (const id of ['sess_a', 'sess_b', 'sess_c', 'sess_d', 'sess_e', 'agent_1', 'agent_2']) {
      const agent = id.startsWith('agent');
      createSession(f.db, { ...newSession(id, agent ? 'agent' : 'chat'),
        groupId: id === 'sess_a' ? undefined : 'grp_test', metadata: { workspace_id: 'ws' } });
    }
    f.db.exec(`UPDATE chat_v2_sessions SET persist_status='saved', updated_at='1725000000', metadata_json='{bad'
        WHERE id='sess_a';
      UPDATE chat_v2_sessions SET persist_status='archived' WHERE id='sess_d';
      UPDATE chat_v2_sessions SET persist_status='deleted' WHERE id='sess_e';`);
    f.db.run("UPDATE chat_v2_sessions SET deleted_at=? WHERE id IN ('sess_c','sess_d','agent_2')", [deletedAt]);
    expect(await list({ status: 'active', limit: 1 })).toEqual(['sess_b']);
    expect(await list({ status: 'active', limit: 1, offset: 1 })).toEqual(['sess_a']);
    for (const [args, expected] of [
      [{}, ['sess_b', 'sess_a']], [{ status: 'archived' }, []], [{ status: 'deleted' }, ['sess_e']],
      [{ status: 'active', groupId: '' }, ['sess_a']], [{ status: 'active', groupId: '*' }, ['sess_b']],
      [{ groupId: 'grp_test' }, ['sess_b']],
    ] as const) {
      expect(await list(args)).toEqual(expected);
      expect(await host.invoke('chat_v2_count_sessions', args)).toBe(expected.length);
    }
    for (const args of [{}, { workspaceId: 'ws' }]) {
      expect(ids(await host.invoke<ChatSession[]>('chat_v2_list_agent_sessions', args))).toEqual(['agent_1']);
    }
    expect(await host.invoke('chat_v2_get_session', { sessionId: 'agent_1' })).toMatchObject({ mode: 'agent' });
    expect(await host.invoke('chat_v2_get_session', { sessionId: 'agent_2' })).toBeNull();
    expect(listDeletedSessionIds(f.db)).toEqual(['sess_e']);
  });

  it.each(['sync', 'trash'])('hides %s deletes from normal reads without purging or losing the draft on restore', async kind => {
    seed(3);
    if (kind === 'sync') f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
    else await host.invoke('chat_v2_soft_delete_session', { sessionId });
    const changes = () => f.db.pluck('SELECT COUNT(*) FROM __change_log');
    const before = changes();
    expect(await list({})).toEqual([]);
    expect(await host.invoke('chat_v2_get_session', { sessionId })).toBeNull();
    for (const args of [{ sessionId }, { sessionId, tailLimit: 1 }]) {
      await expect(host.invoke('chat_v2_load_session', args)).rejects.toBe(
        new ChatV2Error('SessionNotFound', sessionId).toCommandError());
    }
    expect(await host.invoke('chat_v2_load_messages_page', { sessionId })).toMatchObject({
      totalMessageCount: 0, messages: [], blocks: [],
    });
    expect(await host.invoke('chat_v2_session_message_count', { sessionId })).toBe(0);
    expect(await host.invoke('chat_v2_get_message_summary')).toEqual({
      total_messages: 0, user_messages: 0, assistant_messages: 0,
    });
    const missing = new ChatV2Error('SessionNotFound', sessionId).toCommandError();
    await expect(host.invoke('chat_v2_save_session', {
      sessionId, sessionState: { sessionId, inputValue: '迟到的写入', updatedAt: deletedAt },
    })).rejects.toBe(missing);
    await expect(host.invoke('chat_v2_archive_session', { sessionId })).rejects.toBe(missing);
    expect(changes()).toBe(before);
    expect(getSession(f.db, sessionId)?.id).toBe(sessionId);
    expect(getBlock(f.db, 'blk_0')?.content).toBe('text 0');
    await host.invoke('chat_v2_restore_session', { sessionId });
    expect(f.db.pluck('SELECT deleted_at FROM chat_v2_sessions')).toBeNull();
    expect(await list({ status: 'active' })).toEqual([sessionId]);
    expect(await host.invoke('chat_v2_load_session', { sessionId })).toMatchObject({ state: { inputValue: '草稿' } });
    expect(f.db.pluck(`SELECT field_deltas_json FROM __change_log WHERE table_name='chat_v2_sessions'
      AND operation='UPDATE' ORDER BY id DESC LIMIT 1`)).toBe('{"persist_status":{"from":"deleted","to":"active"}}');
  });

  it.each(['full', 'tail', 'page'])('projects newer variant fields only on the %s IPC response', async mode => {
    seed(2);
    const usage = { promptTokens: 2, completionTokens: 3, totalTokens: 5, source: 'tiktoken', cachedTokens: 1 };
    const variant = {
      id: 'var_1', modelId: 'x', configId: 'model-config', blockIds: ['blk_1'], status: 'success',
      createdAt: 1, error: null, meta: { versioned: true, canonicalArtifacts: [] }, usage,
    };
    const archived = JSON.stringify([{
      ...variant, futureVariant: true, blockIds: ['blk_1', 'blk_0'],
      usage: { ...usage, cacheWrite5mTokens: 1 },
      meta: { ...variant.meta, roundTimings: [2], futureMeta: { id: 'large-integer' } },
    }]).replace('"large-integer"', '123456789012345678901');
    f.db.run("UPDATE chat_v2_messages SET variants_json=? WHERE id='msg_1'", [archived]);
    const response = mode === 'page'
      ? await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId, limit: 2 })
      : await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, ...(mode === 'tail' ? { tailLimit: 1 } : {}) });
    expect(response.messages.find(message => message.id === 'msg_1')?.variants).toEqual([variant]);
    expect(f.db.pluck("SELECT variants_json FROM chat_v2_messages WHERE id='msg_1'")).toBe(archived);
  });

  it.each(['attachment', 'shared', 'source'])('can reopen %s data written by a newer host without rewriting it', async field => {
    seed(2);
    const image = { id: 'att_pic', name: 'part.png', type: 'image', mimeType: 'image/png', size: 14, status: 'ready' };
    const source = { title: 'Photometry', metadata: { modelSpecific: { value: 7 } } };
    const shared = { webSearchBlockId: 'blk_1', webSearchSources: [source] };
    const extension = { extension: 'opaque-number' };
    const imagesJson = JSON.stringify([field === 'attachment' ? { ...image, ...extension } : image])
      .replace('"opaque-number"', '900719925474099312345');
    const sharedJson = JSON.stringify({
      ...shared, ...(field === 'shared' ? extension : {}),
      webSearchSources: [field === 'source' ? { ...source, ...extension } : source],
    }).replace('"opaque-number"', '900719925474099312345');
    f.db.run("UPDATE chat_v2_messages SET attachments_json=?, shared_context_json=? WHERE id='msg_1'", [imagesJson, sharedJson]);
    for (const command of ['chat_v2_load_session', 'chat_v2_load_messages_page']) {
      const response = await host.invoke<LoadSessionResponse | LoadMessagesPageResponse>(command, { sessionId });
      const restored = response.messages.find(message => message.id === 'msg_1');
      expect(restored?.attachments).toEqual([image]);
      expect(restored?.sharedContext).toEqual(shared);
    }
    expect(f.db.pluck("SELECT attachments_json FROM chat_v2_messages WHERE id='msg_1'")).toBe(imagesJson);
    expect(f.db.pluck("SELECT shared_context_json FROM chat_v2_messages WHERE id='msg_1'")).toBe(sharedJson);
  });

  it('uses only live messages for totals, equal-time tail order, byte budget, role and page offsets', async () => {
    seed(8);
    f.db.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id IN ('msg_1','msg_4','msg_7')", [deletedAt]);
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=?, content=? WHERE id='blk_5'", [deletedAt, 'x'.repeat(2000)]);
    f.db.run("UPDATE chat_v2_messages SET variants_json=? WHERE id='msg_5'", [
      JSON.stringify([{ id: 'var_5', modelId: 'x', blockIds: ['blk_5'], status: 'success', createdAt: 1 }]),
    ]);
    const full = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(ids(full.messages)).toEqual(['msg_0', 'msg_2', 'msg_3', 'msg_5', 'msg_6']);
    expect(ids(full.blocks)).toEqual(['blk_0', 'blk_2', 'blk_3', 'blk_6']);
    expect(full).not.toHaveProperty('totalMessageCount');
    expect(await host.invoke('chat_v2_session_message_count', { sessionId })).toBe(5);
    expect(await host.invoke('chat_v2_get_message_summary')).toEqual({
      total_messages: 5, user_messages: 3, assistant_messages: 2,
    });
    const tail = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, tailLimit: 3 });
    expect(tail.totalMessageCount).toBe(5);
    expect(ids(tail.messages)).toEqual(['msg_3', 'msg_5', 'msg_6']);
    expect(ids(tail.blocks)).toEqual(['blk_3', 'blk_6']);
    expect(ids(loadSessionTailWithBudget(f.db, sessionId, 3, 500).messages)).toEqual(ids(tail.messages));
    const first = await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId, limit: 2 });
    expect(first).toMatchObject({ totalMessageCount: 5, nextOffset: 2 });
    expect([...first.messages, ...tail.messages]).toEqual(full.messages);
    const last = await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', {
      sessionId, offset: first.nextOffset, limit: 3,
    });
    expect(last).not.toHaveProperty('nextOffset');
    expect(last.messages).toEqual(tail.messages);
    expect(last.blocks).toEqual(tail.blocks);
    for (const response of [full, tail, last]) {
      const message = response.messages.find(row => row.id === 'msg_5')!;
      expect(message.blockIds).toEqual([]);
      expect(message.variants?.[0]?.blockIds).toEqual([]);
    }
    const users = loadSessionMessagesWindow(f.db, sessionId, 1, 2, 'user');
    expect(users.total).toBe(3);
    expect(ids(users.messages)).toEqual(['msg_2', 'msg_6']);
    expect(ids(users.blocks)).toEqual(['blk_2', 'blk_6']);
    expect(getMessage(f.db, 'msg_5')?.variants?.[0]?.blockIds).toEqual(['blk_5']);
    expect(getBlock(f.db, 'blk_5')?.content).toHaveLength(2000);
  });

  it('preserves archive access, restores only the session, and will not resurrect a sync delete on a normal update', async () => {
    seed(2);
    await host.invoke('chat_v2_archive_session', { sessionId });
    expect(await list({ status: 'archived' })).toEqual([sessionId]);
    expect(await host.invoke('chat_v2_load_session', { sessionId })).toMatchObject({ state: { inputValue: '草稿' } });
    expect(await host.invoke('chat_v2_session_message_count', { sessionId })).toBe(2);
    f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
    f.db.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id='msg_0'", [deletedAt]);
    updateSession(f.db, { ...getSession(f.db, sessionId)!, title: 'updated' });
    expect(f.db.pluck('SELECT deleted_at FROM chat_v2_sessions')).toBe(deletedAt);
    await host.invoke('chat_v2_restore_session', { sessionId });
    const response = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(ids(response.messages)).toEqual(['msg_1']);
    expect(ids(response.blocks)).toEqual(['blk_1']);
  });

  it('does not allow deleted messages, blocks or sessions to win the newest PDF reference', async () => {
    seed(4);
    f.db.run("UPDATE chat_v2_blocks SET content='[PDF@doc_1:12]'");
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id IN ('blk_1','blk_3')", [deletedAt]);
    f.db.run("UPDATE chat_v2_messages SET deleted_at=?, attachments_json=? WHERE id='msg_2'", [
      deletedAt, JSON.stringify([{ id: 'doc_1' }]),
    ]);
    const lookup = () => host.invoke('chat_v2_list_sessions_referencing', { sourceIds: ['doc_1'] });
    expect(await lookup()).toMatchObject([{ sessionId, messageId: 'msg_0' }]);
    f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
    expect(await lookup()).toEqual([]);
  });

  it('does not replay deleted block text or tool details through the message metadata', async () => {
    seed(0);
    const canonicalContent = [{ type: 'text' as const, text: 'removed question' }];
    const { message, block } = host.ctx.chatSession.buildUserMessage({
      ...newUserMessageParams(sessionId, canonicalContent[0]!.text), canonicalContent, timestamp: 1,
    });
    createMessage(f.db, message);
    createBlock(f.db, block);
    createMessage(f.db, { id: 'msg_tools', sessionId, role: 'assistant', blockIds: ['blk_tool', 'blk_answer'],
      timestamp: 2, _meta: {
        toolResults: [{ blockId: 'blk_tool', toolCallId: 'call_x', toolName: 'test', input: null,
          output: null, success: false, error: 'removed diagnostic' }],
        responseReasoningItems: { call_x: 'removed reason' },
      },
    });
    createBlock(f.db, { id: 'blk_tool', messageId: 'msg_tools', type: 'mcp_tool', status: 'error' });
    createBlock(f.db, { id: 'blk_answer', messageId: 'msg_tools', type: 'content', status: 'success', content: 'kept' });
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id!='blk_answer'", [deletedAt]);
    for (const response of [
      await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId }),
      await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId }),
    ]) {
      expect(JSON.stringify(response)).not.toContain('removed');
      expect(ids(response.blocks)).toEqual(['blk_answer']);
    }
    f.db.run('UPDATE chat_v2_blocks SET deleted_at=NULL');
    const restored = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, tailLimit: 2 });
    expect(restored.messages[0]?._meta?.canonicalContent).toEqual(canonicalContent);
    expect(restored.messages[1]?._meta?.toolResults?.[0]?.error).toBe('removed diagnostic');
    expect(restored.messages[1]?._meta?.responseReasoningItems).toEqual({ call_x: 'removed reason' });
  });

  it('keeps valid references when a deleted block has malformed replay entries in legacy JSON', async () => {
    seed(2);
    const ref = { type: 'citation_ref', citation_id: 'citation_1' };
    const meta = { canonicalContent: [null, 'removed text', { type: 'text', text: 'removed text' }, ref] };
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_0'", [JSON.stringify(meta)]);
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_0'", [deletedAt]);
    const page = await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId });
    expect(page.messages[0]?._meta?.canonicalContent).toEqual([ref]);
    expect(ids(page.blocks)).toEqual(['blk_1']);
    expect(getMessage(f.db, 'msg_0')?._meta).toEqual(meta);
  });

  it('uses UTF-8 payload bytes and ignores deleted blocks in a partial legacy schema', async () => {
    seed(6);
    f.db.run('UPDATE chat_v2_blocks SET content=?', ['中文😀'.repeat(40)]);
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_3'", [deletedAt]);
    f.db.exec(`ALTER TABLE chat_v2_sessions RENAME COLUMN deleted_at TO old_session_marker;
      ALTER TABLE chat_v2_messages RENAME COLUMN deleted_at TO old_message_marker;`);
    const window = loadSessionTailWithBudget(f.db, sessionId, 6, 900);
    expect(ids(window.messages)).toEqual(['msg_3', 'msg_4', 'msg_5']);
    expect(ids(window.blocks)).toEqual(['blk_4', 'blk_5']);
    expect(window.totalMessageCount).toBe(6);
    f.db.exec('ALTER TABLE chat_v2_blocks RENAME COLUMN deleted_at TO old_block_marker');
    await host.invoke('chat_v2_soft_delete_session', { sessionId });
    await host.invoke('chat_v2_restore_session', { sessionId });
    expect(await list({ status: 'active' })).toEqual([sessionId]);
    expect(await host.invoke('chat_v2_count_sessions')).toBe(1);
    expect(await host.invoke('chat_v2_session_message_count', { sessionId })).toBe(6);
    const page = await host.invoke<LoadMessagesPageResponse>('chat_v2_load_messages_page', { sessionId });
    const full = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
    expect(page.messages).toEqual(full.messages);
    expect(page.blocks).toHaveLength(6);
    expect(page.blocks).toEqual(full.blocks);
  });

  it('pins one history snapshot while another WAL connection removes a message and changes the draft', async () => {
    seed(6);
    // The existing malformed-reference warning runs after reading the message rows, before reading blocks.
    f.db.run("UPDATE chat_v2_messages SET block_ids_json='{bad' WHERE id='msg_4'");
    const other = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    let committed = false;
    host.ctx.logger.exporter({ levels: { default: 3 }, export(message) {
      if (committed || !String(message.args[0]).includes('malformed block_ids_json')) return;
      other.transaction(tx => {
        tx.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id='msg_3'", [deletedAt]);
        tx.run("UPDATE chat_v2_session_state SET input_value='新草稿'");
      });
      committed = true;
    } });
    const load = () => host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, tailLimit: 3 });
    try {
      const first = await load();
      expect(committed).toBe(true);
      expect(first).toMatchObject({ totalMessageCount: 6, state: { inputValue: '草稿' } });
      expect(ids(first.messages)).toEqual(['msg_3', 'msg_4', 'msg_5']);
      expect(first.blocks.map(block => block.messageId)).toEqual(ids(first.messages));
      const second = await load();
      expect(second).toMatchObject({ totalMessageCount: 5, state: { inputValue: '新草稿' } });
      expect(ids(second.messages)).toEqual(['msg_2', 'msg_4', 'msg_5']);
      expect(second.blocks.map(block => block.messageId)).toEqual(ids(second.messages));
    } finally { f.storage.close(other); }
  });

  it('keeps committed WAL reads available and propagates maintenance failures for retry', async () => {
    seed(3);
    const load = () => host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId, tailLimit: 2 });
    const writer = await f.db.begin({ behavior: 'immediate' });
    try {
      writer.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
      expect((await load()).totalMessageCount).toBe(3);
    } finally { await writer.rollback(); }
    const lease = await f.storage.enterMaintenance(['chat_v2']);
    try {
      await expect(load()).rejects.toContain('DATABASE_ERROR');
      await expect(host.invoke('chat_v2_load_messages_page', { sessionId })).rejects.toContain('DATABASE_ERROR');
      await expect(host.invoke('chat_v2_count_sessions')).rejects.toContain('DATABASE_ERROR');
    } finally { lease.release(); }
    expect(await load()).toMatchObject({ state: { inputValue: '草稿' }, totalMessageCount: 3 });
  });

  it('rolls back the revival if the restore journal fails and allows a clean retry', async () => {
    seed(1);
    f.db.run('UPDATE chat_v2_sessions SET deleted_at=?', [deletedAt]);
    f.db.exec(`CREATE TABLE fail_journal (enabled INTEGER);
      INSERT INTO fail_journal VALUES (1);
      CREATE TRIGGER fail_restore BEFORE UPDATE OF field_deltas_json ON __change_log
      WHEN (SELECT enabled FROM fail_journal) = 1 BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`);
    await expect(host.invoke('chat_v2_restore_session', { sessionId })).rejects.toContain('journal unavailable');
    expect(f.db.pluck('SELECT deleted_at FROM chat_v2_sessions')).toBe(deletedAt);
    expect(await list({})).toEqual([]);
    f.db.run('UPDATE fail_journal SET enabled=0');
    await host.invoke('chat_v2_restore_session', { sessionId });
    expect(await list({})).toEqual([sessionId]);
    expect(f.db.pluck('SELECT COUNT(*) FROM __change_log WHERE field_deltas_json IS NOT NULL')).toBe(1);
  });
});

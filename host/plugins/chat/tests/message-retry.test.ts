/** Whole-answer retry. Inspect the committed reservation before any model writes. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestHost } from '../../../kernel/testing.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { ChatV2Error, type BackendSendRequest, type LoadSessionResponse, type RetryMessageResult,
  type Variant } from '../api.ts';
import plugin from '../index.ts';
import { createBlock } from '../repository/blocks.ts';
import { createMessage, getMessage } from '../repository/messages.ts';
import { createSession } from '../repository/sessions.ts';
import { newSession } from '../src/types.ts';
import { databaseFixture } from './database-fixture.ts';

const sessionId = 'sess_retry_message';
const messageId = 'msg_answer';
const target = { sessionId, messageId };
const oldTime = '2025-01-01T00:00:00Z';
const history = (): Variant[] => ['a', 'b', 'c'].map((name, createdAt) => ({
  id: 'var_' + name, modelId: 'model_' + name, status: 'success', createdAt, blockIds: ['blk_' + name],
}));
const image = { id: 'att_one', name: '旧图.png', type: 'image', mimeType: 'image/png',
  size: 3, previewUrl: 'data:image/png;base64,aW1n', status: 'ready' };

function snapshot(db: SqlExecutor) {
  return {
    messages: db.all('SELECT * FROM chat_v2_messages ORDER BY id'),
    blocks: db.all('SELECT * FROM chat_v2_blocks ORDER BY id'),
    journal: db.pluck('SELECT COUNT(*) FROM __change_log'),
  };
}

describe('chat_v2_retry_message admission and reservation', () => {
  let f: ReturnType<typeof databaseFixture>;
  let host: Awaited<ReturnType<typeof createTestHost>>;
  let lookup: () => Promise<void>;
  let restore: () => Promise<void>;
  let lookups: number;
  let requests: BackendSendRequest[];
  let workerCalls: string[][];
  let decrements: string[][];

  beforeEach(async () => {
    f = databaseFixture();
    requests = [];
    workerCalls = [];
    decrements = [];
    lookups = 0;
    lookup = restore = async () => {};
    host = await createTestHost({ plugins: [plugin], provide: {
      storage: f.storage,
      chatPipeline: { execute: async (_window: unknown, request: BackendSendRequest) => {
        requests.push(request);
        return request.assistantMessageId;
      } },
      llm: { getApiConfigs: async () => {
        lookups++;
        await lookup();
        return [{ id: 'vision', model: 'vision', isMultimodal: true }];
      } },
      vfs: { version: 1, database: { getConnSafe: () => f.db } },
      vfsRepo: { resources: {
        getByHash: () => ({ data: JSON.stringify({ refs: [
          { sourceId: 'img', resourceHash: 'h', type: 'image', name: image.name },
        ] }) }),
        decrementRefs: (_db: unknown, ids: string[]) => decrements.push(ids),
      } },
      agentVfsResolver: { resolveContextRefDataToBlocks: async () => {
        await restore();
        return [{ type: 'image', mediaType: image.mimeType, base64: 'aW1n' }];
      } },
      agentSubagent: { cancelWorkersDispatchedIn: (_id: string, ids: string[]) => workerCalls.push(ids) },
    } });
    createSession(f.db, newSession(sessionId, 'chat'));
    for (const [timestamp, id] of ['earlier', 'question'].entries()) {
      createMessage(f.db, { id: 'msg_' + id, sessionId, role: 'user', blockIds: ['blk_' + id], timestamp });
      createBlock(f.db, { id: 'blk_' + id, messageId: 'msg_' + id, type: 'content', content: id, status: 'success' });
    }
    // A timestamp tie is normal for fast local turns.
    createMessage(f.db, { id: messageId, sessionId, role: 'assistant', timestamp: 1, activeVariantId: 'var_a',
      blockIds: ['blk_shared', 'blk_a', 'blk_b', 'blk_c'], variants: history(), attachments: [image],
      sharedContext: { ragBlockId: 'blk_shared' } });
    for (const [blockIndex, id] of ['blk_shared', 'blk_a', 'blk_b', 'blk_c'].entries()) {
      createBlock(f.db, { id, messageId, blockIndex, status: 'success', type: 'content', content: id });
    }
    f.db.run('UPDATE chat_v2_messages SET updated_at=?', [oldTime]);
  });
  afterEach(async () => { await host.ctx.chatState.shutdownTasks(1000); await host.dispose(); f.dispose(); });

  const retry = (expectedFollowingIds: string[] = [], preserveVariant = true) =>
    host.invoke<RetryMessageResult>('chat_v2_retry_message', {
      ...target, expectedFollowingIds, options: { modelId: 'vision', preserveVariant },
    });
  const load = () => host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
  function persisted() {
    const reader = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
    try { return snapshot(reader); } finally { f.storage.close(reader); }
  }
  function unchanged(before: ReturnType<typeof snapshot>) {
    expect(persisted()).toEqual(before);
    expect(requests).toEqual([]);
    expect(workerCalls).toEqual([]);
    expect(decrements).toEqual([]);
  }
  function addLater(id = 'msg_later') {
    createMessage(f.db, { id, sessionId, role: 'user', timestamp: 2, blockIds: ['blk_' + id],
      _meta: { contextSnapshot: { userRefs: [{ resourceId: 'res_' + id, hash: 'h', typeId: 'note' }] } } });
    createBlock(f.db, { id: 'blk_' + id, messageId: id, status: 'success', type: 'content', content: id });
  }

  it('keeps the entire oversized history and its images, tools and shared context across IPC reload', async () => {
    const versions = history();
    versions[0]!.blockIds.push('blk_tool');
    versions[1]!.blockIds.push('blk_tool');
    versions[1]!.meta = null;
    versions[2]!.status = 'error';
    versions[2]!.error = '界'.repeat(90_000);
    createBlock(f.db, { id: 'blk_tool', messageId, blockIndex: 4, status: 'success', type: 'mcp_tool',
      toolName: 'test', toolInput: { text: '旧输入' }, toolOutput: { text: 'old result' } });
    f.db.run('UPDATE chat_v2_messages SET variants_json=? WHERE id=?', [JSON.stringify(versions), messageId]);
    const result = await retry();
    const reply = (await load()).messages.find(m => m.id === messageId)!;
    expect(reply.variants?.map(v => v.id)).toEqual(['var_a', 'var_b', 'var_c', result.new_variant_id]);
    expect(reply.variants?.slice(0, 3)).toEqual(versions.map(v => ({ ...v, meta: { versioned: true } })));
    expect(reply.variants?.[3]).toMatchObject({ status: 'streaming', blockIds: [], modelId: 'vision', meta: { versioned: true } });
    expect(reply.activeVariantId).toBe(result.new_variant_id);
    expect(reply.attachments).toEqual([image]);
    expect(reply.sharedContext).toEqual({ ragBlockId: 'blk_shared' });
    expect(reply.blockIds).toContain('blk_shared');
    expect(requests).toMatchObject([{ content: 'question', userMessageId: 'msg_question', options: {
      targetVariantId: result.new_variant_id, skipAssistantMessageSave: true, skipUserMessageSave: true,
    } }]);
    await host.invoke('chat_v2_switch_variant', { ...target, variantId: 'var_b' });
    const page = await host.invoke<LoadSessionResponse>('chat_v2_load_messages_page', { sessionId, offset: 0, limit: 20 });
    expect(page.messages.at(-1)?.activeVariantId).toBe('var_b');
    expect(page.blocks.find(b => b.id === 'blk_tool')).toMatchObject({
      toolInput: { text: '旧输入' }, toolOutput: { text: 'old result' },
    });
  });

  it('patches only the owned fields even below the size limit and advances the sync clock', async () => {
    const number = '123456789012345678901';
    const opaque = '"opaque":' + number;
    const versions = JSON.stringify(history()).replaceAll('"createdAt":', opaque + ',"createdAt":');
    const meta = '{' + opaque + ',"toolResults":[{"blockId":"blk_b","input":42,"output":"historical"}]}';
    const attachments = JSON.stringify([image]).replace('{', '{' + opaque + ',');
    const shared = '{' + opaque + ',"memoryBlockId":"blk_b"}';
    f.db.run(`UPDATE chat_v2_messages SET variants_json=?,meta_json=?,attachments_json=?,shared_context_json=?
      WHERE id=?`, [versions, meta, attachments, shared, messageId]);
    await retry();
    const row = f.db.get<{ variants_json: string; updated_at: string }>('SELECT * FROM chat_v2_messages WHERE id=?', [messageId])!;
    expect(row).toMatchObject({ meta_json: meta, attachments_json: attachments, shared_context_json: shared });
    expect(row.variants_json.split(number)).toHaveLength(4);
    expect(Date.parse(row.updated_at)).toBeGreaterThan(Date.parse(oldTime));
  });

  it('promotes a stopped legacy answer without rounding its skill version or dropping opaque metadata', async () => {
    const oldVersion = '9007199254740993';
    const meta = `{"skillSnapshotAfter":{"version":${oldVersion}},"stoppedByUser":true,"terminalError":"offline",
      "unknown":123456789012345678901,"chatParams":{"modelId":"original"}}`;
    f.db.run(`UPDATE chat_v2_messages SET variants_json=NULL, active_variant_id=NULL, meta_json=? WHERE id=?`,
      [meta, messageId]);
    const result = await retry();
    const row = f.db.get<{ variants_json: string; meta_json: string }>(
      'SELECT variants_json,meta_json FROM chat_v2_messages WHERE id=?', [messageId])!;
    expect(row.variants_json).toContain('"version":' + oldVersion);
    expect(row.meta_json).toContain('"unknown":123456789012345678901');
    expect(row.meta_json).not.toMatch(/stoppedByUser|terminalError/);
    expect(getMessage(f.db, messageId)?.variants).toMatchObject([
      { id: 'var_v1_' + messageId, modelId: 'original', status: 'cancelled', error: 'offline' },
      { id: result.new_variant_id, status: 'streaming', blockIds: [] },
    ]);
    await host.invoke('chat_v2_switch_variant', { ...target, variantId: 'var_v1_' + messageId });
    expect(f.db.pluck('SELECT skill_state_json FROM chat_v2_session_state WHERE session_id=?', [sessionId]))
      .toContain('"version":9007199254740994');
  });

  it('rejects a damaged reference in a later message before deleting anything', async () => {
    addLater();
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_later'",
      [JSON.stringify({ contextSnapshot: { userRefs: [null] } })]);
    const before = snapshot(f.db);
    await expect(retry(['msg_later'])).rejects.toContain('VALIDATION_ERROR');
    unchanged(before);
  });

  it('maps a malformed original replay skill snapshot to a retryable command failure', async () => {
    addLater();
    const meta = { skillSnapshotAfter: { manualPinnedSkillIds: [null, 2] } };
    f.db.run('UPDATE chat_v2_messages SET meta_json=? WHERE id=?', [JSON.stringify(meta), messageId]);
    const before = snapshot(f.db);
    await expect(host.invoke('chat_v2_retry_message', {
      ...target, expectedFollowingIds: ['msg_later'], options: { modelId: 'vision', replayMode: 'original', preserveVariant: true },
    })).rejects.toContain('VALIDATION_ERROR');
    unchanged(before);
  });

  it('binds the retry to an explicit earlier question even when another user text is closer', async () => {
    f.db.run("UPDATE chat_v2_messages SET parent_id='msg_earlier' WHERE id=?", [messageId]);
    await retry();
    expect(requests).toMatchObject([{ content: 'earlier', userMessageId: 'msg_earlier' }]);
  });

  it.each([
    ['session', 'chat_v2_sessions', sessionId], ['reply', 'chat_v2_messages', messageId],
    ['question', 'chat_v2_messages', 'msg_question'], ['question text', 'chat_v2_blocks', 'blk_question'],
  ])('rejects a deleted %s before looking up the model or touching later turns', async (_, table, id) => {
    addLater();
    f.db.run(`UPDATE ${table} SET deleted_at=? WHERE id=?`, [oldTime, id]);
    const before = snapshot(f.db);
    await expect(retry(['msg_later'])).rejects.toContain('"code"');
    unchanged(before);
    expect(lookups).toBe(0);
  });

  it('confirms and rewinds only live later messages, preserving hidden rows and their refs', async () => {
    addLater('msg_hidden');
    addLater();
    f.db.run("UPDATE chat_v2_messages SET deleted_at=? WHERE id='msg_hidden'", [oldTime]);
    const hidden = getMessage(f.db, 'msg_hidden');
    expect((await retry(['msg_later'])).deleted_message_ids).toEqual(['msg_later']);
    expect(getMessage(f.db, 'msg_hidden')).toEqual(hidden);
    expect(workerCalls).toEqual([['msg_later']]);
    expect(decrements).toEqual([['res_msg_later']]);
    expect((await load()).messages.map(m => m.id)).toEqual(['msg_earlier', 'msg_question', messageId]);
  });

  it.each([
    ['question text', "UPDATE chat_v2_blocks SET content='different' WHERE id='blk_question'"],
    ['question references', "UPDATE chat_v2_messages SET meta_json='{\"contextSnapshot\":{}}' WHERE id='msg_question'"],
    ['reply role', "UPDATE chat_v2_messages SET role='user' WHERE id='msg_answer'"],
    ['version model', "UPDATE chat_v2_messages SET variants_json=json_set(variants_json,'$[0].modelId','new') WHERE id='msg_answer'"],
    ['reply visibility', "UPDATE chat_v2_messages SET deleted_at='2026-01-01' WHERE id='msg_answer'"],
  ])('does not rewind after another connection changes the %s during lookup', async (_, sql) => {
    addLater();
    let edited: ReturnType<typeof snapshot>;
    lookup = async () => {
      const writer = f.storage.openFile(f.db.path, { profile: 'chat_v2', mustExist: true });
      try { writer.run(sql); edited = snapshot(writer); } finally { f.storage.close(writer); }
    };
    await expect(retry(['msg_later'])).rejects.toContain('"code"');
    unchanged(edited!);
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
  });

  it('respects a new selection made during asynchronous model lookup', async () => {
    lookup = async () => { await host.invoke('chat_v2_switch_variant', { ...target, variantId: 'var_c' }); };
    await expect(retry()).rejects.toContain('VALIDATION_ERROR');
    expect(getMessage(f.db, messageId)?.activeVariantId).toBe('var_c');
    expect(requests).toEqual([]);
  });

  it('allows Stop during image restoration and leaves a replacement stream alone', async () => {
    addLater();
    const meta = { contextSnapshot: { userRefs: [{ resourceId: 'res_img', hash: 'h', typeId: 'image' }] } };
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'", [JSON.stringify(meta)]);
    const before = snapshot(f.db);
    restore = async () => {
      await host.invoke('chat_v2_cancel_stream', target);
      host.ctx.chatState.registerStream(sessionId);
    };
    await expect(retry(['msg_later'])).rejects.toBe(new ChatV2Error('Cancelled').toCommandError());
    unchanged(before);
    expect(host.ctx.chatState.hasActiveStream(sessionId)).toBe(true);
  });

  it.each(['model', 'image'] as const)('stops without waiting for a stalled %s lookup', async phase => {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const wait = () => { start(); return pending; };
    if (phase === 'model') lookup = wait;
    else {
      restore = wait;
      const meta = { contextSnapshot: { userRefs: [{ resourceId: 'res_img', hash: 'h', typeId: 'image' }] } };
      f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'", [JSON.stringify(meta)]);
    }
    const before = snapshot(f.db);
    const command = retry().catch((error: unknown) => error);
    await started;
    await host.invoke('chat_v2_cancel_stream', target);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 500); });
      expect(await Promise.race([command, timeout])).toBe(new ChatV2Error('Cancelled').toCommandError());
    } finally {
      clearTimeout(timer);
      release();
      await command;
    }
    unchanged(before);
    expect(host.ctx.chatState.hasActiveStream(sessionId)).toBe(false);
  });

  it('returns a recoverable error if an attachment cannot be read, then restores the original image on retry', async () => {
    addLater();
    const meta = { contextSnapshot: { userRefs: [{ resourceId: 'res_img', hash: 'h', typeId: 'image' }] } };
    f.db.run("UPDATE chat_v2_messages SET meta_json=? WHERE id='msg_question'", [JSON.stringify(meta)]);
    const before = snapshot(f.db);
    restore = async () => { throw new Error('read failure'); };
    await expect(retry(['msg_later'])).rejects.toContain('VALIDATION_ERROR');
    unchanged(before);
    restore = async () => {};
    await retry(['msg_later']);
    expect(requests[0]?.userContextRefs?.[0]?.formattedBlocks).toEqual([
      { type: 'image', mediaType: image.mimeType, base64: 'aW1n' },
    ]);
  });

  it('does not delete new turns added during preparation by a caller without a confirmation scope', async () => {
    let edited: ReturnType<typeof snapshot>;
    lookup = async () => { addLater(); edited = snapshot(f.db); };
    await expect(host.invoke('chat_v2_retry_message', {
      ...target, options: { modelId: 'vision', preserveVariant: true },
    })).rejects.toContain('Later messages changed');
    unchanged(edited!);
  });

  it.each(['pending', 'streaming'])('respects a %s reservation already present in synced history', async status => {
    const versions = history();
    versions[2]!.status = status;
    f.db.run('UPDATE chat_v2_messages SET variants_json=? WHERE id=?', [JSON.stringify(versions), messageId]);
    const before = snapshot(f.db);
    await expect(retry()).rejects.toContain('cancel');
    unchanged(before);
  });

  it('leaves a tombstone intact when deleting its parent would cascade through it', async () => {
    addLater();
    f.db.run("UPDATE chat_v2_blocks SET deleted_at=? WHERE id='blk_msg_later'", [oldTime]);
    const before = snapshot(f.db);
    await expect(retry(['msg_later'])).rejects.toContain('branch');
    unchanged(before);
  });

  it('rolls back the reservation, suffix and journal if COMMIT fails, then accepts a fresh retry', async () => {
    addLater();
    f.db.exec(`CREATE TABLE reject_commit (parent TEXT REFERENCES chat_v2_sessions(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER enforce_commit AFTER UPDATE OF variants_json ON chat_v2_messages
      BEGIN INSERT INTO reject_commit VALUES ('no_parent'); END`);
    const before = snapshot(f.db);
    await expect(retry(['msg_later'])).rejects.toContain('FOREIGN KEY constraint failed');
    unchanged(before);
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    f.db.exec('DROP TRIGGER enforce_commit');
    expect((await retry(['msg_later'])).deleted_message_ids).toEqual(['msg_later']);
    expect(workerCalls).toEqual([['msg_later']]);
    expect(decrements).toEqual([['res_msg_later']]);
  });
});

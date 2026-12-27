/** Pause real chat retries at the provider boundary, after admission and before
 * the result transaction. All data lives in the migrated test host. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPipelineHost } from './chat-host.ts';
import { CompactionRunner } from '../src/compaction-run.ts';
import type { ChatMessage, Variant } from '../../chat/api.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const window = { window: 'main', webview: 'main' } as const;
const db = () => host.ctx.chatSession.database.getConnSafe();
const options = { memoryEnabled: false, enableThinking: false, disableTools: true };
const parallelModelIds = ['cfg-b', 'cfg-c'];
let during: ((body: string) => void) | undefined;
let injectedError: unknown;
const server = createServer(async (request, response) => {
  const parts: Buffer[] = [];
  for await (const chunk of request) parts.push(Buffer.from(chunk));
  const inject = during;
  during = undefined;
  try { inject?.(Buffer.concat(parts).toString('utf8')); } catch (error) { injectedError = error; }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: {"choices":[{"delta":{"content":"新回答 after retry"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: parallelModelIds.map(id => ({
    id, name: id, apiKey: '', authMode: 'none', model: 'model-' + id.slice(-1),
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true,
    supportsTools: false, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
}, 60_000);
afterEach(() => {
  const error = injectedError;
  injectedError = undefined;
  const skipped = during;
  during = undefined;
  if (error) throw error;
  expect(skipped, 'provider boundary reached').toBeUndefined();
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

const stamp = '2026-11-01T00:00:00Z';
const opaque = '{"future":{"id":123456789012345678901,"weight":2.000}}';
let sequence = 0;
function turn() {
  const n = ++sequence;
  const owner = host.ctx.chatSession;
  const sessionId = `sess_result_${n}`, messageId = `msg_result_${n}`, userId = `msg_question_${n}`;
  const question = `blk_question_${n}`, shared = `blk_shared_${n}`;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question] });
  owner.createBlockWithConn(db(), { id: question, messageId: userId, type: 'content', status: 'success', content: 'question', blockIndex: 0 });
  const variants: Variant[] = ['a', 'b', 'c'].map((name, i) => ({
    id: 'var_' + name, createdAt: i + 1, modelId: 'model-' + name, configId: 'cfg-' + name,
    status: name === 'b' ? 'cancelled' : 'success', blockIds: name === 'b' ? [] : [shared],
  }));
  owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2, variants,
    blockIds: [shared], sharedContext: { ragBlockId: shared }, activeVariantId: 'var_a' });
  owner.createBlockWithConn(db(), { id: shared, messageId, type: 'content', status: 'success', content: 'kept', blockIndex: 0 });
  const retry = (ids?: string[]) => ids
    ? host.invoke('chat_v2_retry_variants', { sessionId, messageId, variantIds: ids, options }, window)
    : host.invoke('chat_v2_retry_variant', { sessionId, messageId, variantId: 'var_b', options }, window);
  const read = () => owner.getMessage(messageId)!;
  const blocks = () => owner.getMessageBlocks(messageId).map(b => b.content);
  const raw = () => db().get<{ meta_json: string; variants_json: string; active_variant_id: string }>(
    'SELECT meta_json, variants_json, active_variant_id FROM chat_v2_messages WHERE id = ?', [messageId])!;
  const setVersions = (versions: Variant[]) =>
    db().run('UPDATE chat_v2_messages SET variants_json = ? WHERE id = ?', [JSON.stringify(versions), messageId]);
  const reserve = () => {
    setVersions([...variants, { id: 'var_added', status: 'streaming', createdAt: 11, modelId: 'cfg-b', blockIds: [] }]);
    db().run("UPDATE chat_v2_messages SET active_variant_id = 'var_added' WHERE id = ?", [messageId]);
  };
  const parallel = () => host.ctx.chatPipeline.execute(window, { sessionId, content: 'question', assistantMessageId: messageId,
    options: { ...options, parallelModelIds, skipUserMessageSave: true, skipAssistantMessageSave: true, targetVariantId: 'var_added' } },
  new AbortController().signal, null);
  return { sessionId, messageId, userId, question, read, raw, blocks, retry, reserve, parallel, setVersions, shared };
}

it.each(['single', 'batch'])('keeps a newer selection and oversized history when a %s retry finishes', async kind => {
  const t = turn();
  const large = '界'.repeat(90_000);
  during = () => {
    db().run(`UPDATE chat_v2_messages SET active_variant_id = 'var_c', meta_json = ?,
      variants_json = json_set(variants_json, '$[2].error', ?) WHERE id = ?`, [opaque, large, t.messageId]);
  };
  await t.retry(kind === 'single' ? undefined : ['var_b']);
  const { messages } = await host.invoke<{ messages: ChatMessage[] }>('chat_v2_load_session', { sessionId: t.sessionId }, window);
  const answer = messages.find(m => m.id === t.messageId)!;
  expect(answer.variants?.map(v => v.id)).toEqual(['var_a', 'var_b', 'var_c']);
  expect(answer.variants?.[2]?.error?.length).toBe(large.length);
  expect(answer.activeVariantId).toBe('var_c');
  expect(answer.variants?.[1]?.status).toBe('success');
  expect(t.raw().meta_json).toBe(opaque);
  expect(t.blocks().sort()).toEqual(['kept', '新回答 after retry']);
});

it('does not round or discard unknown fields in the target, its metadata or siblings', async () => {
  const t = turn();
  during = () => {
    db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json,
      '$[0].extension', json(?), '$[1].extension', json(?), '$[1].meta', json(?)) WHERE id = ?`,
    [opaque, opaque, opaque, t.messageId]);
  };
  await t.retry();
  expect(t.raw().variants_json.match(/123456789012345678901/g)).toHaveLength(3);
  expect(t.read().activeVariantId).toBe('var_b');
});

it.each(['message', 'session', 'question', 'question block'])('does not publish into a deleted %s', async target => {
  const t = turn();
  during = () => {
    const [table, id] = target === 'session' ? ['chat_v2_sessions', t.sessionId] :
      target === 'question block' ? ['chat_v2_blocks', t.question] :
        ['chat_v2_messages', target === 'message' ? t.messageId : t.userId];
    db().run(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`, [stamp, id]);
  };
  await expect(t.retry()).rejects.toBeDefined();
  expect(t.blocks()).toEqual(['kept']);
  expect(t.read().variants?.[1]?.status).toBe(target === 'session' || target === 'message' ? 'pending' : 'error');
});

it.each(['success', 'pending'])('does not overwrite or settle a replacement %s version in a batch', async status => {
  const t = turn();
  during = () => {
    db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json,
      '$[1].createdAt', 101, '$[1].modelId', 'replacement', '$[1].status', ?) WHERE id = ?`, [status, t.messageId]);
  };
  await expect(t.retry(['var_b', 'var_c'])).rejects.toBeDefined();
  expect(t.read().variants?.[1]).toMatchObject({ createdAt: 101, status, blockIds: [], modelId: 'replacement' });
  expect(t.read().variants?.[2]?.status).toBe('success');
  expect(t.blocks().sort()).toEqual(['kept', '新回答 after retry']);
});

it('adds reservations and commits both parallel results without shrinking historical versions', async () => {
  const t = turn();
  t.reserve();
  db().run(`UPDATE chat_v2_messages SET meta_json = ?, variants_json = json_set(variants_json,
    '$[2].error', ?) WHERE id = ?`, [opaque, '重'.repeat(90_000), t.messageId]);
  let reserved: string[] = [];
  during = () => {
    reserved = t.read().variants!.map(v => v.id);
    db().run("UPDATE chat_v2_messages SET active_variant_id = 'var_c' WHERE id = ?", [t.messageId]);
  };
  await t.parallel();
  expect(reserved.slice(0, 4)).toEqual(['var_a', 'var_b', 'var_c', 'var_added']);
  expect(reserved).toHaveLength(5);
  expect(t.read().variants?.map(v => v.id)).toEqual(reserved);
  expect(t.read().variants?.slice(-2).map(v => v.status)).toEqual(['success', 'success']);
  expect(t.raw().meta_json).toContain('123456789012345678901');
  expect(t.read().sharedContext?.ragBlockId).toBe(t.shared);
  expect(t.read().activeVariantId).toBe('var_c');
});

it('does not resurrect a removed parallel reservation or leave its sibling busy', async () => {
  const t = turn();
  t.reserve();
  during = () => { t.setVersions(t.read().variants!.slice(0, -1)); };
  await expect(t.parallel()).rejects.toBeDefined();
  expect(t.read().variants?.map(v => v.id)).toEqual(['var_a', 'var_b', 'var_c', 'var_added']);
  expect(t.read().variants?.at(-1)?.status).toBe('error');
  expect(t.blocks()).toEqual(['kept']);
});

it('recovers a failed result transaction without reserializing history or orphaning text', async () => {
  const t = turn();
  during = () => {
    db().run('UPDATE chat_v2_messages SET meta_json = ? WHERE id = ?', [opaque, t.messageId]);
    db().run(`CREATE TRIGGER reject_result BEFORE UPDATE OF variants_json ON chat_v2_messages
      WHEN OLD.id = '${t.messageId}' AND json_extract(NEW.variants_json, '$[1].status') = 'success'
      BEGIN SELECT RAISE(ABORT, 'result denied'); END`);
  };
  await expect(t.retry()).rejects.toContain('result denied');
  expect(t.read().variants?.[1]).toMatchObject({ status: 'error', error: expect.stringContaining('result denied') });
  expect(t.raw().meta_json).toBe(opaque);
  expect(t.blocks()).toEqual(['kept']);
});

it('keeps a selection already changed before parallel model preparation', async () => {
  const t = turn();
  t.reserve();
  db().run("UPDATE chat_v2_messages SET active_variant_id = 'var_a' WHERE id = ?", [t.messageId]);
  await t.parallel();
  expect(t.read().activeVariantId).toBe('var_a');
  expect(t.read().variants?.slice(-2).map(v => v.status)).toEqual(['success', 'success']);
});

it('clears the old terminal flags only when a successful retry takes over', async () => {
  const t = turn();
  during = () => {
    db().run(`UPDATE chat_v2_messages SET meta_json = json_set(?, '$.stoppedByUser', json('true'),
      '$.terminalError', 'earlier failure') WHERE id = ?`, [opaque, t.messageId]);
  };
  await t.retry();
  const { messages } = await host.invoke<{ messages: ChatMessage[] }>('chat_v2_load_session', { sessionId: t.sessionId }, window);
  const persisted = messages.find(m => m.id === t.messageId)!;
  expect(persisted.activeVariantId).toBe('var_b');
  expect(persisted._meta?.stoppedByUser).toBeUndefined();
  expect(persisted._meta?.terminalError).toBeUndefined();
  expect(t.raw().meta_json).toBe(opaque);
});

it('leaves an independent block tombstone untouched when its id collides with the streamed result', async () => {
  const t = turn();
  let id: string | undefined;
  const off = host.ctx.backendEvents.listenWindow(window, `chat_v2_event_${t.sessionId}`, raw => {
    const event = raw as { type: string; phase: string; blockId: string };
    if (event.type !== 'content' || event.phase !== 'start') return;
    id = event.blockId;
    host.ctx.chatSession.createBlockWithConn(db(), { id, messageId: t.messageId, type: 'content',
      status: 'success', content: 'peer deleted', blockIndex: 1 });
    db().run('UPDATE chat_v2_blocks SET deleted_at = ? WHERE id = ?', [stamp, id]);
  });
  try { await expect(t.retry()).rejects.toBeDefined(); } finally { off(); }
  expect(id).toBeTruthy();
  expect(db().get('SELECT content, deleted_at FROM chat_v2_blocks WHERE id = ?', [id!]))
    .toEqual({ content: 'peer deleted', deleted_at: stamp });
  expect(t.read().variants?.[1]).toMatchObject({ status: 'error', blockIds: [] });
});

it('rolls back a silent block insertion failure without invalidating a successful batch sibling', async () => {
  const t = turn();
  during = () => {
    db().run(`CREATE TRIGGER skip_one_block BEFORE INSERT ON chat_v2_blocks
      WHEN NEW.message_id = '${t.messageId}' AND (SELECT active_variant_id FROM chat_v2_messages
      WHERE id = NEW.message_id) = 'var_b' BEGIN SELECT RAISE(IGNORE); END`);
  };
  await expect(t.retry(['var_b', 'var_c'])).rejects.toContain('Could not save the reply content');
  expect(t.read().variants?.map(v => v.status)).toEqual(['success', 'error', 'success']);
  expect(t.read().activeVariantId).toBe('var_c');
  expect(t.blocks().sort()).toEqual(['kept', '新回答 after retry']);
});

it('rolls back version selection and text when skill restoration fails', async () => {
  const t = turn();
  during = () => {
    db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json, '$[1].meta',
      json('{"skillSnapshotAfter":{"manualPinnedSkillIds":["test"],"version":7}}')) WHERE id = ?`, [t.messageId]);
    db().run(`CREATE TRIGGER reject_skills BEFORE INSERT ON chat_v2_session_state
      WHEN NEW.session_id = '${t.sessionId}' AND NEW.active_skill_ids_json IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'skills denied'); END`);
  };
  await expect(t.retry()).rejects.toContain('skills denied');
  expect(t.read().activeVariantId).toBe('var_a');
  expect(t.read().variants?.[1]).toMatchObject({ status: 'error', blockIds: [] });
  expect(t.blocks()).toEqual(['kept']);
});

it.each([true, false])('binds a branched reply to its explicit user parent, editing parent = %s', async editParent => {
  const t = turn();
  const owner = host.ctx.chatSession;
  const parent = 'msg_parent_' + t.sessionId, block = 'blk_parent_' + t.sessionId;
  owner.createMessage({ id: parent, sessionId: t.sessionId, role: 'user', timestamp: 0, blockIds: [block] });
  owner.createBlockWithConn(db(), { id: block, messageId: parent, type: 'content', status: 'success', content: 'parent', blockIndex: 0 });
  db().run('UPDATE chat_v2_messages SET parent_id = ? WHERE id = ?', [parent, t.messageId]);
  during = () => { db().run("UPDATE chat_v2_blocks SET content = 'changed' WHERE id = ?", [editParent ? block : t.question]); };
  if (editParent) await expect(t.retry()).rejects.toBeDefined();
  else await t.retry();
  expect(t.read().variants?.[1]?.status).toBe(editParent ? 'error' : 'success');
});

it('rejects overlapping question and reply ids before creating either row', async () => {
  const t = turn();
  const id = t.messageId + '_overlap';
  await expect(host.ctx.chatPipeline.execute(window, { sessionId: t.sessionId, content: 'overlap',
    userMessageId: id, assistantMessageId: id, options: { ...options, parallelModelIds } },
  new AbortController().signal, null)).rejects.toMatchObject({ kind: 'Validation' });
  expect(host.ctx.chatSession.getMessage(id)).toBeNull();
  expect(host.ctx.chatSession.getMessageBlocks(id)).toEqual([]);
});

it('never recreates a fresh parallel answer removed during the run', async () => {
  const t = turn(), userMessageId = t.userId + '_new', assistantMessageId = t.messageId + '_new';
  during = () => { db().run('DELETE FROM chat_v2_messages WHERE id = ?', [assistantMessageId]); };
  await expect(host.ctx.chatPipeline.execute(window, { sessionId: t.sessionId, content: 'fresh',
    userMessageId, assistantMessageId, options: { ...options, parallelModelIds } },
  new AbortController().signal, null)).rejects.toMatchObject({ kind: 'MessageNotFound' });
  expect(host.ctx.chatSession.getMessage(assistantMessageId)).toBeNull();
  expect(host.ctx.chatSession.getMessageBlocks(assistantMessageId)).toEqual([]);
  expect(host.ctx.chatSession.getMessageBlocks(userMessageId).map(b => b.content)).toEqual(['fresh']);
  expect(host.events.filter(e => e.event === `chat_v2_session_${t.sessionId}`)
    .map(e => (e.payload as { eventType: string }).eventType)).toEqual(['stream_start', 'stream_error']);
});

it.each(['persistent_stable_id', 'supersedes'])('leaves a replaced message alone when only %s changed', async column => {
  const t = turn();
  during = () => {
    db().run(`UPDATE chat_v2_messages SET ${column} = 'replacement' WHERE id = ?`, [t.messageId]);
  };
  await expect(t.retry()).rejects.toContain('changed');
  expect(t.read().variants?.[1]).toMatchObject({ status: 'pending', blockIds: [] });
  expect(t.blocks()).toEqual(['kept']);
});

it.each(['persistent_stable_id', 'canonicalContent'])('rejects a change to the implicit question’s %s', async field => {
  const t = turn();
  during = () => {
    if (field === 'persistent_stable_id') {
      db().run("UPDATE chat_v2_messages SET persistent_stable_id = 'replacement' WHERE id = ?", [t.userId]);
    } else {
      db().run('UPDATE chat_v2_messages SET meta_json = ? WHERE id = ?',
        [JSON.stringify({ canonicalContent: [{ type: 'text', text: 'replacement' }] }), t.userId]);
    }
  };
  await expect(t.retry()).rejects.toContain('changed');
  expect(t.read().variants?.[1]).toMatchObject({ status: 'error', blockIds: [] });
  expect(t.blocks()).toEqual(['kept']);
});

it('compiles the explicit parent and excludes it from compaction for a branched retry', async () => {
  const t = turn();
  const parent = 'msg_source_' + t.sessionId, block = 'blk_source_' + t.sessionId;
  const owner = host.ctx.chatSession;
  const canonical = [{ type: 'text', text: 'canonical parent' }] as const;
  owner.createMessage({ id: parent, sessionId: t.sessionId, role: 'user', timestamp: 0,
    blockIds: [block], _meta: { canonicalContent: [...canonical] } });
  owner.createBlockWithConn(db(), { id: block, messageId: parent, type: 'content', status: 'success',
    content: 'source-prompt', blockIndex: 0 });
  db().run('UPDATE chat_v2_messages SET parent_id = ? WHERE id = ?', [parent, t.messageId]);
  db().run('UPDATE chat_v2_messages SET meta_json = ? WHERE id = ?',
    [JSON.stringify({ canonicalContent: [{ type: 'text', text: 'intervening canonical' }] }), t.userId]);
  db().run("UPDATE chat_v2_blocks SET content = 'intervening-hint' WHERE id = ?", [t.question]);
  const originals = () => [owner.getMessage(parent), owner.getMessageBlocks(parent),
    owner.getMessage(t.userId), owner.getMessageBlocks(t.userId)];
  const before = originals();
  let payload = '';
  during = body => { payload = body; };
  const compact = vi.spyOn(CompactionRunner.prototype, 'compactForRequestWith').mockResolvedValue(true);
  const stream = vi.spyOn(host.ctx.llmModel2Streaming, 'callUnifiedModel2Stream')
    .mockResolvedValueOnce({ kind: 'error', error: { code: 'COMPACTION_REQUIRED', message: 'Compaction required' } });
  try {
    await t.retry();
    expect(compact).toHaveBeenCalledTimes(1);
    expect.soft(compact.mock.calls[0]![2]).toEqual([t.messageId, parent]);
    expect(stream).toHaveBeenCalledTimes(2);
    for (const [input] of stream.mock.calls) {
      const users = input.chatHistory.filter(m => m.role === 'user');
      expect.soft(users.at(-1)?.metadata?.canonicalContent).toEqual(canonical);
      expect.soft(users.filter(m => m.content.includes('source-prompt'))).toHaveLength(1);
    }
    expect(payload.match(/source-prompt/g)).toHaveLength(1);
    expect(payload.match(/intervening-hint/g)).toHaveLength(1);
    expect(originals()).toEqual(before);
    expect(t.read().variants?.[1]?.status).toBe('success');
  } finally { stream.mockRestore(); compact.mockRestore(); }
});

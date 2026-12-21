/** Whole-answer single-model retries, with a migrated host and a paused local provider. */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { ChatMessage, MessageBlock } from '../../chat/api.ts';
import { resolveExecutionOwnerStore } from '../src/execution-runtime.ts';
import { createPipelineHost } from './chat-host.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const window = { window: 'main', webview: 'main' } as const;
const db = () => host.ctx.chatSession.database.getConnSafe();
const options = { modelId: 'cfg-test', disableTools: true, enableThinking: false, memoryEnabled: false };
const stamp = '2026-10-01T00:00:00Z';
const opaque = '{"future":{"count":123456789012345678901}}';
const body = '本轮回答 streamed text';
const chunk = (content: string, done = false) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: done ? 'stop' : null }] })}\n\n`;
let pending: ServerResponse | undefined;
let providerMessages: { role: string; content: string }[];
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  providerMessages = JSON.parse(Buffer.concat(chunks).toString()).messages;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  pending = response;
});
const drain = () => vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 5000 });
async function finish() {
  pending!.end(chunk(body, true) + 'data: [DONE]\n\n');
  pending = undefined;
  await drain();
}

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: [{ id: 'cfg-test', name: 'test',
    apiKey: '', authMode: 'none', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    model: 'test-model', apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true,
    supportsTools: false, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false }] });
}, 60_000);
afterEach(async () => {
  if (pending) await finish();
  vi.restoreAllMocks();
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

let sequence = 0;
function turn() {
  const n = ++sequence;
  const owner = host.ctx.chatSession;
  const sessionId = 'sess_stream_' + n, messageId = 'msg_answer_' + n, userId = 'msg_question_' + n;
  const question = 'blk_question_' + n, original = 'blk_original_' + n;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question] });
  owner.createBlockWithConn(db(), { id: question, messageId: userId, type: 'content', status: 'success', content: 'question', blockIndex: 0 });
  owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: [original],
    activeVariantId: 'var_old', variants: [{ id: 'var_old', modelId: 'original', status: 'success', createdAt: 1, blockIds: [original] }] });
  owner.createBlockWithConn(db(), { id: original, messageId, type: 'content', status: 'success', content: 'original', blockIndex: 0 });
  const read = () => owner.getMessage(messageId)!;
  const raw = () => db().get<{ variants_json: string; meta_json: string; shared_context_json: string; block_ids_json: string }>(
    'SELECT variants_json, meta_json, shared_context_json, block_ids_json FROM chat_v2_messages WHERE id = ?', [messageId])!;
  const reopen = () => host.invoke<{ messages: ChatMessage[]; blocks: MessageBlock[] }>('chat_v2_load_session', { sessionId }, window);
  const events = () => host.events.filter(e => e.event === 'chat_v2_session_' + sessionId)
    .map(e => (e.payload as { eventType: string }).eventType).filter(s => s?.startsWith('stream_'));
  const switchBack = () => host.invoke('chat_v2_switch_variant', { sessionId, messageId, variantId: 'var_old' }, window);
  const retry = async () => {
    const result = await host.invoke<{ new_variant_id: string }>('chat_v2_retry_message',
      { sessionId, messageId, options: { ...options, preserveVariant: true }, expectedFollowingIds: [] }, window);
    await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
    return result.new_variant_id;
  };
  return { sessionId, messageId, userId, question, original, read, raw, reopen, events, switchBack, retry };
}

it('keeps a reader on the older answer they selected during a registered retry', async () => {
  const t = turn();
  const id = await t.retry();
  expect(providerMessages.filter(m => m.role === 'user')).toHaveLength(1);
  await t.switchBack();
  await finish();
  const { messages, blocks } = await t.reopen();
  expect(messages.map(m => m.id)).toEqual([t.userId, t.messageId]);
  expect(messages[1]!.activeVariantId).toBe('var_old');
  const version = messages[1]!.variants!.find(v => v.id === id)!;
  expect(version.status).toBe('success');
  expect(blocks.find(b => b.id === version.blockIds[0])?.content).toBe(body);
  expect(blocks.find(b => b.id === t.original)?.content).toBe('original');
  expect(t.events()).toEqual(['stream_start', 'stream_complete']);
});

it('patches only the reserved item in an oversized, forward-compatible history', async () => {
  const t = turn();
  const id = await t.retry();
  db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json,
    '$[0].error', ?, '$[0].future', json(?), '$[1].meta.future', json(?)),
    meta_json = ?, shared_context_json = ? WHERE id = ?`, ['界'.repeat(90_000), opaque, opaque, opaque, opaque, t.messageId]);
  await finish();
  expect(t.read().variants?.map(v => v.id)).toEqual(['var_old', id]);
  expect(t.raw().variants_json.match(/123456789012345678901/g)).toHaveLength(2);
  expect(t.raw().meta_json).toContain('123456789012345678901');
  expect(t.raw().shared_context_json).toBe(opaque);
  expect(t.events()).toEqual(['stream_start', 'stream_complete']);
});

it.each(['remove', 'replace', 'finalize', 'message', 'session', 'question', 'edit', 'question block'] as const)(
  'does not publish a late reply after a concurrent %s change', async (kind) => {
    const t = turn();
    await t.retry();
    if (kind === 'remove') {
      db().run(`UPDATE chat_v2_messages SET variants_json = json_remove(variants_json, '$[1]'),
        active_variant_id = 'var_old' WHERE id = ?`, [t.messageId]);
    } else if (kind === 'replace' || kind === 'finalize') {
      db().run(`UPDATE chat_v2_messages SET variants_json = json_set(variants_json,
        '$[1].createdAt', 900, '$[1].status', ?) WHERE id = ?`, [kind === 'replace' ? 'streaming' : 'success', t.messageId]);
    } else if (kind === 'edit') {
      db().run("UPDATE chat_v2_blocks SET content = 'edited' WHERE id = ?", [t.question]);
    } else {
      const [table, key] = kind === 'session' ? ['chat_v2_sessions', t.sessionId] :
        kind === 'question block' ? ['chat_v2_blocks', t.question] :
          ['chat_v2_messages', kind === 'message' ? t.messageId : t.userId];
      db().run(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`, [stamp, key]);
    }
    const before = t.raw();
    await finish();
    expect(t.events()).toEqual(['stream_start', 'stream_error']);
    expect(host.ctx.chatSession.getMessageBlocks(t.messageId).map(b => b.id)).toEqual([t.original]);
    if (['edit', 'question', 'question block'].includes(kind)) {
      expect(t.read().variants!.at(-1)?.status).toBe('error');
    } else expect(t.raw()).toEqual(before);
  });

function checkpoint() {
  const t = turn();
  const target = 'var_stream';
  db().run(`UPDATE chat_v2_messages SET active_variant_id = ?, block_ids_json = '[]',
    variants_json = json_insert(variants_json, '$[#]', json(?)) WHERE id = ?`, [target, JSON.stringify({
    id: target, modelId: 'cfg-test', createdAt: 2, status: 'streaming', blockIds: [], meta: { versioned: true },
  }), t.messageId]);
  const pipeline = host.ctx.chatPipeline;
  const owner = resolveExecutionOwnerStore(host.ctx.chatSession);
  const ctx = pipeline.createPipelineContext({ sessionId: t.sessionId, assistantMessageId: t.messageId, content: 'question',
    options: { ...options, skipAssistantMessageSave: true, skipUserMessageSave: true, targetVariantId: target, streamGeneration: 1 } });
  const effects = { incrementResourceRefs: vi.fn(async () => {}), triggerAutoMemoryExtraction: vi.fn(), onTurnCommitted: vi.fn() };
  const intermediate = pipeline.createPersistence(owner);
  const final = pipeline.createFinalPersistence(owner, effects);
  const block = { id: 'blk_result_' + t.messageId, messageId: t.messageId, type: 'content', content: body, status: 'success' };
  ctx.addInterleavedBlock(block);
  return { ...t, ctx, block, effects, intermediate, final };
}

it('preserves switched selection and metadata across checkpoints and final delivery', async () => {
  const t = checkpoint();
  db().run('UPDATE chat_v2_messages SET meta_json = ? WHERE id = ?', [opaque, t.messageId]);
  await t.switchBack();
  await t.intermediate.saveIntermediateResults(t.ctx);
  expect(t.read().activeVariantId).toBe('var_old');
  expect(t.raw().meta_json).toBe(opaque);
  await t.final.saveResults(t.ctx);
  const before = t.raw();
  await t.final.saveResults(t.ctx);
  expect(t.raw()).toEqual(before);
  expect(t.events()).toEqual([]);
  expect(t.effects.onTurnCommitted).toHaveBeenCalledOnce();
});

it.each(['hard delete', 'soft delete', 'edit', 'move'] as const)(
  'protects the committed checkpoint against %s before final persistence', async kind => {
    const t = checkpoint();
    await t.intermediate.saveIntermediateResults(t.ctx);
    if (kind === 'hard delete') db().run('DELETE FROM chat_v2_blocks WHERE id = ?', [t.block.id]);
    if (kind === 'soft delete') db().run('UPDATE chat_v2_blocks SET deleted_at = ? WHERE id = ?', [stamp, t.block.id]);
    if (kind === 'edit') db().run("UPDATE chat_v2_blocks SET content = 'peer' WHERE id = ?", [t.block.id]);
    if (kind === 'move') db().run('UPDATE chat_v2_blocks SET message_id = ? WHERE id = ?', [turn().messageId, t.block.id]);
    const before = host.ctx.chatSession.getBlock(t.block.id);
    await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
    expect(host.ctx.chatSession.getBlock(t.block.id)).toEqual(before);
    expect(t.effects.onTurnCommitted).not.toHaveBeenCalled();
  });

it.each(['stop', 'disconnect'] as const)('persists partial output on %s, then continues only that version', async outcome => {
  const t = turn();
  const id = await t.retry();
  const partial = 'half 仍可读';
  pending!.write(chunk(partial));
  await vi.waitFor(() => expect(host.events.some(e => e.event === 'chat_v2_event_' + t.sessionId &&
    (e.payload as { phase?: string }).phase === 'chunk')).toBe(true));
  if (outcome === 'stop') await host.invoke('chat_v2_cancel_stream', { sessionId: t.sessionId, messageId: t.messageId });
  else pending!.destroy();
  pending = undefined;
  await drain();
  const interrupted = await t.reopen();
  const original = interrupted.messages[1]!.variants![0]!;
  const previous = interrupted.messages[1]!.variants![1]!;
  expect(previous).toMatchObject({ id, status: outcome === 'stop' ? 'cancelled' : 'error' });
  if (outcome === 'disconnect') expect(previous.error).toBeTruthy();
  else expect(interrupted.messages[1]!._meta?.stoppedByUser).toBe(true);
  expect(interrupted.blocks.find(b => b.id === previous.blockIds[0])?.content).toBe(partial);
  await host.invoke('chat_v2_continue_message', { sessionId: t.sessionId, messageId: t.messageId, variantId: id, options }, window);
  await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
  expect(providerMessages.filter(m => m.role === 'assistant').map(m => m.content)).toContain(partial);
  await finish();
  const { messages, blocks } = await t.reopen();
  expect(messages.map(m => m.id)).toEqual([t.userId, t.messageId]);
  const answer = messages[1]!;
  expect(answer.variants![0]).toEqual(original);
  expect(answer._meta?.terminalError).toBeUndefined();
  expect(answer._meta?.stoppedByUser).toBeUndefined();
  expect(answer.variants![1]!.status).toBe('success');
  expect(answer.variants![1]!.error).toBeUndefined();
  const prefix = blocks.find(block => block.id === previous.blockIds[0]);
  expect(prefix?.status).toBe('success');
  expect(prefix?.error).toBeUndefined();
  expect(answer.variants![1]!.blockIds.map(key => blocks.find(b => b.id === key)?.content)).toEqual([partial, body]);
  expect(t.events()).toEqual(['stream_start', outcome === 'stop' ? 'stream_cancelled' : 'stream_error', 'stream_start', 'stream_complete']);
});

it('leaves the reader on their successful answer if a later stream fails', async () => {
  const t = turn();
  const id = await t.retry();
  await t.switchBack();
  pending!.end('data: {"error":{"message":"offline"}}\n\n');
  pending = undefined;
  await drain();
  expect(t.events()).toEqual(['stream_start', 'stream_error']);
  expect(t.read().activeVariantId).toBe('var_old');
  expect(t.read()._meta?.terminalError).toBeUndefined();
  expect(t.read().variants!.at(-1)).toMatchObject({ id, status: 'error', error: expect.any(String) });
});

it('protects the source turn and sibling references from foreign writes', async () => {
  const t = checkpoint();
  const other = turn();
  const before = t.raw();
  const pipeline = host.ctx.chatPipeline;
  for (const [sessionId, assistantMessageId] of [[other.sessionId, t.messageId], [t.sessionId, t.userId]] as const) {
    const ctx = pipeline.createPipelineContext({ sessionId, assistantMessageId, content: 'question', options: t.ctx.options });
    ctx.addInterleavedBlock({ ...t.block, messageId: assistantMessageId });
    await expect(t.intermediate.saveIntermediateResults(ctx)).rejects.toBeDefined();
    await expect(t.final.saveResults(ctx)).rejects.toBeDefined();
  }
  expect(t.raw()).toEqual(before);
  expect(host.ctx.chatSession.getBlock(t.question)?.content).toBe('question');
  expect(host.ctx.chatSession.getBlock(t.block.id)).toBeNull();
});

it.each(['deleted', 'sibling', 'shared', 'foreign', 'unresolved'] as const)(
  'does not claim a %s block when the generated id collides', async kind => {
    const t = checkpoint();
    const owner = host.ctx.chatSession;
    const id = t.block.id;
    if (kind === 'deleted' || kind === 'foreign') {
      owner.createBlockWithConn(db(), { ...t.block, messageId: kind === 'foreign' ? turn().messageId : t.messageId, content: 'not ours' });
      if (kind === 'deleted') db().run('UPDATE chat_v2_blocks SET deleted_at = ? WHERE id = ?', [stamp, id]);
    } else if (kind === 'shared') {
      db().run('UPDATE chat_v2_messages SET shared_context_json = ? WHERE id = ?', [JSON.stringify({ ragBlockId: id }), t.messageId]);
    } else if (kind === 'unresolved') {
      db().run('UPDATE chat_v2_messages SET block_ids_json = ? WHERE id = ?', [JSON.stringify([id]), t.messageId]);
    } else {
      db().run("UPDATE chat_v2_messages SET variants_json = json_insert(variants_json, '$[0].blockIds[#]', ?) WHERE id = ?", [id, t.messageId]);
    }
    const before = t.raw(), prior = owner.getBlock(id);
    await expect(t.intermediate.saveIntermediateResults(t.ctx)).rejects.toBeDefined();
    await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
    expect(owner.getBlock(id)).toEqual(prior);
    expect(t.raw()).toEqual(before);
    expect(t.effects.onTurnCommitted).not.toHaveBeenCalled();
  });

it('advances sync clocks on a changed checkpoint without rewriting the old answer or its shared cards', async () => {
  const t = checkpoint();
  const cards = 'blk_cards_' + t.messageId;
  host.ctx.chatSession.createBlockWithConn(db(), { id: cards, messageId: t.messageId, type: 'anki_cards',
    status: 'success', toolOutput: { old: true }, blockIndex: 1 });
  db().run('UPDATE chat_v2_blocks SET updated_at = ?, tool_output_json = ? WHERE id = ?', [stamp, opaque, cards]);
  const shared = JSON.stringify({ ragBlockId: cards });
  db().run('UPDATE chat_v2_messages SET updated_at = ?, shared_context_json = ?, block_ids_json = ? WHERE id = ?',
    [stamp, shared, JSON.stringify([t.original, cards]), t.messageId]);
  await t.intermediate.saveIntermediateResults(t.ctx);
  db().run('UPDATE chat_v2_blocks SET updated_at = ? WHERE id = ?', [stamp, t.block.id]);
  t.ctx.addInterleavedBlock({ ...t.block, content: 'completed' });
  await t.final.saveResults(t.ctx);
  expect(db().pluck('SELECT updated_at FROM chat_v2_blocks WHERE id = ?', [t.block.id])).not.toBe(stamp);
  expect(db().pluck('SELECT updated_at FROM chat_v2_messages WHERE id = ?', [t.messageId])).not.toBe(stamp);
  expect(db().get('SELECT updated_at, tool_output_json FROM chat_v2_blocks WHERE id = ?', [cards]))
    .toEqual({ updated_at: stamp, tool_output_json: opaque });
  expect(t.read().blockIds).toEqual([t.original, cards, t.block.id]);
  expect(t.read().variants![1]!.blockIds).toEqual([t.block.id]);
  expect(t.raw().shared_context_json).toBe(shared);
});

it.each(['ignore', 'abort', 'commit'] as const)('rolls back the first checkpoint on %s, then saves exactly once', async failure => {
  const t = checkpoint();
  const before = t.raw();
  const name = 'reject_' + t.messageId;
  if (failure === 'commit') {
    db().exec(`CREATE TABLE parent_${name} (id INTEGER PRIMARY KEY);
      CREATE TABLE child_${name} (id INTEGER REFERENCES parent_${name}(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER ${name} AFTER INSERT ON chat_v2_blocks WHEN NEW.id = '${t.block.id}'
        BEGIN INSERT INTO child_${name} VALUES (999); END`);
  } else {
    db().exec(`CREATE TRIGGER ${name} BEFORE INSERT ON chat_v2_blocks WHEN NEW.id = '${t.block.id}'
      BEGIN SELECT RAISE(${failure === 'ignore' ? 'IGNORE' : "ABORT, 'no receipt'"}); END`);
  }
  await expect(t.intermediate.saveIntermediateResults(t.ctx)).rejects.toBeDefined();
  expect(t.ctx.intermediateSaveCommitted).toBe(false);
  expect(t.ctx.dirtyInterleavedBlockIds.has(t.block.id)).toBe(true);
  expect(host.ctx.chatSession.getBlock(t.block.id)).toBeNull();
  expect(t.raw()).toEqual(before);
  db().exec('DROP TRIGGER ' + name);
  await t.intermediate.saveIntermediateResults(t.ctx);
  await t.final.saveResults(t.ctx);
  expect(t.read().variants![1]).toMatchObject({ status: 'success', blockIds: [t.block.id] });
  expect(t.effects.onTurnCommitted).toHaveBeenCalledOnce();
});

it('refuses to finalize a dirty block update silently skipped by SQLite', async () => {
  const t = checkpoint();
  await t.intermediate.saveIntermediateResults(t.ctx);
  const before = t.raw();
  t.ctx.addInterleavedBlock({ ...t.block, content: 'final text' });
  db().exec(`CREATE TRIGGER skip_${t.messageId} BEFORE UPDATE OF content ON chat_v2_blocks
    WHEN NEW.id = '${t.block.id}' BEGIN SELECT RAISE(IGNORE); END`);
  await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
  expect(t.effects.onTurnCommitted).not.toHaveBeenCalled();
  expect(t.raw()).toEqual(before);
});

it('keeps the previous version and settles only this slot after the final write fails', async () => {
  const t = turn();
  const id = await t.retry();
  db().exec(`CREATE TRIGGER deny_${t.messageId} BEFORE UPDATE OF variants_json ON chat_v2_messages
    WHEN NEW.id = '${t.messageId}' AND json_extract(NEW.variants_json, '$[1].status') = 'success'
    BEGIN SELECT RAISE(ABORT, 'disk rejected result'); END`);
  await finish();
  expect(t.events()).toEqual(['stream_start', 'stream_error']);
  expect(t.read().variants![1]).toMatchObject({ id, status: 'error', blockIds: [], error: expect.stringContaining('disk rejected result') });
  expect(host.ctx.chatSession.getMessageBlocks(t.messageId).map(b => b.content)).toEqual(['original']);
  await t.switchBack();
  expect((await t.reopen()).messages[1]!.activeVariantId).toBe('var_old');
});

it('cannot overwrite the original turn after a second delivery for the same reservation', async () => {
  const t = checkpoint();
  const other = host.ctx.chatPipeline.createPipelineContext({ sessionId: t.sessionId, assistantMessageId: t.messageId,
    content: 'question', options: t.ctx.options });
  t.intermediate.captureRetry(other);
  other.addInterleavedBlock({ ...t.block, id: 'blk_other_delivery', content: 'late' });
  await t.final.saveResults(t.ctx);
  const before = t.raw();
  await expect(t.final.saveResults(other)).rejects.toBeDefined();
  other.failed = true;
  other.terminalError = 'late error';
  await t.final.saveResults(other);
  expect(t.raw()).toEqual(before);
  expect(host.ctx.chatSession.getBlock('blk_other_delivery')).toBeNull();
  expect(t.effects.onTurnCommitted).toHaveBeenCalledOnce();
});

it('finishes the running text already checkpointed by the frontend crash saver', async () => {
  const t = turn();
  const id = await t.retry();
  pending!.write(chunk('streamed prefix '));
  const start = () => host.events.filter(e => e.event === 'chat_v2_event_' + t.sessionId)
    .map(e => e.payload as { type?: string; phase?: string; blockId?: string })
    .find(event => event.type === 'content' && event.phase === 'start');
  await vi.waitFor(() => expect(start()?.blockId).toBeTruthy());
  const blockId = start()!.blockId!;
  await host.invoke('chat_v2_upsert_streaming_block', {
    sessionId: t.sessionId, messageId: t.messageId, blockId, blockType: 'content', content: 'streamed prefix ',
  }, window);
  expect(host.ctx.chatSession.getBlock(blockId)?.status).toBe('running');
  await finish();
  expect(t.events()).toEqual(['stream_start', 'stream_complete']);
  const { messages, blocks } = await t.reopen();
  expect(messages[1]?.variants?.at(-1)).toMatchObject({ id, status: 'success', blockIds: [blockId] });
  expect(blocks.find(block => block.id === blockId)).toMatchObject({ status: 'success', content: 'streamed prefix ' + body });
});

it('does not overwrite a completed peer edit with the same streaming block id', async () => {
  const t = checkpoint();
  t.intermediate.captureRetry(t.ctx);
  await host.invoke('chat_v2_upsert_streaming_block', { sessionId: t.sessionId, messageId: t.messageId,
    blockId: t.block.id, blockType: 'content', content: 'a peer edit', status: 'success' }, window);
  await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
  expect(host.ctx.chatSession.getBlock(t.block.id)?.content).toBe('a peer edit');
});

it.each(['cancel', 'disconnect'])('settles the slot when saving a partial %s response also fails', async kind => {
  const t = turn();
  const id = await t.retry();
  pending!.write(chunk('pending text'));
  await vi.waitFor(() => expect(host.events.some(e => e.event === 'chat_v2_event_' + t.sessionId &&
    (e.payload as { phase?: string }).phase === 'chunk')).toBe(true));
  db().exec(`CREATE TRIGGER reject_partial_${t.messageId} BEFORE INSERT ON chat_v2_blocks
    WHEN NEW.message_id = '${t.messageId}' BEGIN SELECT RAISE(ABORT, 'cannot store partial'); END`);
  if (kind === 'cancel') await host.invoke('chat_v2_cancel_stream', { sessionId: t.sessionId, messageId: t.messageId });
  else pending!.destroy();
  pending = undefined;
  await drain();
  expect(t.events()).toEqual(['stream_start', kind === 'cancel' ? 'stream_cancelled' : 'stream_error']);
  expect(host.ctx.chatSession.getMessageBlocks(t.messageId).map(b => b.content)).toEqual(['original']);
  expect(t.read().variants![1]).toMatchObject({ id, status: kind === 'cancel' ? 'cancelled' : 'error', blockIds: [] });
});

it('refuses a cross-session standalone write even without an admission generation', async () => {
  const t = checkpoint();
  const other = 'sess_empty_' + t.messageId;
  host.ctx.chatSession.createSession({ id: other, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  const ctx = host.ctx.chatPipeline.createPipelineContext({ sessionId: other, assistantMessageId: t.messageId,
    content: 'question', options: { ...t.ctx.options, streamGeneration: null } });
  ctx.addInterleavedBlock(t.block);
  const before = t.raw();
  await expect(t.intermediate.saveIntermediateResults(ctx)).rejects.toBeDefined();
  await expect(t.final.saveResults(ctx)).rejects.toBeDefined();
  expect(t.raw()).toEqual(before);
  expect(host.ctx.chatSession.getBlock(t.block.id)).toBeNull();
});

it('keeps the explicit question parent through destructive retry and the next versioned retry', async () => {
  const t = turn();
  const owner = host.ctx.chatSession;
  const earlier = 'msg_earlier_' + t.messageId, prompt = 'blk_earlier_' + t.messageId;
  owner.createMessage({ id: earlier, sessionId: t.sessionId, role: 'user', timestamp: 0, blockIds: [prompt] });
  owner.createBlockWithConn(db(), { id: prompt, messageId: earlier, type: 'content', status: 'success', content: 'explicit parent', blockIndex: 0 });
  db().run('UPDATE chat_v2_messages SET parent_id = ? WHERE id = ?', [earlier, t.messageId]);
  db().run("UPDATE chat_v2_blocks SET llm_content = 'private replay' WHERE id = ?", [prompt]);
  await host.invoke('chat_v2_retry_message', {
    sessionId: t.sessionId, messageId: t.messageId, options: { ...options, preserveVariant: false }, expectedFollowingIds: [],
  }, window);
  await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
  await finish();
  expect(t.read().parentId).toBe(earlier);
  await t.retry();
  expect(providerMessages.at(-1)?.content).toContain('explicit parent');
  await finish();
  expect(t.read().parentId).toBe(earlier);
  expect(db().pluck('SELECT llm_content FROM chat_v2_blocks WHERE id = ?', [prompt])).toBe('private replay');
  expect(owner.getBlock(t.question)?.content).toBe('question');
});

it('keeps the source parent in a replacement checkpoint before the final save', async () => {
  const t = turn();
  const assistantMessageId = 'msg_replaced_' + t.messageId;
  const store = resolveExecutionOwnerStore(host.ctx.chatSession);
  const ctx = host.ctx.chatPipeline.createPipelineContext({ sessionId: t.sessionId, assistantMessageId,
    retrySourceUserId: t.userId, content: 'question', options: { ...options, skipUserMessageSave: true } });
  ctx.addInterleavedBlock({ messageId: assistantMessageId, id: 'blk_checkpoint', type: 'content', status: 'success', content: body });
  await host.ctx.chatPipeline.createPersistence(store).saveIntermediateResults(ctx);
  expect(host.ctx.chatSession.getMessage(assistantMessageId)?.parentId).toBe(t.userId);
});

it.each(['finalizer', 'peer'] as const)('checks a tool receipt updated by the %s after the checkpoint', async source => {
  const t = checkpoint();
  const blockId = 'blk_complete_' + t.messageId;
  const tool = { toolName: 'attempt_completion', toolCallId: 'call_local', blockId, input: { result: 'done' },
    output: { task_completed: true, result: 'done' }, success: true };
  t.ctx.addToolBlock(tool, t.messageId);
  t.ctx.addToolResults([tool]);
  await t.intermediate.saveIntermediateResults(t.ctx);
  const report = host.ctx.chatPipeline.tryFinalizeTaskCompletion(t.ctx);
  expect(report?.verdict).toBe('verified_complete');
  if (source === 'peer') {
    db().run('UPDATE chat_v2_blocks SET tool_output_json = ? WHERE id = ?', [opaque, blockId]);
    await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
    expect(db().pluck('SELECT tool_output_json FROM chat_v2_blocks WHERE id = ?', [blockId])).toBe(opaque);
    return;
  }
  await t.final.saveResults(t.ctx);
  const { messages, blocks } = await t.reopen();
  expect(messages[1]?.variants?.at(-1)).toMatchObject({ blockIds: [t.block.id, blockId], status: 'success' });
  expect(blocks.find(block => block.id === blockId)?.toolOutput).toMatchObject({ finalization: { verdict: report!.verdict } });
  expect(db().pluck('SELECT tool_call_id FROM chat_v2_blocks WHERE id = ?', [blockId])).toBe('call_local');
});

it.each(['append', 'reorder', 'unchanged'] as const)('checks an unversioned continuation after a peer change (%s)', async change => {
  const t = turn();
  const extra = 'blk_more_' + t.messageId;
  const add = (id: string, index: number) => host.ctx.chatSession.createBlockWithConn(db(), {
    id, messageId: t.messageId, type: 'content', content: 'partial ' + index, status: 'success', blockIndex: index,
  });
  add(extra, 1);
  db().run(`UPDATE chat_v2_messages SET active_variant_id = NULL, variants_json = NULL,
    block_ids_json = ?, meta_json = '{"stoppedByUser":true}' WHERE id = ?`, [JSON.stringify([t.original, extra]), t.messageId]);
  await host.invoke('chat_v2_continue_message', { sessionId: t.sessionId, messageId: t.messageId, options }, window);
  await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5000 });
  if (change === 'append') {
    const other = 'blk_peer_' + t.messageId;
    add(other, 2);
    db().run(`UPDATE chat_v2_messages SET block_ids_json = json_insert(block_ids_json, '$[#]', ?) WHERE id = ?`, [other, t.messageId]);
  } else if (change === 'reorder') {
    db().run('UPDATE chat_v2_messages SET block_ids_json = ? WHERE id = ?', [JSON.stringify([extra, t.original]), t.messageId]);
  }
  const prior = t.raw();
  await finish();
  if (change === 'unchanged') {
    expect(t.events()).toEqual(['stream_start', 'stream_complete']);
    expect(t.read().blockIds.map(id => host.ctx.chatSession.getBlock(id)?.content)).toEqual(['original', 'partial 1', body]);
  } else {
    expect(t.events()).toEqual(['stream_start', 'stream_error']);
    expect(t.raw()).toEqual(prior);
    expect(host.ctx.chatSession.getMessageBlocks(t.messageId).map(block => block.content)).not.toContain(body);
  }
});

it('protects the input of a different tool receipt pre-saved with the same id', async () => {
  const t = checkpoint();
  t.intermediate.captureRetry(t.ctx);
  const tool = { id: 'blk_new_' + t.messageId, messageId: t.messageId, status: 'success', type: 'mcp_tool',
    toolName: 'attempt_completion', toolInput: { result: 'peer input' }, toolOutput: { completed: true } };
  host.ctx.chatSession.createBlockWithConn(db(), tool);
  db().run(`UPDATE chat_v2_messages SET block_ids_json = json_insert(block_ids_json, '$[#]', ?) WHERE id = ?`, [tool.id, t.messageId]);
  t.ctx.addInterleavedBlock({ ...tool, toolInput: { result: 'ours' } });
  await expect(t.final.saveResults(t.ctx)).rejects.toBeDefined();
  expect(host.ctx.chatSession.getBlock(tool.id)?.toolInput).toEqual(tool.toolInput);
});

it.each([false, true])('stops tool dispatch after deletion, including a turn with preceding text (%s)', async withText => {
  const t = checkpoint();
  if (!withText) {
    t.ctx.interleavedBlocks.length = 0;
    t.ctx.interleavedBlockIds.length = 0;
  }
  t.intermediate.captureRetry(t.ctx);
  db().run('DELETE FROM chat_v2_messages WHERE id = ?', [t.messageId]);
  await expect(t.intermediate.saveIntermediateResultsWithRetry(t.ctx, 'pre-tool-execution')).rejects.toBeDefined();
  expect(host.ctx.chatSession.getMessage(t.messageId)).toBeNull();
});

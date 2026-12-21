/** Registered IPC → migrated SQLite → pipeline/compiler → loopback provider.
 * Only the HTTP peer is scripted. Inspect every request, including summary calls. */
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage, LoadSessionResponse } from '../../chat/api.ts';
import { createPipelineHost } from './chat-host.ts';
import { GENERIC_COMPACTION_PROFILE } from '../src/compaction-prompts.ts';
import { PipelineHistoryLoader } from '../src/history-loader.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const recordUsage = vi.fn();
const requests: { model: string; stream?: boolean; messages: { role: string; content: unknown }[] }[] = [];
const stamp = '2025-01-01T00:00:00Z';
const configs = ['history-a', 'history-b'];
const options = { modelId: configs[0], disableTools: true, enableThinking: false, memoryEnabled: false,
  autoMemoryExtraction: false, ragEnabled: false, webSearchEnabled: false };
const summary = GENERIC_COMPACTION_PROFILE.requiredHeadings.map(title => title + '\n- History summary').join('\n\n');
let hold = false;
let onSummary: (() => void) | undefined;
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(body);
  if (!body.stream) {
    onSummary?.();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: summary }, finish_reason: 'stop' }] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'New reply' }, finish_reason: hold ? null : 'stop' }] }) + '\n\n');
  if (!hold) res.end('data: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: recordUsage, recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: configs.map(id => ({
    id, name: id, apiKey: '', authMode: 'none', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    model: id, apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true,
    contextWindow: 32_000, maxOutputTokens: 4096, supportsTools: false, isMultimodal: true,
    isReasoning: id === configs[1], supportsReasoning: id === configs[1], isEmbedding: false, isReranker: false,
  })) });
}, 60_000);
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});
beforeEach(() => { requests.length = 0; hold = false; onSummary = undefined; recordUsage.mockClear(); });

let seq = 0;
function session() {
  const sessionId = `sess_history_${++seq}`, owner = host.ctx.chatSession, db = owner.database.getConnSafe();
  owner.createSession({ id: sessionId, mode: 'chat', titleLocked: true, persistStatus: 'active',
    createdAt: stamp, updatedAt: stamp });
  const add = (role: ChatMessage['role'], content: string[], extra: Partial<ChatMessage> = {}) => {
    const id = `msg_history_${++seq}`, blockIds = content.map((_, i) => `blk_${id}_${i}`);
    // Deliberately use one timestamp for the whole imported conversation.
    owner.createMessage({ id, sessionId, role, blockIds, timestamp: 123, ...extra });
    content.forEach((text, i) => owner.createBlockWithConn(db, { id: blockIds[i]!, messageId: id,
      type: 'content', content: text, status: 'success', blockIndex: i }));
    return { id, block: blockIds[0]!, blockIds };
  };
  const hide = (table: 'messages' | 'blocks', id: string) =>
    db.run(`UPDATE chat_v2_${table} SET deleted_at=? WHERE id=?`, [stamp, id]);
  const replay = (block: string, llmContent: string) =>
    owner.updateBlockReplayWithConn(db, block, { llmContent, roundText: null, toolCallId: null });
  return { sessionId, owner, db, add, hide, replay };
}

async function invoke(cmd: string, args: unknown) {
  const response = await host.runtime.dispatchInvoke({ id: `history_${++seq}`, cmd, args: {},
    argsJson: JSON.stringify(args), source: { window: 'main', webview: 'main' } });
  expect(response.kind, response.kind === 'ok' ? cmd : JSON.stringify(response)).toBe('ok');
}

async function finish(sessionId: string, parallel: boolean, terminal = 'stream_complete') {
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8_000 });
  const terminals = host.events.filter(e => e.event === 'chat_v2_session_' + sessionId)
    .map(e => (e.payload as { eventType?: string }).eventType)
    .filter(type => ['stream_cancelled', 'stream_complete', 'stream_error'].includes(type ?? ''));
  expect(terminals).toEqual([terminal]);
  expect(requests.map(req => req.model).sort()).toEqual(parallel ? configs : [configs[0]]);
  return requests.map(req => JSON.stringify(req.messages));
}

async function send(sessionId: string, parallel = false) {
  const assistantMessageId = `msg_next_${++seq}`;
  await invoke('chat_v2_send_message', { request: { sessionId, content: 'LIVE-query',
    userMessageId: `msg_latest_${seq}`, assistantMessageId,
    options: { ...options, parallelModelIds: parallel ? configs : null } } });
  return assistantMessageId;
}

it.each(['block', 'replay', 'isolated-space', 'display-only'] as const)(
  'checks compiled history at the first dispatch without charging an unsent request (%s)', async change => {
    const { sessionId, db, add } = session();
    const question = add('user', ['old query']);
    const reply = add('assistant', ['old reply']);
    // The compiled prompt is written AFTER history was read, before dispatch.
    // Use the real write as the interleaving point without mocking the loader.
    const boundary = { contextGeneration: 2, spaceId: 'new', memoryScope: 'space_isolated',
      excludedMessageIds: [question.id, reply.id], boundaryCreatedAtMs: 123 };
    const update = {
      block: `UPDATE chat_v2_blocks SET deleted_at = '${stamp}' WHERE id = '${question.block}'`,
      replay: `UPDATE chat_v2_blocks SET llm_content = 'updated' WHERE id = '${question.block}'`,
      'isolated-space': `UPDATE chat_v2_sessions SET metadata_json = json_set(COALESCE(metadata_json,'{}'),
        '$.sessionInferenceBoundary', json('${JSON.stringify(boundary)}')) WHERE id = '${sessionId}'`,
      'display-only': `UPDATE chat_v2_messages SET meta_json = '{"durationMs":123}' WHERE id = '${reply.id}'`,
    }[change];
    db.exec(`CREATE TRIGGER compiled_${question.id} AFTER UPDATE OF llm_content ON chat_v2_blocks
      WHEN NEW.message_id = 'msg_latest_${seq + 1}' BEGIN ${update}; END`);
    await send(sessionId);
    if (change === 'display-only') {
      expect((await finish(sessionId, false))[0]).toContain('old query');
      expect(recordUsage).toHaveBeenCalledTimes(1);
    } else {
      await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
      expect(requests).toHaveLength(0);
      expect(recordUsage).not.toHaveBeenCalled();
      expect(host.events).toContainEqual(expect.objectContaining({
        event: 'chat_v2_session_' + sessionId, payload: expect.objectContaining({ eventType: 'stream_error' }),
      }));
    }
  });

it.each(['history', 'prompt', 'reply'] as const)('checks each parallel request after loading history (%s)', async change => {
  const { sessionId, db, add, hide } = session();
  const first = add('user', ['old query']);
  add('assistant', ['old answer']);
  const original = PipelineHistoryLoader.prototype.loadVariantChatHistory;
  const loader = vi.spyOn(PipelineHistoryLoader.prototype, 'loadVariantChatHistory').mockImplementation(
    async function (this: PipelineHistoryLoader, ...args) {
      const rows = await original.apply(this, args);
      if (change === 'history') hide('blocks', first.block);
      if (change === 'reply') hide('messages', args[1]!);
      if (change === 'prompt') db.run(`UPDATE chat_v2_blocks SET deleted_at = ? WHERE message_id IN
        (SELECT id FROM chat_v2_messages WHERE session_id = ? AND role = 'user' AND id <> ?)`, [stamp, sessionId, first.id]);
      return rows;
    });
  try {
    await send(sessionId, true);
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
    expect(loader).toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect(host.events).toContainEqual(expect.objectContaining({
      event: 'chat_v2_session_' + sessionId, payload: expect.objectContaining({ eventType: 'stream_error' }),
    }));
  } finally { loader.mockRestore(); }
});

it('cannot send a different history when a sibling finishes prompt preparation later', async () => {
  const { sessionId, add, hide } = session();
  const first = add('user', ['history before sync']);
  add('assistant', ['prior response']);
  const original = PipelineHistoryLoader.prototype.loadVariantChatHistory;
  let release!: () => void;
  const changed = new Promise<void>((resolve) => { release = resolve; });
  let loading = false;
  const loader = vi.spyOn(PipelineHistoryLoader.prototype, 'loadVariantChatHistory').mockImplementation(
    async function (this: PipelineHistoryLoader, ...args) {
      if (loading) {
        await changed;
        return original.apply(this, args);
      }
      loading = true;
      try {
        const rows = await original.apply(this, args);
        hide('blocks', first.block);
        return rows;
      } finally { release(); }
    });
  try {
    await send(sessionId, true);
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(0);
    expect(host.events).toContainEqual(expect.objectContaining({
      event: 'chat_v2_session_' + sessionId, payload: expect.objectContaining({ eventType: 'stream_error' }),
    }));
  } finally { loader.mockRestore(); }
});

it.each([false, true])('filters sync deletions before replay while retaining live prompt bytes (parallel=%s)', async parallel => {
  const { sessionId, owner, db, add, hide, replay } = session();
  const first = add('user', ['bare-intro']);
  replay(first.block, '<user_query>LIVE-intro</user_query>');
  const removed = add('assistant', ['HIDDEN-message']);
  hide('messages', removed.id);
  const split = add('user', ['LIVE-part1 ', 'HIDDEN-content', 'LIVE-part2'],
    { _meta: { canonicalContent: [{ type: 'text', text: 'HIDDEN-canonical' }] } });
  replay(split.block, 'HIDDEN-snapshot');
  hide('blocks', split.blockIds[1]!);
  const answer = add('assistant', ['LIVE-answer', 'HIDDEN-answer']);
  hide('blocks', answer.blockIds[1]!);
  const gone = add('user', ['HIDDEN-user']);
  replay(gone.block, 'HIDDEN-llm');
  hide('blocks', gone.block);
  const ui = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
  expect(JSON.stringify(ui).includes('HIDDEN-')).toBe(false);
  await send(sessionId, parallel);
  for (const body of await finish(sessionId, parallel)) {
    expect(body.match(/HIDDEN-\w+/g)).toBeNull();
    expect(body.match(/LIVE-\w+/g)).toEqual(['LIVE-intro', 'LIVE-part1', 'LIVE-part2', 'LIVE-answer', 'LIVE-query']);
    expect(body).toContain('LIVE-part1 LIVE-part2');
  }
  // Maintenance and sync still own the full rows, including every replay byte.
  expect(owner.getSessionMessages(sessionId).some(m => m.id === removed.id)).toBe(true);
  expect(owner.getMessageBlocksWithConn(db, gone.id)[0]?.content).toBe('HIDDEN-user');
  expect(owner.getBlockReplayMapWithConn(db, split.id).get(split.block)?.llmContent).toBe('HIDDEN-snapshot');
});

it.each([false, true])('replays only visible reasoning with a surviving tool receipt (deleted=%s)', async deleted => {
  const { sessionId, db, owner, add, hide } = session();
  add('user', ['LIVE-question']);
  const reply = add('assistant', ['TRACE-thinking', '', 'LIVE-answer']);
  const tool = reply.blockIds[1]!;
  db.run("UPDATE chat_v2_blocks SET block_type='thinking' WHERE id=?", [reply.block]);
  db.run(`UPDATE chat_v2_blocks SET block_type='mcp_tool', tool_name='builtin-note_read',
    tool_input_json='{}', tool_output_json='{}' WHERE id=?`, [tool]);
  const meta = { toolResults: [{ toolCallId: 'call_saved', blockId: tool, toolName: 'builtin-note_read',
    input: {}, output: {}, success: true, durationMs: 5, reasoningContent: 'TRACE-thinking', thoughtSignature: 'TRACE-signature' }],
  responseReasoningItems: { call_saved: { type: 'reasoning', id: 'TRACE-call' },
    __final_assistant__: { type: 'reasoning', id: 'TRACE-final' } } };
  db.run('UPDATE chat_v2_messages SET meta_json=? WHERE id=?', [JSON.stringify(meta), reply.id]);
  owner.updateBlockReplayWithConn(db, tool, { toolCallId: 'call_saved', llmContent: null, roundText: null });
  if (deleted) hide('blocks', reply.block);
  await invoke('chat_v2_send_message', { request: { sessionId, content: 'LIVE-query', userMessageId: `msg_next_${++seq}`,
    assistantMessageId: `msg_reply_${seq}`, options: { ...options, enableThinking: true, parallelModelIds: configs } } });
  for (const body of await finish(sessionId, true)) {
    expect(body).toContain('call_saved');
    expect(body).toContain('LIVE-answer');
    if (deleted) expect(body.includes('TRACE-')).toBe(false);
  }
  const reasoningWire = requests.find(req => req.model === configs[1])!;
  expect(JSON.stringify(reasoningWire).includes('TRACE-thinking')).toBe(!deleted);
  expect(owner.getMessage(reply.id)?._meta?.toolResults?.[0]?.reasoningContent).toBe('TRACE-thinking');
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuwAAAAASUVORK5CYII=';
it.each([[true, false], [true, true], [false, false], [false, true]] as const)(
  'retries a branched user parent once and keeps other prompts in order (preserve=%s, parallel=%s)', async (preserveVariant, parallel) => {
    const { sessionId, db, add, replay } = session();
    add('user', ['LIVE-before']);
    add('assistant', ['LIVE-response']);
    const source = add('user', ['LIVE-question'], { attachments: [
      { id: 'att_img', type: 'image', name: 'old.png', mimeType: 'image/png', size: 68,
        status: 'ready', previewUrl: 'data:image/png;base64,' + png },
    ] });
    replay(source.block, 'OLD-source-wrapper');
    add('user', ['LIVE-hint']);
    const reply = add('assistant', ['OLD-answer'], { parentId: source.id });
    const branch = await host.invoke<{ id: string }>('chat_v2_branch_session',
      { sourceSessionId: sessionId, upToMessageId: reply.id });
    const loaded = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId: branch.id });
    const messageId = loaded.messages.at(-1)!.id;
    const parent = loaded.messages[2]!.id;
    expect(loaded.messages.at(-1)?.parentId).toBe(parent);
    const original = () => [db.get('SELECT * FROM chat_v2_messages WHERE id=?', [parent]),
      db.all('SELECT * FROM chat_v2_blocks WHERE message_id=?', [parent])];
    const before = original();
    await invoke('chat_v2_retry_message', { sessionId: branch.id, messageId, expectedFollowingIds: [],
      options: { ...options, preserveVariant, parallelModelIds: parallel ? configs : null } });
    for (const body of await finish(branch.id, parallel)) {
      expect(body.match(/OLD-\w+/g)).toBeNull();
      expect(body.match(/LIVE-\w+/g)).toEqual(['LIVE-before', 'LIVE-response', 'LIVE-hint', 'LIVE-question']);
      expect(body.split(png)).toHaveLength(2);
    }
    const reopened = await host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId: branch.id });
    expect(reopened.messages.at(-1)).toMatchObject({ id: messageId, parentId: parent });
    expect(original()).toEqual(before);
  });

it('manual compaction never summarizes a removed block, message or canonical copy', async () => {
  const { sessionId, add, hide, replay } = session();
  const split = add('user', ['LIVE-section', 'HIDDEN-text'], {
    _meta: { canonicalContent: [{ type: 'text', text: 'HIDDEN-canonical' }] },
  });
  hide('blocks', split.blockIds[1]!);
  replay(split.block, 'HIDDEN-wrapper');
  const answer = add('assistant', ['LIVE-previous', 'HIDDEN-answer']);
  hide('blocks', answer.blockIds[1]!);
  hide('messages', add('user', ['HIDDEN-message']).id);
  add('user', ['LIVE-final']);
  add('assistant', ['LIVE-last']);
  await invoke('chat_v2_compact_session', { sessionId, modelConfigId: options.modelId });
  expect(requests.length).toBeGreaterThan(0);
  const payload = JSON.stringify(requests);
  expect(payload).toContain('<conversation_data>');
  expect(payload).toContain('LIVE-section');
  expect(payload).toContain('LIVE-previous');
  expect(payload.match(/HIDDEN-\w+/g)).toBeNull();
});

function activateSummary(sessionId: string, firstId: string, tailId: string, summaryMessageId: string, block: string, count: number) {
  const owner = host.ctx.chatSession, db = owner.database.getConnSafe();
  db.run("UPDATE chat_v2_blocks SET block_type='compaction_summary' WHERE id=?", [block]);
  const id = `cmp_${seq}`;
  owner.createCompactionWithConn(db, { id, sessionId, summaryMessageId,
    tailStartMessageId: tailId, tailStartTimeCreated: 123, reason: 'manual',
    isAuto: false, isOverflow: false, tokensBefore: 10, tokensAfter: 5, modelId: null, modelConfigId: null,
    previousCompactionId: null, rangeStartMessageId: firstId, rangeEndMessageId: tailId,
    compactedMessageCount: count, createdAt: 123 });
  owner.setSessionLastCompactionWithConn(db, sessionId, id);
  return id;
}

it.each(['source-message', 'source-block', 'summary-message', 'summary-block', 'tail-block'] as const)(
  'reuses a summary only if its covered prefix and artifact are visible (%s)', async removed => {
    const { owner, db, sessionId, add, hide } = session();
    const first = add('user', ['LIVE-first']);
    const source = add('assistant', ['OLD-input']);
    const tail = add('user', ['LIVE-tail', 'OLD-tail']);
    const artifact = add('assistant', ['OLD-compact']);
    const id = activateSummary(sessionId, first.id, tail.id, artifact.id, artifact.block, 2);
    switch (removed) {
      case 'source-message': hide('messages', source.id); break;
      case 'source-block': hide('blocks', source.block); break;
      case 'summary-message': hide('messages', artifact.id); break;
      case 'summary-block': hide('blocks', artifact.block); break;
      case 'tail-block': hide('blocks', tail.blockIds[1]!); break;
    }
    const parallel = removed === 'source-block' || removed === 'summary-message';
    await send(sessionId, parallel);
    for (const body of await finish(sessionId, parallel)) {
      expect(body.includes('OLD-compact')).toBe(removed === 'tail-block');
      expect(body.includes('LIVE-first')).toBe(removed !== 'tail-block');
      expect(body.includes('OLD-input')).toBe(removed.startsWith('summary'));
      expect(body.includes('OLD-tail')).toBe(removed !== 'tail-block');
      expect(body).toContain('LIVE-tail');
      expect(body).toContain('LIVE-query');
    }
    expect(owner.getCompactionByIdWithConn(db, id)?.summaryMessageId).toBe(artifact.id);
  });

it.each(['delete', 'restore', 'swap', 'edit'] as const)(
  'reopens a filtered summary and rejects it after a source change (%s)', async change => {
    const { sessionId, owner, db, add, hide } = session();
    const first = add('user', ['LIVE-first', 'HIDDEN-until-restored']);
    hide('blocks', first.blockIds[1]!);
    add('assistant', ['LIVE-answer']);
    add('user', ['LIVE-tail']);
    add('assistant', ['LIVE-end']);
    const result = await host.invoke('chat_v2_compact_session', { sessionId, modelConfigId: options.modelId });
    expect(result).toMatchObject({ status: 'compacted' });
    expect(JSON.stringify(requests).includes('HIDDEN-until-restored')).toBe(false);
    const record = owner.getActiveCompactionWithConn(db, sessionId);
    expect(record).not.toBeNull();

    const reopenAndSend = async () => {
      await host.invoke('chat_v2_load_session', { sessionId });
      requests.length = 0;
      host.events.length = 0;
      await send(sessionId);
      return (await finish(sessionId, false))[0]!;
    };
    const before = await reopenAndSend();
    expect(before).toContain('History summary');
    expect(before.includes('LIVE-first')).toBe(false);
    if (change === 'restore' || change === 'swap') {
      db.run('UPDATE chat_v2_blocks SET deleted_at=NULL WHERE id=?', [first.blockIds[1]!]);
    }
    if (change === 'delete' || change === 'swap') hide('blocks', first.block);
    if (change === 'edit') db.run('UPDATE chat_v2_blocks SET content=? WHERE id=?', ['LIVE-edited', first.block]);
    const after = await reopenAndSend();
    expect(after.includes('History summary')).toBe(false);
    expect(after.includes('HIDDEN-until-restored')).toBe(change === 'restore' || change === 'swap');
    expect(after.includes('LIVE-first')).toBe(change === 'restore');
    expect(after.includes('LIVE-edited')).toBe(change === 'edit');
    expect(owner.getCompactionByIdWithConn(db, record!.id)).toEqual(record);
  });

it('discards a pending summary if deletion arrives while the provider is responding', async () => {
  const { sessionId, owner, db, add, hide } = session();
  const source = add('user', ['LIVE-at-dispatch']);
  add('assistant', ['LIVE-answer']);
  add('user', ['LIVE-tail']);
  add('assistant', ['LIVE-end']);
  onSummary = () => { hide('messages', source.id); onSummary = undefined; };
  const result = await host.invoke('chat_v2_compact_session', { sessionId, modelConfigId: options.modelId });
  expect(result).toMatchObject({ status: 'failed', reason: 'staleLineage' });
  expect(owner.listCompactionsWithConn(db, sessionId)).toEqual([]);
  expect(JSON.stringify(requests)).toContain('LIVE-at-dispatch');
  requests.length = 0;
  await send(sessionId);
  const [body] = await finish(sessionId, false);
  expect(body?.includes('LIVE-at-dispatch')).toBe(false);
  expect(body?.includes('History summary')).toBe(false);
});

it('does not send queued summary chunks after a sync deletion', async () => {
  const { sessionId, owner, db, add, hide } = session();
  for (let i = 0; i < 7; i++) {
    add('user', [`Question ${i}`]);
    add('assistant', ['An example sentence about history. '.repeat(190)]);
  }
  const later = add('user', ['HIDDEN-pending']);
  add('assistant', ['More content behind the pending deletion. '.repeat(310)]);
  add('user', ['LIVE-tail']);
  add('assistant', ['LIVE-end']);
  onSummary = () => { hide('blocks', later.block); onSummary = undefined; };
  const result = await host.invoke('chat_v2_compact_session', { sessionId, modelConfigId: options.modelId, contextLimit: 8192 });
  expect(result).toMatchObject({ status: 'failed', reason: 'staleLineage' });
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests).includes('HIDDEN-pending')).toBe(false);
  expect(owner.listCompactionsWithConn(db, sessionId)).toEqual([]);
});

it('stops a live request without replaying a deleted block and resumes at the stopped answer', async () => {
  const { sessionId, owner, add, hide } = session();
  add('user', ['LIVE-intro']);
  const previous = add('assistant', ['LIVE-kept', 'HIDDEN-removed']);
  hide('blocks', previous.blockIds[1]!);
  hold = true;
  const messageId = await send(sessionId);
  try {
    await vi.waitFor(() => expect(host.events.some(event => event.event === 'chat_v2_event_' + sessionId
      && (event.payload as { phase?: string }).phase === 'chunk')).toBe(true), { timeout: 5000 });
  } finally {
    hold = false;
    await invoke('chat_v2_cancel_stream', { sessionId, messageId });
  }
  const [stopped] = await finish(sessionId, false, 'stream_cancelled');
  expect(stopped?.match(/LIVE-\w+/g)).toEqual(['LIVE-intro', 'LIVE-kept', 'LIVE-query']);
  expect(stopped?.includes('HIDDEN-')).toBe(false);
  expect(owner.getMessage(messageId)?._meta?.stoppedByUser).toBe(true);
  requests.length = 0;
  host.events.length = 0;
  await invoke('chat_v2_continue_message', { sessionId, messageId, options });
  const [resumed] = await finish(sessionId, false);
  expect(resumed?.match(/LIVE-\w+/g)).toEqual(['LIVE-intro', 'LIVE-kept', 'LIVE-query']);
  expect(resumed?.includes('HIDDEN-')).toBe(false);
  expect(resumed).toContain('New reply');
});

it.each([false, true])('keeps the last genuine user when waking without a saved prompt (parallel=%s)', async parallel => {
  const { sessionId, add } = session();
  add('user', ['LIVE-previous']);
  add('assistant', ['LIVE-answer']);
  await invoke('chat_v2_wake_session', { sessionId, content: 'LIVE-steering',
    options: { ...options, parallelModelIds: parallel ? configs : null } });
  for (const body of await finish(sessionId, parallel)) {
    expect(body.match(/LIVE-\w+/g)).toEqual(['LIVE-previous', 'LIVE-answer', 'LIVE-steering']);
  }
});

it('uses the preceding user for an assistant parent and stops at the retried variant', async () => {
  const { sessionId, owner, db, add } = session();
  add('user', ['LIVE-previous']);
  const ancestor = add('assistant', ['LIVE-parent']);
  add('user', ['LIVE-repeat']);
  const target = add('assistant', ['OLD-version'], { parentId: ancestor.id });
  const variants = [{ id: 'var_kept', modelId: configs[0], status: 'success', createdAt: 1, blockIds: target.blockIds },
    { id: 'var_retry', modelId: configs[0], configId: configs[0], status: 'cancelled', createdAt: 2, blockIds: [] }];
  db.run("UPDATE chat_v2_messages SET active_variant_id='var_kept', variants_json=? WHERE id=?", [JSON.stringify(variants), target.id]);
  const next = add('user', ['LATER-question']);
  await invoke('chat_v2_retry_variant', { sessionId, messageId: target.id, variantId: 'var_retry', options });
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8_000 });
  expect(requests).toHaveLength(1);
  const body = JSON.stringify(requests[0]!.messages);
  expect(body.match(/LIVE-\w+/g)).toEqual(['LIVE-previous', 'LIVE-parent', 'LIVE-repeat']);
  expect(body.match(/(?:OLD|LATER)-\w+/g)).toBeNull();
  expect(owner.getMessage(next.id)?.blockIds).toEqual(next.blockIds);
});

it('keeps valid replay wrappers on a legacy schema without deleted_at columns', async () => {
  const { sessionId, db, add, replay } = session();
  const tables = ['chat_v2_sessions', 'chat_v2_messages', 'chat_v2_blocks'];
  const user = add('user', ['bare-text']);
  replay(user.block, 'LIVE-legacy');
  add('assistant', ['LIVE-answer']);
  for (const table of tables) db.exec(`ALTER TABLE ${table} RENAME COLUMN deleted_at TO old_marker`);
  try {
    await send(sessionId);
    const [body] = await finish(sessionId, false);
    expect(body?.match(/LIVE-\w+/g)).toEqual(['LIVE-legacy', 'LIVE-answer', 'LIVE-query']);
  } finally {
    for (const table of tables) db.exec(`ALTER TABLE ${table} RENAME COLUMN old_marker TO deleted_at`);
  }
});

it.each([
  { deletion: false, previous: false, preserveVariant: false },
  { deletion: true, previous: false, preserveVariant: false },
  { deletion: false, previous: true, preserveVariant: true },
  { deletion: false, previous: true, preserveVariant: false },
])('sends the source once after automatic compaction (%j)', async ({ deletion, previous, preserveVariant }) => {
  const { sessionId, add, hide, owner, db } = session();
  if (deletion) hide('blocks', add('user', ['HIDDEN-first']).block);
  const first = add('user', ['Original exchange 0']);
  for (let i = 0; i < 9; i++) {
    if (i > 0) add('user', [`Original exchange ${i}`]);
    add('assistant', ['An example sentence about history. '.repeat(190)]);
  }
  const source = add('user', ['LIVE-replacement']);
  const hint = add('user', ['LIVE-hint']);
  let previousId: string | null = null;
  if (previous) {
    const artifact = add('assistant', ['OLD-summary of LIVE-replacement']);
    previousId = activateSummary(sessionId, first.id, hint.id, artifact.id, artifact.block, 19);
  }
  const target = add('assistant', ['OLD-replaced'], { parentId: source.id });
  await invoke('chat_v2_retry_message', { sessionId, messageId: target.id, expectedFollowingIds: [],
    options: { ...options, contextLimit: 8192, preserveVariant } });
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8_000 });
  expect(JSON.stringify(requests).includes('HIDDEN-first')).toBe(false);
  const active = owner.getActiveCompactionWithConn(db, sessionId);
  expect(active).not.toBeNull();
  expect(owner.listCompactionsWithConn(db, sessionId)).toHaveLength(previous ? 2 : 1);
  expect(active!.previousCompactionId).toBe(previousId);
  const meta = owner.getMessageBlocksWithConn(db, active!.summaryMessageId)[0]!.toolOutput;
  expect(Object.hasOwn(meta as object, 'excludedHistoryDigest')).toBe(deletion);
  const summaries = requests.filter(req => !req.stream);
  expect(summaries.length).toBeGreaterThan(0);
  expect(JSON.stringify(summaries)).toContain('<conversation_data>');
  expect(JSON.stringify(summaries).includes('LIVE-replacement')).toBe(false);
  const streams = requests.filter(req => req.stream);
  expect(streams).toHaveLength(1);
  const outgoing = JSON.stringify(streams[0]!.messages);
  expect(outgoing).toContain('History summary');
  expect(outgoing.match(/LIVE-\w+/g)).toEqual(['LIVE-hint', 'LIVE-replacement']);
  expect(outgoing.includes('OLD-replaced')).toBe(false);
  if (previous) {
    requests.length = 0;
    host.events.length = 0;
    await send(sessionId);
    const [later] = await finish(sessionId, false);
    expect(later?.match(/LIVE-\w+/g)).toEqual(['LIVE-replacement', 'LIVE-hint', 'LIVE-query']);
  }
});

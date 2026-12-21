/** Real edit IPC, migrated chat/VFS databases, compiler and loopback model. */
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage, ContextRef, LoadSessionResponse } from '../../chat/api.ts';
import { PipelineHistoryLoader } from '../src/history-loader.ts';
import { createPipelineHost } from './chat-host.ts';

type Uploads = NonNullable<ChatMessage['attachments']>;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuwAAAAASUVORK5CYII=';
const other = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const photo = { id: 'att_image', name: 'lecture.png', type: 'image', mimeType: 'image/png', size: 68,
  status: 'ready', previewUrl: 'data:image/png;base64,' + png };
const document = (id: string, text: string) => ({ id, name: 'lecture.txt', type: 'document', mimeType: 'text/plain',
  status: 'ready', size: Buffer.byteLength(text), previewUrl: 'data:text/plain;base64,' + Buffer.from(text).toString('base64') });
const notes = document('att_document', '笔记正文 – inline notes');
const stamp = '2026-01-01T00:00:00Z';
const models = ['vision', 'second'];
const options = { modelId: models[0], memoryEnabled: false, autoMemoryExtraction: false, ragEnabled: false,
  enableThinking: false, disableTools: true, webSearchEnabled: false };
const requests: { model: string; stream: boolean; messages: { role: string; content: unknown }[] }[] = [];
let host: Awaited<ReturnType<typeof createPipelineHost>>;
let fileRef: ContextRef;
let sequence = 0;
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(body);
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'visual observation' }, finish_reason: 'stop' }] }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: {"choices":[{"delta":{"content":"new reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, vfs: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: [...models, 'text'].map(id => ({
    id, model: id, name: id, apiKey: '', authMode: 'none', baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true, supportsTools: false,
    contextWindow: 128000, maxOutputTokens: 4096, isMultimodal: id !== 'text', isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
  const { vfs, vfsRepo } = host.ctx;
  const db = vfs.database.getConnSafe();
  const bytes = Buffer.from(other, 'base64');
  const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'image/png', 'png');
  const file = vfsRepo.files.createFile(db, blob.hash, 'vfs.png', bytes.length, 'image', 'image/png', blob.hash);
  const data = JSON.stringify({ refs: [{ sourceId: file.id, resourceHash: file.sha256, type: 'image', name: file.fileName }] });
  const { resourceId, hash } = vfsRepo.resources.createOrReuse(db, 'file', data, null, null, null);
  fileRef = { typeId: 'image', resourceId, hash };
}, 60_000);
beforeEach(() => { requests.length = 0; });
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

function session(attachments: Uploads = [photo, notes], refs: ContextRef[] = [], prior = false) {
  const owner = host.ctx.chatSession;
  const db = owner.database.getConnSafe();
  const sessionId = 'sess_edit_media_' + ++sequence;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  const add = (role: ChatMessage['role'], content: string, files?: Uploads, userRefs?: ContextRef[]) => {
    const id = 'msg_edit_media_' + ++sequence;
    owner.createMessage({ id, role, sessionId, blockIds: ['blk_' + id], timestamp: 123, attachments: files,
      ...(userRefs ? { _meta: { contextSnapshot: { userRefs } } } : {}) });
    owner.createBlockWithConn(db, { id: 'blk_' + id, messageId: id, type: 'content', status: 'success', blockIndex: 0, content });
    return id;
  };
  if (prior) {
    add('user', 'first question', [document('att_document', 'earlier notes')]);
    add('assistant', 'first answer');
    const hidden = add('user', 'removed question', [document('att_document', 'private notes')]);
    db.run('UPDATE chat_v2_messages SET deleted_at=? WHERE id=?', [stamp, hidden]);
    add('user', 'adjacent hint');
  }
  const userId = add('user', 'obsolete question', attachments, refs);
  const replyId = add('assistant', 'obsolete answer');
  db.run('UPDATE chat_v2_blocks SET llm_content=? WHERE message_id=?', ['obsolete wrapper', userId]);
  const invoke = async (cmd: string, args: object, terminal = 'stream_complete') => {
    const start = host.events.length;
    requests.length = 0;
    const result = await host.runtime.dispatchInvoke({ id: 'edit_media_' + ++sequence, cmd, args: {},
      argsJson: JSON.stringify(args), source: { window: 'main', webview: 'main' } });
    expect(result.kind, JSON.stringify(result)).toBe('ok');
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    const outcomes = host.events.slice(start).filter(e => e.event === 'chat_v2_session_' + sessionId)
      .map(e => (e.payload as { eventType: string }).eventType)
      .filter(type => ['stream_complete', 'stream_cancelled', 'stream_error'].includes(type));
    expect(outcomes).toEqual([terminal]);
  };
  const edit = (overrides: object = {}, terminal?: string) => invoke('chat_v2_edit_and_resend', {
    sessionId, messageId: userId, expectedFollowingIds: [replyId], newContent: 'edited question', options, ...overrides,
  }, terminal);
  const follow = (parallel: boolean) => invoke('chat_v2_send_message', { request: { sessionId, content: 'follow up',
    options: { ...options, parallelModelIds: parallel ? models : null } } });
  const load = () => host.invoke<LoadSessionResponse>('chat_v2_load_session', { sessionId });
  return { sessionId, db, add, edit, invoke, follow, load, userId, replyId };
}

function wires(parallel: boolean, onceEach: string[], absent: string[] = []) {
  expect(requests.map(req => req.model).sort()).toEqual(parallel ? [...models].sort() : [models[0]]);
  return requests.map(req => {
    const wire = JSON.stringify(req.messages);
    for (const marker of ['edited question', ...onceEach]) expect(wire.split(marker).length - 1, marker.slice(0, 30)).toBe(1);
    for (const marker of ['obsolete question', 'obsolete answer', 'obsolete wrapper', ...absent]) expect(wire).not.toContain(marker);
    return wire;
  });
}

it.each([false, true])('uses the edited row once and keeps live neighbours in order (parallel=%s)', async parallel => {
  const files = [photo, notes, notes, document('distinct', 'same name, different document'),
    { ...document('failed', 'failed bytes'), status: 'error' },
    { ...photo, id: 'pending', status: 'uploading', previewUrl: 'data:image/png;base64,' + other },
    document('conflict', 'stale copy'), { ...document('conflict', 'replacement'), status: 'processing' },
    { ...photo, id: 'path', previewUrl: 'images/preview,hidden-path.png' }];
  const t = session(files, [], true);
  await t.edit({ options: { ...options, parallelModelIds: parallel ? models : null } });
  const check = () => {
    for (const wire of wires(parallel, ['first question', 'earlier notes', 'first answer', 'adjacent hint',
      'data:image/png;base64,' + png, '笔记正文 – inline notes', 'same name, different document'],
      ['private notes', 'removed question', 'failed bytes', 'stale copy', 'replacement', 'hidden-path.png', other])) {
      const positions = ['first question', 'first answer', 'adjacent hint', 'edited question'].map(key => wire.indexOf(key));
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    }
  };
  check();
  const loaded = await t.load();
  expect(loaded.messages.find(m => m.id === t.userId)?.attachments).toEqual(files);
  expect(loaded.blocks.find(b => b.messageId === t.userId)?.content).toBe('edited question');
  await t.follow(parallel);
  check();
});

it.each(['clear', 'replace', 'overlap'] as const)('keeps uploads independent of a VFS edit (%s)', async choice => {
  const duplicate = choice === 'overlap' ? [{ ...photo, id: 'same-file', previewUrl: 'data:image/png;base64,' + other }] : [];
  const t = session([photo, ...duplicate, notes], choice === 'clear' ? [fileRef] : []);
  const ref = { ...fileRef, formattedBlocks: [{ type: 'text', text: 'new caption' }, { type: 'image', mediaType: 'image/png', base64: other }] };
  await t.edit({ newContextRefs: choice === 'clear' ? [] : [ref] });
  const check = () => {
    if (choice === 'clear') wires(false, [png, '笔记正文 – inline notes'], [other]);
    else {
      const [wire] = wires(false, [png, '笔记正文 – inline notes', 'new caption', other]);
      expect(wire!.indexOf(other)).toBeGreaterThan(wire!.indexOf('new caption'));
    }
  };
  check();
  await t.follow(false);
  check();
});

it('sends the image only to vision-capable models and keeps the document in both main requests', async () => {
  const t = session();
  await t.edit({ options: { ...options, parallelModelIds: ['vision', 'text'] } });
  const visual = requests.filter(req => !req.stream);
  expect(visual).toHaveLength(1);
  expect(visual[0]!.model).not.toBe('text');
  expect(JSON.stringify(visual[0]!.messages)).toContain(png);
  expect(JSON.stringify(visual[0]!.messages)).not.toContain('inline notes');
  const main = requests.filter(req => req.stream);
  expect(main.map(req => req.model).sort()).toEqual(['text', 'vision']);
  for (const req of main) {
    const wire = JSON.stringify(req.messages);
    for (const key of ['edited question', '笔记正文 – inline notes']) expect(wire.split(key)).toHaveLength(2);
    expect(wire.includes(png)).toBe(req.model === 'vision');
    expect(wire.includes('visual observation')).toBe(req.model === 'text');
  }
});

it('rejects an adjacent question arriving during parallel model selection', async () => {
  const t = session();
  const manager = host.ctx.llm;
  const read = manager.getApiConfigs.bind(manager);
  const lookup = vi.spyOn(manager, 'getApiConfigs').mockImplementationOnce(async () => {
    const configs = await read();
    t.add('user', 'other question', [document('other', 'other private attachment')]);
    return configs;
  });
  try {
    await t.edit({ newContextRefs: [], options: { ...options, parallelModelIds: models } }, 'stream_error');
    expect(lookup).toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect((await t.load()).blocks.map(b => b.content)).toEqual(['edited question', 'other question']);
  } finally { lookup.mockRestore(); }
});

it('rechecks withdrawn uploads before sending them to the auxiliary vision model', async () => {
  const t = session();
  const read = PipelineHistoryLoader.prototype.loadChatHistory;
  const loader = vi.spyOn(PipelineHistoryLoader.prototype, 'loadChatHistory')
    .mockImplementationOnce(async function (this: PipelineHistoryLoader, ctx) {
      await read.call(this, ctx);
      const peer = host.ctx.storage.openFile(t.db.path, { profile: 'chat_v2', mustExist: true });
      try { peer.run("UPDATE chat_v2_messages SET attachments_json='[]' WHERE id=?", [t.userId]); }
      finally { host.ctx.storage.close(peer); }
    });
  try {
    await t.edit({ options: { ...options, modelId: 'text' } }, 'stream_error');
    expect(loader).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    expect((await t.load()).messages[0]?.attachments).toEqual([]);
  } finally { loader.mockRestore(); }
});

it('does not adopt an attachment replaced after parallel reservation but before history is read', async () => {
  const t = session();
  const files = [{ ...photo, id: 'from-peer', previewUrl: 'data:image/png;base64,' + other }];
  const manager = host.ctx.llm;
  const read = manager.getApiConfigs.bind(manager);
  let changed = false;
  const lookup = vi.spyOn(manager, 'getApiConfigs').mockImplementation(async () => {
    const configs = await read();
    if (!changed && t.db.pluck(`SELECT id FROM chat_v2_messages
      WHERE session_id=? AND role='assistant' AND active_variant_id IS NOT NULL`, [t.sessionId])) {
      t.db.run('UPDATE chat_v2_messages SET attachments_json=? WHERE id=?', [JSON.stringify(files), t.userId]);
      changed = true;
    }
    return configs;
  });
  try {
    await t.edit({ newContextRefs: [], options: { ...options, parallelModelIds: ['text', 'vision'] } }, 'stream_error');
    expect(changed).toBe(true);
    expect(requests).toHaveLength(0);
    expect((await t.load()).messages[0]?.attachments).toEqual(files);
  } finally { lookup.mockRestore(); }
});

it.each([false, true])('keeps a large upload retryable after a budget error (parallel=%s)', async parallel => {
  // The old migration labelled even PNG data as JPEG.
  const migrated = { ...photo, mimeType: 'image/jpeg', previewUrl: 'data:image/jpeg;base64,' + png };
  const text = 'start-of-document ' + '这是一份长文档。'.repeat(4100) + ' end-of-document';
  const files = [migrated, document('large', text)];
  const t = session(files);
  const selected = { ...options, parallelModelIds: parallel ? models : null };
  await t.edit({ options: { ...selected, contextLimit: 12000 } }, 'stream_error');
  expect(requests).toHaveLength(0);
  const loaded = await t.load();
  expect(loaded.messages[0]?.attachments).toEqual(files);
  expect(loaded.blocks.find(b => b.messageId === t.userId)?.content).toBe('edited question');
  await t.invoke('chat_v2_retry_message', { sessionId: t.sessionId, messageId: loaded.messages[1]!.id,
    expectedFollowingIds: [], options: { ...selected, preserveVariant: true, contextLimit: 104000 } });
  wires(parallel, ['data:image/png;base64,' + png, text], ['data:image/jpeg;base64,' + png]);
  expect((await t.load()).messages[0]?.attachments).toEqual(files);
});

it.each([false, true])('can stop and retry before an edited document finishes parsing (parallel=%s)', async parallel => {
  const xml = { ...document('xml', '<record>extracted &amp; ready</record>'),
    name: 'record.xml', mimeType: 'application/octet-stream' };
  const t = session([xml, photo]);
  const selected = { ...options, parallelModelIds: parallel ? models : null };
  const docs = host.ctx.docs;
  const parse = docs.extractTextFromBase64.bind(docs);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const count = parallel ? 2 : 1;
  let started = 0;
  const parser = vi.spyOn(docs, 'extractTextFromBase64').mockImplementation(async (...args) => {
    const text = await parse(...args);
    if (++started > count) return text;
    await pending;
    return 'late document';
  });
  try {
    const { new_message_id: messageId } = await host.invoke<{ new_message_id: string }>('chat_v2_edit_and_resend', {
      sessionId: t.sessionId, messageId: t.userId, expectedFollowingIds: [t.replyId], newContent: 'edited question', options: selected,
    });
    await vi.waitFor(() => expect(started).toBe(count));
    await host.invoke('chat_v2_cancel_stream', { sessionId: t.sessionId, messageId });
    await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0));
    expect(host.ctx.chatState.activeStreamCount()).toBe(0);
    expect(requests).toHaveLength(0);
    await t.invoke('chat_v2_retry_message', { sessionId: t.sessionId, messageId, expectedFollowingIds: [],
      options: { ...selected, preserveVariant: true } });
    release();
    await Promise.all(parser.mock.results.map(result => result.value));
    const loaded = await t.load();
    expect(loaded.messages[0]?.attachments).toEqual([xml, photo]);
    const terminal = host.events.filter(e => e.event === 'chat_v2_session_' + t.sessionId)
      .map(e => (e.payload as { eventType: string }).eventType)
      .filter(type => ['stream_complete', 'stream_cancelled', 'stream_error'].includes(type));
    expect(terminal).toEqual(['stream_cancelled', 'stream_complete']);
    wires(parallel, [png, 'extracted & ready'], ['late document']);
  } finally { release(); parser.mockRestore(); }
});

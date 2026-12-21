/** Registered retry commands through migrated chat/VFS databases and a local SSE provider. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatMessage, ContextRef, MessageBlock } from '../../chat/api.ts';
import { createPipelineHost } from './chat-host.ts';

const source = { window: 'main', webview: 'main' } as const;
const stamp = '2026-01-01T00:00:00Z';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuwAAAAASUVORK5CYII=';
const text = '原附件 notes-only';
const models = ['one', 'two'];
const options = { modelId: models[0], disableTools: true, enableThinking: false, memoryEnabled: false, ragEnabled: false,
  webSearchEnabled: false, autoMemoryExtraction: false };
let host: Awaited<ReturnType<typeof createPipelineHost>>;
let image: ContextRef, document: ContextRef, imageId: string;
const requests: { model: string; messages: { role: string; content: unknown }[] }[] = [];
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: {"choices":[{"delta":{"content":"generated answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, vfs: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: models.map(id => ({
    id, name: id, model: id, apiKey: '', authMode: 'none', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true, supportsTools: false,
    isMultimodal: true, isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
  const { vfs, vfsRepo } = host.ctx;
  const db = vfs.database.getConnSafe();
  const bytes = Buffer.from(png, 'base64');
  const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'image/png', 'png');
  const photo = vfsRepo.files.createFile(db, blob.hash, 'photo.png', bytes.length, 'image', 'image/png', blob.hash);
  const notes = vfsRepo.files.createFileWithDocDataInFolder(db, 'notes-hash', 'notes.txt', text.length,
    'document', 'text/plain', null, null, null, null, text, null);
  const ref = (file: typeof photo, type: string) => {
    const data = JSON.stringify({ refs: [{ sourceId: file.id, resourceHash: file.sha256, type, name: file.fileName }] });
    const { resourceId, hash } = vfsRepo.resources.createOrReuse(db, 'file', data, null, null, null);
    return { resourceId, hash, typeId: type };
  };
  image = ref(photo, 'image');
  imageId = photo.id;
  document = ref(notes, 'file');
}, 60_000);
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

let sequence = 0;
function turn() {
  const n = ++sequence, sessionId = 'sess_att_' + n, userId = 'msg_question_' + n, messageId = 'msg_reply_' + n;
  const question = 'blk_question_' + n, shared = 'blk_shared_' + n;
  const owner = host.ctx.chatSession, db = owner.database.getConnSafe();
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  const seed = (refs: ContextRef[], attachments: ChatMessage['attachments'] = [], content = '') => {
    owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question], attachments,
      _meta: { contextSnapshot: { userRefs: refs } } });
    owner.createBlockWithConn(db, { id: question, messageId: userId, type: 'content', status: 'success', content, blockIndex: 0 });
    db.run('UPDATE chat_v2_blocks SET llm_content = ? WHERE id = ?', ['old wrapper', question]);
    owner.createMessage({ id: messageId, sessionId, role: 'assistant', parentId: userId, timestamp: 2, blockIds: [shared],
      activeVariantId: 'var_one', sharedContext: { memoryBlockId: shared },
      variants: models.map((id, i) => ({ id: 'var_' + id, modelId: id, status: 'cancelled', blockIds: [shared], createdAt: i })) });
    owner.createBlockWithConn(db, { id: shared, messageId, type: 'content', status: 'success', content: 'shared answer', blockIndex: 0 });
  };
  const rows = (id: string) => [db.get('SELECT * FROM chat_v2_messages WHERE id=?', [id]),
    db.all('SELECT * FROM chat_v2_blocks WHERE message_id=? ORDER BY rowid', [id])];
  const retry = (kind: string) => {
    const args = { sessionId, messageId, options };
    if (kind === 'variant') return host.invoke('chat_v2_retry_variant', { ...args, variantId: 'var_one' }, source);
    if (kind === 'batch') return host.invoke('chat_v2_retry_variants', { ...args, variantIds: ['var_one', 'var_two'] }, source);
    return host.invoke('chat_v2_retry_message', { ...args, expectedFollowingIds: [], options: {
      ...options, preserveVariant: !kind.includes('replace'), ...(kind.includes('parallel') ? { parallelModelIds: models } : {}),
    } }, source);
  };
  const read = () => host.invoke<{ messages: ChatMessage[]; blocks: MessageBlock[] }>('chat_v2_load_session', { sessionId }, source);
  requests.length = 0;
  return { sessionId, userId, messageId, question, shared, seed, rows, retry, read, db };
}

async function idle() {
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
  expect(host.ctx.chatState.activeStreamCount()).toBe(0);
}
function delivered(parallel: boolean, ...markers: string[]) {
  expect(requests.map(r => r.model).sort()).toEqual(parallel ? models : ['one']);
  for (const request of requests) {
    const users = JSON.stringify(request.messages.filter(m => m.role === 'user'));
    for (const marker of markers) expect(users.split(marker).length - 1, marker).toBe(1);
    expect(users).not.toContain('old wrapper');
    expect(users).not.toContain('shared answer');
  }
}

it.each(['keep', 'replace', 'parallel', 'parallel-replace'])('retries a real image-only send with %s', async kind => {
  const t = turn();
  await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId, userMessageId: t.userId,
    assistantMessageId: t.messageId, content: '', options,
    userContextRefs: [{ ...image, formattedBlocks: [{ type: 'image', mediaType: 'image/png', base64: png }] }] } }, source);
  await idle();
  delivered(false, png);
  const before = t.rows(t.userId);
  requests.length = 0;
  await t.retry(kind);
  await idle();
  delivered(kind.includes('parallel'), png);
  expect(t.rows(t.userId)).toEqual(before);
  const loaded = await t.read();
  expect(loaded.messages.map(m => m.id)).toEqual([t.userId, t.messageId]);
  expect(loaded.blocks.filter(b => b.content === 'generated answer')).toHaveLength(requests.length + Number(!kind.includes('replace')));
});

it.each(['variant', 'batch'])('delivers original image and document once for %s without canonical parts', async kind => {
  const t = turn();
  t.seed([image, document]);
  const before = t.rows(t.userId);
  await t.retry(kind);
  await idle();
  delivered(kind === 'batch', png, text);
  expect(t.rows(t.userId)).toEqual(before);
  const loaded = await t.read();
  expect(loaded.blocks.filter(b => b.content === 'generated answer')).toHaveLength(requests.length);
  expect(loaded.blocks.find(b => b.id === t.shared)?.content).toBe('shared answer');
});

it.each(['keep', 'variant'])('replays legacy data URLs once and preserves the source on %s', async kind => {
  const t = turn();
  t.seed([], [
    { id: 'att_img', name: 'old.png', type: 'image', size: 68, mimeType: 'image/png', status: 'ready', previewUrl: 'data:image/png;base64,' + png },
    { id: 'att_doc', name: 'old.txt', type: 'document', size: 19, mimeType: 'text/plain', status: 'ready',
      previewUrl: 'data:text/plain;base64,' + Buffer.from(text).toString('base64') },
  ]);
  const before = t.rows(t.userId);
  await t.retry(kind);
  await idle();
  delivered(false, png, text);
  expect(t.rows(t.userId)).toEqual(before);
});

it.each(['keep', 'replace', 'variant', 'batch'])('does not reserve %s for stale or deleted inputs', async kind => {
  const t = turn();
  t.seed([image]);
  const vfs = host.ctx.vfs.database.getConnSafe();
  const reject = async () => {
    const before = [t.rows(t.userId), t.rows(t.messageId)];
    await expect(t.retry(kind)).rejects.toContain(kind === 'variant' || kind === 'batch' ? 'VALIDATION_ERROR' : 'Message has no content blocks');
    await idle();
    expect(requests).toHaveLength(0);
    expect([t.rows(t.userId), t.rows(t.messageId)]).toEqual(before);
  };
  const backingId = host.ctx.vfsRepo.files.getFile(vfs, imageId)!.resourceId!;
  for (const [table, id] of [['resources', image.resourceId], ['files', imageId], ['resources', backingId]] as const) {
    vfs.run(`UPDATE ${table} SET deleted_at=1 WHERE id=?`, [id]);
    try { await reject(); } finally { vfs.run(`UPDATE ${table} SET deleted_at=NULL WHERE id=?`, [id]); }
  }
  t.db.run("UPDATE chat_v2_messages SET meta_json=json_set(meta_json, '$.contextSnapshot.userRefs[0].hash', 'wrong') WHERE id=?", [t.userId]);
  await reject();
  t.db.run('UPDATE chat_v2_blocks SET deleted_at=? WHERE id=?', [stamp, t.question]);
  await reject();
});

it.each(['keep', 'batch'])('preserves original text but omits deleted media on %s', async kind => {
  const t = turn();
  t.seed([image, document], [], 'read my notes');
  const before = t.rows(t.userId);
  const vfs = host.ctx.vfs.database.getConnSafe();
  vfs.run('UPDATE files SET deleted_at=1 WHERE id=?', [imageId]);
  try {
    await t.retry(kind);
    await idle();
    delivered(kind === 'batch', 'read my notes', text);
    expect(JSON.stringify(requests)).not.toContain(png);
    expect(t.rows(t.userId)).toEqual(before);
  } finally {
    vfs.run('UPDATE files SET deleted_at=NULL WHERE id=?', [imageId]);
  }
});

it.each(['deleted', 'ocr', 'folder'])('keeps the second image beside its caption when the first is %s', async kind => {
  const t = turn();
  const { vfs, vfsRepo } = host.ctx;
  const db = vfs.database.getConnSafe();
  const other = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bytes = Buffer.from(other, 'base64');
  const blob = vfsRepo.blobs.storeBlob(db, vfs.database.blobsDir(), bytes, 'image/png', 'png');
  const right = vfsRepo.files.createFile(db, blob.hash, 'other.png', bytes.length, 'image', 'image/png', blob.hash);
  const items = [{ sourceId: right.id, resourceHash: right.sha256, type: 'image', name: right.fileName }];
  if (kind === 'folder') {
    const left = vfsRepo.files.getFile(db, imageId)!;
    items.unshift({ sourceId: imageId, resourceHash: left.sha256, type: 'image', name: left.fileName });
  }
  const { resourceId, hash } = vfsRepo.resources.createOrReuse(db, 'file', JSON.stringify({ refs: items }), null, null, null);
  const first = [{ type: 'text', text: 'first caption' },
    ...(kind === 'ocr' ? [] : [{ type: 'image', mediaType: 'image/png', base64: png }])];
  const second = [{ type: 'text', text: 'second caption' }, { type: 'image', mediaType: 'image/png', base64: other }];
  const userContextRefs = kind === 'folder'
    ? [{ resourceId, hash, typeId: 'folder', formattedBlocks: [...first, ...second] }]
    : [{ ...image, injectModes: { image: [kind === 'ocr' ? 'ocr' : 'image'] }, formattedBlocks: first },
      { resourceId, hash, typeId: 'image', formattedBlocks: second }];
  await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId, content: 'describe',
    userMessageId: t.userId, assistantMessageId: t.messageId, options, userContextRefs } }, source);
  await idle();
  delivered(false, 'first caption', 'second caption', other);
  expect(JSON.stringify(requests).includes(png)).toBe(kind !== 'ocr');
  const before = t.rows(t.userId);
  requests.length = 0;
  if (kind !== 'ocr') vfsRepo.files.deleteFile(db, imageId);
  try {
    const parallel = kind === 'folder';
    await host.invoke('chat_v2_send_message', { request: { sessionId: t.sessionId, content: 'follow-up',
      options: parallel ? { ...options, parallelModelIds: models } : options } }, source);
    await idle();
    delivered(parallel, 'first caption', 'second caption', other);
    for (const request of requests) {
      const wire = JSON.stringify(request.messages);
      expect(wire).not.toContain(png);
      expect(wire.indexOf(other)).toBeGreaterThan(wire.indexOf('second caption'));
    }
    expect(t.rows(t.userId)).toEqual(before);
  } finally {
    if (kind !== 'ocr') vfsRepo.files.restoreFile(db, imageId);
  }
});

it.each(['replace', 'variant'])('rechecks resources after resolving and before reserving %s', async kind => {
  const t = turn();
  t.seed([image]);
  const before = [t.rows(t.userId), t.rows(t.messageId)];
  const vfs = host.ctx.vfs.database.getConnSafe();
  const resolver = host.ctx.agentVfsResolver;
  const resolve = resolver.resolveContextRefDataToBlocks.bind(resolver);
  const read = vi.spyOn(resolver, 'resolveContextRefDataToBlocks').mockImplementationOnce(async (...args) => {
    const result = await resolve(...args);
    vfs.run('UPDATE files SET deleted_at=1 WHERE id=?', [imageId]);
    return result;
  });
  try {
    await expect(t.retry(kind)).rejects.toContain(kind === 'variant' ? 'VALIDATION_ERROR' : 'Message has no content blocks');
    await idle();
    expect(read).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    expect([t.rows(t.userId), t.rows(t.messageId)]).toEqual(before);
  } finally {
    read.mockRestore();
    vfs.run('UPDATE files SET deleted_at=NULL WHERE id=?', [imageId]);
  }
});

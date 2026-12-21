/** Registered chat commands → migrated SQLite history → compiler → model request → local SSE. */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatMessage, MessageBlock } from '../../chat/api.ts';
import { createPipelineHost } from './chat-host.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const source = { window: 'main', webview: 'main' } as const;
const stamp = '2026-01-01T00:00:00Z';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuwAAAAASUVORK5CYII=';
const text = Buffer.from('旧附件正文 mixed text').toString('base64');
const xml = Buffer.from('<record>提取结果 &amp; details</record>').toString('base64');
const attachments: NonNullable<ChatMessage['attachments']> = [
  { id: 'att_photo', type: 'image', name: 'photo.png', size: 68, mimeType: 'image/png', status: 'ready',
    previewUrl: 'data:image/png;base64,' + png },
  { id: 'att_notes', type: 'document', name: 'notes.txt', size: Buffer.from(text, 'base64').length, mimeType: 'text/plain', status: 'ready',
    previewUrl: 'data:text/plain;base64,' + text },
  { id: 'att_record', type: 'document', name: 'record.xml', size: Buffer.from(xml, 'base64').length, mimeType: 'application/octet-stream', status: 'ready',
    previewUrl: 'data:application/octet-stream;base64,' + xml },
  { id: 'att_missing', type: 'document', name: 'missing.pdf', size: 120, mimeType: 'application/pdf', status: 'ready' },
];
const requests: { model: string; messages: { role: string; content: unknown }[] }[] = [];
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: {"choices":[{"delta":{"content":"新回答"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, vfs: true, diagnostics: true, provide: {
    llmUsage: { cacheDebugEnabled: () => false, recordLlmUsageCacheExt: vi.fn(), recordLlmUsageCacheExtWithIdentity: vi.fn() },
  } });
  await host.invoke('save_api_configurations', { configs: ['one', 'two'].map(id => ({
    id, name: id, model: id, apiKey: '', authMode: 'none', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', enabled: true, supportsTools: false,
    isMultimodal: true, isReasoning: false, isEmbedding: false, isReranker: false,
  })) });
}, 60_000);
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

it.each(['send', 'retry', 'parallel'])('sends each historical document and image once on %s', async mode => {
  const owner = host.ctx.chatSession;
  const db = owner.database.getConnSafe();
  const sessionId = 'sess_document_' + mode, userId = 'msg_question_' + mode, messageId = 'msg_answer_' + mode;
  const question = 'blk_question_' + mode, answer = 'blk_answer_' + mode;
  owner.createSession({ id: sessionId, mode: 'chat', persistStatus: 'active', titleLocked: true, createdAt: stamp, updatedAt: stamp });
  owner.createMessage({ id: userId, sessionId, role: 'user', timestamp: 1, blockIds: [question], attachments });
  owner.createBlockWithConn(db, { id: question, messageId: userId, type: 'content', content: '原提问', blockIndex: 0, status: 'success' });
  db.run('UPDATE chat_v2_blocks SET llm_content = ? WHERE id = ?', ['原提问', question]);
  owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: [answer],
    activeVariantId: 'var_old', variants: [{ id: 'var_old', modelId: 'one', status: 'success', createdAt: 1, blockIds: [answer] }] });
  owner.createBlockWithConn(db, { id: answer, messageId, type: 'content', content: '旧回答', blockIndex: 0, status: 'success' });
  const stored = () => [db.get('SELECT * FROM chat_v2_messages WHERE id = ?', [userId]),
    db.get('SELECT * FROM chat_v2_blocks WHERE id = ?', [question])];
  const before = stored();
  const options = { modelId: 'one', disableTools: true, enableThinking: false, memoryEnabled: false, ragEnabled: false,
    webSearchEnabled: false, autoMemoryExtraction: false };
  requests.length = 0;
  if (mode === 'send') {
    await host.invoke('chat_v2_send_message', { request: { sessionId, content: '新提问', options } }, source);
  } else {
    await host.invoke('chat_v2_retry_message', { sessionId, messageId, expectedFollowingIds: [],
      options: { ...options, preserveVariant: true, ...(mode === 'parallel' ? { parallelModelIds: ['one', 'two'] } : {}) } }, source);
  }
  await vi.waitFor(() => expect(host.ctx.chatState.trackedTaskCount()).toBe(0), { timeout: 8000 });
  expect(stored()).toEqual(before);
  const loaded = await host.invoke<{ messages: ChatMessage[]; blocks: MessageBlock[] }>('chat_v2_load_session', { sessionId }, source);
  expect(loaded.messages.find(m => m.id === userId)?.attachments).toEqual(attachments);
  expect(loaded.blocks.find(b => b.id === answer)?.content).toBe('旧回答');
  expect(loaded.blocks.filter(b => b.content === '新回答')).toHaveLength(mode === 'parallel' ? 2 : 1);
  expect(requests.map(r => r.model).sort()).toEqual(mode === 'parallel' ? ['one', 'two'] : ['one']);
  for (const { messages } of requests) {
    const users = JSON.stringify(messages.filter(m => m.role === 'user'));
    const wire = JSON.stringify(messages);
    for (const marker of ['原提问', png, '旧附件正文 mixed text', '提取结果 & details', 'missing.pdf', '[文档内容不可用]']) {
      expect(users).toContain(marker);
      expect(wire.split(marker).length - 1, marker).toBe(1);
    }
    expect(users).toContain('data:image/png;base64,' + png);
    expect(wire).not.toContain(text);
    expect(wire).not.toContain(xml);
    expect(wire.includes('旧回答')).toBe(mode === 'send');
    expect(wire.includes('新提问')).toBe(mode === 'send');
  }
});

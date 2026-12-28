import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { LEARNING_COMPACTION_PROFILE } from '../src/compaction-prompts.ts';
import { createPipelineHost } from './chat-host.ts';
import { seedMessage } from './compaction-fixture.ts';

const summary = LEARNING_COMPACTION_PROFILE.requiredHeadings.join('\n') + '\nmsg_123abc789';
const requests: { key: string | undefined; model: string; effort: string; body: string }[] = [];
let respond: (response: ServerResponse) => void;
let onRetry: (() => void) | undefined;
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString();
  const { model, reasoning_effort: effort } = JSON.parse(body);
  requests.push({ key: request.headers.authorization, model, effort, body });
  respond(response);
});

function reply(response: ServerResponse, status: number, content = summary) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(status === 200 ? { choices: [{ message: { role: 'assistant', content } }] }
    : { error: 'unavailable' }));
}

let host: Awaited<ReturnType<typeof createPipelineHost>>;
let sequence = 0;
let id: string;
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true, provide: {
    log: { logger: () => ({ debug() {}, info() {}, error() {}, warn(message: string) {
      if (message.includes('[RAW_PROMPT] 瞬态失败')) onRetry?.();
    } }) },
  } });
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = { name: 'summary', apiKey: 'local-primary', authMode: 'api_key', providerType: 'openai',
    apiProtocol: 'openai_chat_completions', enabled: true, isMultimodal: false, isEmbedding: false, isReranker: false,
    isReasoning: true, supportsReasoning: true, reasoningEffort: 'high', enableThinking: true,
    contextWindow: 18_432, maxOutputTokens: 2_048 };
  await host.ctx.llm.saveApiConfigurations([
    { ...config, id: 'main', model: 'o3', baseUrl: `${local}/main/v1` },
    { ...config, id: 'aux', model: 'o3-mini', baseUrl: `${local}/aux/v1` },
  ]);
}, 60_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

beforeEach(async () => {
  requests.length = 0;
  onRetry = undefined;
  const { chatSession, llm } = host.ctx;
  llm.saveAuxiliaryPolicy!({ tasks: { compaction: { mode: 'primary', reasoningEffort: 'lowest' } } });
  await llm.saveFailoverPolicy({ ...await llm.getFailoverPolicy(), enabled: true,
    keyCooldownSecs: 0, defaultFallbacks: [], taskFallbacks: {} });
  id = 'summary_cancel_' + ++sequence;
  const stamp = '2026-01-01T00:00:00Z';
  chatSession.createSession({ id, mode: 'analysis', titleLocked: true, persistStatus: 'active', createdAt: stamp, updatedAt: stamp });
  for (let i = 0; i < 6; i++) {
    seedMessage(chatSession, id, id + '_q' + i, 'user', 2 * i + 1, { content: i === 2 ? 'Remember msg_123abc789' : 'Question' });
    seedMessage(chatSession, id, id + '_a' + i, 'assistant', 2 * i + 2,
      { content: i === 2 ? 'A quick example with several different words. '.repeat(540) : 'Reply' });
  }
});

function run(signal: AbortSignal) {
  return host.ctx.chatPipeline.runCompactionForSession(id, 'main', 'auto', [], 16_384, false, signal);
}

function active() {
  const owner = host.ctx.chatSession;
  return owner.getActiveCompactionWithConn(owner.database.getConnSafe(), id);
}

async function expectCancelled(controller: AbortController) {
  const raw = vi.spyOn(host.ctx.llmRawPrompt, 'callAgentCompactionRawPrompt');
  try {
    const beforeStart = controller.signal.aborted;
    const outcome = await run(controller.signal);
    // Join the real provider calls so a detached retry cannot escape the request count.
    const calls = await Promise.allSettled(raw.mock.results.map(result => result.value));
    expect(outcome).toEqual({ kind: 'skipped', reason: 'cancelled' });
    if (beforeStart) expect(calls).toHaveLength(0);
    else {
      const last = calls.at(-1);
      expect(last?.status).toBe('rejected');
      if (last?.status === 'rejected') expect(last.reason).toBe(controller.signal.reason);
    }
    expect(active()).toBeNull();
  } finally { raw.mockRestore(); }
}

async function expectCommitted() {
  expect(await run(new AbortController().signal)).toMatchObject({ kind: 'compacted' });
  const blocks = host.ctx.chatSession.getMessageBlocks(active()!.summaryMessageId);
  expect(blocks.find(block => block.type === 'compaction_summary')?.content).toBe(summary);
}

it('skips an already cancelled summary before any dispatch', async () => {
  const controller = new AbortController();
  controller.abort();
  respond = response => reply(response, 200);
  await expectCancelled(controller);
  expect(requests).toHaveLength(0);
});

it('stops the 503 backoff and lets a fresh attempt retry successfully in the same session', async () => {
  const controller = new AbortController();
  // Schedule after the retry timer is installed, without guessing how long the first request takes.
  onRetry = () => setImmediate(() => controller.abort(new Error('stop summary')));
  respond = response => reply(response, requests.length === 1 ? 503 : 200);
  await expectCancelled(controller);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.body).toContain('<conversation_data>');
  requests.length = 0;
  onRetry = undefined;
  await expectCommitted();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
});

it('cancels the repair request on a dedicated summary model without committing a static fallback', async () => {
  host.ctx.llm.saveAuxiliaryPolicy!({ tasks: { compaction: { mode: 'explicit', modelId: 'aux', reasoningEffort: 'lowest' } } });
  const controller = new AbortController();
  respond = response => {
    if (requests.length === 1) return reply(response, 200, 'invalid');
    controller.abort({ reason: 'cancel repair' });
    reply(response, requests.length === 2 ? 503 : 200);
  };
  await expectCancelled(controller);
  expect(requests.map(r => r.model)).toEqual(['o3-mini', 'o3-mini']);
  expect(requests[1]!.body).toContain('<invalid_summary_data>');
});

it.each([401, 503])('blocks failover on cancellation but preserves live failover after HTTP %i', async status => {
  const { llm } = host.ctx;
  const vendors = await llm.getVendorConfigs();
  try {
    if (status === 401) {
      const main = (await llm.getApiConfigs()).find(config => config.id === 'main')!;
      await llm.saveVendorConfigs(vendors.map(vendor => vendor.id === main.vendorId
        ? { ...vendor, apiKey: 'local-primary', apiKeys: ['local-backup'] } : vendor));
    } else {
      await llm.saveFailoverPolicy({ ...await llm.getFailoverPolicy(), taskFallbacks: { compaction: ['aux'] } });
    }
    const controller = new AbortController();
    respond = response => {
      controller.abort();
      reply(response, requests.length === 1 ? status : 200);
    };
    await expectCancelled(controller);
    expect(requests).toHaveLength(1);
    requests.length = 0;
    respond = response => reply(response, requests.length === 1 ? status : 200);
    await expectCommitted();
    expect(requests.map(r => [r.model, r.key, r.effort])).toEqual([
      ['o3', 'Bearer local-primary', 'low'],
      status === 401 ? ['o3', 'Bearer local-backup', 'low'] : ['o3-mini', 'Bearer local-primary', 'low'],
    ]);
  } finally { if (status === 401) await llm.saveVendorConfigs(vendors); }
});

it('does not repair or store a partial answer when the model reports cancellation', async () => {
  const raw = vi.spyOn(host.ctx.llmRawPrompt, 'callAgentCompactionRawPrompt').mockResolvedValue({
    assistant_message: 'partial', raw_response: null, chain_of_thought_details: null, cancelled: true,
  });
  try {
    expect(await run(new AbortController().signal)).toEqual({ kind: 'skipped', reason: 'cancelled' });
    expect(raw).toHaveBeenCalledTimes(1);
    expect(active()).toBeNull();
  } finally { raw.mockRestore(); }
});

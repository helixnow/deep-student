import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTick } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import agentSkills from '../../agent-skills/index.ts';
import orchestration from '../../agent-orchestration/index.ts';
import { createPipelineHost } from './chat-host.ts';
import type { PipelineSendRequest } from '../api.ts';

const invoke = 'builtin-invoke_tool';
const load = 'builtin-load_skills';
const read = 'builtin-session_get';
const list = 'builtin-session_list';
const schema = (name: string, properties = {}, required: string[] = []) =>
  ({ name, inputSchema: { type: 'object', properties, required } });
const options = {
  modelId: 'tail-config', memoryEnabled: false, enableThinking: false,
  mcpToolSchemas: [schema(load, { skills: { type: 'array' } }, ['skills']),
    schema(invoke, { tool: { type: 'string' }, args: { type: 'object' } }, ['tool'])],
  skillContents: { sessions: 'Read the requested session.' },
  skillEmbeddedTools: { sessions: [schema(read, { session_id: { type: 'string' } }, ['session_id']), schema(list)] },
};

interface Message {
  role: string; content?: string; tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
const requests: { tools: { function: { name: string } }[]; messages: Message[] }[] = [];
const rounds: { delta: unknown; finish_reason: string }[] = [];
const warnings: string[] = [];
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  requests.push(JSON.parse(Buffer.concat(chunks).toString()));
  const choice = rounds.shift();
  if (!choice) { res.writeHead(400).end('Unexpected request'); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end('data: ' + JSON.stringify({ choices: [choice] }) + '\n\ndata: [DONE]\n\n');
});
const call = (id: string, name: string, args: unknown) =>
  ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const calls = (...batch: ReturnType<typeof call>[]) => ({
  delta: { tool_calls: batch.map((item, index) => ({ ...item, index })) }, finish_reason: 'tool_calls',
});
const loadSkill = () => calls(call('load', load, { skills: ['sessions'] }));
const answer = (content: string) => ({ delta: { content }, finish_reason: 'stop' });

let host: Awaited<ReturnType<typeof createPipelineHost>>;
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = await createPipelineHost({ llm: true });
  host.ctx.logger.exporter({ levels: { default: 4 }, export: message => {
    if (message.type === 'warn') warnings.push(String(message.args[0]));
  } });
  await host.install(agentSkills, orchestration);
  await host.ctx.llm.saveApiConfigurations([{ id: options.modelId, name: 'tail', apiKey: '', authMode: 'none',
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: 'tail-model',
    apiProtocol: 'openai_chat_completions', modelAdapter: 'general', supportsTools: true, enabled: true,
    isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false }]);
}, 60_000);
beforeEach(() => { requests.length = 0; rounds.length = 0; warnings.length = 0; });
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await host?.dispose();
});

function session(id: string) {
  const now = new Date().toISOString();
  host.ctx.chatSession.createSession({ id, mode: 'chat', titleLocked: false, persistStatus: 'active',
    createdAt: now, updatedAt: now });
  return async (turn: number, overrides?: PipelineSendRequest['options']) => {
    const assistantMessageId = `${id}-answer-${turn}`;
    await host.ctx.chatPipeline.execute({ window: 'main', webview: 'main' },
      { sessionId: id, userMessageId: `${id}-user-${turn}`, assistantMessageId, content: `Read session, turn ${turn}.`,
        options: { ...options, ...overrides } }, new AbortController().signal, null);
    return host.ctx.chatSession.getMessageBlocks(assistantMessageId);
  };
}
function sessionExecutor() {
  const executor = host.ctx.agentTools.toolExecutors().find(entry => entry.name() === 'SessionToolExecutor');
  if (!executor?.execute) throw new Error('SessionToolExecutor is unavailable');
  return executor as typeof executor & { execute: NonNullable<typeof executor.execute> };
}

describe('deferred tools through the provider and SQLite', () => {
  it('freezes tools across skill loading and invocation and replays the complete first turn byte-for-byte', async () => {
    const id = 'tail-replay', send = session(id);
    const args = { session_id: id };
    const envelope = { tool: read, args };
    rounds.push(loadSkill(), calls(call('read', invoke, envelope)), answer('First answer.'), answer('Second answer.'));
    // A large catalog makes load_skills return a budgeted preview to the model.
    const catalog = Object.fromEntries(Array.from({ length: 2400 }, (_, i) => [`catalog-skill-${i}`, 'Skill body.']));
    const turnOptions = { skillContents: { ...catalog, ...options.skillContents } };
    const blocks = await send(1, turnOptions);
    expect(requests).toHaveLength(3);
    const header = JSON.stringify(requests[0]!.tools);
    expect(requests[0]!.tools.map(t => t.function.name)).toEqual(expect.arrayContaining([load, invoke]));
    expect(requests[0]!.tools.map(t => t.function.name)).not.toContain(read);
    for (const req of requests.slice(1)) expect(JSON.stringify(req.tools)).toBe(header);
    const receipt = requests[1]!.messages.find(m => m.tool_call_id === 'load')!;
    expect(JSON.parse(receipt.content!)).toMatchObject({ truncated: true });
    const instructions = requests[1]!.messages.find(m => m.content?.includes('<skill_instructions id="sessions">'));
    expect(instructions?.content).toMatch(/<skill_tools>[\s\S]*builtin-session_get\(session_id: string\)[\s\S]*<\/skill_tools>[\s\S]*<\/skill_instructions>/);
    expect(blocks.find(b => b.toolName === read)).toMatchObject({ status: 'success', toolInput: args, toolOutput: { id } });
    const live = requests[2]!.messages;
    expect(live.flatMap(m => m.tool_calls ?? []).find(c => c.id === 'read')?.function)
      .toEqual({ name: invoke, arguments: JSON.stringify(envelope) });
    expect(JSON.parse(live.find(m => m.tool_call_id === 'read')!.content!)).toMatchObject({ id });
    await send(2, turnOptions);
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests[3]!.tools)).toBe(header);
    const replay = requests[3]!.messages;
    expect(JSON.stringify(replay.slice(0, -1))).toBe(JSON.stringify([...live, { role: 'assistant', content: 'First answer.' }]));
    expect(replay.at(-1)?.content).toContain('Read session, turn 2.');
    expect(warnings.filter(w => /digest mismatch|skill_digest_generation_signal/.test(w))).toEqual([]);
  });

  it('preserves every request prefix through sequential invocations without thinking and SQLite replay', async () => {
    const id = 'tail-sequential', send = session(id);
    const getSession = call('get', invoke, { tool: read, args: { session_id: id } });
    const listSessions = call('list', invoke, { tool: list, args: {} });
    rounds.push(loadSkill(), calls(getSession), calls(listSessions), answer('First answer.'), answer('Second answer.'));

    const blocks = await send(1);
    expect(blocks.filter(b => b.toolName === read || b.toolName === list)).toMatchObject([
      { toolName: read, status: 'success' }, { toolName: list, status: 'success' },
    ]);
    expect(requests).toHaveLength(4);
    const live = requests[3]!.messages;
    expect(live.slice(-4)).toMatchObject([
      { role: 'assistant', tool_calls: [getSession] }, { role: 'tool', tool_call_id: 'get' },
      { role: 'assistant', tool_calls: [listSessions] }, { role: 'tool', tool_call_id: 'list' },
    ]);

    await send(2);
    expect(requests).toHaveLength(5);
    for (let k = 1; k < requests.length; k++) {
      const previous = requests[k - 1]!.messages;
      const prefix = requests[k]!.messages.slice(0, previous.length);
      expect(JSON.stringify(prefix), `request ${k + 1} prefix`).toBe(JSON.stringify(previous));
    }
    const replay = requests[4]!.messages;
    expect(JSON.stringify(replay.slice(0, -1))).toBe(JSON.stringify([...live, { role: 'assistant', content: 'First answer.' }]));
    expect(replay.at(-1)?.content).toContain('Read session, turn 2.');
  });

  it('reports the required signature then executes corrected JSON-string args and replays both envelopes', async () => {
    const id = 'tail-correct', send = session(id);
    const execute = vi.spyOn(sessionExecutor(), 'execute');
    const invalid = { tool: read, args: {} };
    const recovered = { tool: read, args: JSON.stringify({ session_id: id }) };
    rounds.push(loadSkill(), calls(call('invalid', invoke, invalid)), calls(call('valid', invoke, recovered)),
      answer('Corrected.'), answer('Done.'));
    const blocks = await send(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(blocks.find(b => b.toolName === invoke)).toMatchObject({ status: 'error', toolInput: invalid });
    expect(blocks.find(b => b.toolName === read)).toMatchObject({ status: 'success', toolInput: { session_id: id }, toolOutput: { id } });
    const error = requests[2]!.messages.find(m => m.tool_call_id === 'invalid')?.content;
    expect(error).toContain('Missing required fields: session_id');
    expect(error).toContain('builtin-session_get(session_id: string)');
    await send(2);
    for (const req of [requests[3]!, requests[4]!]) {
      const functions = req.messages.flatMap(m => m.tool_calls ?? []).filter(c => ['valid', 'invalid'].includes(c.id));
      expect(functions.map(c => c.function)).toEqual([invalid, recovered].map(input => ({ name: invoke, arguments: JSON.stringify(input) })));
    }
  });

  it('applies the execution allowlist to the inner tool before the executor starts', async () => {
    const id = 'tail-policy', send = session(id);
    const execute = vi.spyOn(sessionExecutor(), 'execute');
    rounds.push(loadSkill(), calls(call('blocked', invoke, { tool: read, args: { session_id: id } })), answer('Blocked.'));
    const blocks = await send(1, { executionAllowedTools: [load, invoke] });
    expect(execute).not.toHaveBeenCalled();
    expect(blocks.find(b => b.toolName === read)).toMatchObject({ status: 'error', error: expect.stringContaining('后端拦截') });
    expect(requests[2]!.messages.find(m => m.tool_call_id === 'blocked')?.content).toContain(read);
  });

  it('runs two read-only inner tools concurrently and returns their results in call order', async () => {
    const id = 'tail-parallel', send = session(id);
    const executor = sessionExecutor();
    const execute = executor.execute.bind(executor);
    let active = 0, peak = 0;
    vi.spyOn(executor, 'execute').mockImplementation(async (toolCall, context) => {
      peak = Math.max(peak, ++active);
      try {
        await nextTick();
        return await execute(toolCall, context);
      } finally { active--; }
    });
    rounds.push(loadSkill(), calls(call('first', invoke, { tool: read, args: { session_id: id } }),
      call('second', invoke, { tool: list, args: {} })), answer('Read both.'));
    const blocks = await send(1);
    expect(peak).toBe(2);
    expect(blocks.filter(b => b.toolName === read || b.toolName === list).map(b => b.status)).toEqual(['success', 'success']);
    expect(requests[2]!.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id)).toEqual(['load', 'first', 'second']);
  });

  it('accepts a direct call to the unlocked tool', async () => {
    const id = 'tail-direct', send = session(id);
    rounds.push(loadSkill(), calls(call('direct', read, { session_id: id })), answer('Read directly.'));
    const blocks = await send(1);
    expect(blocks.find(b => b.toolName === read)).toMatchObject({ status: 'success', toolOutput: { id } });
    expect(requests[2]!.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === 'direct')?.function.name).toBe(read);
  });
});

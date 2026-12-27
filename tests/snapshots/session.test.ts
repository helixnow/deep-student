import { expect, it, onTestFinished } from 'vitest';
import agentSkills from '../../host/plugins/agent-skills/index.ts';
import orchestration from '../../host/plugins/agent-orchestration/index.ts';
import type { BackendEvent, MessageBlock, SessionEvent } from '../../host/plugins/chat/api.ts';
import { createPipelineHost } from '../../host/plugins/chat-pipeline/tests/chat-host.ts';
import { llmReplayPlugin, providerSidecarScripts } from '../../host/plugins/llm-providers/api.ts';
import recording from './workspace.provider.json' with { type: 'json' };

const question = '请委托助手计算三角形的面积，底为 6，高为 4。';
const task = '计算底为 6、高为 4 的三角形面积';
const tool = 'builtin-subagent_call';
const answer = '三角形的面积是 12。';
const model = 'study-model';

interface Trace {
  blocks: BackendEvent[];
  session: SessionEvent[];
}

async function openSession(script: 'workspace' | 'interrupted') {
  const host = await createPipelineHost({ llm: true });
  onTestFinished(() => host.dispose());
  await host.install([llmReplayPlugin, { scripts: providerSidecarScripts(recording) }], agentSkills, orchestration);
  const { llmReplay, llm, chatSession, chatPipeline, storage } = host.ctx;
  const modelId = 'geometry';
  await llm.saveApiConfigurations([{ id: modelId, name: modelId, apiKey: '', authMode: 'none',
    baseUrl: llmReplay.baseUrl(script), model, apiProtocol: 'openai_chat_completions', modelAdapter: 'general',
    supportsTools: true, enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false }]);
  await llm.saveModelAssignments({ model2_config_id: modelId });
  chatSession.createSession({ id: script, mode: 'chat', titleLocked: true, persistStatus: 'active',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' });

  function send(turn: number, content: string) {
    return chatPipeline.execute({ window: 'main', webview: 'main' }, {
      sessionId: script, content, userMessageId: `msg_question_${turn}`, assistantMessageId: `msg_answer_${turn}`,
      options: { modelId, enableThinking: false, memoryEnabled: false, webSearchEnabled: false,
        mcpToolSchemas: [{ name: tool, description: 'Delegate a calculation',
          inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] } }] },
    }, new AbortController().signal, null);
  }
  function events(id: string = script): Trace {
    return {
      blocks: host.events.filter(e => e.event === `chat_v2_event_${id}`).map(e => e.payload as BackendEvent),
      session: host.events.filter(e => e.event === `chat_v2_session_${id}`).map(e => e.payload as SessionEvent),
    };
  }
  return { ctx: host.ctx, db: storage.database('chat_v2'), requests: llmReplay.requests, send, events };
}

interface RequestBody {
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
}

// Chunk batching depends on scheduling. Preserve block identity and sequence, then join only text deltas.
function expectText(trace: Trace, block: MessageBlock, content: string) {
  const { session, blocks } = trace;
  expect(session).toMatchObject([{ eventType: 'stream_start', messageId: block.messageId },
    { eventType: 'stream_complete', messageId: block.messageId, lastBlockSequenceId: blocks.at(-1)!.sequenceId }]);
  expect(blocks.map(e => e.sequenceId)).toEqual(blocks.map((_, index) => blocks[0]!.sequenceId + index));
  const emitted = blocks.filter(e => e.type === 'content');
  expect(emitted.every(e => e.blockId === block.id)).toBe(true);
  expect(emitted[0]).toMatchObject({ phase: 'start', messageId: block.messageId });
  expect(emitted.at(-1)).toMatchObject({ phase: 'end', result: { content } });
  const deltas = emitted.slice(1, -1);
  expect(deltas.every(e => e.phase === 'chunk')).toBe(true);
  expect(deltas.map(e => e.chunk).join('')).toBe(content);
  expect(block).toMatchObject({ status: 'success', content });
}

it('delegates a calculation and replays the stored tool exchange on the next turn', async () => {
  const { ctx, db, requests, send, events } = await openSession('workspace');
  await expect(send(1, question)).resolves.toBe('msg_answer_1');
  const parent = events();
  const followUp = '为什么要除以 2？';
  await expect(send(2, followUp)).resolves.toBe('msg_answer_2');
  const bodies = requests.map((request, round) => {
    expect(request).toMatchObject({ method: 'POST', path: '/s/workspace/v1/chat/completions',
      round, status: 200, outcome: 'served', stream: true, body: { model } });
    const names = request.raw!.requestHeaders.filter((_, index) => index % 2 === 0);
    expect(names.filter(name => /authorization|api[-_]key|cookie/i.test(name))).toEqual([]);
    return request.body as RequestBody;
  });
  expect(bodies.map(body => body.messages.map(m => m.role).join(' '))).toMatchInlineSnapshot(`
    [
      "system user",
      "system user",
      "system user assistant tool",
      "system user assistant tool assistant user",
    ]
  `);
  const [initial, worker, resumed, history] = bodies;
  expect(initial!.tools?.map(t => t.function.name)).toEqual([tool]);
  expect(worker!.tools).toBeUndefined();
  expect(initial!.messages[1]!.content).toContain(`<user_query>\n${question}\n</user_query>`);
  expect(worker!.messages[1]!.content).toContain(`[来自 workspace] ${task}`);
  expect(resumed!.messages[2]).toMatchObject({ tool_calls: [{ id: 'call_area', type: 'function',
    function: { name: tool, arguments: JSON.stringify({ task }) } }] });
  expect(resumed!.messages[3]).toMatchObject({ tool_call_id: 'call_area' });
  expect(history!.messages.slice(2, 4)).toEqual(resumed!.messages.slice(2, 4));
  expect(history!.messages[4]!.content).toBe(answer);
  expect(history!.messages[5]!.content).toContain(followUp);
  const receipt = JSON.parse(String(resumed!.messages[3]!.content)) as {
    workspace_id: string; agent_session_id: string; run_id: string; output: string;
  };
  expect(receipt).toMatchObject({ status: 'completed', output: '6 × 4 ÷ 2 = 12',
    token_usage: { promptTokens: 31, completionTokens: 9, totalTokens: 40 } });
  expect(ctx.agentWorkspace.getWorkspace(receipt.workspace_id)).toMatchObject({ creatorSessionId: 'workspace', name: task });
  expect(ctx.agentWorkspace.getAgent(receipt.workspace_id, receipt.agent_session_id)).toMatchObject({ role: 'worker' });

  const [call, text] = ctx.chatSession.getMessageBlocks('msg_answer_1');
  expect(ctx.chatSession.getMessage('msg_answer_1')?.blockIds).toEqual([call!.id, text!.id]);
  const toolEvents = parent.blocks.filter(e => e.type === 'tool_call');
  expect(toolEvents.filter(e => e.phase !== 'chunk').map(e => e.phase)).toEqual(['start', 'end']);
  expect(toolEvents[0]).toMatchObject({ phase: 'start', blockId: call!.id,
    payload: { toolName: tool, toolInput: { task }, toolCallId: 'call_area' } });
  expect(toolEvents.at(-1)).toMatchObject({ phase: 'end', blockId: call!.id, result: { result: receipt } });
  const [childText] = ctx.chatSession.getMessageBlocks(receipt.run_id);
  expectText(parent, text!, answer);
  expectText(events(receipt.agent_session_id), childText!, receipt.output);

  const rows = db.all<{ role: string; block_type: string; status: string; content: string | null;
    tool_call_id: string | null; tool_output_json: string | null }>(
    `SELECT m.role, b.block_type, b.status, b.content, b.tool_call_id, b.tool_output_json
       FROM chat_v2_messages m JOIN chat_v2_blocks b ON b.message_id = m.id
      WHERE m.session_id = ? ORDER BY m.rowid, b.block_index`, ['workspace']);
  expect(rows.map(b => [b.role, b.block_type, b.status, b.content ?? b.tool_call_id].join(' '))).toMatchInlineSnapshot(`
    [
      "user content success 请委托助手计算三角形的面积，底为 6，高为 4。",
      "assistant subagent_embed success call_area",
      "assistant content success 三角形的面积是 12。",
      "user content success 为什么要除以 2？",
      "assistant content success 三角形占同底同高平行四边形的一半。",
    ]
  `);
  expect(JSON.parse(rows[1]!.tool_output_json!)).toEqual(receipt);
  expect(db.all('SELECT workspace_id, creator_session_id FROM workspace_index'))
    .toEqual([{ workspace_id: receipt.workspace_id, creator_session_id: 'workspace' }]);
});

it('retains an interrupted answer and rejects an extra request when the recording is exhausted', async () => {
  const { db, requests, send, events } = await openSession('interrupted');
  await expect(send(1, question)).rejects.toMatchObject({ kind: 'Llm' });
  await expect(send(2, '继续')).rejects.toThrow('HTTP 409');
  expect(requests.map(r => [r.outcome, r.status])).toEqual([['served', 200], ['unscripted-round', 409]]);
  expect(events().session.map(e => e.eventType)).toEqual(['stream_start', 'stream_error', 'stream_start', 'stream_error']);
  expect(db.all(`SELECT message_id, status, content FROM chat_v2_blocks WHERE message_id IN (?, ?)`,
    ['msg_answer_1', 'msg_answer_2'])).toEqual([{ message_id: 'msg_answer_1', status: 'error', content: '还未计算完' }]);
});

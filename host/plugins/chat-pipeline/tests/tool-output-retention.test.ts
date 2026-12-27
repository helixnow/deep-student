import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { preBudgetOutput, serializedCharLen, type AgentJson } from '../../../kernel/agent-api.ts';
import { ChatV2Emitter, registryCancelledError, registryTimeoutError, type MessageBlock } from '../../chat/api.ts';
import {
  decodeToolBlockReplay, encodeToolBlockReplay, TOOL_OUTPUT_REPLAY_PREFIX, WIRE_TOOL_REPLAY_PREFIX,
} from '../src/deferred-tool-contracts.ts';
import { createCompactionSession, seedMessage } from './compaction-fixture.ts';
import { resolveExecutionOwnerStore } from '../src/execution-runtime.ts';
import { createToolOutputReplay } from '../src/tool-output-replay.ts';
import type { HistoryReplay } from '../src/history-port.ts';
import { allToolResultsToMessages, buildToolRoundMessages } from '../src/history-replay.ts';
import { budgetEvidenceRows } from '../src/tool-evidence.ts';
import { canSpillToolOutput } from '../src/tool-runtime.ts';
import { createPipelineHost } from './chat-host.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const sessionId = 'output-retention';
beforeAll(async () => { host = await createPipelineHost(); }, 90_000);
afterAll(async () => { await host?.dispose(); });

function spyOnSpill() {
  const roots = host.ctx.runtimeRoots;
  expect(roots.spillToolOutput).toBeTypeOf('function');
  return vi.spyOn(roots as Required<Pick<typeof roots, 'spillToolOutput'>>, 'spillToolOutput');
}

async function run(name: string, output: unknown, resultName = name, signal?: AbortSignal, managed = false, targetSession = sessionId) {
  const { ctx } = host;
  const registry = ctx.chatSession.createExecutorRegistry([{
    name: () => 'OutputExecutor', canHandle: value => value === name, managesCancellation: () => managed,
    async execute(call) { return { toolName: resultName, toolCallId: call.id, input: {}, success: true, output }; },
  }], { ignoresBroadApprovalBypassForArgs: () => false, neverRememberApprovalForArgs: () => false, canSpillToolOutput });
  const context = ctx.chatSession.createExecutionContext({ sessionId: targetSession, messageId: 'message', blockId: 'block',
    services: ctx, emitter: ChatV2Emitter.newHeadless(sessionId), blockTypeForTool: () => 'mcp_tool',
    toolRegistry: { async detectToolConflicts() { return []; }, stripMcpNamespace: tool => tool,
      async callTool() { throw new Error('Unexpected external call'); } } });
  if (signal) context.cancellation_token = signal;
  return registry.execute({ name, id: 'call', arguments: {} }, context);
}

it('keeps the round and wire call independent of the bounded view and fails closed on damaged copies', () => {
  const wire = { wireToolName: 'invoke_tool', wireToolInput: { name: 'catalog', args: { query: 'x' } } };
  const view = { truncated: true, preview: '📕', spill: { root_id: 'temp', path: 'view.txt' } };
  const raw = encodeToolBlockReplay(wire, 'round', view)!;
  expect(decodeToolBlockReplay(raw)).toEqual({ wire: { ...wire, toolRoundId: 'round' }, toolRoundId: 'round', budgetedOutput: view });
  expect(decodeToolBlockReplay(raw.slice(0, -2)).budgetedOutput).toEqual({ requiresReread: true });
  expect(decodeToolBlockReplay(encodeToolBlockReplay(wire, 'round'))).not.toHaveProperty('budgetedOutput');
});

it('retains a verified call and its exact arguments when only its result must be read again', () => {
  const args = '{"n":9007199254740993101}';
  const replay = WIRE_TOOL_REPLAY_PREFIX
    + '{"wireToolName":"invoke","wireToolInput":' + args + ',"toolRoundId":"round-a"}';
  const block: MessageBlock = { id: 'blk_call', messageId: 'msg_call', type: 'mcp_tool', status: 'success',
    toolName: 'catalog', toolInput: { n: 1 }, toolOutput: { raw: 'x'.repeat(50_000) } };
  for (const view of [{}, { budgetedOutput: block.toolOutput }]) {
    for (const call of [replay, encodeToolBlockReplay(null, 'round-a')]) {
      const llmContent = TOOL_OUTPUT_REPLAY_PREFIX + JSON.stringify({ replay: call, ...view });
      const [assistant, tool] = buildToolRoundMessages(null, { llmContent, toolCallId: 'call', roundText: null }, block, null);
      expect(assistant.metadata).toMatchObject({ tool_round_id: 'round-a' });
      expect(assistant.tool_call?.tool_name).toBe(call === replay ? 'invoke' : 'catalog');
      expect(JSON.stringify(assistant.tool_call?.args_json)).toBe(call === replay ? args : '{"n":1}');
      expect(tool.tool_result?.data_json).toEqual({ requiresReread: true });
      expect(tool.content).toBe('{"requiresReread":true}');
    }
  }
  for (const invalid of [replay.replace('_v1__', '_v2__'), replay.slice(0, -1),
    WIRE_TOOL_REPLAY_PREFIX + '{"wireToolName":"invoke","toolRoundId":"round-a"}']) {
    const raw = TOOL_OUTPUT_REPLAY_PREFIX + JSON.stringify({ replay: invalid, budgetedOutput: { ok: true } });
    expect(decodeToolBlockReplay(raw)).toEqual({ wire: null, toolRoundId: null, budgetedOutput: { requiresReread: true } });
  }
});

it('the model receives a working locator, including after escaping the JSON preview and paging the original', async () => {
  const source = Array.from({ length: 2000 }, (_, n) => ({ n, value: '数据"\n🙂' }));
  const result = await run('catalog', source);
  expect(preBudgetOutput(result)).toBe(source);
  const tool = allToolResultsToMessages([result], new Map(), new Map())[1]!;
  const output = JSON.parse(tool.content);
  expect(output.spill).toMatchObject({ root_id: 'temp', parts: 1, hint: expect.stringContaining('workspace_file_read') });
  expect(serializedCharLen(output)).toBeLessThanOrEqual(30_000);
  expect(output.preview).not.toContain('�');
  const reader = host.ctx.agentWorkspaceTools.createWorkspaceFs();
  let text = '', offset = 0;
  do {
    const read = await reader.execute({ name: 'builtin-workspace_file_read', id: 'read',
      arguments: { root_id: output.spill.root_id, path: output.spill.path, offset } },
    { sessionId, dataDir: host.ctx.app.dataDir, settings: host.ctx.settings });
    expect(read.success).toBe(true);
    const page = read.output as { content: string; next_offset: number; eof: boolean };
    text += page.content;
    expect(page.next_offset).toBeGreaterThan(offset);
    offset = page.next_offset;
    if (page.eof) break;
  } while (offset < output.spill.bytes);
  expect(JSON.parse(text)).toEqual(source);
});

it('does not copy protected receipts or recursively spill a read, including namespaced tools', async () => {
  const spy = spyOnSpill();
  try {
    const row = { snippet: 'x'.repeat(8000), evidence: { resourceId: 'local', revision: '1', payloadHash: 'hash' } };
    const output = { sources: Array(8).fill(row) };
    const result = await run('builtin-rag_search', output);
    const evidence = budgetEvidenceRows(result);
    const kept = evidence.output as { sources: unknown[] };
    const pipeline = host.ctx.chatPipeline;
    const execution = pipeline.createPipelineContext({ sessionId, content: 'next' });
    execution.addToolResults([{ ...evidence, blockId: 'receipt' }]);
    let replay: string | null = null;
    pipeline.persistReplaySidecar(host.ctx.chatSession.database.getConnSafe(), execution, null, null, {
      updateBlockReplayWithConn: (_db, id, value) => { if (id === 'receipt') replay = value.llmContent; },
    });
    expect(decodeToolBlockReplay(replay).budgetedOutput).toEqual(kept);
    expect(kept.sources.length).toBeGreaterThan(0);
    expect(kept.sources.every(item => item === row)).toBe(true);
    for (const name of ['builtin:resource_read', 'builtin-workspace_file_read', 'file_read', 'tool_pack',
      'browser_screenshot', 'builtin-browser_capture_region',
      'read_file', 'memory_read', 'learner_profile_get', 'builtin-learner_profile_update',
      'ptc_run', 'web_search', 'resource_list', 'object_read', 'desktop_observe', 'note_read']) {
      expect((await run(name, output)).output).not.toHaveProperty('spill');
    }
    const facts = { latestScreenshot: { width: 120, path: 'captures/shot.png', height: 80 } };
    await run('builtin-subagent_call', { ...output, host_facts: facts });
    await run('catalog', { receipt: { ...output, host_facts: facts } });
    await run('builtin-subagent_call', { ...output, truncated: true, preview: '{"latestScreenshot":{"path":"captures/' });
    await run('catalog', output, 'builtin-browser_screenshot');
    await run('catalog', output, 'builtin-resource_read');
    await run('catalog', { small: true });
    expect(spy).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});

for (const stop of ['parent', 'timeout', 'managed timeout'] as const) {
  it.each(['cooperate', 'reject', 'resolve'] as const)(`retains the receipt when storage settles after ${stop}: %s`, async outcome => {
    const name = 'builtin-cite_format';
    const output = { text: '字'.repeat(50_000) };
    const parent = new AbortController();
    let start!: (signal: AbortSignal) => void, release!: () => void;
    const writing = new Promise<AbortSignal>(resolve => { start = resolve; });
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const save = host.ctx.runtimeRoots.spillToolOutput!;
    const spy = spyOnSpill().mockImplementation(async (id, text, signal) => {
      start(signal);
      await cleanup;
      if (outcome === 'reject') throw new Error('Temporary storage failed');
      if (outcome === 'resolve') return { root_id: 'temp', path: 'late.txt', parts: 1, bytes: 1, hint: 'late' };
      return save(id, text, signal);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settled = false;
    try {
      const task = run(name, output, name, parent.signal, stop === 'managed timeout').finally(() => { settled = true; });
      const signal = await writing;
      expect(signal.aborted).toBe(false);
      if (stop === 'parent') parent.abort();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(signal.aborted).toBe(true);
      parent.abort();
      expect(settled).toBe(false);
      release();
      const result = await task;
      expect(result.success).toBe(false);
      expect(result.error).toEqual(stop === 'parent' ? registryCancelledError(name)
        : stop === 'timeout' ? registryTimeoutError(name, 30) : expect.stringContaining('RESULT_UNKNOWN'));
      expect(preBudgetOutput(result)).toBe(output);
      expect(result.output).toMatchObject({ truncated: true });
      expect(result.output).not.toHaveProperty('spill');
      expect(JSON.stringify(result)).not.toContain('late.txt');
      expect(serializedCharLen(result.output as AgentJson)).toBeLessThanOrEqual(30_000);
    } finally { release(); spy.mockRestore(); vi.useRealTimers(); }
  });
}

it('degrades to a truthful bounded view on storage failure or a host without the port', async () => {
  const source = { stderr: 'start' + 'z'.repeat(50_000) + 'failure' };
  const spy = spyOnSpill().mockRejectedValueOnce(new Error('storage unavailable'));
  try {
    for (const unavailable of [false, true]) {
      if (unavailable) delete host.ctx.runtimeRoots.spillToolOutput;
      const result = await run('builtin-local_shell_execute', source);
      expect(result.output).toMatchObject({ truncated: true, stderr: expect.stringMatching(/^start.*failure$/) });
      expect(preBudgetOutput(result)).toBe(source);
      expect(result.output).not.toHaveProperty('spill');
      expect(JSON.stringify(result.output)).not.toContain('persisted');
      expect(serializedCharLen(result.output as AgentJson)).toBeLessThanOrEqual(30_000);
    }
  } finally { spy.mockRestore(); }
});

async function replayBoth(id: string) {
  const { chatSession, chatPipeline } = host.ctx;
  const loader = chatPipeline.createHistoryLoader(resolveExecutionOwnerStore(chatSession));
  const next = chatPipeline.createPipelineContext({ sessionId: id, content: 'next' });
  const [, variant] = await Promise.all([loader.loadChatHistory(next), loader.loadVariantChatHistory(id, null, false)]);
  const results = [next.chatHistory, variant].map(history => history.filter(item => item.tool_result).map(item => {
    expect(JSON.parse(item.content)).toEqual(item.tool_result!.data_json);
    return item.tool_result!.data_json;
  }));
  expect(results[1]).toEqual(results[0]);
  return results[0]!;
}

it('distinguishes unreadable tool views from legacy calls in both history loaders', async () => {
  const owner = host.ctx.chatSession, db = owner.database.getConnSafe();
  const id = createCompactionSession(owner, 'sess_unreadable_view');
  const source = { original: 'x'.repeat(36_000) };
  const view = { truncated: true };
  const saved = encodeToolBlockReplay(null, 'round', view)!;
  const wire = { wireToolName: 'catalog', wireToolInput: {} };
  seedMessage(owner, id, 'msg_query', 'user', 1, { content: 'inspect' });
  seedMessage(owner, id, 'msg_receipt', 'assistant', 2, { toolName: 'catalog', toolOutput: source });
  const set = (raw: string | null) => db.run("UPDATE chat_v2_blocks SET llm_content = ?, tool_call_id = 'call', round_text = NULL WHERE id = 'blk_msg_receipt'", [raw]);
  for (const raw of ['', ' ', saved.slice(0, -1), saved.slice(1), saved.slice(0, saved.indexOf(':')),
    saved.replace('_v1__', '_v2__'), encodeToolBlockReplay(null, null, source)]) {
    set(raw);
    expect(await replayBoth(id)).toEqual([{ requiresReread: true }]);
  }
  for (const column of ['llm_content', 'tool_call_id', 'round_text']) {
    set(saved);
    db.run("UPDATE chat_v2_blocks SET " + column + " = X'00' WHERE id = 'blk_msg_receipt'");
    expect(await replayBoth(id)).toEqual([{ requiresReread: true }]);
  }
  for (const raw of [null, encodeToolBlockReplay(null, 'round'), encodeToolBlockReplay(wire)]) {
    set(raw);
    expect(await replayBoth(id)).toEqual([source]);
  }
  set(encodeToolBlockReplay(wire, 'round', null));
  expect(await replayBoth(id)).toEqual([null]);
  set(saved);
  expect(await replayBoth(id)).toEqual([view]);
  expect(owner.getBlock('blk_msg_receipt')?.toolOutput).toEqual(source);
});

it('rebuilds only the authorized branch JSON once, with the original expiry and no access to source files', async () => {
  const { chatSession: owner, chatPipeline, agentWorkspaceTools, app, settings } = host.ctx;
  const db = owner.database.getConnSafe();
  const id = createCompactionSession(owner, 'sess_spill_source');
  const message = 'msg_output', block = 'blk_output';
  const source = { body: 'x'.repeat(38_000), related: [message, block] };
  const result = await run('catalog', source, 'catalog', undefined, false, id);
  const call = { ...result, blockId: block };
  seedMessage(owner, id, 'msg_copy_query', 'user', 1, { content: 'inspect' });
  const turn = chatPipeline.createPipelineContext({ sessionId: id, content: 'inspect', assistantMessageId: message });
  turn.addToolBlock(call, message);
  turn.addToolResults([call]);
  owner.createMessage({ id: message, sessionId: id, role: 'assistant', timestamp: 2, blockIds: [block] });
  owner.createBlockWithConn(db, turn.interleavedBlocks[0]!);
  chatPipeline.persistReplaySidecar(db, turn, null, null, owner);
  const branch = (await host.invoke<{ id: string }>('chat_v2_branch_session', { sourceSessionId: id, upToMessageId: message })).id;
  const read = (session: string, path: string, offset = 0) => agentWorkspaceTools.createWorkspaceFs().execute({
    name: 'builtin-workspace_file_read', id: 'read', arguments: { root_id: 'temp', path, offset },
  }, { sessionId: session, dataDir: app.dataDir, settings });
  const receipt = () => db.get<{ id: string; tool_output_json: string; llm_content: string }>(
    'SELECT b.id, b.tool_output_json, b.llm_content FROM chat_v2_blocks b JOIN chat_v2_messages m ON b.message_id = m.id WHERE m.session_id = ? AND b.tool_name IS NOT NULL', [branch])!;
  const before = receipt();
  expect(JSON.parse(before.tool_output_json).related).not.toEqual(source.related);
  const [original] = await replayBoth(id) as { spill: { path: string } }[];
  const [copy] = await replayBoth(branch) as { spill: { path: string } }[];
  expect(await replayBoth(branch)).toEqual([copy]);
  expect(copy!.spill.path).not.toBe(original!.spill.path);
  expect((await read(branch, original!.spill.path)).success).toBe(false);
  expect((await read(id, copy!.spill.path)).success).toBe(false);
  let bytes = '', offset = 0;
  for (;;) {
    const text = await read(branch, copy!.spill.path, offset);
    expect(text.success).toBe(true);
    const page = text.output as { content: string; next_offset: number; eof: boolean };
    bytes += page.content;
    if (page.eof) break;
    expect(page.next_offset).toBeGreaterThan(offset);
    offset = page.next_offset;
  }
  expect(bytes).toBe(before.tool_output_json);
  expect(receipt()).toEqual(before);
  db.run('UPDATE chat_v2_blocks SET ended_at = ? WHERE id = ?', [Date.now() - 25 * 3600_000, before.id]);
  expect(await replayBoth(branch)).toEqual([{ requiresReread: true }]);
  expect(await replayBoth(id)).toEqual([original]);
});

it('does not treat shell previews, protected sources or tool-supplied locators as branch copy authority', async () => {
  const source = { result: 'x'.repeat(40_000) };
  const result = await run('catalog', source);
  const view = result.output as { spill: { path: string } };
  const read = vi.fn(host.ctx.runtimeRoots.restoreToolOutput!);
  const restore = createToolOutputReplay('branch', { restoreToolOutput: read });
  const block: MessageBlock = { id: 'blk_original', messageId: 'msg_test', status: 'success', type: 'mcp_tool',
    toolName: 'catalog', toolOutput: source, endedAt: Date.now() };
  const replay = { llmContent: encodeToolBlockReplay(null, null, view), toolCallId: 'call', roundText: null,
    copiedToolOutput: JSON.stringify(source) };
  const project = async (row: MessageBlock, data: HistoryReplay = replay) => {
    const message = buildToolRoundMessages(null, data, row, null)[1];
    await restore(message, row, data);
    return message;
  };
  for (const name of ['builtin-resource_read', 'memory_read', 'local_shell_execute', 'workspace_file_read',
    'browser_screenshot', 'builtin-browser_capture_region']) {
    const message = await project({ ...block, toolName: name, status: 'error', error: 'Output: ' + JSON.stringify(view.spill) });
    expect(message.content).toEqual('{"requiresReread":true}');
    expect(JSON.stringify(message.tool_result)).not.toContain(view.spill.path);
  }
  const captured = { ...source, host_facts: { latestScreenshot: { width: 120, path: 'captures/shot.png' } } };
  const protectedBlock = { ...block, toolName: 'builtin-subagent_call', toolOutput: captured };
  for (const copiedToolOutput of [undefined, JSON.stringify(captured)]) {
    const projected = await project(protectedBlock, { ...replay, copiedToolOutput });
    expect(projected.tool_result?.data_json).toEqual({ requiresReread: true });
  }
  const legacy = await project({ ...block, toolOutput: view }, { ...replay, llmContent: null });
  expect(legacy.tool_result?.data_json).toEqual({ requiresReread: true });
  expect(read).not.toHaveBeenCalled();
  const large = await project(block, { ...replay, copiedToolOutput: 'x'.repeat(8 * 1024 * 1024 + 1) });
  expect(large.tool_result?.data_json).toEqual({ requiresReread: true });
  expect(read).not.toHaveBeenCalled();
  for (let i = 0; i < 5; i++) {
    const item = await project({ ...block, id: 'blk_' + i });
    if (i === 4) expect(item.tool_result?.data_json).toEqual({ requiresReread: true });
    else expect(item.tool_result?.data_json).toMatchObject({ truncated: true, spill: { root_id: 'temp' } });
  }
  expect(read).toHaveBeenCalledTimes(4);
});

it('bounds verification per history, including failed probes and the raw binary stream', async () => {
  const probe = vi.fn(async () => null);
  const block: MessageBlock = { id: 'blk_test', messageId: 'msg_test', type: 'mcp_tool',
    status: 'success', toolName: 'local_shell_execute', toolOutput: {} };
  const check = async (bytes: number, parts: number, raw: boolean, count: number) => {
    const restore = createToolOutputReplay(sessionId, { restoreToolOutput: probe });
    const stored = { bytes, parts };
    const view = { stdout_spill: { root_id: 'temp', ...stored, ...(raw && { raw: stored }) } };
    const replay = { llmContent: encodeToolBlockReplay(null, 'round', view), toolCallId: 'call', roundText: null };
    for (let i = 0; i <= count; i++) {
      const message = buildToolRoundMessages(null, replay, block, null)[1];
      await restore(message, block, replay);
      expect(message.tool_result?.data_json).toEqual(i < count ? { requiresReread: true }
        : { requiresReread: true, reason: expect.stringContaining('limit') });
    }
    expect(probe).toHaveBeenCalledTimes(count);
    probe.mockClear();
  };
  await check(1, 1, false, 16);
  await check(8 * 1024 * 1024, 1, true, 4);
  await check(64 * 1024 * 1024 + 1, 9, false, 0);
});

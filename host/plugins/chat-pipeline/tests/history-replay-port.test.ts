import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolResultInfo } from '../../chat/api.ts';
import type { BlockReplayData, PipelineHistoryStore, PersistenceBlock } from '../api.ts';
import { createPipelineHost } from './chat-host.ts';

let host: Awaited<ReturnType<typeof createPipelineHost>>;
const messages = new Map<string, ChatMessage>();
const blocks = new Map<string, PersistenceBlock[]>();
const replay = new Map<string, BlockReplayData>();
const owner: PipelineHistoryStore = {
  getSessionMessageIdsWithConn: vi.fn<PipelineHistoryStore['getSessionMessageIdsWithConn']>((_conn, id) => [...messages.values()].filter(m => m.sessionId === id).map(m => m.id)),
  getMessagesByIdsWithConn: vi.fn<PipelineHistoryStore['getMessagesByIdsWithConn']>((_conn, _session, ids) => ids.map(id => structuredClone(messages.get(id)!))),
  getHistoryBlocksWithReplayWithConn: vi.fn<PipelineHistoryStore['getHistoryBlocksWithReplayWithConn']>((_conn, ids) => [new Map(ids.map(id => [id, structuredClone(blocks.get(id) ?? [])])), structuredClone(replay)]),
  getMessageBlocksWithConn: vi.fn((_conn, id) => structuredClone(blocks.get(id) ?? [])),
  getActiveCompactionWithConn: vi.fn<PipelineHistoryStore['getActiveCompactionWithConn']>(() => null),
  getCompactionSummaryMessageIdsWithConn: vi.fn<PipelineHistoryStore['getCompactionSummaryMessageIdsWithConn']>(() => []),
  markAvailableSkillsSnapshotStaleWithConn: vi.fn<PipelineHistoryStore['markAvailableSkillsSnapshotStaleWithConn']>(() => null),
};
beforeAll(async () => { host = await createPipelineHost({ provide: { pendingHistoryStore: owner } }); }, 60_000);
afterAll(async () => { await host?.dispose(); });
let counter = 0;
function turn() {
  const session = `history_port_${++counter}`;
  const ctx = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'next',
    userMessageId: `current_user_${counter}`, assistantMessageId: `current_assistant_${counter}` });
  const loader = host.ctx.chatPipeline.createHistoryLoader(host.ctx.get('pendingHistoryStore') as PipelineHistoryStore);
  return { session, ctx, loader };
}
function content(id: string, text: string, index = 0): PersistenceBlock {
  return { id: `blk_${id}_${index}`, messageId: id, type: 'content', status: 'success', content: text, blockIndex: index };
}
function put(session: string, id: string, role: 'user' | 'assistant', values: PersistenceBlock[], extra: Partial<ChatMessage> = {}) {
  const message: ChatMessage = { id, sessionId: session, role, blockIds: values.map(b => b.id), timestamp: messages.size, ...extra };
  messages.set(id, message); blocks.set(id, values); return message;
}
const data = (value: Partial<BlockReplayData>): BlockReplayData => ({ llmContent: null, toolCallId: null, roundText: null, ...value });

describe('history.rs replay_consistency_tests through L03 production loader (external L04 port)', () => {
  it.each(['', 'The first paper'])('resumes after tool results without repeating their lead-in text (tail: %j)', async tail => {
    const { session, ctx, loader } = turn();
    ctx.options.isContinue = true;
    const id = ctx.assistantMessageId;
    const tool = (index: number, toolName: string, roundText: string | null) => {
      const block = { ...content(id, '', index), type: 'mcp_tool', toolName, toolOutput: { ok: true } };
      replay.set(block.id, data({ toolCallId: `call_${index}`, roundText }));
      return block;
    };
    put(session, ctx.userMessageId, 'user', [content(ctx.userMessageId, 'Research')]);
    put(session, id, 'assistant', [
      content(id, 'Check skills'), tool(1, 'builtin-load_skills', 'Check skills'),
      content(id, 'Search ', 2), content(id, 'papers', 3), tool(4, 'builtin-scholar_search', 'Search papers'),
      tool(5, 'builtin-memory_search', null), ...(tail ? [content(id, tail, 6)] : []),
    ]);

    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory.map(m => [m.role, m.tool_result?.call_id ?? m.content])).toEqual([
      ['user', 'Research'], ['assistant', 'Check skills'], ['tool', 'call_1'],
      ['assistant', 'Search papers'], ['tool', 'call_4'], ['assistant', ''], ['tool', 'call_5'],
      ...(tail ? [['assistant', tail]] : []),
    ]);
  });

  it('resumes from the selected reply with its completed ask_user receipt and original user message', async () => {
    const { session, ctx, loader } = turn();
    ctx.options.isContinue = true;
    const answer = { ...content(ctx.assistantMessageId, '', 0), type: 'ask_user',
      toolName: 'builtin-ask_user', toolOutput: { selected: ['Evening sessions'], reviewVersion: 2, subtitleState: null, mutationApplied: false, enqueued: false, sources: [{ title: 'Schedule', url: 'https://example.org/plan' }] } };
    const pending = { ...content(ctx.assistantMessageId, '', 1), type: 'mcp_tool',
      toolName: 'builtin-group_create', status: 'running' };
    put(session, ctx.userMessageId, 'user', [content(ctx.userMessageId, 'Choose a study plan')]);
    put(session, ctx.assistantMessageId, 'assistant', [{ ...content(ctx.assistantMessageId, 'incomplete thought', 3), type: 'thinking', status: 'error' },
      answer, pending, { ...pending, id: 'lost_receipt', status: 'error', error: 'interrupted during restart' },
      content(ctx.assistantMessageId, 'Partial reply', 2)], {
      _meta: { toolResults: [{ toolName: answer.toolName, blockId: answer.id, success: true, input: {}, output: {},
        reasoningContent: 'incomplete thought' }] },
    });
    put(session, 'later_user', 'user', [content('later_user', 'Unrelated later turn')]);

    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory.filter(message => message.role === 'user').map(message => message.content))
      .toEqual(['Choose a study plan']);
    expect(ctx.chatHistory.filter(message => message.role === 'tool').map(message => message.tool_result?.data_json))
      .toEqual([{ selected: ['Evening sessions'], writeOutcome: 'unchanged', queueOutcome: 'not_added',
        sources: [{ title: 'Schedule', url: 'https://example.org/plan' }] }]);
    expect(JSON.stringify(ctx.chatHistory)).not.toMatch(/incomplete thought|reviewVersion|subtitleState|mutationApplied|enqueued/);
    expect(ctx.chatHistory.at(-1)?.content).toBe('Partial reply');
  });

  it('history_keeps_more_than_four_hundred_short_messages', async () => {
    const { session, ctx, loader } = turn();
    for (let i = 0; i < 450; i++) put(session, `${session}_${i}`, 'user', [content(`${session}_${i}`, `turn ${i}`)]);
    put(session, ctx.userMessageId, 'user', [content(ctx.userMessageId, 'current user')]);
    put(session, ctx.assistantMessageId, 'assistant', [content(ctx.assistantMessageId, 'current assistant')]);
    ctx.options.contextLimit = 1_000_448;
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(450);
    expect(ctx.chatHistory[0]!.content).toContain('turn 0');
    expect(ctx.chatHistory[449]!.content).toContain('turn 449');
    ctx.options.contextLimit = 1;
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(450);
    expect(ctx.chatHistory.some(m => m.content.startsWith('current'))).toBe(false);
  });
  it('history_loader_applies_anchored_microcompact_without_mutating_prefix_between_turns', async () => {
    const { session, ctx, loader } = turn();
    const payload = 'important historical tool output '.repeat(100);
    for (let i = 0; i < 6; i++) {
      put(session, `${session}_u${i}`, 'user', [content(`${session}_u${i}`, `read file ${i}`)]);
      put(session, `${session}_a${i}`, 'assistant', [{ ...content(`${session}_a${i}`, ''),
        type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: 'file.txt' }, toolOutput: { content: payload } }]);
    }
    // Initial load sets anchor at 6 - 3 = 3 eligible turns: oldest 3 compacted, latest 3 verbatim.
    await loader.loadChatHistory(ctx);
    const results = ctx.chatHistory.filter(m => m.role === 'tool');
    expect(results).toHaveLength(6);
    expect(results.slice(0, 3).every(m => m.content.includes('旧工具输出已省略'))).toBe(true);
    expect(results.slice(3).every(m => m.content.includes(payload))).toBe(true);
    expect(host.ctx.chatPipeline.validateToolChain(ctx.chatHistory)).toBe(true);
    const snapshotBeforeTurn7 = ctx.chatHistory.map(m => m.content);

    // Adding turn 7 keeps the microcompact anchor frozen (turn 3 stays verbatim -> byte-identical prefix!).
    put(session, `${session}_u6`, 'user', [content(`${session}_u6`, 'read file 6')]);
    put(session, `${session}_a6`, 'assistant', [{ ...content(`${session}_a6`, ''),
      type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: 'file.txt' }, toolOutput: { content: payload } }]);
    const ctx7 = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'next 7',
      userMessageId: `${session}_cur_u7`, assistantMessageId: `${session}_cur_a7` });
    await loader.loadChatHistory(ctx7);
    expect(ctx7.chatHistory.slice(0, snapshotBeforeTurn7.length).map(m => m.content)).toEqual(snapshotBeforeTurn7);
    const results7 = ctx7.chatHistory.filter(m => m.role === 'tool');
    expect(results7).toHaveLength(7);
    expect(results7[3]!.content).toContain(payload);
  });
  it('replay_restores_multimodal_part_structure_byte_identically_from_skeleton_sidecar', async () => {
    const { session, ctx, loader } = turn();
    const { encodeUserReplayLlmContent, MULTIMODAL_REPLAY_PREFIX } = await import('../src/replay-persistence.ts');
    const liveCtx = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: '看这两张图' });
    liveCtx.compiledCurrentUserMessage = {
      role: 'user',
      content: '<user_query>\n看这两张图\n</user_query>\n\n<injected_context>\n图1说明\n</injected_context>',
      multimodal_content: [
        { type: 'text', text: '<user_query>\n看这两张图\n</user_query>' },
        { type: 'text', text: '<injected_context>' },
        { type: 'text', text: '图1说明' },
        { type: 'image_url', mediaType: 'image/png', base64: 'AAA=' },
        { type: 'text', text: '</injected_context>' },
      ],
    };
    const encoded = encodeUserReplayLlmContent(liveCtx)!;
    expect(encoded.startsWith(MULTIMODAL_REPLAY_PREFIX)).toBe(true);
    expect(encoded).not.toContain('AAA=');

    const userBlock = content(`${session}_mm_u`, '看这两张图');
    put(session, userBlock.messageId, 'user', [userBlock], {
      attachments: [
        { id: 'img_1', name: 'a.png', type: 'image', mimeType: 'image/png', size: 3, status: 'ready', previewUrl: 'data:image/png;base64,AAA=' },
      ],
    });
    replay.set(userBlock.id, data({ llmContent: encoded }));
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(1);
    expect(ctx.chatHistory[0]!.image_base64).toBeNull();
    expect(ctx.chatHistory[0]!.multimodal_content).toEqual(liveCtx.compiledCurrentUserMessage.multimodal_content);
  });
  it('replay_uses_sidecar_columns_and_matches_live_bytes', async () => {
    const { session, ctx, loader } = turn();
    const user = content(`${session}_u`, '帮我读一下笔记');
    put(session, user.messageId, 'user', [user]);
    const wrapped = '<user_query>\n帮我读一下笔记\n</user_query>\n\n<injected_context>\n<runtime_facts>\n当前日期: 2026-08-23\n</runtime_facts>\n</injected_context>';
    replay.set(user.id, data({ llmContent: wrapped }));
    const reasoning = { type: 'reasoning', id: 'rs_live_1' };
    const result: ToolResultInfo = { toolCallId: 'call_live_123', blockId: 'blk_hist_tool', toolName: 'builtin-note_read',
      input: { id: 'n1' }, output: { ok: true, text: '笔记内容' }, success: true, durationMs: 5,
      reasoningContent: '先读笔记再回答', thoughtSignature: 'sig-live-1' };
    const aid = `${session}_a`;
    put(session, aid, 'assistant', [
      { ...content(aid, '先读笔记再回答'), type: 'thinking' },
      { ...content(aid, '', 1), id: result.blockId!, type: 'mcp_tool', toolName: result.toolName,
        toolInput: result.input, toolOutput: result.output }, content(aid, '笔记里说……', 2),
    ], { _meta: { toolResults: [result], responseReasoningItems: { call_live_123: reasoning } } });
    replay.set(result.blockId!, data({ toolCallId: 'call_live_123', roundText: '我先读一下笔记。' }));
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(4);
    expect(ctx.chatHistory[0]).toMatchObject({ role: 'user', content: wrapped });
    const live = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'next' });
    live.toolResults = [result]; live.roundTextByToolCallId.set('call_live_123', '我先读一下笔记。');
    live.responseReasoningByToolCallId.set('call_live_123', reasoning);
    const pair = live.allToolResultsToMessages();
    expect(pair).toHaveLength(2);
    for (const key of ['role', 'content', 'thinking_content', 'thought_signature', 'metadata', 'tool_call'] as const) {
      expect(ctx.chatHistory[1]![key]).toEqual(pair[0]![key]);
    }
    expect(ctx.chatHistory[1]!.tool_call!.id).toBe('call_live_123');
    expect(ctx.chatHistory[2]!.role).toBe(pair[1]!.role);
    expect(ctx.chatHistory[2]!.content).toBe(pair[1]!.content);
    expect(ctx.chatHistory[2]!.tool_result!.call_id).toBe(pair[1]!.tool_result!.call_id);
    expect(ctx.chatHistory[3]).toMatchObject({ role: 'assistant', content: '笔记里说……' });
  });
  it('replay_attaches_final_reasoning_item_to_plain_assistant_message', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '随便聊聊')]);
    const item = { type: 'reasoning', id: 'rs_final_1', encrypted_content: 'enc-final-state' };
    put(session, `${session}_a`, 'assistant', [content(`${session}_a`, '这是纯文本回答。')],
      { _meta: { responseReasoningItems: { __final_assistant__: item } } });
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(2);
    expect(ctx.chatHistory[1]).toMatchObject({ role: 'assistant', content: '这是纯文本回答。',
      metadata: { openai_responses_reasoning_item: item } });
    expect(ctx.chatHistory[1]!.tool_call).toBeNull();
  });
  it('replay_falls_back_to_legacy_rebuild_without_sidecar_data', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '原始问题')]);
    const aid = `${session}_a`;
    put(session, aid, 'assistant', [{ ...content(aid, ''), id: 'blk_fb_tool', type: 'mcp_tool',
      toolName: 'builtin-note_read', toolInput: { id: 'n2' }, toolOutput: { ok: true } }, content(aid, '回答', 1)]);
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(4);
    expect(ctx.chatHistory[0]!.content).toBe('原始问题');
    expect(ctx.chatHistory[1]!.tool_call!.id).toBe('tc_fb_tool');
    expect(ctx.chatHistory[1]!.content).toBe('');
    expect(ctx.chatHistory[2]!.tool_result!.call_id).toBe('tc_fb_tool');
  });
  it('replay_filters_blocks_to_active_variant', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '多模型对比')]);
    const aid = `${session}_a`, a = content(aid, 'A 变体回答'), b = content(aid, 'B 变体回答', 1);
    put(session, aid, 'assistant', [a, b], { activeVariantId: 'var_2', variants: [
      { id: 'var_1', modelId: 'model-var_1', status: 'success', blockIds: [a.id], createdAt: 0 },
      { id: 'var_2', modelId: 'model-var_2', status: 'success', blockIds: [b.id], createdAt: 0 },
    ] });
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(2);
    expect(ctx.chatHistory[1]!.content).toBe('B 变体回答');
  });
  it('replay_attaches_web_search_items_from_meta', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '今天有什么新闻')]);
    const item = { type: 'web_search_call', id: 'ws_live_1', status: 'completed',
      search_results: [{ url: 'https://a.example.com', title: 'A' }] };
    put(session, `${session}_a`, 'assistant', [content(`${session}_a`, '根据搜索结果……')],
      { _meta: { openai_responses_web_search_items: [item] } });
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(2);
    expect(ctx.chatHistory[1]).toMatchObject({ role: 'assistant', metadata: { openai_responses_web_search_items: [item] } });
    expect(ctx.chatHistory[0]!.metadata ?? {}).not.toHaveProperty('openai_responses_web_search_items');
  });
  it('replay_restores_workspace_injection_before_turn_user', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '开始任务')]);
    const aid = `${session}_a`;
    put(session, aid, 'assistant', [{ ...content(aid, '[来自工作区] 主代理插话：优先处理 A'),
      type: 'workspace_injection', toolOutput: { workspace_id: 'ws_1', message_count: 1 } }, content(aid, '收到，先处理 A', 1)]);
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory).toHaveLength(3);
    expect(ctx.chatHistory[0]).toMatchObject({ role: 'user', content: '[来自工作区] 主代理插话：优先处理 A',
      metadata: { workspace_injection: true, workspace_id: 'ws_1' } });
    expect(ctx.chatHistory[1]).toMatchObject({ role: 'user', content: '开始任务' });
    expect(ctx.chatHistory[2]).toMatchObject({ role: 'assistant', content: '收到，先处理 A' });
  });

  it('replay_aligns_anchored_workspace_injection_order_with_live_tool_loop_and_idle_tail', async () => {
    const { session, ctx, loader } = turn();
    put(session, `${session}_u`, 'user', [content(`${session}_u`, '执行任务')]);
    const aid = `${session}_a`;
    put(session, aid, 'assistant', [
      { ...content(aid, '', 0), id: 'blk_ws_tool_1', type: 'mcp_tool', toolName: 'builtin-echo',
        toolInput: { step: 1 }, toolOutput: { ok: 1 } },
      { ...content(aid, '[工作区消息]\nmid-loop after call_1', 1), type: 'workspace_injection',
        toolOutput: { workspace_id: 'ws_live', message_count: 1, afterToolCallId: 'call_ws_1' } },
      { ...content(aid, '', 2), id: 'blk_ws_tool_2', type: 'mcp_tool', toolName: 'builtin-echo',
        toolInput: { step: 2 }, toolOutput: { ok: 2 } },
      content(aid, '全部完成', 3),
    ]);
    replay.set('blk_ws_tool_1', data({ toolCallId: 'call_ws_1' }));
    replay.set('blk_ws_tool_2', data({ toolCallId: 'call_ws_2' }));

    await loader.loadChatHistory(ctx);
    // Exact live Round 2+ order: user -> call_1 -> result_1 -> workspace_injection -> call_2 -> result_2 -> assistant
    expect(ctx.chatHistory.map(m => [m.role, m.tool_call?.id ?? m.tool_result?.call_id ?? m.content])).toEqual([
      ['user', '执行任务'],
      ['assistant', 'call_ws_1'],
      ['tool', 'call_ws_1'],
      ['user', '[工作区消息]\nmid-loop after call_1'],
      ['assistant', 'call_ws_2'],
      ['tool', 'call_ws_2'],
      ['assistant', '全部完成'],
    ]);

    // Idle injection persisted with afterToolCallId: null replays right after turn user (matching live continuation).
    const idle = turn();
    put(idle.session, `${idle.session}_u`, 'user', [content(`${idle.session}_u`, 'idle prompt')]);
    put(idle.session, `${idle.session}_a`, 'assistant', [
      { ...content(`${idle.session}_a`, '[工作区消息]\nidle update', 0), type: 'workspace_injection',
        toolOutput: { workspace_id: 'ws_idle', message_count: 1, afterToolCallId: null } },
      content(`${idle.session}_a`, 'idle reply', 1),
    ]);
    await idle.loader.loadChatHistory(idle.ctx);
    expect(idle.ctx.chatHistory.map(m => [m.role, m.content])).toEqual([
      ['user', 'idle prompt'],
      ['user', '[工作区消息]\nidle update'],
      ['assistant', 'idle reply'],
    ]);
  });

  it('persists_microcompact_anchors_across_fresh_history_loader_instances_for_same_session', async () => {
    const { session, ctx } = turn();
    const payload = 'important historical tool output '.repeat(100);
    for (let i = 0; i < 5; i++) {
      put(session, `${session}_u${i}`, 'user', [content(`${session}_u${i}`, `turn ${i}`)]);
      put(session, `${session}_a${i}`, 'assistant', [{ ...content(`${session}_a${i}`, ''),
        type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: `f${i}.txt` }, toolOutput: { content: payload } }]);
    }
    // Turn 5 loader (fresh instance from PipelineService): 5 - 3 = 2 eligible turns compacted.
    const loaderTurn5 = host.ctx.chatPipeline.createHistoryLoader(host.ctx.get('pendingHistoryStore') as PipelineHistoryStore);
    await loaderTurn5.loadChatHistory(ctx);
    const turn5Prefix = ctx.chatHistory.map(m => m.content);
    const turn5Tools = ctx.chatHistory.filter(m => m.role === 'tool');
    expect(turn5Tools.slice(0, 2).every(m => m.content.includes('旧工具输出已省略'))).toBe(true);
    expect(turn5Tools.slice(2).every(m => m.content.includes(payload))).toBe(true);

    // Turn 6 loader (brand-new instance from PipelineService): must share Turn 5's anchor -> byte-identical prefix!
    put(session, `${session}_u5`, 'user', [content(`${session}_u5`, 'turn 5')]);
    put(session, `${session}_a5`, 'assistant', [{ ...content(`${session}_a5`, ''),
      type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: 'f5.txt' }, toolOutput: { content: payload } }]);
    const ctx6 = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'turn 6',
      userMessageId: `${session}_cur_u6`, assistantMessageId: `${session}_cur_a6` });
    const loaderTurn6 = host.ctx.chatPipeline.createHistoryLoader(host.ctx.get('pendingHistoryStore') as PipelineHistoryStore);
    await loaderTurn6.loadChatHistory(ctx6);
    expect(ctx6.chatHistory.slice(0, turn5Prefix.length).map(m => m.content)).toEqual(turn5Prefix);
    expect(ctx6.chatHistory.filter(m => m.role === 'tool')[2]!.content).toContain(payload);
  });

  it('cold_restart_hydrates_and_persists_microcompact_anchor_from_sqlite_across_turns_1_to_10', async () => {
    const { PipelineHistoryLoader } = await import('../src/history-loader.ts');
    const session = `history_cold_restart_${++counter}`;
    host.ctx.chatSession.createSession({
      id: session,
      mode: 'chat',
      titleLocked: false,
      persistStatus: 'active',
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
    });
    const payload = 'cold restart tool output payload '.repeat(100);
    // Simulate Turns 1..10 already in history (10 user turns -> batchEligible = 7).
    for (let i = 0; i < 10; i++) {
      put(session, `${session}_u${i}`, 'user', [content(`${session}_u${i}`, `turn ${i}`)]);
      put(session, `${session}_a${i}`, 'assistant', [{ ...content(`${session}_a${i}`, ''),
        type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: `f${i}.txt` }, toolOutput: { content: payload } }]);
    }
    const sqliteBackedStore: PipelineHistoryStore = {
      ...owner,
      getMicrocompactAnchor: (sessionId) => {
        const anchor = host.ctx.chatSession.getMicrocompactAnchor(sessionId);
        return anchor === null ? null : { lineage: anchor.lineage, eligible_user_turns: anchor.eligibleUserTurns };
      },
      setMicrocompactAnchor: (sessionId, anchor) => {
        host.ctx.chatSession.setMicrocompactAnchor(sessionId, {
          lineage: anchor.lineage,
          eligibleUserTurns: anchor.eligible_user_turns,
        });
      },
    };
    const cacheBeforeRestart = new Map<string, { lineage: string | null; eligible_user_turns: number }>();
    const makeLoader = (anchors: Map<string, { lineage: string | null; eligible_user_turns: number }>) =>
      new PipelineHistoryLoader(sqliteBackedStore, {
        getConnection: () => host.ctx.chatSession.database.getConnSafe(),
        getVfsConnection: () => null,
        resolveSnapshots: async () => new Map(),
        extractDocument: async () => '',
        logger: host.ctx.logger,
        microcompactAnchors: anchors,
      });

    // Turn 11 before restart: freezes anchor at eligible_user_turns = 7 and persists to SQLite.
    const ctx11 = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'turn 11',
      userMessageId: `${session}_cur_u11`, assistantMessageId: `${session}_cur_a11` });
    await makeLoader(cacheBeforeRestart).loadChatHistory(ctx11);
    const turn11Prefix = ctx11.chatHistory.map(m => m.content);
    expect(host.ctx.chatSession.getMicrocompactAnchor(session)).toEqual({ lineage: null, eligibleUserTurns: 7 });

    // Simulate cold app restart: clear in-memory Map completely and append Turn 11 to history.
    cacheBeforeRestart.clear();
    const freshCacheAfterRestart = new Map<string, { lineage: string | null; eligible_user_turns: number }>();
    put(session, `${session}_u10`, 'user', [content(`${session}_u10`, 'turn 10')]);
    put(session, `${session}_a10`, 'assistant', [{ ...content(`${session}_a10`, ''),
      type: 'mcp_tool', toolName: 'builtin-workspace_read_file', toolInput: { path: 'f10.txt' }, toolOutput: { content: payload } }]);

    // Turn 12 after cold restart: hydrates anchor (7) from SQLite instead of recomputing 8 -> byte-identical prefix!
    const ctx12 = host.ctx.chatPipeline.createPipelineContext({ sessionId: session, content: 'turn 12',
      userMessageId: `${session}_cur_u12`, assistantMessageId: `${session}_cur_a12` });
    await makeLoader(freshCacheAfterRestart).loadChatHistory(ctx12);
    expect(freshCacheAfterRestart.get(session)).toEqual({ lineage: null, eligible_user_turns: 7 });
    expect(ctx12.chatHistory.slice(0, turn11Prefix.length).map(m => m.content)).toEqual(turn11Prefix);
    const toolsAfterRestart = ctx12.chatHistory.filter(m => m.role === 'tool');
    expect(toolsAfterRestart).toHaveLength(11);
    expect(toolsAfterRestart.slice(0, 7).every(m => m.content.includes('旧工具输出已省略'))).toBe(true);
    expect(toolsAfterRestart.slice(7).every(m => m.content.includes(payload))).toBe(true);
  });

  it('lightweight_compaction_view_preserves_boundaries_and_fallbacks: actual loader filters artifacts before tail slicing', async () => {
    const { session, ctx, loader } = turn();
    const head = `${session}_head`, tail = `${session}_tail`, summary = `${session}_summary`;
    put(session, head, 'user', [content(head, 'old')]);
    put(session, tail, 'user', [content(tail, 'kept')]);
    put(session, summary, 'assistant', [{ ...content(summary, 'summary text'), type: 'compaction_summary' }]);
    const record = { id: 'cmp_test', summaryMessageId: summary, tailStartMessageId: tail, rangeEndMessageId: null };
    vi.mocked(owner.getCompactionSummaryMessageIdsWithConn).mockReturnValue([summary]);
    vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue(record);
    try {
      await loader.loadChatHistory(ctx);
      expect(ctx.chatHistory).toHaveLength(2);
      expect(ctx.chatHistory[0]!.content).toContain('<compacted_context>');
      expect(ctx.chatHistory[0]!.content).toContain('summary text');
      expect(ctx.chatHistory[1]!.content).toBe('kept');
      vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue({ ...record, tailStartMessageId: summary, rangeEndMessageId: tail });
      await loader.loadChatHistory(ctx); expect(ctx.chatHistory).toHaveLength(1);
      blocks.get(summary)![0]!.content = '  \n';
      await loader.loadChatHistory(ctx); expect(ctx.chatHistory.map(m => m.content)).toEqual(['old', 'kept']);
      blocks.get(summary)![0]!.content = 'summary text';
      vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue({ ...record, tailStartMessageId: 'missing' });
      await loader.loadChatHistory(ctx); expect(ctx.chatHistory.map(m => m.content)).toEqual(['old', 'kept']);
      vi.mocked(owner.getActiveCompactionWithConn).mockImplementationOnce(() => { throw new Error('read compaction failed'); });
      await loader.loadChatHistory(ctx); expect(ctx.chatHistory.map(m => m.content)).toEqual(['old', 'kept']);
    } finally {
      vi.mocked(owner.getCompactionSummaryMessageIdsWithConn).mockReturnValue([]);
      vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue(null);
    }
  });

  it('replay keeps attachment-only and reasoning-only messages, current canonical artifacts, and digest signals', async () => {
    const { session, ctx, loader } = turn();
    const uid = `${session}_u`, aid = `${session}_a`;
    put(session, uid, 'user', [], { attachments: [
      { id: 'image', name: 'a.png', type: 'image', mimeType: 'image/png', size: 2, status: 'ready', previewUrl: 'data:image/png;base64,eA==,ignored' },
      { id: 'doc', name: 'a.txt', type: 'document', mimeType: 'text/plain', size: 2, status: 'ready', previewUrl: 'data:text/plain;base64,5paH5pys' },
    ] });
    put(session, aid, 'assistant', [{ ...content(aid, 'reasoning only'), type: 'thinking' }], {
      _meta: { skillInjectionAnchors: { turnSkillIds: ['missing', 'edited', 'ok'], beforeTurnUser: true,
        skillContentDigests: { edited: host.ctx.chatPipeline.skillBodyDigest('edited', 'old') } } },
    });
    ctx.options.skillContents = { edited: 'new', ok: 'stable' };
    const warn = vi.spyOn(host.ctx.logger, 'warn');
    vi.mocked(owner.markAvailableSkillsSnapshotStaleWithConn).mockClear();
    await loader.loadChatHistory(ctx);
    expect(ctx.chatHistory.some(m => m.content.includes('<skill_instructions id="ok">'))).toBe(true);
    const user = ctx.chatHistory.find(m => m.content === '[用户发送了附件]')!;
    expect(user.image_base64).toEqual(['eA==']);
    expect(user.doc_attachments?.[0]?.text_content).toBe('文本');
    expect(ctx.chatHistory.at(-1)).toMatchObject({ role: 'assistant', content: '', thinking_content: 'reasoning only' });
    expect(owner.markAvailableSkillsSnapshotStaleWithConn).toHaveBeenCalledExactlyOnceWith(expect.anything(), session);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("anchored skill 'missing' has no content"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("anchored skill 'edited' content digest mismatch"));
    warn.mockRestore();
  });

  it('does not re-insert an LRU-evicted session into persistedAnchors after async setMicrocompactAnchor resolves', async () => {
    const { PipelineHistoryLoader } = await import('../src/history-loader.ts');
    const sessA = 'history_microcompact_race_a';
    const sessB = 'history_microcompact_race_b';
    for (const s of [sessA, sessB]) {
      put(s, `${s}_u0`, 'user', [content(`${s}_u0`, 'hi')]);
    }
    let releasePersistA!: () => void;
    const persistAStarted = new Promise<void>(resolve => {
      releasePersistA = resolve;
    });
    let allowPersistAComplete!: () => void;
    const persistAGate = new Promise<void>(resolve => {
      allowPersistAComplete = resolve;
    });
    let persistACalls = 0;
    const asyncStore: PipelineHistoryStore = {
      ...owner,
      getMicrocompactAnchor: () => null,
      setMicrocompactAnchor: async (sessionId) => {
        if (sessionId === sessA) {
          persistACalls += 1;
          if (persistACalls === 1) {
            releasePersistA();
            await persistAGate;
          }
        }
      },
    };
    const sharedAnchors = new Map<string, { lineage: string | null; eligible_user_turns: number }>();
    const loader = new PipelineHistoryLoader(asyncStore, {
      getConnection: () => host.ctx.chatSession.database.getConnSafe(),
      getVfsConnection: () => null,
      resolveSnapshots: async () => new Map(),
      extractDocument: async () => '',
      logger: host.ctx.logger,
      microcompactAnchors: sharedAnchors,
      maxMicrocompactAnchors: 1,
    });

    const ctxA1 = host.ctx.chatPipeline.createPipelineContext({
      sessionId: sessA, content: 'a1', userMessageId: `${sessA}_cur_u1`, assistantMessageId: `${sessA}_cur_a1`,
    });
    const loadA1 = loader.loadChatHistory(ctxA1);
    await persistAStarted;

    // While sessA's persist is in-flight, sessB loads and evicts sessA (maxMicrocompactAnchors=1).
    const ctxB1 = host.ctx.chatPipeline.createPipelineContext({
      sessionId: sessB, content: 'b1', userMessageId: `${sessB}_cur_u1`, assistantMessageId: `${sessB}_cur_a1`,
    });
    await loader.loadChatHistory(ctxB1);
    expect(sharedAnchors.has(sessA)).toBe(false);
    expect(sharedAnchors.has(sessB)).toBe(true);

    // Let sessA's stale persist finish: it must NOT re-insert sessA into persistedMap as an orphan.
    allowPersistAComplete();
    await loadA1;
    expect(sharedAnchors.has(sessA)).toBe(false);

    // Reloading sessA (with DB still returning null) must see persisted===null and persist again.
    const ctxA2 = host.ctx.chatPipeline.createPipelineContext({
      sessionId: sessA, content: 'a2', userMessageId: `${sessA}_cur_u2`, assistantMessageId: `${sessA}_cur_a2`,
    });
    await loader.loadChatHistory(ctxA2);
    expect(persistACalls).toBe(2);
  });
});

it('removes stale queries and publication bodies in both loaders while preserving pairing and stored blocks', async () => {
  const { session, ctx, loader } = turn();
  const id = session + '_private';
  const values = ['builtin-resource_read', 'builtin-unified_search', 'builtin-study_evidence', 'builtin-study_publish']
    .map((toolName, i) => ({ ...content(id, '', i), type: 'mcp_tool', toolName,
      toolInput: { query: 'retired-query', content: 'retired-proposal' }, toolOutput: { preview: 'retired-text' } }));
  put(session, id, 'assistant', values);
  await loader.loadChatHistory(ctx);
  for (const messages of [ctx.chatHistory, await loader.loadVariantChatHistory(session, null)]) {
    expect(messages.filter(message => message.tool_result)).toHaveLength(values.length);
    expect(JSON.stringify(messages)).not.toContain('retired-');
    for (const message of messages) if (message.tool_call) expect(message.tool_call.args_json).toEqual({});
  }
  expect(JSON.stringify(blocks.get(id))).toContain('retired-proposal');
});

it('hides pre-upgrade summaries of protected tools but keeps the unsummarized tail', async () => {
  const { session, ctx, loader } = turn();
  const head = session + '_head', tail = session + '_tail', summary = session + '_summary';
  put(session, head, 'assistant', [{ ...content(head, ''), type: 'rag', toolName: 'rag_search' }]);
  put(session, tail, 'user', [content(tail, 'follow-up question')]);
  put(session, summary, 'assistant', [{ ...content(summary, 'retired result'), type: 'compaction_summary' }]);
  vi.mocked(owner.getCompactionSummaryMessageIdsWithConn).mockReturnValue([summary]);
  vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue({
    id: 'old', summaryMessageId: summary, tailStartMessageId: tail, rangeEndMessageId: tail,
  });
  try {
    await loader.loadChatHistory(ctx);
    for (const messages of [ctx.chatHistory, await loader.loadVariantChatHistory(session, null)]) {
      expect(JSON.stringify(messages)).not.toContain('retired result');
      expect(messages.at(-1)?.content).toBe('follow-up question');
    }
  } finally {
    vi.mocked(owner.getCompactionSummaryMessageIdsWithConn).mockReturnValue([]);
    vi.mocked(owner.getActiveCompactionWithConn).mockReturnValue(null);
  }
});

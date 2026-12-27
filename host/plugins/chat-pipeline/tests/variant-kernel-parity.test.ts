/**
 * Targeted parity tests for the unified chat-pipeline execution kernel (`turn-kernel.ts`
 * + `streaming-adapter-core.ts`), verifying multi-variant drift closure and shared helpers.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ChatV2Error, variantRetryResult, type ChatV2Emitter, type SharedContext, type TokenUsage, type ToolResultInfo,
  type Variant, type VariantMeta,
} from '../../chat/api.ts';
import {
  type ApiConfig, type LLMManager, type LlmModel2Streaming, type LlmOcrModels,
  type LlmStreamEvents, type LlmStreamHooks, type LlmStreamTerminal,
} from '../../llm/api.ts';
import type { SendContextRef } from '../../../../contracts/ipc/generated/_shared.ts';
import { ChatV2StreamingAdapter, type StreamEventSink } from '../src/llm-adapter.ts';
import { VariantStreamContext, VariantStreamingAdapter } from '../src/variant-adapter.ts';
import { serializedCharLen, withToolResultBudget } from '../../../kernel/agent-api.ts';
import { createPipelineHost } from './chat-host.ts';
import { createCompactionSession, seedMessage } from './compaction-fixture.ts';
import { resolveExecutionOwnerStore } from '../src/execution-runtime.ts';
import { updateVariantAfterRetry } from '../src/variant-run-persist.ts';
import { runVariant } from '../src/variant-run-single.ts';
import type { VariantDependencies, VariantExecution } from '../src/variant-run-ports.ts';
import type { PersistenceBlock } from '../src/persistence-port.ts';
import type { LegacyChatMessage } from '../src/microcompact.ts';
import {
  applyProgressiveSkillDisclosure, executeStreamWithRetry, resolveVisionQualityForRefs,
} from '../src/turn-kernel.ts';
import { resolveVisionQuality, ToolLoop, type RoundUsageRecord, type ToolLoopDependencies } from '../src/tool-loop.ts';
import { ToolRounds, type ToolExecutionPorts } from '../src/tool-round.ts';
import { PlanGateManager } from '../src/authority-mode.ts';
import { bindStreamingSink } from '../src/stream-sink.ts';
import { StreamActivity } from '../src/stream-watchdog.ts';
import { PipelineContext } from '../src/pipeline-context.ts';
import type { CompactionOutcome } from '../src/compaction-outcome.ts';
import { zero } from '../src/token-usage.ts';

const quietLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function makeConfig(id = 'cfg-test', model = 'model-test'): ApiConfig {
  return {
    id, name: model, apiKey: '', authMode: 'none', baseUrl: 'http://127.0.0.1:1/v1', model,
    apiProtocol: 'openai_responses', modelAdapter: 'general', supportsTools: true,
    enabled: true, isMultimodal: false, isReasoning: true, isEmbedding: false, isReranker: false,
  } as unknown as ApiConfig;
}

function inputOverflow(): LlmStreamTerminal {
  return { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Context window exceeded',
    details: { budget: { stage: 'input_guard' } } } };
}

function unavailable(): LlmStreamTerminal {
  return { kind: 'error', error: { code: 'SERVER_ERROR', status: 503, message: 'upstream failed with status: 503' } };
}

function answer(content: string): LlmStreamTerminal {
  return { kind: 'ok', value: { assistant_message: content, cancelled: false, raw_response: null, chain_of_thought_details: null } };
}

function createVariantExecution(variantId = 'var_1', messageId = 'msg_1'): {
  exec: VariantExecution;
  emitted: Array<{ kind: string; type?: string; blockId?: string; payload?: unknown; result?: unknown; variantId?: string | null }>;
  compactionCompleted: Array<[number, number]>;
  compactionFailed: string[];
} {
  const controller = new AbortController();
  const emitted: Array<{ kind: string; type?: string; blockId?: string; payload?: unknown; result?: unknown; variantId?: string | null }> = [];
  const compactionCompleted: Array<[number, number]> = [];
  const compactionFailed: string[] = [];
  let configId: string | null = 'cfg-test';
  let meta: VariantMeta | null = null;
  let status = 'pending';
  let errorText: string | null = null;
  let contentBlockId: string | null = null;
  let thinkingBlockId: string | null = null;
  let content = '';
  let reasoning = '';
  let usage: TokenUsage = zero();
  let toolCalls: { id: string; name: string; arguments: unknown }[] = [];
  const toolResults: ToolResultInfo[] = [];
  const blocks: PersistenceBlock[] = [];
  let rounds = 0;

  const emitter = {
    sessionId: () => 'sess_1',
    tryWindow: () => null,
    emitStart: (type: string, _msgId: string, blockId: string, payload: unknown, vid?: string | null) => {
      emitted.push({ kind: 'start', type, blockId, payload, variantId: vid ?? null });
    },
    emitStartWithMeta: (type: string, _msgId: string, blockId: string, payload: unknown, vid?: string | null) => {
      emitted.push({ kind: 'start', type, blockId, payload, variantId: vid ?? null });
    },
    emitChunk: (type: string, blockId: string, chunk: string) => {
      emitted.push({ kind: 'chunk', type, blockId, payload: chunk });
    },
    emitChunkWithMeta: (type: string, blockId: string, chunk: string) => {
      emitted.push({ kind: 'chunk', type, blockId, payload: chunk });
    },
    emitEnd: (type: string, blockId: string, result: unknown) => {
      emitted.push({ kind: 'end', type, blockId, result });
    },
    emitEndWithMeta: (type: string, blockId: string, result: unknown) => {
      emitted.push({ kind: 'end', type, blockId, result });
    },
    emitError: (type: string, blockId: string, err: string) => {
      emitted.push({ kind: 'error', type, blockId, result: err });
    },
    emitErrorWithMeta: (type: string, blockId: string, err: string) => {
      emitted.push({ kind: 'error', type, blockId, result: err });
    },
    emitToolCallPreparingStart: (_msgId: string, toolCallId: string, toolName: string, blockId: string) => {
      emitted.push({ kind: 'preparing', blockId, payload: { toolCallId, toolName } });
    },
    emitToolCallPreparingWithMeta: (_msgId: string, toolCallId: string, toolName: string, blockId: string, vid?: string | null) => {
      emitted.push({ kind: 'preparing', blockId, payload: { toolCallId, toolName }, variantId: vid ?? null });
    },
    emitSkillInjectionAudit: vi.fn(),
    emitStreamReconnect: vi.fn(),
    emitCompactionCompleted: (before: number, after: number) => { compactionCompleted.push([before, after]); },
    emitCompactionFailed: (reason: string) => { compactionFailed.push(reason); },
    registerBlockEventMeta: vi.fn(),
  } as unknown as ChatV2Emitter;

  const exec: VariantExecution = {
    variantId: () => variantId,
    modelId: () => 'model-test',
    messageId: () => messageId,
    cancelToken: () => controller.signal,
    isCancelled: () => controller.signal.aborted,
    cancelController: () => controller,
    emitter: () => emitter,
    setConfigId: id => { configId = id; },
    getConfigId: () => configId,
    setMeta: m => { meta = structuredClone(m); },
    getMeta: () => meta === null ? null : structuredClone(meta),
    status: () => status,
    error: () => errorText,
    blockIds: () => blocks.map(b => b.id),
    setContentBlockId: id => { contentBlockId = id; },
    setThinkingBlockId: id => { thinkingBlockId = id; },
    getContentBlockId: () => contentBlockId,
    getThinkingBlockId: () => thinkingBlockId,
    appendContent: text => { content += text; },
    appendReasoning: text => { reasoning += text; },
    getAccumulatedContent: () => content,
    getAccumulatedReasoning: () => reasoning === '' ? null : reasoning,
    setUsage: next => { usage = next; },
    getUsage: () => usage,
    addToolCall: call => { toolCalls.push(call); },
    takeToolCalls: () => { const out = toolCalls; toolCalls = []; return out; },
    addToolResult: r => { toolResults.push(r); },
    getToolResults: () => toolResults,
    incrementToolRound: () => ++rounds,
    addInterleavedBlock: block => {
      const existing = blocks.find(b => b.id === block.id);
      if (existing) { Object.assign(existing, block); return existing.blockIndex; }
      const idx = blocks.length;
      blocks.push({ ...block, blockIndex: idx });
      return idx;
    },
    appendInterleavedBlockContent: (blockId, text) => {
      const target = blocks.find(b => b.id === blockId);
      if (!target) return false;
      target.content = (target.content ?? '') + text;
      return true;
    },
    getInterleavedBlocks: () => blocks.map(b => ({ ...b })),
    setPendingReasoning: () => {},
    resetForNewRound: () => { content = ''; reasoning = ''; contentBlockId = null; thinkingBlockId = null; },
    emitStart: (type, blockId, payload) => { emitted.push({ kind: 'start', type, blockId, payload, variantId }); },
    emitChunk: (type, blockId, chunk) => { emitted.push({ kind: 'chunk', type, blockId, payload: chunk, variantId }); },
    emitEnd: (type, blockId, result) => { emitted.push({ kind: 'end', type, blockId, result, variantId }); },
    startStreaming: () => { status = 'streaming'; },
    complete: () => { status = 'success'; },
    fail: err => { status = 'error'; errorText = err; },
    cancel: () => { status = 'cancelled'; },
    toVariant: (): Variant => ({ id: variantId, modelId: 'model-test', configId: configId ?? '', blockIds: blocks.map(b => b.id), status, error: errorText, createdAt: 0 }),
  };
  return { exec, emitted, compactionCompleted, compactionFailed };
}

function createVariantHarness(options: {
  onStream: (
    callIndex: number,
    request: Parameters<LlmModel2Streaming['callUnifiedModel2Stream']>[0],
    hooks: LlmStreamHooks,
  ) => Promise<LlmStreamTerminal>;
  executeToolCalls?: (calls: readonly { id: string; name: string; arguments: unknown }[]) => Promise<ToolResultInfo[]>;
  compactForRequest?: VariantDependencies['compactForRequest'];
  runOverflowCompaction?: VariantDependencies['runOverflowCompaction'];
  historyRef?: { history: LegacyChatMessage[] };
  log?: VariantDependencies['log'];
}) {
  const config = makeConfig();
  const activeHooks = new Map<string, LlmStreamHooks>();
  const requests: Parameters<LlmModel2Streaming['callUnifiedModel2Stream']>[0][] = [];
  const historyRef = options.historyRef ?? { history: [] };
  let callIndex = 0;

  const streamEvents: LlmStreamEvents = {
    registerStreamHooks: (event: string, hooks: LlmStreamHooks) => { activeHooks.set(event, hooks); },
    unregisterStreamHooksIfOwner: (event: string, hooks: LlmStreamHooks) => {
      if (activeHooks.get(event) === hooks) activeHooks.delete(event);
    },
  } as unknown as LlmStreamEvents;

  const llm = {
    getApiConfigs: async () => [config],
    selectModelFor: async () => [config, null],
    requestCancelStream: async () => {},
    clearCancelArtifacts: async () => {},
  } as unknown as LLMManager;

  const ocr = {
    getFreeTextOcrCandidatesByPriority: async () => [],
  } as unknown as LlmOcrModels;

  const runModel2: LlmModel2Streaming['callUnifiedModel2Stream'] = async req => {
    requests.push(req);
    const hooks = activeHooks.get(req.streamEvent)!;
    return options.onStream(callIndex++, req, hooks);
  };
  const model2: LlmModel2Streaming = {
    callUnifiedModel2Stream: runModel2,
    callUnifiedModel2StreamWithConfig: (_cfg, _retries, req) => runModel2(req),
  };

  const deps: VariantDependencies = {
    llm,
    ocr,
    streamEvents,
    model2,
    log: options.log ?? quietLog,
    readSetting: () => null,
    owner: {
      getSessionMessageIdsWithConn: () => [],
      getMessagesByIdsWithConn: () => [],
    } as unknown as VariantDependencies['owner'],
    createManager: () => { throw new Error('unused'); },
    history: {
      loadVariantChatHistory: async () => structuredClone(historyRef.history),
    } as unknown as VariantDependencies['history'],
    compilePorts: {
      resolveCanonicalImages: async () => [],
      observeImages: async () => '',
      ocrImage: async () => '',
    },
    toolFace: {
      load: () => ({ generation: 0, order: [], schemaDigest: null }),
      storeOrder: () => {},
      loadSchemas: () => [],
      storeSchemas: () => {},
      converge: () => {},
    } as unknown as VariantDependencies['toolFace'],
    toolRounds: options.executeToolCalls === undefined ? null : {
      executeToolCalls: async (calls: readonly { id: string; name: string; arguments: unknown }[]) =>
        options.executeToolCalls!(calls),
    } as unknown as VariantDependencies['toolRounds'],
    connection: () => ({} as ReturnType<VariantDependencies['connection']>),
    windowEmitter: () => { throw new Error('unused'); },
    streamSinkFor: () => ({ emit: () => {} }),
    rendererCapabilities: () => ({
      mermaid: false, latex: false, canvas: false, markdownTables: false, codeHighlight: false,
    }) as unknown as ReturnType<VariantDependencies['rendererCapabilities']>,
    loadEffectiveSkillState: () => ({
      manualPinnedSkillIds: [], modeRequiredBundleIds: [], agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
    }),
    compactForRequest: options.compactForRequest ?? (async () => false),
    ...(options.runOverflowCompaction === undefined ? {} : { runOverflowCompaction: options.runOverflowCompaction }),
    buildRetrievalPageImageInjection: async () => null,
    incrementResourceRefsWithinSave: () => {},
    triggerAutoMemoryExtraction: () => {},
    updateSessionSkillState: () => {},
    missing: () => {},
  };

  return { deps, requests };
}

describe('unified streaming core & turn-kernel parity', () => {
  it('bounds completed receipts through Stop, selection and a failed final transaction', async () => {
    const host = await createPipelineHost();
    try {
      const { chatSession: owner, chatPipeline } = host.ctx;
      const db = owner.database.getConnSafe(), sessionId = createCompactionSession(owner, 'sess_1');
      const store = resolveExecutionOwnerStore(owner);
      const phases = ['fill', 'saved', 'view', 'message', 'edge', 'above', 'unbounded', 'unbounded-view',
        'partial', 'partial-message', 'empty'];
      for (const [index, phase] of phases.entries()) {
        const unbounded = phase.startsWith('unbounded');
        const name = unbounded ? 'builtin-git_status' : 'builtin-cite_format';
        const { exec } = createVariantExecution('var_' + phase, 'msg_' + phase);
        const messageId = exec.messageId(), variant = exec.variantId(), peer = 'peer_' + phase;
        seedMessage(owner, sessionId, 'msg_question_' + phase, 'user', 2 * index + 1, { content: 'inspect' });
        owner.createMessage({ id: messageId, sessionId, role: 'assistant', timestamp: 2 * index + 2,
          activeVariantId: peer, blockIds: [peer], variants: [
            { id: peer, modelId: 'other', createdAt: 1, status: 'success', blockIds: [peer] }, exec.toVariant(),
          ] });
        owner.createBlockWithConn(db, { id: peer, messageId, type: 'content', status: 'success', content: 'untouched', blockIndex: 0 });
        const reserved = variantRetryResult.capture(db, sessionId, messageId, [variant]);
        const count = phase === 'edge' ? 30_000 : phase === 'above' ? 30_001 : null;
        const full = { body: count === null ? 'x'.repeat(50_000) + phase
          : '📗'.repeat(count - serializedCharLen({ body: '' })) };
        if (count !== null) expect(serializedCharLen(full)).toBe(count);
        const partial = phase.startsWith('partial');
        const ids = ['running_' + phase, 'queued_' + phase];
        if (partial) ids.splice(1, 0, 'missing_' + phase);
        const receipt = (i: number) => ({ blockId: 'blk_' + ids[i], toolCallId: ids[i]!, toolName: name, input: {} });
        const result = { ...receipt(0), success: true, output: full };
        const done = unbounded ? result : withToolResultBudget(result, 30_000);
        const skipped = partial ? { ...receipt(2), success: true, output: { complete: true } }
          : { ...receipt(1), success: false, error: 'cancelled', output: { code: 'ABORTED_BEFORE_DISPATCH' } };
        const middle = { ...receipt(1), success: true, output: { body: 'missing'.repeat(5_000) } };
        const { deps, requests } = createVariantHarness({
          onStream: async (_index, _request, hooks) => {
            for (const id of ids) {
              hooks.onToolCallStart?.(id, name);
              hooks.onToolCall?.({ role: 'assistant', content: '', tool_call: { id, tool_name: name, args_json: {} } });
            }
            hooks.onComplete?.('', null);
            return answer('');
          },
          executeToolCalls: async () => [],
        });
        deps.connection = () => db;
        deps.owner = store;
        // Let normal fallback saves finish before stopping the next model round.
        if (phase === 'fill') deps.buildRetrievalPageImageInjection = async () => {
          exec.cancelController().abort();
          return null;
        };
        deps.toolRounds!.executeToolCalls = async (_calls, _emitter, scope) => {
          if (phase !== 'fill' && phase !== 'empty') {
            const context = owner.createExecutionContext({ sessionId, messageId, blockId: done.blockId, services: host.ctx,
              emitter: exec.emitter(), blockTypeForTool: () => 'mcp_tool',
              toolRegistry: { async detectToolConflicts() { return []; }, stripMcpNamespace: value => value,
                async callTool() { throw new Error('unexpected call'); } } });
            context.chat_v2_db = owner.database;
            context.check_tool_block = scope.checkToolBlock;
            context.saveToolBlock(skipped);
            context.saveToolBlock(done);
            const checkpoint = db.get<{ llm_content: string | null }>(
              'SELECT llm_content FROM chat_v2_blocks WHERE id = ?', [done.blockId]);
            expect(checkpoint?.llm_content).toBe(phase === 'edge' ? null : '');
          }
          if (phase !== 'fill') exec.cancelController().abort();
          return partial ? [withToolResultBudget(middle, 30_000), skipped, done] : [skipped, done];
        };
        await runVariant(deps, exec, 'cfg-test', null,
          { mcpToolSchemas: [{ name, description: 'read', inputSchema: { type: 'object', properties: {} } }] },
          'Question', sessionId, {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false, reserved);
        expect(requests).toHaveLength(1);
        expect(exec.status()).toBe('cancelled');
        if (partial) {
          expect([...exec.budgetedToolViews!.keys()]).toEqual([done.blockId]);
          expect(owner.getMessage(messageId)?.variants?.[1]?.blockIds).toEqual([skipped.blockId, done.blockId]);
        }
        const rollback = phase.endsWith('view') || phase.endsWith('message');
        if (rollback) {
          const target = phase.endsWith('view') ? 'llm_content ON chat_v2_blocks' : 'block_ids_json ON chat_v2_messages';
          db.exec(`CREATE TEMP TRIGGER reject_commit BEFORE UPDATE OF ${target} BEGIN SELECT RAISE(ABORT, 'cannot finalize'); END`);
          try { expect(() => updateVariantAfterRetry(deps, messageId, exec, reserved)).toThrow('cannot finalize'); }
          finally { db.exec('DROP TRIGGER reject_commit'); }
          db.transaction(tx => variantRetryResult.settle(tx, reserved, null), { behavior: 'immediate' });
        } else updateVariantAfterRetry(deps, messageId, exec, reserved);
        if (phase === 'empty') {
          expect(exec.budgetedToolViews?.size ?? 0).toBe(0);
          expect(owner.getMessage(messageId)?.variants?.[1]?.blockIds).toEqual([]);
          expect(owner.getMessage(messageId)?.activeVariantId).toBe(peer);
          expect(owner.getBlock(done.blockId)).toBeNull();
          expect(owner.getBlock(skipped.blockId)).toBeNull();
          continue;
        }
        if (partial) {
          expect(owner.getBlock(middle.blockId)).toBeNull();
          expect(owner.getMessage(messageId)?.variants?.[1]?.blockIds).toEqual([done.blockId, skipped.blockId]);
        }
        expect(owner.getBlock(done.blockId)?.toolOutput).toEqual(full);
        expect(owner.getBlock(peer)?.content).toBe('untouched');
        expect(owner.getMessage(messageId)?.activeVariantId).toBe(peer);
        await host.invoke('chat_v2_switch_variant', { sessionId, messageId, variantId: variant });
        const loader = chatPipeline.createHistoryLoader(store);
        const next = chatPipeline.createPipelineContext({ sessionId, content: 'next' });
        await loader.loadChatHistory(next);
        for (const history of [next.chatHistory, await loader.loadVariantChatHistory(sessionId, null, false)]) {
          const tools = history.filter(item => item.tool_result).slice(-2);
          expect(tools.map(item => (item.metadata as { sourceBlockId: string }).sourceBlockId)).toEqual([done.blockId, skipped.blockId]);
          expect(tools[0]!.tool_result?.data_json).toEqual(rollback ? { requiresReread: true } : done.output);
          expect(tools[1]!.tool_result?.data_json).toEqual(skipped.output);
        }
      }
    } finally { await host.dispose(); }
  }, 90_000);

  it('suppresses streamed <think> content across chunk boundaries when enableThinking is false in both adapters', () => {
    const singleChunks: Array<[string, string]> = [];
    const sink: StreamEventSink = {
      emitStart: () => {},
      emitChunk: (type, _id, chunk) => { singleChunks.push([type, chunk]); },
      emitEnd: () => {},
      emitError: () => {},
      emitToolCallPreparingStart: () => {},
    };
    const single = new ChatV2StreamingAdapter(sink, 'msg_s', { enableThinking: false });
    const variantCtx = new VariantStreamContext('var_s', 'model', 'msg_v');
    const variant = new VariantStreamingAdapter(variantCtx, { enableThinking: false });

    for (const chunk of ['before ', '<think>hid', 'den reasoning</think>', 'after']) {
      single.onContentChunk(chunk);
      variant.onContentChunk(chunk);
    }
    single.onComplete();
    variant.onComplete();

    expect(single.getAccumulatedContent()).toBe('before after');
    expect(single.getAccumulatedReasoning()).toBeNull();
    expect(singleChunks.every(([type]) => type === 'content')).toBe(true);

    expect(variantCtx.getAccumulatedContent()).toBe('before after');
    expect(variantCtx.getAccumulatedReasoning()).toBe('');
    expect(variantCtx.getInterleavedBlocks().map(b => [b.blockType, b.content])).toEqual([
      ['content', 'before after'],
    ]);
  });

  it('shares visionQuality smart default between single-variant and multi-variant paths', () => {
    const refWithImages = (count: number, typeId = 'note', resourceId = 'res_1'): SendContextRef => ({
      typeId, resourceId, hash: 'h',
      formattedBlocks: Array.from({ length: count }, () => ({ type: 'image' as const, mediaType: 'image/png', base64: 'AA==' })),
    });
    const check = (specified: string | null | undefined, refs: SendContextRef[], expected: string) => {
      const ctx = new PipelineContext({
        sessionId: 's', content: 'hi', userContextRefs: refs, options: { visionQuality: specified ?? null },
      });
      expect(resolveVisionQualityForRefs(specified, refs, quietLog)).toBe(expected);
      expect(resolveVisionQuality(ctx, quietLog)).toBe(expected);
    };

    check('high', [refWithImages(8)], 'high');
    check('auto', [refWithImages(1)], 'high');
    check(undefined, [refWithImages(3)], 'medium');
    check('auto', [refWithImages(6)], 'low');
    check('auto', [refWithImages(1, 'pdf')], 'low');
    check('auto', [refWithImages(0, 'note', 'tb_123')], 'low');
  });

  it('propagates onResponseReasoningItem, onThoughtSignature, and onWebSearch through runVariant', async () => {
    const { exec, emitted } = createVariantExecution();
    const reasoningItem = { id: 'rs_1', type: 'reasoning', encrypted_content: 'enc_blob' };
    const searchItem = { id: 'ws_1', type: 'web_search_call', status: 'completed' };

    const { deps, requests } = createVariantHarness({
      onStream: async (callIndex, _req, hooks) => {
        if (callIndex === 0) {
          hooks.onWebSearch?.({ stage: 'searching', item: searchItem });
          hooks.onWebSearch?.({
            stage: 'completed',
            item: searchItem,
            sources: [{ title: 'Docs', url: 'https://example.org/docs', snippet: 'Reference' }],
          });
          hooks.onResponseReasoningItem?.(reasoningItem);
          hooks.onThoughtSignature?.('sig_gemini_round_0');
          hooks.onReasoningChunk?.('plan step');
          hooks.onToolCallStart?.('call_1', 'builtin-note_read');
          hooks.onToolCall?.({
            role: 'assistant', content: '',
            tool_call: { id: 'call_1', tool_name: 'builtin-note_read', args_json: { id: 'n1' } },
          } as unknown as Parameters<NonNullable<LlmStreamHooks['onToolCall']>>[0]);
          hooks.onComplete?.('', null);
          return answer('');
        }
        hooks.onContentChunk?.('Final variant answer');
        hooks.onComplete?.('Final variant answer', null);
        return answer('Final variant answer');
      },
      executeToolCalls: async calls => calls.map(call => ({
        toolCallId: call.id, blockId: 'blk_tool_1', toolName: call.name,
        input: call.arguments, output: { note: 'body' }, success: true, durationMs: 5,
      })),
    });

    await runVariant(
      deps, exec, 'cfg-test', null,
      {
        enableThinking: true, memoryEnabled: false,
        mcpToolSchemas: [{ name: 'builtin-note_read', description: 'read', inputSchema: { type: 'object', properties: {} } }],
      },
      'Question', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    );

    expect(exec.status()).toBe('success');
    expect(requests).toHaveLength(2);

    // Server-side web_search events emitted for variant & sources seeded into round 1 context.
    expect(emitted.some(e => e.kind === 'start' && e.type === 'web_search' && e.variantId === 'var_1')).toBe(true);
    expect(emitted.some(e => e.kind === 'end' && e.type === 'web_search' && e.variantId === 'var_1')).toBe(true);
    expect(requests[1]!.context.prefetched_web_search_sources).toEqual([
      { title: 'Docs', url: 'https://example.org/docs', snippet: 'Reference', score: null, metadata: { sourceType: 'web_search' } },
    ]);

    // Round 1 chatHistory replays thought_signature & openai_responses_reasoning_item on the assistant tool call.
    const assistantToolMsg = requests[1]!.chatHistory.find(m => m.role === 'assistant' && m.tool_call?.id === 'call_1');
    expect(assistantToolMsg?.thought_signature).toBe('sig_gemini_round_0');
    expect(assistantToolMsg?.metadata).toEqual({ openai_responses_reasoning_item: reasoningItem });

    // Stored ToolResultInfo also retains thoughtSignature.
    expect(exec.getToolResults()[0]?.thoughtSignature).toBe('sig_gemini_round_0');
  });

  it('retries transient pre-output LLM errors in runVariant and suppresses retry after partial output', async () => {
    vi.useFakeTimers();
    try {
      // Pre-output transient 503 retries and succeeds.
      const first = createVariantExecution('var_retry_ok');
      const retryHarness = createVariantHarness({
        onStream: async (callIndex, _req, hooks) => {
          if (callIndex === 0) return unavailable();
          hooks.onContentChunk?.('Recovered on retry');
          hooks.onComplete?.('Recovered on retry', null);
          return answer('Recovered on retry');
        },
      });
      const retryPromise = runVariant(
        retryHarness.deps, first.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
        'Hi', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
      );
      await vi.advanceTimersByTimeAsync(1_500);
      await retryPromise;
      expect(retryHarness.requests).toHaveLength(2);
      expect(first.exec.status()).toBe('success');
      expect(first.exec.getAccumulatedContent()).toBe('Recovered on retry');

      // Post-output transient 503 must NOT retry and must preserve partial text.
      const second = createVariantExecution('var_retry_suppressed');
      const suppressedHarness = createVariantHarness({
        onStream: async (_callIndex, _req, hooks) => {
          hooks.onContentChunk?.('partial reply');
          return unavailable();
        },
      });
      await expect(runVariant(
        suppressedHarness.deps, second.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
        'Hi', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
      )).rejects.toThrow(/status: 503/);
      expect(suppressedHarness.requests).toHaveLength(1);
      expect(second.exec.status()).toBe('error');
      expect(second.exec.getInterleavedBlocks().map(b => b.content)).toEqual(['partial reply']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers once from input_guard context overflow in runVariant via runOverflowCompaction', async () => {

    const historyRef: { history: LegacyChatMessage[] } = {
      history: [{
        role: 'user', content: 'huge uncompacted history', timestamp: '2026-01-01T00:00:00Z',
        thinking_content: null, thought_signature: null, rag_sources: null, memory_sources: null,
        graph_sources: null, web_search_sources: null, image_paths: null, image_base64: null,
        doc_attachments: null, multimodal_content: null, tool_call: null, tool_result: null,
        overrides: null, relations: null, persistent_stable_id: null, metadata: null,
      }],
    };
    const overflowCalls = vi.fn(async (): Promise<CompactionOutcome> => {
      historyRef.history = [{
        ...historyRef.history[0]!,
        content: 'compacted summary',
      }];
      return { kind: 'compacted', tokensBefore: 90_000, tokensAfter: 12_000 };
    });

    const first = createVariantExecution('var_overflow_ok');
    const okHarness = createVariantHarness({
      historyRef,
      runOverflowCompaction: overflowCalls,
      onStream: async (callIndex, _req, hooks) => {
        if (callIndex === 0) return inputOverflow();
        hooks.onContentChunk?.('Succeeded after compaction');
        hooks.onComplete?.('Succeeded after compaction', null);
        return answer('Succeeded after compaction');
      },
    });

    await runVariant(
      okHarness.deps, first.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    );
    expect(overflowCalls).toHaveBeenCalledTimes(1);
    expect(first.compactionCompleted).toEqual([[90_000, 12_000]]);
    expect(okHarness.requests).toHaveLength(2);
    expect(okHarness.requests[1]!.chatHistory[0]?.content).toBe('compacted summary');
    expect(first.exec.status()).toBe('success');

    // Overflow recovery must run at most once per turn (never loops infinitely).
    const repeatOverflow = vi.fn(async (): Promise<CompactionOutcome> => (
      { kind: 'compacted', tokensBefore: 50_000, tokensAfter: 20_000 }
    ));
    const second = createVariantExecution('var_overflow_once');
    const onceHarness = createVariantHarness({
      runOverflowCompaction: repeatOverflow,
      onStream: async () => inputOverflow(),
    });
    await expect(runVariant(
      onceHarness.deps, second.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    )).rejects.toThrow(/Context window exceeded/);
    expect(repeatOverflow).toHaveBeenCalledTimes(1);
    expect(onceHarness.requests).toHaveLength(2);
    expect(second.exec.status()).toBe('error');
  });

  it('preserves cumulativeAudit.skillStateVersion on single-variant load_skills when options.skillStateVersion is null/undefined', async () => {
    // Direct kernel contract: syncAuditSkillStateVersion defaults to false (single-variant) and opts in when true (multi-variant).
    const singleAudit = { injectedSkillIds: [] as string[], droppedSkillIds: [] as string[], missingSkillIds: [] as string[], estimatedTokens: 0, skillStateVersion: 7 };
    const singleInjected = new Set<string>();
    const loadResult: ToolResultInfo = {
      toolCallId: 'call_load_1', blockId: 'blk_load_1', toolName: 'builtin-load_skills',
      input: { skill_ids: ['skill.alpha'] },
      output: { result: { loaded_skill_ids: ['skill.alpha'] } },
      success: true, durationMs: 5,
    };
    const singleBatches = applyProgressiveSkillDisclosure({
      results: [loadResult],
      options: { skillStateVersion: null, skillContents: { 'skill.alpha': '# Alpha\nInstructions' } },
      tailProxy: false, toolContracts: undefined, injectedSkillIds: singleInjected,
      cumulativeAudit: singleAudit, log: quietLog, logTag: 'ChatV2::pipeline',
      advanceSkillStateVersion: () => 0,
      recordAnchors: true,
    });
    expect(singleBatches).toHaveLength(1);
    expect(singleAudit.injectedSkillIds).toEqual(['skill.alpha']);
    expect(singleAudit.skillStateVersion).toBe(7);

    // Multi-variant opt-in updates skillStateVersion when branch state advances.
    const variantAudit = { injectedSkillIds: [] as string[], droppedSkillIds: [] as string[], missingSkillIds: [] as string[], estimatedTokens: 0, skillStateVersion: 7 };
    applyProgressiveSkillDisclosure({
      results: [loadResult],
      options: { skillStateVersion: 8, skillContents: { 'skill.alpha': '# Alpha\nInstructions' } },
      tailProxy: false, toolContracts: undefined, injectedSkillIds: new Set<string>(),
      cumulativeAudit: variantAudit, log: quietLog, logTag: 'ChatV2::VariantPipeline',
      syncAuditSkillStateVersion: true,
      advanceSkillStateVersion: () => 8,
    });
    expect(variantAudit.skillStateVersion).toBe(8);

    // Full ToolRounds.run single-variant integration with undefined options.skillStateVersion.
    const ports: ToolExecutionPorts = {
      concurrencyClass: () => 'read_only',
      execute: async (call, init) => ({
        toolCallId: call.id, blockId: init.blockId, toolName: call.name, input: call.arguments,
        output: { result: { loaded_skill_ids: ['skill.beta'] } }, success: true, durationMs: 3,
      }),
      vfsFileExists: () => null,
      persistTodoList: () => {},
      gate: {
        killSwitchError: () => null, executionPolicyAllows: () => true,
        trustedAutomationError: () => null, trustedAutomationPreauthorized: () => false,
        isLocalShell: () => false, isExternalMcp: () => false, immutableGuard: () => null,
        shellCommandDecision: () => null,
        resolveLocalShellApprovalArguments: () => ({ ok: true, value: null }),
        runtimeRootBinding: () => null, runtimeScopeKey: name => name,
        baseSensitivity: () => 'low', effectiveSensitivity: base => base,
        authorityState: () => ({ authorityMode: 'craft', permissionPreset: 'full_access', plan: null }),
        consumePlanBinding: () => true,
        newPendingPlan: () => ({ planId: 'p', markApproved() {} }), setPlanState: () => {},
        isPrivilegeEscalation: () => false, neverRememberApproval: () => false,
        redactForDisplay: (_name, args) => args, runtimeApprovalScope: () => null,
        approvalManager: null, planGates: new PlanGateManager(),
      },
      resolveToolAuthoringConfig: async () => null,
      finalizeTaskCompletion: () => {},
      onTaskFinalized: () => {},
      saveIntermediateResultsWithRetry: async () => false,
      buildRetrievalPageImageInjection: () => null,
      resolveActiveApiConfig: async () => null,
      log: quietLog,
    };
    const rounds = new ToolRounds(ports);
    const ctx = new PipelineContext({
      sessionId: 'sess_skill_ver',
      content: 'use skill',
      options: { skillContents: { 'skill.beta': '# Beta\nBody' } },
    });
    const emitter = {
      emitStart: () => {}, emitStartWithMeta: () => {}, emitChunk: () => {}, emitChunkWithMeta: () => {},
      emitEnd: () => {}, emitEndWithMeta: () => {}, emitError: () => {}, emitErrorWithMeta: () => {},
      emitToolCallPreparingStart: () => {}, emitToolCallPreparingWithMeta: () => {},
      registerBlockEventMeta: () => {},
    } as unknown as ChatV2Emitter;
    const adapter = new ChatV2StreamingAdapter(bindStreamingSink(emitter), ctx.assistantMessageId, { enableThinking: false });
    const roundState = {
      injectedSkillIds: new Set<string>(),
      inLoopSkillBatches: [] as [string, string | null, LegacyChatMessage[]][],
      retrievalPageImageBatches: [] as [string, LegacyChatMessage][],
      retrievalPageImageBudget: null,
      cumulativeSkillAudit: {
        injectedSkillIds: [] as string[], droppedSkillIds: [] as string[], missingSkillIds: [] as string[],
        estimatedTokens: 0, skillStateVersion: 9,
      },
      previousEmptyRequiredTools: new Set<string>(),
    };
    const outcome = await rounds.run({
      ctx, emitter, adapter,
      toolCalls: [{ id: 'call_load_beta', name: 'builtin-load_skills', arguments: { skill_ids: ['skill.beta'] } }],
      recursionDepth: 0, frozenToolSchemas: new Map(), mcpToolNameMapping: new Map(),
      state: roundState, injectWorkspaceMessages: () => {},
    });
    expect(outcome).toBe('continue');
    expect(roundState.cumulativeSkillAudit.injectedSkillIds).toEqual(['skill.beta']);
    expect(roundState.cumulativeSkillAudit.skillStateVersion).toBe(9);
  });

  it.each(['desktop_stopped', 'desktop_revoked'] as const)(
    'retains usage, records cancelled round, and closes blocks on non-takeover desktop.signal (%s)',
    async reason => {
      const desktopController = new AbortController();
      const outerController = new AbortController();
      const activeHooks = new Map<string, LlmStreamHooks>();
      const usageRecords: RoundUsageRecord[] = [];
      const emitted: Array<{ kind: string; type: string; blockId: string }> = [];

      const emitter = {
        sessionId: () => 'sess_desktop',
        tryWindow: () => ({ window: 'main', webview: 'main' }),
        emitStart: (type: string, _msgId: string, blockId: string) => { emitted.push({ kind: 'start', type, blockId }); },
        emitStartWithMeta: (type: string, _msgId: string, blockId: string) => { emitted.push({ kind: 'start', type, blockId }); },
        emitChunk: () => {},
        emitChunkWithMeta: () => {},
        emitEnd: (type: string, blockId: string) => { emitted.push({ kind: 'end', type, blockId }); },
        emitEndWithMeta: (type: string, blockId: string) => { emitted.push({ kind: 'end', type, blockId }); },
        emitError: (type: string, blockId: string) => { emitted.push({ kind: 'error', type, blockId }); },
        emitErrorWithMeta: (type: string, blockId: string) => { emitted.push({ kind: 'error', type, blockId }); },
        emitToolCallPreparingStart: (_msgId: string, _callId: string, _name: string, blockId: string) => {
          emitted.push({ kind: 'start', type: 'tool_call_preparing', blockId });
        },
        emitToolCallPreparingWithMeta: (_msgId: string, _callId: string, _name: string, blockId: string) => {
          emitted.push({ kind: 'start', type: 'tool_call_preparing', blockId });
        },
        emitSkillInjectionAudit: () => {},
        emitStreamReconnect: () => {},
        emitCompactionCompleted: () => {},
        emitCompactionFailed: () => {},
        registerBlockEventMeta: () => {},
      } as unknown as ChatV2Emitter;

      const desktopConfig = {
        ...makeConfig('cfg-desktop', 'vision-model'),
        isMultimodal: true,
        supportsTools: true,
      } as ApiConfig;

      const streamEvents: LlmStreamEvents = {
        registerStreamHooks: (event: string, hooks: LlmStreamHooks) => { activeHooks.set(event, hooks); },
        unregisterStreamHooksIfOwner: (event: string, hooks: LlmStreamHooks) => {
          if (activeHooks.get(event) === hooks) activeHooks.delete(event);
        },
      } as unknown as LlmStreamEvents;

      let settleStream: (() => void) | null = null;
      const llm = {
        selectModelFor: async () => [desktopConfig, null],
        requestCancelStream: async () => { settleStream?.(); },
        clearCancelArtifacts: async () => {},
      } as unknown as LLMManager;

      const model2: LlmModel2Streaming = {
        callUnifiedModel2Stream: async req => {
          const hooks = activeHooks.get(req.streamEvent)!;
          hooks.onContentChunk?.('partial desktop text');
          hooks.onToolCallStart?.('call_prep_1', 'builtin-note_read');
          hooks.onUsage?.({ prompt_tokens: 120, completion_tokens: 30 });
          return new Promise<LlmStreamTerminal>(resolve => {
            settleStream = () => resolve({ kind: 'aborted' });
            desktopController.abort(reason);
          });
        },
        callUnifiedModel2StreamWithConfig: async (_cfg, _retries, req) => model2.callUnifiedModel2Stream(req),
      };

      const deps: ToolLoopDependencies = {
        llm,
        streamEvents,
        model2,
        log: quietLog,
        readSetting: () => null,
        toolFace: { load: () => ({ generation: 0, order: [], schemaDigest: null }), storeOrder: () => {} },
        loadEffectiveSkillState: () => ({
          manualPinnedSkillIds: [], modeRequiredBundleIds: [], agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
        }),
        recordUsage: record => { usageRecords.push(record); },
        streamSinkFor: () => ({ emit: () => {} }),
        window: { window: 'main', webview: 'main' },
        reloadHistoryAndRecompile: async () => {},
        runCompaction: async () => ({ kind: 'skipped', reason: 'notTriggered' }),
        compactForRequest: async () => false,
        runOverflowCompaction: async () => ({ kind: 'skipped', reason: 'notTriggered' }),
        toolRounds: {
          run: async () => 'return',
          advertisement: {
            injectSchemaTools: () => 0,
            advertises: () => true,
            desktop: {
              waitForReturn: () => null,
              offer: () => ({ signal: desktopController.signal, schemas: [], observations: [], handoff: null }),
              endTurn: vi.fn(),
            } as unknown as NonNullable<NonNullable<ToolLoopDependencies['toolRounds']>['advertisement']>['desktop'],
          },
        },
        workspace: null,
      };

      const ctx = new PipelineContext({
        sessionId: 'sess_desktop',
        content: 'help me with desktop',
        options: { modelId: 'cfg-desktop', enableThinking: false, memoryEnabled: false },
      });
      ctx.setCancellationToken(outerController.signal);
      ctx.compiledCurrentUserMessage = {
        role: 'user', content: 'help me with desktop', timestamp: '2026-01-01T00:00:00Z',
        thinking_content: null, thought_signature: null, rag_sources: null, memory_sources: null,
        graph_sources: null, web_search_sources: null, image_paths: null, image_base64: null,
        doc_attachments: null, multimodal_content: null, tool_call: null, tool_result: null,
        overrides: null, relations: null, persistent_stable_id: null, metadata: null,
      };
      ctx.pendingReasoningForApi = 'previous reasoning';

      const loop = new ToolLoop(deps);
      let caught: unknown;
      try {
        await loop.executeWithTools(ctx, emitter, 'system prompt', 0);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ChatV2Error);
      expect((caught as ChatV2Error).kind).toBe('Cancelled');
      expect(ctx.tokenUsage).toMatchObject({ promptTokens: 120, completionTokens: 30, totalTokens: 150 });
      expect(usageRecords).toHaveLength(1);
      expect(usageRecords[0]).toMatchObject({
        success: false, promptTokens: 120, completionTokens: 30,
        errorMessage: `cancelled by user (original error: ${reason})`,
      });
      expect(ctx.finalContent).toBe('partial desktop text');
      expect(ctx.interleavedBlocks.some(b => b.type === 'content' && b.content === 'partial desktop text')).toBe(true);
      expect(ctx.pendingReasoningForApi).toBeNull();

      // Both the open content block and open tool_call_preparing block must be closed cleanly.
      expect(emitted.some(e => e.kind === 'end' && e.type === 'content')).toBe(true);
      expect(emitted.some(e => e.kind === 'end' && e.type === 'tool_call_preparing')).toBe(true);
    },
  );

  it('cancels cleanly when a variant is aborted during runOverflowCompaction or compactForRequest', async () => {

    // Case 1: variant cancelled while runOverflowCompaction awaits and rejects.
    const warnCalls: string[] = [];
    const trackedLog = { ...quietLog, warn: (msg: string) => { warnCalls.push(msg); } };
    const rejectedCase = createVariantExecution('var_cancel_overflow_reject');
    const rejectedHarness = createVariantHarness({
      log: trackedLog,
      runOverflowCompaction: async () => {
        rejectedCase.exec.cancelController().abort();
        throw new Error('compaction interrupted');
      },
      onStream: async () => inputOverflow(),
    });
    await runVariant(
      rejectedHarness.deps, rejectedCase.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    );
    expect(rejectedCase.exec.status()).toBe('cancelled');
    expect(rejectedCase.exec.error()).toBeNull();
    expect(rejectedCase.compactionFailed).toEqual([]);
    expect(rejectedCase.compactionCompleted).toEqual([]);
    expect(warnCalls.some(m => m.includes('overflow recovery failed'))).toBe(false);

    // Case 2: variant cancelled while runOverflowCompaction awaits and resolves with compacted outcome.
    const resolvedCase = createVariantExecution('var_cancel_overflow_resolve');
    const resolvedHarness = createVariantHarness({
      runOverflowCompaction: async () => {
        resolvedCase.exec.cancelController().abort();
        return { kind: 'compacted', tokensBefore: 80_000, tokensAfter: 10_000 };
      },
      onStream: async () => inputOverflow(),
    });
    await runVariant(
      resolvedHarness.deps, resolvedCase.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    );
    expect(resolvedCase.exec.status()).toBe('cancelled');
    expect(resolvedCase.exec.error()).toBeNull();
    expect(resolvedCase.compactionFailed).toEqual([]);
    expect(resolvedCase.compactionCompleted).toEqual([]);
    expect(resolvedHarness.requests).toHaveLength(1);

    // Case 3: variant cancelled while compactForRequest awaits.
    const compactCase = createVariantExecution('var_cancel_compact_req');
    const compactHarness = createVariantHarness({
      compactForRequest: async () => {
        compactCase.exec.cancelController().abort();
        return false;
      },
      onStream: async () => ({ kind: 'error', error: { code: 'COMPACTION_REQUIRED', message: 'Compaction required' } }),
    });
    await runVariant(
      compactHarness.deps, compactCase.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    );
    expect(compactCase.exec.status()).toBe('cancelled');
    expect(compactCase.exec.error()).toBeNull();
    expect(compactHarness.requests).toHaveLength(1);
  });

  it.each([0, 1])('propagates permission loss before attempt %i and unregisters its hooks', async completed => {
    const denied = new Error('history permission changed');
    const startStream = vi.fn(async () => unavailable());
    const hooks = {};
    const clearCancelArtifacts = vi.fn(async () => {});
    const unregisterStreamHooksIfOwner = vi.fn();
    const streamEvents = { registerStreamHooks: vi.fn(), unregisterStreamHooksIfOwner } as unknown as LlmStreamEvents;
    await expect(executeStreamWithRetry({
      streamEvents, llm: { clearCancelArtifacts } as unknown as LLMManager,
      streamEvent: 'permission', hooks, activity: new StreamActivity(), cancellation: null,
      idleConfig: { idleMs: 60_000, firstTokenMs: 60_000, cancelOnIdle: true },
      hasOutput: () => false, hasPartialText: () => false, retryDelayMs: 0,
      beforeAttempt: () => { if (startStream.mock.calls.length === completed) throw denied; },
      startStream, resetForRetry: () => {},
    })).rejects.toBe(denied);
    expect(startStream).toHaveBeenCalledTimes(completed);
    expect(unregisterStreamHooksIfOwner).toHaveBeenCalledTimes(completed + 1);
    expect(unregisterStreamHooksIfOwner).toHaveBeenLastCalledWith('permission', hooks);
    expect(clearCancelArtifacts).toHaveBeenCalledExactlyOnceWith('permission');
  });

  it('returns cancelled from executeStreamWithRetry when aborted during retry backoff sleep or before retry check', async () => {
    vi.useFakeTimers();
    try {
      const streamEvents: LlmStreamEvents = {
        registerStreamHooks: () => {},
        unregisterStreamHooksIfOwner: () => {},
      } as unknown as LlmStreamEvents;
      const llm = {
        requestCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as unknown as LLMManager;

      // Case 1: aborted while sleeping before retry 1.
      const cancelDuringBackoff = new AbortController();
      const startDuringBackoff = vi.fn(async () => unavailable());
      const checkOuter = vi.fn();
      const promise = executeStreamWithRetry({
        streamEvents, llm, streamEvent: 'evt_backoff', hooks: {}, activity: new StreamActivity(),
        cancellation: cancelDuringBackoff.signal,
        idleConfig: { idleMs: 60_000, firstTokenMs: 60_000, cancelOnIdle: true },
        hasOutput: () => false, hasPartialText: () => false,
        beforeAttempt: () => {}, startStream: startDuringBackoff, resetForRetry: () => {},
        checkOuterCancelled: checkOuter,
      });
      await vi.advanceTimersByTimeAsync(200);
      cancelDuringBackoff.abort();
      const outcome = await promise;
      expect(outcome.kind).toBe('cancelled');
      expect(startDuringBackoff).toHaveBeenCalledTimes(1);
      expect(checkOuter).toHaveBeenCalled();

      // Case 2: cancellation already aborted before entering retry check.
      const cancelBeforeRetry = new AbortController();
      const startBeforeRetry = vi.fn(async () => {
        cancelBeforeRetry.abort();
        return unavailable();
      });
      const preOutcome = await executeStreamWithRetry({
        streamEvents, llm, streamEvent: 'evt_pre', hooks: {}, activity: new StreamActivity(),
        cancellation: cancelBeforeRetry.signal,
        idleConfig: { idleMs: 60_000, firstTokenMs: 60_000, cancelOnIdle: true },
        hasOutput: () => false, hasPartialText: () => false,
        beforeAttempt: () => {}, startStream: startBeforeRetry, resetForRetry: () => {},
      });
      expect(preOutcome.kind).toBe('cancelled');
      expect(startBeforeRetry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

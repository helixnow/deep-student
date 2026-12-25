/**
 * Targeted parity tests for the unified chat-pipeline execution kernel (`turn-kernel.ts`
 * + `streaming-adapter-core.ts`), verifying multi-variant drift closure and shared helpers.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatV2Emitter, SharedContext, TokenUsage, ToolResultInfo, Variant, VariantMeta } from '../../chat/api.ts';
import {
  LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED, LLM_ERROR_CODE_KEY, type ApiConfig, type LLMManager,
  type LlmModel2Streaming, type LlmOcrModels, type LlmStreamEvents, type LlmStreamHooks,
  type StandardModel2Output,
} from '../../llm/api.ts';
import type { SendContextRef } from '../../../../contracts/ipc/generated/_shared.ts';
import { ChatV2StreamingAdapter, type StreamEventSink } from '../src/llm-adapter.ts';
import { VariantStreamContext, VariantStreamingAdapter } from '../src/variant-adapter.ts';
import { runVariant } from '../src/variant-run-single.ts';
import type { VariantDependencies, VariantExecution } from '../src/variant-run-ports.ts';
import type { PersistenceBlock } from '../src/persistence-port.ts';
import type { LegacyChatMessage } from '../src/microcompact.ts';
import { resolveVisionQualityForRefs } from '../src/turn-kernel.ts';
import { resolveVisionQuality } from '../src/tool-loop.ts';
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

function createVariantExecution(variantId = 'var_1', messageId = 'msg_1'): {
  exec: VariantExecution;
  emitted: Array<{ kind: string; type?: string; blockId?: string; payload?: unknown; result?: unknown; variantId?: string | null }>;
  compactionCompleted: Array<[number, number]>;
} {
  const controller = new AbortController();
  const emitted: Array<{ kind: string; type?: string; blockId?: string; payload?: unknown; result?: unknown; variantId?: string | null }> = [];
  const compactionCompleted: Array<[number, number]> = [];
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
    emitCompactionCompleted: (before: number, after: number) => { compactionCompleted.push([before, after]); },
    emitCompactionFailed: vi.fn(),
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
  return { exec, emitted, compactionCompleted };
}

function createVariantHarness(options: {
  onStream: (
    callIndex: number,
    request: Parameters<LlmModel2Streaming['callUnifiedModel2Stream']>[0],
    hooks: LlmStreamHooks,
  ) => Promise<StandardModel2Output>;
  executeToolCalls?: (calls: readonly { id: string; name: string; arguments: unknown }[]) => Promise<ToolResultInfo[]>;
  runOverflowCompaction?: VariantDependencies['runOverflowCompaction'];
  historyRef?: { history: LegacyChatMessage[] };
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
    log: quietLog,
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
    compactForRequest: async () => false,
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
          return { cancelled: false, assistant_message: '' } as StandardModel2Output;
        }
        hooks.onContentChunk?.('Final variant answer');
        hooks.onComplete?.('Final variant answer', null);
        return { cancelled: false, assistant_message: 'Final variant answer' } as StandardModel2Output;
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
          if (callIndex === 0) throw new Error('upstream failed with status: 503');
          hooks.onContentChunk?.('Recovered on retry');
          hooks.onComplete?.('Recovered on retry', null);
          return { cancelled: false, assistant_message: 'Recovered on retry' } as StandardModel2Output;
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
          throw new Error('upstream failed with status: 503');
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
    const makeOverflowError = () => Object.assign(new Error('Context window exceeded'), {
      details: { [LLM_ERROR_CODE_KEY]: LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED, budget: { stage: 'input_guard' } },
    });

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
        if (callIndex === 0) throw makeOverflowError();
        hooks.onContentChunk?.('Succeeded after compaction');
        hooks.onComplete?.('Succeeded after compaction', null);
        return { cancelled: false, assistant_message: 'Succeeded after compaction' } as StandardModel2Output;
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
      onStream: async () => { throw makeOverflowError(); },
    });
    await expect(runVariant(
      onceHarness.deps, second.exec, 'cfg-test', null, { enableThinking: false, memoryEnabled: false },
      'Current prompt', 'sess_1', {} as SharedContext, [], { generation: 0, order: [], schemaDigest: null }, null, false,
    )).rejects.toThrow(/Context window exceeded/);
    expect(repeatOverflow).toHaveBeenCalledTimes(1);
    expect(onceHarness.requests).toHaveLength(2);
    expect(second.exec.status()).toBe('error');
  });
});

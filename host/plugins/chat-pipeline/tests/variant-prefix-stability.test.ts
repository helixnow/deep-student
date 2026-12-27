import { describe, expect, it, vi } from 'vitest';
import type { LlmStreamHooks, UnifiedModel2StreamInput } from '../../llm/api.ts';
import type { SharedContext, VariantMeta } from '../../chat/api.ts';
import { runVariant } from '../src/variant-run-single.ts';
import type { VariantDependencies, VariantExecution } from '../src/variant-run-ports.ts';
import {
  buildSystemPromptWithProfileAndAgents,
  CanvasNoteInfo,
  DEFAULT_RENDERER_CAPABILITIES,
} from '../src/prompt-builder.ts';
import { SessionToolFaceBaselines } from '../src/execution-runtime.ts';
import { emptyToolFacePrefixSnapshot, freezeToolFaceForPromptCache } from '../src/tool-face.ts';
import {
  buildBrowserScreenshotImageMessage,
  buildRetrievalPageImageMessage,
  countRequestImages,
  isBrowserScreenshotImageMessage,
} from '../src/retrieval-images.ts';
import type { LegacyChatMessage } from '../src/microcompact.ts';

function makeVariantExecution(): VariantExecution {
  let meta: VariantMeta | null = null;
  let reasoning = '';
  let content = '';
  const pendingCalls: { id: string; name: string; arguments: unknown }[] = [];
  const cancel = new AbortController();
  const emitter = {
    emitSkillInjectionAudit: vi.fn(),
    registerBlockEventMeta: vi.fn(),
    emitStartWithMeta: vi.fn(),
    emitChunk: vi.fn(),
    emitEndWithMeta: vi.fn(),
    emitErrorWithMeta: vi.fn(),
    emitToolCallPreparingWithMeta: vi.fn(),
    tryWindow: () => null,
  } as unknown as ReturnType<VariantExecution['emitter']>;
  return {
    variantId: () => 'var_1',
    modelId: () => 'cfg_1',
    messageId: () => 'msg_asst_1',
    cancelToken: () => cancel.signal,
    isCancelled: () => cancel.signal.aborted,
    cancelController: () => cancel,
    emitter: () => emitter,
    setConfigId: () => {},
    getConfigId: () => 'cfg_1',
    setMeta: value => { meta = value; },
    getMeta: () => meta,
    status: () => 'streaming',
    error: () => null,
    blockIds: () => [],
    setContentBlockId: () => {},
    setThinkingBlockId: () => {},
    getContentBlockId: () => null,
    getThinkingBlockId: () => null,
    appendContent: text => { content += text; },
    appendReasoning: text => { reasoning += text; },
    getAccumulatedContent: () => content,
    getAccumulatedReasoning: () => reasoning === '' ? null : reasoning,
    setUsage: () => {},
    getUsage: () => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0, source: 'api' }),
    addToolCall: call => { pendingCalls.push(call); },
    takeToolCalls: () => pendingCalls.splice(0, pendingCalls.length),
    addToolResult: () => {},
    getToolResults: () => [],
    incrementToolRound: () => 1,
    addInterleavedBlock: () => 0,
    appendInterleavedBlockContent: () => true,
    getInterleavedBlocks: () => [],
    setPendingReasoning: () => {},
    resetForNewRound: () => { reasoning = ''; content = ''; },
    emitStart: () => {},
    emitChunk: () => {},
    emitEnd: () => {},
    startStreaming: () => {},
    complete: () => {},
    fail: () => {},
    cancel: () => {},
    toVariant: () => ({} as never),
  };
}

describe('variant-run-single KV-cache prefix stability', () => {
  it('aligns stableSystem with execute.ts and attaches currentReasoning only to the first parallel tool call', async () => {
    const sentRequests: UnifiedModel2StreamInput[] = [];
    const registeredHooks = new Map<string, LlmStreamHooks>();
    let round = 0;

    const apiConfig = {
      id: 'cfg_1', name: 'Test', model: 'test-model', baseUrl: 'https://example.invalid/v1',
      apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: true, isEmbedding: false, isReranker: false,
    };

    const promptSources = {
      canvasNote: async () => null,
      userProfile: async () => null,
      learnerProfile: () => null,
      memoryKernel: async () => ({ kernel: 'L1 rule: be concise', delta: 'delta-1', handled: true }),
      pluginExtensions: async () => null,
      agentsInstructions: () => 'PROJECT AGENTS INSTRUCTIONS',
      activeGoal: () => 'finish review',
      insightHints: () => null,
      rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
    };

    const deps: VariantDependencies = {
      llm: {
        getApiConfigs: async () => [apiConfig as never],
        selectModelFor: async () => [apiConfig as never, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      ocr: {
        getFreeTextOcrCandidatesByPriority: async () => [],
        inspectFreeTextOcrAvailable: async () => false,
        getAvailableOcrModels: async () => [],
      } as never,
      streamEvents: {
        registerStreamHooks: (event, hooks) => { registeredHooks.set(event, hooks); },
        unregisterStreamHooks: event => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event, owner) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
        create: () => ({} as never),
      },
      model2: {
        callUnifiedModel2Stream: async input => {
          sentRequests.push(structuredClone({ ...input, sink: null, window: null }) as unknown as UnifiedModel2StreamInput);
          const hooks = registeredHooks.get(input.streamEvent);
          if (round === 0) {
            round += 1;
            hooks?.onReasoningChunk?.('shared parallel reasoning');
            hooks?.onToolCall?.({
              role: 'assistant', content: '',
              tool_call: { id: 'call_a', tool_name: 'builtin-echo', args_json: { x: 1 } },
            });
            hooks?.onToolCall?.({
              role: 'assistant', content: '',
              tool_call: { id: 'call_b', tool_name: 'builtin-echo', args_json: { x: 2 } },
            });
            hooks?.onComplete?.('', 'shared parallel reasoning');
            return { kind: 'ok' as const, value: { assistant_message: '', raw_response: null, chain_of_thought_details: null, cancelled: false } };
          }
          hooks?.onContentChunk?.('done');
          hooks?.onComplete?.('done', null);
          return { kind: 'ok' as const, value: { assistant_message: 'done', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        },
        callUnifiedModel2StreamWithConfig: async () => { throw new Error('unused'); },
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      owner: {
        getSessionMessageIdsWithConn: () => [],
        getMessagesByIdsWithConn: () => [],
      } as never,
      createManager: () => ({} as never),
      history: { loadVariantChatHistory: async () => [] } as never,
      compilePorts: {
        resolveCanonicalImages: async () => [],
        observeImages: async () => '',
        ocrImage: async () => '',
      },
      toolFace: {} as never,
      toolRounds: {
        advertisement: null,
        executeToolCalls: async (calls: readonly { id: string; name: string; arguments: unknown }[]) => calls.map(call => ({
          toolCallId: call.id, blockId: `blk_${call.id}`, toolName: call.name,
          input: call.arguments, output: { ok: true }, success: true,
        })),
      } as never,
      connection: () => ({} as never),
      windowEmitter: () => ({} as never),
      streamSinkFor: () => ({ emit: () => {} }),
      rendererCapabilities: promptSources.rendererCapabilities,
      prompt: promptSources,
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [],
        agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      compactForRequest: async () => false,
      buildRetrievalPageImageInjection: () => null,
      incrementResourceRefsWithinSave: () => {},
      triggerAutoMemoryExtraction: () => {},
      updateSessionSkillState: () => {},
      missing: () => {},
    };

    const shared: SharedContext = {};
    const options = {
      modelId: 'cfg_1',
      enableThinking: true,
      mcpToolSchemas: [{
        name: 'builtin-echo', description: 'echo',
        inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
      }],
    };
    const exec = makeVariantExecution();
    await runVariant(deps, exec, 'cfg_1', null, options, 'run parallel', 'sess_var', shared, [], emptyToolFacePrefixSnapshot(), null);

    expect(sentRequests).toHaveLength(2);

    // 1. stableSystem matches execute.ts byte-for-byte (includes AGENTS.md and memory_kernel).
    const expectedParts = buildSystemPromptWithProfileAndAgents({
      options: { ...options, model2OverrideId: 'cfg_1' },
      sources: {},
      canvasNote: null,
      userProfile: null,
      learnerProfile: null,
      memoryKernel: 'L1 rule: be concise',
      memoryDelta: 'delta-1',
      pluginExtensions: null,
      projectAgentsInstructions: 'PROJECT AGENTS INSTRUCTIONS',
      activeGoal: 'finish review',
      insightHints: null,
      rendererCapabilities: { ...DEFAULT_RENDERER_CAPABILITIES },
    });
    expect(sentRequests[0]!.systemPromptOverride).toBe(expectedParts.stableSystem);
    expect(sentRequests[1]!.systemPromptOverride).toBe(expectedParts.stableSystem);

    // 2. Parallel tool call reasoning attaches ONLY to index 0, never duplicated to index 1.
    const round2ToolCalls = sentRequests[1]!.chatHistory.filter(m => m.tool_call != null);
    expect(round2ToolCalls).toHaveLength(2);
    expect(round2ToolCalls[0]!.tool_call!.id).toBe('call_a');
    expect(round2ToolCalls[0]!.thinking_content).toBe('shared parallel reasoning');
    expect(round2ToolCalls[1]!.tool_call!.id).toBe('call_b');
    expect(round2ToolCalls[1]!.thinking_content).toBeNull();
  });

  it('does NOT execute model-emitted tool calls when disableTools=true preserves a frozen tool face', async () => {
    const registeredHooks = new Map<string, LlmStreamHooks>();
    const executeToolCalls = vi.fn(async () => []);
    const warnings: string[] = [];
    let completed = false;
    const apiConfig = {
      id: 'cfg_1', name: 'Test', model: 'test-model', baseUrl: 'https://example.invalid/v1',
      apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    };
    const deps: VariantDependencies = {
      llm: {
        getApiConfigs: async () => [apiConfig as never],
        selectModelFor: async () => [apiConfig as never, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      ocr: {
        getFreeTextOcrCandidatesByPriority: async () => [],
        inspectFreeTextOcrAvailable: async () => false,
        getAvailableOcrModels: async () => [],
      } as never,
      streamEvents: {
        registerStreamHooks: (event, hooks) => { registeredHooks.set(event, hooks); },
        unregisterStreamHooks: event => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event, owner) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
        create: () => ({} as never),
      },
      model2: {
        callUnifiedModel2Stream: async input => {
          expect(input.context.allow_tool_calls).toBe(false);
          expect(Array.isArray(input.context.custom_tools)).toBe(true);
          const hooks = registeredHooks.get(input.streamEvent);
          hooks?.onContentChunk?.('No tools allowed');
          hooks?.onToolCallStart?.('call_rogue', 'builtin-echo');
          hooks?.onToolCall?.({
            role: 'assistant', content: '',
            tool_call: { id: 'call_rogue', tool_name: 'builtin-echo', args_json: { x: 1 } },
          });
          hooks?.onComplete?.('No tools allowed', null);
          return { kind: 'ok' as const, value: { assistant_message: 'No tools allowed', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        },
        callUnifiedModel2StreamWithConfig: async () => { throw new Error('unused'); },
      },
      log: { info: () => {}, warn: msg => { warnings.push(msg); }, error: () => {}, debug: () => {} },
      readSetting: () => null,
      owner: { getSessionMessageIdsWithConn: () => [], getMessagesByIdsWithConn: () => [] } as never,
      createManager: () => ({} as never),
      history: { loadVariantChatHistory: async () => [] } as never,
      compilePorts: {
        resolveCanonicalImages: async () => [],
        observeImages: async () => '',
        ocrImage: async () => '',
      },
      toolFace: {
        loadSchemas: () => [{ type: 'function', function: { name: 'builtin-echo', parameters: { type: 'object', properties: {} } } }],
      } as never,
      toolRounds: { advertisement: null, executeToolCalls } as never,
      connection: () => ({} as never),
      windowEmitter: () => ({} as never),
      streamSinkFor: () => ({ emit: () => {} }),
      rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [],
        agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      compactForRequest: async () => false,
      buildRetrievalPageImageInjection: () => null,
      incrementResourceRefsWithinSave: () => {},
      triggerAutoMemoryExtraction: () => {},
      updateSessionSkillState: () => {},
      missing: () => {},
    };
    const baseExec = makeVariantExecution();
    const exec: VariantExecution = { ...baseExec, complete: () => { completed = true; } };
    const baseline = { generation: 0, order: ['builtin-echo'], schemaDigest: 'abc' };

    await runVariant(deps, exec, 'cfg_1', null, { modelId: 'cfg_1', disableTools: true }, 'hi', 'sess_var_disabled', {}, [], baseline, null);

    expect(executeToolCalls).not.toHaveBeenCalled();
    expect(completed).toBe(true);
    expect(warnings.some(msg => msg.includes('disableTools=true') && msg.includes('builtin-echo'))).toBe(true);
  });

  it('evicts oldest browser screenshots mid-turn when RAG page images shrink remaining imageBudget', async () => {
    const sentRequests: UnifiedModel2StreamInput[] = [];
    const registeredHooks = new Map<string, LlmStreamHooks>();
    let round = 0;

    const apiConfig = {
      id: 'cfg_mm', name: 'Vision', model: 'vision-model', baseUrl: 'https://example.invalid/v1',
      apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: true, isReasoning: false, isEmbedding: false, isReranker: false,
    };

    // Seed 5 base images in history so with DEFAULT_IMAGE_BUDGET = 8, available screenshot slots = 3.
    const baseHistory: LegacyChatMessage[] = [{
      role: 'user',
      content: 'seed images',
      image_base64: ['B1', 'B2', 'B3', 'B4', 'B5'],
    }];
    // Pin all 5 base images so compileFrozenContext keeps all 5 (5 + 3 screenshots = 8 = imageBudget).
    baseHistory[0]!.metadata = {
      canonicalContent: [0, 1, 2, 3, 4].map(i => ({
        type: 'image_ref', image_id: `base_${i}`, mime_type: 'image/png', pinned: true, retrieval_hit: false,
      })),
    };

    const deps = {
      llm: {
        getApiConfigs: async () => [apiConfig as never],
        selectModelFor: async () => [apiConfig as never, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      ocr: {
        getFreeTextOcrCandidatesByPriority: async () => [],
        inspectFreeTextOcrAvailable: async () => false,
        getAvailableOcrModels: async () => [],
      } as never,
      streamEvents: {
        registerStreamHooks: (event: string, hooks: LlmStreamHooks) => { registeredHooks.set(event, hooks); },
        unregisterStreamHooks: (event: string) => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event: string, owner: LlmStreamHooks) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
        create: () => ({} as never),
      },
      model2: {
        callUnifiedModel2Stream: async (input: UnifiedModel2StreamInput) => {
          sentRequests.push(structuredClone({ ...input, isDeliveryCurrent: undefined, sink: null, window: null }) as unknown as UnifiedModel2StreamInput);
          const hooks = registeredHooks.get(input.streamEvent);
          round += 1;
          if (round <= 3) {
            hooks?.onToolCall?.({
              role: 'assistant', content: '',
              tool_call: { id: `call_shot_${round}`, tool_name: 'builtin-browser_screenshot', args_json: {} },
            });
            hooks?.onComplete?.('', null);
            return { kind: 'ok' as const, value: { assistant_message: '', raw_response: null, chain_of_thought_details: null, cancelled: false } };
          }
          if (round === 4) {
            hooks?.onToolCall?.({
              role: 'assistant', content: '',
              tool_call: { id: 'call_rag_4', tool_name: 'builtin-rag_search', args_json: { q: 'doc' } },
            });
            hooks?.onComplete?.('', null);
            return { kind: 'ok' as const, value: { assistant_message: '', raw_response: null, chain_of_thought_details: null, cancelled: false } };
          }
          hooks?.onContentChunk?.('final answer');
          hooks?.onComplete?.('final answer', null);
          return { kind: 'ok' as const, value: { assistant_message: 'final answer', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        },
        callUnifiedModel2StreamWithConfig: async () => { throw new Error('unused'); },
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      owner: { getSessionMessageIdsWithConn: () => [], getMessagesByIdsWithConn: () => [] } as never,
      createManager: () => ({} as never),
      history: {
        loadVariantChatHistory: async () => structuredClone(baseHistory),
        evidence: { verifyPayload: () => true, current: (_session: string, resourceId: string) => ({ resourceId, revision: 'current' }) },
      } as never,
      compilePorts: {
        resolveCanonicalImages: async () => [],
        observeImages: async () => '',
        ocrImage: async () => '',
      },
      toolFace: {} as never,
      toolRounds: {
        advertisement: null,
        executeToolCalls: async (calls: readonly { id: string; name: string; arguments: unknown }[]) => calls.map(call => ({
          toolCallId: call.id, blockId: `blk_${call.id}`, toolName: call.name,
          input: call.arguments, output: call.name === 'builtin-rag_search'
            ? { sources: [{ evidence: { resourceId: 'res_pages', revision: 'current', payloadHash: 'page' } }] }
            : { ok: true }, success: true,
        })),
      } as never,
      connection: () => ({} as never),
      windowEmitter: () => ({} as never),
      streamSinkFor: () => ({ emit: () => {} }),
      rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [],
        agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      compactForRequest: async () => false,
      buildRetrievalPageImageInjection: (results: readonly { toolName: string; toolCallId?: string | null }[]) => {
        if (!results.some(r => r.toolName === 'builtin-rag_search')) return null;
        return buildRetrievalPageImageMessage([
          [{ toolCallId: 'call_rag_4', blobHash: 'h1', citationTag: '[1]', title: 'P1', pageIndex: 0, resourceId: null, sourceId: null }, { mimeType: 'image/png', base64: 'RAG1' }],
          [{ toolCallId: 'call_rag_4', blobHash: 'h2', citationTag: '[2]', title: 'P2', pageIndex: 1, resourceId: null, sourceId: null }, { mimeType: 'image/png', base64: 'RAG2' }],
        ]);
      },
      buildBrowserScreenshotImageInjection: async (results: readonly { toolName: string; toolCallId?: string | null }[]) => {
        const shot = results.find(r => r.toolName === 'builtin-browser_screenshot');
        if (!shot) return null;
        return buildBrowserScreenshotImageMessage(
          {
            toolCallId: shot.toolCallId!,
            artifactPath: `/tmp/${shot.toolCallId}.png`,
            url: `https://example.com/${shot.toolCallId}`,
            mimeType: 'image/png',
            width: 800,
            height: 600,
            annotated: false,
            locator: null,
          },
          { mimeType: 'image/png', base64: `SHOT_${shot.toolCallId}` },
        );
      },
      incrementResourceRefsWithinSave: () => {},
      triggerAutoMemoryExtraction: () => {},
      updateSessionSkillState: () => {},
      missing: () => {},
    } as unknown as VariantDependencies;

    const options = {
      modelId: 'cfg_mm',
      enableThinking: false,
      mcpToolSchemas: [
        { name: 'builtin-browser_screenshot', description: 'shot', inputSchema: { type: 'object', properties: {} } },
        { name: 'builtin-rag_search', description: 'rag', inputSchema: { type: 'object', properties: {} } },
      ],
    };
    const exec = makeVariantExecution();
    await runVariant(deps, exec, 'cfg_mm', null, options, 'browse then rag', 'sess_var_evict', {}, [], emptyToolFacePrefixSnapshot(), null);

    expect(sentRequests).toHaveLength(5);
    // Before RAG (request 4): 5 base + 3 screenshots = 8 images.
    const req4History = sentRequests[3]!.chatHistory as unknown as LegacyChatMessage[];
    expect(req4History.filter(isBrowserScreenshotImageMessage)).toHaveLength(3);
    expect(countRequestImages(req4History)).toBe(8);

    // After RAG adds 2 page images (request 5): remaining screenshot budget shrinks to 1,
    // so the 2 oldest screenshots MUST be evicted and total images MUST stay <= 8!
    const req5History = sentRequests[4]!.chatHistory as unknown as LegacyChatMessage[];
    const remainingShots = req5History.filter(isBrowserScreenshotImageMessage);
    expect(remainingShots).toHaveLength(1);
    expect(remainingShots[0]!.content).toContain('call_shot_3');
    expect(countRequestImages(req5History)).toBe(8);
  });

  it('refills SessionToolFaceBaselines on initial variant tool build and updates cache after load_skills progressive disclosure', async () => {
    const sentRequests: UnifiedModel2StreamInput[] = [];
    const registeredHooks = new Map<string, LlmStreamHooks>();
    let round = 0;

    const apiConfig = {
      id: 'cfg_var_cache', name: 'VarCache', model: 'test-model', baseUrl: 'https://example.invalid/v1',
      apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    };

    const loadSkillsSchema = {
      name: 'builtin-load_skills',
      description: 'load skills',
      inputSchema: { type: 'object', properties: { skills: { type: 'array' } }, required: ['skills'] },
    };
    const askUserSchema = {
      name: 'builtin-ask_user',
      description: 'ask user',
      inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    };

    const initialPrepared = [{
      type: 'function',
      function: {
        name: 'builtin-load_skills',
        description: 'load skills',
        parameters: { type: 'object', properties: { skills: { type: 'array' } }, required: ['skills'] },
      },
    }];
    const initialDigest = freezeToolFaceForPromptCache(structuredClone(initialPrepared), [], new Map());
    expect(initialDigest).not.toBeNull();

    const persisted = new Map<string, { generation: number; order: string[]; schemaDigest: string | null }>([
      ['sess_var_cache', { generation: 0, order: ['builtin-load_skills'], schemaDigest: initialDigest }],
    ]);
    const toolFace = new SessionToolFaceBaselines(
      () => ({
        getToolFacePrefix: sessionId => {
          const entry = persisted.get(sessionId);
          return entry === undefined ? null : structuredClone(entry);
        },
        advanceToolFacePrefix: (sessionId, snapshot) => {
          persisted.set(sessionId, structuredClone(snapshot));
        },
      }),
      { warn: () => {}, info: () => {} },
    );
    const storeSchemasSpy = vi.spyOn(toolFace, 'storeSchemas');

    const deps = {
      llm: {
        getApiConfigs: async () => [apiConfig as never],
        selectModelFor: async () => [apiConfig as never, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      ocr: {
        getFreeTextOcrCandidatesByPriority: async () => [],
        inspectFreeTextOcrAvailable: async () => false,
        getAvailableOcrModels: async () => [],
      } as never,
      streamEvents: {
        registerStreamHooks: (event: string, hooks: LlmStreamHooks) => { registeredHooks.set(event, hooks); },
        unregisterStreamHooks: (event: string) => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event: string, owner: LlmStreamHooks) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
        create: () => ({} as never),
      },
      model2: {
        callUnifiedModel2Stream: async (input: UnifiedModel2StreamInput) => {
          sentRequests.push(structuredClone({ ...input, sink: null, window: null }) as unknown as UnifiedModel2StreamInput);
          const hooks = registeredHooks.get(input.streamEvent);
          if (round === 0) {
            round += 1;
            hooks?.onToolCall?.({
              role: 'assistant', content: '',
              tool_call: { id: 'call_load_1', tool_name: 'builtin-load_skills', args_json: { skills: ['interaction'] } },
            });
            hooks?.onComplete?.('', null);
            return { kind: 'ok' as const, value: { assistant_message: '', raw_response: null, chain_of_thought_details: null, cancelled: false } };
          }
          hooks?.onContentChunk?.('done');
          hooks?.onComplete?.('done', null);
          return { kind: 'ok' as const, value: { assistant_message: 'done', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        },
        callUnifiedModel2StreamWithConfig: async () => { throw new Error('unused'); },
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      owner: { getSessionMessageIdsWithConn: () => [], getMessagesByIdsWithConn: () => [] } as never,
      createManager: () => ({} as never),
      history: { loadVariantChatHistory: async () => [] } as never,
      compilePorts: {
        resolveCanonicalImages: async () => [],
        observeImages: async () => '',
        ocrImage: async () => '',
      },
      toolFace,
      toolRounds: {
        advertisement: null,
        executeToolCalls: async (calls: readonly { id: string; name: string; arguments: unknown }[]) => calls.map(call => ({
          toolCallId: call.id,
          blockId: `blk_${call.id}`,
          toolName: call.name,
          input: call.arguments,
          output: { result: { loaded_skill_ids: ['interaction'] } },
          success: true,
        })),
      } as never,
      connection: () => ({} as never),
      windowEmitter: () => ({} as never),
      streamSinkFor: () => ({ emit: () => {} }),
      rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [],
        agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      compactForRequest: async () => false,
      buildRetrievalPageImageInjection: () => null,
      incrementResourceRefsWithinSave: () => {},
      triggerAutoMemoryExtraction: () => {},
      updateSessionSkillState: () => {},
      missing: () => {},
    } as unknown as VariantDependencies;

    const baseline = toolFace.load('sess_var_cache');
    expect(toolFace.loadSchemas('sess_var_cache')).toEqual([]);

    const options = {
      modelId: 'cfg_var_cache',
      enableThinking: false,
      mcpToolSchemas: [loadSkillsSchema],
      skillContents: { interaction: '# Interaction skill' },
      skillEmbeddedTools: { interaction: [askUserSchema] },
    };
    const exec = makeVariantExecution();
    await runVariant(deps, exec, 'cfg_var_cache', null, options, 'use interaction skill', 'sess_var_cache', {}, [], baseline, null);

    expect(sentRequests).toHaveLength(2);
    // Called once on initial build (refilling post-restart cache even though digest matched baseline)
    // and once after load_skills progressive disclosure with the expanded tool face & updated digest.
    expect(storeSchemasSpy).toHaveBeenCalledTimes(2);
    expect(storeSchemasSpy.mock.calls[0]?.[2]).toBe(initialDigest);
    expect(storeSchemasSpy.mock.calls[1]?.[2]).not.toBe(initialDigest);
    expect(storeSchemasSpy.mock.calls[1]?.[2]).toBeTruthy();

    const cachedNames = (toolFace.loadSchemas('sess_var_cache') as { function?: { name?: string } }[])
      .map(tool => tool.function?.name);
    expect(cachedNames).toEqual(['builtin-load_skills', 'builtin-ask_user']);
  });

  it('injects identical companion snapshots across parallel variants and mutates only the current user message tail across Note A -> Mindmap B -> Close', async () => {
    const sentByTurn: Array<{ variantId: string; request: UnifiedModel2StreamInput }[]> = [];
    const registeredHooks = new Map<string, LlmStreamHooks>();
    const apiConfigs = [
      {
        id: 'cfg_v1', name: 'Model 1', model: 'model-v1', baseUrl: 'https://example.invalid/v1',
        apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
      },
      {
        id: 'cfg_v2', name: 'Model 2', model: 'model-v2', baseUrl: 'https://example.invalid/v1',
        apiKey: 'k', modelAdapter: 'general', enabled: true, isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
      },
    ];

    let activeTurnBucket: { variantId: string; request: UnifiedModel2StreamInput }[] = [];
    const companionResolver = vi.fn(async (compile: { options: Record<string, unknown> }) => {
      const comp = compile.options.companion as { kind?: string; id?: string; selectedNodeId?: string; dirty?: boolean } | undefined;
      if (!comp) return null;
      if (comp.kind === 'note') {
        return new CanvasNoteInfo(comp.id!, 'Note A', '错误句：光在水中传播速度大于真空', {
          kind: 'note',
          revision: '2026-12-01T08:00:00.000Z',
          dirty: Boolean(comp.dirty),
        });
      }
      return new CanvasNoteInfo(comp.id!, 'Map B', '{"version":"1.0"}', {
        kind: 'mindmap',
        revision: '2026-12-01T08:10:00.000Z',
        nodeCount: 3,
        selectedNode: {
          id: comp.selectedNodeId ?? 'node_b1',
          text: '折射率越大约等于光速越快',
          ancestry: [{ id: 'root', text: '几何光学' }],
        },
        outlineLines: ['- [root] 几何光学', '  - [node_b1] 折射率越大约等于光速越快'],
      });
    });

    let currentVariantTag = 'var_1';
    const deps: VariantDependencies = {
      llm: {
        getApiConfigs: async () => apiConfigs as never,
        selectModelFor: async () => [apiConfigs[0] as never, false],
        requestCancelStream: async () => {},
        clearCancelStream: async () => {},
        clearCancelArtifacts: async () => {},
      } as never,
      ocr: {
        getFreeTextOcrCandidatesByPriority: async () => [],
        inspectFreeTextOcrAvailable: async () => false,
        getAvailableOcrModels: async () => [],
      } as never,
      streamEvents: {
        registerStreamHooks: (event, hooks) => { registeredHooks.set(event, hooks); },
        unregisterStreamHooks: event => { registeredHooks.delete(event); },
        unregisterStreamHooksIfOwner: (event, owner) => {
          if (registeredHooks.get(event) === owner) { registeredHooks.delete(event); return true; }
          return false;
        },
        create: () => ({} as never),
      },
      model2: {
        callUnifiedModel2Stream: async input => {
          activeTurnBucket.push({
            variantId: currentVariantTag,
            request: structuredClone({ ...input, sink: null, window: null }) as unknown as UnifiedModel2StreamInput,
          });
          const hooks = registeredHooks.get(input.streamEvent);
          hooks?.onContentChunk?.('reviewed');
          hooks?.onComplete?.('reviewed', null);
          return { kind: 'ok' as const, value: { assistant_message: 'reviewed', raw_response: null, chain_of_thought_details: null, cancelled: false } };
        },
        callUnifiedModel2StreamWithConfig: async () => { throw new Error('unused'); },
      },
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      readSetting: () => null,
      owner: { getSessionMessageIdsWithConn: () => [], getMessagesByIdsWithConn: () => [] } as never,
      createManager: () => ({} as never),
      history: {
        loadVariantChatHistory: async () => [{
          role: 'user',
          content: '上一轮历史提问（不含伴随注入块）',
        } as LegacyChatMessage],
      } as never,
      compilePorts: {
        resolveCanonicalImages: async () => [],
        observeImages: async () => '',
        ocrImage: async () => '',
      },
      toolFace: {} as never,
      toolRounds: null,
      connection: () => ({} as never),
      windowEmitter: () => ({} as never),
      streamSinkFor: () => ({ emit: () => {} }),
      rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
      prompt: {
        canvasNote: compile => companionResolver(compile as unknown as { options: Record<string, unknown> }),
        userProfile: async () => null,
        learnerProfile: () => null,
        memoryKernel: async () => ({ kernel: 'L1 rule: keep original sentence visible', delta: null, handled: true }),
        pluginExtensions: async () => null,
        agentsInstructions: () => 'PROJECT AGENTS',
        activeGoal: () => null,
        insightHints: () => null,
        rendererCapabilities: () => ({ ...DEFAULT_RENDERER_CAPABILITIES }),
      },
      loadEffectiveSkillState: () => ({
        manualPinnedSkillIds: [], modeRequiredBundleIds: [],
        agenticSessionSkillIds: [], branchLocalSkillIds: [], version: 0,
      }),
      compactForRequest: async () => false,
      buildRetrievalPageImageInjection: () => null,
      incrementResourceRefsWithinSave: () => {},
      triggerAutoMemoryExtraction: () => {},
      updateSessionSkillState: () => {},
      missing: () => {},
    };

    const runTwoVariantsForTurn = async (messageId: string, promptText: string, companionOpt: Record<string, unknown>) => {
      activeTurnBucket = [];
      for (const [variantId, cfgId] of [['var_1', 'cfg_v1'], ['var_2', 'cfg_v2']] as const) {
        currentVariantTag = variantId;
        const base = makeVariantExecution();
        const exec: VariantExecution = {
          ...base,
          variantId: () => variantId,
          modelId: () => cfgId,
          messageId: () => messageId,
        };
        await runVariant(
          deps,
          exec,
          cfgId,
          null,
          { enableThinking: false, disableTools: true, ...companionOpt } as never,
          promptText,
          'sess_multi_comp',
          {},
          [],
          emptyToolFacePrefixSnapshot(),
          null,
        );
      }
      sentByTurn.push(activeTurnBucket);
    };

    await runTwoVariantsForTurn('msg_asst_t1', '帮我审阅当前笔记', {
      canvasNoteId: 'note_a',
      companion: { kind: 'note', id: 'note_a', dirty: true },
    });
    await runTwoVariantsForTurn('msg_asst_t2', '再看看这张导图节点', {
      canvasNoteId: 'stale_note_a',
      companion: { kind: 'mindmap', id: 'map_b', selectedNodeId: 'node_b1' },
    });
    await runTwoVariantsForTurn('msg_asst_t3', '总结这两个物理概念', {});

    const [t1, t2, t3] = sentByTurn;
    expect(t1).toHaveLength(2);
    expect(t2).toHaveLength(2);
    expect(t3).toHaveLength(2);

    // System prompt is byte-identical across both variants AND across all 3 turns
    const stablePrefix = t1![0]!.request.systemPromptOverride;
    for (const turn of [t1!, t2!, t3!]) {
      for (const entry of turn) {
        expect(entry.request.systemPromptOverride).toBe(stablePrefix);
        expect(entry.request.chatHistory[0]?.content).toBe('上一轮历史提问（不含伴随注入块）');
      }
    }

    // Both variants see byte-identical current user message tail per turn
    expect(t1![0]!.request.chatHistory.at(-1)?.content).toBe(t1![1]!.request.chatHistory.at(-1)?.content);
    expect(t1![0]!.request.chatHistory.at(-1)?.content).toContain('<canvas_note>');
    expect(t1![0]!.request.chatHistory.at(-1)?.content).toContain('光在水中传播速度大于真空');

    expect(t2![0]!.request.chatHistory.at(-1)?.content).toBe(t2![1]!.request.chatHistory.at(-1)?.content);
    expect(t2![0]!.request.chatHistory.at(-1)?.content).toContain('<companion_mindmap>');
    expect(t2![0]!.request.chatHistory.at(-1)?.content).not.toContain('<canvas_note>');
    expect(t2![0]!.request.chatHistory.at(-1)?.content).toContain('折射率越大约等于光速越快');

    expect(t3![0]!.request.chatHistory.at(-1)?.content).toBe(t3![1]!.request.chatHistory.at(-1)?.content);
    expect(t3![0]!.request.chatHistory.at(-1)?.content).not.toContain('<canvas_note>');
    expect(t3![0]!.request.chatHistory.at(-1)?.content).not.toContain('<companion_mindmap>');
  });
});

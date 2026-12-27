/** multi_variant.rs:1067 execute_single_variant_with_config — one variant's stream and tool loop
 * over the unified turn kernel and the L04 VariantExecutionContext.
 */
import type { VariantHistoryBatch } from './history-loader.ts';
import {
  ChatV2Error, variantRetryResult, type CanonicalContentPart, type SharedContext, type TokenUsage,
  type ToolResultInfo, type VariantMeta,
} from '../../chat/api.ts';
import type { ApiConfig, LlmStreamHooks } from '../../llm/api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { McpToolSchema, SkillStateSnapshot } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import type { SendContextRef } from '../../../../contracts/ipc/generated/_shared.ts';
import type { WindowRef } from '../../../kernel/api.ts';
import { preBudgetOutput } from '../../../kernel/agent-api.ts';
import { compareUtf8, rustTrim } from '../../../platform/util/portable.ts';
import type { PipelineSendRequest } from '../api.ts';
import { PipelineContext } from './pipeline-context.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { compileFrozenContext } from './context-compiler.ts';
import { freezeExecutionContext } from './freeze-execution.ts';
import { buildCanonicalCurrentContent } from './execute.ts';
import { PromptBuilder } from './prompt-builder.ts';
import { normalizeSendCompanionOptions } from './companion-context.ts';
import { bindStreamingSink } from './stream-sink.ts';
import { VariantStreamingAdapter, type VariantMessageBlock, type VariantStreamHost } from './variant-adapter.ts';
import type { StreamEventMeta, StreamingToolCall } from './llm-adapter.ts';
import { buildRunScopedStreamEvent } from './parallel-exec.ts';
import { effectiveMaxToolRounds } from './constants.ts';
import { budgetEvidenceRows, projectToolDelivery, needsToolEvidence } from './tool-evidence.ts';
import { modelToolOutput } from './history-replay.ts';
import { messageForModel2 } from './unified-text-stream.ts';
import {
  loadStreamIdleConfig, needsExtendedFirstTokenWindow, sinkUntilAbandoned,
  StreamActivity, StreamTimeoutError,
} from './stream-watchdog.ts';
import { buildSkillToolContractOptions, hasInvokeToolInSchemas } from './tool-round.ts';
import {
  assignToolRoundReasoningItems, mergeRoundResultsInCallOrder, type ToolFacePrefixSnapshot,
} from './tool-face.ts';
import {
  anchoredSkillIdsInHistory, buildTransientSkillMessagesWithAudit, insertSkillMessagesAfterToolResult,
  insertTransientSkillMessages, type SessionSkillState, type SkillInjectionAudit,
} from './skill-injection.ts';
import { projectRequestImages } from './images.ts';
import {
  budgetRoundImages, buildBrowserScreenshotImageInjection, countRequestImages, insertRetrievalPageImageMessage,
  isBrowserScreenshotImageMessage, RetrievalPageImageBudget,
} from './retrieval-images.ts';
import { toWireTokenUsage } from './token-usage.ts';
import { foldHistoricalBrowserSnapshots } from './browser-snapshot-folding.ts';
import { sourceUserBeforeAssistant, sourceUserCanonicalBeforeAssistant } from './multi-variant.ts';
import type { VariantDependencies, VariantExecution } from './variant-run-ports.ts';
import {
  applyBrowserScreenshotToMessages, applyFrozenToolFace, applyProgressiveSkillDisclosure,
  bindAdapterStreamHooks, buildPromptPartsFromSources, errorMessage, executeStreamWithRetry,
  filterAndPrepareMcpSchemas, loadMcpToolPolicy, resolveBrowserScreenshotForRound,
  resolveVisionQualityForRefs, runTurnExecutionLoop, seedBaseLlmContext,
  tryCompactionOrOverflowRecovery, type McpToolRoute, type StreamRoundOutcome,
  type TurnPrepareResult, type TurnTransition,
} from './turn-kernel.ts';

function stateFromSnapshot(snapshot: SkillStateSnapshot): SessionSkillState {
  return {
    manualPinnedSkillIds: snapshot.manualPinnedSkillIds ?? [],
    modeRequiredBundleIds: snapshot.modeRequiredBundleIds ?? [],
    agenticSessionSkillIds: snapshot.agenticSessionSkillIds ?? [],
    branchLocalSkillIds: snapshot.branchLocalSkillIds ?? [],
    version: snapshot.version,
  };
}

function withAddedBranchLocalSkills(state: SessionSkillState, ids: readonly string[]): SessionSkillState {
  const branch = [...state.branchLocalSkillIds];
  for (const id of ids) if (!branch.includes(id)) branch.push(id);
  return { ...state, branchLocalSkillIds: [...new Set(branch.sort(compareUtf8))], version: state.version + 1 };
}

/** Adapter host over the L04 VariantExecutionContext (variant_adapter.rs drives ctx directly). */
class VariantHostBridge implements VariantStreamHost {
  private readonly ctx: VariantExecution;
  private readonly sink: ReturnType<typeof bindStreamingSink>;
  constructor(ctx: VariantExecution) { this.ctx = ctx; this.sink = bindStreamingSink(ctx.emitter()); }
  get variantId(): string { return this.ctx.variantId(); }
  get messageId(): string { return this.ctx.messageId(); }
  addInterleavedBlock(block: VariantMessageBlock): number {
    return this.ctx.addInterleavedBlock({
      id: block.id, messageId: block.messageId, type: block.blockType, status: block.status,
      content: block.content, startedAt: block.startedAt, endedAt: block.endedAt,
      firstChunkAt: block.firstChunkAt, blockIndex: block.blockIndex,
    });
  }
  appendInterleavedBlockContent(blockId: string, text: string): boolean { return this.ctx.appendInterleavedBlockContent(blockId, text); }
  getThinkingBlockId(): string | null { return this.ctx.getThinkingBlockId(); }
  getContentBlockId(): string | null { return this.ctx.getContentBlockId(); }
  setThinkingBlockId(id: string): void { this.ctx.setThinkingBlockId(id); }
  setContentBlockId(id: string): void { this.ctx.setContentBlockId(id); }
  appendContent(text: string): void { this.ctx.appendContent(text); }
  appendReasoning(text: string): void { this.ctx.appendReasoning(text); }
  addToolCall(call: StreamingToolCall): void { this.ctx.addToolCall(call); }
  takeToolCalls(): StreamingToolCall[] { return this.ctx.takeToolCalls(); }
  setUsage(usage: TokenUsage): void { this.ctx.setUsage(toWireTokenUsage(usage)); }
  resetForNewRound(): void { this.ctx.resetForNewRound(); }
  emitToolCallPreparingStart(toolCallId: string, toolName: string, blockId: string, metadata?: StreamEventMeta): void {
    this.sink.emitToolCallPreparingStart(this.messageId, toolCallId, toolName, blockId, {
      variantId: this.variantId, skillStateVersion: metadata?.skillStateVersion ?? null, roundId: metadata?.roundId ?? null,
    });
  }
  emitStart(type: string, blockId: string, payload: unknown | null): void { this.ctx.emitStart(type, blockId, payload); }
  emitChunk(type: string, blockId: string, chunk: string): void { this.ctx.emitChunk(type, blockId, chunk); }
  emitEnd(type: string, blockId: string, result: unknown | null): void { this.ctx.emitEnd(type, blockId, result); }
  emitError(type: string, blockId: string, error: string): void {
    this.sink.emitError(type, blockId, error, { variantId: this.variantId, skillStateVersion: null, roundId: null });
  }
}

async function resolveApiConfigById(deps: VariantDependencies, key: string | null | undefined): Promise<ApiConfig | null> {
  if (key == null) return null;
  const trimmed = rustTrim(key);
  if (trimmed === '') return null;
  let configs: ApiConfig[];
  try { configs = await deps.llm.getApiConfigs(); }
  catch (error) {
    deps.log.warn(`[ChatV2::pipeline] resolve_api_config_by_id: failed to load API configs (key=${trimmed}): ${errorMessage(error)}; falling back to defaults`);
    return null;
  }
  return configs.find(config => config.id === trimmed) ?? configs.find(config => config.model === trimmed) ?? null;
}

/** multi_variant.rs:2061 build_system_prompt_with_shared_context — aligned with execute.ts for byte-identical stableSystem prefix. */
async function buildPrompt(
  deps: VariantDependencies,
  compile: PipelineContext,
  options: PipelineContext['options'],
  shared: SharedContext,
) {
  const sources = deps.prompt;
  const advertisement = deps.toolRounds?.advertisement ?? null;
  if (sources === undefined) {
    if (normalizeSendCompanionOptions(options) !== null) {
      deps.missing('canvas note source (variant)', 'canvas note is not injected for variants');
    }
    if (options.memoryEnabled !== false) deps.missing('memory profile (variant)', 'user profile is not injected for variants');
    deps.missing('VfsTodoRepo.get_active_todo_summary', 'active todo summary is not injected for variants');
    return new PromptBuilder(options.systemPromptOverride).withSharedContext(shared).withOptions(options, advertisement)
      .withCanvasNote(null).withUserProfile(null).withActiveTodos(null).withActiveGoal(null)
      .withRendererCapabilities(deps.rendererCapabilities()).buildSplit();
  }
  return buildPromptPartsFromSources(sources, compile, options, { shared, advertisement });
}

/** multi_variant.rs:2270 */
function compactionExcludeIds(deps: VariantDependencies, sessionId: string, assistantId: string): string[] {
  const conn = deps.connection();
  const messages = deps.owner.getMessagesByIdsWithConn(conn, sessionId, deps.owner.getSessionMessageIdsWithConn(conn, sessionId));
  const user = sourceUserBeforeAssistant(messages, assistantId);
  return user ? [assistantId, user.id] : [assistantId];
}

interface VariantTurnState {
  deps: VariantDependencies;
  ctx: VariantExecution;
  compile: PipelineContext;
  options: PipelineContext['options'];
  sessionId: string;
  window: WindowRef | null;
  hasSourceUser: boolean;
  reservation: variantRetryResult.Reservation | undefined;
  checkTarget(): void;
  systemPrompt: string;
  enableThinking: boolean;
  maxInput: number | null;
  disableTools: boolean;
  userDisabledTools: boolean;
  maxToolRounds: number | null;
  wrapConfig: ApiConfig | null;
  adapter: VariantStreamingAdapter;
  context: Record<string, JsonValue>;
  messages: LegacyChatMessage[];
  historyPrefixLen: number;
  pageBudget: RetrievalPageImageBudget | null;
  seedImageBudget: number | null;
  mapping: Map<string, McpToolRoute>;
  whitelist: string[];
  blacklist: string[];
  frozenOrder: string[];
  frozenSchemas: Map<string, unknown>;
  variantDigest: string | null;
  skillState: SessionSkillState;
  injectedSkills: Set<string>;
  audit: SkillInjectionAudit;
  tailProxy: boolean;
  compactionCheckedRound: number | null;
  overflowRecoveryAttempted: boolean;
}

interface PreparedVariantRound {
  roundId: string;
  streamEvent: string;
  activity: StreamActivity;
  hooks: LlmStreamHooks;
  foldedMessages: LegacyChatMessage[];
  idle: { idleMs: number; firstTokenMs: number; cancelOnIdle: boolean };
}

/** multi_variant.rs:1067 execute_single_variant_with_config */
export async function runVariant(
  deps: VariantDependencies,
  ctx: VariantExecution,
  configId: string,
  variantMeta: VariantMeta | null,
  inputOptions: PipelineContext['options'],
  userContent: string,
  sessionId: string,
  shared: SharedContext,
  contextRefs: SendContextRef[],
  baseline: ToolFacePrefixSnapshot,
  window: WindowRef | null,
  hasSourceUser = true,
  reservation?: variantRetryResult.Reservation,
  historyBatch?: VariantHistoryBatch,
): Promise<void> {
  const { log, owner } = deps;
  const maxToolRounds = effectiveMaxToolRounds(inputOptions.maxToolRecursion);
  let options = structuredClone(inputOptions);
  normalizeSendCompanionOptions(options);
  options.modelId = configId;
  options.model2OverrideId = configId;
  if (ctx.isCancelled()) { ctx.cancel(); return; }
  ctx.startStreaming();

  const compile = new PipelineContext({
    sessionId, content: userContent, options, assistantMessageId: ctx.messageId(), userContextRefs: contextRefs,
  } as PipelineSendRequest);
  compile.initContextSnapshot(log);
  compile.setCancellationToken(ctx.cancelToken());
  if (hasSourceUser && contextRefs.length === 0) {
    const conn = deps.connection();
    const historyMsgs = owner.getMessagesByIdsWithConn(conn, sessionId, owner.getSessionMessageIdsWithConn(conn, sessionId));
    const canonical = sourceUserCanonicalBeforeAssistant(historyMsgs, ctx.messageId());
    if (canonical !== null) {
      const kept: CanonicalContentPart[] = canonical.filter(part => part.type !== 'derived_artifact_ref');
      kept.push(...(variantMeta?.canonicalArtifacts ?? []));
      compile.canonicalContent = kept;
    }
  }
  await freezeExecutionContext(compile, deps.llm, deps.ocr, () => buildCanonicalCurrentContent(compile, null), log);
  options = structuredClone(compile.options);
  const parts = await buildPrompt(deps, compile, options, shared);
  compile.turnVolatileContext = parts.turnVolatile;
  const checkTarget = () => {
    if (reservation) variantRetryResult.checkRound(deps.connection(), reservation, ctx.variantId());
  };
  compile.chatHistory = await deps.history.loadVariantChatHistory(sessionId, ctx.messageId(), hasSourceUser, compile, historyBatch);
  await compileFrozenContext(compile, deps.compilePorts, log, checkTarget);

  const meta: VariantMeta = structuredClone(variantMeta ?? {});
  meta.executionSnapshot = compile.executionSnapshot;
  const artifacts = compile.canonicalContent.filter(part => part.type === 'derived_artifact_ref');
  if (artifacts.length > 0) meta.canonicalArtifacts = artifacts; else delete meta.canonicalArtifacts;
  ctx.setMeta(meta);
  if (ctx.isCancelled()) { ctx.cancel(); return; }

  const snapshot = compile.executionSnapshot;
  const seed = snapshot !== null && snapshot.resolvedModelIsMultimodal
    ? [snapshot.generationPlan.imageBudget, compile.attachedCanonicalBlobHashes] as const : null;
  const history = compile.chatHistory;
  compile.chatHistory = [];
  if (compile.compiledCurrentUserMessage === null) throw new ChatV2Error('Other', 'variant user message was not compiled');

  const enableThinking = options.enableThinking ?? true;
  const hasTools = (options.mcpToolSchemas?.length ?? 0) > 0;
  const userDisabledTools = options.disableTools === true;
  const disableTools = userDisabledTools || !hasTools;
  const baseHistoryLen = history.length;
  const messages: LegacyChatMessage[] = [...history, compile.compiledCurrentUserMessage];
  const pageBudget = seed === null ? null : new RetrievalPageImageBudget(seed[0], countRequestImages(messages), seed[1]);
  const wrapConfig = await resolveApiConfigById(deps, options.modelId);
  const adapter = new VariantStreamingAdapter(new VariantHostBridge(ctx), {
    enableThinking, skillStateVersion: options.skillStateVersion, roundId: 'variant-tool-round-0', modelConfig: wrapConfig,
  });

  const context: Record<string, JsonValue> = {};
  seedBaseLlmContext(
    context,
    { rag: shared.ragSources, memory: shared.memorySources, graph: shared.graphSources, webSearch: shared.webSearchSources },
    options,
    resolveVisionQualityForRefs(options.visionQuality, contextRefs, log, 'Multi-variant vision_quality'),
  );

  const mapping = new Map<string, McpToolRoute>();
  const [whitelist, blacklist] = loadMcpToolPolicy(key => { try { return deps.readSetting(key); } catch { return null; } });
  const frozenOrder = [...baseline.order];
  const frozenSchemas = new Map<string, unknown>();
  const hasFrozenToolFace = baseline.order.length > 0;
  const initialPreparedTools = (!disableTools || (userDisabledTools && hasFrozenToolFace)) && options.mcpToolSchemas != null
    ? filterAndPrepareMcpSchemas({
      schemas: options.mcpToolSchemas as McpToolSchema[], whitelist, blacklist,
      advertisement: deps.toolRounds?.advertisement ?? null, mapping, log, logTag: 'ChatV2::VariantPipeline',
    })
    : null;
  const frozenFace = applyFrozenToolFace({
    sessionId,
    tools: initialPreparedTools,
    toolsDisabled: userDisabledTools,
    hasFrozenToolFace,
    frozenOrder,
    frozenSchemas,
    toolFace: deps.toolFace,
  });
  let variantDigest = frozenFace.digest ?? baseline.schemaDigest;
  if (frozenFace.tools !== null) {
    context.custom_tools = frozenFace.tools as JsonValue;
    if (!frozenFace.loadedFromSavedSchemas) {
      log.info(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} injected ${frozenFace.tools.length} tools`);
    }
  }
  if (userDisabledTools) context.allow_tool_calls = false;

  const snapshotState = variantMeta?.skillSnapshotAfter ?? variantMeta?.skillSnapshotBefore ?? null;
  const skillState = snapshotState !== null ? stateFromSnapshot(snapshotState)
    : deps.loadEffectiveSkillState(sessionId, options);
  const injectedSkills = anchoredSkillIdsInHistory(messages);
  const contents = new Map(Object.entries(options.replaySkillContents ?? options.skillContents ?? {}));
  const dependencies = options.skillDependencies == null ? null : new Map(Object.entries(options.skillDependencies));
  const toolContracts = buildSkillToolContractOptions(options);
  const turnSkills = buildTransientSkillMessagesWithAudit(skillState, contents, dependencies,
    options.contextLimit ?? null, injectedSkills, toolContracts);
  for (const id of turnSkills.audit.injectedSkillIds) injectedSkills.add(id);
  insertTransientSkillMessages(messages, baseHistoryLen, turnSkills.messages);

  const state: VariantTurnState = {
    deps, ctx, compile, options, sessionId, window, hasSourceUser, reservation, checkTarget,
    systemPrompt: parts.stableSystem, enableThinking, maxInput: options.contextLimit ?? null,
    disableTools, userDisabledTools, maxToolRounds, wrapConfig, adapter, context, messages,
    historyPrefixLen: baseHistoryLen, pageBudget, seedImageBudget: seed?.[0] ?? null,
    mapping, whitelist, blacklist, frozenOrder, frozenSchemas, variantDigest,
    skillState, injectedSkills, audit: structuredClone(turnSkills.audit),
    tailProxy: hasInvokeToolInSchemas(options.mcpToolSchemas),
    compactionCheckedRound: null, overflowRecoveryAttempted: false,
  };

  await runTurnExecutionLoop<PreparedVariantRound>(0, {
    prepareRound: round => prepareVariantRound(state, round),
    executeStream: prepared => executeVariantStream(state, prepared),
    onStreamCancelled: () => handleVariantCancelled(state),
    onStreamError: (_prepared, outcome, round) => handleVariantError(state, outcome, round),
    onStreamSuccess: (prepared, _outcome, round) => handleVariantSuccess(state, prepared, round),
  });

  const finalMeta = ctx.getMeta() ?? {};
  finalMeta.toolFacePrefix = { generation: baseline.generation, order: [...state.frozenOrder], schemaDigest: state.variantDigest };
  ctx.setMeta(finalMeta);
}

async function prepareVariantRound(state: VariantTurnState, round: number): Promise<TurnPrepareResult<PreparedVariantRound>> {
  const { deps, ctx, options, audit, context, messages, enableThinking, wrapConfig, adapter, sessionId } = state;
  if (ctx.isCancelled()) { ctx.cancel(); return { kind: 'stop' }; }

  const roundId = `variant-tool-round-${round}`;
  ctx.emitter().emitSkillInjectionAudit(ctx.messageId(), {
    injectedSkillIds: audit.injectedSkillIds, droppedSkillIds: audit.droppedSkillIds,
    missingSkillIds: audit.missingSkillIds, estimatedTokens: audit.estimatedTokens,
    skillStateVersion: audit.skillStateVersion,
  }, ctx.variantId(), audit.skillStateVersion, roundId);
  context.chat_v2_compaction_checked = state.compactionCheckedRound === round;

  const foldedMessages = await projectRequestImages(foldHistoricalBrowserSnapshots(messages), state.compile.imageProjection, ctx.cancelToken());
  const idle = loadStreamIdleConfig(deps.readSetting, needsExtendedFirstTokenWindow(enableThinking, foldedMessages, wrapConfig));
  const streamEvent = buildRunScopedStreamEvent(
    sessionId, ctx.variantId(), globalThis.crypto.randomUUID().replaceAll('-', ''), options.streamGeneration ?? null,
  );
  const activity = new StreamActivity();
  const hooks = bindAdapterStreamHooks(activity, adapter);
  return { kind: 'ready', prepared: { roundId, streamEvent, activity, hooks, foldedMessages, idle } };
}

async function executeVariantStream(state: VariantTurnState, prepared: PreparedVariantRound): Promise<StreamRoundOutcome> {
  const { deps, ctx, compile, options, sessionId, context, systemPrompt, enableThinking, disableTools, maxInput, window, adapter } = state;
  const { log } = deps;
  const outlet = deps.streamSinkFor(ctx.emitter());
  const hasPartialText = () => ctx.getAccumulatedContent() !== '' || (ctx.getAccumulatedReasoning() ?? '') !== '';
  const hasOutput = () => hasPartialText() || adapter.hasPreparingBlocks() || adapter.hasToolCalls();

  return executeStreamWithRetry({
    streamEvents: deps.streamEvents,
    llm: deps.llm,
    streamEvent: prepared.streamEvent,
    hooks: prepared.hooks,
    activity: prepared.activity,
    cancellation: ctx.cancelToken(),
    idleConfig: prepared.idle,
    hasOutput,
    hasPartialText,
    beforeAttempt: () => {
      compile.checkHistory?.();
      state.checkTarget();
    },
    startStream: (abandoned, streamRoute) => {
      const delivery = projectToolDelivery(prepared.foldedMessages, {
        sessionId, authority: deps.history.evidence,
        initial: compile.studyContextResolution, memoryEnabled: options.memoryEnabled,
      });
      const history = budgetRoundImages(delivery.messages).map(messageForModel2);
      return deps.model2.callUnifiedModel2Stream({
        streamRoute, context: { ...context },
        ...(delivery.isCurrent ? { isDeliveryCurrent: delivery.isCurrent } : {}),
        chatHistory: history, subject: '', enableChainOfThought: true, enableThinking,
        taskContext: 'chat_v2_variant', sink: sinkUntilAbandoned(outlet, abandoned),
        streamEvent: prepared.streamEvent, messageId: ctx.messageId(), traceId: null, window,
        disableTools, maxInputTokensOverride: maxInput, modelOverrideId: options.modelId ?? null,
        systemPromptOverride: systemPrompt,
        paramOverrides: {
          temperature: options.temperature, topP: options.topP, frequencyPenalty: options.frequencyPenalty,
          presencePenalty: options.presencePenalty, maxOutputTokens: options.maxTokens,
        },
        reasoningEffortOverride: options.reasoningEffort ?? null,
        thinkingBudgetOverride: options.thinkingBudget ?? null,
      });
    },
    flushOnFailure: () => adapter.flushBuffersSilently(),
    resetForRetry: () => adapter.resetForNewRound(prepared.roundId),
    onTransientRetry: (retry, maxRetries, delayMs, error) => {
      ctx.emitter().emitStreamReconnect(ctx.messageId(), retry, maxRetries, { code: error.code, status: error.status, delayMs, requestId: error.requestId });
      log.warn(`[ChatV2::VariantPipeline] Transient LLM error (variant=${ctx.variantId()}), retry ${retry}/${maxRetries} after ${delayMs}ms: ${errorMessage(error)}`);
    },
    onOutputSuppressedRetry: () => {
      log.warn(`[ChatV2::VariantPipeline] Stream failed after output; suppressing automatic retry for variant=${ctx.variantId()}`);
    },
    onRetrySucceeded: retry => {
      log.info(`[ChatV2::VariantPipeline] LLM retry ${retry} succeeded for variant=${ctx.variantId()}`);
    },
    onTiming: timing => {
      compile.roundTimings.push(timing);
      const timedMeta = { ...ctx.getMeta(), roundTimings: compile.roundTimings };
      ctx.setMeta(timedMeta);
    },
  });
}

async function handleVariantCancelled(state: VariantTurnState): Promise<TurnTransition> {
  state.deps.log.info(`[ChatV2::VariantPipeline] LLM call cancelled via token, variant=${state.ctx.variantId()}`);
  state.adapter.discardPreparingBlocks();
  state.adapter.finalizeAll();
  state.ctx.cancel();
  return { kind: 'stop' };
}

async function handleVariantError(
  state: VariantTurnState,
  outcome: Extract<StreamRoundOutcome, { kind: 'error' }>,
  round: number,
): Promise<TurnTransition> {
  const { deps, ctx, compile, options, sessionId, hasSourceUser, adapter, messages } = state;
  const { log } = deps;
  const cancelVariant = (): TurnTransition => {
    adapter.discardPreparingBlocks();
    adapter.finalizeAll();
    ctx.cancel();
    return { kind: 'stop' };
  };
  if (ctx.isCancelled()) return cancelVariant();

  const hasOutput = ctx.getAccumulatedContent() !== '' || (ctx.getAccumulatedReasoning() ?? '') !== ''
    || adapter.hasPreparingBlocks() || adapter.hasToolCalls();
  const excludes = () => (hasSourceUser ? compactionExcludeIds(deps, sessionId, ctx.messageId()) : [ctx.messageId()]);
  const reloadVariantHistory = async () => {
    compile.chatHistory = await deps.history.loadVariantChatHistory(sessionId, ctx.messageId(), hasSourceUser, compile);
    await compileFrozenContext(compile, deps.compilePorts, log, state.checkTarget);
    const reloaded = compile.chatHistory;
    compile.chatHistory = [];
    messages.splice(0, state.historyPrefixLen, ...reloaded);
    state.historyPrefixLen = reloaded.length;
  };
  let recovered: boolean;
  try {
    recovered = outcome.source === 'provider' && await tryCompactionOrOverflowRecovery({
      error: outcome.error,
      hasOutput,
      overflowRecoveryAttempted: state.overflowRecoveryAttempted,
      markOverflowAttempted: () => { state.overflowRecoveryAttempted = true; },
      markCompactionChecked: () => { state.compactionCheckedRound = round; },
      emitter: ctx.emitter(),
      log,
      checkActive: () => { if (ctx.isCancelled()) throw new ChatV2Error('Cancelled'); },
      compactForRequest: error => deps.compactForRequest(sessionId, options, excludes(), ctx.emitter(), ctx.cancelToken(), error),
      runOverflowCompaction: deps.runOverflowCompaction === undefined ? undefined : () =>
        deps.runOverflowCompaction!(sessionId, options.modelId ?? null, excludes(),
          options.contextLimit ?? null, options.memoryEnabled ?? null, ctx.emitter(), ctx.cancelToken()),
      onCompacted: reloadVariantHistory,
      resetAdapter: () => adapter.resetForNewRound(`variant-tool-round-${round}`),
    });
  } catch (recoveryError) {
    if (ctx.isCancelled() || (recoveryError instanceof ChatV2Error && recoveryError.kind === 'Cancelled')) {
      return cancelVariant();
    }
    throw recoveryError;
  }
  if (ctx.isCancelled()) return cancelVariant();
  if (recovered) return { kind: 'retry_round' };

  adapter.finalizeAll();
  if (outcome.error instanceof StreamTimeoutError) {
    log.error(`[ChatV2::VariantPipeline] ${outcome.error.message} variant=${ctx.variantId()}, round=${round}`);
    adapter.failPreparingBlocks(outcome.error.message);
    ctx.fail(outcome.error.message);
    throw outcome.error;
  }
  const message = errorMessage(outcome.error);
  adapter.failPreparingBlocks(message);
  ctx.fail(message);
  throw new ChatV2Error('Llm', message);
}

async function handleVariantSuccess(
  state: VariantTurnState,
  prepared: PreparedVariantRound,
  round: number,
): Promise<TurnTransition> {
  const { deps, ctx, compile, options, sessionId, reservation, adapter, context, messages } = state;
  const { log } = deps;
  const webSources = adapter.takeWebSearchSources();
  if (webSources !== null && webSources.length > 0) {
    log.info(`[ChatV2::VariantPipeline] Server-side web search sources: ${webSources.length} (session=${sessionId}, variant=${ctx.variantId()})`);
    context.prefetched_web_search_sources = structuredClone(webSources) as unknown as JsonValue;
  }
  const webItems = adapter.takeWebSearchItems();
  if (webItems.length > 0) {
    // Drain adapter buffer; VariantMeta persistence does not carry Responses web_search replay items.
    log.debug(`[ChatV2::VariantPipeline] Collected ${webItems.length} server-side web_search_call item(s) (session=${sessionId}, variant=${ctx.variantId()})`);
  }

  const toolCalls = adapter.takeToolCalls();
  if (reservation && (toolCalls.length || reservation.tools.has(ctx.variantId()))) {
    variantRetryResult.checkRound(deps.connection(), reservation, ctx.variantId());
  }
  if (toolCalls.length === 0) { adapter.finalizeAll(); ctx.complete(); return { kind: 'stop' }; }
  if (state.userDisabledTools) {
    log.warn(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} round=${round} ignoring ${toolCalls.length} model-emitted tool call(s) because disableTools=true (names=${JSON.stringify(toolCalls.map(call => call.name))})`);
    adapter.discardPreparingBlocks();
    adapter.finalizeAll();
    ctx.complete();
    return { kind: 'stop' };
  }

  log.info(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} round=${round} has ${toolCalls.length} tool calls`);
  const currentReasoning = ctx.getAccumulatedReasoning();
  const thoughtSignature = adapter.getThoughtSignature();
  const roundReasoningByCallId = new Map<string, JsonValue>();
  assignToolRoundReasoningItems(roundReasoningByCallId,
    adapter.getResponseReasoningItems() as [string | null, JsonValue][], toolCalls[0]?.id ?? null);
  adapter.finalizeAll();
  ctx.setPendingReasoning(currentReasoning);

  if (deps.toolRounds === null) {
    const message = 'tool round execution requires the chatToolRuntime owner service, which is not installed';
    adapter.failPreparingBlocks(message);
    ctx.fail(message);
    throw new ChatV2Error('Tool', message);
  }
  const authoringBase = await resolveApiConfigById(deps, options.model2OverrideId ?? options.modelId);
  if (ctx.isCancelled()) { adapter.discardPreparingBlocks(); ctx.cancel(); return { kind: 'stop' }; }
  adapter.markPreparingPromoted();
  const authoring = authoringBase === null ? null : structuredClone(authoringBase);
  if (authoring !== null && options.maxTokens != null) authoring.maxOutputTokens = options.maxTokens;
  const calls = toolCalls.map(call => ({ id: call.id, name: call.name, arguments: call.arguments as JsonValue }));
  const receipts = reservation && variantRetryResult.toolRound(reservation, ctx.variantId(), ctx.blockIds().length);
  const saved = (result: ToolResultInfo) => result.blockId != null
    && receipts?.saved(result.blockId, result.success, preBudgetOutput(result), result.error);
  let results: ToolResultInfo[] = [];
  try {
    const executed = await deps.toolRounds.executeToolCalls(calls, ctx.emitter(), {
      sessionId, messageId: ctx.messageId(), variantId: ctx.variantId(), options,
      cancellation: ctx.cancelToken(), checkToolBlock: receipts?.check,
    }, prepared.roundId, authoring, state.mapping);
    results = mergeRoundResultsInCallOrder(calls, executed, []);
    if (receipts && !ctx.isCancelled()) {
      for (const result of results) {
        if (result.blockId == null || saved(result)) continue;
        compile.addToolBlock(result, ctx.messageId());
        receipts.save(deps.connection(), compile.interleavedBlocks.at(-1)!);
      }
      receipts.verify();
    }
  } finally { receipts?.close(results); }
  const verified = reservation?.tools.get(ctx.variantId());
  const retainOutput = (result: ToolResultInfo) => {
    const { blockId, toolCallId } = result;
    const output = budgetEvidenceRows(result).output;
    const bounded = preBudgetOutput(result) !== output;
    // A completed tool with its own budget can retain the full receipt. Record
    // the reset here too, before Stop bypasses the next model round.
    if (blockId && toolCallId && (bounded || (result.success && verified?.get(blockId)?.pending))) {
      (ctx.budgetedToolViews ??= new Map()).set(blockId, { toolCallId, output: bounded ? output : undefined });
    }
    return output;
  };
  // Stop can race dispatch. Only project results checkpointed by this round.
  if (ctx.isCancelled()) {
    for (const result of results) {
      if (saved(result)) retainOutput(result);
    }
    ctx.cancel();
    return { kind: 'stop' };
  }
  log.info(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} tool execution: ${results.filter(r => r.success).length}/${results.length} succeeded`);

  const pendingBatches = applyProgressiveSkillDisclosure({
    results,
    options,
    tailProxy: state.tailProxy,
    toolContracts: buildSkillToolContractOptions(options),
    injectedSkillIds: state.injectedSkills,
    cumulativeAudit: state.audit,
    log,
    logTag: 'ChatV2::VariantPipeline',
    syncAuditSkillStateVersion: true,
    advanceSkillStateVersion: loaded => {
      state.skillState = withAddedBranchLocalSkills(state.skillState, loaded);
      options.skillStateVersion = state.skillState.version;
      return state.skillState.version;
    },
    onEmbeddedToolsExpanded: schemas => {
      const refreshed = filterAndPrepareMcpSchemas({
        schemas, whitelist: state.whitelist, blacklist: state.blacklist,
        advertisement: deps.toolRounds?.advertisement ?? null, mapping: state.mapping,
        log, logTag: 'ChatV2::VariantPipeline', refreshed: true,
      });
      const frozen = applyFrozenToolFace({
        sessionId, tools: refreshed, toolsDisabled: false, hasFrozenToolFace: false,
        frozenOrder: state.frozenOrder, frozenSchemas: state.frozenSchemas, toolFace: deps.toolFace,
      });
      if (frozen.digest !== null) state.variantDigest = frozen.digest;
      if (frozen.tools !== null) context.custom_tools = frozen.tools as JsonValue;
    },
  });

  toolCalls.forEach((call, index) => {
    const reasoningItem = roundReasoningByCallId.get(call.id);
    messages.push({
      ...messageForTemplate('assistant', ''),
      thinking_content: index === 0 ? currentReasoning : null,
      thought_signature: index === 0 ? thoughtSignature : null,
      tool_call: { id: call.id, tool_name: call.name, args_json: structuredClone(call.arguments) as JsonValue },
      ...(reasoningItem !== undefined ? { metadata: { openai_responses_reasoning_item: structuredClone(reasoningItem) } } : {}),
    });
  });

  results.forEach((result, index) => {
    const projected = modelToolOutput(result.toolName, retainOutput(result));
    const content = result.success ? JSON.stringify(projected) ?? '{}' : `Error: ${result.error ?? 'Unknown error'}`;
    messages.push({
      ...messageForTemplate('tool', content),
      ...(needsToolEvidence(result.toolName) ? { evidenceTool: result.toolName } : {}),
      tool_result: {
        call_id: result.toolCallId ?? '', ok: result.success, error: result.error ?? null,
        error_details: null, data_json: projected, usage: null, citations: null,
      },
    });
    const stored = index === 0 && (currentReasoning !== null || thoughtSignature !== null)
      ? { ...result, reasoningContent: currentReasoning, thoughtSignature }
      : result;
    ctx.addToolResult(stored);
  });

  for (const [anchor, last, batch] of pendingBatches) insertSkillMessagesAfterToolResult(messages, anchor, last, batch);
  const lastCallId = results.at(-1)?.toolCallId;
  if (lastCallId) {
    const page = await deps.buildRetrievalPageImageInjection(results, state.pageBudget);
    if (page !== null) insertRetrievalPageImageMessage(messages, lastCallId, page);
    if (state.seedImageBudget !== null) {
      const screenshotInjector = deps.buildBrowserScreenshotImageInjection;
      const { plan, screenshot } = await resolveBrowserScreenshotForRound({
        results,
        imageBudget: state.seedImageBudget,
        nonScreenshotImages: countRequestImages(messages.filter(m => !isBrowserScreenshotImageMessage(m))),
        existingScreenshots: messages.filter(isBrowserScreenshotImageMessage),
        inject: typeof screenshotInjector === 'function'
          ? screenshotInjector
          : (roundResults, budget) => buildBrowserScreenshotImageInjection(roundResults, { ...budget, logger: log }),
      });
      applyBrowserScreenshotToMessages(messages, lastCallId, screenshot, plan.maxBeforeEvict);
    }
  }

  if (ctx.isCancelled()) { ctx.cancel(); return { kind: 'stop' }; }
  if (results.some(r => (r.output as { task_completed?: unknown } | null)?.task_completed === true)) {
    log.info(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} task_completed detected, stopping`);
    ctx.complete();
    return { kind: 'stop' };
  }
  const nextRound = round + 1;
  ctx.incrementToolRound();
  if (state.maxToolRounds !== null && nextRound >= state.maxToolRounds) {
    log.warn(`[ChatV2::VariantPipeline] variant=${ctx.variantId()} reached max tool rounds (${state.maxToolRounds})`);
    ctx.complete();
    return { kind: 'stop' };
  }
  adapter.resetForNewRound(`variant-tool-round-${nextRound}`);
  return { kind: 'next_round' };
}

function messageForTemplate(role: string, content: string): LegacyChatMessage {
  return {
    role, content, timestamp: new Date().toISOString(), thinking_content: null, thought_signature: null,
    rag_sources: null, memory_sources: null, graph_sources: null, web_search_sources: null, image_paths: null,
    image_base64: null, doc_attachments: null, multimodal_content: null, tool_call: null, tool_result: null,
    overrides: null, relations: null, persistent_stable_id: null, metadata: null,
  };
}

/** tool_loop.rs:468–2510 — execute_with_tools: single-variant turn strategy over the unified turn kernel. */
import type { WindowRef } from '../../../kernel/api.ts';
import type { PipelinePersistence } from './incremental-persistence.ts';
import { projectToolDelivery, type EvidenceAuthority } from './tool-evidence.ts';
import { ChatV2Error, GoalRuntime, type ChatV2Emitter, type WaitingUserToolReason } from '../../chat/api.ts';
import {
  computeReasoningStateScope, effectiveApiProtocolForConfig,
  LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED,
  type ApiConfig, type LLMManager, type LlmModel2Streaming, type LlmStreamEvents, type LlmStreamHooks,
  type StreamEventSink as LlmStreamEventSink,
} from '../../llm/api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { McpToolSchema } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { utf8ByteLength } from '../../../platform/util/index.ts';
import type { PipelineContext } from './pipeline-context.ts';
import { isTransientSkillMessage, type LegacyChatMessage } from './microcompact.ts';
import { ChatV2StreamingAdapter, type StreamingToolCall } from './llm-adapter.ts';
import { bindStreamingSink } from './stream-sink.ts';
import { buildRunScopedStreamEvent } from './parallel-exec.ts';
import { accumulate } from './token-usage.ts';
import {
  loadStreamIdleConfig, needsExtendedFirstTokenWindow, sinkUntilAbandoned,
  StreamActivity, StreamTimeoutError,
} from './stream-watchdog.ts';
import { effectiveMaxToolRounds } from './constants.ts';
import {
  anchoredSkillIdsInHistory, buildTransientSkillMessagesWithAudit, insertSkillMessagesAfterToolResult,
  insertTransientSkillMessages, effectiveSkillBody, skillBodyDigest, type SessionSkillState, type SkillInjectionAudit,
  type TransientSkillMessages,
} from './skill-injection.ts';
import { buildSkillToolContractOptions } from './tool-round.ts';
import { insertOfficeSamples, reviewModelScope, type OfficeSampleBatch } from './office-samples.ts';
import {
  assignFinalRoundReasoningItems, retainFailedRoundUsage, type ToolFacePrefixSnapshot,
} from './tool-face.ts';
import { shouldCompact } from './compaction-budget.ts';
import { projectRequestImages } from './images.ts';
import {
  budgetRoundImages, insertOrReplaceBrowserScreenshotMessage, insertRetrievalPageImageMessage,
  isBrowserScreenshotImageMessage, isRetrievalPageImageMessage, retainBrowserScreenshotBatches,
} from './retrieval-images.ts';
import { foldHistoricalBrowserSnapshots } from './browser-snapshot-folding.ts';
import { messageForModel2 } from './unified-text-stream.ts';
import type { CompactionOutcome } from './compaction-outcome.ts';
import { compactionDidCompact, compactionIsFailed, compactionReasonCode, compactionTokenEstimates } from './compaction-outcome.ts';
import { InjectionThrottle } from '../../agent-workspace/portable.ts';
import type { InjectionResult } from '../../agent-workspace/api.ts';
import type { WorkspaceInjectionRuntime } from './workspace-injection.ts';
import {
  applyFrozenToolFace, bindAdapterStreamHooks, errorDetails, errorMessage, executeStreamWithRetry,
  filterAndPrepareMcpSchemas, getOrEstimateUsage, llmErrorCodeOf, loadMcpToolPolicy,
  resolveVisionQualityForRefs, runTurnExecutionLoop, seedBaseLlmContext,
  tryCompactionOrOverflowRecovery, type McpToolRoute, type StreamRoundOutcome,
  type StreamRoundTiming, type TurnLog, type TurnPrepareResult, type TurnTransition,
} from './turn-kernel.ts';

export { errorMessage, loadMcpToolPolicy };

/** tools/attempt_completion.rs TOOL_NAME. */
export const ATTEMPT_COMPLETION_TOOL_NAME = 'attempt_completion';

/** Session tool-face baseline as loaded by helpers.rs:1034 (memory cache + L04 persisted prefix). */
export interface ToolFaceBaselineStore {
  load(sessionId: string): ToolFacePrefixSnapshot;
  storeOrder(sessionId: string, baseline: readonly string[]): void;
  loadSchemas?(sessionId: string): unknown[];
  storeSchemas?(sessionId: string, schemas: readonly unknown[], digest?: string | null): void;
}

/** Owner-provided pieces of one round. Each one is a real owner call; none is replaced by L03 logic. */
export interface ToolLoopDependencies {
  persistence?: Pick<PipelinePersistence, 'checkRequestTarget'>;
  evidence?: EvidenceAuthority;
  llm: LLMManager;
  streamEvents: LlmStreamEvents;
  model2: LlmModel2Streaming;
  log: TurnLog;
  readSetting(key: string): string | null;
  toolFace: ToolFaceBaselineStore;
  loadEffectiveSkillState(sessionId: string, options: PipelineContext['options']): SessionSkillState;
  /** llm_usage::record_llm_usage_cache_ext (F3 owner); absence is logged by the composer. */
  recordUsage(record: RoundUsageRecord): void;
  /** Whether the event outlet has a window (Rust emitter.try_window().is_some()). */
  streamSinkFor(emitter: ChatV2Emitter): LlmStreamEventSink;
  window: WindowRef | null;
  reloadHistoryAndRecompile(ctx: PipelineContext): Promise<void>;
  runCompaction(ctx: PipelineContext, emitter: ChatV2Emitter): Promise<CompactionOutcome>;
  compactForRequest(ctx: PipelineContext, emitter: ChatV2Emitter, error: unknown): Promise<boolean>;
  runOverflowCompaction(ctx: PipelineContext, modelOverride: string | null, emitter: ChatV2Emitter):
    Promise<CompactionOutcome>;
  /** tool_loop.rs:1823–2442; executes one returned tool-call round. */
  toolRounds: ToolRoundRunner | null;
  workspace: WorkspaceInjectionRuntime | null;
}

export interface RoundUsageRecord {
  durationMs: number; firstTokenMs: number | null;
  model: string; promptTokens: number; completionTokens: number; reasoningTokens: number | null;
  cachedTokens: number | null; cacheWriteTokens: number | null; sessionId: string; success: boolean;
  errorMessage: string | null; protocol: string | null; tokenSource: string | null;
}

export interface ToolRoundInput {
  officeModelScope?: string;
  ctx: PipelineContext; emitter: ChatV2Emitter; adapter: ChatV2StreamingAdapter;
  desktopSignal?: AbortSignal | null;
  toolCalls: StreamingToolCall[]; recursionDepth: number; frozenToolSchemas: Map<string, unknown>;
  mcpToolNameMapping: Map<string, McpToolRoute>;
  state: ToolRoundState;
  /** tool_loop.rs:2382: invoked after post-save/empty-argument stop, before task completion. */
  injectWorkspaceMessages(): void;
}
/** Window-level state carried between rounds (tool_loop.rs:478–534). */
export interface ToolRoundState {
  officeSamples?: OfficeSampleBatch;
  injectedSkillIds: Set<string>;
  inLoopSkillBatches: [string, string | null, LegacyChatMessage[]][];
  retrievalPageImageBatches: [string, LegacyChatMessage][];
  /** Latest browser screenshot batch (retained for legacy callers/inspectors). */
  browserScreenshotBatch?: [string, LegacyChatMessage] | null;
  /** Append-only browser screenshot history folded with hysteresis batch retention for prefix stability. */
  browserScreenshotBatches?: [string, LegacyChatMessage][];
  /** Effective hysteresis high-water mark clamped to remaining imageBudget (`0` disables screenshot slots). */
  browserScreenshotMaxBeforeEvict?: number;
  retrievalPageImageBudget: import('./retrieval-images.ts').RetrievalPageImageBudget | null;
  cumulativeSkillAudit: SkillInjectionAudit;
  previousEmptyRequiredTools: Set<string>;
}
export type ToolRoundOutcome =
  | 'continue'
  | 'return'
  | { kind: 'waiting_user'; reason: WaitingUserToolReason; blockId: string; toolCallId: string };
export interface ToolRoundRunner {
  run(input: ToolRoundInput): Promise<ToolRoundOutcome>;
  /** The executing runtime's tool face; null keeps schemas exactly as the request supplied them. */
  readonly advertisement?: import('./tool-round.ts').ToolAdvertisement | null;
}

/** tool_loop.rs:862–911 vision_quality smart default. */
export function resolveVisionQuality(ctx: PipelineContext, log: TurnLog): string {
  return resolveVisionQualityForRefs(ctx.options.visionQuality, ctx.userContextRefs, log);
}

/** Rust protocol attribution for usage rows; resolved from the active config or null. */
export function protocolOf(config: ApiConfig | null): string | null {
  if (config === null) return null;
  return effectiveApiProtocolForConfig({
    apiProtocol: config.apiProtocol ?? null,
    providerType: config.providerType ?? null,
    providerScope: (config as { providerScope?: string | null }).providerScope ?? null,
    supportsOpenaiResponses: config.supportsOpenaiResponses ?? null,
    modelAdapter: config.modelAdapter ?? '',
    baseUrl: config.baseUrl ?? '',
    model: config.model ?? '',
  });
}

/** compaction.rs:1419 resolve_active_api_config: select_model_for(default, override) .ok(). */
export function resolveActiveApiConfig(llm: LLMManager, ctx: PipelineContext): Promise<ApiConfig | null> {
  const key = ctx.options.model2OverrideId ?? ctx.options.modelId ?? null;
  return llm.selectModelFor('default', key, { temperature: ctx.options.temperature,
    topP: ctx.options.topP, frequencyPenalty: ctx.options.frequencyPenalty,
    presencePenalty: ctx.options.presencePenalty, maxOutputTokens: ctx.options.maxTokens })
    .then(([config]) => config, () => null);
}

type DesktopOffer = ReturnType<NonNullable<NonNullable<ToolRoundRunner['advertisement']>['desktop']>['offer']>;

interface PreparedSingleRound {
  roundId: string;
  enableThinking: boolean;
  toolsDisabled: boolean;
  adapter: ChatV2StreamingAdapter;
  foldedMessages: LegacyChatMessage[];
  context: Record<string, JsonValue>;
  mapping: Map<string, McpToolRoute>;
  modelOverride: string | null;
  desktop: DesktopOffer | null;
  requestSignal: AbortSignal | null;
  streamEvent: string;
  activity: StreamActivity;
  hooks: LlmStreamHooks;
  idle: { idleMs: number; firstTokenMs: number; cancelOnIdle: boolean };
  officeModelScope: string | undefined;
  officeSamples: OfficeSampleBatch | undefined;
  officeAuthorScopeRef: { value: string | undefined };
}

interface SingleTurnState {
  ctx: PipelineContext;
  emitter: ChatV2Emitter;
  systemPrompt: string;
  signal: AbortSignal | null;
  ensureActive(): void;
  workspaceInjectionThrottle: InjectionThrottle;
  overflowRecoveryAttempted: boolean;
  frozenTurnSkillInjection: TransientSkillMessages | null;
  baselineOrderLen: number;
  frozenToolSchemaOrder: string[];
  prefixGeneration: number;
  baselineSchemaDigest: string | null;
  frozenToolSchemas: Map<string, unknown>;
  roundState: ToolRoundState;
  compactionCheckedDepth: number | null;
  desktopSession: NonNullable<ToolRoundRunner['advertisement']>['desktop'];
  handoffs: { after: string | undefined; content: string }[];
  sharedWith: { id: string; scope: string } | undefined;
}

export class ToolLoop {
  private readonly deps: ToolLoopDependencies;
  constructor(deps: ToolLoopDependencies) { this.deps = deps; }

  resolveActiveApiConfig(ctx: PipelineContext): Promise<ApiConfig | null> {
    return resolveActiveApiConfig(this.deps.llm, ctx);
  }

  async executeWithTools(ctx: PipelineContext, emitter: ChatV2Emitter, systemPrompt: string,
    initialDepth: number): Promise<void> {
    try {
      await this.runToolLoop(ctx, emitter, systemPrompt, initialDepth);
    } finally {
      this.deps.toolRounds?.advertisement?.desktop?.endTurn(ctx.sessionId, ctx.assistantMessageId);
    }
  }

  private async runToolLoop(ctx: PipelineContext, emitter: ChatV2Emitter, systemPrompt: string,
    initialDepth: number): Promise<void> {
    const signal = ctx.cancellationToken();
    const ensureActive = () => { if (signal?.aborted) throw new ChatV2Error('Cancelled'); };
    ensureActive();
    const baseline = this.deps.toolFace.load(ctx.sessionId);
    const turn: SingleTurnState = {
      ctx, emitter, systemPrompt, signal, ensureActive,
      workspaceInjectionThrottle: new InjectionThrottle(),
      overflowRecoveryAttempted: false,
      frozenTurnSkillInjection: null,
      baselineOrderLen: baseline.order.length,
      frozenToolSchemaOrder: [...baseline.order],
      prefixGeneration: baseline.generation,
      baselineSchemaDigest: baseline.schemaDigest,
      frozenToolSchemas: new Map<string, unknown>(),
      roundState: {
        injectedSkillIds: new Set(), inLoopSkillBatches: [], retrievalPageImageBatches: [],
        browserScreenshotBatch: null, browserScreenshotBatches: [], retrievalPageImageBudget: null,
        cumulativeSkillAudit: { injectedSkillIds: [], droppedSkillIds: [], missingSkillIds: [], estimatedTokens: 0, skillStateVersion: 0 },
        previousEmptyRequiredTools: new Set(),
      },
      compactionCheckedDepth: null,
      desktopSession: this.deps.toolRounds?.advertisement?.desktop,
      handoffs: [],
      sharedWith: undefined,
    };

    await runTurnExecutionLoop<PreparedSingleRound>(initialDepth, {
      prepareRound: depth => this.prepareRound(turn, depth),
      executeStream: prepared => this.executeRoundStream(turn, prepared),
      onStreamCancelled: (prepared, outcome, depth) => this.handleStreamCancelled(turn, prepared, outcome, depth),
      onStreamError: (prepared, outcome, depth) => this.handleStreamError(turn, prepared, outcome, depth),
      onStreamSuccess: (prepared, outcome, depth) => this.handleStreamSuccess(turn, prepared, outcome, depth),
    });
  }

  private async prepareRound(turn: SingleTurnState, depth: number): Promise<TurnPrepareResult<PreparedSingleRound>> {
    const { ctx, emitter, signal, ensureActive, desktopSession } = turn;
    const { log } = this.deps;
    ensureActive();
    const waiting = desktopSession?.waitForReturn(ctx.sessionId, ctx.assistantMessageId, signal);
    if (waiting && !await waiting) throw new ChatV2Error('Cancelled');
    ensureActive();

    log.debug(`[ChatV2::audit] turn_start session=${ctx.sessionId} depth=${depth} accumulated_tool_results=${ctx.toolResults.length}`);
    const maxRecursion = effectiveMaxToolRounds(ctx.options.maxToolRecursion);
    if (maxRecursion !== null && !ctx.lastRoundHeartbeat && depth > maxRecursion) {
      log.warn(`[ChatV2::pipeline] Tool recursion limit reached: depth=${depth}, max=${maxRecursion}`);
      const limitMessage = `已达到工具调用限制（${maxRecursion} 轮）\n\nAI 已执行了 ${maxRecursion} 轮工具调用。为防止无限循环，已暂停自动执行。\n\n如果任务尚未完成，您可以：\n• 发送「继续」让 AI 继续执行\n• 发送新的指令调整方向\n• 手动完成剩余步骤`;
      pushToolLimitBlock(ctx, emitter, limitMessage, { content: limitMessage, recursionDepth: depth, maxRecursion }, log);
      return { kind: 'stop' };
    }

    if (ctx.needsCompaction) {
      await this.runPreRoundCompaction(turn, depth);
    }

    log.info(`[ChatV2::pipeline] Executing LLM call: session=${ctx.sessionId}, recursion_depth=${depth}, tool_results=${ctx.toolResults.length}`);
    const enableThinking = ctx.options.enableThinking ?? true;
    log.info(`[ChatV2::pipeline] enable_thinking=${enableThinking} (from options: ${ctx.options.enableThinking == null ? 'None' : `Some(${ctx.options.enableThinking})`})`);
    const wrapConfig = await this.resolveActiveApiConfig(ctx);
    ensureActive();

    const paused = desktopSession?.waitForReturn(ctx.sessionId, ctx.assistantMessageId, signal);
    if (paused) {
      if (!await paused) throw new ChatV2Error('Cancelled');
      return { kind: 'retry_round' };
    }

    const roundId = `tool-round-${depth}`;
    const adapter = new ChatV2StreamingAdapter(bindStreamingSink(emitter, () => GoalRuntime.replyCurrent(signal)), ctx.assistantMessageId, {
      enableThinking, skillStateVersion: ctx.options.skillStateVersion, roundId, modelConfig: wrapConfig,
    });
    ctx.currentAdapter = adapter;

    const { messages, afterCurrentUserIndex } = this.assembleRoundMessages(turn, roundId);
    const { context, mapping, desktop, toolsDisabled } = this.prepareRoundContextAndTools(
      turn, depth, wrapConfig, messages, afterCurrentUserIndex,
    );

    const streamEvent = buildRunScopedStreamEvent(ctx.sessionId, ctx.assistantMessageId,
      globalThis.crypto.randomUUID().replaceAll('-', ''), ctx.options.streamGeneration ?? null);
    const activity = new StreamActivity();
    const hooks = bindAdapterStreamHooks(activity, adapter);
    const modelOverride = turn.sharedWith?.id ?? ctx.options.model2OverrideId ?? ctx.options.modelId ?? null;
    const requestSignal = desktop?.signal
      ? signal ? AbortSignal.any([signal, desktop.signal]) : desktop.signal
      : signal;
    const foldedMessages = await projectRequestImages(foldHistoricalBrowserSnapshots(messages), ctx.imageProjection, requestSignal);
    const idle = loadStreamIdleConfig(this.deps.readSetting,
      needsExtendedFirstTokenWindow(enableThinking, foldedMessages, wrapConfig));
    const officeSamples = turn.roundState.officeSamples;
    turn.roundState.officeSamples = undefined;
    const officeModelScope = reviewModelScope(wrapConfig, ctx.executionSnapshot);

    log.info(`[ChatV2::pipeline] Calling LLMManager, stream_event=${streamEvent}, model_override=${modelOverride === null ? 'None' : `Some(${JSON.stringify(modelOverride)})`}, top_p=${ctx.options.topP ?? 'None'}, max_tokens=${ctx.options.maxTokens ?? 'None'}, max_input_tokens=${ctx.options.contextLimit ?? 'None'}`);
    return {
      kind: 'ready',
      prepared: {
        roundId, enableThinking, toolsDisabled, adapter, foldedMessages, context, mapping,
        modelOverride, desktop, requestSignal, streamEvent, activity, hooks, idle,
        officeModelScope, officeSamples, officeAuthorScopeRef: { value: undefined },
      },
    };
  }

  private async runPreRoundCompaction(turn: SingleTurnState, depth: number): Promise<void> {
    const { ctx, emitter, ensureActive } = turn;
    const { log } = this.deps;
    turn.compactionCheckedDepth = depth;
    log.info(`[ChatV2::audit] in_loop_compaction_start session=${ctx.sessionId} depth=${depth} history_len=${ctx.chatHistory.length}`);
    try {
      const outcome = await this.deps.runCompaction(ctx, emitter);
      ensureActive();
      if (compactionDidCompact(outcome)) {
        const [before, after] = compactionTokenEstimates(outcome);
        emitter.emitCompactionCompleted(before, after);
        await this.deps.reloadHistoryAndRecompile(ctx);
        ensureActive();
      } else if (compactionIsFailed(outcome)) {
        const reason = compactionReasonCode(outcome);
        if (reason !== null) emitter.emitCompactionFailed(reason);
      }
    } catch (error) {
      ensureActive();
      log.error(`[ChatV2::pipeline] In-loop compaction failed for session=${ctx.sessionId} (history preserved): ${errorMessage(error)}`);
      ctx.needsCompaction = false;
      emitter.emitCompactionFailed('internalError');
    }
  }

  private assembleRoundMessages(turn: SingleTurnState, roundId: string): {
    messages: LegacyChatMessage[];
    afterCurrentUserIndex: number;
  } {
    const { ctx, emitter, roundState } = turn;
    const { log } = this.deps;
    const messages = structuredClone(ctx.chatHistory);

    if (turn.frozenTurnSkillInjection === null) {
      const skillState = this.deps.loadEffectiveSkillState(ctx.sessionId, ctx.options);
      const contents = new Map(Object.entries(ctx.options.replaySkillContents ?? ctx.options.skillContents ?? {}));
      roundState.injectedSkillIds = anchoredSkillIdsInHistory(ctx.chatHistory);
      const dependencies = ctx.options.skillDependencies == null ? null
        : new Map(Object.entries(ctx.options.skillDependencies));
      const toolContracts = buildSkillToolContractOptions(ctx.options);
      const built = buildTransientSkillMessagesWithAudit(skillState, contents, dependencies,
        ctx.options.contextLimit ?? null, roundState.injectedSkillIds, toolContracts);
      for (const id of built.audit.injectedSkillIds) roundState.injectedSkillIds.add(id);
      roundState.cumulativeSkillAudit = structuredClone(built.audit);
      if (built.audit.injectedSkillIds.length > 0) {
        const anchors = ctx.options.skillInjectionAnchors ??= { beforeTurnUser: false };
        anchors.turnSkillIds = [...built.audit.injectedSkillIds];
        anchors.beforeTurnUser = ctx.options.isContinue !== true;
        for (const id of built.audit.injectedSkillIds) {
          const body = contents.get(id);
          if (body !== undefined) {
            (anchors.skillContentDigests ??= {})[id] = skillBodyDigest(id, effectiveSkillBody(id, body, toolContracts));
          }
        }
      }
      turn.frozenTurnSkillInjection = built;
    }

    const audit = structuredClone(roundState.cumulativeSkillAudit);
    insertTransientSkillMessages(messages, messages.length, structuredClone(turn.frozenTurnSkillInjection.messages));
    emitter.emitSkillInjectionAudit(ctx.assistantMessageId, {
      injectedSkillIds: audit.injectedSkillIds, droppedSkillIds: audit.droppedSkillIds,
      missingSkillIds: audit.missingSkillIds, estimatedTokens: audit.estimatedTokens,
      skillStateVersion: audit.skillStateVersion,
    }, null, audit.skillStateVersion, roundId);

    if (ctx.options.isContinue !== true) {
      if (ctx.compiledCurrentUserMessage === null) {
        throw new ChatV2Error('Other', 'current user message was not compiled before the provider request');
      }
      messages.push(structuredClone(ctx.compiledCurrentUserMessage));
    }
    const afterCurrentUserIndex = messages.length;
    log.debug(`[ChatV2::pipeline] Built LLM messages: history=${ctx.chatHistory.length}, transient_skills=${audit.injectedSkillIds.length}, current_user=${ctx.options.isContinue !== true}, content_len=${utf8ByteLength(ctx.userContent)}, has_images=${ctx.attachments.some(a => a.mimeType.startsWith('image/'))}, has_docs=${ctx.attachments.some(a => !a.mimeType.startsWith('image/'))}`);

    if (ctx.toolResults.length > 0) {
      const toolMessages = ctx.allToolResultsToMessages();
      messages.push(...toolMessages);
      for (const [anchor, roundLast, batch] of roundState.inLoopSkillBatches) {
        insertSkillMessagesAfterToolResult(messages, anchor, roundLast, structuredClone(batch));
      }
      for (const [roundLast, page] of roundState.retrievalPageImageBatches) {
        insertRetrievalPageImageMessage(messages, roundLast, structuredClone(page));
      }
      if (roundState.browserScreenshotBatches != null && roundState.browserScreenshotBatches.length > 0) {
        const maxBeforeEvict = roundState.browserScreenshotMaxBeforeEvict;
        if (maxBeforeEvict !== 0) {
          const retained = maxBeforeEvict === undefined
            ? retainBrowserScreenshotBatches(roundState.browserScreenshotBatches)
            : retainBrowserScreenshotBatches(roundState.browserScreenshotBatches, { maxBeforeEvict });
          for (const [roundLast, screenshot] of retained) {
            insertRetrievalPageImageMessage(messages, roundLast, screenshot);
          }
        }
      } else if (roundState.browserScreenshotBatch != null && roundState.browserScreenshotMaxBeforeEvict !== 0) {
        const [roundLast, screenshot] = roundState.browserScreenshotBatch;
        const retentionOptions = roundState.browserScreenshotMaxBeforeEvict === undefined
          ? undefined : { maxBeforeEvict: roundState.browserScreenshotMaxBeforeEvict };
        insertOrReplaceBrowserScreenshotMessage(messages, roundLast, screenshot, retentionOptions);
      }
      log.debug(`[ChatV2::pipeline] Added ALL ${toolMessages.length} tool result messages to chat history (tool_results count: ${ctx.toolResults.length})`);
    }
    if (ctx.tailWorkspaceInjections.length > 0) {
      insertTailWorkspaceInjections(messages, afterCurrentUserIndex, ctx.tailWorkspaceInjections);
    }
    return { messages, afterCurrentUserIndex };
  }

  private prepareRoundContextAndTools(
    turn: SingleTurnState,
    depth: number,
    wrapConfig: ApiConfig | null,
    messages: LegacyChatMessage[],
    afterCurrentUserIndex: number,
  ): { context: Record<string, JsonValue>; mapping: Map<string, McpToolRoute>; desktop: DesktopOffer | null; toolsDisabled: boolean } {
    const { ctx, emitter, desktopSession } = turn;
    const { log } = this.deps;
    const llmContext = new Map<string, unknown>();
    llmContext.set('chat_v2_compaction_checked', turn.compactionCheckedDepth === depth);
    seedBaseLlmContext(llmContext, ctx.retrievedSources, ctx.options, resolveVisionQuality(ctx, log));

    const toolsDisabled = ctx.options.disableTools === true;
    const hasFrozenToolFace = turn.baselineOrderLen > 0 || turn.frozenToolSchemaOrder.length > 0;
    const shouldPopulateTools = !toolsDisabled || hasFrozenToolFace;

    const ids = shouldPopulateTools ? ctx.options.schemaToolIds : null;
    let effectiveIds: string[] | null = null;
    if (ids != null && ids.length > 0) {
      effectiveIds = [...ids];
      if (!effectiveIds.includes(ATTEMPT_COMPLETION_TOOL_NAME)) {
        effectiveIds.push(ATTEMPT_COMPLETION_TOOL_NAME);
        log.debug('[ChatV2::pipeline] Auto-injected attempt_completion tool (Agent mode)');
      }
    }
    const advertisement = this.deps.toolRounds?.advertisement ?? null;
    if (advertisement === null && effectiveIds !== null) {
      log.debug('[ChatV2::pipeline] No tool runtime schema registry, schema_tool_ids are not advertised');
    }
    const injected = advertisement === null ? 0 : advertisement.injectSchemaTools(effectiveIds, llmContext);

    // A local desktop grant belongs to this window and this active, single-model turn.
    const desktopScope = !toolsDisabled && wrapConfig?.isMultimodal && wrapConfig.supportsTools &&
      ['openai_responses', 'openai_chat_completions'].includes(protocolOf(wrapConfig) ?? '') &&
      ctx.options.executionAllowedTools == null && !ctx.options.continueVariantId &&
      !(ctx.options as { targetVariantId?: string | null }).targetVariantId
      ? computeReasoningStateScope(wrapConfig) : null;
    if (turn.sharedWith && (wrapConfig?.id !== turn.sharedWith.id || turn.sharedWith.scope !== desktopScope)) {
      throw new ChatV2Error('Cancelled');
    }
    const desktop = desktopScope && wrapConfig
      ? desktopSession?.offer(ctx.sessionId, ctx.assistantMessageId, wrapConfig.id,
        emitter.tryWindow() as WindowRef | null, desktopScope) ?? null
      : null;
    if (desktop?.signal && desktopScope && wrapConfig) turn.sharedWith = { id: wrapConfig.id, scope: desktopScope };
    if (desktop?.handoff) {
      const { target, instruction } = desktop.handoff;
      turn.handoffs.push({
        after: ctx.toolResults.at(-1)?.toolCallId ?? undefined,
        content: `I took control and have now returned it. The window may have changed. Observe ${target} again before continuing. Check what has already happened and do not repeat an earlier input automatically.${instruction ? '\n' + instruction : ''}`,
      });
    }
    for (let index = turn.handoffs.length - 1; index >= 0; index -= 1) {
      const handoff = turn.handoffs[index]!;
      const anchor = handoff.after ? messages.findLastIndex(m => m.tool_result?.call_id === handoff.after) : -1;
      messages.splice(Math.max(afterCurrentUserIndex, anchor + 1), 0, { role: 'user', content: handoff.content });
    }
    if (desktop) {
      for (const observation of desktop.observations) {
        const message = messages.slice(afterCurrentUserIndex).findLast(m =>
          m.role === 'tool' && m.tool_result?.call_id === observation.callId);
        if (!message) continue;
        message.multimodal_content = [
          { type: 'text', text: observation.content },
          { type: 'image_url', mediaType: 'image/jpeg', base64: observation.jpeg },
        ];
      }
    }
    if (injected > 0) log.info(`[ChatV2::pipeline] Injected ${injected} tool schemas via schema_tool_ids`);
    if (ctx.workspaceId !== null) {
      log.debug('[ChatV2::pipeline] Workspace session detected, tools should come from builtin MCP server');
    }

    const mapping = new Map<string, McpToolRoute>();
    const schemas = shouldPopulateTools ? (ctx.options.mcpToolSchemas as McpToolSchema[] | null | undefined) : null;
    log.info(`[ChatV2::pipeline] 🔍 MCP tool schemas check: count=${schemas?.length ?? 0}, is_some=${schemas != null}`);
    if (schemas != null && schemas.length > 0) {
      log.info(`[ChatV2::pipeline] Processing ${schemas.length} MCP tool schemas from frontend`);
      const [whitelist, blacklist] = loadMcpToolPolicy(key => { try { return this.deps.readSetting(key); } catch { return null; } });
      log.debug(`[ChatV2::pipeline] MCP policy: whitelist=${JSON.stringify(whitelist)}, blacklist=${JSON.stringify(blacklist)}`);
      const values = filterAndPrepareMcpSchemas({
        schemas, whitelist, blacklist, advertisement, mapping, log, logTag: 'ChatV2::pipeline',
      });
      if (values.length > 0) {
        const existing = llmContext.get('custom_tools');
        if (existing !== undefined) {
          if (Array.isArray(existing)) {
            existing.push(...values);
            log.info(`[ChatV2::pipeline] Appended ${values.length} MCP tools to custom_tools`);
          }
        } else {
          llmContext.set('custom_tools', values);
          log.info(`[ChatV2::pipeline] Injected ${values.length} MCP tools as custom_tools`);
        }
      }
      log.debug(`[ChatV2::pipeline] MCP tools (before filter): ${JSON.stringify(schemas.map(tool => tool.name))}`);
    }

    const existingTools = llmContext.get('custom_tools');
    const frozen = applyFrozenToolFace({
      sessionId: ctx.sessionId,
      tools: Array.isArray(existingTools) ? existingTools : null,
      toolsDisabled,
      hasFrozenToolFace,
      frozenOrder: turn.frozenToolSchemaOrder,
      frozenSchemas: turn.frozenToolSchemas,
      toolFace: this.deps.toolFace,
      persistOrder: true,
    });
    if (frozen.tools !== null) {
      llmContext.set('custom_tools', frozen.tools);
      if (frozen.digest !== null && frozen.digest !== turn.baselineSchemaDigest) {
        log.info(`[ChatV2::pipeline] Tool schema digest changed (session_id=${ctx.sessionId}, generation=${turn.prefixGeneration}, ${turn.baselineSchemaDigest === null ? 'None' : `Some(${JSON.stringify(turn.baselineSchemaDigest.slice(0, 12))})`} -> Some(${JSON.stringify(frozen.digest.slice(0, 12))})); single-variant path keeps generation unchanged — 变更随下一稳定窗口/多变体 converge 评估`);
        turn.baselineSchemaDigest = frozen.digest;
      }
    }
    // A persisted prompt prefix must never restore previous desktop authority.
    if (desktop) {
      const currentCustom = llmContext.get('custom_tools');
      llmContext.set('custom_tools', [...(Array.isArray(currentCustom) ? currentCustom : []), ...desktop.schemas]);
    }
    if (toolsDisabled) {
      llmContext.set('allow_tool_calls', false);
    }

    const context: Record<string, JsonValue> = {};
    for (const [key, value] of llmContext) context[key] = value as JsonValue;
    context.deepseek_web_tools_disabled = ctx.options.disableTools ?? false;
    return { context, mapping, desktop, toolsDisabled };
  }

  private async executeRoundStream(turn: SingleTurnState, prepared: PreparedSingleRound): Promise<StreamRoundOutcome> {
    const { ctx, emitter, systemPrompt, ensureActive } = turn;
    const { log } = this.deps;
    const { adapter, foldedMessages, context, modelOverride, requestSignal, streamEvent, activity, hooks, idle } = prepared;
    // Model events (including the final reasoning packet) can bypass the chat adapter.
    const sink = this.deps.streamSinkFor(emitter);
    const outlet: LlmStreamEventSink = {
      emit(channel, payload) { if (GoalRuntime.replyCurrent(turn.signal)) sink.emit(channel, payload); },
    };
    const hasPartialText = () => adapter.getAccumulatedContent() !== '' || (adapter.getAccumulatedReasoning() ?? '') !== '';
    const hasOutput = () => hasPartialText() || adapter.hasPreparingBlocks() || adapter.hasToolCalls();

    return executeStreamWithRetry({
      streamEvents: this.deps.streamEvents,
      llm: this.deps.llm,
      streamEvent,
      hooks,
      activity,
      cancellation: requestSignal,
      idleConfig: idle,
      hasOutput,
      hasPartialText,
      checkOuterCancelled: ensureActive,
      beforeAttempt: () => {
        ensureActive();
        ctx.checkHistory?.();
        this.deps.persistence?.checkRequestTarget(ctx);
      },
      startStream: (abandoned, streamRoute) => {
        const delivery = projectToolDelivery(foldedMessages, {
          authority: this.deps.evidence, sessionId: ctx.sessionId, initial: ctx.studyContextResolution,
          memoryEnabled: ctx.options.memoryEnabled,
        });
        const history = budgetRoundImages(delivery.messages).map(messageForModel2);
        const turnSignal = ctx.cancellationToken();
        const checkRequest = () => {
          if (abandoned.aborted || requestSignal?.aborted) throw new ChatV2Error('Cancelled');
        };
        return this.deps.model2.callUnifiedModel2Stream({
          checkModelDispatch: () => { checkRequest(); GoalRuntime.checkModelDispatch(turnSignal); },
          beforeModelDispatch: () => { checkRequest(); GoalRuntime.enterModelStep(turnSignal, emitter); },
          streamRoute, context, chatHistory: history,
          ...(prepared.officeModelScope ? {
            officeSampleForProvider: (id: string, scope: string, vision: boolean) => {
              prepared.officeAuthorScopeRef.value = vision && `${id}:${scope}` === prepared.officeModelScope
                ? prepared.officeModelScope : undefined;
              if (!prepared.officeAuthorScopeRef.value || !prepared.officeSamples) return;
              const current = [...delivery.messages];
              const sample = insertOfficeSamples(current, prepared.officeSamples, prepared.officeAuthorScopeRef.value,
                ctx.executionSnapshot?.generationPlan.imageBudget ?? 0);
              if (sample) return { index: current.indexOf(sample), message: messageForModel2(sample) };
            },
          } : {}),
          ...(delivery.isCurrent ? { isDeliveryCurrent: delivery.isCurrent } : {}),
          subject: '',
          ...(turn.sharedWith ? { desktopScope: turn.sharedWith.scope } : {}),
          enableChainOfThought: true, enableThinking: prepared.enableThinking, taskContext: 'chat_v2',
          sink: sinkUntilAbandoned(outlet, abandoned), streamEvent, messageId: ctx.assistantMessageId,
          traceId: null, window: this.deps.window, disableTools: true,
          maxInputTokensOverride: ctx.options.contextLimit ?? null,
          modelOverrideId: modelOverride, systemPromptOverride: systemPrompt,
          paramOverrides: {
            temperature: ctx.options.temperature, topP: ctx.options.topP,
            frequencyPenalty: ctx.options.frequencyPenalty, presencePenalty: ctx.options.presencePenalty,
            maxOutputTokens: ctx.options.maxTokens,
          },
          reasoningEffortOverride: ctx.options.reasoningEffort ?? null,
          thinkingBudgetOverride: ctx.options.thinkingBudget ?? null,
        });
      },
      flushOnFailure: () => adapter.flushBuffersSilently(),
      resetForRetry: () => adapter.resetStreamState(),
      onTransientRetry: (retry, maxRetries, delayMs, error) => {
        log.warn(`[ChatV2::pipeline] Transient LLM error, retry ${retry}/${maxRetries} after ${delayMs}ms: ${errorMessage(error)}`);
        emitter.emitStreamReconnect(ctx.assistantMessageId, retry, maxRetries, { code: error.code, status: error.status, delayMs, requestId: error.requestId });
      },
      onOutputSuppressedRetry: () => {
        log.warn(`[ChatV2::pipeline] Stream failed after output; suppressing automatic retry/failover for session=${ctx.sessionId}`);
      },
      onRetrySucceeded: retry => {
        log.info(`[ChatV2::pipeline] LLM retry ${retry} succeeded`);
      },
      onTiming: timing => { ctx.roundTimings.push(timing); },
    });
  }

  private handleDesktopInterrupt(turn: SingleTurnState, prepared: PreparedSingleRound): boolean {
    if (prepared.desktop?.signal?.reason !== 'desktop_takeover') return false;
    const { ctx } = turn;
    prepared.adapter.discardPreparingBlocks();
    prepared.adapter.finalizeAll();
    ctx.collectStreamedTextSegments(prepared.adapter.getTextSegments(), ctx.assistantMessageId);
    ctx.pendingReasoningForApi = null;
    return true;
  }

  private async recordFailedRoundUsage(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    timing: StreamRoundTiming,
    depth: number,
    errorText: string,
    alreadyExternallyCancelled: boolean,
  ): Promise<boolean> {
    const { ctx, ensureActive } = turn;
    const { log } = this.deps;
    const failed = retainFailedRoundUsage(ctx.tokenUsage, prepared.adapter.getApiUsage());
    if (failed !== null) {
      log.info(`[ChatV2::pipeline] Retained partial usage from failed LLM round ${depth}: prompt=${failed.promptTokens}, completion=${failed.completionTokens}, total=${failed.totalTokens}; accumulated_total=${ctx.tokenUsage.totalTokens}`);
    }
    const protocol = protocolOf(await this.resolveActiveApiConfig(ctx));
    ensureActive();
    const externallyCancelled = alreadyExternallyCancelled || (prepared.requestSignal?.aborted ?? false);
    const model = ctx.modelDisplayName ?? ctx.options.modelId ?? 'unknown';
    this.deps.recordUsage({
      ...timing, model,
      promptTokens: failed?.promptTokens ?? 0, completionTokens: failed?.completionTokens ?? 0,
      reasoningTokens: failed?.reasoningTokens ?? null, cachedTokens: failed?.cachedTokens ?? null,
      cacheWriteTokens: failed?.cacheWriteTokens ?? null, sessionId: ctx.sessionId, success: false,
      errorMessage: externallyCancelled ? `cancelled by user (original error: ${errorText})` : errorText,
      protocol, tokenSource: failed?.source ?? null,
    });
    return externallyCancelled;
  }

  private finalizeExternallyCancelledRound(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    originalErrorText: string,
  ): never {
    const { ctx } = turn;
    const { adapter } = prepared;
    this.deps.log.info(`[ChatV2::pipeline] LLM round cancelled (original error: ${originalErrorText})`);
    adapter.takeToolCalls();
    adapter.discardPreparingBlocks();
    adapter.finalizeAll();
    const content = adapter.getAccumulatedContent();
    const reasoning = adapter.getAccumulatedReasoning();
    if (content !== '' || (reasoning ?? '') !== '') {
      ctx.finalContent = content;
      ctx.finalReasoning = reasoning;
      ctx.streamingThinkingBlockId = adapter.getThinkingBlockId();
      ctx.streamingContentBlockId = adapter.getContentBlockId();
      ctx.collectStreamedTextSegments(adapter.getTextSegments(), ctx.assistantMessageId);
    }
    ctx.pendingReasoningForApi = null;
    throw new ChatV2Error('Cancelled');
  }

  private async handleStreamCancelled(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    outcome: Extract<StreamRoundOutcome, { kind: 'cancelled' }>,
    depth: number,
  ): Promise<TurnTransition> {
    turn.ensureActive();
    if (this.handleDesktopInterrupt(turn, prepared)) return { kind: 'retry_round' };
    const reason = prepared.desktop?.signal?.reason;
    const originalError = typeof reason === 'string' && reason !== ''
      ? reason : errorMessage(new ChatV2Error('Cancelled'));
    await this.recordFailedRoundUsage(turn, prepared, outcome.timing, depth, originalError, true);
    this.finalizeExternallyCancelledRound(turn, prepared, originalError);
  }

  private async handleStreamError(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    outcome: Extract<StreamRoundOutcome, { kind: 'error' }>,
    depth: number,
  ): Promise<TurnTransition> {
    const { ctx, emitter, ensureActive } = turn;
    const { log } = this.deps;
    const { adapter } = prepared;
    ensureActive();
    if (this.handleDesktopInterrupt(turn, prepared)) return { kind: 'retry_round' };

    const hasOutput = adapter.getAccumulatedContent() !== '' || (adapter.getAccumulatedReasoning() ?? '') !== ''
      || adapter.hasPreparingBlocks() || adapter.hasToolCalls();
    const recovered = outcome.source === 'provider' && await tryCompactionOrOverflowRecovery({
      error: outcome.error,
      hasOutput,
      overflowRecoveryAttempted: turn.overflowRecoveryAttempted,
      markOverflowAttempted: () => { turn.overflowRecoveryAttempted = true; },
      markCompactionChecked: () => {
        turn.compactionCheckedDepth = depth;
        log.info(`[ChatV2::audit] in_loop_compaction_start session=${ctx.sessionId} depth=${depth} history_len=${ctx.chatHistory.length}`);
      },
      emitter,
      log,
      checkActive: ensureActive,
      compactForRequest: error => this.deps.compactForRequest(ctx, emitter, error),
      runOverflowCompaction: () => this.deps.runOverflowCompaction(ctx, prepared.modelOverride, emitter),
      onCompacted: () => this.deps.reloadHistoryAndRecompile(ctx),
      resetAdapter: () => adapter.resetStreamState(),
    });
    if (recovered) return { kind: 'retry_round' };

    const text = errorMessage(outcome.error);
    const externallyCancelled = await this.recordFailedRoundUsage(turn, prepared, outcome.timing, depth, text, false);
    if (externallyCancelled) {
      this.finalizeExternallyCancelledRound(turn, prepared, text);
    }
    adapter.onError(text);
    log.error(`[ChatV2::pipeline] LLM call failed: ${text}`);
    if (outcome.source === 'provider' && llmErrorCodeOf(outcome.error) === LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED) {
      const details = errorDetails(outcome.error);
      const budget = details !== null && typeof details === 'object' ? (details as { budget?: unknown }).budget ?? null : null;
      throw new ChatV2Error('ContextWindowExceeded', {
        message: text,
        details: { budget, lastRoundInputTokens: ctx.tokenUsage.lastRoundInputTokens ?? null },
      });
    }
    if (outcome.error instanceof StreamTimeoutError) throw outcome.error;
    if (text.toLowerCase().includes('timed out')) throw new ChatV2Error('Timeout', text);
    throw new ChatV2Error('Llm', text);
  }

  private async handleStreamSuccess(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    outcome: Extract<StreamRoundOutcome, { kind: 'ok' }>,
    depth: number,
  ): Promise<TurnTransition> {
    const { ctx, emitter, systemPrompt, ensureActive } = turn;
    const { log } = this.deps;
    const { adapter } = prepared;
    const output = outcome.value;

    log.info(`[ChatV2::pipeline] LLM call succeeded, content_len=${utf8ByteLength(output.assistant_message)}`);
    ctx.finalContent = adapter.getAccumulatedContent();
    ctx.finalReasoning = adapter.getAccumulatedReasoning();
    ctx.streamingThinkingBlockId = adapter.getThinkingBlockId();
    ctx.streamingContentBlockId = adapter.getContentBlockId();
    log.info(`[ChatV2::pipeline] After LLM call: final_content_len=${utf8ByteLength(ctx.finalContent)}, final_reasoning=${ctx.finalReasoning === null ? 'None' : `Some(${utf8ByteLength(ctx.finalReasoning)})`}, thinking_block_id=${ctx.streamingThinkingBlockId === null ? 'None' : `Some(${JSON.stringify(ctx.streamingThinkingBlockId)})`}, content_block_id=${ctx.streamingContentBlockId === null ? 'None' : `Some(${JSON.stringify(ctx.streamingContentBlockId)})`}`);
    if (ctx.finalContent === '' && output.assistant_message !== '') ctx.finalContent = output.assistant_message;

    const usage = getOrEstimateUsage(adapter, prepared.foldedMessages, ctx.finalContent, systemPrompt, ctx.options.modelId, log);
    accumulate(ctx.tokenUsage, usage);
    log.info(`[ChatV2::pipeline] Token usage for round ${depth}: prompt=${usage.promptTokens}, completion=${usage.completionTokens}, total=${usage.totalTokens}, source=${usage.source}; Accumulated: prompt=${ctx.tokenUsage.promptTokens}, completion=${ctx.tokenUsage.completionTokens}, total=${ctx.tokenUsage.totalTokens}, source=${ctx.tokenUsage.source}`);

    const active = await this.resolveActiveApiConfig(ctx);
    ensureActive();
    if (this.handleDesktopInterrupt(turn, prepared)) return { kind: 'retry_round' };
    if (!ctx.needsCompaction && shouldCompact({ tokenUsage: ctx.tokenUsage, options: ctx.options }, active)) {
      ctx.needsCompaction = true;
    }
    this.deps.recordUsage({
      ...outcome.timing, model: ctx.modelDisplayName ?? ctx.options.modelId ?? 'unknown',
      promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
      reasoningTokens: usage.reasoningTokens ?? null, cachedTokens: usage.cachedTokens ?? null,
      cacheWriteTokens: usage.cacheWriteTokens ?? null, sessionId: ctx.sessionId, success: true,
      errorMessage: null, protocol: protocolOf(active), tokenSource: usage.source,
    });

    const toolCalls = adapter.takeToolCalls();
    const webSources = adapter.takeWebSearchSources();
    if (webSources !== null && webSources.length > 0) {
      log.info(`[ChatV2::pipeline] Server-side web search sources: ${webSources.length} (session=${ctx.sessionId})`);
      ctx.retrievedSources.webSearch = webSources as never;
    }
    const webItems = adapter.takeWebSearchItems();
    if (webItems.length > 0) {
      log.debug(`[ChatV2::pipeline] Collected ${webItems.length} server-side web_search_call item(s) for replay (session=${ctx.sessionId})`);
      ctx.mergeResponseWebSearchItems(webItems);
    }

    if (toolCalls.length > 0 && prepared.toolsDisabled) {
      log.warn(`[ChatV2::pipeline] Ignoring ${toolCalls.length} model-emitted tool call(s) because disableTools=true (session=${ctx.sessionId}, names=${JSON.stringify(toolCalls.map(call => call.name))})`);
      adapter.discardPreparingBlocks();
      adapter.finalizeAll();
    } else if (toolCalls.length > 0) {
      return this.executeToolRound(turn, prepared, toolCalls, depth);
    }

    assignFinalRoundReasoningItems(ctx.responseReasoningByToolCallId as Map<string, JsonValue>,
      adapter.getResponseReasoningItems() as [string | null, JsonValue][]);
    ctx.collectStreamedTextSegments(adapter.getTextSegments(), ctx.assistantMessageId);
    ctx.pendingReasoningForApi = null;
    log.info(`[ChatV2::pipeline] LLM call completed without tool calls, recursion_depth=${depth}, total interleaved_blocks=${ctx.interleavedBlockIds.length}`);
    return { kind: 'stop' };
  }

  private async executeToolRound(
    turn: SingleTurnState,
    prepared: PreparedSingleRound,
    toolCalls: StreamingToolCall[],
    depth: number,
  ): Promise<TurnTransition> {
    const { ctx, emitter, ensureActive } = turn;
    const { log } = this.deps;
    const { adapter } = prepared;
    log.info(`[ChatV2::pipeline] LLM returned ${toolCalls.length} tool calls, executing (parallel-safe calls run concurrently)...`);
    if (this.deps.toolRounds === null) {
      const missingServiceMsg = 'tool round execution requires the chatToolRuntime owner service, which is not installed';
      adapter.failPreparingBlocks(missingServiceMsg);
      throw new ChatV2Error('Tool', missingServiceMsg);
    }
    GoalRuntime.checkModelDispatch(turn.signal);
    adapter.markPreparingPromoted();
    const next = await this.deps.toolRounds.run({
      ctx, emitter, adapter, toolCalls, recursionDepth: depth, desktopSignal: prepared.desktop?.signal,
      frozenToolSchemas: turn.frozenToolSchemas, mcpToolNameMapping: prepared.mapping,
      state: turn.roundState, officeModelScope: prepared.officeAuthorScopeRef.value,
      injectWorkspaceMessages: () => {
        ensureActive();
        const workspace = this.deps.workspace, workspaceId = ctx.workspaceId;
        if (workspace === null || workspaceId === null) return;
        let result: InjectionResult;
        // Rust if let Ok at tool_loop.rs:2389 deliberately ignores check errors.
        try { result = workspace.injector.checkAndInject(turn.workspaceInjectionThrottle, workspaceId, ctx.sessionId, 2); }
        catch { return; }
        if (result.messages.length === 0) return;
        workspace.apply(ctx, emitter, workspaceId, result.messages, prepared.roundId);
        log.info(`[ChatV2::pipeline] Workspace tool-phase injection: ${result.messages.length} messages, depth=${depth}`);
      },
    });
    ensureActive();
    if (next === 'return') return { kind: 'stop' };
    if (typeof next === 'object' && next.kind === 'waiting_user') {
      applyWaitingUserOutput(ctx, next, log);
      return { kind: 'stop' };
    }
    log.debug(`[ChatV2::pipeline] Continuing tool loop, depth=${depth}->${depth + 1}`);
    return { kind: 'next_round' };
  }
}

function applyWaitingUserOutput(
  ctx: PipelineContext,
  next: Extract<ToolRoundOutcome, { kind: 'waiting_user' }>,
  log: TurnLog,
): void {
  const activeVariantId = (ctx.options as { targetVariantId?: string | null }).targetVariantId
    ?? ctx.options.continueVariantId
    ?? null;
  const enrich = (raw: unknown): Record<string, unknown> => {
    const baseObj = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
    return {
      ...baseObj,
      ok: false, status: 'waiting_user', waiting_user: true, waiting_user_reason: next.reason,
      chat_session_id: ctx.sessionId, message_id: ctx.assistantMessageId,
      variant_id: activeVariantId, block_id: next.blockId, tool_call_id: next.toolCallId,
    };
  };
  for (const block of ctx.interleavedBlocks) {
    if (block.id === next.blockId) block.toolOutput = enrich(block.toolOutput);
  }
  for (const item of ctx.toolResults) {
    if ((next.blockId !== '' && item.blockId === next.blockId)
      || (next.toolCallId !== '' && item.toolCallId === next.toolCallId)) {
      item.output = enrich(item.output);
    }
  }
  log.info(
    `[ChatV2::pipeline] Tool loop paused for waiting_user (${next.reason.kind}): `
    + `session=${ctx.sessionId}, message=${ctx.assistantMessageId}, block=${next.blockId}, call=${next.toolCallId}`,
  );
  ctx.pendingReasoningForApi = null;
}

function isWorkspaceInjectionMessage(message: LegacyChatMessage): boolean {
  const metadata = message.metadata;
  return metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
    && (metadata as Record<string, unknown>).workspace_injection === true;
}

/**
 * Inserts mid-loop / idle workspace injections at their chronological tail anchors
 * (after `compiledCurrentUserMessage` or after the triggering tool round's last result)
 * so earlier messages in `chatHistory`, current user content, and prior tool rounds
 * stay byte-identical for KV-cache reuse.
 */
function insertTailWorkspaceInjections(
  messages: LegacyChatMessage[],
  afterCurrentUserIndex: number,
  injections: readonly { afterToolCallId: string | null; message: LegacyChatMessage }[],
): void {
  let userTailCursor = Math.min(afterCurrentUserIndex, messages.length);
  for (const entry of injections) {
    const cloned = structuredClone(entry.message);
    if (entry.afterToolCallId === null) {
      messages.splice(userTailCursor, 0, cloned);
      userTailCursor += 1;
      continue;
    }
    let anchor = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.tool_result?.call_id === entry.afterToolCallId) {
        anchor = index;
        break;
      }
    }
    if (anchor < 0) {
      messages.push(cloned);
      continue;
    }
    let insertAt = anchor + 1;
    while (insertAt < messages.length) {
      const current = messages[insertAt]!;
      if (
        !isTransientSkillMessage(current)
        && !isRetrievalPageImageMessage(current)
        && !isBrowserScreenshotImageMessage(current)
        && !isWorkspaceInjectionMessage(current)
      ) break;
      insertAt += 1;
    }
    messages.splice(insertAt, 0, cloned);
  }
}

/** tool_loop.rs:2521–2580 push_tool_limit_block. */
export function pushToolLimitBlock(ctx: PipelineContext, emitter: ChatV2Emitter, limitMessage: string,
  payload: Record<string, unknown>, log: TurnLog): void {
  const blockId = ChatV2StreamingAdapter.generateBlockId();
  const now = Date.now();
  emitter.emitStart('tool_limit', ctx.assistantMessageId, blockId, null, null);
  emitter.emitEnd('tool_limit', blockId, payload, null);
  ctx.addInterleavedBlock({ id: blockId, messageId: ctx.assistantMessageId, type: 'tool_limit',
    status: 'success', content: limitMessage, startedAt: now, endedAt: now, firstChunkAt: now });
  log.info(`[ChatV2::pipeline] Created tool_limit block: id=${blockId}, message_id=${ctx.assistantMessageId}`);
}

/**
 * Unified turn-execution kernel & shared round primitives for single-variant
 * (`ToolLoop` / `execute.ts` / `text-execution.ts`) and multi-variant (`runVariant` / `variant-run.ts`).
 */
import type { Context } from '@deepseek-ai/cordis';
import { preBudgetOutput } from '../../../kernel/agent-api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { McpToolSchema, TokenUsage, ToolResultInfo } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import type { SendContextRef } from '../../../../contracts/ipc/generated/_shared.ts';
import { ChatV2Error, type ChatV2Emitter, type MessageSources, type SharedContext } from '../../chat/api.ts';
import {
  LLM_ERROR_CODE_COMPACTION_REQUIRED, LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED, llmErrorCode,
  type LLMManager, type LlmStreamEvents, type LlmStreamHooks, type StandardModel2Output,
} from '../../llm/api.ts';
import type { JsonValue } from '../../../platform/errors/api.ts';
import type { PipelineContext } from './pipeline-context.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { isLoadSkillsToolName, isMcpToolAllowedByPolicy, prepareExternalToolSchema } from './canonical-tools.ts';
import { freezeToolFaceForPromptCache } from './tool-face.ts';
import {
  buildInLoopSkillMessages, effectiveSkillBody, skillBodyDigest,
  type SkillInjectionAudit, type SkillToolContractOptions,
} from './skill-injection.ts';
import {
  insertOrReplaceBrowserScreenshotMessage, isBrowserScreenshotImageMessage,
  planBrowserScreenshotBudget, type BrowserScreenshotBudgetPlan,
} from './retrieval-images.ts';
import { PromptBuilder, type SystemPromptParts } from './prompt-builder.ts';
import type { PromptSources } from './execute.ts';
import type { ToolAdvertisement } from './tool-round.ts';
import { StreamHooksGuard } from './stream-hooks-guard.ts';
import { isRetryableLlmError } from './parallel-exec.ts';
import { LLM_STREAM_MAX_TOTAL_SECS } from './constants.ts';
import { runStreamWithWatchdog, StreamTimeoutError, type StreamActivity } from './stream-watchdog.ts';
import { fromEstimate } from './token-usage.ts';
import { estimateTokensWithModel } from './token-budget.ts';
import {
  compactionDidCompact, compactionIsFailed, compactionReasonCode, compactionTokenEstimates,
  type CompactionOutcome,
} from './compaction-outcome.ts';

export type TurnLog = Pick<Context['logger'], 'info' | 'warn' | 'error' | 'debug'>;
export const LLM_MAX_RETRIES = 2;
export const LLM_RETRY_DELAY_MS = 1000;

export const errorMessage = (error: unknown): string => error instanceof Error ? error.message
  : error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message : String(error);

export const errorDetails = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'details' in error ? (error as { details: unknown }).details : null;

export function llmErrorCodeOf(error: unknown): string | null {
  const details = errorDetails(error);
  return details == null ? null : llmErrorCode({ details } as Parameters<typeof llmErrorCode>[0]);
}

export function isInputGuardOverflow(error: unknown): boolean {
  const details = errorDetails(error);
  const stage = details !== null && typeof details === 'object'
    ? ((details as { budget?: { stage?: unknown } }).budget?.stage ?? null) : null;
  return llmErrorCodeOf(error) === LLM_ERROR_CODE_CONTEXT_WINDOW_EXCEEDED && stage === 'input_guard';
}

export function sleepCancellable(ms: number, signal: AbortSignal | null): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(true); return; }
    const abort = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(false); }, ms);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Shared `vision_quality` smart default for single-variant and multi-variant turns. */
export function resolveVisionQualityForRefs(
  specified: string | null | undefined, refs: readonly SendContextRef[], log: TurnLog, logLabel = 'vision_quality',
): string {
  if (specified != null && specified !== '' && specified !== 'auto') {
    log.debug(`[ChatV2::pipeline] ${logLabel}: user specified '${specified}'`);
    return specified;
  }
  let images = 0, pdfOrTextbook = false;
  for (const ref of refs) {
    for (const block of ref.formattedBlocks) if (block.type === 'image') images += 1;
    const type = ref.typeId.toLowerCase();
    if (type.includes('pdf') || type.includes('textbook') || type.includes('file') || ref.resourceId.startsWith('tb_')) pdfOrTextbook = true;
  }
  const quality = pdfOrTextbook || images >= 6 ? 'low' : images >= 2 ? 'medium' : 'high';
  log.info(`[ChatV2::pipeline] ${logLabel}: auto -> '${quality}' (images=${images}, has_pdf_or_textbook=${pdfOrTextbook})`);
  return quality;
}

/** Shared prompt builder over `PromptSources` for byte-identical `stableSystem` across single & multi-variant. */
export async function buildPromptPartsFromSources(
  sources: PromptSources, ctx: PipelineContext, options: PipelineContext['options'],
  extra: { sources?: MessageSources; shared?: SharedContext; advertisement: ToolAdvertisement | null },
): Promise<SystemPromptParts> {
  const canvasNote = await sources.canvasNote(ctx);
  const kernelResult = sources.memoryKernel ? await sources.memoryKernel(ctx) : { kernel: null, delta: null, handled: false };
  const userProfile = kernelResult.handled ? null : await sources.userProfile(ctx);
  const learnerProfile = kernelResult.handled ? null : sources.learnerProfile(ctx);
  const pluginExtensions = sources.pluginExtensions ? await sources.pluginExtensions(ctx) : null;
  const builder = new PromptBuilder(options.systemPromptOverride).withOptions(options, extra.advertisement);
  if (extra.shared !== undefined) builder.withSharedContext(extra.shared);
  else if (extra.sources !== undefined) builder.withMessageSources(extra.sources);
  return builder
    .withCanvasNote(canvasNote).withUserProfile(userProfile).withLearnerProfile(learnerProfile)
    .withMemoryKernel(kernelResult.kernel).withMemoryDelta(kernelResult.delta)
    .withPluginExtensions(pluginExtensions).withProjectAgentsInstructions(sources.agentsInstructions(ctx))
    .withActiveTodos(null).withActiveGoal(sources.activeGoal(ctx.sessionId))
    .withInsightHints(sources.insightHints(ctx)).withRendererCapabilities(sources.rendererCapabilities())
    .buildSplit();
}

/** Binds all streaming adapter callbacks through `StreamActivity` so single & multi-variant stay in parity. */
export interface BindableStreamAdapter {
  onContentChunk(text: string): void;
  onReasoningChunk(text: string): void;
  onToolCallStart?(id: string, name: string): void;
  onToolCallArgsDelta?(id: string, delta: string): void;
  onToolCall?(message: LegacyChatMessage): void;
  onToolResult?(message: LegacyChatMessage): void;
  onResponseReasoningItem(item: unknown): void;
  onThoughtSignature(signature: string): void;
  onWebSearch(payload: unknown): void;
  onUsage(usage: unknown): void;
  onComplete(): void;
}

export function bindAdapterStreamHooks(
  activity: StreamActivity,
  adapter: BindableStreamAdapter,
  options: { includeTools?: boolean } = {},
): LlmStreamHooks {
  const includeTools = options.includeTools ?? true;
  return activity.bind({
    onContentChunk: value => adapter.onContentChunk(value),
    onReasoningChunk: value => adapter.onReasoningChunk(value),
    ...(includeTools && adapter.onToolCallStart ? { onToolCallStart: (id, name) => adapter.onToolCallStart!(id, name) } : {}),
    ...(includeTools && adapter.onToolCallArgsDelta ? { onToolCallArgsDelta: (id, delta) => adapter.onToolCallArgsDelta!(id, delta) } : {}),
    ...(includeTools && adapter.onToolCall ? { onToolCall: value => adapter.onToolCall!(value as unknown as LegacyChatMessage) } : {}),
    ...(includeTools && adapter.onToolResult ? { onToolResult: value => adapter.onToolResult!(value as unknown as LegacyChatMessage) } : {}),
    onResponseReasoningItem: value => adapter.onResponseReasoningItem(value),
    onThoughtSignature: value => adapter.onThoughtSignature(value),
    onWebSearch: value => adapter.onWebSearch(value),
    onUsage: value => adapter.onUsage(value),
    onComplete: () => adapter.onComplete(),
  });
}

/** token_resources.rs:21–130 shared API-usage or heuristic fallback estimation. */
export function getOrEstimateUsage(
  adapter: { getApiUsage(): TokenUsage | null; getAccumulatedReasoning(): string | null },
  messages: readonly LegacyChatMessage[], completion: string, systemPrompt: string,
  modelId: string | null | undefined, log: TurnLog,
): TokenUsage {
  const api = adapter.getApiUsage();
  if (api !== null) {
    log.debug(`[ChatV2::pipeline] Using API usage: prompt=${api.promptTokens}, completion=${api.completionTokens}`);
    return api;
  }
  log.debug('[ChatV2::pipeline] API usage not available, using estimation');
  let prompt = systemPrompt === '' ? '' : `${systemPrompt}\n`;
  for (const entry of messages) {
    prompt += `${entry.role}: ${entry.content}\n`;
    if (entry.thinking_content != null) prompt += `${entry.thinking_content}\n`;
    if (entry.tool_call != null) prompt += `${JSON.stringify(entry.tool_call.args_json)}\n`;
    if (entry.tool_result?.data_json != null) prompt += `${JSON.stringify(entry.tool_result.data_json)}\n`;
  }
  const reasoning = adapter.getAccumulatedReasoning();
  const reasoningTokens = reasoning === null || reasoning === '' ? null : estimateTokensWithModel(reasoning, modelId);
  const usage = fromEstimate(estimateTokensWithModel(prompt, modelId) + messages.length * 4,
    Math.min(0xffff_ffff, estimateTokensWithModel(completion, modelId) + (reasoningTokens ?? 0)), true);
  return reasoningTokens === null ? usage : { ...usage, reasoningTokens };
}

/** Flushes partial adapter state into `PipelineContext` on completion, cancel, or failure. */
export function collectPartialAdapterContent(ctx: PipelineContext): boolean {
  const adapter = ctx.currentAdapter;
  if (adapter === null) return false;
  adapter.flushBuffersSilently();
  if (ctx.finalContent === '') ctx.finalContent = adapter.getAccumulatedContent();
  if (ctx.finalReasoning === null || ctx.finalReasoning === '') ctx.finalReasoning = adapter.getAccumulatedReasoning();
  ctx.streamingThinkingBlockId ??= adapter.getThinkingBlockId();
  ctx.streamingContentBlockId ??= adapter.getContentBlockId();
  ctx.collectStreamedTextSegments(adapter.getTextSegments(), ctx.assistantMessageId);
  return true;
}

/** helpers.rs:186–225 */
export function loadMcpToolPolicy(read: (key: string) => string | null): [string[], string[]] {
  const list = (key: string) => (read(key) ?? '').split(',').map(rustTrim).filter(entry => entry !== '');
  const raw = read('mcp.tools.advertise_all_tools');
  const advertiseAll = raw !== null && ['true', '1'].includes(rustTrim(raw).replace(/[A-Z]/g, c => c.toLowerCase()));
  return [advertiseAll ? [] : list('mcp.tools.whitelist'), list('mcp.tools.blacklist')];
}

export type McpToolRoute = { rawToolName: string; preferredServerId: string | null };

/** Filters frontend MCP schemas against policy + executable-only advertisement and populates reverse-mapping. */
export function filterAndPrepareMcpSchemas(options: {
  schemas: readonly McpToolSchema[]; whitelist: readonly string[]; blacklist: readonly string[];
  advertisement: { advertises(toolName: string): boolean } | null; mapping: Map<string, McpToolRoute>;
  log: TurnLog; logTag: string; refreshed?: boolean;
}): unknown[] {
  const { schemas, whitelist, blacklist, advertisement, mapping, log, logTag, refreshed = false } = options;
  const values: unknown[] = [], withheld: string[] = [];
  for (const tool of schemas) {
    if (!isMcpToolAllowedByPolicy(tool, whitelist, blacklist)) {
      log.debug(`[${logTag}] Tool '${tool.name}' ${blacklist.includes(tool.name) ? 'blocked by blacklist' : 'not in whitelist'}`);
      continue;
    }
    const prepared = prepareExternalToolSchema(tool, true);
    if (prepared === null) {
      log.warn(`[${logTag}] Skipping ${refreshed ? 'refreshed ' : ''}MCP tool with blank API name: raw='${tool.name}'`);
      continue;
    }
    if (!refreshed && tool.serverId != null && rustTrim(tool.serverId) === '') {
      log.warn(`[${logTag}] Ignoring blank MCP server id for tool '${prepared.rawToolName}'`);
    }
    // RUST-FIX(RF-W02-executable-only-tool-face): withheld names never enter the frozen order.
    if (advertisement !== null && !advertisement.advertises(prepared.rawToolName)) {
      withheld.push(prepared.rawToolName);
      continue;
    }
    mapping.set(prepared.apiName, { rawToolName: prepared.rawToolName, preferredServerId: prepared.preferredServerId });
    values.push(prepared.schema);
  }
  const passed = values.length + withheld.length;
  if (!refreshed && passed < schemas.length) log.info(`[${logTag}] MCP policy filtered: ${passed}/${schemas.length} tools allowed`);
  if (withheld.length > 0) log.info(`[${logTag}] Withheld ${withheld.length} tool schema(s) without an executable executor: ${JSON.stringify(withheld)}`);
  return values;
}

/** Applies KV-cache tool-face freezing and saved-schema fallback when `toolsDisabled` keeps a frozen prefix active. */
export function applyFrozenToolFace(params: {
  sessionId: string; tools: unknown[] | null; toolsDisabled: boolean; hasFrozenToolFace: boolean;
  frozenOrder: string[]; frozenSchemas: Map<string, unknown>; persistOrder?: boolean;
  toolFace: {
    storeOrder?(sessionId: string, baseline: readonly string[]): void;
    loadSchemas?(sessionId: string): unknown[];
    storeSchemas?(sessionId: string, schemas: readonly unknown[], digest?: string | null): void;
  };
}): { tools: unknown[] | null; digest: string | null; loadedFromSavedSchemas: boolean } {
  let effectiveTools = params.tools;
  let loadedFromSavedSchemas = false;
  if (params.toolsDisabled && params.hasFrozenToolFace && (!Array.isArray(effectiveTools) || effectiveTools.length === 0)) {
    const savedSchemas = params.toolFace.loadSchemas?.(params.sessionId) ?? [];
    if (savedSchemas.length > 0) { effectiveTools = savedSchemas; loadedFromSavedSchemas = true; }
  }
  if (!Array.isArray(effectiveTools) || effectiveTools.length === 0) {
    return { tools: null, digest: null, loadedFromSavedSchemas };
  }
  const digest = freezeToolFaceForPromptCache(effectiveTools, params.frozenOrder, params.frozenSchemas);
  if (params.persistOrder) params.toolFace.storeOrder?.(params.sessionId, params.frozenOrder);
  if (!loadedFromSavedSchemas) params.toolFace.storeSchemas?.(params.sessionId, effectiveTools, digest);
  return { tools: effectiveTools, digest, loadedFromSavedSchemas };
}

const objectField = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;

/** Shared progressive disclosure for `load_skills` tool results (`preBudgetOutput` + embedded tools + audit + anchors). */
export function applyProgressiveSkillDisclosure(params: {
  results: readonly ToolResultInfo[]; options: PipelineContext['options']; tailProxy: boolean;
  toolContracts: SkillToolContractOptions | undefined; injectedSkillIds: Set<string>;
  cumulativeAudit: SkillInjectionAudit; log: TurnLog; logTag: string; recordAnchors?: boolean;
  syncAuditSkillStateVersion?: boolean;
  advanceSkillStateVersion(loadedIds: readonly string[]): number;
  onEmbeddedToolsExpanded?(schemas: McpToolSchema[], loadedIds: readonly string[], addedCount: number): void;
}): [string, string | null, LegacyChatMessage[]][] {
  const { results, options, tailProxy, toolContracts, injectedSkillIds, cumulativeAudit, log, logTag } = params;
  const batches: [string, string | null, LegacyChatMessage[]][] = [];
  const roundLast = results.at(-1)?.toolCallId;
  const roundLastId = roundLast == null || roundLast === '' ? null : roundLast;
  let contentsCache: Map<string, string> | null = null;
  const contents = () => (contentsCache ??= new Map(Object.entries(options.replaySkillContents ?? options.skillContents ?? {})));
  const dependencies = options.skillDependencies == null ? null : new Map(Object.entries(options.skillDependencies));

  for (const result of results) {
    if (!isLoadSkillsToolName(result.toolName) || !result.success) continue;
    const inner = objectField(preBudgetOutput(result), 'result');
    const ids = objectField(inner, 'loaded_skill_ids') ?? objectField(inner, 'skill_ids');
    if (!Array.isArray(ids)) continue;
    const loaded = ids.filter((id): id is string => typeof id === 'string');
    if (loaded.length === 0) continue;

    if (tailProxy) {
      log.debug(`[${logTag}] Deferred tools stay out of frozen tools[] and are delivered via <skill_tools>.`);
    } else if (options.skillEmbeddedTools != null) {
      const fresh = loaded.flatMap(id => options.skillEmbeddedTools![id] ?? []);
      if (fresh.length > 0) {
        const schemas = (options.mcpToolSchemas ??= []) as McpToolSchema[];
        const before = schemas.length;
        const existing = new Set(schemas.map(tool => tool.name));
        let added = 0;
        for (const tool of fresh) if (!existing.has(tool.name)) { schemas.push(tool as McpToolSchema); existing.add(tool.name); added += 1; }
        if (added > 0) {
          log.info(`[${logTag}] 🆕 Progressive disclosure: added ${added} tools from skills ${JSON.stringify(loaded)}, total tools: ${before} -> ${schemas.length}`);
          params.onEmbeddedToolsExpanded?.(schemas, loaded, added);
        }
      }
    }

    const version = params.advanceSkillStateVersion(loaded);
    const anchor = result.toolCallId;
    if (anchor == null || anchor === '') continue;
    const batch = buildInLoopSkillMessages(loaded, contents(), dependencies, options.contextLimit ?? null, injectedSkillIds, version, toolContracts);
    cumulativeAudit.missingSkillIds.push(...batch.audit.missingSkillIds);
    cumulativeAudit.droppedSkillIds.push(...batch.audit.droppedSkillIds);
    if (batch.audit.injectedSkillIds.length === 0) continue;

    for (const id of batch.audit.injectedSkillIds) injectedSkillIds.add(id);
    cumulativeAudit.injectedSkillIds.push(...batch.audit.injectedSkillIds);
    cumulativeAudit.estimatedTokens += batch.audit.estimatedTokens;
    if (params.syncAuditSkillStateVersion) cumulativeAudit.skillStateVersion = version;

    if (params.recordAnchors) {
      const anchors = options.skillInjectionAnchors ??= { beforeTurnUser: false };
      (anchors.toolAnchored ??= []).push({ toolCallId: anchor, skillIds: [...batch.audit.injectedSkillIds], roundLastToolCallId: roundLastId });
      for (const id of batch.audit.injectedSkillIds) {
        const body = contents().get(id);
        if (body !== undefined) (anchors.skillContentDigests ??= {})[id] = skillBodyDigest(id, effectiveSkillBody(id, body, toolContracts));
      }
      log.info(`[${logTag}] P1-8: anchored ${batch.audit.injectedSkillIds.length} in-loop skill(s) after load_skills tool_call_id=${anchor}`);
    }
    batches.push([anchor, roundLastId, batch.messages]);
  }
  return batches;
}

/** Computes hysteresis budget and invokes the screenshot injector only when slots remain. */
export async function resolveBrowserScreenshotForRound(params: {
  results: readonly ToolResultInfo[]; imageBudget: number; nonScreenshotImages: number;
  existingScreenshots: readonly LegacyChatMessage[];
  inject: (results: readonly ToolResultInfo[], budget: { imageBudget: number; imagesInRequest: number }) => Promise<LegacyChatMessage | null>;
}): Promise<{ plan: BrowserScreenshotBudgetPlan; screenshot: LegacyChatMessage | null }> {
  const plan = planBrowserScreenshotBudget(params.imageBudget, params.nonScreenshotImages, params.existingScreenshots);
  const screenshot = plan.maxBeforeEvict <= 0
    ? null : await params.inject(params.results, { imageBudget: params.imageBudget, imagesInRequest: plan.imagesInRequest });
  return { plan, screenshot };
}

/** Inserts a new browser screenshot or evicts excess oldest screenshots when budget shrank. */
export function applyBrowserScreenshotToMessages(
  messages: LegacyChatMessage[], roundLastToolCallId: string, screenshot: LegacyChatMessage | null, maxBeforeEvict: number,
): void {
  if (screenshot !== null) { insertOrReplaceBrowserScreenshotMessage(messages, roundLastToolCallId, screenshot, { maxBeforeEvict }); return; }
  const existingIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) if (isBrowserScreenshotImageMessage(messages[i]!)) existingIndices.push(i);
  const removeCount = Math.max(0, existingIndices.length - Math.max(0, maxBeforeEvict));
  for (let i = removeCount - 1; i >= 0; i -= 1) messages.splice(existingIndices[i]!, 1);
}

/** Seeds common LLM request context flags (`prefetched_*`, feature flags, `vision_quality`). */
export function seedBaseLlmContext(
  target: Map<string, unknown> | Record<string, JsonValue>,
  sources: { rag?: unknown; memory?: unknown; graph?: unknown; webSearch?: unknown },
  options: PipelineContext['options'],
  visionQuality: string,
): void {
  const set = (key: string, value: unknown): void => {
    if (target instanceof Map) target.set(key, value);
    else target[key] = value as JsonValue;
  };
  if (sources.rag != null) set('prefetched_rag_sources', structuredClone(sources.rag));
  if (sources.memory != null) set('prefetched_memory_sources', structuredClone(sources.memory));
  if (sources.graph != null) set('prefetched_graph_sources', structuredClone(sources.graph));
  if (sources.webSearch != null) set('prefetched_web_search_sources', structuredClone(sources.webSearch));
  set('memory_enabled', options.memoryEnabled ?? true);
  set('rag_enabled', options.ragEnabled ?? true);
  set('web_search_enabled', options.webSearchEnabled ?? true);
  set('vision_quality', visionQuality);
}

export type StreamRoundTiming = { durationMs: number; firstTokenMs: number | null };
export type StreamRoundOutcome<T = StandardModel2Output> =
  | { kind: 'ok'; value: T; timing: StreamRoundTiming }
  | { kind: 'cancelled'; timing: StreamRoundTiming }
  | { kind: 'error'; error: unknown; timing: StreamRoundTiming };

export interface StreamRoundExecutionParams<T = StandardModel2Output> {
  streamEvents: LlmStreamEvents; llm: LLMManager; streamEvent: string; hooks: LlmStreamHooks; activity: StreamActivity;
  cancellation: AbortSignal | null;
  idleConfig: { idleMs: number; firstTokenMs: number; cancelOnIdle: boolean };
  hasOutput(): boolean; hasPartialText(): boolean; beforeAttempt(): void;
  startStream(abandoned: AbortSignal): Promise<T>;
  cancelUpstream?(): void | Promise<void>;
  flushOnFailure?(): void; resetForRetry(): void;
  onTransientRetry?(retry: number, maxRetries: number, delayMs: number, error: unknown): void;
  onOutputSuppressedRetry?(): void; onRetrySucceeded?(retry: number): void;
  checkOuterCancelled?(): void; onTiming?(timing: StreamRoundTiming): void;
  maxRetries?: number; retryDelayMs?: number;
}

/** Shared provider stream execution with `StreamHooksGuard`, `runStreamWithWatchdog`, and pre-output transient retry. */
export async function executeStreamWithRetry<T = StandardModel2Output>(
  params: StreamRoundExecutionParams<T>,
): Promise<StreamRoundOutcome<T>> {
  const { streamEvents, llm, streamEvent, hooks, activity, cancellation, idleConfig } = params;
  const maxRetries = params.maxRetries ?? LLM_MAX_RETRIES;
  const retryDelayMs = params.retryDelayMs ?? LLM_RETRY_DELAY_MS;
  const guard = new StreamHooksGuard(streamEvents, llm, streamEvent, hooks);
  streamEvents.registerStreamHooks(streamEvent, hooks);

  const runOnce = async (): Promise<{ kind: 'ok'; value: T } | { kind: 'cancelled' } | { kind: 'error'; error: unknown }> => {
    const outcome = await runStreamWithWatchdog({
      cancellation, start: params.startStream,
      cancelUpstream: params.cancelUpstream ?? (() => {
        streamEvents.unregisterStreamHooksIfOwner(streamEvent, hooks);
        return llm.requestCancelStream(streamEvent);
      }),
      activity, idleLimitMs: idleConfig.idleMs, firstTokenLimitMs: idleConfig.firstTokenMs,
      totalLimitMs: LLM_STREAM_MAX_TOTAL_SECS * 1000, cancelOnIdle: idleConfig.cancelOnIdle,
    });
    params.checkOuterCancelled?.();
    if (outcome.kind === 'cancelled') return { kind: 'cancelled' };
    if (outcome.kind !== 'completed') {
      params.flushOnFailure?.();
      return { kind: 'error', error: new StreamTimeoutError(outcome, params.hasPartialText()) };
    }
    if (outcome.outcome.ok === false) {
      params.flushOnFailure?.();
      return { kind: 'error', error: outcome.outcome.error };
    }
    return { kind: 'ok', value: outcome.outcome.value };
  };

  const roundStarted = performance.now();
  let attemptResult: { kind: 'ok'; value: T } | { kind: 'cancelled' } | { kind: 'error'; error: unknown };
  let timing: StreamRoundTiming = { durationMs: 0, firstTokenMs: null };
  try {
    params.beforeAttempt();
    try { attemptResult = await runOnce(); }
    catch (error) { params.checkOuterCancelled?.(); attemptResult = { kind: 'error', error }; }
    params.checkOuterCancelled?.();

    if (attemptResult.kind === 'error') {
      if (params.hasOutput()) {
        params.onOutputSuppressedRetry?.();
      } else if (llmErrorCodeOf(attemptResult.error) !== LLM_ERROR_CODE_COMPACTION_REQUIRED) {
        for (let retry = 1; retry <= maxRetries; retry += 1) {
          if (cancellation?.aborted) {
            params.checkOuterCancelled?.();
            attemptResult = { kind: 'cancelled' };
            break;
          }
          if (llmErrorCodeOf(attemptResult.error) === LLM_ERROR_CODE_COMPACTION_REQUIRED
            || !isRetryableLlmError(attemptResult.error)) break;
          const delay = retryDelayMs * (1 << (retry - 1));
          params.onTransientRetry?.(retry, maxRetries, delay, attemptResult.error);
          if (await sleepCancellable(delay, cancellation)) {
            params.checkOuterCancelled?.();
            attemptResult = { kind: 'cancelled' };
            break;
          }
          streamEvents.unregisterStreamHooksIfOwner(streamEvent, hooks);
          params.resetForRetry();
          streamEvents.registerStreamHooks(streamEvent, hooks);
          params.beforeAttempt();
          try { attemptResult = await runOnce(); }
          catch (error) { params.checkOuterCancelled?.(); attemptResult = { kind: 'error', error }; }
          params.checkOuterCancelled?.();
          if (attemptResult.kind === 'ok') { params.onRetrySucceeded?.(retry); break; }
          if (attemptResult.kind === 'cancelled') break;
          if (params.hasOutput()) { params.onOutputSuppressedRetry?.(); break; }
        }
      }
    }
    await guard.cleanup();
  } finally {
    timing = activity.timingSince(roundStarted);
    params.onTiming?.(timing);
    await guard.cleanup();
  }
  return { ...attemptResult, timing };
}

/** Shared compaction-required & `input_guard` overflow recovery transition. */
export async function tryCompactionOrOverflowRecovery(params: {
  error: unknown; hasOutput: boolean; overflowRecoveryAttempted: boolean;
  markOverflowAttempted(): void; markCompactionChecked(): void;
  emitter: ChatV2Emitter; log: TurnLog; checkActive?(): void;
  compactForRequest(error: unknown): Promise<boolean>;
  runOverflowCompaction?: () => Promise<CompactionOutcome>;
  onCompacted(): Promise<void>; resetAdapter(): void;
}): Promise<boolean> {
  if (llmErrorCodeOf(params.error) === LLM_ERROR_CODE_COMPACTION_REQUIRED) {
    params.markCompactionChecked();
    const compacted = await params.compactForRequest(params.error);
    params.checkActive?.();
    if (compacted) { await params.onCompacted(); params.checkActive?.(); }
    params.resetAdapter();
    return true;
  }
  if (isInputGuardOverflow(params.error) && !params.hasOutput && !params.overflowRecoveryAttempted && params.runOverflowCompaction) {
    params.markOverflowAttempted();
    try {
      const outcome = await params.runOverflowCompaction();
      params.checkActive?.();
      if (compactionDidCompact(outcome)) {
        const [before, after] = compactionTokenEstimates(outcome);
        params.emitter.emitCompactionCompleted(before, after);
        await params.onCompacted();
        params.checkActive?.();
        params.resetAdapter();
        return true;
      }
      if (compactionIsFailed(outcome)) {
        const reason = compactionReasonCode(outcome);
        if (reason !== null) params.emitter.emitCompactionFailed(reason);
      }
    } catch (recoveryError) {
      params.checkActive?.();
      if (recoveryError instanceof ChatV2Error && recoveryError.kind === 'Cancelled') throw recoveryError;
      params.log.warn(`[compaction] overflow recovery failed: ${errorMessage(recoveryError)}`);
      params.emitter.emitCompactionFailed('internalError');
    }
  }
  return false;
}

export type TurnPrepareResult<TPrepared> = { kind: 'ready'; prepared: TPrepared } | { kind: 'retry_round' } | { kind: 'stop' };
export type TurnTransition = { kind: 'retry_round' } | { kind: 'next_round' } | { kind: 'stop' };

export interface TurnExecutionStrategy<TPrepared> {
  prepareRound(round: number): Promise<TurnPrepareResult<TPrepared>>;
  executeStream(prepared: TPrepared, round: number): Promise<StreamRoundOutcome>;
  onStreamCancelled(prepared: TPrepared, outcome: Extract<StreamRoundOutcome, { kind: 'cancelled' }>, round: number): Promise<TurnTransition>;
  onStreamError(prepared: TPrepared, outcome: Extract<StreamRoundOutcome, { kind: 'error' }>, round: number): Promise<TurnTransition>;
  onStreamSuccess(prepared: TPrepared, outcome: Extract<StreamRoundOutcome, { kind: 'ok' }>, round: number): Promise<TurnTransition>;
}

/** Explicit turn execution state-machine loop shared by single-variant and multi-variant pipelines. */
export async function runTurnExecutionLoop<TPrepared>(initialRound: number, strategy: TurnExecutionStrategy<TPrepared>): Promise<void> {
  let round = initialRound;
  for (;;) {
    const prep = await strategy.prepareRound(round);
    if (prep.kind === 'stop') return;
    if (prep.kind === 'retry_round') continue;
    const outcome = await strategy.executeStream(prep.prepared, round);
    const transition = outcome.kind === 'cancelled'
      ? await strategy.onStreamCancelled(prep.prepared, outcome, round)
      : outcome.kind === 'error'
        ? await strategy.onStreamError(prep.prepared, outcome, round)
        : await strategy.onStreamSuccess(prep.prepared, outcome, round);
    if (transition.kind === 'stop') return;
    if (transition.kind === 'next_round') round += 1;
  }
}

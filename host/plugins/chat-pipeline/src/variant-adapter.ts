/**
 * pipeline/variant_adapter.rs — streaming adapter for one parallel variant.
 *
 * Thin facade over `StreamingAdapterCore` that synchronises every text segment
 * into the variant's interleaved block list immediately, so cancellation or a
 * dropped stream before `onComplete` retains the full incremental text.
 */
import type { TokenUsage } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { parseApiUsage, toWireTokenUsage } from './token-usage.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import {
  BLOCK_TYPE_THINKING, StreamingAdapterCore,
  type StreamEventMeta, type StreamEventSink, type StreamedTextSegment,
  type StreamingToolCall, type WebSearchSource, type WrapTokenFilter, type WrapTokenModelConfig,
} from './streaming-adapter-core.ts';

export const VARIANT_BLOCK_STATUS_SUCCESS = 'success';

export interface VariantAdapterLog {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

let variantLogger: VariantAdapterLog = { info() {}, warn() {}, debug() {} };

export function configureVariantAdapterLogger(logger: VariantAdapterLog): void {
  variantLogger = logger;
}

export interface VariantMessageBlock {
  id: string;
  messageId: string;
  blockType: string;
  status: string;
  content: string | null;
  startedAt: number | null;
  endedAt: number | null;
  firstChunkAt: number | null;
  blockIndex: number;
}

export interface VariantBlockEvent {
  type: string;
  phase: 'start' | 'chunk' | 'end' | 'error';
  blockId: string;
  chunk?: string;
  result?: unknown;
  payload?: unknown;
  error?: string;
}

/** The variant context surface the adapter drives (L03 stream context or the L04 VariantExecutionContext bridge). */
export interface VariantStreamHost {
  readonly variantId: string;
  readonly messageId: string;
  addInterleavedBlock(block: VariantMessageBlock): number;
  appendInterleavedBlockContent(blockId: string, text: string): boolean;
  getThinkingBlockId(): string | null;
  getContentBlockId(): string | null;
  setThinkingBlockId(blockId: string): void;
  setContentBlockId(blockId: string): void;
  appendContent(text: string): void;
  appendReasoning(text: string): void;
  addToolCall(call: StreamingToolCall): void;
  takeToolCalls(): StreamingToolCall[];
  setUsage(usage: TokenUsage): void;
  resetForNewRound(): void;
  emitToolCallPreparingStart(toolCallId: string, toolName: string, blockId: string, metadata?: StreamEventMeta): void;
  emitStart(type: string, blockId: string, payload: unknown | null): void;
  emitChunk(type: string, blockId: string, chunk: string): void;
  emitEnd(type: string, blockId: string, result: unknown | null): void;
  emitError?(type: string, blockId: string, error: string): void;
}

/**
 * VariantExecutionContext subset needed by the adapter. The production factory
 * binds an immediate event sink; the retained events array is diagnostic only.
 */
export class VariantStreamContext implements VariantStreamHost {
  readonly variantId: string;
  readonly modelId: string;
  readonly messageId: string;
  private readonly blocks: VariantMessageBlock[] = [];
  private readonly interleavedBlockIds: string[] = [];
  private thinkingBlockId: string | null = null;
  private contentBlockId: string | null = null;
  private accumulatedContent = '';
  private accumulatedReasoning = '';
  private collectedToolCalls: StreamingToolCall[] = [];
  private usage: TokenUsage | null = null;
  readonly events: VariantBlockEvent[] = [];
  private readonly now: () => number;
  private readonly sink: StreamEventSink | undefined;

  constructor(variantId: string, modelId: string, messageId: string,
    options: { now?: () => number; sink?: StreamEventSink } = {}) {
    this.variantId = variantId;
    this.modelId = modelId;
    this.messageId = messageId;
    this.now = options.now ?? Date.now;
    this.sink = options.sink;
  }

  addInterleavedBlock(block: VariantMessageBlock): number {
    const existing = this.blocks.find(candidate => candidate.id === block.id);
    if (existing !== undefined) {
      const index = existing.blockIndex;
      block.blockIndex = index;
      Object.assign(existing, block);
      return index;
    }
    const index = this.blocks.length;
    block.blockIndex = index;
    this.interleavedBlockIds.push(block.id);
    this.blocks.push(block);
    return index;
  }

  appendInterleavedBlockContent(blockId: string, text: string): boolean {
    for (let index = this.blocks.length - 1; index >= 0; index--) {
      const block = this.blocks[index]!;
      if (block.id !== blockId) continue;
      block.content = (block.content ?? '') + text;
      block.endedAt = this.now();
      return true;
    }
    return false;
  }

  getInterleavedBlocks(): VariantMessageBlock[] { return this.blocks.map(block => ({ ...block })); }
  getInterleavedBlockIds(): string[] { return [...this.interleavedBlockIds]; }
  /** The variant's owned block ids; interleaved blocks are the streaming subset. */
  blockIds(): string[] { return [...this.interleavedBlockIds]; }
  getThinkingBlockId(): string | null { return this.thinkingBlockId; }
  getContentBlockId(): string | null { return this.contentBlockId; }
  setThinkingBlockId(blockId: string): void { this.thinkingBlockId = blockId; }
  setContentBlockId(blockId: string): void { this.contentBlockId = blockId; }
  appendContent(text: string): void { this.accumulatedContent += text; }
  appendReasoning(text: string): void { this.accumulatedReasoning += text; }
  getAccumulatedContent(): string { return this.accumulatedContent; }
  getAccumulatedReasoning(): string { return this.accumulatedReasoning; }
  addToolCall(call: StreamingToolCall): void { this.collectedToolCalls.push(call); }
  takeToolCalls(): StreamingToolCall[] {
    const calls = this.collectedToolCalls;
    this.collectedToolCalls = [];
    return calls;
  }
  setUsage(usage: TokenUsage): void { this.usage = usage; }
  getUsage(): TokenUsage | null { return this.usage; }

  /** variant_context.rs `reset_for_new_round`: accumulated text/ids only. */
  resetForNewRound(): void {
    this.accumulatedContent = '';
    this.accumulatedReasoning = '';
    this.thinkingBlockId = null;
    this.contentBlockId = null;
  }

  private eventMeta(): StreamEventMeta {
    return { variantId: this.variantId, skillStateVersion: null, roundId: null };
  }

  emitToolCallPreparingStart(toolCallId: string, toolName: string, blockId: string,
    metadata?: StreamEventMeta): void {
    this.events.push({
      type: 'tool_call_preparing', phase: 'start', blockId,
      result: { toolCallId, toolName },
    });
    this.sink?.emitToolCallPreparingStart(this.messageId, toolCallId, toolName, blockId,
      { ...this.eventMeta(), ...metadata, variantId: this.variantId });
  }

  emitStart(type: string, blockId: string, payload: unknown | null): void {
    this.events.push({ type, phase: 'start', blockId, payload });
    this.sink?.emitStart(type, this.messageId, blockId, payload, this.eventMeta());
  }

  emitChunk(type: string, blockId: string, chunk: string): void {
    this.events.push({ type, phase: 'chunk', blockId, chunk });
    this.sink?.emitChunk(type, blockId, chunk, this.eventMeta());
  }

  emitEnd(type: string, blockId: string, result: unknown | null): void {
    this.events.push({ type, phase: 'end', blockId, result });
    this.sink?.emitEnd(type, blockId, result, this.eventMeta());
  }

  emitError(type: string, blockId: string, error: string): void {
    this.events.push({ type, phase: 'error', blockId, error });
    this.sink?.emitError(type, blockId, error, this.eventMeta());
  }
}

export interface VariantAdapterOptions {
  modelConfig?: WrapTokenModelConfig | null;
  enableThinking: boolean;
  skillStateVersion?: number | null;
  roundId?: string | null;
  contentWrapTokenFilter?: WrapTokenFilter;
  reasoningWrapTokenFilter?: WrapTokenFilter;
  now?: () => number;
  generateBlockId?: () => string;
}

export function authoritativeContentResult(content: string): { content: string } {
  return { content };
}

export class VariantStreamingAdapter {
  private readonly ctx: VariantStreamHost;
  private readonly now: () => number;
  private readonly core: StreamingAdapterCore;
  private collectedToolCallCount = 0;

  constructor(ctx: VariantStreamHost, options: VariantAdapterOptions) {
    this.ctx = ctx;
    this.now = options.now ?? Date.now;
    const syncSegment = (segment: StreamedTextSegment): void => {
      if (segment.content === '') return;
      ctx.addInterleavedBlock({
        id: segment.blockId,
        messageId: ctx.messageId,
        blockType: segment.blockType,
        status: VARIANT_BLOCK_STATUS_SUCCESS,
        content: segment.content,
        startedAt: segment.startedAt,
        endedAt: segment.endedAt ?? this.now(),
        firstChunkAt: segment.startedAt,
        blockIndex: 0,
      });
    };
    this.core = new StreamingAdapterCore({
      emitStart: (type, blockId, payload) => ctx.emitStart(type, blockId, payload),
      emitChunk: (type, blockId, chunk) => ctx.emitChunk(type, blockId, chunk),
      emitEnd: (type, blockId, result) => ctx.emitEnd(type, blockId, result),
      emitError: (type, blockId, error) => {
        if (ctx.emitError) ctx.emitError(type, blockId, error);
        else ctx.emitEnd(type, blockId, null);
      },
      emitToolCallPreparingStart: (toolCallId, toolName, blockId, meta) =>
        ctx.emitToolCallPreparingStart(toolCallId, toolName, blockId, meta),
      onBlockOpened: (blockType, blockId) => {
        if (blockType === BLOCK_TYPE_THINKING) ctx.setThinkingBlockId(blockId);
        else ctx.setContentBlockId(blockId);
      },
      onTextAccumulated: (blockType, text) => {
        if (blockType === BLOCK_TYPE_THINKING) ctx.appendReasoning(text);
        else ctx.appendContent(text);
      },
      onSegmentAppended: (segment, delta) => {
        // Sync incrementally so a cancelled or dropped stream retains every chunk.
        if (!ctx.appendInterleavedBlockContent(segment.blockId, delta)) {
          syncSegment(segment);
        }
      },
      onSegmentFinished: segment => syncSegment(segment),
      onToolCallCollected: call => {
        this.collectedToolCallCount += 1;
        ctx.addToolCall(call);
      },
    }, { ...options, retainPreparingOnCollect: true });
  }

  takeToolCalls(): StreamingToolCall[] {
    this.collectedToolCallCount = 0;
    return this.ctx.takeToolCalls();
  }

  hasToolCalls(): boolean { return this.collectedToolCallCount > 0; }
  hasPreparingBlocks(): boolean { return this.core.hasPreparingBlocks(); }
  hasPartialText(): boolean { return this.core.hasPartialText(); }
  markPreparingPromoted(toolCallIds?: Iterable<string>): void { this.core.markPreparingPromoted(toolCallIds); }
  discardPreparingBlocks(): number { return this.core.discardPreparingBlocks(); }
  failPreparingBlocks(error: string): number { return this.core.failPreparingBlocks(error); }
  flushBuffersSilently(): void { this.core.flushBuffersSilently(); }
  getThoughtSignature(): string | null { return this.core.getThoughtSignature(); }
  getResponseReasoningItems(): Array<[string | null, unknown]> { return this.core.getResponseReasoningItems(); }
  takeWebSearchSources(): WebSearchSource[] | null { return this.core.takeWebSearchSources(); }
  takeWebSearchItems(): unknown[] { return this.core.takeWebSearchItems(); }

  /** variant_adapter.rs `reset_for_new_round`. */
  resetForNewRound(nextRoundId?: string | null): void {
    this.collectedToolCallCount = 0;
    this.core.reset(nextRoundId);
    this.ctx.resetForNewRound();
  }

  onToolCallStart(toolCallId: string, toolName: string): void {
    variantLogger.info(`[ChatV2::VariantAdapter] Tool call start: variant=${this.ctx.variantId}, id=${toolCallId}, name=${toolName}`);
    this.core.onToolCallStart(toolCallId, toolName);
  }

  onToolCallArgsDelta(toolCallId: string, delta: string): void { this.core.onToolCallArgsDelta(toolCallId, delta); }

  onToolCall(message: LegacyChatMessage): void {
    const collected = this.core.onToolCall(message);
    if (collected !== null) {
      variantLogger.info(`[ChatV2::VariantAdapter] Collected tool call: variant=${this.ctx.variantId}, id=${collected.id}, name=${collected.name}`);
    }
  }

  onToolResult(message: LegacyChatMessage): void {
    const result = message.tool_result;
    if (result === undefined || result === null) return;
    variantLogger.debug(`[ChatV2::VariantAdapter] on_tool_result: variant=${this.ctx.variantId}, call_id=${result.call_id}`);
  }

  onThoughtSignature(signature: string): void { this.core.onThoughtSignature(signature); }
  onResponseReasoningItem(item: unknown): void { this.core.onResponseReasoningItem(item); }
  onWebSearch(payload: unknown): void { this.core.onWebSearch(payload); }

  onUsage(usage: unknown): void {
    this.core.touchActivity();
    const parsed = parseApiUsage(usage);
    if (parsed === null) {
      variantLogger.warn(`[ChatV2::VariantAdapter] variant=${this.ctx.variantId} failed to parse usage`);
      return;
    }
    this.ctx.setUsage(toWireTokenUsage(parsed));
    variantLogger.info(`[ChatV2::VariantAdapter] variant=${this.ctx.variantId} usage: `
      + `prompt=${parsed.promptTokens}, completion=${parsed.completionTokens}, `
      + `total=${parsed.totalTokens}, source=${parsed.source}`);
  }

  onContentChunk(text: string): void { this.core.onContentChunk(text); }
  onReasoningChunk(text: string): void { this.core.onReasoningChunk(text); }
  onComplete(): void { this.core.onComplete(); }
  finalizeAll(): void { this.core.finalizeAll(); }
}

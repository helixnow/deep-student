/**
 * pipeline/llm_adapter.rs — single-variant chat-pipeline streaming adapter.
 *
 * Thin facade over `StreamingAdapterCore` that binds single-variant event sink
 * attribution (`StreamEventMeta`) and local tool-call/usage accumulators.
 */
import type { TokenUsage } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { parseApiUsage } from './token-usage.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import {
  BLOCK_TYPE_CONTENT, BLOCK_TYPE_THINKING, EVENT_TYPE_CONTENT, EVENT_TYPE_THINKING,
  EVENT_TYPE_TOOL_CALL_PREPARING, EVENT_TYPE_WEB_SEARCH, StreamingAdapterCore,
  endsWithPotentialThinkEnd, endsWithPotentialThinkStart, generateBlockId,
  identityWrapTokenFilter, isBuiltinRetrievalTool, modelWrapTokenFilter,
  type BlockEventPhase, type StreamEventMeta, type StreamEventSink, type StreamedTextSegment,
  type StreamingToolCall, type WebSearchSource, type WrapTokenFilter, type WrapTokenModelConfig,
} from './streaming-adapter-core.ts';

export {
  BLOCK_TYPE_CONTENT, BLOCK_TYPE_THINKING, EVENT_TYPE_CONTENT, EVENT_TYPE_THINKING,
  EVENT_TYPE_TOOL_CALL_PREPARING, EVENT_TYPE_WEB_SEARCH, identityWrapTokenFilter,
  modelWrapTokenFilter,
};
export type {
  BlockEventPhase, StreamEventMeta, StreamEventSink, StreamedTextSegment,
  StreamingToolCall, WebSearchSource, WrapTokenFilter, WrapTokenModelConfig,
};

export interface StreamingAdapterLog {
  error(message: string): void;
  warn(message: string): void;
}

let adapterLogger: StreamingAdapterLog = { error() {}, warn() {} };

/** Plugin wiring supplies the Cordis logger; unit tests keep the quiet default. */
export function configureStreamingAdapterLogger(logger: StreamingAdapterLog): void {
  adapterLogger = logger;
}

export interface StreamingAdapterOptions {
  modelConfig?: WrapTokenModelConfig | null;
  enableThinking: boolean;
  skillStateVersion?: number | null;
  roundId?: string | null;
  contentWrapTokenFilter?: WrapTokenFilter;
  reasoningWrapTokenFilter?: WrapTokenFilter;
  /** Injectable wall clock for persisted timestamps. */
  now?: () => number;
  /** Injectable monotonic clock for idle detection (Rust `Instant`). */
  elapsed?: () => number;
  /** Injectable block id source for deterministic tests. */
  generateBlockId?: () => string;
}

export class ChatV2StreamingAdapter {
  private readonly messageId: string;
  private readonly core: StreamingAdapterCore;
  private collectedToolCalls: StreamingToolCall[] = [];
  private apiUsage: TokenUsage | null = null;

  constructor(sink: StreamEventSink, messageId: string, options: StreamingAdapterOptions) {
    this.messageId = messageId;
    this.core = new StreamingAdapterCore({
      emitStart: (type, blockId, payload, meta) => sink.emitStart(type, messageId, blockId, payload, meta),
      emitChunk: (type, blockId, chunk, meta) => sink.emitChunk(type, blockId, chunk, meta),
      emitEnd: (type, blockId, result, meta) => sink.emitEnd(type, blockId, result, meta),
      emitError: (type, blockId, error, meta) => sink.emitError(type, blockId, error, meta),
      emitToolCallPreparingStart: (toolCallId, toolName, blockId, meta) =>
        sink.emitToolCallPreparingStart(messageId, toolCallId, toolName, blockId, meta),
      onToolCallCollected: call => { this.collectedToolCalls.push(call); },
      onUnclosedThinkTagFlush: length => {
        adapterLogger.warn(`[ChatV2::LLMAdapter] Flushing unclosed <think> tag content: ${length} chars`);
      },
    }, options);
  }

  idleElapsedMs(): number { return this.core.idleElapsedMs(); }
  getTextSegments(): StreamedTextSegment[] { return this.core.getTextSegments(); }
  getAccumulatedContent(): string { return this.core.getAccumulatedContent(); }
  getAccumulatedReasoning(): string | null { return this.core.getAccumulatedReasoning(); }
  getThinkingBlockId(): string | null { return this.core.getLastBlockId(BLOCK_TYPE_THINKING); }
  getContentBlockId(): string | null { return this.core.getLastBlockId(BLOCK_TYPE_CONTENT); }

  takeToolCalls(): StreamingToolCall[] {
    const calls = this.collectedToolCalls;
    this.collectedToolCalls = [];
    return calls;
  }

  hasToolCalls(): boolean { return this.collectedToolCalls.length > 0; }
  hasPreparingBlocks(): boolean { return this.core.hasPreparingBlocks(); }
  hasPartialText(): boolean { return this.core.hasPartialText(); }
  flushBuffersSilently(): void { this.core.flushBuffersSilently(); }
  markPreparingPromoted(toolCallIds?: Iterable<string>): void { this.core.markPreparingPromoted(toolCallIds); }
  discardPreparingBlocks(): number { return this.core.discardPreparingBlocks(); }
  failPreparingBlocks(error: string): number { return this.core.failPreparingBlocks(error); }
  getApiUsage(): TokenUsage | null { return this.apiUsage; }
  getThoughtSignature(): string | null { return this.core.getThoughtSignature(); }
  getResponseReasoningItems(): Array<[string | null, unknown]> { return this.core.getResponseReasoningItems(); }
  takeWebSearchSources(): WebSearchSource[] | null { return this.core.takeWebSearchSources(); }
  takeWebSearchItems(): unknown[] { return this.core.takeWebSearchItems(); }

  /** Retry reset: clears all accumulators, buffers, and active block ids. */
  resetStreamState(): void {
    this.collectedToolCalls = [];
    this.apiUsage = null;
    this.core.reset();
  }

  onContentChunk(text: string): void { this.core.onContentChunk(text); }
  onReasoningChunk(text: string): void { this.core.onReasoningChunk(text); }
  onToolCallStart(toolCallId: string, toolName: string): void { this.core.onToolCallStart(toolCallId, toolName); }
  onToolCallArgsDelta(toolCallId: string, delta: string): void { this.core.onToolCallArgsDelta(toolCallId, delta); }
  onToolCall(message: LegacyChatMessage): void { this.core.onToolCall(message); }
  onThoughtSignature(signature: string): void { this.core.onThoughtSignature(signature); }
  onResponseReasoningItem(item: unknown): void { this.core.onResponseReasoningItem(item); }

  onUsage(usage: unknown): void {
    this.core.touchActivity();
    const tokenUsage = parseApiUsage(usage);
    if (tokenUsage !== null) this.apiUsage = tokenUsage;
  }

  onWebSearch(payload: unknown): void { this.core.onWebSearch(payload); }
  onComplete(): void { this.core.onComplete(); }

  onError(error: string): void {
    adapterLogger.error(`[ChatV2::pipeline] LLM adapter error for message ${this.messageId}: ${error}`);
    this.core.onError(error);
  }

  finalizeAll(): void { this.core.finalizeAll(); }

  static endsWithPotentialThinkStart(text: string): boolean { return endsWithPotentialThinkStart(text); }
  static endsWithPotentialThinkEnd(text: string): boolean { return endsWithPotentialThinkEnd(text); }
  static isBuiltinRetrievalTool(toolName: string): boolean { return isBuiltinRetrievalTool(toolName); }
  static generateBlockId(): string { return generateBlockId(); }
}

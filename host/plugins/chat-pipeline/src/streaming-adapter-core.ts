/**
 * Single authoritative streaming parser & block-lifecycle core shared by
 * `ChatV2StreamingAdapter` (single-variant) and `VariantStreamingAdapter` (multi-variant).
 *
 * Owns wrap-token filtering, `<think>`/`<thinking>` tag parsing, reasoning/content
 * alternation, tool-call preparing deduplication & args-delta buffering, Responses
 * reasoning-item pairing, Gemini thought signatures, and server-side web-search caching.
 */
import {
  utf8ByteLength, ModelWrapTokenStreamFilter, create_model_wrap_token_filter,
} from '../../../platform/util/index.ts';
import type { LegacyChatMessage } from './microcompact.ts';
import { cloneAgentJson } from '../../../kernel/agent-api.ts';

export const EVENT_TYPE_THINKING = 'thinking';
export const EVENT_TYPE_CONTENT = 'content';
export const EVENT_TYPE_WEB_SEARCH = 'web_search';
export const EVENT_TYPE_TOOL_CALL_PREPARING = 'tool_call_preparing';
export const BLOCK_TYPE_THINKING = 'thinking';
export const BLOCK_TYPE_CONTENT = 'content';

const THINK_START_TAGS = ['<thinking>', '<think>'] as const;
const THINK_END_TAGS = ['</thinking>', '</think>'] as const;
const THINK_START_PREFIXES = ['<thinking', '<thinkin', '<thinki', '<think', '<thin', '<thi', '<th', '<t', '<'] as const;
const THINK_END_PREFIXES = ['</thinking', '</thinkin', '</thinki', '</think', '</thin', '</thi', '</th', '</t', '</', '<'] as const;

export interface StreamedTextSegment {
  blockId: string; blockType: string; content: string; startedAt: number; endedAt: number | null;
}
export type BlockEventPhase = 'start' | 'chunk' | 'end' | 'error';

/** chat_v2/events.rs `RegisteredBlockMeta`: round/skill-state attribution. */
export interface StreamEventMeta {
  skillStateVersion: number | null; roundId: string | null; variantId?: string | null;
}

/** Minimal block-event sink; the L04 emitter is wired once streaming exists. */
export interface StreamEventSink {
  emitStart(type: string, messageId: string, blockId: string | null, payload: unknown | null, meta?: StreamEventMeta): void;
  emitChunk(type: string, blockId: string, chunk: string, meta?: StreamEventMeta): void;
  emitEnd(type: string, blockId: string, result: unknown | null, meta?: StreamEventMeta): void;
  emitError(type: string, blockId: string, error: string, meta?: StreamEventMeta): void;
  emitToolCallPreparingStart(messageId: string, toolCallId: string, toolName: string, blockId: string | null, meta?: StreamEventMeta): void;
}

/** model_special_tokens::ModelWrapTokenStreamFilter subset. */
export interface WrapTokenFilter { process(text: string): string; flush(): string; reset(): void; }
export function identityWrapTokenFilter(): WrapTokenFilter { return new ModelWrapTokenStreamFilter(); }
export interface WrapTokenModelConfig { providerType?: string | null; providerScope?: string | null; model: string; }
export function modelWrapTokenFilter(config?: WrapTokenModelConfig | null): WrapTokenFilter {
  return config == null ? identityWrapTokenFilter()
    : create_model_wrap_token_filter(config.providerType, config.providerScope, config.model);
}

export interface StreamingToolCall { id: string; name: string; arguments: unknown; }
export interface WebSearchSource {
  title: string | null; url: string | null; snippet: string | null; score: null;
  metadata: { sourceType: 'web_search' };
}

export function generateBlockId(): string { return `blk_${globalThis.crypto.randomUUID()}`; }
/** `<think>`/`<thinking>` start-tag prefix detection (never matches `<table>`). */
export function endsWithPotentialThinkStart(text: string): boolean { return THINK_START_PREFIXES.some(p => text.endsWith(p)); }
/** `</think>`/`</thinking>` end-tag prefix detection. */
export function endsWithPotentialThinkEnd(text: string): boolean { return THINK_END_PREFIXES.some(p => text.endsWith(p)); }

export function isBuiltinRetrievalTool(toolName: string): boolean {
  if (toolName.startsWith('mcp_') || toolName.startsWith('mcp.tools.')) return false;
  const stripped = toolName.startsWith('builtin-') ? toolName.slice(8)
    : toolName.startsWith('builtin:') ? toolName.slice(8) : toolName;
  return stripped === 'rag_search' || stripped === 'multimodal_search'
    || stripped === 'unified_search' || stripped === 'web_search' || stripped === 'insight_recall';
}

const fieldOf = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
const stringField = (value: unknown, key: string): string | null => {
  const f = fieldOf(value, key); return typeof f === 'string' ? f : null;
};
const arrayField = (value: unknown, key: string): unknown[] | null => {
  const f = fieldOf(value, key); return Array.isArray(f) ? f : null;
};

function findEarliestTag(text: string, tags: readonly string[]): { pos: number; len: number } | null {
  let bestPos = -1, bestLen = 0;
  for (const tag of tags) {
    const pos = text.indexOf(tag);
    if (pos >= 0 && (bestPos < 0 || pos < bestPos)) { bestPos = pos; bestLen = tag.length; }
  }
  return bestPos < 0 ? null : { pos: bestPos, len: bestLen };
}

type TextBlockKind = typeof BLOCK_TYPE_THINKING | typeof BLOCK_TYPE_CONTENT;

/** Narrow event/state target implemented by single-variant and multi-variant thin adapters. */
export interface StreamingCoreTarget {
  emitStart(type: string, blockId: string, payload: unknown | null, meta: StreamEventMeta): void;
  emitChunk(type: string, blockId: string, chunk: string, meta: StreamEventMeta): void;
  emitEnd(type: string, blockId: string, result: unknown | null, meta: StreamEventMeta): void;
  emitError(type: string, blockId: string, error: string, meta: StreamEventMeta): void;
  emitToolCallPreparingStart(toolCallId: string, toolName: string, blockId: string, meta: StreamEventMeta): void;
  onBlockOpened?(blockType: TextBlockKind, blockId: string): void;
  onSegmentAppended?(segment: StreamedTextSegment, delta: string): void;
  onSegmentFinished?(segment: StreamedTextSegment): void;
  onTextAccumulated?(blockType: TextBlockKind, text: string): void;
  onToolCallCollected?(call: StreamingToolCall): void;
  onUnclosedThinkTagFlush?(length: number): void;
}

export interface StreamingCoreOptions {
  modelConfig?: WrapTokenModelConfig | null;
  enableThinking: boolean;
  skillStateVersion?: number | null;
  roundId?: string | null;
  contentWrapTokenFilter?: WrapTokenFilter;
  reasoningWrapTokenFilter?: WrapTokenFilter;
  now?: () => number;
  elapsed?: () => number;
  generateBlockId?: () => string;
  /** Keeps `preparingBlockIds` entry after `onToolCall` so late deltas still flush (variant parity). */
  retainPreparingOnCollect?: boolean;
}

export class StreamingAdapterCore {
  private readonly target: StreamingCoreTarget;
  private readonly enableThinking: boolean;
  private readonly skillStateVersion: number | null;
  private roundId: string | null;
  private readonly now: () => number;
  private readonly elapsed: () => number;
  private readonly nextBlockId: () => string;
  private readonly retainPreparingOnCollect: boolean;
  private readonly contentWrapFilter: WrapTokenFilter;
  private readonly reasoningWrapFilter: WrapTokenFilter;

  private thinkingBlockId: string | null = null;
  private contentBlockId: string | null = null;
  private textSegments: StreamedTextSegment[] = [];
  private accumulatedContent = '';
  private accumulatedReasoning = '';
  private reasoningContentObserved = false;
  private inThinkTag = false;
  private thinkTagBuffer = '';
  private cachedThoughtSignature: string | null = null;
  private responseReasoningItems: Array<[string | null, unknown]> = [];
  private preparingBlockIds = new Map<string, string>();
  private announcedToolCallIds = new Set<string>();
  private unpromotedPreparingBlockIds = new Map<string, string>();
  private argsDeltaBuffer = new Map<string, string>();
  private lastActivityAt: number;
  private webSearchBlockId: string | null = null;
  private webSearchStartedAt: number | null = null;
  private cachedWebSearchSources: WebSearchSource[] | null = null;
  private cachedWebSearchItems: unknown[] = [];

  constructor(target: StreamingCoreTarget, options: StreamingCoreOptions) {
    this.target = target;
    this.enableThinking = options.enableThinking;
    this.skillStateVersion = options.skillStateVersion ?? null;
    this.roundId = options.roundId ?? null;
    this.now = options.now ?? Date.now;
    this.elapsed = options.elapsed ?? (() => performance.now());
    this.nextBlockId = options.generateBlockId ?? generateBlockId;
    this.retainPreparingOnCollect = options.retainPreparingOnCollect ?? false;
    this.contentWrapFilter = options.contentWrapTokenFilter ?? modelWrapTokenFilter(options.modelConfig);
    this.reasoningWrapFilter = options.reasoningWrapTokenFilter ?? modelWrapTokenFilter(options.modelConfig);
    this.lastActivityAt = this.elapsed();
  }

  touchActivity(): void { this.lastActivityAt = this.elapsed(); }
  idleElapsedMs(): number { return Math.max(0, this.elapsed() - this.lastActivityAt); }
  setRoundId(roundId: string | null): void { this.roundId = roundId; }
  eventMeta(): StreamEventMeta { return { skillStateVersion: this.skillStateVersion, roundId: this.roundId }; }
  getTextSegments(): StreamedTextSegment[] { return this.textSegments.map(s => ({ ...s })); }
  getAccumulatedContent(): string { return this.accumulatedContent; }
  getAccumulatedReasoning(): string | null {
    return this.reasoningContentObserved || this.accumulatedReasoning !== '' ? this.accumulatedReasoning : null;
  }
  getLastBlockId(blockType: TextBlockKind): string | null {
    for (let i = this.textSegments.length - 1; i >= 0; i--) {
      if (this.textSegments[i]!.blockType === blockType) return this.textSegments[i]!.blockId;
    }
    return null;
  }
  hasPartialText(): boolean { return this.accumulatedContent !== '' || this.accumulatedReasoning !== ''; }
  hasPreparingBlocks(): boolean { return this.unpromotedPreparingBlockIds.size > 0; }
  getThoughtSignature(): string | null { return this.cachedThoughtSignature; }
  getResponseReasoningItems(): Array<[string | null, unknown]> {
    return this.responseReasoningItems.map(([id, item]) => [id, structuredClone(item)]);
  }
  takeWebSearchSources(): WebSearchSource[] | null {
    const sources = this.cachedWebSearchSources; this.cachedWebSearchSources = null; return sources;
  }
  takeWebSearchItems(): unknown[] {
    const items = this.cachedWebSearchItems; this.cachedWebSearchItems = []; return items;
  }

  markPreparingPromoted(toolCallIds?: Iterable<string>): void {
    if (toolCallIds === undefined) { this.unpromotedPreparingBlockIds.clear(); return; }
    for (const id of toolCallIds) this.unpromotedPreparingBlockIds.delete(id);
  }

  discardPreparingBlocks(): number {
    return this.closePreparingBlocks((blockId, meta) => this.target.emitEnd(EVENT_TYPE_TOOL_CALL_PREPARING, blockId, null, meta));
  }

  failPreparingBlocks(error: string): number {
    return this.closePreparingBlocks((blockId, meta) => this.target.emitError(EVENT_TYPE_TOOL_CALL_PREPARING, blockId, error, meta));
  }

  private closePreparingBlocks(close: (blockId: string, meta: StreamEventMeta) => void): number {
    if (this.unpromotedPreparingBlockIds.size === 0) return 0;
    const count = this.unpromotedPreparingBlockIds.size;
    const meta = this.eventMeta();
    for (const [toolCallId, blockId] of this.unpromotedPreparingBlockIds) {
      close(blockId, meta);
      this.preparingBlockIds.delete(toolCallId);
      this.argsDeltaBuffer.delete(toolCallId);
    }
    this.unpromotedPreparingBlockIds.clear();
    return count;
  }

  reset(nextRoundId?: string | null): void {
    this.discardPreparingBlocks();
    if (nextRoundId !== undefined) this.roundId = nextRoundId;
    this.accumulatedContent = '';
    this.accumulatedReasoning = '';
    this.reasoningContentObserved = false;
    this.inThinkTag = false;
    this.thinkTagBuffer = '';
    this.contentWrapFilter.reset();
    this.reasoningWrapFilter.reset();
    this.cachedThoughtSignature = null;
    this.responseReasoningItems = [];
    this.preparingBlockIds.clear();
    this.announcedToolCallIds.clear();
    this.unpromotedPreparingBlockIds.clear();
    this.argsDeltaBuffer.clear();
    this.thinkingBlockId = null;
    this.contentBlockId = null;
    this.textSegments = [];
    this.webSearchBlockId = null;
    this.webSearchStartedAt = null;
    this.cachedWebSearchSources = null;
    this.cachedWebSearchItems = [];
    this.touchActivity();
  }

  onContentChunk(text: string): void {
    this.touchActivity();
    if (text === '') return;
    const filtered = this.contentWrapFilter.process(text);
    if (filtered === '') return;
    this.thinkTagBuffer += filtered;
    this.drainThinkTagBuffer('stream');
  }

  onReasoningChunk(text: string): void {
    this.touchActivity();
    if (!this.enableThinking) return;
    this.reasoningContentObserved = true;
    if (text === '') return;
    const filtered = this.reasoningWrapFilter.process(text);
    if (filtered !== '') this.appendDelta(BLOCK_TYPE_THINKING, filtered, true);
  }

  onToolCallStart(toolCallId: string, toolName: string): void {
    this.touchActivity();
    const firstStart = !this.announcedToolCallIds.has(toolCallId);
    if (firstStart) this.announcedToolCallIds.add(toolCallId);

    // Pair the most recent unpaired reasoning item with this call (even for retrieval tools).
    if (!this.responseReasoningItems.some(([id]) => id === toolCallId)) {
      for (let i = this.responseReasoningItems.length - 1; i >= 0; i--) {
        if (this.responseReasoningItems[i]![0] === null) { this.responseReasoningItems[i]![0] = toolCallId; break; }
      }
    }
    if (!firstStart || isBuiltinRetrievalTool(toolName)) return;

    const blockId = this.nextBlockId();
    this.preparingBlockIds.set(toolCallId, blockId);
    this.unpromotedPreparingBlockIds.set(toolCallId, blockId);
    this.target.emitToolCallPreparingStart(toolCallId, toolName, blockId, this.eventMeta());
  }

  onToolCallArgsDelta(toolCallId: string, delta: string): void {
    this.touchActivity();
    const blockId = this.preparingBlockIds.get(toolCallId);
    if (blockId === undefined) return;
    const buffered = (this.argsDeltaBuffer.get(toolCallId) ?? '') + delta;
    this.argsDeltaBuffer.set(toolCallId, buffered);
    if (utf8ByteLength(buffered) < 500) return;
    this.argsDeltaBuffer.delete(toolCallId);
    if (buffered !== '') this.target.emitChunk(EVENT_TYPE_TOOL_CALL_PREPARING, blockId, buffered, this.eventMeta());
  }

  onToolCall(message: LegacyChatMessage): StreamingToolCall | null {
    const toolCall = message.tool_call;
    if (toolCall == null) return null;
    const blockId = this.preparingBlockIds.get(toolCall.id);
    if (blockId !== undefined) {
      if (!this.retainPreparingOnCollect) this.preparingBlockIds.delete(toolCall.id);
      const chunk = this.argsDeltaBuffer.get(toolCall.id) ?? '';
      this.argsDeltaBuffer.delete(toolCall.id);
      if (chunk !== '') this.target.emitChunk(EVENT_TYPE_TOOL_CALL_PREPARING, blockId, chunk, this.eventMeta());
    }
    const collected: StreamingToolCall = { id: toolCall.id, name: toolCall.tool_name, arguments: cloneAgentJson(toolCall.args_json) };
    this.target.onToolCallCollected?.(collected);
    return collected;
  }

  onThoughtSignature(signature: string): void { this.cachedThoughtSignature = signature; }
  onResponseReasoningItem(item: unknown): void { this.touchActivity(); this.responseReasoningItems.push([null, structuredClone(item)]); }

  onWebSearch(payload: unknown): void {
    this.touchActivity();
    const item = fieldOf(payload, 'item');
    if (item !== undefined) this.cacheWebSearchItem(item);

    const stage = stringField(payload, 'stage') ?? 'completed';
    const meta = this.eventMeta();
    if (stage !== 'completed') {
      if (this.webSearchBlockId === null) {
        this.webSearchBlockId = this.nextBlockId();
        this.target.emitStart(EVENT_TYPE_WEB_SEARCH, this.webSearchBlockId, null, meta);
      }
      this.webSearchStartedAt = this.now();
      return;
    }

    const sources = new Map((this.cachedWebSearchSources ?? []).map(s => [s.url, s]));
    for (const entry of arrayField(payload, 'sources') ?? []) {
      const url = stringField(entry, 'url') ?? '';
      if (url === '') continue;
      const prior = sources.get(url);
      sources.set(url, {
        title: stringField(entry, 'title') || prior?.title || null, url,
        snippet: stringField(entry, 'snippet') || prior?.snippet || null,
        score: null, metadata: { sourceType: 'web_search' },
      });
    }
    this.cachedWebSearchSources = [...sources.values()];
    if (this.webSearchBlockId === null) {
      this.webSearchBlockId = this.nextBlockId();
      this.target.emitStart(EVENT_TYPE_WEB_SEARCH, this.webSearchBlockId, null, meta);
    }
    const durationMs = this.webSearchStartedAt === null ? 0 : Math.max(0, this.now() - this.webSearchStartedAt);
    const numberedSources = this.cachedWebSearchSources.map((source, index) => ({
      index: index + 1, citationTag: `[搜索-${index + 1}]`, typeIndex: index + 1,
      title: source.title, url: source.url, snippet: source.snippet, score: source.score, source_type: 'web_search',
    }));
    this.target.emitEnd(EVENT_TYPE_WEB_SEARCH, this.webSearchBlockId, { sources: numberedSources, count: numberedSources.length, durationMs }, meta);
  }

  onComplete(): void { this.finalizeAllInner(true); }
  finalizeAll(): void { this.finalizeAllInner(false); }

  onError(error: string): void {
    const contentBlockId = this.contentBlockId;
    this.contentBlockId = null;
    if (contentBlockId !== null) {
      this.finishTextSegment(contentBlockId);
      this.target.emitError(EVENT_TYPE_CONTENT, contentBlockId, error, this.eventMeta());
    }
    this.failPreparingBlocks(error);
    this.finalizeBlock(BLOCK_TYPE_THINKING, false);
  }

  /** Flushes wrap-filter and `<think>` tails into accumulators/segments without emitting events. */
  flushBuffersSilently(): void {
    const contentTail = this.contentWrapFilter.flush();
    if (contentTail !== '') this.thinkTagBuffer += contentTail;
    const reasoningTail = this.reasoningWrapFilter.flush();
    if (reasoningTail !== '' && this.enableThinking) this.appendDelta(BLOCK_TYPE_THINKING, reasoningTail, false);
    if (this.thinkTagBuffer !== '') this.drainThinkTagBuffer('silent');

    const closedAt = this.now();
    for (let i = this.textSegments.length - 1; i >= 0; i--) {
      const seg = this.textSegments[i]!;
      if ((seg.blockId === this.thinkingBlockId || seg.blockId === this.contentBlockId) && seg.endedAt === null) {
        seg.endedAt = closedAt;
        this.target.onSegmentFinished?.({ ...seg });
      }
    }
  }

  private appendDelta(kind: TextBlockKind, text: string, emit: boolean): void {
    if (text === '') return;
    const isThinking = kind === BLOCK_TYPE_THINKING;
    if (isThinking && !this.enableThinking) return;
    if (isThinking) {
      if (!emit) this.reasoningContentObserved = true;
      this.accumulatedReasoning += text;
    } else {
      this.accumulatedContent += text;
    }
    this.target.onTextAccumulated?.(kind, text);

    let blockId = isThinking ? this.thinkingBlockId : this.contentBlockId;
    if (emit) {
      // Switching channels finishes the previous block so alternation stays distinct.
      this.finalizeBlock(isThinking ? BLOCK_TYPE_CONTENT : BLOCK_TYPE_THINKING, true);
      blockId = isThinking ? this.thinkingBlockId : this.contentBlockId;
    }
    if (blockId === null) {
      blockId = this.nextBlockId();
      if (isThinking) this.thinkingBlockId = blockId;
      else this.contentBlockId = blockId;
      this.target.onBlockOpened?.(kind, blockId);
      this.textSegments.push({ blockId, blockType: kind, content: '', startedAt: this.now(), endedAt: null });
      if (emit) this.target.emitStart(isThinking ? EVENT_TYPE_THINKING : EVENT_TYPE_CONTENT, blockId, null, this.eventMeta());
    }
    this.appendTextSegment(blockId, text);
    if (emit) this.target.emitChunk(isThinking ? EVENT_TYPE_THINKING : EVENT_TYPE_CONTENT, blockId, text, this.eventMeta());
  }

  private finalizeBlock(kind: TextBlockKind, includeAuthoritativeContent: boolean): void {
    const isThinking = kind === BLOCK_TYPE_THINKING;
    const blockId = isThinking ? this.thinkingBlockId : this.contentBlockId;
    if (blockId === null) return;
    if (isThinking) this.thinkingBlockId = null;
    else this.contentBlockId = null;
    this.finishTextSegment(blockId);
    const result = !isThinking && includeAuthoritativeContent ? { content: this.textSegmentContent(blockId) } : null;
    this.target.emitEnd(isThinking ? EVENT_TYPE_THINKING : EVENT_TYPE_CONTENT, blockId, result, this.eventMeta());
  }

  private appendTextSegment(blockId: string, text: string): void {
    for (let i = this.textSegments.length - 1; i >= 0; i--) {
      const seg = this.textSegments[i]!;
      if (seg.blockId === blockId) { seg.content += text; this.target.onSegmentAppended?.({ ...seg }, text); return; }
    }
  }

  private finishTextSegment(blockId: string): void {
    for (let i = this.textSegments.length - 1; i >= 0; i--) {
      const seg = this.textSegments[i]!;
      if (seg.blockId === blockId) { seg.endedAt = this.now(); this.target.onSegmentFinished?.({ ...seg }); return; }
    }
  }

  private textSegmentContent(blockId: string): string {
    return this.textSegments.find(seg => seg.blockId === blockId)?.content ?? '';
  }

  private finalizeAllInner(includeAuthoritativeContent: boolean): void {
    const contentTail = this.contentWrapFilter.flush();
    if (contentTail !== '') this.thinkTagBuffer += contentTail;
    // Reasoning channel has its own wrap filter and bypasses `<think>` tag parsing.
    const reasoningTail = this.reasoningWrapFilter.flush();
    if (reasoningTail !== '' && this.enableThinking) this.appendDelta(BLOCK_TYPE_THINKING, reasoningTail, true);

    if (this.thinkTagBuffer !== '') {
      const remaining = this.thinkTagBuffer;
      this.thinkTagBuffer = '';
      if (this.inThinkTag && this.enableThinking) {
        this.target.onUnclosedThinkTagFlush?.(remaining.length);
        this.appendDelta(BLOCK_TYPE_THINKING, remaining, true);
      } else {
        this.appendDelta(BLOCK_TYPE_CONTENT, remaining, true);
      }
    }
    this.finalizeBlock(BLOCK_TYPE_THINKING, false);
    this.finalizeBlock(BLOCK_TYPE_CONTENT, includeAuthoritativeContent);
  }

  private drainThinkTagBuffer(mode: 'stream' | 'silent'): void {
    const emit = mode === 'stream';
    for (;;) {
      if (this.thinkTagBuffer === '') return;
      if (this.inThinkTag) {
        const end = findEarliestTag(this.thinkTagBuffer, THINK_END_TAGS);
        if (end !== null) {
          const before = this.thinkTagBuffer.slice(0, end.pos);
          this.thinkTagBuffer = this.thinkTagBuffer.slice(end.pos + end.len);
          this.appendDelta(BLOCK_TYPE_THINKING, before, emit);
          this.inThinkTag = false;
          continue;
        }
        if (emit && endsWithPotentialThinkEnd(this.thinkTagBuffer)) return;
        const remaining = this.thinkTagBuffer;
        this.thinkTagBuffer = '';
        this.appendDelta(emit || this.enableThinking ? BLOCK_TYPE_THINKING : BLOCK_TYPE_CONTENT, remaining, emit);
        return;
      }

      const start = findEarliestTag(this.thinkTagBuffer, THINK_START_TAGS);
      if (start !== null) {
        const before = this.thinkTagBuffer.slice(0, start.pos);
        this.thinkTagBuffer = this.thinkTagBuffer.slice(start.pos + start.len);
        this.appendDelta(BLOCK_TYPE_CONTENT, before, emit);
        this.inThinkTag = true;
        continue;
      }
      if (emit && endsWithPotentialThinkStart(this.thinkTagBuffer)) {
        const lt = this.thinkTagBuffer.lastIndexOf('<');
        if (lt >= 0) {
          const before = this.thinkTagBuffer.slice(0, lt);
          this.thinkTagBuffer = this.thinkTagBuffer.slice(lt);
          this.appendDelta(BLOCK_TYPE_CONTENT, before, true);
        }
        return;
      }
      const remaining = this.thinkTagBuffer;
      this.thinkTagBuffer = '';
      this.appendDelta(BLOCK_TYPE_CONTENT, remaining, emit);
      return;
    }
  }

  private cacheWebSearchItem(item: unknown): void {
    const id = stringField(item, 'id');
    const existingIndex = id === null ? -1 : this.cachedWebSearchItems.findIndex(e => stringField(e, 'id') === id);
    if (existingIndex >= 0) this.cachedWebSearchItems[existingIndex] = structuredClone(item);
    else this.cachedWebSearchItems.push(structuredClone(item));
  }
}

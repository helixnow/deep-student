import type { TokenUsage } from '../../../../contracts/ipc/generated/L04-chat-session.ts';

/**
 * Extended token usage with optional Anthropic granular cache write breakdown
 * (5-minute vs 1-hour ephemeral TTL). Structurally assignable to `TokenUsage`.
 */
export type ExtendedTokenUsage = TokenUsage & {
  cacheWrite5mTokens?: number | null;
  cacheWrite1hTokens?: number | null;
};

/** serde_json::Value::as_u64: only non-negative finite integers qualify; `as u32` truncates. */
function asU64(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}
function asU32(value: unknown): number | null {
  const raw = asU64(value);
  return raw === null ? null : raw % 0x1_0000_0000;
}
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
}
const saturating = (a: number, b: number) => a + b > 0xffff_ffff ? 0xffff_ffff : a + b;

export function fromApi(prompt: number, completion: number, reasoning: number | null): ExtendedTokenUsage {
  return { promptTokens: prompt, completionTokens: completion, totalTokens: saturating(prompt, completion),
    source: 'api',
    ...(reasoning === null ? {} : { reasoningTokens: reasoning }),
    lastRoundPromptTokens: saturating(prompt, completion), lastRoundInputTokens: prompt };
}
export function fromApiWithCache(prompt: number, completion: number, reasoning: number | null, cached: number | null): ExtendedTokenUsage {
  return { ...fromApi(prompt, completion, reasoning),
    ...(cached === null ? {} : { cachedTokens: cached }) };
}
export function fromEstimate(prompt: number, completion: number, precise: boolean): ExtendedTokenUsage {
  return { promptTokens: prompt, completionTokens: completion, totalTokens: saturating(prompt, completion),
    source: precise ? 'tiktoken' : 'heuristic',
    lastRoundPromptTokens: saturating(prompt, completion), lastRoundInputTokens: prompt };
}
/** types::TokenUsage::default(): TokenSource's serde default is Tiktoken. */
export function zero(): ExtendedTokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: 'tiktoken' };
}
export function hasTokens(usage: TokenUsage): boolean { return usage.totalTokens > 0; }

/**
 * Projects `ExtendedTokenUsage` to the strict wire `TokenUsage` contract
 * (`contracts/ipc/L04-chat-session.json#/$defs/TokenUsage`, `additionalProperties: false`),
 * stripping internal breakdown fields like `cacheWrite5mTokens` / `cacheWrite1hTokens`.
 */
export function toWireTokenUsage(usage: ExtendedTokenUsage): TokenUsage {
  const wire: TokenUsage = {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    source: usage.source,
  };
  if (usage.reasoningTokens !== undefined) wire.reasoningTokens = usage.reasoningTokens;
  if (usage.cachedTokens !== undefined) wire.cachedTokens = usage.cachedTokens;
  if (usage.cacheWriteTokens !== undefined) wire.cacheWriteTokens = usage.cacheWriteTokens;
  if (usage.lastRoundPromptTokens !== undefined) wire.lastRoundPromptTokens = usage.lastRoundPromptTokens;
  if (usage.lastRoundInputTokens !== undefined) wire.lastRoundInputTokens = usage.lastRoundInputTokens;
  return wire;
}

const mergeOptional = (a: number | null | undefined, b: number | null | undefined): number | null | undefined => {
  if (a === null || a === undefined) return b === null || b === undefined ? undefined : b;
  if (b === null || b === undefined) return a;
  return saturating(a, b);
};
export function accumulate(target: ExtendedTokenUsage, other: ExtendedTokenUsage): void {
  target.promptTokens = saturating(target.promptTokens, other.promptTokens);
  target.completionTokens = saturating(target.completionTokens, other.completionTokens);
  target.totalTokens = saturating(target.totalTokens, other.totalTokens);
  if (target.source !== other.source) target.source = 'mixed';
  const reasoning = mergeOptional(target.reasoningTokens, other.reasoningTokens);
  if (reasoning !== undefined) target.reasoningTokens = reasoning;
  const cached = mergeOptional(target.cachedTokens, other.cachedTokens);
  if (cached !== undefined) target.cachedTokens = cached;
  const cacheWrite = mergeOptional(target.cacheWriteTokens, other.cacheWriteTokens);
  if (cacheWrite !== undefined) target.cacheWriteTokens = cacheWrite;
  const cacheWrite5m = mergeOptional(target.cacheWrite5mTokens, other.cacheWrite5mTokens);
  if (cacheWrite5m !== undefined) target.cacheWrite5mTokens = cacheWrite5m;
  const cacheWrite1h = mergeOptional(target.cacheWrite1hTokens, other.cacheWrite1hTokens);
  if (cacheWrite1h !== undefined) target.cacheWrite1hTokens = cacheWrite1h;
  const otherContext = saturating(other.promptTokens, other.completionTokens);
  if (otherContext > 0) {
    target.lastRoundPromptTokens = otherContext;
    target.lastRoundInputTokens = other.promptTokens;
  }
}

function isRawAnthropicUsageShape(obj: unknown): boolean {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return false;
  // OpenAI Chat has `prompt_tokens`; OpenAI Responses has `input_tokens_details`.
  if (field(obj, 'prompt_tokens') !== undefined || field(obj, 'input_tokens_details') !== undefined) {
    return false;
  }
  if (asU32(field(obj, 'input_tokens')) === null) return false;
  return field(obj, 'cache_read_input_tokens') !== undefined
    || field(obj, 'cache_creation_input_tokens') !== undefined
    || field(obj, 'cache_creation') !== undefined;
}

/** llm_adapter.rs:20-154. Every branch, including truncating u32 casts, is preserved. */
export function parseApiUsage(usage: unknown): ExtendedTokenUsage | null {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const promptTokens = asU32(field(usage, 'prompt_tokens'));
  const completionTokens = asU32(field(usage, 'completion_tokens'));
  const inputTokens = asU32(field(usage, 'input_tokens'));
  const outputTokens = asU32(field(usage, 'output_tokens'));
  const geminiPrompt = asU32(field(usage, 'promptTokenCount'));
  const geminiCompletion = asU32(field(usage, 'candidatesTokenCount'));
  const ollamaPrompt = asU32(field(usage, 'prompt_eval_count'));
  const ollamaCompletion = asU32(field(usage, 'eval_count'));
  let prompt: number;
  let completion: number;
  if (promptTokens !== null && completionTokens !== null) { prompt = promptTokens; completion = completionTokens; }
  else if (inputTokens !== null && outputTokens !== null) { prompt = inputTokens; completion = outputTokens; }
  else if (geminiPrompt !== null && geminiCompletion !== null) { prompt = geminiPrompt; completion = geminiCompletion; }
  else if (ollamaPrompt !== null && ollamaCompletion !== null) { prompt = ollamaPrompt; completion = ollamaCompletion; }
  else if (promptTokens !== null) { prompt = promptTokens; completion = 0; }
  else if (completionTokens !== null) { prompt = 0; completion = completionTokens; }
  else if (inputTokens !== null) { prompt = inputTokens; completion = 0; }
  else if (outputTokens !== null) { prompt = 0; completion = outputTokens; }
  else if (geminiPrompt !== null) { prompt = geminiPrompt; completion = 0; }
  else if (geminiCompletion !== null) { prompt = 0; completion = geminiCompletion; }
  else if (ollamaPrompt !== null) { prompt = ollamaPrompt; completion = 0; }
  else if (ollamaCompletion !== null) { prompt = 0; completion = ollamaCompletion; }
  else return null;

  const original = field(usage, 'original');
  const promptDetails = field(usage, 'prompt_tokens_details');
  const inputDetails = field(usage, 'input_tokens_details');
  const origPromptDetails = field(original, 'prompt_tokens_details');

  const reasoning = asU32(field(usage, 'reasoning_tokens'))
    ?? asU32(field(usage, 'thoughtsTokenCount'))
    ?? asU32(field(field(usage, 'completion_tokens_details'), 'reasoning_tokens'))
    ?? asU32(field(field(usage, 'output_tokens_details'), 'reasoning_tokens'))
    ?? null;

  const cacheCreationObj = field(usage, 'cache_creation') ?? field(original, 'cache_creation');
  const cacheWrite5mRaw = asU64(field(cacheCreationObj, 'ephemeral_5m_input_tokens'))
    ?? asU64(field(usage, 'cache_write_5m_tokens'));
  const cacheWrite1hRaw = asU64(field(cacheCreationObj, 'ephemeral_1h_input_tokens'))
    ?? asU64(field(usage, 'cache_write_1h_tokens'));
  const cacheWrite5m = cacheWrite5mRaw === null ? null : Math.min(cacheWrite5mRaw, 0xffff_ffff);
  const cacheWrite1h = cacheWrite1hRaw === null ? null : Math.min(cacheWrite1hRaw, 0xffff_ffff);
  const granularWriteSum = cacheWrite5m !== null || cacheWrite1h !== null
    ? saturating(cacheWrite5m ?? 0, cacheWrite1h ?? 0)
    : null;

  const cacheCandidates = [
    asU64(field(usage, 'cache_read_input_tokens')),
    asU64(field(promptDetails, 'cached_tokens')),
    asU64(field(inputDetails, 'cached_tokens')),
    asU64(field(usage, 'prompt_cache_hit_tokens')),
    asU64(field(usage, 'cached_tokens')),
    asU64(field(usage, 'cachedContentTokenCount')),
    asU64(field(usage, 'prompt_eval_cached_count')),
    asU64(field(original, 'cache_read_input_tokens')),
    asU64(field(original, 'cachedContentTokenCount')),
    asU64(field(original, 'prompt_eval_cached_count')),
  ].filter((value): value is number => value !== null);
  const cached = cacheCandidates.length ? Math.min(Math.max(...cacheCandidates), 0xffff_ffff) : null;

  const writeCandidates = [
    asU64(field(usage, 'cache_creation_input_tokens')),
    asU64(field(promptDetails, 'cache_creation_input_tokens')),
    asU64(field(promptDetails, 'cache_write_tokens')),
    asU64(field(promptDetails, 'cache_creation_tokens')),
    asU64(field(inputDetails, 'cache_write_tokens')),
    asU64(field(inputDetails, 'cache_creation_input_tokens')),
    asU64(field(inputDetails, 'cache_creation_tokens')),
    asU64(field(usage, 'cache_write_tokens')),
    asU64(field(usage, 'cache_creation_tokens')),
    asU64(field(original, 'cache_creation_input_tokens')),
    asU64(field(original, 'cache_write_tokens')),
    asU64(field(original, 'cache_creation_tokens')),
    asU64(field(origPromptDetails, 'cache_creation_input_tokens')),
    asU64(field(origPromptDetails, 'cache_write_tokens')),
    asU64(field(origPromptDetails, 'cache_creation_tokens')),
    granularWriteSum,
  ].filter((value): value is number => value !== null);
  const cacheWrite = writeCandidates.length ? Math.min(Math.max(...writeCandidates), 0xffff_ffff) : null;

  // Anthropic's raw `input_tokens` excludes `cache_read_input_tokens` and `cache_creation_input_tokens`.
  // Normalize to total input tokens without double-counting when `buildUsageEvent` already summed them.
  if (isRawAnthropicUsageShape(original)) {
    const origInput = asU32(field(original, 'input_tokens')) ?? 0;
    const origRead = Math.min(asU64(field(original, 'cache_read_input_tokens')) ?? 0, 0xffff_ffff);
    const origWrite = Math.min(
      asU64(field(original, 'cache_creation_input_tokens')) ?? granularWriteSum ?? 0,
      0xffff_ffff,
    );
    const expectedTotal = saturating(saturating(origInput, origRead), origWrite);
    if (prompt === origInput && expectedTotal > prompt) {
      prompt = expectedTotal;
    }
  } else if (isRawAnthropicUsageShape(usage)) {
    prompt = saturating(saturating(prompt, cached ?? 0), cacheWrite ?? 0);
  }

  const result = fromApiWithCache(prompt, completion, reasoning, cached);
  if (cacheWrite !== null) result.cacheWriteTokens = cacheWrite;
  if (cacheWrite5m !== null) result.cacheWrite5mTokens = cacheWrite5m;
  if (cacheWrite1h !== null) result.cacheWrite1hTokens = cacheWrite1h;
  return result;
}

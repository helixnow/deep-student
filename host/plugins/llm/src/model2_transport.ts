/** Unified model-2 establishment and read phases, model2_pipeline.rs:6295–7292. */
import type { ApiConfig, LLMManager, LlmFailure, LlmStreamTerminal, LlmProviderRequests, Model2EventCollector, UnifiedModel2StreamInput } from '../api.ts';
import type { LlmCodexAuthService, StreamEvent } from '../../llm-providers/api.ts';
import { getProviderSpec, type TransportHeaderPolicy } from '../../llm-providers/portable.ts';
import { AppError, isAppErrorValue } from '../../../platform/errors/api.ts';
import { SseEventBuffer } from '../../../platform/util/portable.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';
import { redactSensitiveText } from '../../../platform/log/redact.ts';
import { chatV2SessionScopeAndGeneration } from './stream_scope.ts';
import { httpFailureCode, parseRetryAfterMs } from './routing.ts';
import { responsesStreamInterruptionMessage, validateStreamTermination, validateStreamPayload } from './stream_validation.ts';
import { scopeThoughtSignature } from './model2_messages.ts';
import { logDebug, logError, logInfo, logWarn } from './logging.ts';
import type { LlmRequestInit } from './http_proxy.ts';

export type Model2Prepared = Awaited<ReturnType<LlmProviderRequests['prepareModel2Async']>>;
export const STREAMING_REQUEST_TIMEOUT_MS = 7_200_000;
export const STREAMING_IDLE_TIMEOUT_MS = 600_000;
export const model2Timestamp = (): string => new Date().toISOString().replace('T', ' ').replace('Z', '');
export function emitModel2(input: UnifiedModel2StreamInput, channel: string, payload: unknown,
  failure: string | null, level: 'warn' | 'error' = 'warn'): void {
  try { input.sink.emit(channel, payload); }
  catch (error) { if (failure !== null) (level === 'warn' ? logWarn : logError)(`${failure}: ${error instanceof Error ? error.message : String(error)}`); }
}
export function retryProgress(input: UnifiedModel2StreamInput, count: number, maximum: number, delayMs: number, error: LlmFailure): void {
  const scope = chatV2SessionScopeAndGeneration(input.streamEvent);
  if (scope === null || input.messageId == null) return;
  emitModel2(input, `chat_v2_session_${scope[0]}`, { sessionId: scope[0], eventType: 'stream_reconnect',
    messageId: input.messageId, retryAttempt: count, retryMax: maximum, timestamp: Date.now(),
    payload: { code: error.code, status: error.status, delayMs, requestId: error.requestId },
    ...(scope[1] === null ? {} : { streamGeneration: scope[1] }) }, null);
}
interface TransportHeaderProfile {
  readonly acceptHeaders: boolean;
  readonly browserIdentityHeaders: boolean;
  readonly syntheticOriginReferer: boolean;
}

const TRANSPORT_HEADER_PROFILES: Readonly<Record<TransportHeaderPolicy, TransportHeaderProfile>> = {
  minimal: { acceptHeaders: false, browserIdentityHeaders: false, syntheticOriginReferer: false },
  api_client: { acceptHeaders: true, browserIdentityHeaders: false, syntheticOriginReferer: false },
  browser_compat: { acceptHeaders: true, browserIdentityHeaders: true, syntheticOriginReferer: true },
};

function resolveTransportHeaderPolicy(prepared: Model2Prepared): TransportHeaderPolicy {
  if (prepared.request.codex) return getProviderSpec('openai_codex')?.transportHeaderPolicy ?? 'minimal';
  if (prepared.request.opencodeGo) return getProviderSpec('opencode_go')?.transportHeaderPolicy ?? 'api_client';
  return 'browser_compat';
}

function headers(prepared: Model2Prepared, config: ApiConfig): Headers {
  const profile = TRANSPORT_HEADER_PROFILES[resolveTransportHeaderPolicy(prepared)];
  const result = new Headers();
  if (profile.acceptHeaders) {
    result.set('Accept', 'text/event-stream, application/json, text/plain, */*');
    result.set('Accept-Encoding', 'identity');
  }
  if (profile.browserIdentityHeaders) {
    result.set('Accept-Language', 'zh-CN,zh;q=0.9,en;q=0.8');
    result.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36');
  }
  for (const [name, value] of prepared.request.headers) result.set(name, value);
  if (profile.syntheticOriginReferer) {
    let url: URL | null;
    try { url = new URL(config.baseUrl); } catch { url = null; }
    if (url && ['http:', 'https:'].includes(url.protocol) && url.hostname) {
      result.set('Origin', `${url.protocol}//${url.hostname}`);
      result.set('Referer', `${url.protocol}//${url.hostname}/`);
    }
  }
  return result;
}

export function assertCurrentDelivery(input: UnifiedModel2StreamInput): void {
  if (!input.isDeliveryCurrent) return;
  let current: boolean;
  try {
    current = input.isDeliveryCurrent() === true;
  } catch {
    // A failed recheck cannot authorize delivery or expose the underlying lookup error.
    current = false;
  }
  if (!current) throw AppError.configuration('资料版本或读取权限已变化，请重新读取并重试。');
}

const TRANSPORT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
  'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

// A bare TypeError can also come from application code. Require a transport
// marker from the adapter or a native code on the error or its cause.
function isFetchFailure(error: unknown): boolean {
  if (isAppErrorValue(error)) return error.error_type === 'Network';
  if (error instanceof DOMException) return error.name === 'NetworkError' || error.name === 'TimeoutError' || error.name === 'AbortError';
  if (!(error instanceof Error)) return false;
  return [error, error.cause].some(cause => typeof cause === 'object' && cause !== null
    && 'code' in cause && typeof cause.code === 'string' && TRANSPORT_CODES.has(cause.code));
}

/** Exactly one provider attempt. The OAuth service may refresh an expired credential once. */
export async function establishModel2(prepared: Model2Prepared, config: ApiConfig, input: UnifiedModel2StreamInput,
  requestId: string, manager: Pick<LLMManager, 'consumePendingCancel'>, cancel: AbortSignal,
  fetcher: typeof fetch, codex: LlmCodexAuthService): Promise<LlmStreamTerminal<{ response: Response; close(): void }>> {
  if (await manager.consumePendingCancel(input.streamEvent) || cancel.aborted) return { kind: 'aborted' };
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  cancel.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, STREAMING_REQUEST_TIMEOUT_MS);
  const close = (): void => { clearTimeout(timer); cancel.removeEventListener('abort', abort); controller.abort(); };
  let delivered = false;
  let local: { error: unknown } | undefined;
  const send: typeof fetch = async (url, options) => {
    // The OAuth adapter wraps fetch rejections. Preserve local failures across it.
    try {
      assertCurrentDelivery(input);
      const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      const init = { ...options, signal, requestTimeoutMs: STREAMING_REQUEST_TIMEOUT_MS } as LlmRequestInit;
      signal.throwIfAborted();
      // Claim the step only when the selected transport is ready to send.
      try { input.beforeModelDispatch?.(); } catch { throw AppError.llm('请求已被用户取消'); }
      return await fetcher(url, init);
    } catch (error) {
      if (!isFetchFailure(error)) local = { error };
      throw error;
    }
  };
  try {
    const init = prepared.codexRequest === null
      ? { method: 'POST', headers: headers(prepared, config), body: JSON.stringify(prepared.request.body) } : undefined;
    let response: Response;
    try {
      response = prepared.codexRequest !== null
        ? await codex.sendStreamWithSingleRefresh(prepared.codexRequest, { fetch: send, timeoutMs: STREAMING_REQUEST_TIMEOUT_MS })
        : await send(prepared.request.url, init);
    } catch (error) {
      if (local) throw local.error;
      if (cancel.aborted) {
        emitModel2(input, `${input.streamEvent}_cancelled`, { id: requestId, reason: 'user_cancelled_during_connect' }, null);
        return { kind: 'aborted' };
      }
      if (isAppErrorValue(error) && error.error_type !== 'Network') {
        if (prepared.codexRequest === null || (error.error_type !== 'Configuration' && error.error_type !== 'LLM')) throw error;
        return { kind: 'error', error: { code: 'PROVIDER_ERROR', message: redactSensitiveText(error.message), requestId } };
      }
      if (!isFetchFailure(error)) throw error;
      const detail = redactSensitiveText(error instanceof Error || isAppErrorValue(error) ? error.message : String(error));
      return { kind: 'error', error: { code: controller.signal.aborted ? 'REQUEST_TIMEOUT' : 'NETWORK',
        message: `模型二API请求失败: ${detail}`, requestId } };
    }
    if (response.ok) {
      delivered = true;
      return { kind: 'ok', value: { response, close } };
    }
    const status = response.status;
    const body = redactSensitiveText(await response.text().catch(() => ''));
    if (cancel.aborted) return { kind: 'aborted' };
    const code = httpFailureCode(status, body);
    const providerRetryAfterMs = code === 'RATE_LIMIT' || code === 'SERVER_ERROR'
      ? parseRetryAfterMs(response.headers.get('retry-after')) : undefined;
    const message = status === 401 ? `模型二API认证失败: API Key 无效或已过期 (HTTP 401) - ${body}`
      : status === 403 ? `模型二API访问被拒绝 (HTTP 403) - ${body}`
      : status === 429 ? `模型二API请求失败: 速率限制(429) - ${body}`
      : code === 'SERVER_ERROR' ? `模型二API服务端错误: HTTP ${status} - ${body}`
      : `模型二API请求失败: HTTP ${status} - ${body}`;
    return { kind: 'error', error: { code, status, message, requestId, providerRetryAfterMs } };
  } finally {
    if (!delivered) close();
  }
}

function scopedEvent(event: StreamEvent, stateScope?: string): StreamEvent {
  if (stateScope === undefined) return event;
  if (event.type === 'ThoughtSignature' && event.value !== '') {
    return { type: 'ThoughtSignature', value: scopeThoughtSignature(event.value, stateScope) };
  }
  if (event.type === 'ResponseReasoningItem'
    && event.value !== null && typeof event.value === 'object' && !Array.isArray(event.value)
    && !Object.prototype.hasOwnProperty.call(event.value, 'stateScope')) {
    return { type: 'ResponseReasoningItem', value: { ...event.value, stateScope } };
  }
  return event;
}

// Parse lazily so a hook can stop delivery between events, even within one buffered frame.
function* eventsFromRead(blocks: string[], adapter: Model2Prepared['adapter'], done: boolean): Generator<StreamEvent> {
  // Keep the parser boundary inside the iterator. Exceptions from dispatching to hooks must escape.
  try {
    for (const block of blocks) {
      const events = adapter.parseStream(block);
      if (events.length === 0 && SseEventBuffer.checkDoneMarker(block)) yield { type: 'Done' };
      else yield* events;
    }
    if (done) yield* adapter.finishStream();
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(isAppErrorValue(error) && error.error_type === 'LLM')) throw error;
    yield { type: 'SafetyBlocked', value: { type: 'provider_error', message: '模型返回的流式数据格式无效' } };
  }
}

export async function readModel2(response: Response, prepared: Model2Prepared, input: UnifiedModel2StreamInput,
  requestId: string, manager: Pick<LLMManager, 'consumePendingCancel'>,
  cancel: AbortSignal, collector: Model2EventCollector, stateScope?: string,
): Promise<{ cancelled: boolean; responseBytes: number; error?: LlmFailure }> {
  const reader = response.body?.getReader();
  const buffer = new SseEventBuffer();
  let responseBytes = 0, failure: string | null = null;
  let published = false;
  const failed = (code: LlmFailure['code'], message: string, status?: number) => ({
    cancelled: false, responseBytes,
    error: { code: published ? 'PARTIAL_RESPONSE' as const : code, message: redactSensitiveText(message), requestId, status },
  });
  const cancelled = () => {
    logInfo(`[Cancel] 流循环检测到取消信号，准备中断: ${input.streamEvent}`);
    emitModel2(input, `${input.streamEvent}_cancelled`, { id: requestId, reason: 'user_cancelled', timestamp: model2Timestamp() }, '发送取消事件失败');
    return { cancelled: true, responseBytes };
  };
  try {
    stream: for (;;) {
      const pending = await manager.consumePendingCancel(input.streamEvent);
      if (cancel.aborted || pending) return cancelled();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let removeCancel = (): void => {};
      const read = reader?.read() ?? Promise.resolve({ done: true as const, value: undefined });
      const outcome = await Promise.race([
        read.then(value => ({ kind: 'read' as const, value }), error => ({ kind: 'error' as const, error })),
        new Promise<{ kind: 'cancel' } | { kind: 'idle' }>(resolve => {
          const abort = (): void => resolve({ kind: 'cancel' });
          cancel.addEventListener('abort', abort, { once: true });
          removeCancel = () => cancel.removeEventListener('abort', abort);
          timer = setTimeout(() => resolve({ kind: 'idle' }), STREAMING_IDLE_TIMEOUT_MS);
          if (cancel.aborted) abort();
        }),
      ]);
      clearTimeout(timer); removeCancel();
      if (cancel.aborted || outcome.kind === 'cancel') return cancelled();
      if (outcome.kind === 'idle') {
        logWarn(`[Stream Loop] 空闲超时（600s 无数据），主动结束流: ${input.streamEvent}`);
        failure = responsesStreamInterruptionMessage('idle_timeout', prepared.request.codex); break;
      }
      if (outcome.kind === 'error') {
        const detail = redactSensitiveText(outcome.error instanceof Error ? outcome.error.message : String(outcome.error));
        logError(`流读取错误: ${detail}`);
        const state = collector.snapshot();
        if (state.content || state.reasoning) {
          logWarn('部分内容已接收，标记为可恢复的中断');
          emitModel2(input, `${input.streamEvent}_truncated`, { reason: 'stream_read_error', error: detail,
            content_len: utf8ByteLength(state.content), reasoning_len: utf8ByteLength(state.reasoning), chunk_count: state.chunkCount,
            stream_event: input.streamEvent, timestamp: model2Timestamp() }, '发送截断警示事件失败');
          failure = responsesStreamInterruptionMessage('read_error', prepared.request.codex); break;
        }
        return failed('NETWORK', `流式请求失败: ${detail}`);
      }
      const next = outcome.value;
      if (!next.done) responseBytes += next.value.length;
      const blocks = next.done ? buffer.flush() : buffer.processBytes(next.value);
      for (const event of eventsFromRead(blocks, prepared.adapter, Boolean(next.done))) {
        if (event.type !== 'Done' && event.type !== 'SafetyBlocked' && event.type !== 'Usage'
          && !((event.type === 'ContentChunk' || event.type === 'ReasoningChunk') && event.value === '')) published = true;
        collector.dispatch([scopedEvent(event, stateScope)]);
        if (cancel.aborted) return cancelled();
        if (collector.ended) break stream;
      }
      if (next.done) break;
    }
    const terminal = collector.snapshot();
    const terminationError = validateStreamTermination(prepared.requiresExplicitStreamCompletion, terminal.terminalSuccess,
      terminal.terminalFailure ?? failure, prepared.request.codex);
    if (terminationError) {
      const status = terminal.failureStatus;
      const code = status !== undefined ? httpFailureCode(status, terminationError.message)
        : terminal.terminalFailure !== null ? 'PROVIDER_ERROR' : 'STREAM_INTERRUPTED';
      return failed(code, terminationError.message, status);
    }
    collector.finishPending();
    const state = collector.snapshot();
    const error = validateStreamPayload(false, state.content, state.reasoning, state.toolCalls.length);
    if (error) return failed('EMPTY_RESPONSE', error.message);
    return { cancelled: false, responseBytes };
  } finally {
    if (reader) {
      void reader.cancel().catch(error => logDebug(`流释放完成: ${String(error)}`));
      reader.releaseLock();
    }
  }
}

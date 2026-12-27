import { describe, expect, it, vi } from 'vitest';
import type { ApiConfig } from '../../llm/api.ts';
import {
  OpenAIAdapter,
  OpenAIResponsesAdapter,
  type LlmCodexAuthService,
  type ProviderAdapter,
  type StreamEvent,
} from '../../llm-providers/api.ts';
import {
  buildTranslationRequestBody, classifyProviderBlock, completeChat, defaultStreamOptions,
  extractNonstreamText, httpFailure, parseProtocolBlock, prepareTranslationRequest,
  streamTranslate, translationPromptCacheKey,
} from '../src/transport.ts';
import { popoverStreamOptions } from '../src/commands.ts';
import { decodeBase64ImagePayload } from '../src/ocr_payload.ts';
import { decodeBase64Standard } from '../../../platform/secrets/crypto-service.ts';

function config(maxOutputTokens: number, maxTokensLimit: number | null): ApiConfig {
  return {
    id: 'c', name: 'c', providerType: 'openai', providerScope: 'openai',
    apiProtocol: 'openai_chat_completions', supportsOpenaiResponses: false,
    apiKey: '', baseUrl: 'https://api.example.com/v1', model: 'test',
    isMultimodal: false, isReasoning: false, isEmbedding: false, isReranker: false,
    isImageGeneration: false, enabled: true, modelAdapter: 'general',
    maxOutputTokens, maxTokensLimit, temperature: 0.7, supportsTools: false,
    reasoningEffort: null, supportsReasoning: false, headers: null,
    enableThinking: null, thinkingEnabled: false, verbosity: null,
  } as ApiConfig;
}

describe('pipeline.rs::build_translation_request_body', () => {
  it('translation_payload_uses_model_and_provider_output_budget', () => {
    const options = defaultStreamOptions();
    expect(buildTranslationRequestBody(config(65_536, null), 'system', 'user', options).max_tokens)
      .toBe(65_536);
    expect(buildTranslationRequestBody(config(65_536, 32_768), 'system', 'user', options).max_tokens)
      .toBe(32_768);
    expect(buildTranslationRequestBody(config(1_024, null), 'system', 'user', options).max_tokens)
      .toBe(1_024);
  });

  it('translation_payload_preserves_explicit_output_budget', () => {
    const options = { ...defaultStreamOptions(), maxTokens: 8_192 };
    expect(buildTranslationRequestBody(config(16_384, 12_288), 'system', 'user', options).max_tokens)
      .toBe(8_192);
  });

  it('keeps the Rust message roles, temperature and streaming flag', () => {
    const body = buildTranslationRequestBody(config(1024, null), 'sys', 'usr', defaultStreamOptions());
    expect(body).toMatchObject({
      model: 'test',
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }],
      temperature: 0.3,
      stream: true,
    });
  });
});

describe('chat_popover.rs::popover_leaves_output_limit_to_model_configuration', () => {
  it('popover_leaves_output_limit_to_model_configuration', () => {
    const options = popoverStreamOptions();
    expect(options.maxTokens).toBeNull();
    expect(options.enableThinking).toBe(false);
    expect(options.temperature).toBe(0.2);
    expect(options.idleTimeoutMs).toBe(30_000);
    expect(options.totalTimeoutMs).toBe(120_000);
    expect(options.maxRequestAttempts).toBe(2);
  });
});

describe('cmd/translation.rs::decode_base64_image_payload', () => {
  it('decode_payload_infers_png_from_signature', () => {
    const { bytes, extension } = decodeBase64ImagePayload('iVBORw0KGgo=', decodeBase64Standard);
    expect(extension).toBe('png');
    expect(bytes.length).toBe(8);
  });

  it('decode_payload_prefers_data_url_mime_when_signature_is_insufficient', () => {
    const { extension } = decodeBase64ImagePayload('data:image/webp;base64,AAECAwQF', decodeBase64Standard);
    expect(extension).toBe('webp');
  });

  it('rejects malformed data urls and oversized payloads', () => {
    expect(() => decodeBase64ImagePayload('data:image/png;base64', decodeBase64Standard)).toThrow('Invalid data URL format');
    expect(() => decodeBase64ImagePayload('!!!!', decodeBase64Standard)).toThrow('Base64解码失败');
  });
});

describe('pipeline.rs error classification', () => {
  const preparationTimeoutMs = 120_000;

  function prepareTranslation(prepareRequest: () => Promise<unknown>) {
    const stop = new AbortController();
    const clearCancelStream = vi.fn(async () => {});
    const sendStreamWithSingleRefresh = vi.fn();
    const fetch = vi.fn();
    const onChunk = vi.fn();
    const result = streamTranslate({
      config: {
        ...config(2048, null), providerType: 'openai_codex', authMode: 'openai_codex_oauth',
        apiProtocol: 'openai_responses', supportsOpenaiResponses: true,
      },
      apiKey: '', systemPrompt: 'translate', userPrompt: 'hello', streamEvent: 'preparing',
      onChunk, options: { totalTimeoutMs: preparationTimeoutMs, segmented: true },
      control: {
        consumePendingCancel: async () => false, subscribeCancelStream: async () => stop.signal,
        clearCancelStream, clearCancelArtifacts: async () => {},
      },
      runtime: {
        codex: { prepareRequest, sendStreamWithSingleRefresh } as unknown as LlmCodexAuthService,
        fetch, sleep: async () => {}, now: Date.now,
      },
    }).catch((error: unknown) => error);
    return { result, stop, sendStreamWithSingleRefresh, fetch, onChunk, clearCancelStream };
  }

  it.each(['cancel', 'timeout'])('settles on %s during provider preparation before a late failure', async reason => {
    vi.useFakeTimers();
    let rejectPreparation!: (error: Error) => void;
    const prepareRequest = vi.fn(() => new Promise<never>((_, reject) => { rejectPreparation = reject; }));
    try {
      const { result, stop, sendStreamWithSingleRefresh, clearCancelStream } = prepareTranslation(prepareRequest);
      await vi.advanceTimersByTimeAsync(0);
      expect(prepareRequest).toHaveBeenCalledOnce();
      if (reason === 'cancel') stop.abort();
      await vi.advanceTimersByTimeAsync(reason === 'timeout' ? preparationTimeoutMs : 0);
      expect.soft(clearCancelStream).toHaveBeenCalledWith('preparing');
      rejectPreparation(new Error('late preparation failure'));
      if (reason === 'cancel') expect(await result).toBe('cancelled');
      else expect(await result).toMatchObject({ code: 'timeout_total' });
      expect(sendStreamWithSingleRefresh).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { phase: 'before the deadline', offset: -1 },
    { phase: 'at the deadline', offset: 0 },
    { phase: 'after the deadline', offset: 1 },
    { phase: 'on cancellation', offset: 1, cancel: true },
  ])('classifies preparation failure $phase before timers run', async ({ offset, cancel }) => {
    vi.useFakeTimers();
    try {
      const failure = new Error('provider setup failed');
      let rejectPreparation!: (error: Error) => void;
      const request = prepareTranslation(() => new Promise<never>((_, reject) => { rejectPreparation = reject; }));
      await vi.advanceTimersByTimeAsync(0);
      // Synchronous provider work can cross the deadline before the timeout callback runs.
      vi.setSystemTime(Date.now() + preparationTimeoutMs + offset);
      if (cancel) request.stop.abort();
      rejectPreparation(failure);
      const result = await request.result;
      if (offset < 0) expect(result).toBe(failure);
      else if (cancel) expect(result).toBe('cancelled');
      else expect(result).toMatchObject({ code: 'timeout_total', retriable: true });
      expect(request.sendStreamWithSingleRefresh).not.toHaveBeenCalled();
      expect(request.fetch).not.toHaveBeenCalled();
      expect(request.onChunk).not.toHaveBeenCalled();
      expect(request.clearCancelStream).toHaveBeenCalledExactlyOnceWith('preparing');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['response headers', 'HTTP error body'])('enforces the total timeout while waiting for %s', async phase => {
    vi.useFakeTimers();
    const clearCancelStream = vi.fn(async () => {});
    let requestSignal: AbortSignal | null | undefined;
    let notifyFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { notifyFetchStarted = resolve; });
    try {
      const operation = streamTranslate({
        config: config(1024, null), apiKey: 'fixture', systemPrompt: 'translate',
        userPrompt: 'hello', streamEvent: 'timeout-headers', onChunk: () => {},
        options: { totalTimeoutMs: 120_000 },
        control: {
          consumePendingCancel: async () => false,
          subscribeCancelStream: async () => new AbortController().signal,
          clearCancelStream,
          clearCancelArtifacts: async () => {},
        },
        runtime: {
          fetch: async (_input, init) => {
            requestSignal = init?.signal;
            notifyFetchStarted();
            if (phase === 'HTTP error body') {
              return new Response(new ReadableStream<Uint8Array>(), { status: 503 });
            }
            return new Promise<Response>(() => {});
          },
          sleep: async () => {}, now: () => Date.now(),
        },
      });
      const assertion = expect(operation).rejects.toMatchObject({ code: 'timeout_total' });
      await fetchStarted;
      await vi.advanceTimersByTimeAsync(120_000);
      await assertion;
      expect(requestSignal?.aborted).toBe(true);
      expect(clearCancelStream).toHaveBeenCalledWith('timeout-headers');
    } finally {
      vi.useRealTimers();
    }
  }, 1000);

  it('maps every HTTP status range to the Rust user-facing message', () => {
    expect(httpFailure(400)).toMatchObject({ message: '翻译请求参数无效，请检查模型配置', code: 'http_400', retriable: false });
    expect(httpFailure(401)).toMatchObject({ message: 'API 密钥无效或已过期，请检查设置', code: 'http_401', retriable: false });
    expect(httpFailure(402)).toMatchObject({ code: 'http_402', retriable: false });
    expect(httpFailure(403)).toMatchObject({ code: 'http_403' });
    expect(httpFailure(404)).toMatchObject({ code: 'http_404' });
    expect(httpFailure(408)).toMatchObject({ code: 'http_408', retriable: true });
    expect(httpFailure(413)).toMatchObject({ code: 'http_413', retriable: false });
    expect(httpFailure(429)).toMatchObject({ code: 'rate_limited', retriable: true });
    expect(httpFailure(503)).toMatchObject({ code: 'http_5xx', retriable: true });
    expect(httpFailure(418)).toMatchObject({ code: 'http_4xx', retriable: false });
    expect(httpFailure(302)).toMatchObject({ code: 'http_error', retriable: true });
  });

  it('classifies provider blocks as content, output limit or provider errors', () => {
    expect(classifyProviderBlock({ type: 'safety_error', reason: 'x' }))
      .toMatchObject({ code: 'content_filtered', retriable: false });
    expect(classifyProviderBlock({ type: 'provider_error', reason: 'max_output_tokens' }))
      .toMatchObject({ code: 'max_output_tokens' });
    expect(classifyProviderBlock({ type: 'provider_error', details: { message: 'boom' } }))
      .toMatchObject({ message: '翻译服务返回错误：boom', code: 'provider_error' });
    expect(classifyProviderBlock({})).toMatchObject({ message: '翻译服务返回错误，请稍后重试' });
  });
});

describe('protocol stream parsing', () => {
  it('parses OpenAI chat deltas, finish_reason and [DONE]', () => {
    const adapter = new OpenAIAdapter();
    expect(parseProtocolBlock('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}', 'openai_chat_completions'))
      .toEqual([{ type: 'content', text: 'hi' }]);
    // providers/mod.rs:368: finish_reason is held until transport terminal; it is not Done itself.
    expect(parseProtocolBlock('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', 'openai_chat_completions', adapter))
      .toEqual([]);
    expect(parseProtocolBlock('data: [DONE]', 'openai_chat_completions', adapter)).toEqual([{ type: 'done' }]);
  });

  it('turns provider error frames into safety events', () => {
    expect(parseProtocolBlock('data: {"error":{"message":"quota"}}', 'openai_chat_completions'))
      .toEqual([{ type: 'safety', info: { type: 'provider_error', reason: 'stream_error', details: { message: 'quota' } } }, { type: 'done' }]);
  });

  it('parses Responses, Anthropic and Gemini content events', () => {
    expect(parseProtocolBlock('data: {"type":"response.output_text.delta","delta":"hi"}', 'openai_responses'))
      .toEqual([{ type: 'content', text: 'hi' }]);
    expect(parseProtocolBlock('data: {"type":"response.completed"}', 'openai_responses'))
      .toEqual([{ type: 'done' }]);
    expect(parseProtocolBlock('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}', 'anthropic_messages'))
      .toEqual([{ type: 'content', text: 'hi' }]);
    expect(parseProtocolBlock('data: {"type":"message_stop"}', 'anthropic_messages'))
      .toEqual([{ type: 'done' }]);
    expect(parseProtocolBlock('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}', 'google_generate_content'))
      .toEqual([{ type: 'content', text: 'hi' }, { type: 'done' }]);
    expect(parseProtocolBlock('data: [DONE]', 'google_generate_content')).toEqual([{ type: 'done' }]);
    expect(parseProtocolBlock('data: {"promptFeedback":{"blockReason":"SAFETY"}}', 'google_generate_content'))
      .toEqual([{ type: 'safety', info: { type: 'prompt_blocked', reason: 'SAFETY', details: { blockReason: 'SAFETY' } } }]);
  });
});

describe('non-stream response extraction', () => {
  it('extracts text for every supported protocol', () => {
    expect(extractNonstreamText({ choices: [{ message: { content: 'hi' } }] }, 'openai_chat_completions')).toBe('hi');
    expect(extractNonstreamText({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] }, 'openai_responses')).toBe('hi');
    expect(extractNonstreamText({ content: [{ type: 'text', text: 'hi' }] }, 'anthropic_messages')).toBe('hi');
    expect(extractNonstreamText({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }, 'google_generate_content')).toBe('hi');
  });

  it('never leaks Responses reasoning items and falls back cleanly when output_text is empty', () => {
    const payload = {
      status: 'completed',
      output_text: '',
      output: [
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'internal reasoning summary' }],
          content: [{ type: 'reasoning_text', text: 'internal chain of thought' }],
        },
        {
          type: 'message',
          content: [
            { type: 'output_text', text: '你好，' },
            { type: 'text', text: '世界' },
          ],
        },
      ],
    };
    expect(extractNonstreamText(payload, 'openai_responses')).toBe('你好，世界');
  });

  it('ignores non-message items in Responses output and throws on error, failed status, incomplete or refusal', () => {
    const nonMessageOnly = {
      status: 'completed',
      output: [
        { type: 'reasoning', content: [{ type: 'text', text: 'hidden reasoning' }] },
        { type: 'function_call', name: 'lookup', arguments: '{}' },
      ],
    };
    expect(extractNonstreamText(nonMessageOnly, 'openai_responses')).toBe('');

    expect(() => extractNonstreamText({
      error: { message: 'rate limit exceeded' },
    }, 'openai_responses')).toThrow(/rate limit exceeded/);

    expect(() => extractNonstreamText({
      status: 'failed',
      output: [],
    }, 'openai_responses')).toThrow(/failed/);

    expect(() => extractNonstreamText({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'cut off' }] }],
    }, 'openai_responses')).toThrow(/长度上限/);

    expect(() => extractNonstreamText({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [],
    }, 'openai_responses')).toThrow(/安全策略拦截/);

    expect(() => extractNonstreamText({
      status: 'completed',
      output_text: '',
      output: [
        {
          type: 'message',
          content: [{ type: 'refusal', refusal: 'Cannot translate policy-violating text.' }],
        },
      ],
    }, 'openai_responses')).toThrow(/Cannot translate policy-violating text/);
  });

  it('excludes thinking blocks in Anthropic, Gemini and OpenAI Chat arrays', () => {
    expect(extractNonstreamText({
      content: [{ type: 'thinking', text: 'secret' }, { type: 'text', text: '译文' }],
    }, 'anthropic_messages')).toBe('译文');
    expect(extractNonstreamText({
      candidates: [{ content: { parts: [{ text: 'secret', thought: true }, { text: '译文' }] } }],
    }, 'google_generate_content')).toBe('译文');
    expect(extractNonstreamText({
      choices: [{ message: { content: [{ type: 'reasoning', text: 'secret' }, { type: 'text', text: '译文' }] } }],
    }, 'openai_chat_completions')).toBe('译文');
  });
});

describe('translation prompt cache key and transport hardening', () => {
  function noopControl() {
    return {
      consumePendingCancel: async () => false,
      subscribeCancelStream: async () => new AbortController().signal,
      clearCancelStream: async () => {},
      clearCancelArtifacts: async () => {},
    };
  }

  function sseResponse(payload: string): Response {
    const bytes = new TextEncoder().encode(payload);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('builds stable, sanitized task-scoped prompt_cache_key <= 64 chars', () => {
    expect(translationPromptCacheKey({ sourceLang: 'en', targetLang: 'zh-CN' })).toBe('ds-bg:translate:en-zh-cn');
    expect(translationPromptCacheKey({
      userPrompt: 'Please translate the following text from English to Simplified Chinese (简体中文):\n\nHello',
    })).toBe('ds-bg:translate:en-zh-cn');
    expect(translationPromptCacheKey({
      systemPrompt: 'You are a professional translator. Translate text from Japanese (日本語) to English.\n\nRules',
    })).toBe('ds-bg:translate:ja-en');
    const longKey = translationPromptCacheKey({
      sourceLang: 'Very Long Custom Source Language Name With Spaces!!!',
      targetLang: 'Another Very Long Custom Target Language Name With Symbols@@@',
    });
    expect(longKey.length).toBeLessThanOrEqual(64);
    expect(longKey).toMatch(/^[a-z0-9:_-]+$/);
  });

  it('reuses stable task-scoped prompt_cache_key across different streamEvent IDs', async () => {
    const responsesConfig: ApiConfig = {
      ...config(2048, null),
      providerType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
      model: 'gpt-5-mini',
    };
    const capturedKeys: string[] = [];
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { prompt_cache_key?: string };
      capturedKeys.push(parsed.prompt_cache_key ?? '');
      return sseResponse(
        'data: {"type":"response.output_text.delta","delta":"你好"}\n\n'
        + 'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
      );
    });

    const longSystemPrompt = 'You are a translator. ' + 'Glossary rule entry for consistent translation. '.repeat(70);
    for (const eventId of ['translation_stream_random_111', 'translation_stream_random_222']) {
      const chunks: string[] = [];
      const status = await streamTranslate({
        config: responsesConfig,
        apiKey: 'sk-test',
        systemPrompt: longSystemPrompt,
        userPrompt: 'Please translate the following text from English to Simplified Chinese (简体中文):\n\nHello',
        streamEvent: eventId,
        control: noopControl(),
        onChunk: (chunk) => chunks.push(chunk),
        runtime: { fetch: fetchMock, sleep: async () => {}, now: () => 0 },
      });
      expect(status).toBe('completed');
      expect(chunks.join('')).toBe('你好');
    }
    expect(capturedKeys).toEqual(['ds-bg:translate:en-zh-cn', 'ds-bg:translate:en-zh-cn']);
    expect(capturedKeys[0]).not.toContain('random');
  });

  it('sets cache_retention:none for short-system translations and prepareTranslationRequest to prevent 1.25x write tax', () => {
    const anthCfg: ApiConfig = {
      ...config(1024, null),
      providerType: 'anthropic',
      apiProtocol: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5',
    };
    const shortBody = buildTranslationRequestBody(anthCfg, 'Short translator system prompt.', 'Hello', defaultStreamOptions());
    expect(shortBody.cache_retention).toBe('none');

    const longSystem = 'X'.repeat(3000);
    const longBody = buildTranslationRequestBody(anthCfg, longSystem, 'Hello', defaultStreamOptions());
    expect(longBody.cache_retention).toBeUndefined();

    const preparedLong = prepareTranslationRequest(anthCfg, 'sk-ant', longSystem, 'Hello', defaultStreamOptions());
    expect(JSON.stringify(preparedLong.body)).not.toContain('cache_control');
  });

  it('instantiates a fresh adapter per retry attempt', async () => {
    const created: ProviderAdapter[] = [];
    const responsesConfig: ApiConfig = {
      ...config(2048, null),
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
      baseUrl: 'https://api.openai.com/v1',
    };
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt++;
      if (attempt === 1) return new Response('unavailable', { status: 503 });
      return sseResponse(
        'data: {"type":"response.output_text.delta","delta":"恢复成功"}\n\n'
        + 'data: {"type":"response.completed","response":{"id":"r2","status":"completed","output":[]}}\n\n',
      );
    });
    const chunks: string[] = [];
    const status = await streamTranslate({
      config: responsesConfig,
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'retry-fresh-adapter',
      control: noopControl(),
      onChunk: (chunk) => chunks.push(chunk),
      runtime: {
        adapterFor: () => {
          const adapter = new OpenAIResponsesAdapter();
          created.push(adapter);
          return adapter;
        },
        fetch: fetchMock,
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(status).toBe('completed');
    expect(chunks.join('')).toBe('恢复成功');
    expect(created).toHaveLength(2);
    expect(created[0]).not.toBe(created[1]);
  });

  it('flushes adapter.finishStream() at EOF for trailing content, completion and safety errors', async () => {
    const finishSpy = vi.fn((): StreamEvent[] => [
      { type: 'ContentChunk', value: '尾块' },
      { type: 'Done' },
    ]);
    const adapterWithTrailing: ProviderAdapter = {
      buildRequest: (baseUrl, _apiKey, _model, body) => ({
        url: `${baseUrl}/chat/completions`,
        headers: [['content-type', 'application/json']],
        body,
      }),
      requiresExplicitStreamCompletion: () => true,
      parseStream: () => [{ type: 'ContentChunk', value: '首块' }],
      finishStream: finishSpy,
    };

    const chunks: string[] = [];
    const status = await streamTranslate({
      config: config(1024, null),
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'eof-finish',
      control: noopControl(),
      onChunk: (chunk) => chunks.push(chunk),
      runtime: {
        adapterFor: () => adapterWithTrailing,
        fetch: async () => sseResponse('data: {"choices":[{"delta":{"content":"首块"}}]}\n\n'),
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(status).toBe('completed');
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(chunks.join('')).toBe('首块尾块');

    const safetyAdapter: ProviderAdapter = {
      ...adapterWithTrailing,
      parseStream: () => [],
      finishStream: () => [{ type: 'SafetyBlocked', value: { type: 'provider_error', reason: 'max_output_tokens' } }],
    };
    await expect(streamTranslate({
      config: config(1024, null),
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'eof-safety',
      control: noopControl(),
      onChunk: () => {},
      runtime: {
        adapterFor: () => safetyAdapter,
        fetch: async () => sseResponse('data: {"choices":[{"delta":{}}]}\n\n'),
        sleep: async () => {},
        now: () => 0,
      },
    })).rejects.toMatchObject({ code: 'max_output_tokens', retriable: false });
  });

  it('routes completeChat through prepareProviderRequest including openai_codex OAuth', async () => {
    const codexConfig: ApiConfig = {
      ...config(2048, null),
      providerType: 'openai_codex',
      authMode: 'openai_codex_oauth',
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
    };
    const prepareRequest = vi.fn(async () => ({
      url: 'https://codex.invalid/responses',
      headers: [['authorization', 'Bearer codex-token']] as [string, string][],
      body: { model: 'gpt-5', input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }], stream: true },
      codex: { generation: 1, sessionId: 'deep-student-background' },
    }));
    const sendWithSingleRefresh = vi.fn(async () => new Response(JSON.stringify({
      status: 'completed',
      output: [
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'do not leak' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'codex ok' }] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const codex = {
      prepareRequest,
      sendWithSingleRefresh,
    } as unknown as LlmCodexAuthService;

    const text = await completeChat(codexConfig, '', 'ping', {
      codex,
      fetch: vi.fn(async () => { throw new Error('direct fetch should not be called for codex'); }),
      sleep: async () => {},
      now: () => 0,
    });
    expect(text).toBe('codex ok');
    expect(prepareRequest).toHaveBeenCalledTimes(1);
    expect(sendWithSingleRefresh).toHaveBeenCalledTimes(1);

    const customHeaderConfig: ApiConfig = {
      ...config(2048, null),
      headers: { 'x-custom-trace': 'tr-123' },
    };
    let capturedHeaders: [string, string][] = [];
    const plainText = await completeChat(customHeaderConfig, 'sk-key', 'hi', {
      fetch: async (_url, init) => {
        capturedHeaders = (init?.headers ?? []) as [string, string][];
        return new Response(JSON.stringify({ choices: [{ message: { content: 'plain ok' } }] }), { status: 200 });
      },
      sleep: async () => {},
      now: () => 0,
    });
    expect(plainText).toBe('plain ok');
    expect(capturedHeaders).toContainEqual(['x-custom-trace', 'tr-123']);
  });

  it('sets cache_retention:none in completeChat, handles native-script cache keys without auto-auto collision, and exits immediately on SafetyBlocked / [DONE] moderation', async () => {
    // 1) completeChat must not emit Anthropic cache_control breakpoints
    let capturedAnthropicBody = '';
    const anthConfig: ApiConfig = {
      ...config(1024, null),
      providerType: 'anthropic',
      apiProtocol: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5',
    };
    const anthText = await completeChat(anthConfig, 'sk-ant-key', 'hello', {
      fetch: async (_url, init) => {
        capturedAnthropicBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }), { status: 200 });
      },
      sleep: async () => {},
      now: () => 0,
    });
    expect(anthText).toBe('ok');
    expect(capturedAnthropicBody).not.toContain('cache_control');

    // 2) Native-script language aliases and deterministic non-colliding hash fallback
    expect(translationPromptCacheKey({ sourceLang: '英语', targetLang: '简体中文' })).toBe('ds-bg:translate:en-zh-cn');
    expect(translationPromptCacheKey({ sourceLang: '日本語', targetLang: '繁體中文' })).toBe('ds-bg:translate:ja-zh-tw');
    expect(translationPromptCacheKey({ sourceLang: '한국어', targetLang: '法语' })).toBe('ds-bg:translate:ko-fr');
    const unmappedA = translationPromptCacheKey({ sourceLang: '泰语', targetLang: '越南语' });
    const unmappedB = translationPromptCacheKey({ sourceLang: '阿拉伯语', targetLang: '希伯来语' });
    expect(unmappedA).not.toContain('auto-auto');
    expect(unmappedA).not.toBe(unmappedB);
    expect(unmappedA).toBe(translationPromptCacheKey({ sourceLang: '泰语', targetLang: '越南语' }));

    // 3) SafetyBlocked mid-stream on an open connection must throw immediately without waiting for idleTimeoutMs!
    let closedByCancel = false;
    const hangingSafetyResponse = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n',
        ));
        // Intentionally never close the stream — must NOT wait 90s!
      },
      cancel() {
        closedByCancel = true;
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

    await expect(streamTranslate({
      config: {
        ...config(1024, null),
        apiProtocol: 'openai_responses',
        supportsOpenaiResponses: true,
        baseUrl: 'https://api.openai.com/v1',
      },
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'safety-immediate',
      options: { idleTimeoutMs: 90_000 },
      control: noopControl(),
      onChunk: () => {},
      runtime: { fetch: async () => hangingSafetyResponse, sleep: async () => {}, now: () => 0 },
    })).rejects.toMatchObject({ code: 'content_filtered', retriable: false });
    expect(closedByCancel).toBe(true);

    // 4) [DONE] passes through parseProtocolBlock so stateful adapter checks (e.g. moderated missing finish_reason) still run
    const doneModerationAdapter: ProviderAdapter = {
      buildRequest: (baseUrl, _apiKey, _model, body) => ({
        url: `${baseUrl}/chat/completions`,
        headers: [['content-type', 'application/json']],
        body,
      }),
      requiresExplicitStreamCompletion: () => true,
      parseStream: (block) => block.includes('[DONE]')
        ? [{ type: 'safety', value: { type: 'content_blocked', reason: 'content_filter' } } as unknown as StreamEvent]
        : [],
      finishStream: () => [],
    };
    const doneSafetyAdapter: ProviderAdapter = {
      ...doneModerationAdapter,
      parseStream: (block) => block.includes('[DONE]')
        ? [{ type: 'SafetyBlocked', value: { type: 'content_blocked', reason: 'content_filter' } }]
        : [],
    };
    await expect(streamTranslate({
      config: config(1024, null),
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'done-moderation',
      control: noopControl(),
      onChunk: () => {},
      runtime: {
        adapterFor: () => doneSafetyAdapter,
        fetch: async () => sseResponse('data: [DONE]\n\n'),
        sleep: async () => {},
        now: () => 0,
      },
    })).rejects.toMatchObject({ code: 'content_filtered', retriable: false });

    // 5) Retry backoff is clamped to remaining totalTimeoutMs budget before deadline
    let now = 0;
    const sleepCalls: number[] = [];
    let tries = 0;
    await expect(streamTranslate({
      config: config(1024, null),
      apiKey: 'sk-test',
      systemPrompt: 'translate',
      userPrompt: 'hello',
      streamEvent: 'clamped-backoff',
      options: { totalTimeoutMs: 200, maxRequestAttempts: 3 },
      control: noopControl(),
      onChunk: () => {},
      runtime: {
        fetch: async () => {
          tries += 1;
          now += 150;
          return new Response('unavailable', { status: 503 });
        },
        sleep: async (ms) => {
          sleepCalls.push(ms);
          now += ms;
        },
        now: () => now,
      },
    })).rejects.toMatchObject({ code: 'timeout_total' });
    expect(tries).toBe(1);
    expect(sleepCalls).toEqual([50]);
  });
});

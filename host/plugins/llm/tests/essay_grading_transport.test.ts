import { describe, expect, it, vi } from 'vitest';
import type { LLMManager } from '../api.ts';
import {
  OpenAIAdapter,
  OpenAIResponsesAdapter,
  type ProviderAdapter,
  type StreamEvent,
} from '../../llm-providers/api.ts';
import {
  classifyEssaySafetyBlock,
  createEssayTransport,
  type EssayStreamRequest,
} from '../src/essay_grading/transport.ts';
import { makeConfig } from './support.ts';

function fakeLlm(): LLMManager {
  return {
    consumePendingCancel: async () => false,
    subscribeCancelStream: async () => new AbortController().signal,
    clearCancelStream: async () => {},
  } as unknown as LLMManager;
}

function sseResponse(payload: string, status = 200): Response {
  const bytes = new TextEncoder().encode(payload);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { status, headers: { 'content-type': 'text/event-stream' } });
}

function makeRequest(overrides: Partial<EssayStreamRequest> = {}): EssayStreamRequest {
  return {
    config: makeConfig({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
      enabled: true,
    }),
    apiKey: 'sk-test',
    systemPrompt: 'Grade this essay.',
    userPrompt: 'My hometown is quiet.',
    streamEvent: 'essay-transport-test',
    essayImages: [],
    topicImages: [],
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('essay_grading/transport.ts Responses & stream hardening', () => {
  it('classifies SafetyBlocked payloads for content_filter, refusal, max_output_tokens and provider_error', () => {
    expect(classifyEssaySafetyBlock({
      type: 'provider_error',
      reason: 'response.incomplete',
      details: { reason: 'content_filter' },
    })).toMatchObject({
      errorType: 'LLM',
      details: { code: 'ESSAY_CONTENT_FILTERED', category: 'content_filter', retryable: false },
    });

    expect(classifyEssaySafetyBlock({
      type: 'content_blocked',
      reason: 'refusal',
      details: { message: 'Model refused the essay.' },
    })).toMatchObject({
      errorType: 'LLM',
      message: '批改内容被安全策略拦截：Model refused the essay.',
      details: { code: 'ESSAY_CONTENT_FILTERED', category: 'content_filter', retryable: false },
    });

    expect(classifyEssaySafetyBlock({
      type: 'provider_error',
      reason: 'response.incomplete',
      details: { reason: 'max_output_tokens' },
    })).toMatchObject({
      errorType: 'LLM',
      details: { code: 'ESSAY_MAX_OUTPUT_TOKENS', category: 'max_output_tokens', retryable: false },
    });

    expect(classifyEssaySafetyBlock({
      type: 'provider_error',
      reason: 'response.failed',
      details: { message: 'upstream overloaded' },
    })).toMatchObject({
      errorType: 'LLM',
      message: '批改服务返回错误：upstream overloaded',
      details: { code: 'ESSAY_PROVIDER_ERROR', category: 'provider_error', retryable: false },
    });
  });

  it('surfaces Responses SafetyBlocked events instead of swallowing them', async () => {
    const cases = [
      {
        name: 'content_filter',
        sse: 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"},"output":[]}}\n\n',
        code: 'ESSAY_CONTENT_FILTERED',
        category: 'content_filter',
      },
      {
        name: 'max_output_tokens',
        sse: 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n'
          + 'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[]}}\n\n',
        code: 'ESSAY_MAX_OUTPUT_TOKENS',
        category: 'max_output_tokens',
      },
      {
        name: 'provider_error',
        sse: 'data: {"type":"response.failed","response":{"status":"failed","error":{"message":"server exploded"}}}\n\n',
        code: 'ESSAY_PROVIDER_ERROR',
        category: 'provider_error',
      },
    ];

    for (const item of cases) {
      const transport = createEssayTransport(
        fakeLlm(),
        () => new OpenAIResponsesAdapter(),
        async () => sseResponse(item.sse),
      );
      await expect(transport(makeRequest({ streamEvent: `essay-${item.name}` }), () => {}))
        .rejects.toMatchObject({
          errorType: 'LLM',
          details: { code: item.code, category: item.category, retryable: false },
        });
    }
  });

  it('does not let a co-emitted Done event mask SafetyBlocked in OpenAI Chat streams', async () => {
    const chatConfig = makeConfig({
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_chat_completions',
      supportsOpenaiResponses: false,
      enabled: true,
    });
    const transport = createEssayTransport(
      fakeLlm(),
      () => new OpenAIAdapter(),
      async () => sseResponse('data: {"error":{"message":"quota exceeded"}}\n\ndata: [DONE]\n\n'),
    );
    await expect(transport(makeRequest({ config: chatConfig }), () => {}))
      .rejects.toMatchObject({
        errorType: 'LLM',
        message: '批改服务返回错误：quota exceeded',
        details: { code: 'ESSAY_PROVIDER_ERROR', category: 'provider_error', retryable: false },
      });
  });

  it('instantiates a fresh adapter per retry iteration', async () => {
    const created: ProviderAdapter[] = [];
    let attempts = 0;
    const fetcher = vi.fn(async () => {
      attempts++;
      if (attempts === 1) return new Response('try again', { status: 503 });
      return sseResponse(
        'data: {"type":"response.output_text.delta","delta":"<score total=\\"90\\" max=\\"100\\"></score>"}\n\n'
        + 'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
      );
    });
    const transport = createEssayTransport(
      fakeLlm(),
      () => {
        const adapter = new OpenAIResponsesAdapter();
        created.push(adapter);
        return adapter;
      },
      fetcher,
    );
    const chunks: string[] = [];
    const status = await transport(makeRequest(), (chunk) => chunks.push(chunk));
    expect(status).toBe('completed');
    expect(chunks.join('')).toBe('<score total="90" max="100"></score>');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(created).toHaveLength(2);
    expect(created[0]).not.toBe(created[1]);
  });

  it('calls adapter.finishStream() at EOF to flush buffered content, completion, or safety errors', async () => {
    const finishSpy = vi.fn((): StreamEvent[] => [
      { type: 'ContentChunk', value: '</score>' },
      { type: 'Done' },
    ]);
    const bufferedAdapter: ProviderAdapter = {
      buildRequest: (baseUrl, _apiKey, _model, body) => ({
        url: `${baseUrl}/responses`,
        headers: [['content-type', 'application/json']],
        body,
      }),
      requiresExplicitStreamCompletion: () => true,
      parseStream: () => [{ type: 'ContentChunk', value: '<score total="85" max="100">' }],
      finishStream: finishSpy,
    };

    const chunks: string[] = [];
    const transport = createEssayTransport(
      fakeLlm(),
      () => bufferedAdapter,
      async () => sseResponse('data: {"type":"response.output_text.delta","delta":"x"}\n\n'),
    );
    const status = await transport(makeRequest(), (chunk) => chunks.push(chunk));
    expect(status).toBe('completed');
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(chunks.join('')).toBe('<score total="85" max="100"></score>');

    const eofErrorAdapter: ProviderAdapter = {
      ...bufferedAdapter,
      parseStream: () => [],
      finishStream: () => [{
        type: 'SafetyBlocked',
        value: { type: 'provider_error', reason: 'length', details: { message: 'output truncated' } },
      }],
    };
    const failingTransport = createEssayTransport(
      fakeLlm(),
      () => eofErrorAdapter,
      async () => sseResponse('data: {"choices":[{"delta":{}}]}\n\n'),
    );
    await expect(failingTransport(makeRequest(), () => {})).rejects.toMatchObject({
      errorType: 'LLM',
      details: { code: 'ESSAY_MAX_OUTPUT_TOKENS', category: 'max_output_tokens', retryable: false },
    });
  });
});

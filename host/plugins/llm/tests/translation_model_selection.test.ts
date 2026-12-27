import { afterAll, beforeAll, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createTestHost } from './host.ts';
import llm from '../index.ts';
import translation from '../../translation/index.ts';
import { makeConfig } from './support.ts';
import type { ApiConfig } from '../api.ts';

let host: Awaited<ReturnType<typeof createTestHost>>;
let baseUrl: string;
let requests = 0;
const efforts: unknown[] = [];
const values = new Map<string, string>();
const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  efforts.push(JSON.parse(body).reasoning_effort);
  requests++;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end('data: {"choices":[{"delta":{"content":"译文"}}]}\n\ndata: [DONE]\n\n');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  host = await createTestHost({ plugins: [llm, translation], provide: {
    settings: {
      get: (key: string) => values.get(key) ?? null,
      save: (key: string, value: string) => { values.set(key, value); },
      getSecret: async () => null, saveSecret: async () => {}, deleteSecret: async () => false,
    },
    secrets: { isEncryptedFormat: () => false,
      openCrypto: async () => ({ migratePlaintextKey: (value: string) => value }) },
  } });
}, 120_000);
afterAll(async () => {
  await host?.dispose();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

function config(id: string, overrides: Partial<ApiConfig> = {}) {
  return makeConfig({ id, name: id, enabled: true, baseUrl, model: 'test-model', authMode: 'none',
    apiProtocol: 'openai_chat_completions', ...overrides });
}
function translate() {
  return host.invoke('translate_text_stream', { request: {
    session_id: 'selection-regression', text: 'hello', src_lang: 'en', tgt_lang: 'zh',
  } });
}

it.each([
  ['disabled', { enabled: false }],
  ['embedding', { isEmbedding: true }],
  ['reranker', { isReranker: true }],
  ['image generation', { isImageGeneration: true }],
] satisfies [string, Partial<ApiConfig>][])(
  'rejects a translation assignment changed to %s before sending source text', async (_label, overrides) => {
    await host.ctx.llm.saveApiConfigurations([config('dedicated'), config('chat')]);
    await host.ctx.llm.saveModelAssignments({ translation_model_config_id: 'dedicated', model2_config_id: 'chat' });
    // Assign while usable, then disable/change the model without clearing its assignment.
    await host.ctx.llm.saveApiConfigurations([config('dedicated', overrides), config('chat')]);
    requests = 0;
    await expect(translate()).rejects.toMatchObject({
      message: '翻译模型已禁用或不支持文本调用',
    });
    expect(requests).toBe(0);
  },
);

it('keeps dedicated-model priority and uses model2 only when no translation model is assigned', async () => {
  await host.ctx.llm.saveApiConfigurations([config('dedicated'), config('chat')]);
  await host.ctx.llm.saveModelAssignments({ translation_model_config_id: 'dedicated', model2_config_id: 'chat' });
  expect((await host.ctx.llm.getTranslationModelConfig()).id).toBe('dedicated');
  await host.ctx.llm.saveModelAssignments({ model2_config_id: 'chat' });
  expect((await host.ctx.llm.getTranslationModelConfig()).id).toBe('chat');
  requests = 0;
  await expect(translate()).resolves.toMatchObject({ translated_text: '译文' });
  expect(requests).toBe(1);
  await host.ctx.llm.saveApiConfigurations([config('chat', { enabled: false })]);
  requests = 0;
  await expect(translate()).rejects.toMatchObject({
    message: '翻译模型已禁用或不支持文本调用',
  });
  expect(requests).toBe(0);
});

it('keeps the default slot across assignment saves, honors explicit choices and fails closed', async () => {
  const llm = host.ctx.llm;
  try {
    await llm.saveApiConfigurations([config('main'), config('quick'), config('dedicated')]);
    llm.saveAuxiliaryPolicy!({ modelId: 'quick' });
    await llm.saveModelAssignments({ model2_config_id: 'main', translation_model_config_id: 'dedicated' });
    expect((await llm.getTranslationModelConfig()).id).toBe('dedicated');
    expect((await llm.getChatTitleModelConfig()).id).toBe('quick');
    expect((await llm.selectModelFor('tag_generation'))[0].id).toBe('quick');
    expect((await llm.selectModelFor('chat_title', 'main'))[0].id).toBe('main');
    expect(await llm.getAuxiliaryModel!('compaction', 'dedicated')).toBeNull();
    await llm.saveModelAssignments({ model2_config_id: 'main' });
    expect((await llm.getTranslationModelConfig()).id).toBe('quick');
    llm.saveAuxiliaryPolicy!({ modelId: 'quick', tasks: {
      translation: { mode: 'explicit', modelId: 'dedicated', reasoningEffort: 'inherit' },
      compaction: { mode: 'primary' }, title: { mode: 'auxiliary' },
    } });
    expect((await llm.getTranslationModelConfig()).id).toBe('dedicated');
    expect(await llm.getAuxiliaryModel!('compaction', 'quick')).toMatchObject({
      mode: 'primary', reasoningEffort: 'inherit', config: { id: 'quick' },
    });
    await llm.saveApiConfigurations([config('main'), config('quick'), config('dedicated', { enabled: false })]);
    requests = 0;
    await expect(translate()).rejects.toThrow(/模型不可用/);
    expect(requests).toBe(0);
    expect(() => llm.saveAuxiliaryPolicy!({ tasks: { title: { mode: 'auxiliary' } } })).toThrow(/配置无效/);
    expect((await llm.getChatTitleModelConfig()).id).toBe('quick');
  } finally { llm.saveAuxiliaryPolicy!({}); }
});

it.each(['gpt-5.2', 'deepseek-v4-pro'])('applies the translation policy to all three streams for %s', async model => {
  const llm = host.ctx.llm;
  const run = async () => {
    const start = efforts.length;
    await translate();
    for (const mode of ['plain', 'aligned'] as const) {
      await host.invoke(`stream_chat_translation_${mode}`, { request: {
        request_id: 'popover-' + mode, source: 'hello', src_lang: 'en', tgt_lang: 'zh',
      } });
    }
    return efforts.slice(start);
  };
  try {
    await llm.saveApiConfigurations([config('chat', { model, isReasoning: true, enableThinking: true, reasoningEffort: 'high' })]);
    await llm.saveModelAssignments({ model2_config_id: 'chat' });
    expect(await run()).toEqual(['high', 'none', 'none']);
    for (const reasoningEffort of ['inherit', 'lowest'] as const) {
      llm.saveAuxiliaryPolicy!({ modelId: 'chat', tasks: { translation: { mode: 'auxiliary', reasoningEffort } } });
      expect(await run()).toEqual(Array(3).fill(reasoningEffort === 'inherit' ? 'high' : 'none'));
    }
    expect((await llm.getModel2Config()).reasoningEffort).toBe('high');
  } finally { llm.saveAuxiliaryPolicy!({}); }
});

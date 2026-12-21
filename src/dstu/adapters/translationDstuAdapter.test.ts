import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DstuNode } from '../types';

const dstuMocks = vi.hoisted(() => ({
  create: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
  getContent: vi.fn(),
  list: vi.fn(),
  setFavorite: vi.fn(),
  setMetadata: vi.fn(),
  update: vi.fn(),
}));

vi.mock('../api', () => ({ dstu: dstuMocks }));

import {
  TRANSLATION_CONTENT_SCHEMA_VERSION,
  buildTranslationContent,
  parseTranslationContent,
  translationDstuAdapter,
} from './translationDstuAdapter';

const node = (metadata: Record<string, unknown> = {}): DstuNode => ({
  id: 'tr_test',
  sourceId: 'tr_test',
  path: '/tr_test',
  name: 'test',
  type: 'translation',
  createdAt: 1,
  updatedAt: 2,
  metadata,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('translation v2 正文持久化', () => {
  it('正文读取失败时不把只有语向的节点作为可编辑空稿返回', async () => {
    const error = new Error('content temporarily unavailable');
    dstuMocks.get.mockResolvedValue({ ok: true, value: node({ srcLang: 'en', tgtLang: 'zh-CN' }) });
    dstuMocks.getContent.mockResolvedValue({ ok: false, error });
    expect(await translationDstuAdapter.getTranslation('tr_test')).toEqual({ ok: false, error });
  });

  it('构建并解析完整会话设置', () => {
    const raw = buildTranslationContent({
      id: 'tr_test',
      sourceText: 'source',
      translatedText: '译文',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      formality: 'formal',
      domain: 'academic',
      glossary: [['term', '术语']],
      customPrompt: '保留公式编号',
      createdAt: 1,
      updatedAt: 2,
    });

    expect(parseTranslationContent(raw)).toEqual({
      source: 'source',
      translated: '译文',
      meta: {
        schemaVersion: TRANSLATION_CONTENT_SCHEMA_VERSION,
        srcLang: 'en',
        tgtLang: 'zh-CN',
        formality: 'formal',
        domain: 'academic',
        glossary: [['term', '术语']],
        customPrompt: '保留公式编号',
      },
    });
  });

  it('读取 v2 正文时清除节点 metadata 中已删除的术语表与自定义提示词', async () => {
    dstuMocks.get.mockResolvedValue({
      ok: true,
      value: node({
        sourceText: 'stale source',
        translatedText: 'stale target',
        domain: 'legal',
        glossary: [['old', '旧']],
        customPrompt: '旧覆盖',
      }),
    });
    dstuMocks.getContent.mockResolvedValue({
      ok: true,
      value: JSON.stringify({
        source: 'fresh source',
        translated: 'fresh target',
        meta: {
          schemaVersion: TRANSLATION_CONTENT_SCHEMA_VERSION,
          srcLang: 'en',
          tgtLang: 'zh-CN',
          formality: 'auto',
          domain: 'general',
        },
      }),
    });

    const result = await translationDstuAdapter.getTranslation('tr_test');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metadata).toMatchObject({
      sourceText: 'fresh source',
      translatedText: 'fresh target',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      formality: 'auto',
      domain: 'general',
    });
    expect(result.value.metadata).not.toHaveProperty('glossary');
    expect(result.value.metadata).not.toHaveProperty('customPrompt');
  });

  it('无 schemaVersion 的历史 meta 仍按增量覆盖，不误删节点设置', async () => {
    dstuMocks.get.mockResolvedValue({
      ok: true,
      value: node({ domain: 'medical', customPrompt: '历史提示词' }),
    });
    dstuMocks.getContent.mockResolvedValue({
      ok: true,
      value: JSON.stringify({
        source: 'source',
        translated: 'target',
        meta: { srcLang: 'en', tgtLang: 'zh-CN' },
      }),
    });

    const result = await translationDstuAdapter.getTranslation('tr_test');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metadata).toMatchObject({
      domain: 'medical',
      customPrompt: '历史提示词',
      srcLang: 'en',
      tgtLang: 'zh-CN',
    });
  });

  it('创建后返回节点立即合并 v2 会话设置', async () => {
    dstuMocks.create.mockResolvedValue({ ok: true, value: node() });
    dstuMocks.update.mockResolvedValue({ ok: true, value: node() });

    const result = await translationDstuAdapter.createTranslation({
      id: 'temporary',
      sourceText: 'source',
      translatedText: 'target',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      formality: 'formal',
      domain: 'technical',
      glossary: [['API', '接口']],
      customPrompt: '保留代码',
      createdAt: 1,
      updatedAt: 2,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metadata).toMatchObject({
      sourceText: 'source',
      translatedText: 'target',
      srcLang: 'en',
      tgtLang: 'zh-CN',
      formality: 'formal',
      domain: 'technical',
      glossary: [['API', '接口']],
      customPrompt: '保留代码',
    });
  });

  it('构建并解析包含 lastTranslatedMeta（含 sourceHash/语向/正式度）的 v2 正文', () => {
    const raw = buildTranslationContent({
      id: 'tr_synced_meta',
      sourceText: '分布式一致性协议',
      translatedText: 'Distributed consensus protocols',
      srcLang: 'zh-CN',
      tgtLang: 'en',
      formality: 'formal',
      domain: 'academic',
      lastTranslatedMeta: {
        sourceText: '分布式一致性协议',
        sourceHash: 'v1:8:abc:def',
        srcLang: 'zh',
        tgtLang: 'en',
        formality: 'formal',
        domain: 'academic',
        translatedAt: 1732500000000,
      },
      createdAt: 1,
      updatedAt: 2,
    });

    const parsed = parseTranslationContent(raw);
    expect(parsed.meta?.lastTranslatedMeta).toEqual({
      sourceText: '分布式一致性协议',
      sourceHash: 'v1:8:abc:def',
      srcLang: 'zh-CN',
      tgtLang: 'en',
      formality: 'formal',
      domain: 'academic',
      translatedAt: 1732500000000,
    });
  });
});

it('keeps current settings separate from the reviewed translation across update and reopen', async () => {
  let body = '';
  const metadata = { sourceText: 'A revised', translatedText: '已精修', srcLang: 'en', tgtLang: 'fr' };
  const reviewed = {
    sourceText: 'A', sourceHash: 'v1:fixture', srcLang: 'en', tgtLang: 'zh-CN',
    formality: 'formal' as const, domain: 'technical', glossary: [['Recall', '查全率'] as [string, string]],
    manuallyEdited: true, translatedAt: 1000,
  };
  dstuMocks.setMetadata.mockResolvedValue({ ok: true, value: node(metadata) });
  dstuMocks.update.mockImplementation(async (_path, raw) => {
    body = raw;
    return { ok: true, value: node(metadata) };
  });
  dstuMocks.get.mockResolvedValue({ ok: true, value: node(metadata) });
  dstuMocks.getContent.mockImplementation(async () => ({ ok: true, value: body }));
  const result = await translationDstuAdapter.updateTranslation({
    ...metadata, id: 'tr_test', createdAt: 1, updatedAt: 2000,
    glossary: [['Recall', 'rappel']], lastTranslatedMeta: reviewed,
  });
  expect(result.ok).toBe(true);
  const read = await translationDstuAdapter.getTranslationSession('tr_test');
  expect(read).toMatchObject({ ok: true, value: {
    ...metadata, glossary: [['Recall', 'rappel']], lastTranslatedMeta: reviewed,
  } });
});

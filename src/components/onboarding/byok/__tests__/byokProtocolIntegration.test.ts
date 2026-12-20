import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import type { ModelProfile, VendorConfig } from '@/types';
import { detectByokProvider } from '../keyDetector';
import { buildOpenAiEmbeddingsUrl, probeByokEndpoint } from '../endpointProber';
import { buildModelsUrl, defaultApiProtocolForProvider } from '../providerConfig';
import { provisionByokSlots } from '../slotProvisioner';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('BYOK protocol detection, /models normalization & slot inheritance', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('infers official provider types and default protocols for custom MiniMax and Doubao URLs', () => {
    const minimax = detectByokProvider({
      rawApiKey: 'sk-minimax-test-1234567890',
      customBaseUrl: 'https://api.minimax.io/anthropic',
    });
    expect(minimax.preset?.vendorProviderType).toBe('minimax');
    expect(
      defaultApiProtocolForProvider(minimax.preset!.vendorProviderType, {
        baseUrl: minimax.effectiveBaseUrl,
      }),
    ).toBe('anthropic_messages');

    const doubao = detectByokProvider({
      rawApiKey: 'sk-doubao-test-1234567890',
      customBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    expect(doubao.preset?.vendorProviderType).toBe('doubao');
    expect(
      defaultApiProtocolForProvider(doubao.preset!.vendorProviderType, {
        baseUrl: doubao.effectiveBaseUrl,
      }),
    ).toBe('openai_responses');
  });

  it('normalizes official multi-protocol host paths to OpenAI-compatible /models URLs', () => {
    expect(buildModelsUrl('https://api.minimax.io/anthropic')).toBe('https://api.minimax.io/v1/models');
    expect(buildModelsUrl('https://api.minimaxi.com/anthropic')).toBe('https://api.minimaxi.com/v1/models');
    expect(buildModelsUrl('https://open.bigmodel.cn/api/anthropic')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildModelsUrl('https://open.bigmodel.cn/api/v1')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildModelsUrl('https://open.bigmodel.cn/api/coding/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(buildModelsUrl('https://api.z.ai/api/anthropic')).toBe('https://api.z.ai/api/paas/v4/models');
    expect(buildModelsUrl('https://api.moonshot.cn/anthropic')).toBe('https://api.moonshot.cn/v1/models');
    expect(buildModelsUrl('https://api.moonshot.ai/anthropic')).toBe('https://api.moonshot.ai/v1/models');
    expect(buildModelsUrl('https://api.kimi.com/anthropic')).toBe('https://api.kimi.com/v1/models');
    expect(buildModelsUrl('https://api.xiaomimimo.com/anthropic')).toBe('https://api.xiaomimimo.com/v1/models');
    expect(buildModelsUrl('https://token-plan-cn.xiaomimimo.com/anthropic')).toBe('https://token-plan-cn.xiaomimimo.com/v1/models');
  });

  it('attaches gatewayProtocolProbe on custom relays and persists vendor protocol while letting BYOK models inherit', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'GET' && url.endsWith('/models')) {
        return jsonResponse({ data: [{ id: 'gpt-5.4' }] });
      }
      if (url.endsWith('/embeddings')) {
        return jsonResponse({ error: 'unsupported' }, 404);
      }
      if (url.endsWith('/chat/completions')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.endsWith('/responses')) {
        return jsonResponse({ error: 'input is required' }, 400);
      }
      if (url.endsWith('/messages')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const detection = detectByokProvider({
      rawApiKey: 'sk-relay-secret-1234567890',
      customBaseUrl: 'https://relay.example.com/v1',
    });

    const probeResult = await probeByokEndpoint(detection, { fetcher });
    expect(probeResult.gatewayProtocolProbe).toBeDefined();
    expect(probeResult.gatewayProtocolProbe?.recommendedProtocol).toBe('openai_responses');
    expect(probeResult.gatewayProtocolProbe?.supportsOpenAIResponses).toBe(true);

    let savedVendors: Array<Record<string, unknown>> = [];
    let savedProfiles: ModelProfile[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_vendor_configs') return [];
      if (cmd === 'get_model_profiles') return [];
      if (cmd === 'get_model_assignments') return null;
      if (cmd === 'save_vendor_configs') {
        savedVendors = (args?.configs as Array<Record<string, unknown>>) ?? [];
        return;
      }
      if (cmd === 'save_model_profiles') {
        savedProfiles = (args?.profiles as ModelProfile[]) ?? [];
        return;
      }
      return undefined;
    });

    const provisioned = await provisionByokSlots(probeResult, detection.sanitizedApiKey);
    expect(provisioned.vendor.apiProtocol).toBe('openai_responses');
    expect(provisioned.vendor.supportsOpenAIResponses).toBe(true);
    expect(savedVendors[0]).toMatchObject({
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
    });
    expect('supportsOpenAIResponses' in savedVendors[0]).toBe(false);
    expect(savedProfiles.length).toBeGreaterThan(0);
    // Newly created BYOK models must NOT stamp vendor.apiProtocol — they inherit from vendor!
    for (const profile of savedProfiles) {
      expect(profile.apiProtocol).toBeUndefined();
    }
  });

  it.each(['save_model_profiles', 'save_model_assignments'])('continues after a failed %s without creating a second masked provider', async (failedCommand) => {
    const detection = detectByokProvider({
      rawApiKey: 'sk-relay-secret-1234567890',
      customBaseUrl: 'https://relay.example.com/v1',
    });
    const probe = {
      resolvedPreset: detection.preset!,
      resolvedBaseUrl: 'https://relay.example.com/v1',
      chatModels: [{ id: 'gpt-5.4', label: 'gpt-5.4' }],
      embeddingCandidates: [], rerankCandidates: [], embeddingResult: null, latencyMs: 10,
    };
    let vendors: Array<Record<string, unknown>> = [];
    let first = true;
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === 'get_vendor_configs') return vendors;
      if (cmd === 'get_model_profiles') return [];
      if (cmd === 'get_model_assignments') return null;
      if (cmd === 'save_vendor_configs') vendors = args.configs.map((v: VendorConfig) => ({ ...v, apiKey: '***' }));
      if (cmd === failedCommand && first) { first = false; throw new Error('offline'); }
    });
    let resumeVendorId: string | undefined;
    const onSaved = (id: string) => { resumeVendorId = id; };
    await expect(provisionByokSlots(probe, detection.sanitizedApiKey, { onSaved })).rejects.toThrow();
    const retry = await provisionByokSlots(probe, detection.sanitizedApiKey, { resumeVendorId, onSaved });
    expect(retry.vendor.id).toEqual(resumeVendorId);
    expect(vendors).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'save_vendor_configs')).toHaveLength(1);
  });

  it('preserves existing vendor protocol and supportsOpenAIResponses when gateway probe is inconclusive', async () => {
    const existingWireVendor = {
      id: 'vendor-existing-relay',
      name: 'Existing Relay',
      providerType: 'custom',
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-secret-1234567890',
    };
    const detection = detectByokProvider({
      rawApiKey: 'sk-relay-secret-1234567890',
      customBaseUrl: 'https://relay.example.com/v1',
    });

    let savedVendors: Array<Record<string, unknown>> = [];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_vendor_configs') return [existingWireVendor];
      if (cmd === 'get_model_profiles') return [];
      if (cmd === 'get_model_assignments') return null;
      if (cmd === 'save_vendor_configs') {
        savedVendors = (args?.configs as Array<Record<string, unknown>>) ?? [];
        return;
      }
      return undefined;
    });

    const provisioned = await provisionByokSlots(
      {
        resolvedPreset: detection.preset!,
        resolvedBaseUrl: 'https://relay.example.com/v1',
        chatModels: [{ id: 'gpt-5.4', label: 'gpt-5.4' }],
        embeddingCandidates: [],
        rerankCandidates: [],
        embeddingResult: null,
        latencyMs: 10,
        gatewayProtocolProbe: {
          baseUrl: 'https://relay.example.com/v1',
          supportedProtocols: [],
          recommendedProtocol: 'openai_chat_completions',
          protocols: {
            openai_chat_completions: {
              protocol: 'openai_chat_completions',
              url: 'https://relay.example.com/v1/chat/completions',
              supported: false,
              httpStatus: 401,
              reason: 'auth_required',
            },
            openai_responses: {
              protocol: 'openai_responses',
              url: 'https://relay.example.com/v1/responses',
              supported: false,
              httpStatus: 401,
              reason: 'auth_required',
            },
            anthropic_messages: {
              protocol: 'anthropic_messages',
              url: 'https://relay.example.com/v1/messages',
              supported: false,
              httpStatus: 401,
              reason: 'auth_required',
            },
          },
          supportsOpenAIChatCompletions: false,
          supportsOpenAIResponses: false,
          supportsAnthropicMessages: false,
          latencyMs: 10,
        },
      },
      detection.sanitizedApiKey,
    );

    expect(provisioned.vendor.apiProtocol).toBe('openai_responses');
    expect(provisioned.vendor.supportsOpenAIResponses).toBe(true);
    expect(savedVendors[0]).toMatchObject({
      apiProtocol: 'openai_responses',
      supportsOpenaiResponses: true,
    });
    expect('supportsOpenAIResponses' in savedVendors[0]).toBe(false);
  });

  it('normalizes OpenAI-compatible embeddings URLs across official multi-protocol and Ollama roots', () => {
    expect(buildOpenAiEmbeddingsUrl('https://open.bigmodel.cn/api/anthropic')).toBe(
      'https://open.bigmodel.cn/api/paas/v4/embeddings',
    );
    expect(buildOpenAiEmbeddingsUrl('https://api.minimax.chat/anthropic')).toBe(
      'https://api.minimax.chat/v1/embeddings',
    );
    expect(buildOpenAiEmbeddingsUrl('http://localhost:11434')).toBe(
      'http://localhost:11434/v1/embeddings',
    );
    expect(buildOpenAiEmbeddingsUrl('https://proxy.example.com/v1/chat/completions')).toBe(
      'https://proxy.example.com/v1/embeddings',
    );
  });

  it('clamps gatewayProtocolProbe against allowed provider protocols so Ollama custom URL never receives disallowed anthropic_messages', async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'GET' && url.endsWith('/models')) {
        return jsonResponse({ data: [{ id: 'qwen3:8b' }] });
      }
      if (url.endsWith('/embeddings')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.endsWith('/chat/completions')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.endsWith('/responses')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.endsWith('/messages')) {
        return jsonResponse({ error: 'invalid request' }, 400);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const detection = detectByokProvider({
      rawApiKey: 'sk-ollama-proxy-1234567890',
      customBaseUrl: 'http://ollama-proxy.local:11434/v1',
    });
    expect(detection.preset?.vendorProviderType).toBe('ollama');

    const probeResult = await probeByokEndpoint(detection, { fetcher });
    expect(probeResult.gatewayProtocolProbe?.supportedProtocols).toEqual(['anthropic_messages']);
    expect(probeResult.gatewayProtocolProbe?.recommendedProtocol).toBe('anthropic_messages');

    let savedVendors: Array<Record<string, unknown>> = [];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_vendor_configs') return [];
      if (cmd === 'get_model_profiles') return [];
      if (cmd === 'get_model_assignments') return null;
      if (cmd === 'save_vendor_configs') {
        savedVendors = (args?.configs as Array<Record<string, unknown>>) ?? [];
        return;
      }
      return undefined;
    });

    const provisioned = await provisionByokSlots(probeResult, detection.sanitizedApiKey);
    expect(provisioned.vendor.providerType).toBe('ollama');
    expect(provisioned.vendor.apiProtocol).toBe('openai_chat_completions');
    expect(provisioned.vendor.supportsOpenAIResponses).toBe(false);
    expect(savedVendors[0]).toMatchObject({
      providerType: 'ollama',
      apiProtocol: 'openai_chat_completions',
      supportsOpenaiResponses: false,
    });
  });
});

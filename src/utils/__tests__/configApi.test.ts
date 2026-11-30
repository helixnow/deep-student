import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import type { ApiConfig, VendorConfig } from '@/types';
import {
  getApiConfigurations,
  getVendorConfigs,
  saveApiConfigurations,
  saveVendorConfigs,
} from '../configApi';

describe('configApi IPC wire casing normalization (supportsOpenAIResponses <-> supportsOpenaiResponses)', () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it('maps supportsOpenAIResponses -> supportsOpenaiResponses on saveVendorConfigs and omits the TS key', async () => {
    invokeMock.mockResolvedValue(undefined);
    const vendors: VendorConfig[] = [
      {
        id: 'vendor-relay',
        name: 'Custom Relay',
        providerType: 'custom',
        apiProtocol: 'openai_responses',
        supportsOpenAIResponses: true,
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-test',
      },
      {
        id: 'vendor-cc',
        name: 'CC Relay',
        providerType: 'custom',
        apiProtocol: 'openai_chat_completions',
        supportsOpenAIResponses: false,
        baseUrl: 'https://cc.example.com/v1',
        apiKey: 'sk-test',
      },
    ];

    await saveVendorConfigs(vendors);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, payload] = invokeMock.mock.calls[0] as [string, { configs: Array<Record<string, unknown>> }];
    expect(command).toBe('save_vendor_configs');
    expect(payload.configs[0]).toMatchObject({
      id: 'vendor-relay',
      supportsOpenaiResponses: true,
    });
    expect('supportsOpenAIResponses' in payload.configs[0]).toBe(false);
    expect(payload.configs[1]).toMatchObject({
      id: 'vendor-cc',
      supportsOpenaiResponses: false,
    });
    expect('supportsOpenAIResponses' in payload.configs[1]).toBe(false);
  });

  it('hydrates supportsOpenaiResponses -> supportsOpenAIResponses on getVendorConfigs and strips the wire key', async () => {
    invokeMock.mockResolvedValue([
      {
        id: 'vendor-relay',
        name: 'Custom Relay',
        providerType: 'custom',
        apiProtocol: 'openai_responses',
        supportsOpenaiResponses: true,
        baseUrl: 'https://relay.example.com/v1',
        apiKey: '***',
      },
      {
        id: 'vendor-null',
        name: 'Null Flag',
        providerType: 'custom',
        supportsOpenaiResponses: null,
        baseUrl: 'https://null.example.com/v1',
        apiKey: '***',
      },
    ]);

    const vendors = await getVendorConfigs();

    expect(vendors[0].supportsOpenAIResponses).toBe(true);
    expect('supportsOpenaiResponses' in (vendors[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(vendors[1].supportsOpenAIResponses).toBeUndefined();
    expect('supportsOpenaiResponses' in (vendors[1] as unknown as Record<string, unknown>)).toBe(false);
  });

  it('maps supportsOpenAIResponses <-> supportsOpenaiResponses on ApiConfigurations read/write', async () => {
    invokeMock.mockResolvedValueOnce([
      {
        id: 'cfg-1',
        name: 'GPT-5',
        model: 'gpt-5',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: '***',
        enabled: true,
        modelAdapter: 'openai',
        isMultimodal: true,
        isReasoning: true,
        isEmbedding: false,
        isReranker: false,
        supportsOpenaiResponses: true,
      },
    ]);

    const loaded = await getApiConfigurations();
    expect(loaded[0].supportsOpenAIResponses).toBe(true);
    expect('supportsOpenaiResponses' in (loaded[0] as unknown as Record<string, unknown>)).toBe(false);

    invokeMock.mockResolvedValueOnce(undefined);
    const toSave: ApiConfig[] = [
      ...loaded,
      { ...loaded[0], id: 'builtin-skip', isBuiltin: true },
    ];
    await saveApiConfigurations(toSave);

    const [command, payload] = invokeMock.mock.calls[1] as [string, { configs: Array<Record<string, unknown>> }];
    expect(command).toBe('save_api_configurations');
    expect(payload.configs).toHaveLength(1);
    expect(payload.configs[0]).toMatchObject({
      id: 'cfg-1',
      supportsOpenaiResponses: true,
    });
    expect('supportsOpenAIResponses' in payload.configs[0]).toBe(false);
  });
});

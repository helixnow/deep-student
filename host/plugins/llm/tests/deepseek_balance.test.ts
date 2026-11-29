import { describe, expect, it, vi } from 'vitest';
import { CommandError } from '../../../kernel/core.ts';
import type { VendorConfig } from '../api.ts';
import {
  DEEPSEEK_BALANCE_URL,
  getDeepSeekBalance,
  isOfficialDeepSeekVendor,
} from '../src/deepseek_balance.ts';

function makeVendor(overrides: Partial<VendorConfig> = {}): VendorConfig {
  return {
    id: 'builtin-deepseek',
    name: 'DeepSeek',
    providerType: 'deepseek',
    authMode: 'api_key',
    apiProtocol: 'openai_responses',
    supportsOpenaiResponses: true,
    enablePromptCacheKey: null,
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-deepseek-live',
    apiKeys: [],
    headers: {},
    rateLimitPerMinute: null,
    defaultTimeoutMs: null,
    maxTokensLimit: null,
    notes: null,
    websiteUrl: null,
    isBuiltin: true,
    isReadOnly: false,
    sortOrder: null,
    ...overrides,
  };
}

describe('host/plugins/llm deepseek_balance', () => {
  it('validates official DeepSeek hosts accurately', () => {
    expect(isOfficialDeepSeekVendor(makeVendor())).toBe(true);
    expect(
      isOfficialDeepSeekVendor(makeVendor({ id: 'custom-ds', isBuiltin: false, baseUrl: 'https://api.deepseek.com' })),
    ).toBe(true);
    expect(isOfficialDeepSeekVendor(makeVendor({ providerType: 'openai' }))).toBe(false);
    expect(
      isOfficialDeepSeekVendor(makeVendor({ id: 'proxy-ds', isBuiltin: false, baseUrl: 'https://relay.example.com/v1' })),
    ).toBe(false);
  });

  it('fetches balance using builtin runtime secret and returns parsed balance', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '18.50' }],
        }),
        { status: 200 },
      ),
    );
    const store = {
      vendorConfigForRuntime: vi.fn(async () => makeVendor()),
      decryptApiKeyIfNeeded: vi.fn(async (k: string) => k),
    };

    const result = await getDeepSeekBalance(
      { vendorId: 'builtin-deepseek' },
      { store, fetch: fetchMock, now: () => 1_800_000_000_000 },
    );

    expect(result).toEqual({
      balance: '18.50',
      currency: 'CNY',
      fetchedAt: 1_800_000_000_000,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      DEEPSEEK_BALANCE_URL,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer sk-deepseek-live',
        }),
      }),
    );
  });

  it('decrypts custom official DeepSeek vendor key before querying balance', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'USD', total_balance: '4.20' }],
        }),
        { status: 200 },
      ),
    );
    const store = {
      vendorConfigForRuntime: vi.fn(async () =>
        makeVendor({ id: 'custom-ds', isBuiltin: false, apiKey: 'ENC:cipher' }),
      ),
      decryptApiKeyIfNeeded: vi.fn(async () => 'sk-decrypted-ds'),
    };

    const result = await getDeepSeekBalance(
      { vendorId: 'custom-ds' },
      { store, fetch: fetchMock, now: () => 42 },
    );

    expect(store.decryptApiKeyIfNeeded).toHaveBeenCalledWith('ENC:cipher');
    expect(result).toEqual({ balance: '4.20', currency: 'USD', fetchedAt: 42 });
    expect(fetchMock).toHaveBeenCalledWith(
      DEEPSEEK_BALANCE_URL,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer sk-decrypted-ds' }),
      }),
    );
  });

  it('throws typed CommandError codes for missing key, unauthorized, empty balance, and HTTP errors', async () => {
    const storeNoKey = {
      vendorConfigForRuntime: vi.fn(async () => makeVendor({ apiKey: '' })),
      decryptApiKeyIfNeeded: vi.fn(async (k: string) => k),
    };
    const fetchMock = vi.fn();

    await expect(
      getDeepSeekBalance({ vendorId: 'builtin-deepseek' }, { store: storeNoKey, fetch: fetchMock }),
    ).rejects.toSatisfy((err: unknown) => err instanceof CommandError && err.message === 'no_api_key');

    const storeValid = {
      vendorConfigForRuntime: vi.fn(async () => makeVendor()),
      decryptApiKeyIfNeeded: vi.fn(async (k: string) => k),
    };

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(
      getDeepSeekBalance({ vendorId: 'builtin-deepseek' }, { store: storeValid, fetch: fetchMock }),
    ).rejects.toSatisfy((err: unknown) => err instanceof CommandError && err.message === 'unauthorized');

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ is_available: true, balance_infos: [] }), { status: 200 }));
    await expect(
      getDeepSeekBalance({ vendorId: 'builtin-deepseek' }, { store: storeValid, fetch: fetchMock }),
    ).rejects.toSatisfy((err: unknown) => err instanceof CommandError && err.message === 'no_balance_info');

    fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(
      getDeepSeekBalance({ vendorId: 'builtin-deepseek' }, { store: storeValid, fetch: fetchMock }),
    ).rejects.toSatisfy((err: unknown) => err instanceof CommandError && err.message === 'fetch_failed');
  });
});

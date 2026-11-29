import { describe, expect, it } from 'vitest';

import registryData from '../../../resources/registries/provider-protocol-registry.json';

type ProviderProtocolRecord = {
  provider_type: string;
  allowed_protocols: string[];
  default_protocol: string;
  official?: boolean;
  supports_openai_responses?: boolean;
  official_hosts?: string[];
  supports_long_cache_retention?: boolean;
  cache_affinity_header?: string;
  supports_tool_choice_none?: boolean;
  notes?: string;
};

type ProviderProtocolRegistryDocument = {
  schema_version: string;
  updated_at: string;
  providers: ProviderProtocolRecord[];
};

const registry = registryData as ProviderProtocolRegistryDocument;

describe('providerProtocolRegistry contract', () => {
  it('keeps required top-level fields for frontend and host parsers', () => {
    expect(registry.schema_version).toBeTruthy();
    expect(registry.updated_at).toBeTruthy();
    expect(Array.isArray(registry.providers)).toBe(true);
    expect(registry.providers.length).toBeGreaterThan(0);
  });

  it('keeps every provider record internally consistent', () => {
    for (const provider of registry.providers) {
      expect(provider.provider_type).toBeTruthy();
      expect(Array.isArray(provider.allowed_protocols)).toBe(true);
      expect(provider.allowed_protocols.length).toBeGreaterThan(0);
      expect(provider.default_protocol).toBeTruthy();
      expect(provider.allowed_protocols).toContain(provider.default_protocol);
      if (provider.official_hosts !== undefined) {
        expect(Array.isArray(provider.official_hosts)).toBe(true);
        expect(provider.official_hosts.length).toBeGreaterThan(0);
      }
      if (provider.supports_long_cache_retention !== undefined) {
        expect(typeof provider.supports_long_cache_retention).toBe('boolean');
      }
      if (provider.supports_tool_choice_none !== undefined) {
        expect(typeof provider.supports_tool_choice_none).toBe('boolean');
      }
    }
  });

  it('preserves key provider routing expectations shared with host', () => {
    const openai = registry.providers.find((provider) => provider.provider_type === 'openai');
    const anthropic = registry.providers.find((provider) => provider.provider_type === 'anthropic');
    const gemini = registry.providers.find((provider) => provider.provider_type === 'gemini');
    const custom = registry.providers.find((provider) => provider.provider_type === 'custom');

    expect(openai).toMatchObject({
      provider_type: 'openai',
      default_protocol: 'openai_responses',
      supports_openai_responses: true,
      official_hosts: ['api.openai.com'],
      supports_long_cache_retention: true,
      supports_tool_choice_none: true,
    });
    expect(openai?.allowed_protocols).toContain('openai_responses');

    expect(anthropic).toMatchObject({
      provider_type: 'anthropic',
      default_protocol: 'anthropic_messages',
      official_hosts: ['api.anthropic.com'],
      supports_long_cache_retention: true,
    });
    expect(anthropic?.allowed_protocols).toEqual(['anthropic_messages']);

    expect(gemini).toMatchObject({
      provider_type: 'gemini',
      default_protocol: 'google_generate_content',
      official_hosts: ['generativelanguage.googleapis.com'],
    });
    expect(gemini?.allowed_protocols).toEqual(['google_generate_content']);

    expect(custom).toMatchObject({
      provider_type: 'custom',
      default_protocol: 'openai_chat_completions',
      supports_openai_responses: false,
      supports_tool_choice_none: false,
    });
    expect(custom?.allowed_protocols).toEqual(
      expect.arrayContaining([
        'openai_chat_completions',
        'openai_responses',
        'anthropic_messages',
        'google_generate_content',
      ]),
    );
  });

  it('keeps the 2026-11 Responses-first and caching metadata contract shared with host', () => {
    const byType = new Map(registry.providers.map((provider) => [provider.provider_type, provider]));

    // Only SiliconFlow and hosted NVIDIA NIM lack /responses endpoints.
    for (const providerType of ['nvidia', 'siliconflow']) {
      expect(byType.get(providerType)?.allowed_protocols, providerType).not.toContain('openai_responses');
      expect(byType.get(providerType)?.supports_openai_responses, providerType).toBe(false);
    }

    // Tier A: default openai_responses providers
    for (const providerType of ['openai', 'openai_codex', 'deepseek', 'grok', 'xai', 'mistral', 'doubao']) {
      const record = byType.get(providerType);
      expect(record, providerType).toBeDefined();
      expect(record?.default_protocol, providerType).toBe('openai_responses');
      expect(record?.supports_openai_responses, providerType).toBe(true);
      expect(record?.allowed_protocols, providerType).toContain('openai_responses');
      expect(record?.official_hosts?.length ?? 0, providerType).toBeGreaterThan(0);
    }

    // Tier B: MiniMax defaults to anthropic_messages on official hosts, with CC + Responses unlocked
    const minimax = byType.get('minimax');
    expect(minimax).toMatchObject({
      default_protocol: 'anthropic_messages',
      supports_openai_responses: true,
      supports_tool_choice_none: false,
    });
    expect(minimax?.allowed_protocols).toEqual(
      expect.arrayContaining(['anthropic_messages', 'openai_chat_completions', 'openai_responses']),
    );
    expect(minimax?.official_hosts).toEqual(expect.arrayContaining(['api.minimaxi.com', 'api.minimax.io']));

    // Tier C: CC default with Responses (and Anthropic where supported) unlocked
    for (const providerType of ['qwen', 'ernie', 'ollama']) {
      const record = byType.get(providerType);
      expect(record?.default_protocol, providerType).toBe('openai_chat_completions');
      expect(record?.supports_openai_responses, providerType).toBe(true);
      expect(record?.allowed_protocols, providerType).toContain('openai_responses');
    }
    for (const providerType of ['zhipu', 'moonshot', 'mimo', 'openrouter']) {
      const record = byType.get(providerType);
      expect(record?.default_protocol, providerType).toBe('openai_chat_completions');
      expect(record?.supports_openai_responses, providerType).toBe(true);
      expect(record?.allowed_protocols, providerType).toEqual(
        expect.arrayContaining(['openai_chat_completions', 'openai_responses', 'anthropic_messages']),
      );
    }

    // Cache affinity headers & tool_choice=none compatibility flags
    expect(byType.get('grok')?.cache_affinity_header).toBe('x-grok-conv-id');
    expect(byType.get('mistral')?.cache_affinity_header).toBe('x-affinity');
    expect(byType.get('openrouter')?.cache_affinity_header).toBe('x-session-id');
    expect(byType.get('opencode_go')?.cache_affinity_header).toBe('x-opencode-session');
    expect(byType.get('zhipu')?.supports_tool_choice_none).toBe(false);
    expect(byType.get('mimo')?.supports_tool_choice_none).toBe(false);
    expect(byType.get('moonshot')?.supports_long_cache_retention).toBe(true);

    expect(registry.updated_at).toBe('2026-11-28');
  });
});

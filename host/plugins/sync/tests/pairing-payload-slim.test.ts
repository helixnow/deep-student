import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import pako from 'pako';
import { describe, expect, it, vi } from 'vitest';
import { CryptoServiceImpl, isEncryptedFormat } from '../../../platform/secrets/crypto-service.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { encodeQrMatrix } from '../../../platform/util/qr.ts';
import llm from '../../llm/index.ts';
import { loadAllBuiltins } from '../../llm/portable.ts';
import sync from '../index.ts';
import { applyPairingCode, createPairingCode, DEFAULT_PAIRING_TTL_MS } from '../src/device-pairing.ts';
import { createTestHost } from './host-fixture.ts';

const pin = '137592';
const now = 1_800_000_000_000;
const options = { pin, now, includeCloudConfig: false, includeLlmKeys: true, includeSyncPrefs: false };

function memorySettings(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const store: SettingsStore = {
    get: key => values.get(key) ?? null,
    save: vi.fn((key, value) => { values.set(key, value); }),
    delete: key => values.delete(key),
    deleteByPrefix: () => 0,
    // Secure keys aren't SQL rows and cannot be enumerated.
    listByPrefix: () => [],
    getSecret: async key => values.get(key) ?? null,
    saveSecret: vi.fn(async (key, value) => { values.set(key, value); }),
    deleteSecret: async key => values.delete(key),
  };
  return { store, values };
}

async function device() {
  const { store, values } = memorySettings();
  const local = CryptoServiceImpl.fromKey('test', randomBytes(32), {
    log: { target: 'test', info() {}, warn() {}, error() {}, debug() {}, trace() {} },
    platform: process.platform, env: {},
  });
  const host = await createTestHost({
    plugins: [llm, sync],
    provide: {
      settings: store, secrets: { isEncryptedFormat, openCrypto: async () => local },
      storage: {}, paths: {}, llmAdapters: {}, nativeTokenizer: {}, nativeImage: {}, injectionBudget: {},
      llmCodexAuth: { status: async () => ({ hasUsableSession: false }) },
    },
  });
  return { host, values, local, llm: host.ctx.llm, sync: host.ctx.sync };
}

// Build and inspect the legacy wire envelope independently of the pairing implementation.
function seal(bytes: Uint8Array) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(pin, salt, 100_000, 32, 'sha256'), iv);
  const envelope = Buffer.concat([salt, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  return `DSPAIR1:${envelope.toString('base64url')}`;
}

function plaintext(code: string) {
  const bytes = Buffer.from(code.slice(8), 'base64url');
  const key = pbkdf2Sync(pin, bytes.subarray(0, 16), 100_000, 32, 'sha256');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(16, 28));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(28, -16)), decipher.final()]);
}

function payload(settings: Record<string, string>) {
  return Buffer.from(JSON.stringify({ version: 1, createdAt: now, expiresAt: now + DEFAULT_PAIRING_TTL_MS, settings }));
}

function byId<T extends { id: string }>(rows: T[]) {
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

describe('DSPAIR1 catalog and credentials', () => {
  it('fits a QR code and restores the full saved catalog through the LLM plugin on another device', async () => {
    const source = await device();
    const target = await device();
    try {
      const { vendors, profiles } = loadAllBuiltins([], []);
      expect(profiles.length).toBeGreaterThan(100);
      const keys = new Map(['builtin-openai', 'builtin-deepseek', 'builtin-siliconflow'].map((id, i) =>
        [id, 'sk-' + randomBytes(i === 0 ? 96 : 32).toString('base64url')]));
      const custom = {
        id: 'my-provider', name: 'Private API', baseUrl: 'https://provider.example/v1', providerType: 'openai',
        apiKey: 'private-primary', apiKeys: ['private-backup'], headers: { 'X-Token': 'private-header' },
      };
      for (const vendor of vendors) vendor.apiKey = keys.get(vendor.id) ?? '';
      Object.assign(vendors.find(v => v.id === 'builtin-deepseek')!, {
        baseUrl: 'https://proxy.example/v1', rateLimitPerMinute: 30, enablePromptCacheKey: false,
      });
      await source.llm.saveVendorConfigs([...vendors, custom]);
      const models = await source.llm.getModelProfiles();
      expect(models).toHaveLength(profiles.length);
      const edited = models.find(p => p.vendorId === 'builtin-deepseek')!;
      edited.isFavorite = true;
      edited.temperature = 0.2;
      const model = { id: 'my-model', vendorId: custom.id, model: 'example-v2', label: '自定义模型' };
      await source.llm.saveModelProfiles([...models, model]);
      await source.llm.saveModelAssignments({ model2_config_id: edited.id, translation_model_config_id: model.id });

      const original = Object.fromEntries([...source.values].filter(([k]) =>
        ['vendor_configs', 'model_profiles', 'model_assignments'].includes(k) || k.endsWith('.api_key')));
      const legacy = seal(payload(original));
      const { pairingCode, summary } = await source.sync.createPairingCode(options);
      expect(legacy.length).toBeGreaterThan(100_000);
      expect(pairingCode.length).toBeLessThan(2400);
      expect(encodeQrMatrix(pairingCode).size).toBeLessThanOrEqual(177);
      expect(plaintext(pairingCode)[0]).toBe(0x7a);
      expect(summary.llmProviders).toBe(4);
      const applied = await target.sync.applyPairingCode({ pin, now, pairingCode });
      expect(applied.summary).toEqual(summary);

      const stored = JSON.parse(target.values.get('vendor_configs')!);
      expect(stored.map((v: { id: string }) => v.id)).toEqual(['builtin-deepseek', custom.id]);
      expect(JSON.parse(target.values.get('model_profiles')!).map((p: { id: string }) => p.id)).toEqual([edited.id, model.id]);
      expect(target.values.get('vendor_configs')).not.toContain('private-');
      expect(target.local.decryptApiKey(JSON.parse(stored[1].apiKeys[0]))).toBe(custom.apiKeys[0]);
      for (const [id, key] of keys) expect(target.values.get(`${id}.api_key`)).toBe(key);
      expect(target.values.get('siliconflow.api_key')).toBe(keys.get('builtin-siliconflow'));
      expect(byId(await target.llm.getVendorConfigs())).toEqual(byId(await source.llm.getVendorConfigs()));
      expect(byId(await target.llm.getModelProfiles())).toEqual(byId(await source.llm.getModelProfiles()));
      expect(await target.llm.getModelAssignments()).toEqual(await source.llm.getModelAssignments());
      // getApiConfigs resolves credentials through LlmConfigStore.vendorConfigsForRuntime.
      const runtime = await target.llm.getApiConfigs();
      expect(byId(runtime)).toEqual(byId(await source.llm.getApiConfigs()));
      expect(runtime.find(p => p.id === model.id)).toMatchObject({ apiKey: custom.apiKey, headers: custom.headers });
      expect(runtime.find(p => p.id === edited.id)).toMatchObject({ apiKey: keys.get('builtin-deepseek'), temperature: 0.2, isFavorite: true });
      expect((await target.sync.createPairingCode(options)).summary).toEqual(summary);
    } finally {
      await target.host.dispose();
      await source.host.dispose();
    }
  });
});

describe('DSPAIR1 provider selection', () => {
  it('keeps empty catalog arrays and secure keys on a second transfer without enumerable secrets', async () => {
    const { vendors, profiles } = loadAllBuiltins([], []);
    const source = memorySettings({
      vendor_configs: JSON.stringify(vendors), model_profiles: JSON.stringify(profiles),
      'builtin-openai.api_key': 'configured', 'siliconflow.api_key': 'legacy',
    });
    const target = memorySettings();
    const first = await createPairingCode(source.store, options);
    expect(plaintext(first.pairingCode)[0]).toBe(0x7b);
    await applyPairingCode(target.store, { pin, now, pairingCode: first.pairingCode });
    expect(Object.fromEntries(target.values)).toEqual({
      vendor_configs: '[]', model_profiles: '[]', 'builtin-openai.api_key': 'configured', 'siliconflow.api_key': 'legacy',
    });
    const second = await createPairingCode(target.store, options);
    expect(second.summary.llmProviders).toBe(2);
    expect(plaintext(second.pairingCode)).toEqual(plaintext(first.pairingCode));
  });

  it('keeps partial rows, overrides and unknown fields, and discovers keys from every original source', async () => {
    const { vendors, profiles } = loadAllBuiltins([], []);
    const changedVendors = [
      { ...vendors[1], headers: { 'X-API': 'test' } },
      { ...vendors[2], apiKeys: ['backup'] },
      { ...vendors[3], sortOrder: 3 },
      { ...vendors[4], enablePromptCacheKey: false },
      { ...vendors[5], futureOption: true },
      { id: 'builtin-legacy' },
    ];
    const changedModels = [
      { ...profiles[1], enabled: false },
      { ...profiles[2], extraBody: { foo: 'bar' } },
      { ...profiles[3], contextWindow: 12345 },
      { ...profiles[4], futureOption: 'keep' },
      { id: profiles[5]!.id },
    ];
    const others = {
      api_configs: '[{"id":"builtin-legacy-api"}]', llm_providers: '[{"id":"builtin-legacy-provider"}]',
      'builtin-legacy.api_key': 'key', 'builtin-legacy-api.api_key': 'key2',
      'builtin-legacy-provider.api_key': 'key3', 'siliconflow.api_key': 'key4', 'builtin-gemini.api_key': ' ',
    };
    const source = memorySettings({
      vendor_configs: JSON.stringify([vendors[0], ...changedVendors]),
      model_profiles: JSON.stringify([{ ...profiles[0], isBuiltin: true }, ...changedModels]),
      ...others,
    });
    const { pairingCode, summary } = await createPairingCode(source.store, options);
    expect(summary.llmProviders).toBe(changedVendors.length + 3);
    const target = memorySettings();
    await applyPairingCode(target.store, { pin, now, pairingCode });
    expect(JSON.parse(target.values.get('vendor_configs')!)).toEqual(changedVendors);
    expect(JSON.parse(target.values.get('model_profiles')!)).toEqual(changedModels);
    expect(Object.fromEntries(target.values)).toMatchObject(others);
  });

  it('counts distinct legacy provider IDs and nonempty keys when vendor_configs is absent', async () => {
    const source = memorySettings({
      api_configs: JSON.stringify([{ id: 'a', vendorId: 'builtin-openai' }, { id: 'b', vendorId: 'builtin-openai' }]),
      'builtin-openai.api_key': 'key', 'builtin-siliconflow.api_key': 'key2', 'siliconflow.api_key': 'key2',
    });
    expect((await createPairingCode(source.store, options)).summary.llmProviders).toBe(2);
  });
});

describe('DSPAIR1 framing', () => {
  it('uses the exact unpadded code length including UTF-8, prefix and GCM overhead', async () => {
    const base = { 'siliconflow.api_key': '测试' };
    const padding = 894 - 44 - payload(base).length; // 894 bytes encode to 1192 chars + 8-char prefix
    for (const extra of [0, 1]) {
      const input = { 'siliconflow.api_key': '测试' + 'x'.repeat(padding + extra) };
      const json = payload(input);
      const { pairingCode } = await createPairingCode(memorySettings(input).store, options);
      const bytes = plaintext(pairingCode);
      if (!extra) {
        expect(pairingCode.length).toBe(1200);
        expect(bytes).toEqual(json);
      } else {
        expect(bytes[0]).toBe(0x7a);
        expect(bytes.subarray(1)).toEqual(Buffer.from(pako.deflateRaw(json, { level: 9 })));
      }
    }
  });

  it('accepts large uncompressed legacy JSON without an expiry', async () => {
    const settings = { model_assignments: JSON.stringify({ model2_config_id: 'x'.repeat(2000) }) };
    const pairingCode = seal(Buffer.from(JSON.stringify({ version: 1, settings })));
    const target = memorySettings();
    await applyPairingCode(target.store, { pairingCode, pin });
    expect(Object.fromEntries(target.values)).toEqual(settings);
  });

  it('rejects invalid markers, malformed, truncated, trailing and oversized streams before any write', async () => {
    const json = payload({ 'sync.include_skills': 'false' });
    const stream = Buffer.from(pako.deflateRaw(json));
    const bomb = pako.deflateRaw(payload({ 'sync.include_skills': 'X'.repeat(2 * 1024 * 1024) }));
    const target = memorySettings();
    for (const bytes of [
      Buffer.concat([Buffer.from(' '), json]),
      Buffer.from([0x7a, 0xff]),
      Buffer.concat([Buffer.from('z'), stream.subarray(0, -1)]),
      Buffer.concat([Buffer.from('z'), stream, Buffer.from([0])]),
      Buffer.concat([Buffer.from('z'), bomb]),
    ]) {
      await expect(applyPairingCode(target.store, { pin, now, pairingCode: seal(bytes) }))
        .rejects.toThrow('PIN 不正确或配对码已损坏');
    }
    expect(target.store.save).not.toHaveBeenCalled();
    expect(target.store.saveSecret).not.toHaveBeenCalled();
  });
});

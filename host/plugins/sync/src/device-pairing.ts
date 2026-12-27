import pako from 'pako';
import { loadAllBuiltins, normalizeModelProfileProtocolConfig, normalizeVendorProtocolConfig } from '../../llm/portable.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import { parseEncryptedData } from '../../../platform/secrets/crypto.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';

/** Host settings are synchronous; the frontend uses the same operations via IPC. */
export type PairingSettings = {
  [K in 'get' | 'save' | 'listByPrefix' | 'getSecret' | 'saveSecret']:
    (...args: Parameters<SettingsStore[K]>) => ReturnType<SettingsStore[K]> | Promise<Awaited<ReturnType<SettingsStore[K]>>>;
} & {
  openCrypto?: () => Promise<CryptoService>;
  publishCloud?: (config: string, credentials?: string) => Promise<void>;
};

export const DEFAULT_PAIRING_TTL_MS = 15 * 60 * 1000;
export const PAIRING_CODE_EXPIRED_CODE = 'E_PAIRING_CODE_EXPIRED';

export interface CreatePairingArgs {
  pin: string;
  includeCloudConfig?: boolean;
  includeLlmKeys?: boolean;
  includeSyncPrefs?: boolean;
  ttlMs?: number;
  now?: number;
}
export interface ApplyPairingArgs { pairingCode: string; pin: string; now?: number }
const PREFIX = 'DSPAIR1:';
const COMPRESSED = 0x7a;
const MAX_INFLATED_BYTES = 2 * 1024 * 1024;
const BUILTIN_KEY = /^(builtin-[\w-]+)\.api_key$/;
const CLOUD = ['cloud_storage.config.safe_v1', 'cloud_storage_credentials'] as const;
const PROVIDER_CONFIGS = ['vendor_configs', 'llm_providers', 'api_configs'];
const LLM = [...PROVIDER_CONFIGS, 'model_profiles', 'model_assignments', 'siliconflow.api_key'];
const PREFS = ['sync.include_skills', 'sync.include_plugins'];
type Payload = { version: 1; createdAt?: number; expiresAt?: number; settings: Record<string, string> };
export interface PairingSummary { cloudProvider: string | null; llmProviders: number; includeSkills: boolean | null; includePlugins: boolean | null }

function providerIds(raw: string): string[] {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows)) return Object.keys(rows ?? {});
  return rows.map(row => row?.vendorId ?? row?.id).filter(id => typeof id === 'string' && id !== '');
}

function summary(payload: Payload): PairingSummary {
  const settings = payload.settings;
  const cloud = JSON.parse(settings[CLOUD[0]!] ?? '{}');
  const providers = new Set(providerIds(settings.vendor_configs ?? settings.llm_providers ?? settings.api_configs ?? '[]'));
  for (const [name, value] of Object.entries(settings)) {
    const id = name === 'siliconflow.api_key' ? 'builtin-siliconflow' : BUILTIN_KEY.exec(name)?.[1];
    if (id && value.trim()) providers.add(id);
  }
  return { cloudProvider: cloud.provider ?? null, llmProviders: providers.size,
    includeSkills: settings[PREFS[0]!] === undefined ? null : settings[PREFS[0]!] !== 'false',
    includePlugins: settings[PREFS[1]!] === undefined ? null : settings[PREFS[1]!] !== 'false' };
}
async function key(pin: string, salt: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (!/^\d{6}$/.test(pin)) throw new Error('请输入 6 位数字 PIN');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new Uint8Array(salt), iterations: 100_000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}
function allowed(name: string): boolean {
  return [...CLOUD, ...LLM, ...PREFS].includes(name) || /^cloud_sync\.[\w.]+$/.test(name) || BUILTIN_KEY.test(name);
}

// Require the full template, including empty collections. Unknown fields and partial legacy rows
// must survive pairing. Only the profile's catalog-origin flag changes on a normal read/save.
function trimCatalog(raw: string, defaults: ReadonlyMap<string, object>, kind: 'vendors' | 'profiles'): string {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows)) return raw;
  const retained = rows.filter(row => {
    const template = defaults.get(row?.id);
    if (!template) return true;
    return Object.keys(row).some(key => !Object.hasOwn(template, key))
      || Object.entries(template).some(([key, value]) => {
        if (kind === 'profiles' && key === 'isBuiltin') return false;
        if (value && typeof value === 'object') return JSON.stringify(row[key]) !== JSON.stringify(value);
        return row[key] !== value;
      });
  });
  // Preserve [] as a stored catalog so the receiver doesn't bootstrap from legacy api_configs.
  return retained.length === rows.length ? raw : JSON.stringify(retained);
}

async function collectLlm(settings: PairingSettings, out: Payload['settings']) {
  const { vendors, profiles } = loadAllBuiltins([], []);
  const names = new Set<string>();
  for (const name of LLM) {
    const value = await settings.getSecret(name);
    if (value !== null) out[name] = value;
  }
  // Secure storage is not enumerable. A previous pairing may already have trimmed the catalog.
  for (const vendor of vendors) names.add(`${vendor.id}.api_key`);
  for (const row of await settings.listByPrefix('builtin-')) if (BUILTIN_KEY.test(row.key)) names.add(row.key);
  for (const config of PROVIDER_CONFIGS) {
    if (out[config] === undefined) continue;
    for (const id of providerIds(out[config])) {
      const name = `${id}.api_key`;
      if (BUILTIN_KEY.test(name)) names.add(name);
    }
  }
  for (const name of names) {
    const value = await settings.getSecret(name);
    if (value !== null) out[name] = value;
  }

  for (const vendor of vendors) normalizeVendorProtocolConfig(vendor);
  const vendorMap = new Map(vendors.map(v => [v.id, v]));
  if (out.vendor_configs !== undefined) out.vendor_configs = trimCatalog(out.vendor_configs, vendorMap, 'vendors');
  if (out.model_profiles !== undefined) {
    for (const profile of profiles) normalizeModelProfileProtocolConfig(profile, vendorMap.get(profile.vendorId));
    out.model_profiles = trimCatalog(out.model_profiles, new Map(profiles.map(p => [p.id, p])), 'profiles');
  }
}

// Embedded credentials in vendor_configs are encrypted with a device-local key. Carry
// their values inside the pairing envelope and protect them again before saving locally.
async function transferVendorSecrets(settings: PairingSettings, out: Payload['settings'], direction: 'export' | 'import') {
  const { openCrypto } = settings;
  if (!openCrypto || !out.vendor_configs) return;
  const vendors = JSON.parse(out.vendor_configs);
  if (!Array.isArray(vendors)) return;
  let service: CryptoService | undefined;
  const transfer = async (value: string) => {
    if (!value || typeof value !== 'string') return value;
    const encrypted = parseEncryptedData(value);
    if (direction === 'export' && encrypted) {
      service ??= await openCrypto();
      return service.decryptApiKey(encrypted);
    }
    if (direction === 'import' && !encrypted) {
      service ??= await openCrypto();
      return service.migratePlaintextKey(value);
    }
    return value;
  };
  for (const vendor of vendors) {
    if (!vendor || typeof vendor !== 'object') continue;
    if (vendor.apiKey) vendor.apiKey = await transfer(vendor.apiKey);
    if (Array.isArray(vendor.apiKeys)) {
      for (const [i, key] of vendor.apiKeys.entries()) vendor.apiKeys[i] = await transfer(key);
    }
    if (vendor.headers && typeof vendor.headers === 'object') {
      for (const name of Object.keys(vendor.headers)) vendor.headers[name] = await transfer(vendor.headers[name]);
    }
  }
  if (service) out.vendor_configs = JSON.stringify(vendors);
}

function encodePayload(payload: Payload) {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  // Unpadded Base64URL of salt, IV, ciphertext and 16-byte GCM tag.
  const length = PREFIX.length + Math.ceil((16 + 12 + json.length + 16) * 4 / 3);
  if (length <= 1200) return json;
  if (json.length > MAX_INFLATED_BYTES) throw new Error('配对配置过大');
  const compressed = pako.deflateRaw(json, { level: 9 });
  if (compressed.length + 1 >= json.length) return json;
  const framed = new Uint8Array(compressed.length + 1);
  framed[0] = COMPRESSED;
  framed.set(compressed, 1);
  return framed;
}

function decodePayload(bytes: Uint8Array): Payload {
  if (bytes[0] === COMPRESSED) {
    const stream = new pako.Inflate({ raw: true });
    let size = 0;
    stream.onData = chunk => {
      size += chunk.length;
      if (size > MAX_INFLATED_BYTES) throw new Error('配对配置过大');
      stream.chunks.push(chunk);
    };
    // Pako 1 can accept truncated streams with Z_FINISH. Require an actual end-of-stream.
    if (!stream.push(bytes.subarray(1), false) || stream.err || !stream.ended || stream.strm.avail_in) {
      throw new Error('配对码压缩数据已损坏');
    }
    bytes = stream.result;
  }
  if (bytes[0] !== 0x7b) throw new Error('不支持的配对码格式');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export async function createPairingCode(settings: PairingSettings, args: CreatePairingArgs) {
  const ttlMs = args.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('配对码有效期必须大于 0');
  }
  const now = args.now ?? Date.now();
  const expiresAt = now + ttlMs;
  const names = new Set<string>();
  if (args.includeCloudConfig !== false) {
    CLOUD.forEach(name => names.add(name));
    (await settings.listByPrefix('cloud_sync.')).forEach(row => names.add(row.key));
  }
  if (args.includeSyncPrefs !== false) PREFS.forEach(name => names.add(name));
  const payload: Payload = { version: 1, createdAt: now, expiresAt, settings: {} };
  for (const name of names) {
    const value = name === CLOUD[0] ? await settings.get(name) : await settings.getSecret(name);
    if (value !== null) payload.settings[name] = value;
    else if (PREFS.includes(name)) payload.settings[name] = 'true';
  }
  if (args.includeLlmKeys !== false) {
    await collectLlm(settings, payload.settings);
    await transferVendorSecrets(settings, payload.settings, 'export');
  }
  const included = summary(payload);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const normalizedPin = args.pin.trim();
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(normalizedPin, salt, 'encrypt'), encodePayload(payload)));
  const bytes = new Uint8Array(28 + encrypted.length); bytes.set(salt); bytes.set(iv, 16); bytes.set(encrypted, 28);
  const pairingCode = `${PREFIX}${btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  return { pairingCode, summary: included, expiresAt };
}
export async function applyPairingCode(settings: PairingSettings, args: ApplyPairingArgs) {
  const normalizedCode = args.pairingCode.trim();
  if (!normalizedCode.startsWith(PREFIX)) throw new Error('不支持的配对码格式');
  const normalizedPin = args.pin.trim();
  let payload: Payload;
  try {
    const rawBase64 = normalizedCode
      .slice(PREFIX.length)
      .replace(/[\s\u200B-\u200D\uFEFF]+/g, '')
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .replace(/=+$/, '');
    const paddedBase64 = rawBase64.padEnd(rawBase64.length + ((4 - (rawBase64.length % 4)) % 4), '=');
    const bytes = Uint8Array.from(atob(paddedBase64), ch => ch.charCodeAt(0));
    const decoded = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(16, 28) }, await key(normalizedPin, bytes.slice(0, 16), 'decrypt'), bytes.slice(28));
    payload = decodePayload(new Uint8Array(decoded));
  } catch { throw new Error('PIN 不正确或配对码已损坏'); }
  if (payload.version !== 1 || !payload.settings || typeof payload.settings !== 'object' || Array.isArray(payload.settings)) throw new Error('不支持的配对配置');
  if (payload.expiresAt !== undefined) {
    if (typeof payload.expiresAt !== 'number' || !Number.isFinite(payload.expiresAt)) {
      throw new Error('不支持的配对配置');
    }
    const now = args.now ?? Date.now();
    if (now >= payload.expiresAt) {
      const error = new Error(`[${PAIRING_CODE_EXPIRED_CODE}] 配对码已过期，请在原设备重新生成`) as Error & { code?: string };
      error.code = PAIRING_CODE_EXPIRED_CODE;
      throw error;
    }
  }
  for (const [name, value] of Object.entries(payload.settings)) if (!allowed(name) || typeof value !== 'string') throw new Error('配对配置包含不支持的设置');
  const restored = summary(payload);
  const config = payload.settings[CLOUD[0]];
  const credentials = payload.settings[CLOUD[1]];
  if (credentials !== undefined && config === undefined) throw new Error('配对码中的云凭据缺少对应的云配置');
  await transferVendorSecrets(settings, payload.settings, 'import');
  // Validate and publish the cloud pair before changing other settings. Direct
  // settings adapters used by older clients have no publication service.
  if (config !== undefined) {
    if (settings.publishCloud) await settings.publishCloud(config, credentials);
    else {
      if (credentials !== undefined) await settings.saveSecret(CLOUD[1], credentials);
      await settings.save(CLOUD[0], config);
    }
  }
  for (const [name, value] of Object.entries(payload.settings)) {
    if (name !== CLOUD[0] && name !== CLOUD[1]) await settings.saveSecret(name, value);
  }
  return { summary: restored, expiresAt: payload.expiresAt };
}

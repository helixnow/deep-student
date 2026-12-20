/**
 * 供应商 / 模型条目 / 旧版 ApiConfig 配置存储（移植 `dstu-llm/src/llm_manager/mod.rs`
 * 3552–3708、4094–4175、4575–4790、5650–5756、5756–6440、6681–7010、7881–7946）。
 *
 * 所有持久化键与 Rust 一致：`vendor_configs`、`model_profiles`、`model_assignments`、
 * `api_configs`、`builtin_model_profiles_snapshot`、`hidden_builtin_model_profile_ids`、
 * `builtin_caps_migration_v2`。内置供应商 API Key 走安全存储键 `<vendorId>.api_key`
 * （SiliconFlow 兼容键 `siliconflow.api_key`）。
 */
const randomUUID = () => globalThis.crypto.randomUUID();
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { CryptoService } from '../../../platform/secrets/api.ts';
import { safeParseUrl } from '../../llm-providers/api.ts';
import type {
  ApiConfig, ApiConfig__De, ModelAssignments, ModelAssignments__De,
  ModelProfile, VendorConfig,
} from '../api.ts';
import {
  AUTH_MODE_NONE, isOfficialHostForProvider, normalizeBaseUrlForRegistry,
  normalizeModelProfileProtocolConfig, normalizeVendorProtocolConfig,
  providerSupportsOpenaiResponses, resolvePreferredProtocolForProvider,
  rewriteVendorBaseUrlForProtocol,
} from './protocol.ts';
import { loadAllBuiltins } from './config_builtins.ts';
import { defaultVendorConfig, modelProfileFromDe, apiConfigFromDe, modelAssignmentsFromDe,
  EMPTY_MODEL_ASSIGNMENTS, deserializeVendorConfigs, normalizeProfileRecord, type ApiConfigInput } from './config_values.ts';
import { isMaskedSecret, isSensitiveVendorHeader, apiOriginsMatch, isValidHeaderName,
  isValidHeaderValue, mergeVendorProfile } from './config_resolution.ts';
import { configurationError, databaseError, validationError, messageOf } from './config_errors.ts';
import { ModelProfileStore, stringifyProfileArray } from './config_profiles.ts';
import { resolveCapabilityOverrides, looksLikeImageGenerationModelId } from './capabilities.ts';
import { logInfo, logWarn } from './logging.ts';

export { ConfigError } from './config_errors.ts';

export interface ConfigDeps {
  readonly settings: SettingsStore;
  /** `CryptoService::new(app_data_dir)`，惰性打开并缓存。 */
  openCrypto(): Promise<CryptoService>;
  isEncryptedFormat(value: string): boolean;
  /** The active L01 manager shared with Codex IPC, never a second credential snapshot. */
  hasUsableCodexSession?(): Promise<boolean>;
}

const VENDOR_CONFIGS_KEY = 'vendor_configs';
const MODEL_PROFILES_KEY = 'model_profiles';
const MODEL_ASSIGNMENTS_KEY = 'model_assignments';
const API_CONFIGS_KEY = 'api_configs';
const BUILTIN_VENDORS_SNAPSHOT_KEY = 'builtin_vendors_snapshot';

interface BuiltinVendorSnapshotEntry {
  id: string;
  providerType: string;
  apiProtocol: string | null;
  supportsOpenaiResponses: boolean | null;
  baseUrl: string;
}

const LEGACY_BUILTIN_VENDOR_DEFAULTS: Readonly<Record<string, {
  apiProtocol: string;
  baseUrls: readonly string[];
  supportsOpenaiResponses: boolean;
}>> = {
  'builtin-doubao': {
    apiProtocol: 'openai_chat_completions',
    baseUrls: [
      'https://ark.cn-beijing.volces.com/api/v3',
      'https://ark.cn-shanghai.volces.com/api/v3',
      'https://ark.ap-southeast.bytepluses.com/api/v3',
    ],
    supportsOpenaiResponses: true,
  },
  'builtin-minimax': {
    apiProtocol: 'openai_chat_completions',
    baseUrls: ['https://api.minimax.io/v1', 'https://api.minimaxi.com/v1'],
    supportsOpenaiResponses: false,
  },
  'builtin-zhipu': {
    apiProtocol: 'openai_chat_completions',
    baseUrls: [
      'https://open.bigmodel.cn/api/paas/v4',
      'https://api.z.ai/api/paas/v4',
      'https://open.bigmodel.cn/api/coding/paas/v4',
      'https://api.z.ai/api/coding/paas/v4',
    ],
    supportsOpenaiResponses: false,
  },
  'builtin-moonshot': {
    apiProtocol: 'openai_chat_completions',
    baseUrls: ['https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1'],
    supportsOpenaiResponses: false,
  },
  'builtin-mimo': {
    apiProtocol: 'openai_chat_completions',
    baseUrls: [
      'https://api.xiaomimimo.com/v1',
      'https://token-plan-cn.xiaomimimo.com/v1',
      'https://token-plan-sgp.xiaomimimo.com/v1',
      'https://token-plan-ams.xiaomimimo.com/v1',
    ],
    supportsOpenaiResponses: false,
  },
};

function toBuiltinVendorSnapshot(vendors: readonly VendorConfig[]): BuiltinVendorSnapshotEntry[] {
  return vendors.map((vendor) => ({
    id: vendor.id,
    providerType: vendor.providerType,
    apiProtocol: vendor.apiProtocol,
    supportsOpenaiResponses: vendor.supportsOpenaiResponses,
    baseUrl: vendor.baseUrl,
  }));
}

const DEFAULT_MODEL_ADAPTER = 'general';
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_GEMINI_API_VERSION = 'v1';


export { isMaskedSecret, isSensitiveVendorHeader, apiOriginsMatch,
  mergeVendorProfile, mergeBuiltinProfileUserAware, type ResolvedModelConfig } from './config_resolution.ts';

export { defaultVendorConfig, vendorConfigFromDe, modelProfileFromDe, apiConfigFromDe,
  EMPTY_MODEL_ASSIGNMENTS, modelAssignmentsFromDe, deserializeVendorConfigs,
  normalizeVendorRecord, normalizeProfileRecord } from './config_values.ts';

export { loadBuiltinVendors, loadBuiltinModels, loadAllBuiltins } from './config_builtins.ts';

export class LlmConfigStore {
  private cryptoPromise: Promise<CryptoService> | null = null;

  private readonly profiles: ModelProfileStore;
  private readonly deps: ConfigDeps;

  constructor(deps: ConfigDeps) {
    this.deps = deps;
    this.profiles = new ModelProfileStore(deps.settings, () => this.readUserVendorConfigs());
  }

  private get settings(): SettingsStore {
    return this.deps.settings;
  }

  private getSetting(key: string, failure: string): string | null {
    try {
      return this.settings.get(key);
    } catch (error) {
      throw databaseError(`${failure}: ${messageOf(error)}`);
    }
  }

  private saveSetting(key: string, value: string, failure: string): void {
    try {
      this.settings.save(key, value);
    } catch (error) {
      throw databaseError(`${failure}: ${messageOf(error)}`);
    }
  }

  private async crypto(): Promise<CryptoService> {
    if (this.cryptoPromise === null) this.cryptoPromise = this.deps.openCrypto();
    return this.cryptoPromise;
  }

  async encryptApiKey(apiKey: string): Promise<string> {
    if (this.deps.isEncryptedFormat(apiKey)) return apiKey;
    const crypto = await this.crypto();
    try {
      return crypto.migratePlaintextKey(apiKey);
    } catch (error) {
      throw configurationError(`加密API密钥失败: ${messageOf(error)}`);
    }
  }

  async decryptApiKeyIfNeeded(apiKey: string): Promise<string> {
    if (!this.deps.isEncryptedFormat(apiKey)) return apiKey;
    let data: { ciphertext: string; nonce: string; version: number | null };
    try {
      data = JSON.parse(apiKey) as typeof data;
    } catch (error) {
      throw configurationError(`解析加密数据失败: ${messageOf(error)}`);
    }
    const crypto = await this.crypto();
    try {
      return crypto.decryptApiKey(data);
    } catch (error) {
      throw configurationError(`解密API密钥失败: ${messageOf(error)}`);
    }
  }

  async hasUsableCodexSession(): Promise<boolean> {
    return this.deps.hasUsableCodexSession?.() ?? false;
  }

  // ---------------------------------------------------------------- 供应商

  /** `bootstrap_vendor_model_config` */
  async bootstrapVendorModelConfig(): Promise<void> {
    const vendorExists = this.getSetting(VENDOR_CONFIGS_KEY, '检测供应商配置失败') !== null;
    const profileExists = this.getSetting(MODEL_PROFILES_KEY, '检测模型条目失败') !== null;
    if (vendorExists && profileExists) {
      await this.repairVendorModelProtocolSettings();
      return;
    }

    const legacyRaw =
      this.getSetting(API_CONFIGS_KEY, '获取旧版API配置失败') ?? '[]';
    let legacyConfigs: ApiConfig[] = [];
    if (legacyRaw.trim() !== '' && legacyRaw.trim() !== '[]') {
      let parsed: ApiConfig[] | null = null;
      try {
        parsed = JSON.parse(legacyRaw) as ApiConfig[];
      } catch {
        parsed = null;
      }
      if (parsed !== null && Array.isArray(parsed)) {
        for (const config of parsed) {
          config.apiKey = await this.decryptApiKeyIfNeeded(config.apiKey);
        }
        legacyConfigs = parsed;
      } else {
        legacyConfigs = await this.migrateApiConfigsLegacy(legacyRaw);
      }
    }

    if (legacyConfigs.length === 0) {
      await this.saveVendorModelConfigs([], []);
      this.saveBuiltinVendorsSnapshot(this.loadBuiltinVendorProfiles().vendors);
      return;
    }

    const { vendors, profiles } = await this.flattenApiConfigsToVendorProfiles(legacyConfigs);
    legacyConfigs = [];
    await this.saveVendorModelConfigs(
      vendors.filter((vendor) => !vendor.isBuiltin),
      profiles.filter((profile) => !profile.isBuiltin),
    );
    this.saveBuiltinVendorsSnapshot(this.loadBuiltinVendorProfiles().vendors);
  }

  private readBuiltinVendorsSnapshot(): Map<string, BuiltinVendorSnapshotEntry> | null {
    const raw = this.getSetting(BUILTIN_VENDORS_SNAPSHOT_KEY, '读取内置供应商快照失败');
    if (raw === null || raw.trim() === '') return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return null;
      const map = new Map<string, BuiltinVendorSnapshotEntry>();
      for (const item of parsed) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        if (typeof record.id !== 'string' || typeof record.baseUrl !== 'string') continue;
        map.set(record.id, {
          id: record.id,
          providerType: typeof record.providerType === 'string' ? record.providerType : '',
          apiProtocol: typeof record.apiProtocol === 'string' ? record.apiProtocol : null,
          supportsOpenaiResponses: typeof record.supportsOpenaiResponses === 'boolean'
            ? record.supportsOpenaiResponses : null,
          baseUrl: record.baseUrl,
        });
      }
      return map.size > 0 ? map : null;
    } catch (error) {
      logWarn(`[VendorModel] 内置供应商快照损坏，回退至旧版基线修复: ${messageOf(error)}`);
      return null;
    }
  }

  private saveBuiltinVendorsSnapshot(builtinVendors: readonly VendorConfig[]): void {
    const serialized = JSON.stringify(toBuiltinVendorSnapshot(builtinVendors));
    const current = this.getSetting(BUILTIN_VENDORS_SNAPSHOT_KEY, '读取内置供应商快照失败');
    if (current === serialized) return;
    this.saveSetting(BUILTIN_VENDORS_SNAPSHOT_KEY, serialized, '保存内置供应商快照失败');
  }

  /** `repair_vendor_model_protocol_settings` with safe 3-way built-in vendor migration. */
  async repairVendorModelProtocolSettings(): Promise<void> {
    const rawVendors = this.getSetting(VENDOR_CONFIGS_KEY, '读取供应商配置失败') ?? '[]';
    const rawProfiles = this.getSetting(MODEL_PROFILES_KEY, '读取模型条目失败') ?? '[]';

    let vendors: VendorConfig[];
    let profiles: ModelProfile[];
    try {
      vendors = deserializeVendorConfigs(rawVendors);
    } catch (error) {
      throw configurationError(`解析供应商配置失败: ${messageOf(error)}`);
    }
    try {
      const parsed = JSON.parse(rawProfiles) as unknown;
      if (!Array.isArray(parsed)) throw new TypeError('invalid type: expected a sequence');
      profiles = parsed.map(normalizeProfileRecord);
    } catch (error) {
      throw configurationError(`解析模型条目失败: ${messageOf(error)}`);
    }

    const builtins = this.loadBuiltinVendorProfiles();
    const builtinVendorMap = new Map(builtins.vendors.map((vendor) => [vendor.id, vendor]));
    const previousSnapshot = this.readBuiltinVendorsSnapshot();

    let vendorsChanged = false;
    for (const vendor of vendors) {
      const builtin = builtinVendorMap.get(vendor.id);
      if (builtin !== undefined) {
        if (previousSnapshot !== null) {
          const prev = previousSnapshot.get(vendor.id);
          if (prev !== undefined) {
            const officialHost = isOfficialHostForProvider(vendor.providerType, vendor.baseUrl);
            const prevUrl = normalizeBaseUrlForRegistry(prev.baseUrl);
            const storedUrl = normalizeBaseUrlForRegistry(vendor.baseUrl);
            const builtinUrl = normalizeBaseUrlForRegistry(builtin.baseUrl);
            let protocolMigrated = false;
            if (officialHost && vendor.apiProtocol === prev.apiProtocol && builtin.apiProtocol !== prev.apiProtocol) {
              vendor.apiProtocol = builtin.apiProtocol;
              protocolMigrated = true;
              vendorsChanged = true;
            }
            if (
              officialHost
              && (protocolMigrated || builtin.apiProtocol === prev.apiProtocol)
              && storedUrl === prevUrl
              && builtinUrl !== prevUrl
            ) {
              vendor.baseUrl = builtin.baseUrl;
              vendorsChanged = true;
            } else if (officialHost && protocolMigrated && builtin.apiProtocol !== null) {
              const rewritten = rewriteVendorBaseUrlForProtocol(vendor.providerType, vendor.baseUrl, builtin.apiProtocol);
              if (rewritten !== vendor.baseUrl) {
                vendor.baseUrl = rewritten;
                vendorsChanged = true;
              }
            }
            if (
              officialHost
              && vendor.supportsOpenaiResponses === prev.supportsOpenaiResponses
              && builtin.supportsOpenaiResponses !== prev.supportsOpenaiResponses
            ) {
              vendor.supportsOpenaiResponses = builtin.supportsOpenaiResponses;
              vendorsChanged = true;
            }
          }
        } else {
          const legacy = LEGACY_BUILTIN_VENDOR_DEFAULTS[vendor.id];
          if (legacy !== undefined) {
            const normalizedUrl = normalizeBaseUrlForRegistry(vendor.baseUrl);
            let isLegacyOfficialUrl = legacy.baseUrls.includes(normalizedUrl);
            if (!isLegacyOfficialUrl && vendor.id === 'builtin-doubao' && isOfficialHostForProvider('doubao', vendor.baseUrl)) {
              const parsed = safeParseUrl(vendor.baseUrl);
              const trimmedPath = parsed ? parsed.pathname.replace(/\/+$/, '').toLowerCase() : '';
              if (parsed !== null && (trimmedPath === '' || trimmedPath === '/api/v3')) {
                isLegacyOfficialUrl = true;
              }
            }
            if (!isLegacyOfficialUrl && vendor.id === 'builtin-mimo' && isOfficialHostForProvider('mimo', vendor.baseUrl)) {
              const parsed = safeParseUrl(vendor.baseUrl);
              const trimmedPath = parsed ? parsed.pathname.replace(/\/+$/, '').toLowerCase() : '';
              if (parsed !== null && trimmedPath === '/v1') {
                isLegacyOfficialUrl = true;
              }
            }
            if (isLegacyOfficialUrl && isOfficialHostForProvider(vendor.providerType, vendor.baseUrl)) {
              let legacyProtocolMigrated = false;
              if (
                (vendor.apiProtocol === null || vendor.apiProtocol === legacy.apiProtocol)
                && builtin.apiProtocol !== null
                && builtin.apiProtocol !== legacy.apiProtocol
              ) {
                vendor.apiProtocol = builtin.apiProtocol;
                vendor.baseUrl = rewriteVendorBaseUrlForProtocol(
                  vendor.providerType,
                  vendor.baseUrl,
                  builtin.apiProtocol,
                );
                legacyProtocolMigrated = true;
                vendorsChanged = true;
              }
              if (
                (vendor.supportsOpenaiResponses === legacy.supportsOpenaiResponses
                  && builtin.supportsOpenaiResponses !== legacy.supportsOpenaiResponses)
                || ((legacyProtocolMigrated || vendor.apiProtocol === 'openai_responses')
                  && builtin.apiProtocol === 'openai_responses'
                  && builtin.supportsOpenaiResponses === true
                  && vendor.supportsOpenaiResponses === false)
              ) {
                vendor.supportsOpenaiResponses = builtin.supportsOpenaiResponses;
                vendorsChanged = true;
              }
            }
          }
        }
      }
      vendorsChanged = normalizeVendorProtocolConfig(vendor) || vendorsChanged;
    }
    const vendorMap = new Map(vendors.map((vendor) => [vendor.id, vendor]));
    for (const vendor of builtins.vendors) {
      if (!vendorMap.has(vendor.id)) vendorMap.set(vendor.id, vendor);
    }
    let profilesChanged = false;
    for (const profile of profiles) {
      const vendor = vendorMap.get(profile.vendorId);
      profilesChanged = normalizeModelProfileProtocolConfig(profile, vendor) || profilesChanged;
    }

    if (vendorsChanged) {
      this.saveSetting(VENDOR_CONFIGS_KEY, JSON.stringify(vendors), '保存供应商配置失败');
    }
    if (profilesChanged) {
      this.saveSetting(MODEL_PROFILES_KEY, stringifyProfileArray(profiles), '保存模型条目失败');
    }
    this.saveBuiltinVendorsSnapshot(builtins.vendors);
  }

  private loadBuiltinVendorProfiles(): { vendors: VendorConfig[]; profiles: ModelProfile[] } {
    return loadAllBuiltins([], []);
  }

  async readUserVendorConfigs(): Promise<VendorConfig[]> {
    const raw = this.getSetting(VENDOR_CONFIGS_KEY, '获取供应商配置失败') ?? '[]';
    let vendors: VendorConfig[];
    try {
      vendors = deserializeVendorConfigs(raw);
    } catch (error) {
      throw configurationError(`解析供应商配置失败: ${messageOf(error)}`);
    }

    for (const vendor of vendors) {
      for (const [name, value] of Object.entries(vendor.headers)) {
        if (!isSensitiveVendorHeader(name)) continue;
        try {
          vendor.headers[name] = await this.decryptApiKeyIfNeeded(value);
        } catch (error) {
          logWarn(`供应商 ${vendor.id} 的敏感请求头 ${name} 解密失败，将移除该请求头: ${messageOf(error)}`);
          vendor.headers[name] = '';
        }
      }
      for (const [name, value] of Object.entries(vendor.headers)) {
        if (value === '') delete vendor.headers[name];
      }

      const decryptedKeys: string[] = [];
      for (const key of vendor.apiKeys) {
        try {
          const decrypted = await this.decryptApiKeyIfNeeded(key);
          const trimmed = decrypted.trim();
          if (trimmed !== '') decryptedKeys.push(trimmed);
        } catch (error) {
          logWarn(`供应商 ${vendor.id} 的备用 API 密钥解密失败，已跳过该条目: ${messageOf(error)}`);
        }
      }
      vendor.apiKeys = decryptedKeys;

      try {
        const decrypted = await this.decryptApiKeyIfNeeded(vendor.apiKey);
        const isBuiltinVendor = vendor.isBuiltin || vendor.id.startsWith('builtin-');
        if (isBuiltinVendor && decrypted !== '') {
          try {
            await this.settings.saveSecret(`${vendor.id}.api_key`, decrypted);
            logInfo(`已迁移内置供应商 ${vendor.id} 的 API 密钥到安全存储`);
          } catch (error) {
            logWarn(`迁移内置供应商 ${vendor.id} 的 API 密钥到安全存储失败: ${messageOf(error)}`);
          }
          vendor.apiKey = '';
          vendor.isBuiltin = true;
          continue;
        }
        vendor.apiKey = decrypted;
      } catch (error) {
        logWarn(`供应商 ${vendor.id} 的 API 密钥解密失败，将清空密钥: ${messageOf(error)}`);
        vendor.apiKey = '';
      }
      normalizeVendorProtocolConfig(vendor);
    }
    return vendors;
  }

  private async builtinSecretReader(vendors: readonly VendorConfig[]) {
    const read = (key: string) => this.settings.getSecret(key);
    if (!this.settings.filterSecretCandidates) return read;
    const keys = vendors
      .filter(vendor => vendor.isBuiltin || vendor.id.startsWith('builtin-'))
      .map(vendor => `${vendor.id}.api_key`);
    if (keys.includes('builtin-siliconflow.api_key')) keys.push('siliconflow.api_key');
    try {
      const candidates = await this.settings.filterSecretCandidates(keys);
      return (key: string) => candidates.has(key) ? read(key) : Promise.resolve(null);
    } catch {
      // 无法枚举时仍逐项读取，保留原有错误处理和兼容键回退。
      return read;
    }
  }

  async vendorConfigsForRuntime(): Promise<VendorConfig[]> {
    const vendors = await this.readUserVendorConfigs();
    const builtins = this.loadBuiltinVendorProfiles();
    for (const vendor of builtins.vendors) {
      const existing = vendors.find((item) => item.id === vendor.id);
      if (existing !== undefined) {
        if (vendor.authMode !== null) existing.authMode = vendor.authMode;
        continue;
      }
      vendors.push(vendor);
    }

    const readSecret = await this.builtinSecretReader(vendors);
    for (const vendor of vendors) {
      const isBuiltinVendor = vendor.isBuiltin || vendor.id.startsWith('builtin-');
      if (!isBuiltinVendor) continue;
      const isInvalid =
        vendor.apiKey === '' ||
        vendor.apiKey === '***' ||
        [...vendor.apiKey].every((character) => character === '*');
      if (isInvalid) {
        try {
          const key = await readSecret(`${vendor.id}.api_key`);
          if (key !== null && key !== '') vendor.apiKey = key;
        } catch (error) {
          logWarn(`[VendorModel] 读取内置供应商 ${vendor.id} 安全存储密钥失败: ${messageOf(error)}`);
        }
        if (vendor.id === 'builtin-siliconflow' && vendor.apiKey === '') {
          try {
            const legacy = await readSecret('siliconflow.api_key');
            if (legacy !== null && legacy !== '') vendor.apiKey = legacy;
          } catch (error) {
            logWarn(`[VendorModel] 读取硅基流动兼容密钥失败: ${messageOf(error)}`);
          }
        }
      }
      vendor.isBuiltin = true;
    }
    return vendors;
  }

  async vendorConfigForRuntime(vendorId: string): Promise<VendorConfig> {
    const vendor = (await this.vendorConfigsForRuntime()).find((item) => item.id === vendorId);
    if (vendor === undefined) throw configurationError('供应商不存在或已被删除');
    return vendor;
  }

  async runtimeConfigForVendorModel(vendorId: string, model: string): Promise<ApiConfig | null> {
    const vendor = await this.vendorConfigForRuntime(vendorId).catch(() => null);
    if (vendor === null) return null;
    const profiles = await this.getModelProfiles().catch(() => []);
    const profile = profiles.find((item) => item.vendorId === vendorId && item.model === model);
    if (profile === undefined) return null;
    const codexAuthenticated = await this.hasUsableCodexSession();
    return mergeVendorProfile(vendor, profile, codexAuthenticated, (value) => value).runtime;
  }

  async getVendorConfigs(): Promise<VendorConfig[]> {
    await this.bootstrapVendorModelConfig();
    const vendors = await this.readUserVendorConfigs();
    const builtins = this.loadBuiltinVendorProfiles();
    for (const vendor of builtins.vendors) {
      const existing = vendors.find((item) => item.id === vendor.id);
      if (existing !== undefined) {
        existing.notes = vendor.notes;
        existing.name = vendor.name;
        existing.websiteUrl = vendor.websiteUrl;
        if (vendor.authMode !== null) existing.authMode = vendor.authMode;
        existing.isBuiltin = true;
        continue;
      }
      vendor.apiKey = '';
      vendors.push(vendor);
    }

    const readSecret = await this.builtinSecretReader(vendors);
    for (const vendor of vendors) {
      const isBuiltinVendor = vendor.isBuiltin || vendor.id.startsWith('builtin-');
      let hasApiKey =
        vendor.apiKey.trim() !== '' &&
        vendor.apiKey !== '***' &&
        ![...vendor.apiKey].every((character) => character === '*');
      if (isBuiltinVendor && !hasApiKey) {
        try {
          const key = await readSecret(`${vendor.id}.api_key`);
          if (key !== null && key !== '') hasApiKey = true;
        } catch (error) {
          logWarn(`[VendorModel] 检查内置供应商 ${vendor.id} 安全存储密钥失败: ${messageOf(error)}`);
        }
        if (vendor.id === 'builtin-siliconflow' && !hasApiKey) {
          try {
            const sfKey = await readSecret('siliconflow.api_key');
            if (sfKey !== null && sfKey !== '') hasApiKey = true;
          } catch (error) {
            logWarn(`[VendorModel] 检查硅基流动兼容密钥失败: ${messageOf(error)}`);
          }
        }
      }
      vendor.apiKey = hasApiKey ? '***' : '';
      vendor.apiKeys = vendor.apiKeys.map(() => '***');
      for (const [name, value] of Object.entries(vendor.headers)) {
        if (isSensitiveVendorHeader(name) && value.trim() !== '') vendor.headers[name] = '***';
      }
      if (isBuiltinVendor) vendor.isBuiltin = true;
    }
    return vendors;
  }

  // Credential lookup is asynchronous. Keep a BYOK compare-and-save together
  // with respect to edits from the provider panel and external imports.
  private vendorWrite = Promise.resolve();

  withVendorWrite(write: () => Promise<void>): Promise<void> {
    // The caller gets its own error. Later writes run after either outcome.
    this.vendorWrite = this.vendorWrite.then(write, () => write());
    return this.vendorWrite;
  }

  saveVendorConfigs(configs: readonly VendorConfig[]): Promise<void> {
    return this.withVendorWrite(() => this.writeVendorConfigs(configs));
  }

  private async writeVendorConfigs(configs: readonly VendorConfig[]): Promise<void> {
    const existingVendors = await this.readUserVendorConfigs().catch((): VendorConfig[] => []);
    const builtins = this.loadBuiltinVendorProfiles();
    for (const vendor of builtins.vendors) {
      if (!existingVendors.some((existing) => existing.id === vendor.id)) existingVendors.push(vendor);
    }
    const existingMap = new Map(existingVendors.map((vendor) => [vendor.id, vendor]));

    // 先完成跨配置校验，再触碰任何安全存储。
    for (const cfg of configs) {
      for (const [name, value] of Object.entries(cfg.headers)) {
        if (!isValidHeaderName(name)) throw validationError(`无效的供应商请求头名称: ${name}`);
        if (!isValidHeaderValue(value)) throw validationError('供应商请求头包含无效字符');
      }
      const existing = existingMap.get(cfg.id);
      if (existing === undefined) continue;
      if (apiOriginsMatch(existing.baseUrl, cfg.baseUrl)) continue;
      const usesNoAuth = cfg.authMode?.toLowerCase() === AUTH_MODE_NONE;
      if (!usesNoAuth) {
        if (isMaskedSecret(cfg.apiKey)) {
          throw validationError('修改供应商地址的主机、协议或端口时必须重新输入 API 密钥');
        }
        if (cfg.apiKeys.some((key) => isMaskedSecret(key))) {
          throw validationError('修改供应商地址的主机、协议或端口时必须重新输入备用 API 密钥');
        }
      }
      if (
        Object.entries(cfg.headers).some(
          ([name, value]) => isSensitiveVendorHeader(name) && isMaskedSecret(value),
        )
      ) {
        throw validationError('修改供应商地址的主机、协议或端口时必须重新输入敏感请求头');
      }
    }

    const sanitized: VendorConfig[] = [];
    for (const cfg of configs) {
      const clone: VendorConfig = { ...cfg, headers: { ...cfg.headers }, apiKeys: [...cfg.apiKeys] };
      normalizeVendorProtocolConfig(clone);

      const existing = existingMap.get(cfg.id);
      const originChanged =
        existing !== undefined && !apiOriginsMatch(existing.baseUrl, cfg.baseUrl);
      const usesNoAuth = cfg.authMode?.toLowerCase() === AUTH_MODE_NONE;

      const protectedHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(cfg.headers)) {
        if (!isSensitiveVendorHeader(name)) {
          protectedHeaders[name] = value;
          continue;
        }
        const trimmed = value.trim();
        const keepPlaceholder =
          trimmed === '***' || (trimmed !== '' && [...trimmed].every((character) => character === '*'));
        if (keepPlaceholder && originChanged) {
          throw validationError('修改供应商地址的主机、协议或端口时必须重新输入敏感请求头');
        }
        const effectiveValue = keepPlaceholder ? (existing?.headers[name] ?? '') : trimmed;
        if (effectiveValue !== '') {
          protectedHeaders[name] = await this.encryptApiKey(effectiveValue);
        }
      }
      clone.headers = protectedHeaders;

      if (usesNoAuth) {
        clone.apiKeys = [];
      } else {
        const existingKeys = existing?.apiKeys ?? [];
        const keysToStore: string[] = [];
        for (const [index, submittedRaw] of cfg.apiKeys.entries()) {
          const submitted = submittedRaw.trim();
          if (submitted === '') continue;
          const isPlaceholder = submitted === '***' || [...submitted].every((character) => character === '*');
          if (isPlaceholder) {
            if (originChanged) {
              throw validationError('修改供应商地址的主机、协议或端口时必须重新输入备用 API 密钥');
            }
            const existingKey = existingKeys[index];
            if (existingKey !== undefined) keysToStore.push(existingKey);
          } else {
            keysToStore.push(submitted);
          }
        }
        const encryptedKeys: string[] = [];
        for (const key of keysToStore) encryptedKeys.push(await this.encryptApiKey(key));
        clone.apiKeys = encryptedKeys;
      }

      const trimmed = usesNoAuth ? '' : cfg.apiKey.trim();
      const keepPlaceholder =
        trimmed === '***' || (trimmed !== '' && [...trimmed].every((character) => character === '*'));
      const isBuiltinVendor = cfg.isBuiltin || cfg.id.startsWith('builtin-');

      if (keepPlaceholder && originChanged) {
        throw validationError('修改供应商地址的主机、协议或端口时必须重新输入 API 密钥');
      }

      if (isBuiltinVendor) {
        const secretKey = `${cfg.id}.api_key`;
        if (keepPlaceholder) {
          // 保留安全存储中的值
        } else if (trimmed === '') {
          try {
            await this.settings.deleteSecret(secretKey);
          } catch (error) {
            throw databaseError(
              `Failed to clear builtin vendor API key for ${cfg.id}: ${messageOf(error)}`,
            );
          }
          if (cfg.id === 'builtin-siliconflow') {
            try {
              await this.settings.deleteSecret('siliconflow.api_key');
            } catch (error) {
              throw databaseError(`Failed to clear SiliconFlow compatibility key: ${messageOf(error)}`);
            }
          }
        } else {
          try {
            await this.settings.saveSecret(secretKey, trimmed);
          } catch (error) {
            throw databaseError(`Failed to save builtin vendor API key: ${messageOf(error)}`);
          }
          if (cfg.id === 'builtin-siliconflow') {
            try {
              await this.settings.saveSecret('siliconflow.api_key', trimmed);
            } catch (error) {
              throw databaseError(`Failed to save SiliconFlow compatibility key: ${messageOf(error)}`);
            }
          }
        }
        clone.apiKey = '';
        clone.isBuiltin = true;
      } else {
        const effectiveApiKey = keepPlaceholder
          ? (existingMap.get(cfg.id)?.apiKey ?? '')
          : trimmed;
        clone.apiKey = await this.encryptApiKey(effectiveApiKey);
        clone.isReadOnly = false;
      }
      sanitized.push(clone);
    }

    let json: string;
    try {
      json = JSON.stringify(sanitized);
    } catch (error) {
      throw configurationError(`序列化供应商配置失败: ${messageOf(error)}`);
    }
    this.saveSetting(VENDOR_CONFIGS_KEY, json, '保存供应商配置失败');
  }

  // ---------------------------------------------------------------- 模型条目

  async readUserModelProfiles(): Promise<ModelProfile[]> {
    return this.profiles.read();
  }

  async getModelProfiles(): Promise<ModelProfile[]> {
    await this.bootstrapVendorModelConfig();
    return this.profiles.get();
  }

  async saveModelProfiles(profiles: readonly ModelProfile[]): Promise<void> {
    await this.profiles.write(profiles);
  }

  async saveVendorModelConfigs(
    vendors: readonly VendorConfig[],
    profiles: readonly ModelProfile[],
  ): Promise<void> {
    await this.saveVendorConfigs(vendors);
    await this.saveModelProfiles(profiles);
  }

  // ---------------------------------------------------------------- 旧版 ApiConfig

  async getApiConfigs(): Promise<ApiConfig[]> {
    await this.bootstrapVendorModelConfig();
    const vendors = await this.vendorConfigsForRuntime();
    const profiles = await this.getModelProfiles();
    const vendorMap = new Map(vendors.map((vendor) => [vendor.id, vendor]));
    const codexAuthenticated = await this.hasUsableCodexSession();

    const resolved: ApiConfig[] = [];
    for (const profile of profiles) {
      const vendor = vendorMap.get(profile.vendorId);
      if (vendor === undefined) {
        logWarn(`[VendorModel] 找不到模型条目关联的供应商: ${profile.id}`);
        continue;
      }
      // `vendorConfigsForRuntime` 已解密非内置供应商的主/备用 key 与敏感头；
      // Rust `merge_vendor_profile` 的二次解密对明文是恒等操作。
      resolved.push(mergeVendorProfile(vendor, profile, codexAuthenticated, (value) => value).runtime);
    }
    return resolved;
  }

  /** Rust `LLMManager::candidate_api_keys_for`：主 key + 供应商额外 key（去重）。 */
  async candidateApiKeysFor(config: ApiConfig): Promise<string[]> {
    if ((config.authMode ?? '').toLowerCase() === AUTH_MODE_NONE) return [''];
    const keys = [config.apiKey];
    if (config.vendorId !== null && config.vendorId !== undefined) {
      let vendors: VendorConfig[] = [];
      try {
        vendors = await this.vendorConfigsForRuntime();
      } catch (error) {
        logWarn(`[VendorModel] 读取供应商备用密钥池失败，仅使用主密钥: ${messageOf(error)}`);
      }
      const vendor = vendors.find((item) => item.id === config.vendorId);
      if (vendor !== undefined) {
        for (const raw of vendor.apiKeys) {
          const key = raw.trim();
          if (key !== '' && !keys.includes(key)) keys.push(key);
        }
      }
    }
    return keys;
  }

  async saveApiConfigurations(configs: readonly ApiConfig__De[]): Promise<void> {
    await this.bootstrapVendorModelConfig();
    const plainConfigs: ApiConfig[] = [];
    for (const de of configs) {
      const config = apiConfigFromDe(de);
      if (config.isBuiltin) continue;
      config.apiKey = await this.decryptApiKeyIfNeeded(config.apiKey);
      plainConfigs.push(config);
    }
    const { vendors, profiles } = await this.flattenApiConfigsToVendorProfiles(plainConfigs);
    await this.saveVendorModelConfigs(
      vendors.filter((vendor) => !vendor.isBuiltin),
      profiles.filter((profile) => !profile.isBuiltin),
    );
  }

  private async flattenApiConfigsToVendorProfiles(
    configs: readonly ApiConfig[],
  ): Promise<{ vendors: VendorConfig[]; profiles: ModelProfile[] }> {
    const vendorsMap = new Map<string, VendorConfig>();
    const profiles: ModelProfile[] = [];

    for (const cfg of configs) {
      const providerScope = cfg.providerScope ?? cfg.providerType;
      const capabilityOverrides = resolveCapabilityOverrides(cfg.model, providerScope);
      const key = cfg.vendorId ?? `auto::${cfg.baseUrl.trim()}::${cfg.apiKey.trim()}`;
      let vendorEntry = vendorsMap.get(key);
      if (vendorEntry === undefined) {
        const providerType = cfg.providerType ?? cfg.modelAdapter;
        vendorEntry = {
          id: cfg.vendorId ?? `vendor-${randomUUID()}`,
          name: cfg.vendorName !== null && cfg.vendorName !== '' ? cfg.vendorName : cfg.name,
          providerType,
          authMode: cfg.authMode,
          apiProtocol: cfg.apiProtocol,
          supportsOpenaiResponses: cfg.supportsOpenaiResponses,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          apiKeys: [],
          headers: cfg.headers === null ? {} : { ...cfg.headers },
          rateLimitPerMinute: null,
          defaultTimeoutMs: null,
          notes: null,
          isBuiltin: cfg.isBuiltin,
          isReadOnly: cfg.isReadOnly,
          sortOrder: null,
          maxTokensLimit: cfg.maxTokensLimit,
          websiteUrl: null,
          ...(cfg.enablePromptCacheKey !== undefined ? { enablePromptCacheKey: cfg.enablePromptCacheKey } : {}),
        };
        vendorsMap.set(key, vendorEntry);
      }

      profiles.push({
        id: cfg.id,
        vendorId: vendorEntry.id,
        label: cfg.name,
        model: cfg.model,
        providerScope,
        apiProtocol: cfg.apiProtocol,
        modelAdapter: cfg.modelAdapter,
        isMultimodal: cfg.isMultimodal || capabilityOverrides.isMultimodal,
        isReasoning: cfg.isReasoning,
        isEmbedding: cfg.isEmbedding,
        isReranker: cfg.isReranker,
        isImageGeneration:
          cfg.isImageGeneration || looksLikeImageGenerationModelId(cfg.model),
        supportsTools: cfg.supportsTools || capabilityOverrides.supportsTools,
        supportsReasoning:
          cfg.supportsReasoning || cfg.isReasoning || capabilityOverrides.supportsReasoning,
        status: cfg.enabled ? 'enabled' : 'disabled',
        enabled: cfg.enabled,
        maxOutputTokens: cfg.maxOutputTokens,
        temperature: cfg.temperature,
        reasoningEffort: cfg.reasoningEffort,
        reasoningMode: cfg.reasoningMode,
        thinkingEnabled: cfg.thinkingEnabled,
        thinkingBudget: cfg.thinkingBudget,
        includeThoughts: cfg.includeThoughts,
        enableThinking: cfg.enableThinking,
        minP: cfg.minP,
        topK: cfg.topK,
        geminiApiVersion: cfg.geminiApiVersion,
        isBuiltin: cfg.isBuiltin,
        isFavorite: cfg.isFavorite,
        maxTokensLimit: cfg.maxTokensLimit,
        contextWindow: cfg.contextWindow ?? capabilityOverrides.contextWindow,
        repetitionPenalty: cfg.repetitionPenalty,
        reasoningSplit: cfg.reasoningSplit,
        effort: cfg.effort,
        verbosity: cfg.verbosity,
        extraBody: cfg.extraBody,
      });
    }

    return { vendors: [...vendorsMap.values()], profiles };
  }

  private async migrateApiConfigsLegacy(oldConfigRaw: string): Promise<ApiConfig[]> {
    const migrateOne = (old: Record<string, unknown>, includeReasoning: boolean): ApiConfig => {
      const baseUrl = String(old['base_url'] ?? '');
      return {
        id: String(old['id'] ?? ''),
        name: String(old['name'] ?? ''),
        vendorId: null,
        vendorName: null,
        providerType: null,
        providerScope: null,
        authMode: null,
        apiProtocol: resolvePreferredProtocolForProvider(
          null,
          DEFAULT_MODEL_ADAPTER,
          baseUrl,
          null,
        ),
        supportsOpenaiResponses: providerSupportsOpenaiResponses(null, baseUrl, null),
        apiKey: String(old['api_key'] ?? ''),
        baseUrl,
        model: String(old['model'] ?? ''),
        isMultimodal: old['is_multimodal'] === true,
        isReasoning: includeReasoning && old['is_reasoning'] === true,
        isEmbedding: false,
        isReranker: false,
        isImageGeneration: false,
        enabled: old['enabled'] === true,
        modelAdapter: DEFAULT_MODEL_ADAPTER,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        temperature: DEFAULT_TEMPERATURE,
        supportsTools: false,
        geminiApiVersion: DEFAULT_GEMINI_API_VERSION,
        isBuiltin: false,
        isReadOnly: false,
        reasoningEffort: null,
        reasoningMode: null,
        thinkingEnabled: false,
        thinkingBudget: null,
        includeThoughts: false,
        minP: null,
        topK: null,
        enableThinking: null,
        supportsReasoning: includeReasoning && old['is_reasoning'] === true,
        headers: null,
        topPOverride: null,
        frequencyPenaltyOverride: null,
        presencePenaltyOverride: null,
        repetitionPenalty: null,
        reasoningSplit: null,
        effort: null,
        verbosity: null,
        isFavorite: false,
        maxTokensLimit: null,
        contextWindow: null,
        extraBody: null,
        resolvedAdapterId: null,
      };
    };

    let parsed: unknown;
    try {
      parsed = JSON.parse(oldConfigRaw);
    } catch (error) {
      throw configurationError(`解析旧版API配置失败: ${messageOf(error)}`);
    }
    if (!Array.isArray(parsed)) {
      throw configurationError('解析旧版API配置失败: invalid type: expected a sequence');
    }
    // V2 比 V1 多 `is_reasoning`；serde 把缺失字段视为类型错误。
    const isV2 = parsed.every(
      (item) => item !== null && typeof item === 'object' && 'is_reasoning' in item,
    );
    return parsed.map((item) => migrateOne(item as Record<string, unknown>, isV2));
  }

  // ---------------------------------------------------------------- 模型分配

  async getModelAssignments(): Promise<ModelAssignments> {
    const raw =
      this.getSetting(MODEL_ASSIGNMENTS_KEY, '获取模型分配配置失败') ??
      '{"model2_config_id": null, "review_analysis_model_config_id": null, "anki_card_model_config_id": null, "qbank_ai_grading_model_config_id": null}';
    try {
      const parsed: unknown = JSON.parse(raw);
      return modelAssignmentsFromDe(parsed);
    } catch (error) {
      throw configurationError(`解析模型分配配置失败: ${messageOf(error)}`);
    }
  }

  async saveModelAssignments(assignments: ModelAssignments__De): Promise<void> {
    const normalized = modelAssignmentsFromDe(assignments);
    let json: string;
    try {
      json = JSON.stringify(normalized);
    } catch (error) {
      throw configurationError(`序列化模型分配配置失败: ${messageOf(error)}`);
    }
    this.saveSetting(MODEL_ASSIGNMENTS_KEY, json, '保存模型分配配置失败');
  }
}

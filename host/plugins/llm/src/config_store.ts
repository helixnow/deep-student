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
import { AUXILIARY_MODEL_KEY, parseAuxiliaryPolicy, type AuxiliaryPolicy } from './auxiliary_model.ts';
import type { ByokResumeVendor } from '../../../../contracts/ipc/generated/L02-llm-manager.ts';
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
  EMPTY_MODEL_ASSIGNMENTS, deserializeVendorConfigs, normalizeVendorRecord, normalizeProfileRecord } from './config_values.ts';
import { isMaskedSecret, isSensitiveVendorHeader, apiOriginsMatch, isValidHeaderName,
  isValidHeaderValue, mergeVendorProfile } from './config_resolution.ts';
import { editConflict, mergeFields, mergeRows } from './config_edits.ts';
import { ConfigError, configurationError, databaseError, validationError, messageOf } from './config_errors.ts';
import { ModelProfileStore, sanitizeAndDedupeModelProfiles, stringifyProfileArray } from './config_profiles.ts';
import { resolveCapabilityOverrides, looksLikeImageGenerationModelId } from './capabilities.ts';
import { logInfo, logWarn } from './logging.ts';

export { ConfigError } from './config_errors.ts';

export interface ConfigDeps {
  readonly settings: SettingsStore;
  saveTogether?: (rows: readonly [string, string][]) => void;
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

function isProfileEnabled(profile: ModelProfile): boolean {
  return profile.enabled && profile.status.toLowerCase() !== 'disabled';
}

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
    this.profiles = new ModelProfileStore(deps.settings, () => this.readStoredVendors(), deps.saveTogether);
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
    if (this.cryptoPromise === null) {
      this.cryptoPromise = this.deps.openCrypto().catch(error => {
        this.cryptoPromise = null;
        throw error;
      });
    }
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
  bootstrapVendorModelConfig(): Promise<void> {
    return this.withVendorWrite(() => this.initializeCatalog());
  }

  private async initializeCatalog(): Promise<void> {
    const vendorExists = this.getSetting(VENDOR_CONFIGS_KEY, '检测供应商配置失败') !== null;
    const profileExists = this.getSetting(MODEL_PROFILES_KEY, '检测模型条目失败') !== null;
    if (vendorExists && profileExists) {
      await this.repairVendorModelProtocolSettings();
      return;
    }

    const legacyRaw =
      this.getSetting(API_CONFIGS_KEY, '获取旧版API配置失败') ?? '[]';
    const legacyConfigs = await this.migrateApiConfigsLegacy(legacyRaw.trim() || '[]');

    // A previous two-step migration may already have committed the generated
    // vendor IDs. Recover only an unambiguous match to the same account.
    if (vendorExists && legacyConfigs.some(cfg => !cfg.isBuiltin && cfg.vendorId === null)) {
      const existing = await this.readUserVendorConfigs(true);
      for (const config of legacyConfigs) {
        if (config.isBuiltin || config.vendorId !== null) continue;
        const matches = existing.filter(v => !v.isBuiltin && v.baseUrl.trim() === config.baseUrl.trim()
          && v.apiKey.trim() === config.apiKey.trim());
        if (matches.length !== 1) throw configurationError('无法确认旧版模型关联的供应商');
        config.vendorId = matches[0]!.id;
      }
    }

    // Flat configurations may have no vendor ID. Commit the generated IDs
    // together, so retrying after a failed write cannot orphan their models.
    const { vendors, profiles } = await this.flattenApiConfigsToVendorProfiles(legacyConfigs);
    try {
      // A malformed optional field must not make the new tables unreadable.
      vendors.forEach(normalizeVendorRecord);
      profiles.forEach(normalizeProfileRecord);
    } catch {
      throw configurationError('解析旧版API配置失败');
    }
    const userProfiles = profiles.filter(profile => !profile.isBuiltin);
    if (!vendorExists) {
      await this.writeVendorConfigs(vendors.filter(vendor => !vendor.isBuiltin), undefined,
        { initialProfiles: profileExists ? undefined : userProfiles });
    } else {
      await this.profiles.write(userProfiles);
    }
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

  private readStoredVendors(): VendorConfig[] {
    const raw = this.getSetting(VENDOR_CONFIGS_KEY, '获取供应商配置失败') ?? '[]';
    try {
      return deserializeVendorConfigs(raw);
    } catch (error) {
      throw configurationError(`解析供应商配置失败: ${messageOf(error)}`);
    }
  }

  async readUserVendorConfigs(strict = false): Promise<VendorConfig[]> {
    const vendors = this.readStoredVendors();
    for (const vendor of vendors) {
      for (const [name, value] of Object.entries(vendor.headers)) {
        if (!isSensitiveVendorHeader(name)) continue;
        try {
          vendor.headers[name] = await this.decryptApiKeyIfNeeded(value);
        } catch (error) {
          if (strict) throw configurationError('读取供应商凭据失败，请重试');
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
          if (strict) throw configurationError('读取供应商凭据失败，请重试');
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
            if (strict) throw configurationError('读取供应商凭据失败，请重试');
            logWarn(`迁移内置供应商 ${vendor.id} 的 API 密钥到安全存储失败: ${messageOf(error)}`);
          }
          vendor.apiKey = '';
          vendor.isBuiltin = true;
          continue;
        }
        vendor.apiKey = decrypted;
      } catch (error) {
        if (strict) throw configurationError('读取供应商凭据失败，请重试');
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

  getVendorConfigs(): Promise<VendorConfig[]> {
    return this.withVendorWrite(async () => {
      await this.initializeCatalog();
      return this.maskVendors(await this.readUserVendorConfigs());
    });
  }

  private async maskVendors(vendors: VendorConfig[], strict = false): Promise<VendorConfig[]> {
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
          if (strict) throw configurationError('读取供应商凭据失败，请重试');
          logWarn(`[VendorModel] 检查内置供应商 ${vendor.id} 安全存储密钥失败: ${messageOf(error)}`);
        }
        if (vendor.id === 'builtin-siliconflow' && !hasApiKey) {
          try {
            const sfKey = await readSecret('siliconflow.api_key');
            if (sfKey !== null && sfKey !== '') hasApiKey = true;
          } catch (error) {
            if (strict) throw configurationError('读取供应商凭据失败，请重试');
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

  // Reads can bootstrap or migrate the catalog. Keep those writes, BYOK
  // verification and a settings edit's read/merge/write on the same queue.
  private vendorWrite = Promise.resolve();

  withVendorWrite<T>(write: () => Promise<T>): Promise<T> {
    const request = this.vendorWrite.then(write);
    this.vendorWrite = request.then(() => undefined, () => undefined);
    return request;
  }

  private async verifyResumeVendor(expected: ByokResumeVendor): Promise<void> {
    const current = (await this.vendorConfigsForRuntime()).find(v => v.id === expected.id);
    if (!current?.apiKey || current.apiKey !== expected.apiKey ||
        current.baseUrl !== expected.baseUrl || current.authMode === 'openai_codex_oauth') {
      throw new ConfigError('conflict', 'Provider changed during setup');
    }
  }

  saveVendorConfigs(configs: readonly VendorConfig[], base?: readonly VendorConfig[]): Promise<void> {
    return this.withVendorWrite(() => this.writeVendorConfigs(configs, base));
  }

  private async writeVendorConfigs(
    configs: readonly VendorConfig[], base?: readonly VendorConfig[],
    { initialProfiles, fromFlat }: { initialProfiles?: readonly ModelProfile[]; fromFlat?: boolean } = {},
  ): Promise<void> {
    const existingVendors = await this.readUserVendorConfigs(true);
    const existingMap = new Map(existingVendors.map(vendor => [vendor.id, vendor]));
    for (const vendor of this.loadBuiltinVendorProfiles().vendors) {
      if (!existingMap.has(vendor.id)) existingMap.set(vendor.id, vendor);
    }

    const unchanged = new Map<VendorConfig, VendorConfig | undefined>();
    if (base) {
      const stored = new Map(this.readStoredVendors().map(vendor => [vendor.id, vendor]));
      const current = await this.maskVendors(existingVendors.map(v => ({ ...v, headers: { ...v.headers } })), true);
      for (const vendor of current) unchanged.set(vendor, stored.get(vendor.id));
      configs = mergeRows(base, configs, current);
      const before = new Map(base.map(v => [v.id, v]));
      for (const cfg of configs) {
        const original = before.get(cfg.id);
        const latest = existingMap.get(cfg.id);
        if (unchanged.has(cfg) || !original || !latest) continue;
        // Never apply a credential typed for a different connection.
        if (original.baseUrl !== latest.baseUrl && !apiOriginsMatch(original.baseUrl, latest.baseUrl)) {
          throw editConflict();
        }
      }
    }

    // 先完成跨配置校验，再触碰任何安全存储。
    for (const cfg of configs) {
      if (unchanged.has(cfg)) continue;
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
    const secrets = new Map<string, string | null>();
    for (const cfg of configs) {
      // Do not re-encrypt, clear or migrate untouched rows on a window edit.
      if (unchanged.has(cfg)) {
        const stored = unchanged.get(cfg);
        if (stored) sanitized.push(stored);
        continue;
      }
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
        // The flat API has no backup-key field. Returning the masked primary
        // key keeps the same account, including its existing backup keys.
        const submittedKeys = fromFlat && isMaskedSecret(cfg.apiKey)
          ? existingKeys.map(() => '***') : cfg.apiKeys;
        for (const [index, submittedRaw] of submittedKeys.entries()) {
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
        if (!keepPlaceholder) {
          secrets.set(`${cfg.id}.api_key`, trimmed || null);
          if (cfg.id === 'builtin-siliconflow') secrets.set('siliconflow.api_key', trimmed || null);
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
    const rows: [string, string][] = [[VENDOR_CONFIGS_KEY, json]];
    if (initialProfiles) {
      const vendors = new Map(configs.map(v => [v.id, v]));
      const profiles = sanitizeAndDedupeModelProfiles(initialProfiles);
      for (const profile of profiles) normalizeModelProfileProtocolConfig(profile, vendors.get(profile.vendorId));
      rows.push([MODEL_PROFILES_KEY, stringifyProfileArray(profiles)]);
    }
    if (base) {
      // Delete only accounts removed by this edit; a legacy full replacement
      // still controls its profile list separately (imports, restore defaults).
      const retained = new Set(configs.map(v => v.id));
      const removed = new Set(base.filter(v => !v.isBuiltin && !v.id.startsWith('builtin-')
        && existingMap.has(v.id) && !retained.has(v.id)).map(v => v.id));
      if (removed.size) {
        const profiles = await this.profiles.read();
        const deleted = new Set(profiles.filter(p => removed.has(p.vendorId)).map(p => p.id));
        if (deleted.size) {
          rows.push([MODEL_PROFILES_KEY, stringifyProfileArray(profiles.filter(p => !removed.has(p.vendorId)))]);
          const assignments = await this.clearedAssignments(deleted);
          if (assignments) rows.push(assignments);
        }
      }
    }

    // Secure storage cannot join the SQLite transaction. Stage changes until
    // validation succeeds and restore previous values on a failed commit.
    const previous = new Map<string, string | null>();
    const setSecret = async (key: string, value: string | null) => {
      if (value === null) await this.settings.deleteSecret(key);
      else await this.settings.saveSecret(key, value);
    };
    try {
      for (const [key, value] of secrets) {
        previous.set(key, await this.settings.getSecret(key));
        await setSecret(key, value);
      }
      if (rows.length > 1 && this.deps.saveTogether) this.deps.saveTogether(rows);
      else for (const [key, value] of rows) this.settings.save(key, value);
    } catch {
      let restored = true;
      for (const [key, value] of previous) {
        try { await setSecret(key, value); }
        catch { restored = false; }
      }
      throw databaseError(restored ? '保存供应商配置失败' : '保存供应商配置失败，无法完整恢复凭据，请检查供应商配置');
    }
  }

  private async clearedAssignments(deleted: Set<string>): Promise<[string, string] | undefined> {
    const assignments = await this.getModelAssignments();
    let changed = false;
    for (const key of Object.keys(assignments) as (keyof ModelAssignments)[]) {
      const id = assignments[key];
      if (key !== 'translation_display_mode' && id && deleted.has(id)) {
        assignments[key] = null;
        changed = true;
      }
    }
    return changed ? [MODEL_ASSIGNMENTS_KEY, JSON.stringify(assignments)] : undefined;
  }

  // ---------------------------------------------------------------- 模型条目

  async readUserModelProfiles(): Promise<ModelProfile[]> {
    return this.profiles.read();
  }

  getModelProfiles(): Promise<ModelProfile[]> {
    return this.withVendorWrite(async () => {
      await this.initializeCatalog();
      return this.profiles.get();
    });
  }

  saveModelProfiles(
    profiles: readonly ModelProfile[], base?: readonly ModelProfile[], resumeVendor?: ByokResumeVendor,
  ): Promise<void> {
    return this.withVendorWrite(async () => {
      if (resumeVendor) await this.verifyResumeVendor(resumeVendor);
      if (!base) return this.profiles.write(profiles);
      const current = await this.profiles.get();
      const next = mergeRows(base, profiles, current);
      const existing = new Set(current);
      const vendors = new Set([...this.readStoredVendors(), ...this.loadBuiltinVendorProfiles().vendors].map(v => v.id));
      if (next.some(p => !existing.has(p) && !vendors.has(p.vendorId))) throw editConflict();
      const retained = new Map(next.map(p => [p.id, p]));
      const removed = new Set<string>();
      for (const profile of current) {
        const after = retained.get(profile.id);
        if (!after || (isProfileEnabled(profile) && !isProfileEnabled(after))) removed.add(profile.id);
      }
      await this.profiles.write(next, removed.size ? await this.clearedAssignments(removed) : undefined);
    });
  }

  saveVendorModelConfigs(
    vendors: readonly VendorConfig[],
    profiles: readonly ModelProfile[],
  ): Promise<void> {
    return this.withVendorWrite(async () => {
      await this.writeVendorConfigs(vendors);
      await this.profiles.write(profiles);
    });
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
    await this.withVendorWrite(async () => {
      await this.writeVendorConfigs(vendors, undefined, { fromFlat: true });
      await this.profiles.write(profiles);
    });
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(oldConfigRaw);
    } catch {
      throw configurationError('解析旧版API配置失败');
    }
    if (!Array.isArray(parsed)) throw configurationError('解析旧版API配置失败: invalid type: expected a sequence');

    const result: ApiConfig[] = [];
    for (const item of parsed) {
      // A JSON array can contain either generation of the old flat format.
      // Decode each row before generating IDs or writing either new table.
      const baseUrl = item?.baseUrl ?? item?.base_url;
      const apiKey = item?.apiKey ?? item?.api_key;
      if (typeof item?.id !== 'string' || typeof item.name !== 'string' || typeof item.model !== 'string'
        || typeof baseUrl !== 'string' || typeof apiKey !== 'string') {
        throw configurationError('解析旧版API配置失败: 缺少模型或服务商字段');
      }
      const legacy = item.baseUrl === undefined;
      const config = apiConfigFromDe({
        ...item,
        baseUrl, apiKey: await this.decryptApiKeyIfNeeded(apiKey),
        isMultimodal: item.isMultimodal ?? item.is_multimodal ?? false,
        isReasoning: item.isReasoning ?? item.is_reasoning ?? false,
        isEmbedding: item.isEmbedding ?? false,
        isReranker: item.isReranker ?? false,
        enabled: item.enabled ?? false,
        ...(legacy && {
          apiProtocol: resolvePreferredProtocolForProvider(null, DEFAULT_MODEL_ADAPTER, baseUrl, null),
          supportsOpenaiResponses: providerSupportsOpenaiResponses(null, baseUrl, null),
        }),
      });
      result.push(config);
    }
    return result;
  }

  // ---------------------------------------------------------------- 模型分配

  getAuxiliaryPolicy(): AuxiliaryPolicy {
    return parseAuxiliaryPolicy(this.getSetting(AUXILIARY_MODEL_KEY, '读取辅助模型配置失败'));
  }

  saveAuxiliaryPolicy(policy: AuxiliaryPolicy): void {
    const checked = parseAuxiliaryPolicy(JSON.stringify(policy));
    this.saveSetting(AUXILIARY_MODEL_KEY, JSON.stringify(checked), '保存辅助模型配置失败');
  }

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

  saveModelAssignments(
    assignments: ModelAssignments__De, base?: ModelAssignments__De, resumeVendor?: ByokResumeVendor,
  ): Promise<void> {
    return this.withVendorWrite(async () => {
      if (resumeVendor) await this.verifyResumeVendor(resumeVendor);
      const normalized = modelAssignmentsFromDe(assignments);
      let next = normalized;
      if (base) {
        const current = await this.getModelAssignments();
        next = mergeFields(modelAssignmentsFromDe(base), normalized, current);
        // A picker can validate a model just before another window removes
        // or disables it. Check only new references, not legacy dangling IDs.
        const selected = new Set<string>();
        for (const key of Object.keys(next) as (keyof ModelAssignments)[]) {
          const id = next[key];
          if (key !== 'translation_display_mode' && id && id !== current[key]) selected.add(id);
        }
        if (selected.size) {
          for (const profile of await this.profiles.get()) {
            if (isProfileEnabled(profile)) selected.delete(profile.id);
          }
          if (selected.size) throw editConflict();
        }
      }
      this.saveSetting(MODEL_ASSIGNMENTS_KEY, JSON.stringify(next), '保存模型分配配置失败');
    });
  }
}

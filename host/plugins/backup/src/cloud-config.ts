/**
 * `dstu-sync/src/cloud_config_commands.rs` + `cloud_credentials.rs`：
 * 非敏感云配置 SSOT、草稿试连与凭据自取（hydrate）。配置形状与校验见 `cloud-config-model.ts`。
 *
 * 非敏感字段只信任后端 SSOT；IPC 传入的 secret 一律丢弃，再由安全存储覆盖。
 * 明文公网传输只允许来自已持久化的 `allow_insecure` 决策。
 */

import type { Context } from '@deepseek-ai/cordis';
import {
  DESKTOP_CAPABILITIES, validateConfig, cloudTargetLocation, configRoot, providerKey, CloudTargetChangedError, CloudConfigAccessError,
  type PlatformStorageCapabilities, type RuntimeCloudStorageConfig, type SyncProviderService,
} from '../../sync-providers/api.ts';
import { CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_CODE, SecureStoreError } from '../../../platform/secrets/errors.ts';
import type { CloudStorageCredentials, SecretsService } from '../../../platform/secrets/api.ts';

import type { CloudConfigService, CloudConfigPublishArgs } from '../../../platform/errors/cloud-config-api.ts';
import type {
  CloudConfigExpectation, CloudConfigPublishResponse, CloudConfigSsotResponse,
} from '../../../../contracts/ipc/generated/F4-security.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { utf8ByteLength } from '../../../platform/util/portable.ts';
import { CommandError } from '../../../kernel/api.ts';
import { CLOUD_CONFIG_SSOT_SETTING_KEY, CLOUD_CREDENTIAL_KEYS } from './portable-settings.ts';
import {
  CLOUD_CONFIG_INVALID_CODE, CloudConfigSsotError, applyCloudCredentials, applyDraftCredentials, intoRuntimeConfig,
  invalid, parseConfigObject, parseSafeCloudStorageConfig, providerName, replaceWithPersistedCloudConfig,
  serializableConfig, serializeSafeCloudStorageConfig, trim, validateAndNormalize, type SafeCloudStorageConfig,
} from './cloud-config-model.ts';

export {
  CLOUD_CONFIG_INVALID_CODE, CloudConfigSsotError, applyCloudCredentials, applyDraftCredentials, intoRuntimeConfig,
  parseSafeCloudStorageConfig, providerName, replaceWithPersistedCloudConfig, serializeSafeCloudStorageConfig,
  validateAndNormalize,
  type SafeCloudStorageConfig, type SafeFtpConfig, type SafeS3Config, type SafeWebDavConfig,
} from './cloud-config-model.ts';

export { CLOUD_CONFIG_SSOT_SETTING_KEY };
export const CLOUD_CONNECTION_CHECK_FAILED_CODE = 'E_CLOUD_CONNECTION_CHECK_FAILED';
export const CLOUD_CONFIG_NOT_CONFIGURED_CODE = 'E_CLOUD_CONFIG_NOT_CONFIGURED';
export const CLOUD_CONFIG_STORAGE_CODE = 'E_CLOUD_CONFIG_STORAGE';
export const CLOUD_CREDENTIALS_UNAVAILABLE_CODE = 'E_CLOUD_CREDENTIALS_UNAVAILABLE';
export const CLOUD_CREDENTIAL_TARGET_CHANGED_CODE = 'E_CLOUD_CREDENTIAL_TARGET_CHANGED';

const MAX_STORED_CONFIG_BYTES = 16 * 1_024;

export const CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_MESSAGE =
  `[${CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_CODE}] 云端端到端加密密码至少需要 8 个字符（不能为空白）`;

export interface CloudConfigDraftTestResponse {
  ok: true;
  generation: number;
}

export interface CloudConfigSettingsStore {
  get(key: string): string | null;
  save(key: string, value: string): void;
}

function storage(detail: string): CloudConfigSsotError {
  return new CloudConfigSsotError(
    CLOUD_CONFIG_STORAGE_CODE,
    `cloud configuration storage failed: ${detail}`,
  );
}

function credentialsUnavailable(detail: string): CloudConfigSsotError {
  return new CloudConfigSsotError(
    CLOUD_CREDENTIALS_UNAVAILABLE_CODE,
    `cloud credentials are unavailable or incomplete: ${detail}`,
  );
}

export function saveCloudConfigSsot(
  settings: CloudConfigSettingsStore,
  config: SafeCloudStorageConfig,
  capabilities: PlatformStorageCapabilities = DESKTOP_CAPABILITIES,
): SafeCloudStorageConfig {
  const normalized = validateAndNormalize(config, capabilities);
  const encoded = serializeSafeCloudStorageConfig(normalized);
  if (utf8ByteLength(encoded) > MAX_STORED_CONFIG_BYTES) {
    throw invalid('serialized configuration is too large');
  }
  try {
    settings.save(CLOUD_CONFIG_SSOT_SETTING_KEY, encoded);
  } catch (error) {
    throw storage(error instanceof Error ? error.message : String(error));
  }
  return normalized;
}

export function loadCloudConfigSsot(
  settings: CloudConfigSettingsStore,
  capabilities: PlatformStorageCapabilities = DESKTOP_CAPABILITIES,
): SafeCloudStorageConfig {
  let encoded: string | null;
  try {
    encoded = settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
  } catch (error) {
    throw storage(error instanceof Error ? error.message : String(error));
  }
  if (encoded === null) {
    throw new CloudConfigSsotError(
      CLOUD_CONFIG_NOT_CONFIGURED_CODE,
      'cloud sync is not configured in the backend SSOT',
    );
  }
  if (utf8ByteLength(encoded) > MAX_STORED_CONFIG_BYTES) {
    throw invalid('stored configuration is too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw invalid('stored configuration is malformed');
  }
  let config: SafeCloudStorageConfig;
  try {
    config = parseConfigObject(parsed);
  } catch {
    throw invalid('stored configuration is malformed');
  }
  return validateAndNormalize(config, capabilities);
}

export interface HydrateDeps {
  readonly capabilities?: PlatformStorageCapabilities;
  readonly settings: CloudConfigSettingsStore | null;
  readonly secrets: SecretsService | null;
  readonly dataDir: string;
  readonly warn: (message: string) => void;
}

/** `hydrate_cloud_config`：非敏感形状来自 SSOT，secret 来自安全存储。 */
export async function hydrateCloudConfig(
  config: RuntimeCloudStorageConfig,
  deps: HydrateDeps,
): Promise<void> {
  let persisted: SafeCloudStorageConfig | null = null;
  if (deps.settings !== null) {
    try {
      persisted = loadCloudConfigSsot(deps.settings, deps.capabilities);
    } catch (error) {
      if (!(error instanceof CloudConfigSsotError && error.code === CLOUD_CONFIG_NOT_CONFIGURED_CODE)) {
        deps.warn(`读取后端云配置 SSOT 失败（清空 IPC 配置并 fail-closed）: ${messageOf(error)}`);
      }
    }
  }
  replaceWithPersistedCloudConfig(config, persisted);
  await applyStoredCloudCredentials(config, deps);
}

/** Legacy commands can request the current target without specifying one.
 * If a page did supply a location, never silently redirect that operation. */
export async function hydrateCloudCommand(config: RuntimeCloudStorageConfig, deps: HydrateDeps): Promise<void> {
  const location = config.webdav || config.s3 || config.ftp ? cloudTargetLocation(config) : null;
  const root = config.root == null ? null : configRoot(config);
  const provider = config.provider == null ? null : providerKey(config.provider);
  await hydrateCloudConfig(config, deps);
  if ((location !== null && location !== cloudTargetLocation(config))
    || (root !== null && root !== configRoot(config)) || (provider !== null && provider !== providerKey(config.provider))) {
    throw new CloudTargetChangedError();
  }
}

// Sync IPC commands reject with strings, whereas the credential service
// returns a structured command error. Preserve the code in either transport.
export async function hydratePublishedCloudCommand(
  ctx: Context, config: RuntimeCloudStorageConfig, deps: HydrateDeps, expectedGeneration?: bigint,
): Promise<void> {
  try {
    await ctx.cloudConfig.readPublished(async () => {
      if (expectedGeneration !== undefined
        && expectedGeneration !== await deps.secrets?.openStore(deps.dataDir).cloudCredentialsActiveGeneration()) {
        throw new CloudTargetChangedError();
      }
      await hydrateCloudCommand(config, deps);
    });
  } catch (error) {
    if (error instanceof CommandError && typeof error.value === 'object' && error.value
      && 'code' in error.value && typeof error.value.code === 'string') {
      throw new CloudConfigAccessError(error.value.code, error.message);
    }
    throw error;
  }
}

/** The caller holds the restore permit. Settle any interrupted local credential
 * publication before copying device settings. A local restore needs no account
 * or network access. Recovery-only workers may not load account services. */
export async function assertCloudRestoreTarget(ctx: Context, expected?: RuntimeCloudStorageConfig | null): Promise<void> {
  const service = ctx.reflect.get('cloudConfig', false) as CloudConfigService | undefined;
  if (!service) {
    if (expected) throw new CloudTargetChangedError();
    return;
  }
  await service.readPublished(async () => {
    if (!expected) return;
    // Mobile storage starts before settings and cannot inject it at startup.
    // Resolve the same settings service used by the cloud plugin once running.
    const settings = ctx.reflect.get('settings', false) as CloudConfigSettingsStore | undefined;
    if (!settings) throw new CloudTargetChangedError();
    const current = loadCloudConfigSsot(settings);
    if (cloudTargetLocation(expected) !== cloudTargetLocation(intoRuntimeConfig(current))) {
      throw new CloudTargetChangedError();
    }
  }).catch(error => {
    if (error instanceof CloudConfigSsotError && error.code === CLOUD_CONFIG_NOT_CONFIGURED_CODE) {
      throw new CloudTargetChangedError();
    }
    throw error;
  });
}

async function applyStoredCloudCredentials(
  config: RuntimeCloudStorageConfig,
  deps: HydrateDeps,
): Promise<void> {
  let credentials: CloudStorageCredentials | null = null;
  if (deps.secrets !== null) {
    try {
      credentials = await deps.secrets.openStore(deps.dataDir).getCloudCredentials();
    } catch (error) {
      deps.warn(`读取云存储凭据失败（清空 IPC secret 并 fail-closed）: ${messageOf(error)}`);
    }
  }
  applyCloudCredentials(config, credentials);
}

/**
 * `load_hydrated_cloud_config_ssot`（cloud_config_commands.rs:547）：
 * SSOT 非敏感元数据 + 安全存储凭据 + 与 `create_storage` 相同的校验。
 * `NotConfigured` 返回 null（调用方映射“未配置”）；其它 SSOT 错误上抛；
 * 凭据缺失/不完整映射为 `E_CLOUD_CREDENTIALS_UNAVAILABLE`。
 */
export async function loadHydratedCloudConfigSsot(
  deps: HydrateDeps,
): Promise<RuntimeCloudStorageConfig | null> {
  if (deps.settings === null) return null;
  let persisted: SafeCloudStorageConfig;
  try {
    persisted = loadCloudConfigSsot(deps.settings, deps.capabilities);
  } catch (error) {
    if (error instanceof CloudConfigSsotError && error.code === CLOUD_CONFIG_NOT_CONFIGURED_CODE) return null;
    throw error;
  }
  const config = intoRuntimeConfig(persisted);
  await applyStoredCloudCredentials(config, deps);
  try {
    validateConfig(config);
  } catch (error) {
    throw credentialsUnavailable(messageOf(error));
  }
  return config;
}

export interface DeviceCloudBinding {
  /** Validated non-sensitive local configuration. The secret never enters SQLite. */
  readonly config: string;
  readonly generation: bigint;
}

export async function localCloudBindingForRestore(
  ctx: Pick<Context, 'app' | 'settings' | 'secrets' | 'logger'>,
  capabilities: PlatformStorageCapabilities = DESKTOP_CAPABILITIES,
): Promise<DeviceCloudBinding | null> {
  try {
    const raw = ctx.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
    if (!raw) return null;
    const config = loadCloudConfigSsot(ctx.settings, capabilities);
    const store = ctx.secrets.openStore(ctx.app.dataDir);
    const generation = await store.cloudCredentialsActiveGeneration();
    const active = await store.getCloudCredentials();
    if (!active || await store.getSecret(CLOUD_CREDENTIAL_KEYS[1]) !== null) return null;
    const runtime = intoRuntimeConfig(config);
    applyCloudCredentials(runtime, active);
    validateConfig(runtime, capabilities);
    if (generation !== await store.cloudCredentialsActiveGeneration()
      || raw !== ctx.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY)) return null;
    return { config: serializeSafeCloudStorageConfig(config), generation };
  } catch {
    ctx.logger('backup').warn('无法确认当前设备的云配置与凭据配对，恢复后需重新配置云同步');
    return null;
  }
}

export function rejectShortNewEncryptionPassword(
  secrets: SecretsService,
  credentials: CloudStorageCredentials,
  preexisting: boolean,
): void {
  if (!preexisting && secrets.cloudEncryptionPasswordTooShort(credentials.encryptionPassword ?? null)) {
    throw new CommandError({
      code: CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_CODE,
      message: CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT_MESSAGE,
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const value = (error as { value?: unknown }).value;
  if (typeof value === 'object' && value !== null) {
    const details = (value as { details?: unknown }).details;
    if (typeof details === 'object' && details !== null) {
      const code = (details as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
  }
  return null;
}

/** `cloud_app_error_to_command_error`：平台能力码优先，其余用调用方兜底码。 */
export function cloudAppErrorToCommandError(error: unknown, fallbackCode: string): CommandError {
  return new CommandError({ code: errorCode(error) ?? fallbackCode, message: messageOf(error) });
}

export function validateDraftRuntime(
  config: RuntimeCloudStorageConfig,
): void {
  try {
    validateConfig(config);
  } catch (error) {
    const code = errorCode(error);
    if (code !== null) throw cloudAppErrorToCommandError(error, CLOUD_CONFIG_INVALID_CODE);
    throw credentialsUnavailable(messageOf(error)).toCommandError();
  }
}

// A directory can change within the same account. Keep the full service URL,
// identity and transport options in the comparison, even when an old protocol
// still has a saved password in secure storage.
function assertCredentialOwner(config: SafeCloudStorageConfig, settings: CloudConfigSettingsStore, capabilities?: PlatformStorageCapabilities) {
  const account = (value: SafeCloudStorageConfig) => cloudTargetLocation({ ...intoRuntimeConfig(value), root: null });
  try {
    if (account(loadCloudConfigSsot(settings, capabilities)) === account(config)) return;
  } catch (error) {
    if (!(error instanceof CloudConfigSsotError) || error.code === CLOUD_CONFIG_STORAGE_CODE) throw error;
  }
  throw new CloudConfigSsotError(CLOUD_CREDENTIAL_TARGET_CHANGED_CODE,
    '无法确认已保存的凭据属于当前服务器和账号，请重新输入此账号的密码或密钥。');
}

export interface CloudConfigDraftArgs {
  config: SafeCloudStorageConfig;
  credentials: CloudStorageCredentials;
  encryptionPasswordIsPreexisting?: boolean | null;
  useStoredProviderCredential?: boolean;
}

/** `cloud_config_test_connection_draft`：零持久化副作用的草稿试连。 */
export async function testConnectionDraft(
  ctx: Context,
  args: CloudConfigDraftArgs,
  deps: {
    readonly secrets: SecretsService | null;
    readonly provider: SyncProviderService | null;
    readonly capabilities?: PlatformStorageCapabilities;
  },
): Promise<CloudConfigDraftTestResponse> {
  if (deps.secrets === null) {
    throw new CommandError({
      code: 'SECURE_STORE_UNAVAILABLE',
      message: '安全存储服务尚未提供，无法读取云凭据 generation',
    });
  }
  rejectShortNewEncryptionPassword(
    deps.secrets,
    args.credentials,
    args.encryptionPasswordIsPreexisting === true,
  );

  let config: SafeCloudStorageConfig;
  try {
    config = validateAndNormalize(args.config, deps.capabilities);
  } catch (error) {
    if (error instanceof CloudConfigSsotError) throw error.toCommandError();
    throw error;
  }
  const runtime = intoRuntimeConfig(config);
  if (args.useStoredProviderCredential === true) {
    const secure = deps.secrets.openStore(ctx.app.dataDir);
    await ctx.cloudConfig.readPublished(async () => {
      try {
        assertCredentialOwner(config, ctx.settings, deps.capabilities);
        const stored = await secure.getCloudCredentials();
        applyCloudCredentials(runtime, stored);
        // Never pass the stored data encryption key to a connection test.
        runtime.encryptionPassword = null;
      } catch (error) {
        if (error instanceof CloudConfigSsotError) throw error.toCommandError();
        throw secureStoreCommandError(error, 'get_cloud_credentials');
      }
    });
  }
  applyDraftCredentials(runtime, args.credentials);
  validateDraftRuntime(runtime);

  if (deps.provider === null) {
    throw new CommandError({
      code: CLOUD_CONFIG_INVALID_CODE,
      message: '云存储提供商服务（syncProvider）尚未提供，无法执行草稿连接测试',
    });
  }
  let storage;
  try {
    storage = await deps.provider.createStorage(runtime);
  } catch (error) {
    throw cloudAppErrorToCommandError(error, CLOUD_CONFIG_INVALID_CODE);
  }
  try {
    await storage.checkConnection();
  } catch (error) {
    throw cloudAppErrorToCommandError(error, CLOUD_CONNECTION_CHECK_FAILED_CODE);
  }

  const generation = await deps.secrets.openStore(ctx.app.dataDir).cloudCredentialsActiveGeneration();
  return { ok: true, generation: u64ToJsonNumber(generation) };
}


// ------------------------------------------------------------------ cloudConfig 服务（F4 命令的注入点）

/**
 * Rust `u64` → IPC JSON number。
 *
 * 与原 Tauri/serde_json 输出一致：整数直接作为 JSON number 发送，超出 JS
 * `Number.MAX_SAFE_INTEGER` 时允许发生与前端 JSON.parse 相同的精度收敛，
 * 不额外拒绝 Rust 合法输入（D3）。内部账本/比较仍使用 bigint。
 */
export function u64ToJsonNumber(value: bigint): number {
  return Number(value);
}

function secureStoreCommandError(error: unknown, operation: string): CommandError {
  if (error instanceof SecureStoreError) {
    return new CommandError({ ...error.toCommandError(operation), data: { operation } });
  }
  return new CommandError({
    code: 'SECURE_STORE_INTERNAL',
    message: messageOf(error),
    data: { operation },
  });
}

function ssotStorageError(error: unknown): CloudConfigSsotError {
  return new CloudConfigSsotError(
    CLOUD_CONFIG_STORAGE_CODE,
    `cloud configuration storage failed: ${messageOf(error)}`,
  );
}

type WireSafeCloudStorageConfig = NonNullable<CloudConfigSsotResponse['config']>;

/** Rust `SafeCloudStorageConfig` 的 serde 输出：`root` 为 None、`allow_insecure` 为 false 时省略。 */
function wireConfig(config: SafeCloudStorageConfig): WireSafeCloudStorageConfig {
  return serializableConfig(config) as WireSafeCloudStorageConfig;
}

/** Rust `CloudConfigSsotResponse`（cloud_config_commands.rs:115-125）：Option 字段为 None 时省略键。 */
function configuredView(config: SafeCloudStorageConfig): CloudConfigSsotResponse {
  return {
    configured: true,
    provider: providerName(config),
    ...(config.root === null ? {} : { root: config.root }),
    config: wireConfig(config),
  };
}

const UNCONFIGURED_VIEW: CloudConfigSsotResponse = { configured: false };

export interface CloudConfigServiceDeps {
  readonly isRestoring?: () => boolean;
  readonly capabilities?: PlatformStorageCapabilities;
  readonly settings: SettingsStore;
  readonly secrets: SecretsService;
  readonly dataDir: string;
  readonly warn: (message: string) => void;
}

/** `cloud_config_ssot_*` / `cloud_config_publish` 的服务实现（F4 命令层注入）。 */
export function createCloudConfigService(deps: CloudConfigServiceDeps): CloudConfigService {
  let publicationTail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = publicationTail.then(operation);
    publicationTail = result.then(() => undefined, () => undefined);
    return result;
  };
  const store = () => deps.secrets.openStore(deps.dataDir);
  const incomplete = () => new CommandError({
    code: 'E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE',
    message: '[E_CLOUD_CONFIG_PUBLICATION_INCOMPLETE] 无法核对上次保存的服务器和凭据，已暂停云端访问。请先确认原凭据和加密密码，再清除本机云配置并重新填写。',
  });
  // Resolve the encrypted stage before any network call or password reuse.
  const settlePublication = async (clearingInterrupted = false) => {
    const secure = store();
    try {
      const staged = await secure.getStagedCloudCredentialsRecord();
      if (!staged) return;
      const { publication, generation } = staged;
      const current = deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
      if (publication?.previousConfig === current
        && await secure.cloudCredentialsActiveGeneration() + 1n === generation) {
        // Saving identical settings leaves no durable change. Only finish a
        // password rotation if the active write already reached the store.
        if (publication.nextConfig !== current
          || (current !== null && !await activeCredentialsMatch(staged.credentials))) {
          await secure.abortStagedCloudCredentials(generation);
          return;
        }
      }
      if (publication?.nextConfig === current) {
        await secure.commitStagedCloudCredentials(generation);
        await purgeLegacyCloudCredentialsMirror();
        return;
      }
      if (clearingInterrupted) return 'interrupted';
      throw incomplete();
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw secureStoreCommandError(error, 'resume_cloud_publication');
    }
  };
  const readPublished = <T>(operation: () => Promise<T>): Promise<T> => serialize(async () => {
    await settlePublication();
    return operation();
  });
  // A confirmation belongs to the account, directory and credential generation
  // displayed in that window. An explicit empty expectation means first setup.
  const changed = () => {
    const error = new CloudTargetChangedError();
    return new CommandError({ code: error.code, message: error.message });
  };
  const assertExpected = async (expected: CloudConfigExpectation) => {
    try {
      const view = await service.get();
      if (expected.config === undefined) {
        if (view.configured) throw changed();
      } else {
        if (!view.config) throw changed();
        const normalized = validateAndNormalize(parseSafeCloudStorageConfig(expected.config), deps.capabilities);
        if (serializeSafeCloudStorageConfig(normalized) !== serializeSafeCloudStorageConfig(parseSafeCloudStorageConfig(view.config))) {
          throw changed();
        }
      }
      if (expected.generation !== undefined
        && expected.generation !== u64ToJsonNumber(await store().cloudCredentialsActiveGeneration())) throw changed();
    } catch (error) {
      if (error instanceof CommandError) throw error;
      if (error instanceof CloudConfigSsotError) throw error.toCommandError();
      throw secureStoreCommandError(error, 'check_cloud_credentials_generation');
    }
  };
  const mutate = <T>(operation: () => Promise<T>, expected?: CloudConfigExpectation, clearing = false): Promise<T> => serialize(async () => {
    if (deps.isRestoring?.()) throw new CommandError({
      code: 'E_CLOUD_CONFIG_RESTORE_BUSY',
      message: '正在恢复学习数据，请等待恢复结束后再修改云配置',
    });
    // The explicit recovery action only applies while the unrecognized
    // stage still exists. A second window may already have repaired it.
    if (expected?.interrupted) {
      if (!clearing || await settlePublication(true) !== 'interrupted') throw changed();
    } else if (!clearing || expected) await settlePublication();
    if (expected) await assertExpected(expected);
    return operation();
  });
  const nonempty = (value: string | null | undefined): boolean =>
    value !== null && value !== undefined && trim(value) !== '';
  const hasProviderSecret = (config: SafeCloudStorageConfig, credentials: CloudStorageCredentials): boolean =>
    nonempty(config.provider === 'webdav' ? credentials.webdavPassword
      : config.provider === 's3' ? credentials.s3SecretAccessKey : credentials.ftpPassword);
  const readActiveCredentials = async (): Promise<CloudStorageCredentials> => {
    try {
      return (await store().getCloudCredentials()) ?? {};
    } catch (error) {
      throw secureStoreCommandError(error, 'get_cloud_credentials');
    }
  };
  const activeCredentialsMatch = async (credentials: CloudStorageCredentials) => {
    const active = await readActiveCredentials();
    return (['webdavPassword', 's3SecretAccessKey', 'ftpPassword', 'encryptionPassword'] as const)
      .every(key => active[key] === credentials[key]);
  };
  // Old installations could clear the address without clearing the archive key.
  // Keep the key available for restores, but require a choice before reusing it.
  const assertEncryptionBound = (prior: CloudStorageCredentials) => {
    if (!nonempty(prior.encryptionPassword)) return;
    try {
      loadCloudConfigSsot(deps.settings, deps.capabilities);
    } catch (error) {
      if (!(error instanceof CloudConfigSsotError) || error.code === CLOUD_CONFIG_STORAGE_CODE) throw error;
      throw new CloudConfigSsotError('E_CLOUD_ENCRYPTION_ACCOUNT_REQUIRED',
        '本机保存的加密密码没有关联云账号。请重新输入加密密码，或确认停用加密后再保存。');
    }
  };
  const normalizeCredentials = (credentials: {
    webdavPassword?: string | null; s3SecretAccessKey?: string | null;
    ftpPassword?: string | null; encryptionPassword?: string | null;
  }): CloudStorageCredentials => {
    const normalized: CloudStorageCredentials = {};
    if (credentials.webdavPassword != null) normalized.webdavPassword = credentials.webdavPassword;
    if (credentials.s3SecretAccessKey != null) normalized.s3SecretAccessKey = credentials.s3SecretAccessKey;
    if (credentials.ftpPassword != null) normalized.ftpPassword = credentials.ftpPassword;
    if (credentials.encryptionPassword != null) normalized.encryptionPassword = credentials.encryptionPassword;
    return normalized;
  };
  const purgeLegacyCloudCredentialsMirror = async (): Promise<void> => {
    try {
      await deps.settings.deleteSecret?.('cloud_storage_credentials');
    } catch (error) {
      deps.warn(`清理旧版加密云凭据副本失败（不影响已提交的权威凭据）: ${messageOf(error)}`);
    }
    try {
      deps.settings.delete?.('cloud_storage_credentials');
    } catch (error) {
      deps.warn(`清理旧版明文云凭据行失败（不影响已提交的权威凭据）: ${messageOf(error)}`);
    }
  };

  const commitPublication = async (
    secure: ReturnType<typeof store>,
    stagedGeneration: bigint,
    rollback?: { ssotSnapshot: string | null; priorCredentials: CloudStorageCredentials },
  ) => {
    try {
      await secure.commitStagedCloudCredentials(stagedGeneration);
    } catch (error) {
      // A failed generation write can also fail to restore the active
      // password. Reverting only the address then leaks it to the old server.
      if (!rollback) throw secureStoreCommandError(error, 'commit_staged_cloud_credentials');
      const { ssotSnapshot, priorCredentials } = rollback;
      let ssotRestored = false;
      try {
        if (await activeCredentialsMatch(priorCredentials)
          && await secure.cloudCredentialsActiveGeneration() + 1n === stagedGeneration) {
          if (ssotSnapshot !== null) deps.settings.save(CLOUD_CONFIG_SSOT_SETTING_KEY, ssotSnapshot);
          else deps.settings.delete(CLOUD_CONFIG_SSOT_SETTING_KEY);
          ssotRestored = deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY) === ssotSnapshot;
          if (ssotRestored) await secure.abortStagedCloudCredentials(stagedGeneration);
        }
      } catch (restoreError) {
        deps.warn(`凭据回滚未完成，保留暂存记录并在下次读取时核对配置: ${messageOf(restoreError)}`);
      }
      throw new CommandError({
        code: error instanceof SecureStoreError ? error.stableCode : 'SECURE_STORE_INTERNAL',
        message: messageOf(error),
        data: { operation: 'commit_staged_cloud_credentials', ssotRestored },
      });
    }
  };

  const service: CloudConfigService = {
    readPublished,
    mutateCredentials: mutate,
    async save(config: SafeCloudStorageConfig): Promise<CloudConfigSsotResponse> {
      try {
        const normalized = validateAndNormalize(parseSafeCloudStorageConfig(config), deps.capabilities);
        const prior = await readActiveCredentials();
        assertEncryptionBound(prior);
        if (hasProviderSecret(normalized, prior)) assertCredentialOwner(normalized, deps.settings, deps.capabilities);
        return configuredView(saveCloudConfigSsot(deps.settings, normalized, deps.capabilities));
      } catch (error) {
        if (error instanceof CloudConfigSsotError) throw error.toCommandError();
        throw error;
      }
    },

    async get(): Promise<CloudConfigSsotResponse> {
      try {
        return configuredView(loadCloudConfigSsot(deps.settings, deps.capabilities));
      } catch (error) {
        if (error instanceof CloudConfigSsotError) {
          if (error.code === CLOUD_CONFIG_NOT_CONFIGURED_CODE) return UNCONFIGURED_VIEW;
          throw error.toCommandError();
        }
        throw error;
      }
    },

    async clear(): Promise<CloudConfigSsotResponse> {
      const secure = store();
      let previous: string | null;
      try {
        previous = deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
      } catch (error) {
        throw ssotStorageError(error).toCommandError();
      }
      // An empty publication removes every password, while advancing the same
      // generation so a window opened before clear + re-add cannot delete it.
      // Do not overwrite an unrecognized stage until the address is gone.
      const stageRemoval = async () => {
        try {
          return await secure.writeStagedCloudCredentials({}, true, {
            replace: true, publication: { previousConfig: previous, nextConfig: null },
          });
        } catch (error) {
          throw secureStoreCommandError(error, 'stage_cloud_config_clear');
        }
      };
      let priorCredentials: CloudStorageCredentials | undefined;
      let staged: bigint | undefined;
      try {
        if (await secure.getSecret(CLOUD_CREDENTIAL_KEYS[1]) === null) {
          priorCredentials = await readActiveCredentials();
          staged = await stageRemoval();
        }
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw secureStoreCommandError(error, 'cloud_config_ssot_clear');
      }
      try {
        deps.settings.delete(CLOUD_CONFIG_SSOT_SETTING_KEY);
        if (deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY) !== null) throw new Error('清除云配置失败');
      } catch (error) {
        try {
          if (staged !== undefined && deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY) === previous) {
            await secure.abortStagedCloudCredentials(staged);
          }
        } catch (abortError) {
          deps.warn(`清除失败，保留暂存记录供下次核对: ${messageOf(abortError)}`);
        }
        throw ssotStorageError(error).toCommandError();
      }
      await commitPublication(secure, staged ?? await stageRemoval(),
        priorCredentials ? { ssotSnapshot: previous, priorCredentials } : undefined);
      await purgeLegacyCloudCredentialsMirror();
      return UNCONFIGURED_VIEW;
    },

    async publish(args: CloudConfigPublishArgs, source?: 'pairing'): Promise<CloudConfigPublishResponse> {
      const credentials = normalizeCredentials(args.credentials);
      rejectShortNewEncryptionPassword(
        deps.secrets,
        credentials,
        args.encryptionPasswordIsPreexisting === true,
      );
      // (a) raw SSOT snapshot；读失败即中止（什么都没写）。
      let ssotSnapshot: string | null;
      try {
        ssotSnapshot = deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
      } catch (error) {
        throw ssotStorageError(error).toCommandError();
      }
      let config: SafeCloudStorageConfig;
      try {
        config = validateAndNormalize(parseSafeCloudStorageConfig(args.config), deps.capabilities);
      } catch (error) {
        if (error instanceof CloudConfigSsotError) throw error.toCommandError();
        throw error;
      }
      const secure = store();
      const priorCredentials = await readActiveCredentials();
      try {
        if (source !== 'pairing' && !nonempty(credentials.encryptionPassword)) assertEncryptionBound(priorCredentials);
        if (!hasProviderSecret(config, credentials)) {
          if (source === 'pairing' || !hasProviderSecret(config, priorCredentials)) {
            throw credentialsUnavailable(`缺少 ${providerName(config)} 账号的密码或密钥`);
          }
          assertCredentialOwner(config, deps.settings, deps.capabilities);
        }
      } catch (error) {
        if (error instanceof CloudConfigSsotError) throw error.toCommandError();
        throw error;
      }
      let stagedGeneration: bigint;
      try {
        stagedGeneration = await secure.writeStagedCloudCredentials(
          credentials,
          args.encryptionPasswordIsPreexisting === true,
          {
            replace: source === 'pairing',
            publication: { previousConfig: ssotSnapshot, nextConfig: serializeSafeCloudStorageConfig(config) },
          },
        );
      } catch (error) {
        throw secureStoreCommandError(error, 'write_staged_cloud_credentials');
      }
      let saved: SafeCloudStorageConfig;
      try {
        saved = saveCloudConfigSsot(deps.settings, config, deps.capabilities);
      } catch (error) {
        try {
          if (deps.settings.get(CLOUD_CONFIG_SSOT_SETTING_KEY) === ssotSnapshot) {
            await secure.abortStagedCloudCredentials(stagedGeneration);
          }
        } catch (abortError) {
          deps.warn(`发布失败后丢弃 staged 凭据失败（active 未受影响）: ${messageOf(abortError)}`);
        }
        if (error instanceof CloudConfigSsotError) throw error.toCommandError();
        throw error;
      }
      await commitPublication(secure, stagedGeneration, { ssotSnapshot, priorCredentials });
      await purgeLegacyCloudCredentialsMirror();
      return {
        ok: true,
        generation: u64ToJsonNumber(stagedGeneration),
        provider: providerName(saved),
        ...(saved.root === null ? {} : { root: saved.root }),
        config: wireConfig(saved),
      };
    },
  };
  return {
    ...service,
    get: () => serialize(() => service.get()),
    save: (config, expected) => mutate(() => service.save(config), expected),
    publish: (args, source) => mutate(() => service.publish(args, source), args.expected),
    clear: expected => mutate(() => service.clear(), expected, true),
  };
}

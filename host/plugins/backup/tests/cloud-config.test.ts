import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestHost } from '../../../kernel/testing.ts';
import {
  insecureTransportAuthorized, validateConfig,
  type CloudStorage, type RuntimeCloudStorageConfig, type SyncProviderService,
} from '../../sync-providers/api.ts';
import {
  CLOUD_CONFIG_SSOT_SETTING_KEY, CLOUD_CONNECTION_CHECK_FAILED_CODE,
  CLOUD_CREDENTIALS_UNAVAILABLE_CODE, CLOUD_CREDENTIAL_TARGET_CHANGED_CODE, CloudConfigSsotError,
  applyCloudCredentials, hydrateCloudConfig, intoRuntimeConfig, loadCloudConfigSsot,
  parseSafeCloudStorageConfig, replaceWithPersistedCloudConfig, saveCloudConfigSsot,
  serializeSafeCloudStorageConfig, u64ToJsonNumber, validateAndNormalize,
  type SafeCloudStorageConfig,
} from '../src/cloud-config.ts';
import cloudConfigCommands from '../../../platform/errors/cloud-config-commands.ts';
import { registerCloudCredentialCommands } from '../../../platform/secrets/cloud-commands.ts';
import { createBackupHost, waitForJob } from './helpers.ts';

const hosts: Array<{ host: TestHost }> = [];
afterEach(async () => { for (const entry of hosts.splice(0)) await entry.host.dispose(); });

const DESKTOP = { ftpSupported: true, s3Supported: true };
const ANDROID = { ftpSupported: false, s3Supported: true };

function webdav(endpoint: string, allowInsecure: boolean): SafeCloudStorageConfig {
  return {
    provider: 'webdav',
    webdav: { endpoint, username: 'student' },
    root: null,
    allow_insecure: allowInsecure,
  };
}

function ftp(host: string, useTls: boolean, allowInsecure: boolean): SafeCloudStorageConfig {
  return {
    provider: 'ftp',
    ftp: { host, port: 21, username: 'student', useTls },
    root: null,
    allow_insecure: allowInsecure,
  };
}

function settings(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get(key: string): string | null { return values.get(key) ?? null; },
    save(key: string, value: string): void { values.set(key, value); },
  };
}

function fakeProvider(check: () => Promise<void> = async () => undefined) {
  const calls: Array<{ config: unknown }> = [];
  const service = {
    async createStorage(config: unknown): Promise<CloudStorage> {
      calls.push({ config });
      return { async checkConnection() { await check(); } } as unknown as CloudStorage;
    },
    setStatusHook() {},
    clearStatusHook() {},
    setCancelToken() {},
    clearCancelToken() {},
    isSyncCancelled() { return false; },
  };
  return { service: service as SyncProviderService, calls };
}

describe('cloud_config_commands.rs', () => {
  it('dto_rejects_secret_fields', () => {
    const encoded = {
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'u', password: 'secret' },
    };
    expect(() => parseSafeCloudStorageConfig(encoded)).toThrow(/unknown field `password`/);
  });

  it('public_http_requires_persisted_opt_in', () => {
    const store = settings();
    const endpoint = 'http://dav.security-contract.test';
    const denied = (() => {
      try { saveCloudConfigSsot(store, webdav(endpoint, false)); return null; }
      catch (error) { return error; }
    })();
    expect(denied).toBeInstanceOf(CloudConfigSsotError);
    expect((denied as CloudConfigSsotError).code).toBe('E_CLOUD_CONFIG_INVALID');

    const stored = saveCloudConfigSsot(store, webdav(endpoint, true));
    expect(loadCloudConfigSsot(store)).toEqual(stored);
    const runtime = intoRuntimeConfig(stored);
    expect(runtime[insecureTransportAuthorized]).toBe(true);
    runtime.webdav!.password = 'secret';
    expect(() => validateConfig(runtime)).not.toThrow();

    const unpersisted = intoRuntimeConfig(webdav(endpoint, false));
    unpersisted.webdav!.password = 'secret';
    expect(() => validateConfig(unpersisted)).toThrow();
  });

  it('loopback_http_does_not_persist_risk_override', () => {
    const store = settings();
    const stored = saveCloudConfigSsot(store, webdav('http://127.42.0.1:8080/dav', true));
    expect(stored.provider).toBe('webdav');
    expect(stored.allow_insecure).toBe(false);
  });

  it('public_plaintext_ftp_requires_persisted_opt_in', () => {
    const store = settings();
    const stored = saveCloudConfigSsot(store, ftp('ftp.security-contract.test', false, true));
    const runtime = intoRuntimeConfig(stored);
    expect(runtime[insecureTransportAuthorized]).toBe(true);
    runtime.ftp!.password = 'secret';
    expect(() => validateConfig(runtime)).not.toThrow();
  });

  it('lan_http_s3_requires_persisted_opt_in_and_loopback_s3_does_not_persist_override', () => {
    const store = settings();
    const lanS3 = (allowInsecure: boolean): SafeCloudStorageConfig => ({
      provider: 's3',
      s3: {
        endpoint: 'http://192.168.1.10:9000',
        bucket: 'study-sync',
        accessKeyId: 'minioadmin',
        region: null,
        pathStyle: true,
      },
      root: 'deep-student-sync',
      allow_insecure: allowInsecure,
    });

    const denied = (() => {
      try { saveCloudConfigSsot(store, lanS3(false)); return null; }
      catch (error) { return error; }
    })();
    expect(denied).toBeInstanceOf(CloudConfigSsotError);
    expect((denied as CloudConfigSsotError).code).toBe('E_CLOUD_CONFIG_INVALID');

    const stored = saveCloudConfigSsot(store, lanS3(true));
    expect(stored.allow_insecure).toBe(true);
    expect(loadCloudConfigSsot(store)).toEqual(stored);
    const runtime = intoRuntimeConfig(stored);
    expect(runtime[insecureTransportAuthorized]).toBe(true);
    runtime.s3!.secretAccessKey = 'minio-secret';
    expect(() => validateConfig(runtime)).not.toThrow();

    const unpersisted = intoRuntimeConfig(lanS3(false));
    unpersisted.s3!.secretAccessKey = 'minio-secret';
    expect(() => validateConfig(unpersisted)).toThrow();

    const loopbackStored = saveCloudConfigSsot(store, {
      provider: 's3',
      s3: {
        endpoint: 'http://127.0.0.1:9000',
        bucket: 'study-sync',
        accessKeyId: 'minioadmin',
        region: null,
        pathStyle: true,
      },
      root: null,
      allow_insecure: true,
    });
    expect(loopbackStored.allow_insecure).toBe(false);
  });

  it('ftp_platform_error_has_stable_code_and_shared_diagnostic', () => {
    const error = (() => {
      try { validateAndNormalize(ftp('ftp.example.test', true, false), ANDROID); return null; }
      catch (caught) { return caught as CloudConfigSsotError; }
    })();
    expect(error).toBeInstanceOf(CloudConfigSsotError);
    // Rust 1138 `matches!(Invalid(_))`：TS 以 Invalid 变体的 Display 前缀区分。
    expect(error!.message).toMatch(/^invalid non-secret cloud configuration: /);
    expect(error!.code).toBe('E_FTP_UNSUPPORTED_ON_ANDROID');
    expect(error!.message).toContain('FTP/FTPS storage is not available on Android.');
    const envelope = error!.toCommandError();
    expect(envelope.value).toMatchObject({ code: 'E_FTP_UNSUPPORTED_ON_ANDROID' });
    expect((envelope.value as { message: string }).message).toContain('FTP/FTPS storage is not available on Android.');
  });

  it('s3_platform_error_has_stable_code_independent_of_message', () => {
    const config: SafeCloudStorageConfig = {
      provider: 's3',
      s3: {
        endpoint: 'https://s3.example.test', bucket: 'b', accessKeyId: 'a', region: null, pathStyle: false,
      },
      root: null,
      allow_insecure: false,
    };
    const error = (() => {
      try { validateAndNormalize(config, { ftpSupported: true, s3Supported: false }); return null; }
      catch (caught) { return caught as CloudConfigSsotError; }
    })();
    expect(error!.code).toBe('E_S3_UNSUPPORTED_IN_BUILD');
    expect(error!.message).toContain('当前安装包不支持 S3 兼容存储，请改用 WebDAV。');
    // Rust cloud_config_commands.rs:1161-1165：稳定码/诊断也必须保留到 IPC envelope。
    const envelope = error!.toCommandError();
    expect(envelope.value).toMatchObject({
      code: 'E_S3_UNSUPPORTED_IN_BUILD',
      message: expect.stringContaining('当前安装包不支持 S3 兼容存储，请改用 WebDAV。'),
    });
  });

  it('android_rejects_ftp_on_save_and_persists_nothing', () => {
    const store = settings();
    expect(() => saveCloudConfigSsot(store, ftp('ftp.example.test', true, false), ANDROID))
      .toThrow(/FTP\/FTPS storage is not available on Android\./);
    expect(store.get(CLOUD_CONFIG_SSOT_SETTING_KEY)).toBeNull();
  });

  it('android_rejects_stored_ftp_record_on_load', () => {
    const store = settings({
      [CLOUD_CONFIG_SSOT_SETTING_KEY]: JSON.stringify({
        provider: 'ftp',
        ftp: { host: 'ftp.example.test', port: 21, username: 'student', useTls: true },
      }),
    });
    expect(() => loadCloudConfigSsot(store, ANDROID)).toThrow(/FTP\/FTPS storage is not available on Android\./);
  });
});

describe('cloud_credentials.rs', () => {
  it('backend_hydration_fills_only_secret_fields', () => {
    const config: RuntimeCloudStorageConfig = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'student', password: '' },
      s3: {
        endpoint: 'https://s3.example.test', bucket: 'coursework', accessKeyId: 'public-id',
        secretAccessKey: '', region: null, pathStyle: false,
      },
      ftp: {
        host: 'ftp.example.test', port: 21, username: 'student', password: '', useTls: true,
      },
      root: 'coursework',
      encryptionPassword: null,
    };
    applyCloudCredentials(config, {
      webdavPassword: 'webdav-secret',
      s3SecretAccessKey: 's3-secret',
      ftpPassword: 'ftp-secret',
      encryptionPassword: 'encryption-secret',
    });
    expect(config.webdav!.password).toBe('webdav-secret');
    expect(config.s3!.secretAccessKey).toBe('s3-secret');
    expect(config.ftp!.password).toBe('ftp-secret');
    expect(config.encryptionPassword).toBe('encryption-secret');
    expect(config.root).toBe('coursework');
  });

  it('hydration_rejects_ipc_secret_in_favor_of_secure_store', () => {
    const config: RuntimeCloudStorageConfig = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'student', password: 'new-secret' },
      s3: null,
      ftp: null,
      root: null,
      encryptionPassword: null,
    };
    applyCloudCredentials(config, { webdavPassword: 'stored-secret' });
    expect(config.webdav!.password).toBe('stored-secret');
  });

  it('hydration_clears_ipc_secrets_when_secure_store_is_empty', () => {
    const config: RuntimeCloudStorageConfig = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'https://dav.example.test', username: 'student', password: 'ipc-secret' },
      s3: null,
      ftp: null,
      root: null,
      encryptionPassword: 'ipc-encryption-secret',
    };
    applyCloudCredentials(config, null);
    expect(config.webdav!.password).toBe('');
    expect(config.encryptionPassword).toBeNull();
  });

  it('persisted_nonsecret_config_replaces_the_complete_ipc_shape', () => {
    const config: RuntimeCloudStorageConfig = {
      provider: 'webdav' as const,
      webdav: { endpoint: 'http://attacker.example.test', username: 'attacker', password: 'ipc-secret' },
      s3: null,
      ftp: null,
      root: 'attacker-root',
      encryptionPassword: null,
    };
    replaceWithPersistedCloudConfig(config, {
      provider: 'webdav',
      webdav: { endpoint: 'https://persisted.example.test', username: 'persisted-user' },
      root: 'persisted-root',
      allow_insecure: false,
    });
    expect(config.webdav!.endpoint).toBe('https://persisted.example.test');
    expect(config.webdav!.username).toBe('persisted-user');
    expect(config.webdav!.password).toBe('');
    expect(config.root).toBe('persisted-root');
    expect(config[insecureTransportAuthorized]).toBe(false);
  });

  it('missing_backend_ssot_discards_the_complete_ipc_shape', () => {
    const config: RuntimeCloudStorageConfig = {
      provider: 'ftp' as const,
      webdav: null,
      s3: null,
      ftp: { host: 'ftp.example.test', port: 21, username: 'attacker', password: 'ipc-secret', useTls: false },
      root: null,
      encryptionPassword: null,
    };
    replaceWithPersistedCloudConfig(config, null);
    expect(config.webdav).toBeNull();
    expect(config.s3).toBeNull();
    expect(config.ftp).toBeNull();
    expect(config[insecureTransportAuthorized]).toBe(false);
  });

  it('hydrateCloudConfig loads the SSOT shape and secure-store secrets', async () => {
    const store = settings({
      [CLOUD_CONFIG_SSOT_SETTING_KEY]: serializeSafeCloudStorageConfig(webdav('https://persisted.example.test', false)),
    });
    const config: RuntimeCloudStorageConfig = {
      provider: 'ftp' as const,
      webdav: null,
      s3: null,
      ftp: { host: 'attacker.example.test', port: 21, username: 'attacker', password: 'ipc', useTls: false },
      root: null,
      encryptionPassword: 'ipc-encryption',
    };
    const warnings: string[] = [];
    const fakeSecrets = {
      openStore() {
        return { async getCloudCredentials() { return { webdavPassword: 'stored-secret' }; } };
      },
    };
    await hydrateCloudConfig(config, {
      settings: store,
      secrets: fakeSecrets as never,
      dataDir: '/unused',
      warn: message => warnings.push(message),
    });
    expect(config.provider).toBe('webdav');
    expect(config.webdav?.endpoint).toBe('https://persisted.example.test');
    expect(config.webdav?.password).toBe('stored-secret');
    expect(config.ftp).toBeNull();
    expect(config.encryptionPassword).toBeNull();
    expect(warnings).toEqual([]);
  });
});

describe('cloud_config_test_connection_draft', () => {
  it('tests the draft credentials without persisting them and returns the active generation', async () => {
    const provider = fakeProvider();
    const { host, settings: stored } = await createBackupHost({
      secrets: true, syncProvider: provider.service, generation: 7n,
    });
    hosts.push({ host });
    const response = await host.invoke('cloud_config_test_connection_draft', {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
      credentials: { webdavPassword: 'draft-secret' },
    }) as { ok: boolean; generation: number };
    expect(response).toEqual({ ok: true, generation: 7 });
    expect(provider.calls).toHaveLength(1);
    const runtime = provider.calls[0]!.config as { webdav: { password: string } };
    expect(runtime.webdav.password).toBe('draft-secret');
    expect(stored.size).toBe(0);
  });

  it('checks a new folder only for the same saved account and preserves nonblank password whitespace', async () => {
    const provider = fakeProvider();
    const { host } = await createBackupHost({ secrets: true, syncProvider: provider.service });
    hosts.push({ host });
    const config = webdav('https://dav.example.test/a', false);
    const credentials = { webdavPassword: '  nonblank  ', encryptionPassword: 'existing-encryption' };
    await host.ctx.cloudConfig.publish({ config, credentials });
    const test = (args: Record<string, unknown>) => host.invoke('cloud_config_test_connection_draft', args);
    const args = { config: { ...config, root: 'new' }, credentials: {} };
    await expect(test(args)).rejects.toMatchObject({ code: CLOUD_CREDENTIALS_UNAVAILABLE_CODE });
    await expect(test({ ...args, config: webdav('https://new.example.test/a', false), useStoredProviderCredential: true }))
      .rejects.toMatchObject({ code: CLOUD_CREDENTIAL_TARGET_CHANGED_CODE });
    expect(provider.calls).toHaveLength(0);
    await expect(test({ ...args, useStoredProviderCredential: true })).resolves.toEqual({ ok: true, generation: 1 });
    expect(provider.calls[0]?.config).toMatchObject({
      webdav: { password: credentials.webdavPassword }, root: 'new', encryptionPassword: null,
    });
    await test({ ...args, credentials: { webdavPassword: '  draft  ' } });
    expect(provider.calls[1]?.config).toMatchObject({ webdav: { password: '  draft  ' } });
    expect((await host.ctx.cloudConfig.get()).root).toBeUndefined();
    expect(await host.ctx.secrets.openStore(host.app.dataDir).getCloudCredentials()).toEqual(credentials);
  });

  it('rejects a short new encryption password but allows a preexisting one', async () => {
    const provider = fakeProvider();
    const { host } = await createBackupHost({ secrets: true, syncProvider: provider.service });
    hosts.push({ host });
    const args = {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
      credentials: { webdavPassword: 'draft-secret', encryptionPassword: 'short' },
    };
    await expect(host.invoke('cloud_config_test_connection_draft', args))
      .rejects.toMatchObject({ code: 'E_CLOUD_ENCRYPTION_PASSWORD_TOO_SHORT' });
    const accepted = await host.invoke('cloud_config_test_connection_draft', {
      ...args, encryptionPasswordIsPreexisting: true,
    }) as { ok: boolean };
    expect(accepted.ok).toBe(true);
  });

  it('rejects missing draft credentials with the credentials-unavailable code', async () => {
    const provider = fakeProvider();
    const { host } = await createBackupHost({ secrets: true, syncProvider: provider.service });
    hosts.push({ host });
    await expect(host.invoke('cloud_config_test_connection_draft', {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
      credentials: {},
    })).rejects.toMatchObject({ code: CLOUD_CREDENTIALS_UNAVAILABLE_CODE });
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects a public HTTP draft without persisted allowInsecure', async () => {
    const provider = fakeProvider();
    const { host } = await createBackupHost({ secrets: true, syncProvider: provider.service });
    hosts.push({ host });
    await expect(host.invoke('cloud_config_test_connection_draft', {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'http://public.example.test/dav', username: 'student' },
      },
      credentials: { webdavPassword: 'draft-secret' },
    })).rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_INVALID' });
    expect(provider.calls).toHaveLength(0);
  });

  it('maps check-connection failures to the stable connection code', async () => {
    const provider = fakeProvider(async () => { throw new Error('dns failed'); });
    const { host } = await createBackupHost({ secrets: true, syncProvider: provider.service });
    hosts.push({ host });
    await expect(host.invoke('cloud_config_test_connection_draft', {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
      credentials: { webdavPassword: 'draft-secret' },
    })).rejects.toMatchObject({ code: CLOUD_CONNECTION_CHECK_FAILED_CODE, message: 'dns failed' });
  });
});


describe('cloudConfig 服务接线（F4 cloud_config_ssot_* / cloud_config_publish）', () => {
  it('registers the F4 commands, persists the SSOT and publishes staged credentials', async () => {
    const { host, settings: stored } = await createBackupHost({
      secrets: true, generation: 3n,
    });
    hosts.push({ host });
    await host.install(cloudConfigCommands);

    const config = {
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      root: 'deep-student-sync',
    };
    const saved = await host.invoke('cloud_config_ssot_save', { config }) as Record<string, unknown>;
    expect(saved).toMatchObject({ configured: true, provider: 'webdav', root: 'deep-student-sync' });
    expect(stored.has(CLOUD_CONFIG_SSOT_SETTING_KEY)).toBe(true);

    const got = await host.invoke('cloud_config_ssot_get') as Record<string, unknown>;
    expect(got).toMatchObject({ configured: true, provider: 'webdav', root: 'deep-student-sync' });

    const published = await host.invoke('cloud_config_publish', {
      config,
      credentials: { webdavPassword: 'new-secret' },
    }) as Record<string, unknown>;
    expect(published).toMatchObject({ ok: true, generation: 4, provider: 'webdav', root: 'deep-student-sync' });

    const cleared = await host.invoke('cloud_config_ssot_clear') as Record<string, unknown>;
    expect(cleared).toStrictEqual({ configured: false });
    expect(stored.has(CLOUD_CONFIG_SSOT_SETTING_KEY)).toBe(false);
  });

  it('V02-02 ssot get/save/clear and publish omit None fields like Rust CloudConfigSsotResponse / CloudConfigPublishResponse', async () => {
    const { host } = await createBackupHost({ secrets: true });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    // cloud_config_commands.rs:115-125、744-752：Option 字段 skip_serializing_if；内层配置按 serde（:88-113）省略 None 与 false。
    expect(await host.invoke('cloud_config_ssot_get')).toStrictEqual({ configured: false });

    const bare = { provider: 'webdav', webdav: { endpoint: 'https://dav.example.test', username: 'student' } };
    const bareView = { provider: 'webdav', webdav: { endpoint: 'https://dav.example.test', username: 'student' } };
    expect(await host.invoke('cloud_config_ssot_save', { config: bare }))
      .toStrictEqual({ configured: true, provider: 'webdav', config: bareView });
    expect(await host.invoke('cloud_config_ssot_get'))
      .toStrictEqual({ configured: true, provider: 'webdav', config: bareView });
    expect(await host.invoke('cloud_config_publish', { config: bare, credentials: { webdavPassword: 'secret' } }))
      .toStrictEqual({ ok: true, generation: expect.any(Number), provider: 'webdav', config: bareView });

    const full = { provider: 'webdav', webdav: { endpoint: 'http://dav.example.test', username: 'student' },
      root: 'deep-student-sync', allow_insecure: true };
    await expect(host.invoke('cloud_config_ssot_save', { config: full }))
      .rejects.toMatchObject({ code: CLOUD_CREDENTIAL_TARGET_CHANGED_CODE });
    expect(await host.invoke('cloud_config_ssot_get')).toMatchObject({ config: bareView });
    await host.invoke('cloud_config_ssot_clear');
    expect(await host.invoke('cloud_config_ssot_save', { config: full }))
      .toStrictEqual({ configured: true, provider: 'webdav', root: 'deep-student-sync', config: full });

    expect(await host.invoke('cloud_config_ssot_clear')).toStrictEqual({ configured: false });
  });

  it('rejects stale locations but supports a legacy caller that requests the saved target', async () => {
    const { host } = await createBackupHost({ secrets: true, credentials: { webdavPassword: 'saved' } });
    hosts.push({ host });
    const config = { ...webdav('https://dav.example.test/library', false), root: '学期一' };
    await host.ctx.cloudConfig.publish({ config, credentials: { webdavPassword: 'saved' } });
    const current = intoRuntimeConfig(config);
    const webdavConfig = current.webdav!;
    for (const input of [
      { ...current, root: '学期二' },
      { ...current, webdav: { ...webdavConfig, username: 'other' } },
      { ...current, webdav: { ...webdavConfig, endpoint: 'https://elsewhere.example.test/library' } },
      intoRuntimeConfig(ftp('ftp.example.test', true, false)),
    ]) {
      await expect(host.ctx.backup.hydrateCloudConfig(input)).rejects.toThrow('E_CLOUD_CONFIG_TARGET_CHANGED');
    }
    for (const input of [
      {} as RuntimeCloudStorageConfig,
      { ...current, root: '/学期一/', webdav: { ...webdavConfig, endpoint: webdavConfig.endpoint + '/', password: 'ignored' } },
    ]) {
      await host.ctx.backup.hydrateCloudConfig(input);
      expect(input).toMatchObject({ root: '学期一', webdav: { username: 'student', password: 'saved' } });
    }
  });

  it.each([true, false])('never reads a half-published endpoint and password (commit succeeds=%s)', async commit => {
    const { host } = await createBackupHost({ secrets: true, credentials: { webdavPassword: 'previous' }, generation: 1n });
    hosts.push({ host });
    const before = webdav('https://first.example.test', false);
    const after = webdav('https://second.example.test', false);
    await host.ctx.cloudConfig.publish({ config: before, credentials: { webdavPassword: 'previous' } });
    const store = host.ctx.secrets.openStore(host.app.dataDir);
    const open = vi.spyOn(host.ctx.secrets, 'openStore').mockReturnValue(store);
    const finish = store.commitStagedCloudCredentials.bind(store);
    let entered!: () => void;
    let allowCommit!: () => void;
    const staged = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { allowCommit = resolve; });
    vi.spyOn(store, 'commitStagedCloudCredentials').mockImplementationOnce(async generation => {
      entered();
      await gate;
      if (!commit) throw new Error('test storage busy');
      await finish(generation);
    });
    try {
      const published = host.ctx.cloudConfig.publish({ config: after, credentials: { webdavPassword: 'next' } })
        .then(() => true, () => false);
      await staged;
      const request = {} as RuntimeCloudStorageConfig;
      const loaded = host.ctx.backup.hydrateCloudConfig(request);
      const target = host.ctx.backup.syncCommandPorts().loadHydratedCloudConfig();
      const view = host.ctx.cloudConfig.get();
      allowCommit();
      expect(await published).toBe(commit);
      await loaded;
      const endpoint = commit ? 'https://second.example.test' : 'https://first.example.test';
      const password = commit ? 'next' : 'previous';
      expect(request.webdav).toMatchObject({ endpoint, password });
      expect((await target)?.webdav).toMatchObject({ endpoint, password });
      expect((await view).config).toMatchObject({ provider: 'webdav', webdav: { endpoint } });
    } finally {
      allowCommit();
      open.mockRestore();
    }
  });

  it('checks the cloud destination after a queued restore acquires the permit', async () => {
    const { host } = await createBackupHost({ secrets: true });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    const original = webdav('https://original.example.test/dav', false);
    const changed = webdav('https://changed.example.test/dav', false);
    await host.invoke('cloud_config_ssot_save', { config: original });
    const waiting = host.ctx.backup.tryAcquireOperation('backup');
    const args = { backupId: 'from-original', cloudConfig: intoRuntimeConfig(original) };
    let jobId: string;
    try {
      const queued = await host.invoke<{ job_id: string }>('data_governance_restore_backup', args);
      jobId = queued.job_id;
      await host.invoke('cloud_config_ssot_save', { config: changed });
    } finally { waiting.release(); }
    expect(await waitForJob(host, jobId)).toMatchObject({
      status: 'failed', message: expect.stringContaining('E_CLOUD_CONFIG_TARGET_CHANGED'),
    });
    expect(await host.invoke('cloud_config_ssot_get')).toMatchObject({
      config: { webdav: { endpoint: 'https://changed.example.test/dav', username: 'student' } },
    });
    const cleared = await host.invoke('cloud_config_ssot_clear');
    expect(cleared).toMatchObject({ configured: false });
    const stale = await host.invoke<{ job_id: string }>('data_governance_restore_backup', args);
    expect(await waitForJob(host, stale.job_id)).toMatchObject({
      status: 'failed', message: expect.stringContaining('E_CLOUD_CONFIG_TARGET_CHANGED'),
    });
  });

  it('keeps a target cloud binding stable while a restore owns the operation guard', async () => {
    const { host, settings: stored } = await createBackupHost({
      secrets: true, credentials: { webdavPassword: 'local-only' }, generation: 1n,
    });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    const original = webdav('https://original.example.test/dav', false);
    registerCloudCredentialCommands(host.ctx);
    const changed = webdav('https://changed.example.test/dav', false);
    await host.invoke('cloud_config_publish', { config: original, credentials: { webdavPassword: 'local-only' } });
    const previous = stored.get(CLOUD_CONFIG_SSOT_SETTING_KEY);
    const guard = host.ctx.backup.tryAcquireOperation('restore');
    try {
      for (const [command, args] of [
        ['cloud_config_ssot_save', { config: changed }],
        ['cloud_config_publish', { config: changed, credentials: { webdavPassword: 'changed' } }],
        ['cloud_config_ssot_clear', {}],
        ['secure_delete_cloud_credentials', {}],
        ['secure_clear_cloud_encryption_password', {}],
        ['secure_save_cloud_credentials', { credentials: { webdavPassword: 'changed' } }],
      ] as const) {
        await expect(host.invoke(command, args)).rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_RESTORE_BUSY' });
        expect(stored.get(CLOUD_CONFIG_SSOT_SETTING_KEY)).toBe(previous);
      }
      expect(await host.invoke('cloud_config_ssot_get')).toMatchObject({ configured: true });
    } finally { guard.release(); }
    await host.invoke('cloud_config_publish', { config: changed, credentials: { webdavPassword: 'changed' } });
    expect(stored.get(CLOUD_CONFIG_SSOT_SETTING_KEY)).not.toBe(previous);
  });

  it('only reuses the password of the published service account, including for the legacy save command', async () => {
    const { host } = await createBackupHost({ secrets: true, credentials: { webdavPassword: 'unbound' } });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    const active = host.ctx.secrets.openStore(host.app.dataDir);
    const dav = { provider: 'webdav', webdav: { endpoint: 'https://a.example.test/dav/', username: 'student' } };
    const s3 = { provider: 's3', s3: { endpoint: 'https://s3.example.test', bucket: 'notes',
      accessKeyId: 'student', region: 'eu-west-1', pathStyle: true } };
    const file = { provider: 'ftp', ftp: { host: 'ftp.example.test', port: 21, username: 'student', useTls: true } };
    const reject = async (config: unknown, credentials: Record<string, string> = {}) => {
      const generation = await active.cloudCredentialsActiveGeneration();
      const before = await host.ctx.cloudConfig.get();
      const keys = await active.getCloudCredentials();
      for (const [command, args] of [
        ['cloud_config_publish', { config, credentials }],
        ['cloud_config_ssot_save', { config }],
      ] as const) {
        await expect(host.invoke(command, args)).rejects.toMatchObject({ code: CLOUD_CREDENTIAL_TARGET_CHANGED_CODE });
        expect(await host.ctx.cloudConfig.get()).toStrictEqual(before);
        expect(await active.cloudCredentialsActiveGeneration()).toBe(generation);
        expect(await active.getCloudCredentials()).toEqual(keys);
      }
    };
    await reject(dav);
    await host.invoke('cloud_config_publish', { config: dav, credentials: { webdavPassword: 'first' } });
    await reject({ ...dav, webdav: { ...dav.webdav, username: 'second' } }, { webdavPassword: '   ' });
    await reject({ ...dav, webdav: { ...dav.webdav, endpoint: 'https://b.example.test/dav/' } });
    await reject({ ...dav, webdav: { ...dav.webdav, endpoint: 'https://a.example.test/other' } });
    await expect(host.invoke('cloud_config_ssot_save', {
      config: { ...dav, root: '新学期', webdav: { ...dav.webdav, endpoint: 'https://a.example.test/dav' } },
    })).resolves.toMatchObject({ root: '新学期' });
    await expect(host.invoke('cloud_config_publish', { config: { ...dav, root: 'notes' }, credentials: {} }))
      .resolves.toMatchObject({ ok: true, root: 'notes' });
    expect(await active.getCloudCredentials()).toMatchObject({ webdavPassword: 'first' });
    await host.invoke('cloud_config_publish', { config: s3, credentials: { s3SecretAccessKey: 'second' } });
    await reject(dav);
    for (const change of [
      { endpoint: 'https://other.example.test' }, { bucket: 'other' }, { accessKeyId: 'other' },
      { region: 'eu-west-2' }, { pathStyle: false },
    ]) await reject({ ...s3, s3: { ...s3.s3, ...change } });
    await host.invoke('cloud_config_publish', { config: file, credentials: { ftpPassword: 'third' } });
    for (const change of [
      { host: 'another.example.test' }, { port: 990 }, { username: 'teacher' }, { useTls: false },
    ]) await reject({ ...file, allow_insecure: true, ftp: { ...file.ftp, ...change } });
  });

  it('rejects stale one-time migrations and incomplete pairings without changing the active credentials', async () => {
    const { host } = await createBackupHost({ secrets: true });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    const active = host.ctx.secrets.openStore(host.app.dataDir);
    const config = webdav('https://current.example.test', false);
    const credentials = { webdavPassword: 'current', encryptionPassword: 'current-e2ee' };
    await host.invoke('cloud_config_publish', { config, credentials, expected: {} });
    const before = await host.ctx.cloudConfig.get();
    for (const cmd of ['cloud_config_publish', 'cloud_config_ssot_save']) {
      await expect(host.invoke(cmd, { config: { ...config, root: 'old' }, expected: {},
        ...(cmd === 'cloud_config_publish' ? { credentials: { webdavPassword: 'stale' } } : {}) }))
        .rejects.toMatchObject({ code: 'E_CLOUD_CONFIG_TARGET_CHANGED',
          message: expect.stringContaining('E_CLOUD_CONFIG_TARGET_CHANGED') });
    }
    // Direct service calls retain CommandError.value. IPC unwraps the same envelope.
    await expect(host.ctx.cloudConfig.publish({ config, credentials: {} }, 'pairing'))
      .rejects.toMatchObject({ name: 'CommandError', value: { code: CLOUD_CREDENTIALS_UNAVAILABLE_CODE } });
    expect(await host.ctx.cloudConfig.get()).toEqual(before);
    expect(await active.getCloudCredentials()).toEqual(credentials);
    expect(await active.cloudCredentialsActiveGeneration()).toBe(1n);
    await host.ctx.cloudConfig.publish({ config, credentials: { webdavPassword: 'paired' } }, 'pairing');
    expect(await active.getCloudCredentials()).toStrictEqual({ webdavPassword: 'paired' });
  });

  it('publish rejects an empty provider secret after config validation', async () => {
    const { host } = await createBackupHost({ secrets: true });
    hosts.push({ host });
    await host.install(cloudConfigCommands);
    await expect(host.invoke('cloud_config_publish', {
      config: {
        provider: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      },
      credentials: {},
    })).rejects.toMatchObject({ code: CLOUD_CREDENTIALS_UNAVAILABLE_CODE });
  });

  it('u64 generation follows Tauri JSON number output without extra rejection', () => {
    expect(u64ToJsonNumber(7n)).toBe(7);
    // D3：IPC 与原 Tauri number 输出一致；不因 > MAX_SAFE_INTEGER 额外拒绝合法 u64。
    expect(u64ToJsonNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n))
      .toBe(Number(BigInt(Number.MAX_SAFE_INTEGER) + 1n));
  });

  it('publish and clear purge any legacy cloud_storage_credentials mirror in settings', async () => {
    const { host, settings: stored } = await createBackupHost({
      secrets: true,
      credentials: { webdavPassword: 'active-secret' },
      generation: 1n,
    });
    hosts.push({ host });
    await host.install(cloudConfigCommands);

    stored.set('cloud_storage_credentials', '{"webdavPassword":"stale"}');
    const config = {
      provider: 'webdav',
      webdav: { endpoint: 'https://dav.example.test', username: 'student' },
      root: 'deep-student-sync',
    };
    await host.invoke('cloud_config_publish', {
      config,
      credentials: { webdavPassword: 'fresh-secret' },
    });
    expect(stored.has('cloud_storage_credentials')).toBe(false);

    stored.set('cloud_storage_credentials', '{"webdavPassword":"stale-again"}');
    await host.invoke('cloud_config_ssot_clear');
    expect(stored.has('cloud_storage_credentials')).toBe(false);
  });
});
